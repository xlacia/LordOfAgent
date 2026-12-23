import {
  HubState,
  RoundtableIndexRecord,
  RoundtableInspectSuccessResult,
  RoundtableMemberLockInfo,
  RoundtableUsageSummary,
  UsageSnapshotResult,
} from "./types";
import { isQuotaOnlyUnpricedModelTs, QUOTA_ONLY_COST_LABEL } from "./viewModel";

const TERMINAL_RT_STATUSES = new Set(["finished", "stopped"]);

export interface RoundtableParticipantBadgeVm {
  participantId: string;
  cli: string;
  isHost: boolean;
  state: string;
  stateLabel: string;
  tone: "ok" | "run" | "warn" | "err" | "muted";
  costText: string;
  estimatedSession: boolean;
  warnings: string[];
  partialPermissionDenied: boolean;
  taskId: string | null;
  workId: string | null;
  detached: boolean;
  latestExcerpt: string;
}

export interface RoundtablePropositionRowVm {
  id: string;
  version: number;
  kind: string;
  text: string;
  votesByParticipant: Record<string, { vote: string; version: number | null; note: string }>;
  unanimous: boolean;
}

export interface RoundtableIssueRowVm {
  id: string;
  status: string;
  impact: string;
  summary: string;
  originator: string;
  owner: string;
  roundOpened: number | null;
}

export interface RoundtableExperimentRowVm {
  id: string;
  title: string;
  whatToRun: string;
  status: string;
  endorsers: string[];
  objectors: string[];
  requiredCount: number;
  quorumMet: boolean;
}

export interface RoundtableEvidenceRowVm {
  id: string;
  label: string;
  citedBy: string[];
  isShared: boolean;
}

export interface RoundtableProviderPoolRowVm {
  pool: string;
  label: string;
}

export interface RoundtableExperimentUsageRowVm {
  label: string;
  cli: string;
  costText: string;
}

export interface RoundtableUiModel {
  roundtableId: string;
  title: string;
  cardId: string | null;
  status: string;
  statusLabel: string;
  outcome: string | null;
  isTerminal: boolean;
  currentRound: number;
  maxRounds: number;
  externalAttemptsUsed: number;
  maxExternalAttempts: number;
  experimentsRunCount: number;
  maxExperiments: number;
  openBlockers: number;
  openIssues: number;
  resolvedIssues: number;
  hostParticipantId: string;
  hostState: string;
  hostStateLabel: string;
  participants: RoundtableParticipantBadgeVm[];
  useParticipantTabs: boolean;
  costSummaryText: string;
  hasUnknownCost: boolean;
  providerPools: RoundtableProviderPoolRowVm[];
  experimentUsageRows: RoundtableExperimentUsageRowVm[];
  projectedNextRoundText: string | null;
  propositions: RoundtablePropositionRowVm[];
  issues: RoundtableIssueRowVm[];
  experiments: RoundtableExperimentRowVm[];
  evidence: RoundtableEvidenceRowVm[];
  warnings: string[];
  unexplainedRevisionsCount: number;
  agreementEligible: boolean;
  agreementUnmetConditions: string[];
  continuationCommand: string;
  includedTaskIds: string[];
  includedWorkIds: string[];
  revision: number;
}

function asRecordList(val: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(val)) {
    return val.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"));
  }
  if (val && typeof val === "object") {
    return Object.entries(val as Record<string, unknown>)
      .filter(([, v]) => Boolean(v && typeof v === "object"))
      .map(([k, v]) => ({ id: k, ...(v as Record<string, unknown>) }));
  }
  return [];
}

function escapeHtml(text: string): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Deterministic check matching core `find_active_roundtable_for_task`.
 * Returns lock info if taskId or workId belongs to an active non-detached roundtable member.
 */
export function findActiveRoundtableMemberLock(
  state: HubState | null | undefined,
  taskId?: string | null,
  workId?: string | null
): RoundtableMemberLockInfo | null {
  if (!state || !state.roundtables || typeof state.roundtables !== "object") {
    return null;
  }
  const cleanTid = typeof taskId === "string" && taskId.trim() ? taskId.trim() : null;
  const cleanWid = typeof workId === "string" && workId.trim() ? workId.trim() : null;
  if (!cleanTid && !cleanWid) {
    return null;
  }

  for (const [rtId, rt] of Object.entries(state.roundtables)) {
    if (!rt || typeof rt !== "object") continue;
    const status = String(rt.status ?? "").trim().toLowerCase();
    if (TERMINAL_RT_STATUSES.has(status)) {
      continue;
    }
    const rounds = Array.isArray(rt.rounds) ? rt.rounds : [];
    for (const rnd of rounds) {
      if (!rnd || typeof rnd !== "object") continue;
      const attempts = rnd.attempts && typeof rnd.attempts === "object" ? rnd.attempts : {};
      for (const [pid, attList] of Object.entries(attempts)) {
        if (!Array.isArray(attList)) continue;
        for (const att of attList) {
          if (!att || typeof att !== "object" || att.detached) continue;
          const attTid = typeof att.task_id === "string" ? att.task_id : null;
          const attWid = typeof att.work_id === "string" ? att.work_id : null;
          if ((cleanTid && attTid === cleanTid) || (cleanWid && attWid === cleanWid)) {
            return {
              roundtableId: rt.roundtable_id || rtId,
              round: Number(rnd.number ?? rt.current_round ?? 1),
              participantId: pid,
              taskId: attTid,
              workId: attWid,
            };
          }
        }
      }
    }
  }

  // Fallback to explicit provenance fields if task/work record carries roundtable_id on active RT
  const taskRec = cleanTid && state.tasks ? state.tasks[cleanTid] : undefined;
  const workRec = cleanWid && state.works ? state.works[cleanWid] : undefined;
  const provRtId =
    (typeof taskRec?.roundtable_id === "string" && taskRec.roundtable_id.trim()) ||
    (typeof workRec?.roundtable_id === "string" && workRec.roundtable_id.trim()) ||
    null;
  if (provRtId && state.roundtables[provRtId]) {
    const rt = state.roundtables[provRtId];
    if (!TERMINAL_RT_STATUSES.has(String(rt.status ?? "").toLowerCase())) {
      return {
        roundtableId: provRtId,
        round: Number(taskRec?.roundtable_round ?? workRec?.roundtable_round ?? rt.current_round ?? 1),
        participantId: String(
          taskRec?.roundtable_participant ?? workRec?.roundtable_participant ?? "reviewer"
        ),
        taskId: cleanTid,
        workId: cleanWid,
      };
    }
  }
  return null;
}

