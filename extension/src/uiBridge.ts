import * as vscode from "vscode";
import { HubClient } from "./hubClient";
import { sharedTranscriptDigestCache } from "./transcriptDigest";
import { BatchRecord, HubState, PackingMode, TaskRecord } from "./types";
import { TaskUnreadStore } from "./unreadStore";
import { isTaskUserOwned, resolveSessionDisplayLabel } from "./viewModel";

export interface FetchDetailRequest {
  itemKind: "conversation" | "task" | "roundtable";
  itemId: string;
  sessionKey?: string;
  taskId?: string;
  roundtableId?: string;
  markRead?: boolean;
}

function parseDetailIsoSec(
  iso: string | null | undefined,
  fallback: number
): number {
  if (!iso || typeof iso !== "string" || !iso.trim()) {
    return fallback;
  }
  const ms = Date.parse(iso.trim());
  return Number.isFinite(ms) ? Math.trunc(ms / 1000) : fallback;
}

function resolveTaskTranscriptRef(
  state: HubState,
  task: TaskRecord
): { path: string | null; sessionId: string | null } {
  const directSess = task.session_key
    ? state.sessions?.[task.session_key]
    : undefined;
  if (directSess?.transcript_path) {
    return {
      path: directSess.transcript_path,
      sessionId: directSess.session_id ?? null,
    };
  }
  for (const s of Object.values(state.sessions ?? {})) {
    if (!s?.transcript_path) {
      continue;
    }
    if (s.task_id === task.task_id) {
      return {
        path: s.transcript_path,
        sessionId: s.session_id ?? null,
      };
    }
    if (
      task.native_session_id &&
      s.cli === task.cli &&
      s.session_id === task.native_session_id
    ) {
      return {
        path: s.transcript_path,
        sessionId: s.session_id ?? null,
      };
    }
  }
  const logPath =
    typeof task.log_path === "string" && task.log_path.trim().endsWith(".jsonl")
      ? task.log_path.trim()
      : null;
  return {
    path: logPath,
    sessionId: task.native_session_id ?? null,
  };
}