export function computeRoundtableSignature(state: HubState | null | undefined): string {
  const rts = state?.roundtables;
  if (!rts || typeof rts !== "object") {
    return "rt:0";
  }
  const keys = Object.keys(rts).sort();
  if (keys.length === 0) {
    return "rt:0";
  }
  const parts: string[] = [`rt:${keys.length}`];
  for (const k of keys) {
    const r = rts[k];
    if (!r) continue;
    parts.push(
      `${k}:${r.revision ?? 0}:${r.status ?? ""}:${r.outcome ?? ""}:${r.current_round ?? 0}:${r.open_blockers ?? 0}:${r.external_attempts_used ?? 0}:${r.updated_at ?? ""}`
    );
  }
  return parts.join("|");
}

function formatRtStatusLabel(status: string, outcome?: string | null): string {
  if (status === "finished") {
    switch (outcome) {
      case "agreed":
        return "已达成共识";
      case "action_agreed":
        return "行动一致";
      case "evidence_needed":
        return "待补充证据";
      case "disputed":
        return "明确分歧";
      case "stalled":
        return "讨论停滞";
      case "budget_reached":
        return "已达预算上限";
      case "incomplete":
        return "未完整收尾";
      default:
        return "已结束";
    }
  }
  switch (status) {
    case "stopped":
      return "已停止";
    case "created":
    case "awaiting_host":
      return "待主持人提交";
    case "dispatching":
    case "collecting":
      return "评审进行中";
    case "round_complete":
      return "本轮已收齐";
    case "attention_required":
      return "需人工关注";
    case "recovery_required":
      return "需恢复确认";
    default:
      return status || "进行中";
  }
}

function formatParticipantState(rawState: string): {
  label: string;
  tone: "ok" | "run" | "warn" | "err" | "muted";
} {
  switch (rawState) {
    case "submitted":
    case "completed":
    case "finished":
      return { label: "已提交", tone: "ok" };
    case "running":
    case "launching":
    case "starting":
    case "dispatching":
      return { label: "运行中", tone: "run" };
    case "awaiting_answer":
      return { label: "待提交", tone: "warn" };
    case "reviewing_results":
      return { label: "审阅结果中", tone: "warn" };
    case "waiting_approval":
    case "attention_required":
      return { label: "待审批", tone: "warn" };
    case "failed":
    case "error":
    case "ambiguous":
      return { label: "失败", tone: "err" };
    case "detached":
      return { label: "已分离", tone: "muted" };
    case "stopped":
    case "cancelled":
      return { label: "已停止", tone: "muted" };
    case "deferred":
    case "queued":
      return { label: "等待中", tone: "muted" };
    default:
      return { label: rawState || "待开始", tone: "muted" };
  }
}

function formatParticipantCost(
  costUsd: number | null | undefined,
  estimatedSession: boolean,
  options?: {
    quotaOnly?: boolean;
    weeklySharePct?: number | null;
    notCountedHost?: boolean;
    noUsage?: boolean;
    unmeasured?: boolean;
    sharedChargedUnder?: string | null;
  }
): string {
  if (options?.notCountedHost) {
    return "不计入（用户交互会话）";
  }
  if (options?.sharedChargedUnder) {
    return `已计入 ${options.sharedChargedUnder}（不重复计费）`;
  }
  if (options?.unmeasured) {
    return "未绑定任务（未计费）";
  }
  if (options?.noUsage) {
    return "$0.0000 · 无用量";
  }
  if (typeof costUsd === "number" && Number.isFinite(costUsd)) {
    const formatted = `$${costUsd.toFixed(4)}`;
    return estimatedSession ? `~${formatted} (session est.)` : formatted;
  }
  if (options?.quotaOnly) {
    if (
      typeof options.weeklySharePct === "number" &&
      Number.isFinite(options.weeklySharePct)
    ) {
      return `周占比 ${options.weeklySharePct.toFixed(2)}% · ${QUOTA_ONLY_COST_LABEL}`;
    }
    return QUOTA_ONLY_COST_LABEL;
  }
  return "unknown";
}

export function buildRoundtableUiModel(
  rt: RoundtableIndexRecord,
  state: HubState,
  inspect?: RoundtableInspectSuccessResult | null,
  usageSnapshot?: UsageSnapshotResult | null
): RoundtableUiModel {
  const status = String(rt.status ?? "created");
  const outcome = rt.outcome ? String(rt.outcome) : null;
  const isTerminal = TERMINAL_RT_STATUSES.has(status.toLowerCase());
  const hostPid = String(rt.host?.participant_id ?? rt.participants?.[0] ?? "claude");
  const hostCli = String(rt.host?.cli ?? "claude");
  const orderedParticipants =
    Array.isArray(rt.participants) && rt.participants.length > 0
      ? [...rt.participants]
      : [hostPid, ...Object.keys(rt.reviewers ?? {})];

  const rounds = Array.isArray(rt.rounds) ? rt.rounds : [];
  const latestRound = rounds.length > 0 ? rounds[rounds.length - 1] : null;
  const participantStates = inspect?.participant_states ?? {};
  const usage: RoundtableUsageSummary = inspect?.usage ?? {};
  const usageByPid = usage.by_participant ?? {};
  const latestResponses = inspect?.latest_responses ?? {};

  // Collect all included task/work IDs for zero double-counting
  const includedTaskSet = new Set<string>(
    Array.isArray(usage.included_task_ids) ? usage.included_task_ids : []
  );
  const includedWorkSet = new Set<string>(
    Array.isArray(usage.included_work_ids) ? usage.included_work_ids : []
  );
  for (const rnd of rounds) {
    const atts = rnd?.attempts ?? {};
    for (const attList of Object.values(atts)) {
      if (!Array.isArray(attList)) continue;
      for (const att of attList) {
        if (att?.task_id) includedTaskSet.add(String(att.task_id));
        if (att?.work_id) includedWorkSet.add(String(att.work_id));
      }
    }
  }

  // Truthful host state: directly from inspect.participant_states[hostPid], never fabricated as running process
  let rawHostState =
    typeof participantStates[hostPid]?.state === "string"
      ? String(participantStates[hostPid].state)
      : "";
  if (!rawHostState) {
    if (status === "finished") rawHostState = "finished";
    else if (status === "stopped") rawHostState = "stopped";
    else if (status === "round_complete") rawHostState = "reviewing_results";
    else if (latestRound?.host_answer?.sealed) rawHostState = "submitted";
    else rawHostState = "awaiting_answer";
  }

  const allWarnings: string[] = [];
  const participants: RoundtableParticipantBadgeVm[] = [];
  let knownSum = 0;
  let anyKnownCost = false;
  let anyUnknownCost = Boolean(usage.has_unknown_cost);
  let anyQuotaOnlyCost = false;
  const validSnap = usageSnapshot && usageSnapshot.ok ? usageSnapshot : null;

  for (const pid of orderedParticipants) {
    const isHost = pid === hostPid;
    const revSpec = rt.reviewers?.[pid];
    const cli = isHost ? hostCli : String(revSpec?.cli ?? revSpec?.to ?? pid);
    const pStateObj = participantStates[pid] ?? {};
    let pState = typeof pStateObj.state === "string" ? String(pStateObj.state) : "";

    const roundAttempts = latestRound?.attempts?.[pid] ?? [];
    const latestAtt =
      roundAttempts.length > 0 ? roundAttempts[roundAttempts.length - 1] : null;
    const attTaskId = latestAtt?.task_id ? String(latestAtt.task_id) : null;
    const attWorkId = latestAtt?.work_id ? String(latestAtt.work_id) : null;
    const linkedTask = attTaskId ? state.tasks?.[attTaskId] : undefined;

    if (!pState) {
      if (isHost) {
        pState = rawHostState;
      } else if (latestAtt) {
        if (latestAtt.detached) pState = "detached";
        else if (linkedTask?.status) pState = String(linkedTask.status);
        else pState = String(latestAtt.status ?? "queued");
      } else {
        pState = isTerminal ? status : "awaiting_answer";
      }
    }

    const fmt = formatParticipantState(pState);
    const pUsage = usageByPid[pid];
    const pUsageAny = pUsage as Record<string, unknown> | undefined;
    let costUsd: number | null =
      pUsage && typeof pUsage.cost_usd === "number" && Number.isFinite(pUsage.cost_usd)
        ? pUsage.cost_usd
        : null;
    if (
      costUsd === null &&
      !pUsage &&
      linkedTask?.usage &&
      typeof linkedTask.usage.cost_usd === "number" &&
      Number.isFinite(linkedTask.usage.cost_usd)
    ) {
      costUsd = linkedTask.usage.cost_usd;
    }

    // Collect all task IDs belonging to this participant across rounds
    const pTaskIds: string[] = [];
    const pAttemptsArr = Array.isArray(pUsageAny?.attempts)
      ? (pUsageAny!.attempts as Array<Record<string, unknown>>)
      : [];
    for (const a of pAttemptsArr) {
      if (typeof a?.task_id === "string" && a.task_id.trim() && !pTaskIds.includes(a.task_id.trim())) {
        pTaskIds.push(a.task_id.trim());
      }
    }
    for (const rnd of rounds) {
      const rAtts = rnd?.attempts?.[pid];
      if (!Array.isArray(rAtts)) continue;
      for (const a of rAtts) {
        if (typeof a?.task_id === "string" && a.task_id.trim() && !pTaskIds.includes(a.task_id.trim())) {
          pTaskIds.push(a.task_id.trim());
        }
      }
    }

    // Manual price in snapshot takes precedence over missing inspect cost
    if (costUsd === null && validSnap && pTaskIds.length > 0) {
      const snapCosts = pTaskIds.map((tid) => validSnap.tasks?.[tid]?.cost_usd);
      if (snapCosts.every((c): c is number => typeof c === "number" && Number.isFinite(c))) {
        costUsd = snapCosts.reduce((acc, c) => acc + c, 0);
      }
    }

    // Weekly share % (primary metric for quota-only agy participants)
    // Never combine percentages across different calibrated (home, pool, reset) denominators!
    let pWeeklySharePct: number | null =
      pUsageAny?.quota_status === "mixed_denominators"
        ? null
        : typeof pUsageAny?.weekly_share_pct === "number" && Number.isFinite(pUsageAny.weekly_share_pct)
        ? (pUsageAny.weekly_share_pct as number)
        : null;
    if (
      pWeeklySharePct === null &&
      pUsageAny?.quota_status !== "mixed_denominators" &&
      validSnap &&
      pTaskIds.length > 0
    ) {
      const snapRecs = pTaskIds.map((tid) => validSnap.tasks?.[tid] as Record<string, unknown> | undefined);
      const snapPoolKeys = new Set(
        snapRecs
          .map((r) => (typeof r?.weekly_share_pool_key === "string" ? r.weekly_share_pool_key.trim() : ""))
          .filter(Boolean)
      );
      const snapShares = snapRecs.map((r) => r?.weekly_share_pct);
      if (
        snapPoolKeys.size <= 1 &&
        snapShares.every((s): s is number => typeof s === "number" && Number.isFinite(s))
      ) {
        pWeeklySharePct = Math.round(snapShares.reduce((acc, s) => acc + s, 0) * 100) / 100;
      }
    }

    // Detect quota-only agy codenames (strict: agy + completed LiteLLM negative-cache, never manual priced, never unknown codex/claude)
    let isQuotaOnly = false;
    if (costUsd === null && cli.toLowerCase() === "agy") {
      if (pUsageAny?.cost_status === "quota_only" || pUsageAny?.quota_only_pricing === true) {
        isQuotaOnly = true;
      } else if (validSnap && pTaskIds.length > 0) {
        const snapTaskRecs = pTaskIds
          .map((tid) => validSnap.tasks?.[tid])
          .filter((r): r is NonNullable<typeof r> => Boolean(r));
        if (
          snapTaskRecs.length === pTaskIds.length &&
          snapTaskRecs.every(
            (r) =>
              r.quota_only_pricing === true ||
              r.cost_status === "quota_only" ||
              (r.cost_usd !== null && Number.isFinite(r.cost_usd))
          ) &&
          snapTaskRecs.some((r) => r.quota_only_pricing === true || r.cost_status === "quota_only")
        ) {
          isQuotaOnly = true;
        }
      }
      if (!isQuotaOnly && validSnap?.pricing) {
        const candModel =
          (typeof linkedTask?.usage?.model === "string" && linkedTask.usage.model.trim()
            ? linkedTask.usage.model.trim()
            : null) ??
          (typeof linkedTask?.model === "string" && linkedTask.model.trim()
            ? linkedTask.model.trim()
            : null) ??
          (typeof (revSpec?.target_snapshot as Record<string, unknown> | undefined)?.resolvedModel === "string"
            ? String((revSpec?.target_snapshot as Record<string, unknown>).resolvedModel).trim()
            : null);
        if (candModel && isQuotaOnlyUnpricedModelTs(validSnap.pricing, "agy", candModel)) {
          isQuotaOnly = true;
        }
      }
    }

    const estSession = Boolean(pUsage?.estimated_session_level);
    const notCountedHost =
      isHost &&
      (Boolean(pUsage?.not_counted) ||
        pUsage?.cost_status === "not_counted_host_session");
    if (costUsd !== null) {
      knownSum += costUsd;
      anyKnownCost = true;
    } else if (notCountedHost) {
      // Host usage is the user's interactive session: neither known nor unknown.
    } else if (isQuotaOnly) {
      anyQuotaOnlyCost = true;
    } else {
      anyUnknownCost = true;
    }

    const pWarnings: string[] = [];
    if (Array.isArray(revSpec?.warnings)) {
      for (const w of revSpec.warnings) {
        if (typeof w === "string" && w.trim()) {
          pWarnings.push(w.trim());
          if (!allWarnings.includes(w.trim())) {
            allWarnings.push(w.trim());
          }
        }
      }
    }
    const partialPerm = Boolean(
      latestAtt?.partial_permission_denied || linkedTask?.partial_permission_denied
    );
    if (partialPerm) {
      const pw = `${pid}: 部分权限被拒，结论不可计入共识`;
      pWarnings.push(pw);
      if (!allWarnings.includes(pw)) allWarnings.push(pw);
    }

    const respObj = latestResponses[pid] ?? {};
    const excerptRaw =
      typeof respObj.excerpt === "string"
        ? respObj.excerpt
        : typeof respObj.text === "string"
        ? respObj.text.slice(0, 240)
        : typeof linkedTask?.last_message_excerpt === "string"
        ? linkedTask.last_message_excerpt
        : "";

    const isNoUsageParticipant =
      !isHost &&
      (pUsageAny?.cost_status === "no_usage" ||
        (costUsd === 0 && pUsageAny?.observation_quality === "no_usage"));
    participants.push({
      participantId: pid,
      cli,
      isHost,
      state: pState,
      stateLabel: fmt.label,
      tone: fmt.tone,
      costText: formatParticipantCost(costUsd, estSession, {
        quotaOnly: isQuotaOnly,
        weeklySharePct: pWeeklySharePct,
        notCountedHost,
        noUsage: isNoUsageParticipant,
      }),
      estimatedSession: estSession,
      warnings: pWarnings,
      partialPermissionDenied: partialPerm,
      taskId: attTaskId,
      workId: attWorkId,
      detached: Boolean(latestAtt?.detached),
      latestExcerpt: excerptRaw,
    });
  }

  const experimentUsageRows: RoundtableExperimentUsageRowVm[] = [];
  const expUsageAtts = Array.isArray(usage.experiments?.attempts)
    ? usage.experiments!.attempts!
    : [];
  for (const ea of expUsageAtts) {
    if (!ea || typeof ea !== "object") continue;
    const eaRec = ea as Record<string, unknown>;
    const eCli = String(eaRec.cli ?? "-");
    const eTid = typeof eaRec.task_id === "string" && eaRec.task_id.trim() ? eaRec.task_id.trim() : null;
    const snapExpTask = eTid && validSnap ? (validSnap.tasks?.[eTid] as Record<string, unknown> | undefined) : undefined;

    if (eaRec.shared_task_deduplicated === true || eaRec.cost_status === "shared_task_deduplicated") {
      const chargedUnder = String(eaRec.charged_under ?? "先前尝试");
      experimentUsageRows.push({
        label: `实验 ${String(eaRec.exp_id ?? "exp")}`,
        cli: eCli,
        costText: formatParticipantCost(null, false, { sharedChargedUnder: chargedUnder }),
      });
      continue;
    }
    if (eaRec.unmeasured === true || eaRec.cost_status === "unmeasured") {
      anyUnknownCost = true;
      experimentUsageRows.push({
        label: `实验 ${String(eaRec.exp_id ?? "exp")}`,
        cli: eCli,
        costText: formatParticipantCost(null, false, { unmeasured: true }),
      });
      continue;
    }

    let eCost: number | null =
      typeof eaRec.cost_usd === "number" && Number.isFinite(eaRec.cost_usd)
        ? (eaRec.cost_usd as number)
        : null;
    if (
      eCost === null &&
      snapExpTask &&
      typeof snapExpTask.cost_usd === "number" &&
      Number.isFinite(snapExpTask.cost_usd)
    ) {
      eCost = snapExpTask.cost_usd as number;
    }
    const eWeeklySharePct: number | null =
      typeof eaRec.weekly_share_pct === "number" && Number.isFinite(eaRec.weekly_share_pct)
        ? (eaRec.weekly_share_pct as number)
        : snapExpTask &&
          typeof snapExpTask.weekly_share_pct === "number" &&
          Number.isFinite(snapExpTask.weekly_share_pct)
        ? (snapExpTask.weekly_share_pct as number)
        : null;
    const eNoUsage =
      eaRec.cost_status === "no_usage" ||
      eaRec.observation_quality === "no_usage" ||
      snapExpTask?.cost_status === "no_usage";

    let eQuotaOnly = false;
    if (eCost === null && eCli.toLowerCase() === "agy") {
      if (
        eaRec.cost_status === "quota_only" ||
        eaRec.quota_only_pricing === true ||
        snapExpTask?.cost_status === "quota_only" ||
        snapExpTask?.quota_only_pricing === true
      ) {
        eQuotaOnly = true;
      } else if (validSnap?.pricing) {
        const candExpModel =
          (typeof eaRec.model === "string" && eaRec.model.trim() ? eaRec.model.trim() : null) ??
          (typeof snapExpTask?.model === "string" && snapExpTask.model.trim()
            ? snapExpTask.model.trim()
            : null);
        if (candExpModel && isQuotaOnlyUnpricedModelTs(validSnap.pricing, "agy", candExpModel)) {
          eQuotaOnly = true;
        }
      }
    }

    if (eCost !== null) {
      knownSum += eCost;
      anyKnownCost = true;
    } else if (eQuotaOnly) {
      anyQuotaOnlyCost = true;
    } else {
      anyUnknownCost = true;
    }
    experimentUsageRows.push({
      label: `实验 ${String(eaRec.exp_id ?? "exp")}`,
      cli: eCli,
      costText: formatParticipantCost(eCost, false, {
        quotaOnly: eQuotaOnly,
        weeklySharePct: eWeeklySharePct,
        noUsage: eNoUsage,
      }),
    });
  }

  const totalKnown =
    typeof usage.total_known_cost_usd === "number" &&
    Number.isFinite(usage.total_known_cost_usd)
      ? usage.total_known_cost_usd
      : typeof usage.known_cost_usd === "number" &&
        Number.isFinite(usage.known_cost_usd)
      ? usage.known_cost_usd
      : anyKnownCost
      ? knownSum
      : null;
  let costSummaryText = "unknown";
  if (totalKnown !== null && !anyUnknownCost && !anyQuotaOnlyCost) {
    costSummaryText = `$${totalKnown.toFixed(4)}`;
  } else if (totalKnown !== null && !anyUnknownCost && anyQuotaOnlyCost) {
    costSummaryText = `$${totalKnown.toFixed(4)} + ${QUOTA_ONLY_COST_LABEL}`;
  } else if (totalKnown === null && !anyUnknownCost && anyQuotaOnlyCost) {
    costSummaryText = QUOTA_ONLY_COST_LABEL;
  } else if (totalKnown !== null && anyUnknownCost) {
    costSummaryText = `$${totalKnown.toFixed(4)} + unknown`;
  }

  const providerPools: RoundtableProviderPoolRowVm[] = [];
  if (usage.by_provider_pool && typeof usage.by_provider_pool === "object") {
    for (const [pool, pInfo] of Object.entries(usage.by_provider_pool)) {
      if (!pInfo || typeof pInfo !== "object") continue;
      const pRec = pInfo as Record<string, unknown>;
      const displayPool =
        typeof pRec.display_label === "string" && pRec.display_label.trim()
          ? pRec.display_label.trim()
          : pool;
      const pct =
        typeof pRec.weekly_share_pct === "number" && Number.isFinite(pRec.weekly_share_pct)
          ? `${pRec.weekly_share_pct.toFixed(2)}%`
          : typeof pRec.share_pct === "number" && Number.isFinite(pRec.share_pct)
          ? `${pRec.share_pct.toFixed(1)}%`
          : typeof pRec.cost_usd === "number" && Number.isFinite(pRec.cost_usd)
          ? `$${pRec.cost_usd.toFixed(4)}`
          : "unknown";
      providerPools.push({ pool: displayPool, label: `${displayPool}: ${pct}` });
    }
  }

  let projectedNextRoundText: string | null = null;
  if (usage.projected_next_round && typeof usage.projected_next_round === "object") {
    const pnr = usage.projected_next_round as Record<string, unknown>;
    if (typeof pnr.estimated_cost_usd === "number" && Number.isFinite(pnr.estimated_cost_usd)) {
      projectedNextRoundText = `下一轮预估 ~$${pnr.estimated_cost_usd.toFixed(4)}`;
    } else if (
      typeof pnr.estimated_external_cost_usd === "number" &&
      Number.isFinite(pnr.estimated_external_cost_usd)
    ) {
      projectedNextRoundText = `下一轮预估 ~$${pnr.estimated_external_cost_usd.toFixed(4)}`;
    } else if (pnr.cost_unknown || pnr.available === false) {
      projectedNextRoundText =
        !anyUnknownCost && anyQuotaOnlyCost
          ? `下一轮预估：${QUOTA_ONLY_COST_LABEL}`
          : "下一轮预估: unknown";
    }
  }

  const propositions: RoundtablePropositionRowVm[] = asRecordList(inspect?.propositions).map((p) => {
    const votesRaw = (p.votes && typeof p.votes === "object"
      ? p.votes
      : {}) as Record<string, Record<string, unknown>>;
    const votesByParticipant: Record<
      string,
      { vote: string; version: number | null; note: string }
    > = {};
    let acceptedAll = orderedParticipants.length > 0;
    const pVer = Number(p.version ?? 1);
    for (const pid of orderedParticipants) {
      const v = votesRaw[pid];
      const voteStr = typeof v?.vote === "string" ? v.vote : "—";
      const vVer = typeof v?.version === "number" ? v.version : null;
      const note = typeof v?.note === "string" ? v.note : "";
      votesByParticipant[pid] = { vote: voteStr, version: vVer, note };
      if (voteStr !== "accept" || (vVer !== null && vVer !== pVer)) {
        acceptedAll = false;
      }
    }
    return {
      id: String(p.id ?? ""),
      version: pVer,
      kind: String(p.kind ?? "claim"),
      text: String(p.text ?? ""),
      votesByParticipant,
      unanimous: acceptedAll,
    };
  });

  const issues: RoundtableIssueRowVm[] = asRecordList(inspect?.issues).map((i) => ({
    id: String(i.id ?? ""),
    status: String(i.status ?? "open"),
    impact: String(i.impact ?? "blocking"),
    summary: String(i.summary ?? i.text ?? ""),
    originator: String(i.originator ?? ""),
    owner: String(i.owner ?? i.originator ?? ""),
    roundOpened: typeof i.round_opened === "number" ? i.round_opened : null,
  }));

  const reqQuorum = Number(rt.experiment_quorum?.required_count ?? Math.floor(orderedParticipants.length / 2) + 1);
  const experiments: RoundtableExperimentRowVm[] = asRecordList(inspect?.experiments).map((e) => {
    const endorsers = Array.isArray(e.endorsers) ? e.endorsers.map(String) : [];
    const objectors = Array.isArray(e.objectors)
      ? e.objectors.map((o) =>
          typeof o === "string"
            ? o
            : typeof o === "object" && o !== null
            ? String((o as Record<string, unknown>).participant ?? "")
            : ""
        ).filter(Boolean)
      : [];
    const req = Number(e.required_count ?? reqQuorum);
    return {
      id: String(e.id ?? ""),
      title: String(e.title ?? e.id ?? ""),
      whatToRun: String(e.what_to_run ?? ""),
      status: String(e.status ?? "proposed"),
      endorsers,
      objectors,
      requiredCount: req,
      quorumMet: Boolean(e.quorum_met ?? endorsers.length >= req),
    };
  });

  const evidence: RoundtableEvidenceRowVm[] = asRecordList(inspect?.evidence).map((ev) => {
    const citedBy = Array.isArray(ev.cited_by) ? ev.cited_by.map(String) : [];
    return {
      id: String(ev.id ?? ev.path ?? ""),
      label: String(ev.label ?? ev.path ?? ev.id ?? ""),
      citedBy,
      isShared: citedBy.length > 1,
    };
  });

  const openBlockers = Number(
    rt.counters?.open_blockers ??
      rt.open_blockers ??
      issues.filter((i) => i.status !== "resolved" && i.status !== "superseded" && i.impact === "blocking").length
  );
  const openIssues = Number(
    rt.counters?.open_issues ??
      issues.filter((i) => i.status !== "resolved" && i.status !== "superseded").length
  );
  const resolvedIssues = Number(
    rt.counters?.resolved_issues ??
      issues.filter((i) => i.status === "resolved").length
  );

  const curRound = Number(rt.current_round ?? 1);
  const maxRounds = Number(rt.limits?.max_rounds ?? 3);
  const maxAttempts = Number(rt.limits?.max_external_attempts ?? Math.max(1, orderedParticipants.length - 1) * maxRounds);
  const maxExps = Number(rt.limits?.max_experiments ?? 2);
  const nextRoundNum = status === "round_complete" ? curRound + 1 : curRound;
  const continuationCommand =
    status === "round_complete"
      ? `hub roundtable read ${rt.roundtable_id} --round ${curRound} && hub roundtable prepare ${rt.roundtable_id} --round ${nextRoundNum}`
      : `hub roundtable start ${rt.roundtable_id} --round ${curRound} --host-answer-file <answer.md>`;

  return {
    roundtableId: rt.roundtable_id,
    title: rt.title || rt.roundtable_id,
    cardId: rt.card_id ?? null,
    status,
    statusLabel: formatRtStatusLabel(status, outcome),
    outcome,
    isTerminal,
    currentRound: curRound,
    maxRounds,
    externalAttemptsUsed: Number(rt.external_attempts_used ?? 0),
    maxExternalAttempts: maxAttempts,
    experimentsRunCount: Number(rt.experiments_run_count ?? rt.counters?.experiments_run ?? 0),
    maxExperiments: maxExps,
    openBlockers,
    openIssues,
    resolvedIssues,
    hostParticipantId: hostPid,
    hostState: rawHostState,
    hostStateLabel: formatParticipantState(rawHostState).label,
    participants,
    useParticipantTabs: participants.length > 3,
    costSummaryText,
    hasUnknownCost: anyUnknownCost,
    providerPools,
    experimentUsageRows,
    projectedNextRoundText,
    propositions,
    issues,
    experiments,
    evidence,
    warnings: allWarnings,
    unexplainedRevisionsCount: Array.isArray(inspect?.unexplained_revisions)
      ? inspect.unexplained_revisions.length
      : 0,
    agreementEligible: Boolean(inspect?.agreement_eligible),
    agreementUnmetConditions: Array.isArray(inspect?.agreement_unmet_conditions)
      ? inspect.agreement_unmet_conditions.map(String)
      : [],
    continuationCommand,
    includedTaskIds: Array.from(includedTaskSet),
    includedWorkIds: Array.from(includedWorkSet),
    revision: Number(rt.revision ?? 0),
  };
}