export async function fetchItemDetail(
  hubClient: HubClient,
  unreadStore: TaskUnreadStore,
  state: HubState,
  req: FetchDetailRequest
): Promise<Record<string, unknown>> {
  if (req.itemKind === "roundtable") {
    const rawRtId = String(req.roundtableId ?? "").trim();
    const rtId =
      rawRtId ||
      (req.itemId.startsWith("rt:") ? req.itemId.slice(3).trim() : req.itemId.trim());
    const rt = rtId ? state.roundtables?.[rtId] : undefined;
    if (!rt) {
      return {
        type: "detailResult",
        itemId: req.itemId,
        kind: "roundtable",
        roundtableId: rtId,
        error: "未找到圆桌记录",
      };
    }
    const digest = await sharedTranscriptDigestCache
      .getRoundtableDigest(rt)
      .catch(() => ({ pts: [], rounds: [] }));
    return {
      type: "detailResult",
      itemId: req.itemId,
      kind: "roundtable",
      roundtableId: rtId,
      digest,
    };
  }

  if (req.itemKind === "conversation") {
    const sessionKey = String(req.sessionKey ?? "").trim();
    if (!sessionKey) {
      return {
        type: "detailResult",
        itemId: req.itemId,
        kind: "conversation",
        error: "未找到会话标识",
      };
    }
    const sess = state.sessions?.[sessionKey];
    if (!sess) {
      return {
        type: "detailResult",
        itemId: req.itemId,
        kind: "conversation",
        error: "会话记录不存在",
      };
    }
    if (
      req.markRead &&
      sess.unseen_reply &&
      sess.term_id &&
      typeof hubClient.focusTerminal === "function"
    ) {
      try {
        await hubClient.focusTerminal(sess.term_id);
      } catch {
        // Best-effort clear unseen_reply via focus.
      }
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const talk = sess.transcript_path
      ? await sharedTranscriptDigestCache
          .getConversationTalk(
            sess.cli,
            sess.transcript_path,
            sess.session_id,
            nowSec - 24 * 3600,
            nowSec
          )
          .catch(() => [])
      : [];
    if (typeof hubClient.readStructured === "function" && sess.transcript_path) {
      try {
        const latestTurn =
          typeof sess.latest_complete_turn === "number" && sess.latest_complete_turn > 0
            ? sess.latest_complete_turn
            : typeof sess.turn_count === "number" && sess.turn_count > 0
            ? sess.turn_count
            : undefined;
        const res = await hubClient.readStructured(sessionKey, {
          turns: latestTurn ? [latestTurn] : undefined,
          maxChars: 4000,
        });
        if (res && res.ok && Array.isArray(res.turns) && res.turns.length > 0) {
          const last = res.turns[res.turns.length - 1];
          return {
            type: "detailResult",
            itemId: req.itemId,
            kind: "conversation",
            turn: last.turn,
            timestamp: last.timestamp || "",
            userText: last.user_text || "",
            assistantText: last.assistant_text || "",
            digest: { talk },
          };
        }
      } catch {
        // Fall through to honest unavailable summary or digest talk.
      }
    }
    if (talk.length > 0) {
      const last = talk[talk.length - 1];
      return {
        type: "detailResult",
        itemId: req.itemId,
        kind: "conversation",
        userText: last[1] || "",
        assistantText: last[2] || "",
        digest: { talk },
      };
    }
    return {
      type: "detailResult",
      itemId: req.itemId,
      kind: "conversation",
      digest: { talk: [] },
      error: sess.transcript_path
        ? "暂无完整问答可读取"
        : "该会话尚未记录转录文件路径",
    };
  }

  // Task detail
  const taskId = String(req.taskId ?? "").trim();
  const task = taskId ? state.tasks?.[taskId] : undefined;
  if (!task) {
    return {
      type: "detailResult",
      itemId: req.itemId,
      kind: "task",
      error: "未找到任务记录",
    };
  }
  if (req.markRead && isTaskUserOwned(state, task)) {
    try {
      await unreadStore.markRead(taskId);
    } catch {
      // Best-effort mark read.
    }
  }
  let resultText = "";
  const isFinished =
    task.status === "completed" ||
    task.status === "completed_unconfirmed" ||
    task.status === "needs_review" ||
    task.status === "failed" ||
    task.status === "cancelled" ||
    task.status === "taken_over";

  if (isFinished && typeof hubClient.taskResult === "function") {
    try {
      const tr = await hubClient.taskResult(taskId);
      if (tr && tr.ok) {
        const raw =
          (typeof tr.final_message === "string" && tr.final_message.trim()) ||
          "";
        if (raw) {
          resultText = raw.length > 3600 ? raw.slice(0, 3600) + "\n…" : raw;
        }
      }
    } catch {
      // Fallback to state excerpt.
    }
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const taskSt = parseDetailIsoSec(
    task.started_at ?? task.created_at,
    nowSec - 8 * 3600
  );
  const taskEn = parseDetailIsoSec(task.ended_at, nowSec);
  const taskTref = resolveTaskTranscriptRef(state, task);
  const log = taskTref.path
    ? await sharedTranscriptDigestCache
        .getTaskProgress(
          task.task_id,
          task.cli,
          taskTref.path,
          taskTref.sessionId,
          taskSt,
          taskEn
        )
        .catch(() => [])
    : [];

  const crew: Record<string, Array<[number, string]>> = {};
  const waitingSet = new Set(
    (Array.isArray(task.waiting_on) ? task.waiting_on : []).map((w) =>
      String(w ?? "").trim()
    )
  );
  const children = Object.values(state.tasks ?? {})
    .filter((ch): ch is TaskRecord => {
      if (!ch || ch.task_id === task.task_id) {
        return false;
      }
      return (
        ch.parent_task_id === task.task_id ||
        (Boolean(task.work_id) && ch.owner_work_id === task.work_id) ||
        waitingSet.has(ch.task_id) ||
        (typeof ch.work_id === "string" && waitingSet.has(ch.work_id))
      );
    })
    .slice(0, 16);

  await Promise.all(
    children.map(async (ch) => {
      const ref = resolveTaskTranscriptRef(state, ch);
      if (!ref.path) {
        return;
      }
      const chSt = parseDetailIsoSec(
        ch.started_at ?? ch.created_at,
        nowSec - 8 * 3600
      );
      const chEn = parseDetailIsoSec(ch.ended_at, nowSec);
      const chLog = await sharedTranscriptDigestCache
        .getTaskProgress(
          ch.task_id,
          ch.cli,
          ref.path,
          ref.sessionId,
          chSt,
          chEn
        )
        .catch(() => []);
      if (chLog.length > 0) {
        crew[ch.task_id] = chLog;
      }
    })
  );

  return {
    type: "detailResult",
    itemId: req.itemId,
    kind: "task",
    status: task.status,
    excerpt: task.last_message_excerpt || "",
    resultText,
    errorReason: task.error_reason || "",
    resultPath: task.result_path || "",
    inbox: Array.isArray(task.inbox) ? task.inbox : [],
    digest: { log, crew },
  };
}

function summarizeExistingBatch(batch: BatchRecord) {
  return {
    existingBatchId: batch.batch_id,
    existingRevision: batch.revision ?? 1,
    existingItems: (batch.items ?? []).map((it) => ({
      itemId: it.item_id,
      sourceKey: it.source_key,
      sourceLabel: it.source_label,
      turnsText:
        Array.isArray(it.turns) && it.turns.length > 0
          ? `#${it.turns.join(",")}`
          : "",
      mode: it.mode,
      modeLabel:
        it.mode === "full_qa"
          ? "问答全文"
          : it.mode === "independent_review"
          ? "独立审查"
          : "只带索引",
    })),
  };
}

export async function handleDragStageTurn(
  hubClient: HubClient,
  state: HubState,
  req: {
    sourceKey: string;
    targetKey: string;
    replace?: boolean;
    expectedBatchId?: string;
    expectedRevision?: number;
  }
): Promise<{ message: Record<string, unknown>; mutated: boolean }> {
  const sourceKey = String(req.sourceKey ?? "").trim();
  const targetKey = String(req.targetKey ?? "").trim();
  if (!sourceKey || !targetKey || sourceKey === targetKey) {
    return {
      mutated: false,
      message: { type: "stageResult", ok: false, message: "无效的来源或目标会话" },
    };
  }
  const srcSess = state.sessions?.[sourceKey];
  const tgtSess = state.sessions?.[targetKey];
  if (!srcSess) {
    return {
      mutated: false,
      message: { type: "stageResult", ok: false, message: "未找到来源对话" },
    };
  }
  if (tgtSess && (tgtSess.closed || tgtSess.status === "closed")) {
    return {
      mutated: false,
      message: {
        type: "stageResult",
        ok: false,
        message: "目标对话已关闭，请先手动恢复原会话",
      },
    };
  }

  const existing = state.batches?.[targetKey];
  if (
    !req.replace &&
    existing &&
    existing.status === "staged" &&
    Array.isArray(existing.items) &&
    existing.items.length > 0
  ) {
    const srcLabel = resolveSessionDisplayLabel(srcSess, state.tasks);
    const tgtLabel = tgtSess ? resolveSessionDisplayLabel(tgtSess, state.tasks) : targetKey;
    return {
      mutated: false,
      message: {
        type: "stageConflict",
        sourceKey,
        targetKey,
        proposedDesc: `${srcLabel} 最新完整轮 → ${tgtLabel}`,
        ...summarizeExistingBatch(existing),
      },
    };
  }

  let roundNum: number | null =
    typeof srcSess.latest_complete_turn === "number" && srcSess.latest_complete_turn > 0
      ? srcSess.latest_complete_turn
      : typeof srcSess.turn_count === "number" && srcSess.turn_count > 0
      ? srcSess.turn_count
      : null;
  let roundFp: string | undefined = srcSess.latest_complete_turn_fp ?? undefined;
  let destBatchId = req.expectedBatchId ?? existing?.batch_id;
  let destRevision = req.expectedRevision ?? existing?.revision;
  let destEmpty = !existing || existing.status !== "staged" || !existing.items?.length;
  let snap: import("./types").PreviewSnapshot | undefined;
  let srcSig: [number, number] | undefined;

  if (typeof hubClient.latestRound === "function") {
    try {
      const lr = await hubClient.latestRound(sourceKey, targetKey, {
        includeSnapshot: true,
      });
      if (lr && lr.ok) {
        if (lr.target_closed) {
          return {
            mutated: false,
            message: {
              type: "stageResult",
              ok: false,
              message: "目标对话已关闭，请先手动恢复原会话",
            },
          };
        }
        roundNum = lr.latest_complete_turn ?? roundNum;
        roundFp = lr.latest_complete_turn_fp ?? roundFp;
        if (!req.replace) {
          destEmpty = Boolean(lr.dest_empty);
          if (lr.dest_batch_id) destBatchId = lr.dest_batch_id;
          if (typeof lr.dest_revision === "number") destRevision = lr.dest_revision;
        }
        if (lr.snapshot && typeof lr.snapshot.digest === "string") {
          snap = lr.snapshot;
        }
        if (Array.isArray(lr.source_transcript_sig) && lr.source_transcript_sig.length === 2) {
          srcSig = lr.source_transcript_sig;
        }
      }
    } catch {
      // Fallback to snapshot values.
    }
  }

  if (!roundNum || roundNum < 1) {
    return {
      mutated: false,
      message: {
        type: "stageResult",
        ok: false,
        message: "来源对话暂无完整问答轮次可待附",
      },
    };
  }

  const stageParams = {
    source: sourceKey,
    target: targetKey,
    mode: "full_qa" as PackingMode,
    turns: [roundNum],
    replace: Boolean(req.replace),
    expectedDestBatchId: destBatchId,
    expectedDestRevision: destRevision,
    expectedDestEmpty: req.replace ? false : destEmpty,
    expectedSourceTurnFp: roundFp,
    requireComplete: true,
    sourceTranscriptSig: srcSig,
  };

  const res =
    snap && typeof hubClient.stageWithSnapshot === "function"
      ? await hubClient.stageWithSnapshot(stageParams, snap)
      : await hubClient.stage(stageParams);

  if (!res.ok) {
    return {
      mutated: false,
      message: {
        type: "stageResult",
        ok: false,
        error: res.error,
        message: res.message || "待附失败",
      },
    };
  }

  return {
    mutated: true,
    message: {
      type: "stageResult",
      ok: true,
      batchId: res.batch.batch_id,
      itemId: res.item.item_id,
      revision: res.batch.revision ?? 1,
      targetKey,
      message: `已待附第 ${roundNum} 轮完整问答（未发送，可撤销）`,
    },
  };
}

function findStageableSessionForTask(
  task: TaskRecord,
  state: HubState
): { sessionKey: string; lastTurn: number } | null {
  const candidates: string[] = [];
  if (task.session_key) candidates.push(task.session_key);
  for (const s of Object.values(state.sessions ?? {})) {
    if (!s) continue;
    if (s.task_id === task.task_id) candidates.push(s.session_key);
    else if (
      task.native_session_id &&
      s.cli === task.cli &&
      s.session_id === task.native_session_id
    ) {
      candidates.push(s.session_key);
    }
  }
  for (const key of candidates) {
    const sess = state.sessions?.[key];
    if (!sess || !sess.transcript_path) continue;
    const raw = sess as unknown as Record<string, unknown>;
    if (raw.transcript_verified === false) continue;
    const turn =
      typeof sess.latest_complete_turn === "number" && sess.latest_complete_turn > 0
        ? sess.latest_complete_turn
        : typeof sess.turn_count === "number" && sess.turn_count > 0
        ? sess.turn_count
        : 0;
    if (turn > 0) {
      return { sessionKey: key, lastTurn: turn };
    }
  }
  return null;
}

export async function handleDragTaskHandoff(
  hubClient: HubClient,
  state: HubState,
  req: {
    taskId: string;
    targetKey: string;
    text: string;
    mode?: PackingMode;
    replace?: boolean;
    expectedBatchId?: string;
    expectedRevision?: number;
  }
): Promise<{ message: Record<string, unknown>; mutated: boolean }> {
  const taskId = String(req.taskId ?? "").trim();
  const targetKey = String(req.targetKey ?? "").trim();
  const text = String(req.text ?? "").trim();
  const task = taskId ? state.tasks?.[taskId] : undefined;
  if (!task || !targetKey) {
    return {
      mutated: false,
      message: { type: "stageResult", ok: false, message: "未找到任务或目标对话" },
    };
  }

  const stageable = findStageableSessionForTask(task, state);
  if (!stageable) {
    // Honest capability boundary: hub `stage` requires a source session with verified transcript & >= 1 turn.
    return {
      mutated: false,
      message: {
        type: "stageResult",
        ok: false,
        unsupported: true,
        draftText: text,
        message:
          "该已完成任务没有可暂存的关联会话转录。Hub 当前的 stage 命令必须指定含有效转录的来源会话，无法直接暂存纯任务草稿；可点击下方按钮复制到剪贴板。",
      },
    };
  }

  const existing = state.batches?.[targetKey];
  if (
    !req.replace &&
    existing &&
    existing.status === "staged" &&
    Array.isArray(existing.items) &&
    existing.items.length > 0
  ) {
    return {
      mutated: false,
      message: {
        type: "stageConflict",
        handoffTaskId: taskId,
        handoffText: text,
        targetKey,
        proposedDesc: `任务「${task.title || taskId}」交接草稿 → ${targetKey}`,
        ...summarizeExistingBatch(existing),
      },
    };
  }

  const evidenceFiles =
    typeof task.result_path === "string" && task.result_path.trim()
      ? [{ path: task.result_path.trim(), include_content: false }]
      : [];

  const res = await hubClient.stage({
    source: stageable.sessionKey,
    target: targetKey,
    mode: req.mode || "index_only",
    turns: [stageable.lastTurn],
    neutralPrompt: text,
    evidenceFiles,
    replace: Boolean(req.replace),
    expectedDestBatchId: req.expectedBatchId ?? existing?.batch_id,
    expectedDestRevision: req.expectedRevision ?? existing?.revision,
    expectedDestEmpty: req.replace ? false : !existing || !existing.items?.length,
  });

  if (!res.ok) {
    return {
      mutated: false,
      message: {
        type: "stageResult",
        ok: false,
        error: res.error,
        message: res.message || "任务交接待附失败",
      },
    };
  }

  return {
    mutated: true,
    message: {
      type: "stageResult",
      ok: true,
      batchId: res.batch.batch_id,
      itemId: res.item.item_id,
      revision: res.batch.revision ?? 1,
      targetKey,
      message: "已将任务交接草稿待附到目标下一问",
    },
  };
}

export async function handleCreateRoundtable(
  hubClient: HubClient,
  state: HubState,
  req: {
    cardId?: string;
    title: string;
    charterText: string;
    participants: readonly string[];
    cwd?: string;
  }
): Promise<{ ok: boolean; message: string }> {
  if (typeof hubClient.roundtableCreate !== "function") {
    return { ok: false, message: "当前 HubClient 不支持创建圆桌" };
  }
  const cwd =
    (typeof req.cwd === "string" && req.cwd.trim()) ||
    vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ||
    "";
  const res = await hubClient.roundtableCreate({
    title: req.title,
    charterText: req.charterText,
    participants: req.participants,
    cardId: req.cardId || null,
    cwd: cwd || null,
  });
  if (!res.ok) {
    void vscode.window.showErrorMessage(`创建圆桌失败：${res.message}`);
    return { ok: false, message: res.message };
  }
  void vscode.window.showInformationMessage(`已创建圆桌草稿：${req.title}（未启动参与者）`);
  return { ok: true, message: "已创建圆桌" };
}