export function buildAllRoundtableUiModels(
  state: HubState,
  inspectCache?: ReadonlyMap<string, RoundtableInspectSuccessResult>,
  usageSnapshot?: UsageSnapshotResult | null
): RoundtableUiModel[] {
  const rts = state.roundtables;
  if (!rts || typeof rts !== "object") {
    return [];
  }
  const items = Object.values(rts)
    .filter((r): r is RoundtableIndexRecord => Boolean(r && r.roundtable_id))
    .map((r) => buildRoundtableUiModel(r, state, inspectCache?.get(r.roundtable_id) ?? null, usageSnapshot));
  // Active roundtables first, newest updated first
  items.sort((a, b) => {
    if (a.isTerminal !== b.isTerminal) {
      return a.isTerminal ? 1 : -1;
    }
    const ra = rts[a.roundtableId]?.updated_at ?? "";
    const rb = rts[b.roundtableId]?.updated_at ?? "";
    if (ra !== rb) return rb.localeCompare(ra);
    return a.roundtableId.localeCompare(b.roundtableId);
  });
  return items;
}

export function collectRoundtableIncludedIds(items: readonly RoundtableUiModel[]): {
  taskIds: Set<string>;
  workIds: Set<string>;
} {
  const taskIds = new Set<string>();
  const workIds = new Set<string>();
  for (const it of items) {
    for (const tid of it.includedTaskIds) taskIds.add(tid);
    for (const wid of it.includedWorkIds) workIds.add(wid);
  }
  return { taskIds, workIds };
}

function renderParticipantBadgesHtml(item: RoundtableUiModel): string {
  return item.participants
    .map((p) => {
      const hostTag = p.isHost ? "·主持" : "";
      const warnMark = p.warnings.length > 0 ? " ⚠" : "";
      return `<span class="rt-pbadge rt-tone-${p.tone}" data-rt-participant="${escapeHtml(
        p.participantId
      )}" title="${escapeHtml(
        `${p.participantId} (${p.cli}) · ${p.stateLabel} · 费用 ${p.costText}${
          p.warnings.length > 0 ? " · " + p.warnings.join("; ") : ""
        }`
      )}">${escapeHtml(p.participantId)}${hostTag}: ${escapeHtml(p.stateLabel)}${warnMark}</span>`;
    })
    .join("");
}

function renderIssueFirstDetailsHtml(
  item: RoundtableUiModel,
  activeTab: "discussion" | "evidence" | "cost" | "participants",
  selectedParticipantId?: string
): string {
  const rtEsc = escapeHtml(item.roundtableId);

  const warningsHtml =
    item.warnings.length > 0 || item.unexplainedRevisionsCount > 0
      ? `<div class="rt-warn-box">${item.warnings
          .map((w) => `<div>⚠ ${escapeHtml(w)}</div>`)
          .join("")}${
          item.unexplainedRevisionsCount > 0
            ? `<div>⚠ ${item.unexplainedRevisionsCount} 项未解释的立场修改</div>`
            : ""
        }</div>`
      : "";

  let tabBodyHtml = "";
  if (activeTab === "discussion") {
    const propsHtml =
      item.propositions.length > 0
        ? `<div class="rt-subhead">候选命题（按参与方逐行核对）</div>
          <table class="rt-table">
            <thead><tr><th>命题</th><th>版本</th><th>参与方立场</th></tr></thead>
            <tbody>${item.propositions
              .map(
                (prop) => `<tr>
                  <td><b>${escapeHtml(prop.id)}</b> ${escapeHtml(prop.text)}</td>
                  <td>v${prop.version}</td>
                  <td><div class="rt-vote-rows">${item.participants
                    .map((p) => {
                      const v = prop.votesByParticipant[p.participantId];
                      return `<div class="rt-vote-row"><span class="rt-vote-pid">${escapeHtml(
                        p.participantId
                      )}</span>: <span class="rt-vote-val">${escapeHtml(
                        v?.vote ?? "—"
                      )}</span>${
                        v?.version !== null && v?.version !== undefined
                          ? ` <span class="muted">(v${v.version})</span>`
                          : ""
                      }</div>`;
                    })
                    .join("")}</div></td>
                </tr>`
              )
              .join("")}</tbody>
          </table>`
        : `<div class="rt-empty-note">暂无候选命题</div>`;

    const issuesHtml =
      item.issues.length > 0
        ? `<div class="rt-subhead">议题台账（阻塞 ${item.openBlockers} · 已解决 ${item.resolvedIssues}）</div>
          <div class="rt-issue-list">${item.issues
            .map(
              (iss) => `<div class="rt-issue-row">
                <span class="rt-pill">${escapeHtml(iss.id)}</span>
                <span class="rt-pill">${escapeHtml(iss.impact)}/${escapeHtml(iss.status)}</span>
                <span class="rt-issue-text">${escapeHtml(iss.summary)}</span>
                <span class="muted">(${escapeHtml(iss.originator)})</span>
              </div>`
            )
            .join("")}</div>`
        : `<div class="rt-empty-note">暂无议题记录</div>`;

    tabBodyHtml = `${propsHtml}${issuesHtml}`;
  } else if (activeTab === "evidence") {
    const expHtml =
      item.experiments.length > 0
        ? `<div class="rt-subhead">实验法定人数（已跑 ${item.experimentsRunCount}/${item.maxExperiments}）</div>
          <div class="rt-exp-list">${item.experiments
            .map(
              (ex) => `<div class="rt-issue-row">
                <span class="rt-pill">${escapeHtml(ex.id)}</span>
                <span class="rt-pill">${ex.endorsers.length}/${ex.requiredCount} 赞成${
                ex.quorumMet ? " ✓" : ""
              }</span>
                <span class="rt-issue-text">${escapeHtml(ex.title || ex.whatToRun)}</span>
                ${
                  ex.objectors.length > 0
                    ? `<span class="muted">反对: ${escapeHtml(ex.objectors.join(", "))}</span>`
                    : ""
                }
              </div>`
            )
            .join("")}</div>`
        : `<div class="rt-empty-note">暂无实验提案</div>`;
    const evHtml =
      item.evidence.length > 0
        ? `<div class="rt-subhead">共享证据</div>
          <div class="rt-issue-list">${item.evidence
            .map(
              (ev) => `<div class="rt-issue-row">
                <span class="rt-issue-text">${escapeHtml(ev.label)}</span>
                ${ev.isShared ? `<span class="rt-pill">共享源 (${ev.citedBy.length}方引用)</span>` : ""}
              </div>`
            )
            .join("")}</div>`
        : `<div class="rt-empty-note">暂无证据条目</div>`;
    tabBodyHtml = `${expHtml}${evHtml}`;
  } else if (activeTab === "cost") {
    const costRows = [
      ...item.participants.map(
        (p) => `<tr>
          <td>${escapeHtml(p.participantId)}${p.isHost ? " (主持)" : ""}</td>
          <td>${escapeHtml(p.cli)}</td>
          <td>${escapeHtml(p.costText)}</td>
        </tr>`
      ),
      ...item.experimentUsageRows.map(
        (e) => `<tr>
          <td>${escapeHtml(e.label)}</td>
          <td>${escapeHtml(e.cli)}</td>
          <td>${escapeHtml(e.costText)}</td>
        </tr>`
      ),
    ].join("");
    const poolsHtml =
      item.providerPools.length > 0
        ? `<div class="rt-pools">各供应商额度占比（独立核算，不相加）：${item.providerPools
            .map((pp) => `<span class="rt-pill">${escapeHtml(pp.label)}</span>`)
            .join(" ")}</div>`
        : "";
    const projHtml = item.projectedNextRoundText
      ? `<div class="rt-empty-note">${escapeHtml(item.projectedNextRoundText)}</div>`
      : "";
    tabBodyHtml = `<div class="rt-subhead">各参与方费用（未知项保持 unknown）</div>
      <table class="rt-table">
        <thead><tr><th>参与方</th><th>CLI</th><th>费用</th></tr></thead>
        <tbody>${costRows}</tbody>
      </table>
      ${poolsHtml}${projHtml}`;
  } else {
    // By-participant secondary view: collapses side-by-side columns to tabs when N > 3
    if (item.useParticipantTabs) {
      const selPid =
        selectedParticipantId &&
        item.participants.some((p) => p.participantId === selectedParticipantId)
          ? selectedParticipantId
          : item.participants[0]?.participantId ?? "";
      const tabsBar = `<div class="rt-ptab-bar">${item.participants
        .map(
          (p) => `<button type="button" class="rt-mini-btn ${
            p.participantId === selPid ? "is-active" : ""
          }" data-act="roundtableSelectParticipant" data-rt="${rtEsc}" data-participant="${escapeHtml(
            p.participantId
          )}">${escapeHtml(p.participantId)}</button>`
        )
        .join("")}</div>`;
      const cur = item.participants.find((p) => p.participantId === selPid);
      tabBodyHtml = `${tabsBar}${
        cur
          ? `<div class="rt-pcol">
              <div><b>${escapeHtml(cur.participantId)}</b> (${escapeHtml(cur.stateLabel)}) · ${escapeHtml(cur.costText)}</div>
              <div class="rt-excerpt">${escapeHtml(cur.latestExcerpt || "暂无本轮回答")}</div>
              ${
                !cur.isHost && !item.isTerminal && !cur.detached && cur.taskId
                  ? `<button type="button" class="rt-mini-btn" data-act="roundtableDetach" data-rt="${rtEsc}" data-participant="${escapeHtml(
                      cur.participantId
                    )}" data-task="${escapeHtml(cur.taskId)}">分离此成员</button>`
                  : ""
              }
            </div>`
          : ""
      }`;
    } else {
      tabBodyHtml = `<div class="rt-pcols">${item.participants
        .map(
          (p) => `<div class="rt-pcol">
            <div><b>${escapeHtml(p.participantId)}</b> (${escapeHtml(p.stateLabel)}) · ${escapeHtml(p.costText)}</div>
            <div class="rt-excerpt">${escapeHtml(p.latestExcerpt || "暂无本轮回答")}</div>
            ${
              !p.isHost && !item.isTerminal && !p.detached && p.taskId
                ? `<button type="button" class="rt-mini-btn" data-act="roundtableDetach" data-rt="${rtEsc}" data-participant="${escapeHtml(
                    p.participantId
                  )}" data-task="${escapeHtml(p.taskId)}">分离此成员</button>`
                : ""
            }
          </div>`
        )
        .join("")}</div>`;
    }
  }

  const controlsHtml = `<div class="rt-controls">
    ${
      !item.isTerminal
        ? `<button type="button" class="rt-mini-btn" data-act="roundtableComment" data-rt="${rtEsc}">＋ 留言</button>
           <button type="button" class="rt-mini-btn" data-act="roundtableExtend" data-rt="${rtEsc}">延长上限</button>
           <button type="button" class="rt-mini-btn rt-danger-btn" data-act="roundtableStop" data-rt="${rtEsc}">停止圆桌</button>`
        : ""
    }
    <button type="button" class="rt-mini-btn" data-act="roundtableCopyCmd" data-rt="${rtEsc}" data-cmd="${escapeHtml(
      item.continuationCommand
    )}" title="仅复制主持人续跑命令，不会自动切换或输入终端">复制主持人命令</button>
  </div>`;

  return `${warningsHtml}${tabBodyHtml}${controlsHtml}`;
}

export function renderRoundtableBlockHtml(
  item: RoundtableUiModel,
  opts?: {
    expanded?: boolean;
    activeTab?: "discussion" | "evidence" | "cost" | "participants";
    selectedParticipantId?: string;
    surface?: "sidebar" | "monitor";
  }
): string {
  const expanded = Boolean(opts?.expanded);
  const activeTab = opts?.activeTab ?? "discussion";
  const rtEsc = escapeHtml(item.roundtableId);
  const chevron = expanded ? "▾" : "▸";

  const quickTabs = `<span class="rt-quick-tabs">
    <button type="button" class="rt-mini-btn ${
      expanded && activeTab === "discussion" ? "is-active" : ""
    }" data-act="roundtableTab" data-rt="${rtEsc}" data-tab="discussion">讨论</button>
    <button type="button" class="rt-mini-btn ${
      expanded && activeTab === "evidence" ? "is-active" : ""
    }" data-act="roundtableTab" data-rt="${rtEsc}" data-tab="evidence">证据</button>
    <button type="button" class="rt-mini-btn ${
      expanded && activeTab === "cost" ? "is-active" : ""
    }" data-act="roundtableTab" data-rt="${rtEsc}" data-tab="cost">费用</button>
    <button type="button" class="rt-mini-btn ${
      expanded && activeTab === "participants" ? "is-active" : ""
    }" data-act="roundtableTab" data-rt="${rtEsc}" data-tab="participants">按参与方(${item.participants.length})</button>
    ${
      !item.isTerminal
        ? `<button type="button" class="rt-mini-btn rt-danger-btn" data-act="roundtableStop" data-rt="${rtEsc}">停止</button>`
        : ""
    }
  </span>`;

  const bodyHtml = expanded
    ? `<div class="rt-body">${renderIssueFirstDetailsHtml(
        item,
        activeTab,
        opts?.selectedParticipantId
      )}</div>`
    : "";

  return `<div class="rt-block ${item.isTerminal ? "is-terminal" : ""}" data-roundtable-id="${rtEsc}" data-surface="${
    opts?.surface ?? "sidebar"
  }">
    <div class="rt-hdr">
      <button type="button" class="rt-toggle-btn" data-act="roundtableToggle" data-rt="${rtEsc}" aria-expanded="${String(
        expanded
      )}">${chevron}</button>
      <span class="rt-title" title="${escapeHtml(item.title)}">圆桌 · ${escapeHtml(item.title)}</span>
      <span class="rt-meta">Round ${item.currentRound}/${item.maxRounds} · ${escapeHtml(
        item.statusLabel
      )} · 阻塞 ${item.openBlockers} / 已解决 ${item.resolvedIssues} · 调用 ${
        item.externalAttemptsUsed
      }/${item.maxExternalAttempts} · ${escapeHtml(item.costSummaryText)}</span>
    </div>
    <div class="rt-row2">
      <span class="rt-pbadges">${renderParticipantBadgesHtml(item)}</span>
      ${quickTabs}
    </div>
    ${bodyHtml}
  </div>`;
}
