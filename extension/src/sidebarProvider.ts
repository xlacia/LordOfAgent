import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { checkCodexHookTrust, HubClient } from "./hubClient";
import { formatReceiptDocument } from "./notifications";
import { recordPerfCounter } from "./perfCounters";
import { getExtensionPlatform } from "./platform";
import { buildScoreModel } from "./scoreModel";
import { PreviewPanelManager } from "./previewPanel";
import {
  LoaReadOnlyContentProvider,
  openTaskBriefReadOnly,
  openTaskOutputReadOnly,
  readTaskBriefContent,
} from "./readonlyViewer";
import {
  buildAllRoundtableUiModels,
  findActiveRoundtableMemberLock,
  renderRoundtableBlockHtml,
  RoundtableUiModel,
} from "./roundtableViewModel";
import { getCliIconUri, TerminalManager } from "./terminalManager";
import { withTitleActivity } from "./titleActivity";
import {
  BatchRecord,
  CardRecord,
  CardStagedRefusal,
  CliKind,
  DelegateResult,
  ExpectedStagedBatchSnapshot,
  HubState,
  RosterDefaults,
  RosterEntry,
  RoundtableInspectSuccessResult,
  SettingsDeepLink,
  StagedPolicy,
  TaskCliKind,
  TaskFollowUpResult,
  TaskRecord,
  TaskRole,
  TaskCancelResult,
} from "./types";
import { TaskUnreadStore } from "./unreadStore";
import {
  buildModernWebviewHtml,
  buildSlimModernSidebarPayload,
  isModernUiStyle,
  normalizeScoreWindowHours,
  normalizeUiStyle,
  persistUiStyle,
  resolveConfiguredUiStyle,
  resolveInstrumentThresholds,
  SCORE_WINDOW_MEMENTO_KEY,
  ScoreWindowHours,
  UiStyle,
} from "./uiStyle";
import {
  fetchItemDetail,
  handleCreateRoundtable,
  handleDragStageTurn,
  handleDragTaskHandoff,
} from "./uiBridge";
import { UsageSnapshotResult } from "./types";
import {
  buildCardSidebarViewModel,
  buildDelegateResumeOptions,
  buildEffectiveWorksView,
  buildQuickSendPickerTargets,
  buildQuickSendRowModel,
  buildTaskPolicyDeniedDeepLink,
  CardMemberRowModel,
  CardPendingBatchModel,
  CardSidebarViewModel,
  CardTaskRowModel,
  CardViewModel,
  collectAncestorNodeKeysForTask,
  computeCardDefaultCwd,
  computeDistinguishingShortIds,
  computeTaskInboxSummary,
  findBatchById,
  findCardForMember,
  findRunningTaskForSession,
  formatStagingGoButtonLabel,
  formatStagingNextStep,
  getCanonicalCliLabel,
  getStatusBadgeSpec,
  isLiveLoaInteractiveSession,
  isRecognisedCliKind,
  isTaskUserOwned,
  makeQuickSendPinKey,
  resolveConfiguredLaunchClis,
  resolveLivePendingReopenTerminal,
  resolveOwnershipNodeForTarget,
  sanitizeSecondaryModelDisplay,
  StatusBadgeSpec,
  finishedCardNodeKey,
  finishedSessionNodeKey,
  formatCoreRestartWarningMessage,
  formatPromptAgeCn,
  isCcNoteTask,
  isNoteTaskCli,
  isSessionBoundToLiveTerminal,
  isTaskOrphanSession,
  resolveSessionDisplayLabel,
  resolveTreeNodeExpanded,
  shouldMarkMissingUnconfirmedOnReverify,
  SidebarConversationNodeModel,
  SidebarTaskTreeNode,
  taskTreeNodeKey,
} from "./viewModel";

export { computeDistinguishingShortIds };

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export type StagedPolicyChoice = "withdraw" | "keep" | "cancel";

function parsePositiveRevision(val: unknown): number | null {
  if (typeof val === "number") {
    return Number.isInteger(val) && val >= 1 ? val : null;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!/^\d+$/.test(trimmed)) {
      return null;
    }
    const n = Number(trimmed);
    return Number.isInteger(n) && n >= 1 ? n : null;
  }
  return null;
}

function buildExpectedStagedSnapshots(
  refusal: CardStagedRefusal
): ExpectedStagedBatchSnapshot[] {
  if (
    refusal.expected_staged_batches &&
    refusal.expected_staged_batches.length > 0
  ) {
    return refusal.expected_staged_batches;
  }
  return refusal.staged_targets
    .filter(
      (st): st is typeof st & { batch_id: string } =>
        typeof st.batch_id === "string" && st.batch_id.length > 0
    )
    .map((st) => ({
      batch_id: st.batch_id,
      revision: st.revision ?? 1,
      target_key: st.target_key,
    }));
}

export type StagedConfirmPrompter = (
  refusal: CardStagedRefusal,
  context: {
    kind: "remove_member" | "delete_card";
    cardName: string;
    memberLabel?: string;
  }
) => Promise<StagedPolicyChoice>;

export async function defaultStagedConfirmPrompter(
  refusal: CardStagedRefusal,
  context: {
    kind: "remove_member" | "delete_card";
    cardName: string;
    memberLabel?: string;
  }
): Promise<StagedPolicyChoice> {
  const targetLines = refusal.staged_targets
    .map((t) => `• ${t.target_label}（${t.item_count} 项待附）`)
    .join("\n");
  const claimedNote =
    refusal.claimed_targets.length > 0
      ? `\n\n另有 ${refusal.claimed_targets.length} 批正在核对或未确认的记录会继续保留在状态栏“待附”列表中。`
      : "";
  const header =
    context.kind === "delete_card"
      ? `删除卡片「${context.cardName}」前，以下对话仍有待附批次：`
      : `从「${context.cardName}」移出「${context.memberLabel ?? ""}」前，该对话仍有待附批次：`;
  const detailText = `${header}\n${targetLines}${claimedNote}`;

  const withdrawBtn: vscode.MessageItem = { title: "撤销这些待附" };
  const keepBtn: vscode.MessageItem = {
    title: "保留（只在状态栏“待附”里显示）",
  };
  const cancelBtn: vscode.MessageItem = {
    title: "取消",
    isCloseAffordance: true,
  };

  const picked = await vscode.window.showWarningMessage(
    detailText,
    { modal: true },
    withdrawBtn,
    keepBtn,
    cancelBtn
  );
  if (picked === withdrawBtn) {
    return "withdraw";
  }
  if (picked === keepBtn) {
    return "keep";
  }
  return "cancel";
}

export interface SidebarLayoutMetrics {
  innerWidth: number;
  clientWidth: number;
  scrollWidth: number;
  rootScrollWidth: number;
  narrowActive: boolean;
  overflowX: boolean;
}

export interface DelegateFormState {
  cardId: string;
  mode: "delegate" | "commander";
  to: string;
  briefText: string;
  briefFile: string;
  cwd: string;
  resumeValue: string;
  errorMessage: string | null;
  submitting: boolean;
}

export interface DelegateFormPayload {
  mode?: "delegate" | "commander";
  to?: string;
  briefText?: string;
  briefFile?: string;
  cwd?: string;
  resumeValue?: string;
  title?: string;
}

export interface FollowUpBoxState {
  taskId: string;
  briefText: string;
  errorMessage: string | null;
  submitting: boolean;
}

export type TaskCancelConfirmer = (task: TaskRecord) => Promise<boolean>;

export async function defaultTaskCancelConfirmer(
  task: TaskRecord
): Promise<boolean> {
  const title = (task.title || "").trim() || task.task_id;
  const stopBtn: vscode.MessageItem = { title: "停止任务" };
  const cancelBtn: vscode.MessageItem = {
    title: "取消",
    isCloseAffordance: true,
  };
  const picked = await vscode.window.showWarningMessage(
    `确认停止后台任务「${title}」？这将终止该任务的后台进程树。`,
    { modal: true },
    stopBtn,
    cancelBtn
  );
  return picked === stopBtn;
}

export interface SidebarReadinessInfo {
  pythonOk: boolean | null;
  pythonVersion: string | null;
  pythonError: string | null;
  pythonHelp: string | null;
  coreStatus: "compatible" | "incompatible" | "unknown" | "checking";
  coreVersion: string | null;
  coreError: string | null;
}

export interface SidebarProviderOptions {
  extensionUri?: vscode.Uri;
  memento?: vscode.Memento;
  onSendFromSource?: (sourceKey: string, explicitTargetKey?: string) => Promise<void>;
  confirmStagedPolicy?: StagedConfirmPrompter;
  confirmTaskCancel?: TaskCancelConfirmer;
  readonlyProvider?: LoaReadOnlyContentProvider | null;
  unreadStore?: TaskUnreadStore;
  onAfterTaskOpen?: () => void;
  onOpenSettings?: (deepLink?: SettingsDeepLink) => void | Promise<void>;
  onSendTaskMessage?: (
    taskId: string,
    text: string
  ) => Promise<{ ok: boolean; cancelled?: boolean; message?: string } | void>;
  onSendToTask?: (
    taskOrWorkId: string,
    text: string
  ) => Promise<{ ok: boolean; cancelled?: boolean; message?: string } | void>;
  uiStyle?: UiStyle;
  onUiStyleChanged?: (style: UiStyle) => void;
  onScoreWindowChanged?: (hours: ScoreWindowHours) => void;
}

export class SidebarProvider
  implements vscode.WebviewViewProvider, vscode.Disposable
{
  public static readonly viewId = "lordOfAgent.sidebar";
  private static readonly TREE_EXPAND_MEMENTO_KEY = "sidebarTreeExpandV81";
  private static readonly QUICK_SEND_PINS_MEMENTO_KEY = "sidebarQuickSendPinsV84";

  private view: vscode.WebviewView | null = null;
  private htmlInitialized = false;
  private disposed = false;
  private lastViewModel: CardSidebarViewModel | null = null;
  private latestHubState: HubState | null = null;
  private readonly currentPolicyDeniedLinks = new Map<string, SettingsDeepLink>();
  private lastBodyHtml = "";
  private activeTargetKey: string | null = null;
  private coreRestartWarning: string | null = null;
  private coreRestartExtensionVersion: string | null = null;
  private coreRestartCoreVersion: string | null = null;
  private readiness: SidebarReadinessInfo = {
    pythonOk: null,
    pythonVersion: null,
    pythonError: null,
    pythonHelp: null,
    coreStatus: "checking",
    coreVersion: null,
    coreError: null,
  };
  private noteHintShownLocal = false;
  private stagedConfirmPrompter: StagedConfirmPrompter;
  private taskCancelConfirmer: TaskCancelConfirmer;
  private readonly treeExpandOverrides = new Map<string, boolean>();
  private readonly transientExpandOverrides = new Map<string, boolean>();
  private readonly unreadStore: TaskUnreadStore;
  private readonly ownsUnreadStore: boolean;
  private unreadSub: { dispose(): void } | null = null;
  private readonly dispatchedCardIds = new Set<string>();
  private readonly dispatchedTaskIds = new Set<string>();
  private lastValidRoster: RosterEntry[] | null = null;
  private lastValidRosterDefaults: RosterDefaults | null = null;
  private rosterUnavailable = false;
  private rosterError: string | null = null;
  private installedClis: Record<CliKind, boolean> | null = null;
  private installedClisLoading = false;
  private openForm: DelegateFormState | null = null;
  private formHostResetGen = 0;
  private openFollowUp: FollowUpBoxState | null = null;
  private followUpHostResetGen = 0;
  private readonly expandedWorkRounds = new Set<string>();
  private readonly expandedRoundtables = new Set<string>();
  /** User fold choice per roundtable group (card id, or "" for roundtables outside any card). */
  private readonly roundtableGroupExpanded = new Map<string, boolean>();
  private readonly roundtableTabs = new Map<
    string,
    "discussion" | "evidence" | "cost" | "participants"
  >();
  private readonly roundtableSelectedParticipant = new Map<string, string>();
  private readonly roundtableInspectCache = new Map<
    string,
    { revision: number; data: RoundtableInspectSuccessResult }
  >();
  private readonly roundtableInspectInFlight = new Map<string, Promise<void>>();
  private highlightedRoundId: string | null = null;
  private pinnedQuickSendTargets: Record<string, string> = {};
  private openQuickSendPicker: {
    cardId: string;
    sourceKey: string;
    search: string;
    closedTargetKey?: string | null;
    closedCopyText?: string | null;
  } | null = null;
  private quickSendFeedback: {
    cardId: string;
    sourceKey: string;
    targetKey: string;
    targetCli: string;
    goButtonLabel?: string;
    round: number;
    batchId: string | null;
    itemId: string | null;
    revision: number | null;
    text: string;
    kind: "staged" | "info" | "closed" | "error";
    copyText?: string | null;
    canUndo: boolean;
  } | null = null;
  private openSendToTask: {
    taskId: string;
    workId: string;
    title: string;
    hasExecutingRound: boolean;
    text: string;
    submitting: boolean;
    error: string | null;
  } | null = null;
  private pendingLayoutResolve: ((m: SidebarLayoutMetrics | null) => void) | null =
    null;
  private dirtyWhileHidden = false;
  private promptRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private scoreAsksRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pendingCardCollapsed = new Map<
    string,
    { collapsed: boolean; seq: number }
  >();
  private cardCollapseSeq = 0;
  private readonly cardCollapseChains = new Map<string, Promise<void>>();
  private visibilitySub: { dispose(): void } | null = null;
  private uiStyle: UiStyle;
  private scoreWindowHours: ScoreWindowHours = 8;
  private modernStateVersion = 0;
  private lastModernPayload: Record<string, unknown> | null = null;
  private lastUsageSnapshot: UsageSnapshotResult | null = null;

  constructor(
    private readonly hubClient: HubClient,
    private readonly terminalManager: TerminalManager,
    private readonly previewManager: PreviewPanelManager,
    private readonly onStateChanged: () => Promise<void>,
    private readonly options?: SidebarProviderOptions
  ) {
    this.uiStyle = resolveConfiguredUiStyle(options?.uiStyle);
    const savedScoreWin = options?.memento?.get<unknown>(SCORE_WINDOW_MEMENTO_KEY);
    if (savedScoreWin !== undefined) {
      this.scoreWindowHours = normalizeScoreWindowHours(savedScoreWin);
    }
    this.stagedConfirmPrompter =
      options?.confirmStagedPolicy ?? defaultStagedConfirmPrompter;
    this.taskCancelConfirmer =
      options?.confirmTaskCancel ?? defaultTaskCancelConfirmer;
    if (options?.unreadStore) {
      this.unreadStore = options.unreadStore;
      this.ownsUnreadStore = false;
    } else {
      this.unreadStore = new TaskUnreadStore(hubClient);
      this.ownsUnreadStore = true;
    }
    this.unreadSub = this.unreadStore.onDidChange(() => {
      if (!this.disposed) {
        this.refresh(this.activeTargetKey);
      }
    });
    const savedTreeExpand = options?.memento?.get<Record<string, boolean>>(
      SidebarProvider.TREE_EXPAND_MEMENTO_KEY
    );
    if (
      savedTreeExpand &&
      typeof savedTreeExpand === "object" &&
      !Array.isArray(savedTreeExpand)
    ) {
      for (const [nodeKey, expanded] of Object.entries(savedTreeExpand)) {
        if (nodeKey && typeof expanded === "boolean") {
          this.treeExpandOverrides.set(nodeKey, expanded);
        }
      }
    }
    const savedQuickPins = options?.memento?.get<Record<string, string>>(
      SidebarProvider.QUICK_SEND_PINS_MEMENTO_KEY
    );
    if (
      savedQuickPins &&
      typeof savedQuickPins === "object" &&
      !Array.isArray(savedQuickPins)
    ) {
      for (const [pinKey, targetKey] of Object.entries(savedQuickPins)) {
        if (pinKey && typeof targetKey === "string" && targetKey.trim()) {
          this.pinnedQuickSendTargets[pinKey] = targetKey.trim();
        }
      }
    }
  }

  private persistQuickSendPinsMemento(): void {
    if (!this.options?.memento) {
      return;
    }
    void Promise.resolve(
      this.options.memento.update(
        SidebarProvider.QUICK_SEND_PINS_MEMENTO_KEY,
        { ...this.pinnedQuickSendTargets }
      )
    ).catch(() => undefined);
  }

  getPinnedQuickSendTargets(): Record<string, string> {
    return { ...this.pinnedQuickSendTargets };
  }

  pinQuickSendTarget(
    cardId: string,
    sourceKey: string,
    targetKey: string
  ): void {
    if (!cardId || !sourceKey || !targetKey) {
      return;
    }
    const key = makeQuickSendPinKey(cardId, sourceKey);
    if (this.pinnedQuickSendTargets[key] === targetKey) {
      delete this.pinnedQuickSendTargets[key];
      this.quickSendFeedback = {
        cardId,
        sourceKey,
        targetKey,
        targetCli: "",
        round: 0,
        batchId: null,
        itemId: null,
        revision: null,
        text: "已取消固定目标",
        kind: "info",
        canUndo: false,
      };
    } else {
      this.pinnedQuickSendTargets[key] = targetKey;
      const snap = this.hubClient.readSnapshot().state;
      const tgtSess = snap.sessions?.[targetKey];
      const tgtCli = getCanonicalCliLabel(
        tgtSess?.cli ?? (targetKey.startsWith("codex:") ? "codex" : targetKey.startsWith("agy:") ? "agy" : "claude")
      );
      this.quickSendFeedback = {
        cardId,
        sourceKey,
        targetKey,
        targetCli: tgtCli,
        round: 0,
        batchId: null,
        itemId: null,
        revision: null,
        text: `已固定快捷目标 → ${tgtCli}（未待附）`,
        kind: "info",
        canUndo: false,
      };
    }
    this.persistQuickSendPinsMemento();
    this.refresh(this.activeTargetKey);
  }

  async quickSendLatestRound(
    cardId: string,
    sourceKey: string,
    explicitTargetKey?: string
  ): Promise<{
    ok: boolean;
    error?: string;
    batchId?: string;
    itemId?: string;
    revision?: number;
    round?: number;
    targetKey?: string;
  }> {
    const state = this.hubClient.readSnapshot().state;
    const card = (state.cards ?? []).find((c) => c.card_id === cardId) ?? findCardForMember(state, sourceKey);
    const srcSess = state.sessions?.[sourceKey];
    if (!card || !srcSess) {
      return { ok: false, error: "source_not_found" };
    }
    const qsModel = buildQuickSendRowModel(
      state,
      card,
      srcSess,
      this.pinnedQuickSendTargets
    );
    const resolvedTargetKey =
      explicitTargetKey && explicitTargetKey.trim()
        ? explicitTargetKey.trim()
        : qsModel.targetKey;
    if (!resolvedTargetKey) {
      this.openQuickSendPicker = {
        cardId: card.card_id,
        sourceKey,
        search: "",
      };
      this.refresh(this.activeTargetKey);
      return { ok: false, error: "needs_target_pick" };
    }

    const tgtSess = state.sessions?.[resolvedTargetKey];
    const tgtTerm = tgtSess?.term_id
      ? state.terminals?.[tgtSess.term_id]
      : resolvedTargetKey.startsWith("term:")
      ? state.terminals?.[resolvedTargetKey.slice(5)]
      : undefined;
    const tgtPendingReopen = tgtSess
      ? resolveLivePendingReopenTerminal(state, tgtSess)
      : null;
    const tgtCliKind: CliKind =
      tgtSess?.cli ??
      tgtTerm?.cli ??
      (resolvedTargetKey.startsWith("codex:")
        ? "codex"
        : resolvedTargetKey.startsWith("agy:")
        ? "agy"
        : "claude");
    const tgtCli = getCanonicalCliLabel(tgtCliKind);
    const targetClosed = Boolean(
      (tgtSess?.closed || tgtSess?.status === "closed" || (tgtTerm?.closed && !tgtPendingReopen)) &&
        !tgtPendingReopen
    );

    if (targetClosed) {
      // Never auto-reopen closed target: provide inline copy + jump to target row
      let copyText: string | null = null;
      const roundGuess = qsModel.latestCompleteRound;
      if (roundGuess && roundGuess > 0) {
        try {
          const prev = await this.hubClient.preview({
            source: sourceKey,
            target: resolvedTargetKey,
            mode: "full_qa",
            turns: [roundGuess],
          });
          if (prev.ok) {
            copyText = prev.rendered_text;
          }
        } catch {
          // ignore
        }
      }
      this.openQuickSendPicker = null;
      this.quickSendFeedback = {
        cardId: card.card_id,
        sourceKey,
        targetKey: resolvedTargetKey,
        targetCli: tgtCli,
        round: roundGuess ?? 0,
        batchId: null,
        itemId: null,
        revision: null,
        text: `目标 ${tgtCli} 已关 · 请手动恢复原会话后重试`,
        kind: "closed",
        copyText,
        canUndo: false,
      };
      this.refresh(this.activeTargetKey);
      return { ok: false, error: "target_closed", targetKey: resolvedTargetKey };
    }

    // Single pair-scoped latest-complete-round check (Audit §5: include signed snapshot -> 1 total parse)
    let roundNum = qsModel.latestCompleteRound;
    let roundFp = qsModel.latestCompleteTurnFp;
    let destBatchId: string | undefined;
    let destRevision: number | undefined;
    let destEmpty = false;
    let roundState = qsModel.roundState;
    let quickSnapshot: import("./types").PreviewSnapshot | undefined;
    let quickSourceSig: [number, number] | undefined;

    if (typeof this.hubClient.latestRound === "function") {
      try {
        const lr = await this.hubClient.latestRound(
          sourceKey,
          resolvedTargetKey,
          { includeSnapshot: true }
        );
        if (lr && lr.ok) {
          if (lr.target_closed) {
            this.quickSendFeedback = {
              cardId: card.card_id,
              sourceKey,
              targetKey: resolvedTargetKey,
              targetCli: tgtCli,
              round: lr.latest_complete_turn ?? 0,
              batchId: null,
              itemId: null,
              revision: null,
              text: `目标 ${tgtCli} 已关 · 请手动恢复原会话后重试`,
              kind: "closed",
              canUndo: false,
            };
            this.openQuickSendPicker = null;
            this.refresh(this.activeTargetKey);
            return { ok: false, error: "target_closed", targetKey: resolvedTargetKey };
          }
          roundNum = lr.latest_complete_turn ?? null;
          roundFp = lr.latest_complete_turn_fp ?? null;
          destEmpty = Boolean(lr.dest_empty);
          if (lr.dest_batch_id) {
            destBatchId = lr.dest_batch_id;
          }
          if (typeof lr.dest_revision === "number") {
            destRevision = lr.dest_revision;
          }
          if (lr.round_state) {
            roundState = lr.round_state;
          }
          if (lr.snapshot && typeof lr.snapshot.digest === "string") {
            quickSnapshot = lr.snapshot;
          }
          if (
            Array.isArray(lr.source_transcript_sig) &&
            lr.source_transcript_sig.length === 2
          ) {
            quickSourceSig = lr.source_transcript_sig;
          }
        }
      } catch {
        // Fallback to local state snapshot if latest-round unavailable in mocked client
        const existingB = state.batches?.[resolvedTargetKey];
        if (existingB && existingB.status === "staged" && existingB.items?.length) {
          destBatchId = existingB.batch_id;
          destRevision = existingB.revision;
          destEmpty = false;
        } else {
          destEmpty = true;
        }
      }
    } else {
      const existingB = state.batches?.[resolvedTargetKey];
      if (existingB && existingB.status === "staged" && existingB.items?.length) {
        destBatchId = existingB.batch_id;
        destRevision = existingB.revision;
        destEmpty = false;
      } else {
        destEmpty = true;
      }
    }

    if (!roundNum || roundNum < 1) {
      this.quickSendFeedback = {
        cardId: card.card_id,
        sourceKey,
        targetKey: resolvedTargetKey,
        targetCli: tgtCli,
        round: 0,
        batchId: null,
        itemId: null,
        revision: null,
        text: "暂无完整问答轮次可待附",
        kind: "info",
        canUndo: false,
      };
      this.refresh(this.activeTargetKey);
      return { ok: false, error: "no_complete_round" };
    }

    if (roundState === "in_flight") {
      const existingB = state.batches?.[resolvedTargetKey];
      const existingIt = existingB?.items?.find(
        (it) => it.source_key === sourceKey && it.turns.includes(roundNum!)
      );
      this.openQuickSendPicker = null;
      this.quickSendFeedback = {
        cardId: card.card_id,
        sourceKey,
        targetKey: resolvedTargetKey,
        targetCli: tgtCli,
        round: roundNum,
        batchId: existingB?.batch_id ?? null,
        itemId: existingIt?.item_id ?? null,
        revision: existingB?.revision ?? null,
        text: `第 ${roundNum} 轮已在 ${tgtCli} 的待附/核对中`,
        kind: "info",
        canUndo: Boolean(existingB?.status === "staged" && existingIt?.item_id),
      };
      this.refresh(this.activeTargetKey);
      return {
        ok: true,
        batchId: existingB?.batch_id,
        itemId: existingIt?.item_id,
        revision: existingB?.revision,
        round: roundNum,
        targetKey: resolvedTargetKey,
      };
    }

    if (roundState === "already_full") {
      this.openQuickSendPicker = null;
      this.quickSendFeedback = {
        cardId: card.card_id,
        sourceKey,
        targetKey: resolvedTargetKey,
        targetCli: tgtCli,
        round: roundNum,
        batchId: null,
        itemId: null,
        revision: null,
        text: `第 ${roundNum} 轮已附过全文给 ${tgtCli}（重发请点“挑内容…”）`,
        kind: "info",
        canUndo: false,
      };
      this.refresh(this.activeTargetKey);
      return { ok: false, error: "already_full", round: roundNum, targetKey: resolvedTargetKey };
    }

    const stageRes =
      quickSnapshot && typeof this.hubClient.stageWithSnapshot === "function"
        ? await this.hubClient.stageWithSnapshot(
            {
              source: sourceKey,
              target: resolvedTargetKey,
              mode: "full_qa",
              turns: [roundNum],
              expectedDestBatchId: destBatchId,
              expectedDestRevision: destRevision,
              expectedDestEmpty: destEmpty,
              expectedSourceTurnFp: roundFp ?? undefined,
              requireComplete: true,
              sourceTranscriptSig: quickSourceSig,
            },
            quickSnapshot
          )
        : await this.hubClient.stage({
            source: sourceKey,
            target: resolvedTargetKey,
            mode: "full_qa",
            turns: [roundNum],
            expectedDestBatchId: destBatchId,
            expectedDestRevision: destRevision,
            expectedDestEmpty: destEmpty,
            expectedSourceTurnFp: roundFp ?? undefined,
            requireComplete: true,
          });

    if (!stageRes.ok) {
      const errCode = stageRes.error || "stage_failed";
      let errText = stageRes.message || "待附失败";
      if (errCode === "turns_in_flight") {
        errText = `第 ${roundNum} 轮已在 ${tgtCli} 的待附/核对中`;
      } else if (errCode === "review_batch_conflict") {
        errText = `${tgtCli} 已有独立审查待附，原批次已保留 · 请进“挑内容…”处理`;
      } else if (errCode === "over_budget") {
        errText = `合并超出 ${tgtCli} 预算上限，原批次已保留 · 请进“挑内容…”改首行或缩小范围`;
      } else if (errCode === "batch_changed") {
        errText = `目标 ${tgtCli} 待附队列已变动，请重试`;
      } else if (errCode === "source_turn_changed") {
        errText = `来源第 ${roundNum} 轮已变动，未替换轮次 · 请刷新后重试`;
      } else if (errCode === "policy_denied" || errCode === "policy_note_only") {
        errText = `当前策略不允许直接待附给 ${tgtCli}，请在设置中调整交接权限`;
      }
      this.quickSendFeedback = {
        cardId: card.card_id,
        sourceKey,
        targetKey: resolvedTargetKey,
        targetCli: tgtCli,
        round: roundNum,
        batchId: null,
        itemId: null,
        revision: null,
        text: errText,
        kind: errCode === "target_closed" ? "closed" : "error",
        canUndo: false,
      };
      this.refresh(this.activeTargetKey);
      return { ok: false, error: errCode, round: roundNum, targetKey: resolvedTargetKey };
    }

    this.openQuickSendPicker = null;
    this.quickSendFeedback = {
      cardId: card.card_id,
      sourceKey,
      targetKey: resolvedTargetKey,
      targetCli: tgtCli,
      goButtonLabel: formatStagingGoButtonLabel(tgtCliKind),
      round: roundNum,
      batchId: stageRes.batch.batch_id,
      itemId: stageRes.item.item_id,
      revision: stageRes.batch.revision ?? null,
      text: `已待附第 ${roundNum} 轮：${formatStagingNextStep(tgtCliKind)}`,
      kind: "staged",
      canUndo: true,
    };
    await this.onStateChanged();
    return {
      ok: true,
      batchId: stageRes.batch.batch_id,
      itemId: stageRes.item.item_id,
      revision: stageRes.batch.revision,
      round: roundNum,
      targetKey: resolvedTargetKey,
    };
  }

  async undoQuickSendFeedback(): Promise<{ ok: boolean; error?: string }> {
    const fb = this.quickSendFeedback;
    if (!fb || !fb.canUndo || !fb.targetKey || !fb.itemId) {
      return { ok: false, error: "nothing_to_undo" };
    }
    const res = await this.hubClient.unstage({
      target: fb.targetKey,
      itemId: fb.itemId,
      expectedBatchId: fb.batchId ?? undefined,
      expectedRevision: fb.revision ?? undefined,
    });
    if (!res.ok) {
      this.quickSendFeedback = {
        ...fb,
        text: `已领取或状态已变，无法撤销 · 请查看回执`,
        kind: "info",
        canUndo: false,
      };
      this.refresh(this.activeTargetKey);
      return { ok: false, error: res.error || "unstage_failed" };
    }
    this.quickSendFeedback = {
      ...fb,
      text: `已撤销第 ${fb.round} 轮待附`,
      kind: "info",
      canUndo: false,
    };
    await this.onStateChanged();
    return { ok: true };
  }

  private persistTreeExpandMemento(): void {
    if (!this.options?.memento) {
      return;
    }
    const serialized: Record<string, boolean> = {};
    for (const [key, val] of this.treeExpandOverrides.entries()) {
      serialized[key] = val;
    }
    void Promise.resolve(
      this.options.memento.update(
        SidebarProvider.TREE_EXPAND_MEMENTO_KEY,
        serialized
      )
    ).catch(() => undefined);
  }

  private resolveCurrentNodeExpanded(
    vm: CardSidebarViewModel,
    nodeKey: string
  ): boolean {
    const searchTaskList = (
      nodes: readonly SidebarTaskTreeNode[]
    ): boolean | undefined => {
      for (const n of nodes) {
        if (n.nodeKey === nodeKey) {
          return n.isExpanded;
        }
        const sub = searchTaskList(n.children);
        if (sub !== undefined) {
          return sub;
        }
      }
      return undefined;
    };
    const searchConversations = (
      convs: readonly SidebarConversationNodeModel[]
    ): boolean | undefined => {
      for (const conv of convs) {
        if (conv.nodeKey === nodeKey) {
          return conv.isExpanded;
        }
        if (conv.finishedNodeKey === nodeKey) {
          return conv.finishedExpanded;
        }
        const inAct = searchTaskList(conv.activeTaskTree);
        if (inAct !== undefined) {
          return inAct;
        }
        const inFin = searchTaskList(conv.finishedTaskTree);
        if (inFin !== undefined) {
          return inFin;
        }
      }
      return undefined;
    };
    for (const card of vm.cards) {
      if (card.cardDirectFinishedNodeKey === nodeKey) {
        return card.cardDirectFinishedExpanded;
      }
      const inConvs = searchConversations(card.conversationNodes);
      if (inConvs !== undefined) {
        return inConvs;
      }
      const inDirect = searchTaskList(card.cardDirectActiveTree);
      if (inDirect !== undefined) {
        return inDirect;
      }
      const inDirectFin = searchTaskList(card.cardDirectFinishedTree);
      if (inDirectFin !== undefined) {
        return inDirectFin;
      }
    }
    if (vm.ungroupedFinishedNodeKey === nodeKey) {
      return vm.ungroupedFinishedExpanded;
    }
    const inUgConvs = searchConversations(vm.ungroupedConversations);
    if (inUgConvs !== undefined) {
      return inUgConvs;
    }
    const inUgAct = searchTaskList(vm.ungroupedDirectActiveTree);
    if (inUgAct !== undefined) {
      return inUgAct;
    }
    const inUgFin = searchTaskList(vm.ungroupedDirectFinishedTree);
    if (inUgFin !== undefined) {
      return inUgFin;
    }
    return this.isTreeNodeExpanded(
      nodeKey,
      !nodeKey.startsWith("finished:"),
      nodeKey.startsWith("finished:")
    );
  }

  isTreeNodeExpanded(
    nodeKey: string,
    hasActiveDescendants = false,
    isFinishedGroup = false
  ): boolean {
    return resolveTreeNodeExpanded(
      nodeKey,
      hasActiveDescendants,
      isFinishedGroup,
      this.treeExpandOverrides,
      this.transientExpandOverrides
    );
  }

  setTreeNodeExpanded(nodeKey: string, expanded: boolean): void {
    if (!nodeKey) {
      return;
    }
    this.treeExpandOverrides.set(nodeKey, expanded);
    this.transientExpandOverrides.delete(nodeKey);
    this.persistTreeExpandMemento();
    this.refresh(this.activeTargetKey);
  }

  expandTaskAncestorsTransient(taskId: string): void {
    if (!taskId) {
      return;
    }
    const vm = this.lastViewModel ?? this.buildCurrentViewModel();
    const ancestorKeys = collectAncestorNodeKeysForTask(vm.ownership, taskId);
    for (const key of ancestorKeys) {
      this.transientExpandOverrides.set(key, true);
    }
    this.refresh(this.activeTargetKey);
  }

  clearTransientExpands(): void {
    if (this.transientExpandOverrides.size === 0) {
      return;
    }
    this.transientExpandOverrides.clear();
    this.refresh(this.activeTargetKey);
  }

  isFinishedGroupExpanded(cardId: string): boolean {
    if (!cardId) {
      return false;
    }
    const cardFinKey = finishedCardNodeKey(cardId);
    if (this.isTreeNodeExpanded(cardFinKey, false, true)) {
      return true;
    }
    const state = this.hubClient.readSnapshot().state;
    const card = state.cards.find((c) => c.card_id === cardId);
    if (card) {
      for (const m of card.members) {
        let sk: string | null = null;
        if (m.startsWith("term:")) {
          sk = state.terminals[m.slice(5)]?.session_key ?? null;
        } else if (state.sessions[m]) {
          sk = m;
        }
        if (sk && this.isTreeNodeExpanded(finishedSessionNodeKey(sk), false, true)) {
          return true;
        }
      }
    }
    return false;
  }

  private setFinishedGroupExpanded(cardId: string, expanded: boolean): void {
    if (!cardId) {
      return;
    }
    const vm = this.lastViewModel ?? this.buildCurrentViewModel();
    const cardVm = vm.cards.find((c) => c.cardId === cardId);
    const targetKeys = new Set<string>([finishedCardNodeKey(cardId)]);
    if (cardVm) {
      for (const conv of cardVm.conversationNodes) {
        if (conv.finishedCount > 0) {
          targetKeys.add(conv.finishedNodeKey);
        }
      }
    }
    for (const key of targetKeys) {
      this.treeExpandOverrides.set(key, expanded);
      this.transientExpandOverrides.delete(key);
    }
    this.persistTreeExpandMemento();
  }

  toggleFinishedGroup(cardId: string, nodeKey?: string): void {
    if (nodeKey) {
      const cur = this.isTreeNodeExpanded(nodeKey, false, true);
      this.setTreeNodeExpanded(nodeKey, !cur);
      return;
    }
    if (!cardId) {
      return;
    }
    this.setFinishedGroupExpanded(cardId, !this.isFinishedGroupExpanded(cardId));
    this.refresh(this.activeTargetKey);
  }

  setStagedConfirmPrompter(prompter: StagedConfirmPrompter | null): void {
    this.stagedConfirmPrompter = prompter ?? defaultStagedConfirmPrompter;
  }

  setTaskCancelConfirmer(confirmer: TaskCancelConfirmer | null): void {
    this.taskCancelConfirmer = confirmer ?? defaultTaskCancelConfirmer;
  }

  getOpenDelegateFormState(): DelegateFormState | null {
    return this.openForm ? { ...this.openForm } : null;
  }

  getOpenFollowUpState(): FollowUpBoxState | null {
    return this.openFollowUp ? { ...this.openFollowUp } : null;
  }

  getUnreadTaskIds(): string[] {
    return this.unreadStore.getUnreadTaskIds();
  }

  async markTaskRead(
    taskId: string,
    options?: { skipRemote?: boolean; silent?: boolean }
  ): Promise<void> {
    if (!taskId) {
      return;
    }
    await this.unreadStore.markRead(taskId, options);
  }

  markTasksUnread(
    taskIds: readonly string[],
    options?: { state?: HubState; silent?: boolean }
  ): Promise<void> {
    return this.unreadStore.markUnread(taskIds, options);
  }

  async flushUnreadPersistence(): Promise<void> {
    await this.unreadStore.flush();
  }

  getDispatchedCardIds(): Set<string> {
    return new Set(this.dispatchedCardIds);
  }

  getDispatchedTaskIds(): Set<string> {
    return new Set(this.dispatchedTaskIds);
  }

  private async loadRoster(): Promise<RosterEntry[]> {
    try {
      const res =
        typeof this.hubClient.getRosterData === "function"
          ? await this.hubClient.getRosterData()
          : await (async () => {
              const r = await this.hubClient.roster();
              if (!r.ok) {
                return {
                  ok: false as const,
                  entries: [] as RosterEntry[],
                  defaults: {} as RosterDefaults,
                  error: r.error,
                  message: r.message,
                };
              }
              return {
                ok: true as const,
                entries:
                  Array.isArray(r.entries) && r.entries.length > 0
                    ? r.entries
                    : r.roster ?? [],
                defaults: r.defaults ?? {},
              };
            })();
      if (res.ok && Array.isArray(res.entries) && res.entries.length > 0) {
        this.lastValidRoster = res.entries;
        this.lastValidRosterDefaults = res.defaults ?? {};
        this.rosterUnavailable = false;
        this.rosterError = null;
        return res.entries;
      }
      const errText =
        res.message || res.error || "目标名单为空 (roster unavailable)";
      if (this.lastValidRoster && this.lastValidRoster.length > 0) {
        this.rosterUnavailable = false;
        this.rosterError = errText;
        return this.lastValidRoster;
      }
      this.rosterUnavailable = true;
      this.rosterError = errText;
      return [];
    } catch (err) {
      const errText = err instanceof Error ? err.message : String(err);
      if (this.lastValidRoster && this.lastValidRoster.length > 0) {
        this.rosterUnavailable = false;
        this.rosterError = errText;
        return this.lastValidRoster;
      }
      this.rosterUnavailable = true;
      this.rosterError = errText;
      return [];
    }
  }

  setInstalledClisForTest(clis: Record<CliKind, boolean> | null): void {
    this.installedClis = clis;
  }

  public getInstalledClis(): Record<CliKind, boolean> | null {
    return this.installedClis ? { ...this.installedClis } : null;
  }

  public async refreshInstalledClis(): Promise<Record<CliKind, boolean> | null> {
    this.installedClisLoading = false;
    await this.loadInstalledClis();
    return this.getInstalledClis();
  }

  public async refreshRoster(): Promise<void> {
    await this.loadRoster();
    if (this.view && !this.disposed) {
      this.refresh(this.activeTargetKey);
    }
  }

  public setReadinessStatus(update: Partial<SidebarReadinessInfo>): void {
    const next: SidebarReadinessInfo = {
      ...this.readiness,
      ...update,
    };
    if (
      next.pythonOk === this.readiness.pythonOk &&
      next.pythonVersion === this.readiness.pythonVersion &&
      next.pythonError === this.readiness.pythonError &&
      next.pythonHelp === this.readiness.pythonHelp &&
      next.coreStatus === this.readiness.coreStatus &&
      next.coreVersion === this.readiness.coreVersion &&
      next.coreError === this.readiness.coreError
    ) {
      return;
    }
    this.readiness = next;
    if (this.view && !this.disposed) {
      this.refresh(this.activeTargetKey);
    }
  }

  public getReadinessStatus(): SidebarReadinessInfo {
    return { ...this.readiness };
  }

  private async loadInstalledClis(): Promise<void> {
    if (
      this.installedClisLoading ||
      typeof this.hubClient.accountsResolve !== "function"
    ) {
      return;
    }
    this.installedClisLoading = true;
    try {
      const res = await this.hubClient.accountsResolve();
      if (this.disposed) {
        return;
      }
      const rawAccounts = res && res.ok && res.accounts ? res.accounts : null;
      if (rawAccounts) {
        const next: Record<CliKind, boolean> = {
          claude: rawAccounts.claude ? Boolean(rawAccounts.claude.executable_found) : false,
          codex: rawAccounts.codex ? Boolean(rawAccounts.codex.executable_found) : false,
          agy: rawAccounts.agy ? Boolean(rawAccounts.agy.executable_found) : false,
        };
        const prevSig = this.installedClis ? JSON.stringify(this.installedClis) : "";
        const nextSig = JSON.stringify(next);
        this.installedClis = next;
        if (this.view && prevSig !== nextSig) {
          this.refresh(this.activeTargetKey);
        }
      }
    } catch {
      // Best-effort CLI installation probe.
    } finally {
      this.installedClisLoading = false;
    }
  }

  private async focusOrReopenTarget(targetKey: string): Promise<void> {
    const clean = targetKey.trim();
    if (!clean) {
      return;
    }
    if (clean.startsWith("term:")) {
      const tid = clean.slice(5);
      if (tid) {
        await this.terminalManager.focusTerminalById(tid);
      }
      return;
    }
    const snap = this.hubClient.readSnapshot().state;
    const sess = snap.sessions?.[clean];
    const isClosed = Boolean(sess?.closed || sess?.status === "closed");
    if (!isClosed) {
      const focused = await this.terminalManager.focusSession(clean);
      if (focused) {
        return;
      }
    }
    await this.terminalManager.reopenSession(clean);
  }

  private getEffectiveRoster(): RosterEntry[] {
    return this.lastValidRoster ?? [];
  }

  private getEffectiveRosterDefaults(): RosterDefaults {
    return this.lastValidRosterDefaults ?? {};
  }

  private resolveDefaultTargetForMode(
    mode: "delegate" | "commander",
    allowed: readonly RosterEntry[]
  ): string {
    if (allowed.length === 0) {
      return "";
    }
    const defaults = this.getEffectiveRosterDefaults();
    const roleKey = mode === "commander" ? "commander" : "worker";
    const flatVal = defaults[roleKey];
    const flatWorker = defaults.worker;
    const candidates = [flatVal, flatWorker].filter(
      (v): v is string => typeof v === "string" && v.trim().length > 0
    );
    for (const cand of candidates) {
      const match = allowed.find((r) => r.canonical === cand.trim());
      if (match) {
        return match.canonical;
      }
    }
    const isNested =
      typeof defaults.agy === "object" ||
      typeof defaults.codex === "object" ||
      typeof defaults.claude === "object";
    if (isNested) {
      const firstCli = allowed[0]?.cli ?? "codex";
      const preferredClis =
        mode === "commander"
          ? ["agy", "codex"]
          : firstCli === "agy"
          ? ["agy", "codex"]
          : ["codex", "agy"];
      for (const cliName of preferredClis) {
        const cliMap = defaults[cliName as keyof RosterDefaults];
        const mapped =
          cliMap && typeof cliMap === "object"
            ? (cliMap as Record<string, unknown>)[roleKey]
            : undefined;
        if (typeof mapped === "string" && mapped.trim()) {
          const byMapped = allowed.find((r) => r.canonical === mapped.trim());
          if (byMapped) {
            return byMapped.canonical;
          }
        }
        const match = allowed.find(
          (r) => r.canonical === cliName || r.cli === cliName
        );
        if (match) {
          return match.canonical;
        }
      }
    }
    return allowed[0].canonical;
  }

  getRosterForForm(
    _mode: "delegate" | "commander" = "delegate",
    roster: readonly RosterEntry[] = this.getEffectiveRoster()
  ): RosterEntry[] {
    return roster.filter(
      (entry) =>
        entry.kind === "launch" &&
        !entry.never_launch &&
        !isNoteTaskCli(entry.cli)
    );
  }

  private getFallbackWorkspaceCwd(): string {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    this.htmlInitialized = false;
    // Static view names only refresh on window reload; set the title at runtime
    // so a hot update (extension host restart) shows the current name.
    webviewView.title = "LoA";
    const extUri = this.getExtensionUri();
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(extUri, "media")],
    };

    webviewView.webview.onDidReceiveMessage((msg) => {
      void this.handleMessage(msg);
    });
    this.visibilitySub?.dispose();
    this.visibilitySub =
      typeof webviewView.onDidChangeVisibility === "function"
        ? webviewView.onDidChangeVisibility(() => {
            if (!this.disposed && webviewView.visible && this.dirtyWhileHidden) {
              this.dirtyWhileHidden = false;
              this.refresh(this.activeTargetKey);
            }
          })
        : null;
    webviewView.onDidDispose(() => {
      this.visibilitySub?.dispose();
      this.visibilitySub = null;
      if (this.view === webviewView) {
        this.view = null;
        this.htmlInitialized = false;
        this.dirtyWhileHidden = false;
      }
      if (this.pendingLayoutResolve) {
        this.pendingLayoutResolve(null);
        this.pendingLayoutResolve = null;
      }
    });

    this.refresh(this.activeTargetKey);
    if (
      !this.lastValidRoster &&
      (typeof this.hubClient.getRosterData === "function" ||
        typeof this.hubClient.roster === "function")
    ) {
      const beforeClis = resolveConfiguredLaunchClis(this.lastValidRoster).join(",");
      void this.loadRoster().then(() => {
        if (this.disposed || !this.view) {
          return;
        }
        const afterClis = resolveConfiguredLaunchClis(this.lastValidRoster).join(",");
        if (afterClis !== beforeClis) {
          this.refresh(this.activeTargetKey);
        }
      });
    }
    if (
      !this.installedClis &&
      !this.installedClisLoading &&
      typeof this.hubClient.accountsResolve === "function"
    ) {
      void this.loadInstalledClis();
    }
  }

  private getExtensionUri(): vscode.Uri {
    if (this.options?.extensionUri) {
      return this.options.extensionUri;
    }
    return vscode.Uri.file(this.hubClient.getCoreHubPath());
  }

  getLastViewModel(): CardSidebarViewModel | null {
    return this.lastViewModel;
  }

  getLastBodyHtml(): string {
    return this.lastBodyHtml;
  }

  getUiStyle(): UiStyle {
    return this.uiStyle;
  }

  getScoreWindowHours(): ScoreWindowHours {
    return this.scoreWindowHours;
  }

  setScoreWindowHours(hours: ScoreWindowHours): void {
    const next = normalizeScoreWindowHours(hours);
    if (this.scoreWindowHours === next) {
      return;
    }
    this.scoreWindowHours = next;
    if (this.options?.memento) {
      void Promise.resolve(
        this.options.memento.update(SCORE_WINDOW_MEMENTO_KEY, next)
      ).catch(() => undefined);
    }
    this.options?.onScoreWindowChanged?.(next);
    if (this.view && isModernUiStyle(this.uiStyle) && !this.disposed) {
      this.refresh(this.activeTargetKey);
    }
  }

  async flushPendingCollapseWrites(): Promise<void> {
    if (this.cardCollapseChains.size > 0) {
      await Promise.allSettled(Array.from(this.cardCollapseChains.values()));
    }
  }

  setUsageSnapshot(snapshot: UsageSnapshotResult | null): void {
    this.lastUsageSnapshot = snapshot;
    if (this.view && isModernUiStyle(this.uiStyle) && !this.disposed) {
      this.refresh(this.activeTargetKey);
    }
  }

  setUiStyle(style: UiStyle): void {
    const next = normalizeUiStyle(style, this.uiStyle);
    if (next === this.uiStyle) {
      return;
    }
    const prevWasModern = isModernUiStyle(this.uiStyle);
    const nextIsModern = isModernUiStyle(next);
    this.uiStyle = next;
    if (!this.view || this.disposed) {
      this.htmlInitialized = false;
      return;
    }
    if (prevWasModern && nextIsModern && this.htmlInitialized) {
      // Instant zero-reload switch between score <-> merged preserving folds, drafts & scroll.
      void this.view.webview.postMessage({ type: "setStyle", style: next });
      return;
    }
    this.htmlInitialized = false;
    this.lastBodyHtml = "";
    this.refresh(this.activeTargetKey);
  }

  getLastModernPayload(): Record<string, unknown> | null {
    return this.lastModernPayload;
  }

  private buildModernSidebarPayload(vm: CardSidebarViewModel): Record<string, unknown> {
    this.modernStateVersion += 1;
    const rawState = this.toDisplayState(
      this.latestHubState ?? this.hubClient.readSnapshot().state
    );
    const roundtables = this.getRoundtableModelsForState(rawState);
    const restartBannerText = this.coreRestartWarning
      ? formatCoreRestartWarningMessage(
          this.coreRestartWarning,
          this.coreRestartExtensionVersion,
          this.coreRestartCoreVersion
        )
      : "";
    const delegateRoster = this.openForm
      ? this.getRosterForForm(this.openForm.mode, this.getEffectiveRoster())
      : this.getEffectiveRoster();
    const openFormCard = this.openForm
      ? rawState.cards.find((c) => c.card_id === this.openForm!.cardId)
      : undefined;
    const openFormEntry = this.openForm
      ? delegateRoster.find((r) => r.canonical === this.openForm!.to)
      : undefined;
    const delegateResumeOptions =
      this.openForm && openFormCard && openFormEntry && !isNoteTaskCli(openFormEntry.cli)
        ? buildDelegateResumeOptions(
            rawState,
            openFormCard,
            openFormEntry.cli as TaskCliKind
          )
        : [];
    const quickSendPickerTargets = this.openQuickSendPicker
      ? buildQuickSendPickerTargets(
          rawState,
          this.openQuickSendPicker.cardId,
          this.openQuickSendPicker.sourceKey,
          this.pinnedQuickSendTargets[
            makeQuickSendPinKey(
              this.openQuickSendPicker.cardId,
              this.openQuickSendPicker.sourceKey
            )
          ] ?? null
        )
      : [];

    const groupExpanded: Record<string, boolean> = {};
    for (const [k, v] of this.roundtableGroupExpanded.entries()) {
      groupExpanded[k] = v;
    }
    const tabs: Record<string, string> = {};
    for (const [k, v] of this.roundtableTabs.entries()) {
      tabs[k] = v;
    }
    const selectedParticipants: Record<string, string> = {};
    for (const [k, v] of this.roundtableSelectedParticipant.entries()) {
      selectedParticipants[k] = v;
    }

    const payload = buildSlimModernSidebarPayload({
      version: this.modernStateVersion,
      vm: vm as unknown as Record<string, unknown>,
      rawState,
      roundtables: roundtables as unknown as Record<string, unknown>[],
      roundtableUi: {
        groupExpanded,
        expandedIds: Array.from(this.expandedRoundtables),
        tabs,
        selectedParticipants,
      },
      restartBannerText,
      readiness: this.readiness,
      installedClis: this.installedClis,
      launchClis: resolveConfiguredLaunchClis(this.lastValidRoster),
      supportsDelegation: getExtensionPlatform().supportsBackgroundDelegation(),
      openDelegateForm: this.openForm,
      delegateRoster,
      delegateResumeOptions,
      rosterUnavailable: this.rosterUnavailable,
      openFollowUp: this.openFollowUp,
      openSendToTask: this.openSendToTask,
      openQuickSendPicker: this.openQuickSendPicker,
      quickSendPickerTargets,
      quickSendFeedback: this.quickSendFeedback,
    });
    const inspectMap = new Map<string, RoundtableInspectSuccessResult>();
    for (const [rtId, cached] of this.roundtableInspectCache.entries()) {
      inspectMap.set(rtId, cached.data);
    }
    const scheduleScoreAsksRefresh = (): void => {
      if (this.disposed || this.scoreAsksRefreshTimer) {
        return;
      }
      this.scoreAsksRefreshTimer = setTimeout(() => {
        this.scoreAsksRefreshTimer = null;
        if (!this.disposed && this.view) {
          this.refresh(this.activeTargetKey);
        }
      }, 60);
      (this.scoreAsksRefreshTimer as { unref?: () => void }).unref?.();
    };
    const useAsyncPrompt =
      typeof this.hubClient.getLatestUserPromptCachedOrSchedule === "function";
    const nowMs = Date.now();
    const score = buildScoreModel({
      state: rawState,
      usageSnapshot: this.lastUsageSnapshot,
      unreadTaskIds: this.unreadStore.getUnreadTaskIds(rawState),
      roundtables,
      roundtableInspectCache: inspectMap,
      instrumentThresholds: resolveInstrumentThresholds(
        this.lastUsageSnapshot,
        rawState,
        nowMs
      ),
      scoreWindowHours: this.scoreWindowHours,
      nowMs,
      fallbackCwd: this.getFallbackWorkspaceCwd(),
      pendingCardCollapsed: this.pendingCardCollapsed,
      pinnedQuickSendTargets: this.pinnedQuickSendTargets,
      readLatestPrompt: (cli, tpath) =>
        useAsyncPrompt
          ? this.hubClient.getLatestUserPromptCachedOrSchedule(
              cli,
              tpath,
              scheduleScoreAsksRefresh
            )
          : this.hubClient.readLatestUserPrompt(cli, tpath),
      onAsksReady: scheduleScoreAsksRefresh,
      roster: this.getEffectiveRoster(),
      paused: rawState.paused,
      restartBannerText,
      readiness: this.readiness as unknown as Record<string, unknown>,
      installedClis: this.installedClis,
      launchClis: resolveConfiguredLaunchClis(this.lastValidRoster),
      supportsDelegation: getExtensionPlatform().supportsBackgroundDelegation(),
      openDelegateForm: this.openForm as unknown as Record<string, unknown> | null,
      delegateRoster: delegateRoster as unknown as Array<Record<string, unknown>>,
      delegateResumeOptions: delegateResumeOptions as unknown as Array<
        Record<string, unknown>
      >,
      rosterUnavailable: this.rosterUnavailable,
      openFollowUp: this.openFollowUp as unknown as Record<string, unknown> | null,
      openSendToTask: this.openSendToTask as unknown as Record<string, unknown> | null,
      openQuickSendPicker: this.openQuickSendPicker as unknown as Record<string, unknown> | null,
      quickSendPickerTargets: quickSendPickerTargets as unknown as Array<
        Record<string, unknown>
      >,
      quickSendFeedback: this.quickSendFeedback as unknown as Record<string, unknown> | null,
      roundtableUi: {
        groupExpanded,
        expandedIds: Array.from(this.expandedRoundtables),
        tabs,
        selectedParticipants,
      },
    });
    payload.score = score;
    payload.scoreWindowHours = this.scoreWindowHours;
    this.lastModernPayload = payload;
    return payload;
  }

  scrollToTop(): void {
    if (this.view) {
      void this.view.webview.postMessage({ type: "scrollToTop" });
    }
  }

  isViewVisible(): boolean {
    return Boolean(this.view?.visible);
  }

  setCoreRestartWarning(
    reason: string | null,
    options?: {
      extensionVersion?: string | null;
      coreVersion?: string | null;
    }
  ): void {
    const normalized = reason && reason.trim() ? reason.trim() : null;
    const normOpt = (v: string | null | undefined): string | null =>
      typeof v === "string" && v.trim() ? v.trim() : null;
    const nextExt = normalized ? normOpt(options?.extensionVersion) : null;
    const nextCore = normalized ? normOpt(options?.coreVersion) : null;
    if (
      this.coreRestartWarning === normalized &&
      this.coreRestartExtensionVersion === nextExt &&
      this.coreRestartCoreVersion === nextCore
    ) {
      return;
    }
    this.coreRestartWarning = normalized;
    this.coreRestartExtensionVersion = nextExt;
    this.coreRestartCoreVersion = nextCore;
    if (this.view) {
      this.refresh(this.activeTargetKey);
    }
  }

  private toDisplayState(state: HubState): HubState {
    return withTitleActivity(state, this.terminalManager?.getBusyTermIds?.());
  }

  /** Redraw after a change that is not in the state file. */
  refreshActivity(): void {
    if (this.view) {
      this.refresh(this.activeTargetKey);
    }
  }

  private buildCurrentViewModel(
    activeTargetKey: string | null = this.activeTargetKey
  ): CardSidebarViewModel {
    const hubState = this.hubClient.readSnapshot().state;
    this.latestHubState = hubState;
    const state = this.toDisplayState(hubState);
    const wsRoots = (vscode.workspace.workspaceFolders ?? []).map(
      (f) => f.uri.fsPath
    );
    const untrusted = checkCodexHookTrust(state, {
      workspaceRoots: wsRoots,
      expectedCodexHookPath: this.hubClient.resolveExpectedCodexHookPath(),
    });
    const mtimeCache = new Map<string, number | null>();
    const readCachedTranscriptMtimeMs = (
      cli: CliKind,
      tpath: string | null | undefined
    ): number | null => {
      const trimmed = typeof tpath === "string" ? tpath.trim() : "";
      if (!trimmed) {
        return null;
      }
      const cacheKey = `${cli}::${path.resolve(trimmed).toLowerCase()}`;
      if (mtimeCache.has(cacheKey)) {
        return mtimeCache.get(cacheKey) ?? null;
      }
      const val =
        typeof this.hubClient.readTranscriptMtimeMs === "function"
          ? this.hubClient.readTranscriptMtimeMs(cli, trimmed)
          : null;
      mtimeCache.set(cacheKey, val);
      return val;
    };
    const scheduleAsyncPromptRefresh = (): void => {
      if (this.disposed || this.promptRefreshTimer) {
        return;
      }
      this.promptRefreshTimer = setTimeout(() => {
        this.promptRefreshTimer = null;
        if (!this.disposed && this.view) {
          this.refresh(this.activeTargetKey);
        }
      }, 60);
      (this.promptRefreshTimer as { unref?: () => void }).unref?.();
    };
    const useAsyncPrompt =
      typeof this.hubClient.getLatestUserPromptCachedOrSchedule === "function";
    const vm = buildCardSidebarViewModel(state, {
      activeTargetKey,
      untrustedSessions: untrusted,
      unreadTaskIds: this.unreadStore.getUnreadTaskIds(state),
      fallbackCwd: this.getFallbackWorkspaceCwd(),
      rosterEntries: this.getEffectiveRoster(),
      treeExpandOverrides: this.treeExpandOverrides,
      transientExpandOverrides: this.transientExpandOverrides,
      pinnedQuickSendTargets: this.pinnedQuickSendTargets,
      readLatestPrompt: (cli, tpath) =>
        useAsyncPrompt
          ? this.hubClient.getLatestUserPromptCachedOrSchedule(
              cli,
              tpath,
              scheduleAsyncPromptRefresh
            )
          : this.hubClient.readLatestUserPrompt(cli, tpath),
      readTranscriptMtimeMs: readCachedTranscriptMtimeMs,
    });
    if (this.pendingCardCollapsed.size > 0) {
      for (const card of vm.cards) {
        const pend = this.pendingCardCollapsed.get(card.cardId);
        if (pend) {
          card.collapsed = pend.collapsed;
        }
      }
    }
    return vm;
  }

  refresh(activeTargetKey: string | null): void {
    this.activeTargetKey = activeTargetKey;
    const vm = this.buildCurrentViewModel(activeTargetKey);
    this.lastViewModel = vm;

    if (this.view) {
      this.view.badge =
        vm.pending.totalCount > 0
          ? {
              value: vm.pending.totalCount,
              tooltip: vm.pending.badgeTooltip,
            }
          : undefined;
      // Audit §4.2: Skip body construction and postMessage while hidden; one catch-up on reveal.
      if (this.view.visible === false) {
        this.dirtyWhileHidden = true;
        recordPerfCounter("sidebarHiddenSkips", 1);
        return;
      }
      this.dirtyWhileHidden = false;
      if (isModernUiStyle(this.uiStyle)) {
        const payload = this.buildModernSidebarPayload(vm);
        if (!this.htmlInitialized) {
          this.htmlInitialized = true;
          this.view.webview.html = buildModernWebviewHtml({
            webview: this.view.webview,
            extensionUri: this.getExtensionUri(),
            surface: "sidebar",
            style: this.uiStyle,
            title: "LoA",
            initialPayload: {
              surface: "sidebar",
              uiStyle: this.uiStyle,
              payload,
            },
          });
          recordPerfCounter("sidebarBodyPosts", 1);
        } else {
          void this.view.webview.postMessage({
            type: "state",
            uiStyle: this.uiStyle,
            payload,
          });
          recordPerfCounter("sidebarBodyPosts", 1);
        }
        return;
      }
      const bodyHtml = this.buildBodyHtml(this.view.webview, vm);
      recordPerfCounter("sidebarBodyBuilds", 1);
      if (!this.htmlInitialized) {
        this.htmlInitialized = true;
        this.lastBodyHtml = bodyHtml;
        this.view.webview.html = this.buildDocumentHtml(
          this.view.webview,
          bodyHtml
        );
        recordPerfCounter("sidebarBodyPosts", 1);
      } else if (bodyHtml === this.lastBodyHtml) {
        recordPerfCounter("sidebarUnchangedSkips", 1);
      } else {
        this.lastBodyHtml = bodyHtml;
        void this.view.webview.postMessage({ type: "update", html: bodyHtml });
        recordPerfCounter("sidebarBodyPosts", 1);
      }
    }
  }

  async flushPendingPromptRefreshes(): Promise<void> {
    if (typeof this.hubClient.awaitPendingLatestPromptReads === "function") {
      await this.hubClient.awaitPendingLatestPromptReads();
      // Let .then() callbacks attached by getCachedOrSchedule run before flushing timer.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (this.promptRefreshTimer) {
      clearTimeout(this.promptRefreshTimer);
      this.promptRefreshTimer = null;
      if (!this.disposed && this.view) {
        this.refresh(this.activeTargetKey);
      }
    }
  }

  async measureLayout(timeoutMs = 2000): Promise<SidebarLayoutMetrics | null> {
    if (!this.view) {
      return null;
    }
    return new Promise<SidebarLayoutMetrics | null>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingLayoutResolve === done) {
          this.pendingLayoutResolve = null;
        }
        resolve(null);
      }, timeoutMs);
      const done = (metrics: SidebarLayoutMetrics | null) => {
        clearTimeout(timer);
        resolve(metrics);
      };
      this.pendingLayoutResolve = done;
      void this.view!.webview.postMessage({ type: "measureLayout" });
    });
  }

  private locateBatch(
    batchId: string,
    targetKey: string
  ): BatchRecord | undefined {
    const state = this.hubClient.readSnapshot().state;
    if (batchId) {
      for (const b of Object.values(state.batches)) {
        if (b && b.batch_id === batchId) {
          return b;
        }
      }
      for (const b of Object.values(state.pending_receipts)) {
        if (b && b.batch_id === batchId) {
          return b;
        }
      }
      return undefined;
    }
    return targetKey ? state.batches[targetKey] : undefined;
  }

  async createCardPrompt(): Promise<CardRecord | null> {
    const name = await vscode.window.showInputBox({
      title: "＋ 新卡片",
      prompt: "输入卡片名称（按研究线或子任务手工分组，可包含同目录或跨目录对话）",
      placeHolder: "例如：示例任务卡片",
      validateInput: (val) => (val.trim() ? null : "卡片名称不能为空"),
    });
    if (!name || !name.trim()) {
      return null;
    }
    const res = await this.hubClient.cardCreate(name.trim());
    if (!res.ok) {
      void vscode.window.showErrorMessage(`创建卡片失败：${res.message}`);
      return null;
    }
    await this.onStateChanged();
    return res.card;
  }

  async renameCardPrompt(cardId: string): Promise<boolean> {
    const state = this.hubClient.readSnapshot().state;
    const card = state.cards.find((c) => c.card_id === cardId);
    if (!card) {
      return false;
    }
    const nextName = await vscode.window.showInputBox({
      title: `重命名卡片「${card.name}」`,
      prompt: "输入新的卡片名称",
      value: card.name,
      validateInput: (val) => (val.trim() ? null : "卡片名称不能为空"),
    });
    if (!nextName || !nextName.trim()) {
      return false;
    }
    const res = await this.hubClient.cardRename(cardId, nextName.trim());
    if (!res.ok) {
      void vscode.window.showErrorMessage(`重命名失败：${res.message}`);
      return false;
    }
    await this.onStateChanged();
    return true;
  }

  async editCardNotePrompt(cardId: string): Promise<boolean> {
    const state = this.hubClient.readSnapshot().state;
    const card = state.cards.find((c) => c.card_id === cardId);
    if (!card) {
      return false;
    }
    const hintKey = "lordOfAgent.seenNoteLocalHint";
    const alreadySeen =
      this.noteHintShownLocal ||
      Boolean(this.options?.memento?.get<boolean>(hintKey, false));
    const showFirstEditNotice = !alreadySeen || !card.note.trim();

    const nextNote = await vscode.window.showInputBox({
      title: `编辑「${card.name}」备注`,
      prompt: showFirstEditNotice
        ? "仅本地，不随交接附上（留空可清除）"
        : "编辑本地备注（仅本地，不随交接附上；留空可清除）",
      value: card.note,
      placeHolder: "记录背景、目标、约束条件或待办…",
    });
    if (nextNote === undefined) {
      return false;
    }
    this.noteHintShownLocal = true;
    if (this.options?.memento) {
      await this.options.memento.update(hintKey, true);
    }
    const res = await this.hubClient.cardNote(cardId, nextNote);
    if (!res.ok) {
      void vscode.window.showErrorMessage(`更新备注失败：${res.message}`);
      return false;
    }
    await this.onStateChanged();
    return true;
  }

  async editSessionNotePrompt(sessionKey: string): Promise<boolean> {
    const state = this.hubClient.readSnapshot().state;
    const sess = state.sessions[sessionKey];
    if (!sess) {
      return false;
    }
    const hintKey = "lordOfAgent.seenNoteLocalHint";
    const alreadySeen =
      this.noteHintShownLocal ||
      Boolean(this.options?.memento?.get<boolean>(hintKey, false));
    const currentNote = typeof sess.note === "string" ? sess.note : "";
    const showFirstEditNotice = !alreadySeen || !currentNote.trim();
    const displayLabel = resolveSessionDisplayLabel(sess);

    const nextNote = await vscode.window.showInputBox({
      title: `编辑「${displayLabel}」备注`,
      prompt: showFirstEditNotice
        ? "仅本地，不随交接附上（留空可清除）"
        : "编辑本地备注（仅本地，不随交接附上；留空可清除）",
      value: currentNote,
      placeHolder: "记录对话要点、进展或待办…",
    });
    if (nextNote === undefined) {
      return false;
    }
    this.noteHintShownLocal = true;
    if (this.options?.memento) {
      await this.options.memento.update(hintKey, true);
    }
    const res = await this.hubClient.sessionNote(sessionKey, nextNote);
    if (!res.ok) {
      void vscode.window.showErrorMessage(`更新备注失败：${res.message}`);
      return false;
    }
    await this.onStateChanged();
    return true;
  }

  async newTerminalInCard(
    cardId: string,
    explicitCli?: CliKind
  ): Promise<string | null> {
    const state = this.hubClient.readSnapshot().state;
    const card = state.cards.find((c) => c.card_id === cardId);
    if (!card) {
      return null;
    }
    if (explicitCli && isRecognisedCliKind(explicitCli)) {
      const cliLabel = getCanonicalCliLabel(explicitCli);
      if (this.installedClis && this.installedClis[explicitCli] === false) {
        const picked = await vscode.window.showWarningMessage(
          `未检测到 ${cliLabel} 可执行文件，请先安装或在「LordOfAgent 设置」中配置路径后再打开。`,
          "打开设置"
        );
        if (picked === "打开设置") {
          await this.options?.onOpenSettings?.({ section: "execution" });
        }
        return null;
      }
      const termId = await this.terminalManager.createHubTerminal(
        explicitCli,
        `${cliLabel} 会话`,
        {
          cardName: card.name,
          cardId: card.card_id,
          cwd: computeCardDefaultCwd(
            state,
            card,
            this.getFallbackWorkspaceCwd()
          ),
        }
      );
      if (!termId) {
        return null;
      }
      await this.onStateChanged();
      return termId;
    }
    const termId = await this.terminalManager.createHubTerminalPrompt({
      cardName: card.name,
      cardId: card.card_id,
    });
    if (!termId) {
      return null;
    }
    await this.onStateChanged();
    return termId;
  }

  async launchUnownedCliTerminal(cli: CliKind): Promise<string | null> {
    const cliLabel = getCanonicalCliLabel(cli);
    if (this.installedClis && this.installedClis[cli] === false) {
      const picked = await vscode.window.showWarningMessage(
        `未检测到 ${cliLabel} 可执行文件，请先安装或在「LordOfAgent 设置」中配置路径后再打开。`,
        "打开设置"
      );
      if (picked === "打开设置") {
        await this.options?.onOpenSettings?.({ section: "execution" });
      }
      return null;
    }
    const defaultName = `${cliLabel} 会话`;
    try {
      const termId = await this.terminalManager.createHubTerminal(
        cli,
        defaultName,
        {
          cardName: null,
          cardId: null,
        }
      );
      if (!termId) {
        return null;
      }
      await this.onStateChanged();
      return termId;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(`新开 ${cliLabel} 终端失败：${msg}`);
      return null;
    }
  }

  async addToCardPicker(
    cardId: string,
    opts?: { existingOnly?: boolean }
  ): Promise<boolean> {
    const state = this.hubClient.readSnapshot().state;
    const card = state.cards.find((c) => c.card_id === cardId);
    if (!card) {
      return false;
    }
    const ownSet = new Set<string>(card.members);
    const allSessions = Object.values(state.sessions).filter(
      (s) =>
        s &&
        isRecognisedCliKind(s.cli) &&
        !ownSet.has(s.session_key) &&
        !isTaskOrphanSession(state, s)
    );

    const labelGroups = new Map<string, typeof allSessions>();
    for (const s of allSessions) {
      const k = resolveSessionDisplayLabel(s).trim();
      const arr = labelGroups.get(k) ?? [];
      arr.push(s);
      labelGroups.set(k, arr);
    }
    const shortIdBySessionKey = new Map<string, string>();
    for (const group of labelGroups.values()) {
      if (group.length > 1) {
        const subMap = computeDistinguishingShortIds(group);
        for (const [sk, sid] of subMap.entries()) {
          shortIdBySessionKey.set(sk, sid);
        }
      }
    }

    allSessions.sort((a, b) => {
      if (a.closed !== b.closed) {
        return a.closed ? 1 : -1;
      }
      return (b.updated_at || "").localeCompare(a.updated_at || "");
    });

    interface AddPickItem extends vscode.QuickPickItem {
      action: "new_terminal" | "add_session";
      sessionKey?: string;
    }

    const items: AddPickItem[] = [];
    if (!opts?.existingOnly) {
      items.push({
        label: "+ 新开 Claude / Codex / agy 终端…",
        detail: "在独立窗口打开，第一轮提交后自动记进这张卡片",
        action: "new_terminal",
      });
    }

    if (allSessions.length > 0) {
      items.push({
        label: "最近的对话",
        kind: vscode.QuickPickItemKind.Separator,
        action: "add_session",
      });
      const extUri = this.getExtensionUri();
      const nowMs = Date.now();
      const latestPrompts =
        typeof this.hubClient.readLatestUserPromptAsync === "function"
          ? await Promise.all(
              allSessions.map((s) =>
                this.hubClient.readLatestUserPromptAsync(
                  s.cli,
                  s.transcript_path,
                  { capFullText: 300 }
                )
              )
            )
          : allSessions.map((s) =>
              this.hubClient.readLatestUserPrompt(s.cli, s.transcript_path)
            );
      const cardByMember =
        typeof this.hubClient.getDerivedIndexes === "function"
          ? this.hubClient.getDerivedIndexes(state).cardByMember
          : null;

      for (let idx = 0; idx < allSessions.length; idx++) {
        const s = allSessions[idx];
        const otherCard =
          cardByMember?.get(s.session_key) ??
          findCardForMember(state, s.session_key);
        const latest = latestPrompts[idx] ?? null;
        const age = formatPromptAgeCn(
          latest?.timestamp ?? s.last_event_at ?? s.updated_at,
          nowMs
        );
        const isDuplicateName =
          (labelGroups.get(resolveSessionDisplayLabel(s).trim())?.length ?? 0) > 1;
        const shortId =
          shortIdBySessionKey.get(s.session_key) ?? s.session_id.slice(0, 8);

        let statusTag = "";
        const livePendingReopen = resolveLivePendingReopenTerminal(state, s);
        const liveInteractive = isLiveLoaInteractiveSession(state, s);
        if ((s.closed || s.status === "closed") && !livePendingReopen) {
          statusTag = age ? `终端已关 · ${age}` : "终端已关";
        } else if (s.approval_pending || s.status === "waiting_for_approval") {
          statusTag = "待审批";
        } else if (liveInteractive && (s.unseen_reply || s.status === "your_turn")) {
          statusTag = "等你回复";
        } else if (s.status === "running") {
          statusTag = "运行中";
        } else if (!livePendingReopen && (s.binding_state === "unbound" || !s.term_id)) {
          statusTag = "未定位";
        } else {
          statusTag = "空闲";
        }

        const descParts: string[] = [];
        if (otherCard && otherCard.card_id !== cardId) {
          descParts.push(`从 ${otherCard.name} 移入`);
        } else if (statusTag) {
          descParts.push(statusTag);
        }
        if (otherCard && s.closed) {
          descParts.push("终端已关");
        }
        if (isDuplicateName) {
          descParts.push(shortId);
        }

        const promptQuote = latest?.previewText
          ? `“${latest.previewText}”`
          : "暂无提问记录";
        const detailText = age ? `${promptQuote} · ${age}` : promptQuote;

        items.push({
          label: resolveSessionDisplayLabel(s),
          description: descParts.join(" · "),
          detail: detailText,
          iconPath: getCliIconUri(extUri, s.cli, Boolean(s.closed)),
          action: "add_session",
          sessionKey: s.session_key,
        });
      }
    }

    if (items.length === 0) {
      void vscode.window.showInformationMessage("当前没有可加入卡片的已有对话。");
      return false;
    }

    const picked = await vscode.window.showQuickPick(items, {
      title: `添加到“${card.name}”`,
      placeHolder: "输入名称或首句筛选",
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (!picked) {
      return false;
    }
    if (picked.action === "new_terminal") {
      return Boolean(await this.newTerminalInCard(cardId));
    }
    if (picked.sessionKey) {
      const res = await this.hubClient.cardAdd(cardId, picked.sessionKey);
      if (!res.ok) {
        void vscode.window.showErrorMessage(`添加失败：${res.message}`);
        return false;
      }
      await this.onStateChanged();
      return true;
    }
    return false;
  }

  async openCardMenu(cardId: string, directAction?: string): Promise<void> {
    const state = this.hubClient.readSnapshot().state;
    const card = state.cards.find((c) => c.card_id === cardId);
    if (!card) {
      return;
    }
    const ordered = [...state.cards].sort((a, b) => a.order - b.order);
    const idx = ordered.findIndex((c) => c.card_id === cardId);

    type CardMenuAction = "add" | "note" | "rename" | "up" | "down" | "delete";
    const allowedDirect = new Set<CardMenuAction>([
      "add",
      "note",
      "rename",
      "up",
      "down",
      "delete",
    ]);
    let chosenAction: CardMenuAction | null =
      directAction && allowedDirect.has(directAction as CardMenuAction)
        ? (directAction as CardMenuAction)
        : null;

    if (!chosenAction) {
      const picks: Array<vscode.QuickPickItem & { action: CardMenuAction }> = [
        { label: "添加对话…", action: "add" },
        { label: card.note.trim() ? "编辑备注" : "添加备注", action: "note" },
        { label: "重命名", action: "rename" },
      ];
      if (idx > 0) {
        picks.push({ label: "上移", action: "up" });
      }
      if (idx >= 0 && idx < ordered.length - 1) {
        picks.push({ label: "下移", action: "down" });
      }
      picks.push({
        label: "删除卡片（对话保留）",
        description: "保留所有对话、终端和未完成回执",
        action: "delete",
      });

      const chosen = await vscode.window.showQuickPick(picks, {
        title: `卡片操作 · ${card.name}`,
        placeHolder: "选择操作",
      });
      if (!chosen) {
        return;
      }
      chosenAction = chosen.action;
    }

    switch (chosenAction) {
      case "add":
        await this.addToCardPicker(cardId);
        break;
      case "note":
        await this.editCardNotePrompt(cardId);
        break;
      case "rename":
        await this.renameCardPrompt(cardId);
        break;
      case "up":
        await this.hubClient.cardOrder(cardId, { direction: "up" });
        await this.onStateChanged();
        break;
      case "down":
        await this.hubClient.cardOrder(cardId, { direction: "down" });
        await this.onStateChanged();
        break;
      case "delete":
        await this.deleteCardWithConfirm(cardId);
        break;
    }
  }

  async openRowMenu(
    cardId: string,
    memberKey: string,
    directAction?: string
  ): Promise<void> {
    const state = this.hubClient.readSnapshot().state;
    const card = state.cards.find((c) => c.card_id === cardId);
    if (!card) {
      return;
    }
    const isPendingTerm = memberKey.startsWith("term:");
    const sess = !isPendingTerm ? state.sessions[memberKey] : undefined;
    const term = isPendingTerm
      ? state.terminals[memberKey.slice(5)]
      : sess?.term_id
      ? state.terminals[sess.term_id]
      : undefined;
    const label = sess
      ? resolveSessionDisplayLabel(sess)
      : term?.label ?? memberKey;
    const isClosed = Boolean(sess?.closed || sess?.status === "closed");

    type RowMenuAction = "open" | "send" | "note" | "move" | "remove";
    const allowedDirect = new Set<RowMenuAction>([
      "open",
      "send",
      "note",
      "move",
      "remove",
    ]);
    let chosenAction: RowMenuAction | null =
      directAction && allowedDirect.has(directAction as RowMenuAction)
        ? (directAction as RowMenuAction)
        : null;

    if (!chosenAction) {
      const picks: Array<vscode.QuickPickItem & { action: RowMenuAction }> = [
        { label: "打开终端窗口", action: "open" },
      ];

      if (sess && sess.turn_count > 0) {
        picks.push({ label: "挑内容发送…", action: "send" });
      }
      if (sess) {
        const hasSessNote =
          typeof sess.note === "string" && sess.note.trim().length > 0;
        picks.push({
          label: hasSessNote ? "编辑备注" : "添加备注",
          action: "note",
        });
      }
      picks.push(
        { label: "移到别的卡片…", action: "move" },
        { label: "移出卡片", action: "remove" }
      );

      const chosen = await vscode.window.showQuickPick(picks, {
        title: label,
        placeHolder: `卡片「${card.name}」成员操作`,
      });
      if (!chosen) {
        return;
      }
      chosenAction = chosen.action;
    }

    switch (chosenAction) {
      case "open": {
        await this.openMember(memberKey);
        break;
      }
      case "send": {
        if (this.options?.onSendFromSource) {
          await this.options.onSendFromSource(memberKey);
        } else {
          await vscode.commands.executeCommand(
            "lordOfAgent.sendFromSource",
            memberKey
          );
        }
        break;
      }
      case "note": {
        if (sess) {
          await this.editSessionNotePrompt(sess.session_key);
        }
        break;
      }
      case "move": {
        await this.moveMemberPrompt(cardId, memberKey, label);
        break;
      }
      case "remove": {
        await this.removeCardMemberWithConfirm(cardId, memberKey);
        break;
      }
    }
  }

  /** Double-click / Enter / menu "open": reopen a closed session, focus a live one, or locate. */
  async openMember(memberKey: string): Promise<void> {
    if (!memberKey) {
      return;
    }
    if (memberKey.startsWith("term:")) {
      await this.terminalManager.focusTerminalById(memberKey.slice(5));
      await this.onStateChanged();
      return;
    }
    await this.terminalManager.reapDeadTerminals();
    const state = this.hubClient.readSnapshot().state;
    const runningTask = findRunningTaskForSession(state, memberKey);
    if (runningTask) {
      await openTaskOutputReadOnly(runningTask, state, {
        provider: this.options?.readonlyProvider,
      });
      void vscode.window.showInformationMessage(
        "该会话正由后台任务运行，已只读打开实时输出"
      );
      return;
    }

    const sess = state.sessions[memberKey];
    if (sess?.session_id) {
      try {
        const wc = await this.hubClient.taskWriterCheck({
          cli: sess.cli,
          nativeSessionId: sess.session_id,
          cliHome: sess.cli_home ?? null,
        });
        if (
          wc.ok &&
          wc.blocked &&
          (wc.writerType === "task" || wc.blockedBy?.startsWith("task:"))
        ) {
          const blockingTaskId = wc.blockedBy?.startsWith("task:")
            ? wc.blockedBy.slice("task:".length)
            : null;
          const blockingTask = blockingTaskId
            ? state.tasks?.[blockingTaskId]
            : undefined;
          if (blockingTask) {
            await openTaskOutputReadOnly(blockingTask, state, {
              provider: this.options?.readonlyProvider,
            });
          } else {
            const doc = await vscode.workspace.openTextDocument({
              language: "markdown",
              content: `# 会话正由后台任务占用\n\n- blockedBy: ${wc.blockedBy ?? "task"}\n- session_key: ${memberKey}\n`,
            });
            await vscode.window.showTextDocument(doc, { preview: true });
          }
          void vscode.window.showInformationMessage(
            "该会话正由后台任务运行，已只读打开实时输出"
          );
          return;
        }
      } catch {
        // Legacy cores without `hub task writer-check` fall through safely.
      }
    }

    // Double-click always brings the conversation to the front: reuse its live terminal when one
    // exists (reopenSession focuses it), otherwise resume it in a new terminal in the card window.
    await this.terminalManager.reopenSession(memberKey);
    await this.onStateChanged();
  }

  async openDelegateForm(
    cardId: string,
    mode: "delegate" | "commander" = "delegate",
    prefillBrief?: string
  ): Promise<DelegateFormState | null> {
    if (!getExtensionPlatform().supportsBackgroundDelegation()) {
      void vscode.window.showInformationMessage("macOS（实验性）暂不支持后台委派");
      return null;
    }
    const state = this.hubClient.readSnapshot().state;
    const card = state.cards.find((c) => c.card_id === cardId);
    if (!card) {
      return null;
    }
    const roster = await this.loadRoster();
    const allowed = this.getRosterForForm(mode, roster);
    const defaultTo = this.resolveDefaultTargetForMode(mode, allowed);
    const defaultCwd = computeCardDefaultCwd(
      state,
      card,
      this.getFallbackWorkspaceCwd()
    );
    this.openForm = {
      cardId,
      mode,
      to: defaultTo,
      briefText: typeof prefillBrief === "string" ? prefillBrief : "",
      briefFile: "",
      cwd: defaultCwd,
      resumeValue: "",
      errorMessage: null,
      submitting: false,
    };
    this.formHostResetGen += 1;
    this.refresh(this.activeTargetKey);
    return this.getOpenDelegateFormState();
  }

  closeDelegateForm(): void {
    if (!this.openForm) {
      return;
    }
    this.openForm = null;
    this.formHostResetGen += 1;
    this.refresh(this.activeTargetKey);
  }

  async submitDelegateForm(
    cardId: string,
    payload?: DelegateFormPayload
  ): Promise<DelegateResult> {
    if (!getExtensionPlatform().supportsBackgroundDelegation()) {
      void vscode.window.showInformationMessage("macOS（实验性）暂不支持后台委派");
      return {
        ok: false,
        error: "unsupported_platform",
        message: "macOS（实验性）暂不支持后台委派",
      };
    }
    const state = this.hubClient.readSnapshot().state;
    const card = state.cards.find((c) => c.card_id === cardId);
    if (!this.lastValidRoster) {
      await this.loadRoster();
    }

    const effectiveMode = payload?.mode ?? this.openForm?.mode ?? "delegate";
    const allowedForSubmit = this.getRosterForForm(effectiveMode);
    const fallbackTo = this.resolveDefaultTargetForMode(
      effectiveMode,
      allowedForSubmit
    );

    if (!this.openForm || this.openForm.cardId !== cardId) {
      const mode = payload?.mode ?? "delegate";
      const defaultCwd = computeCardDefaultCwd(
        state,
        card,
        this.getFallbackWorkspaceCwd()
      );
      this.openForm = {
        cardId,
        mode,
        to: payload?.to ?? fallbackTo,
        briefText: payload?.briefText ?? "",
        briefFile: payload?.briefFile ?? "",
        cwd: payload?.cwd ?? defaultCwd,
        resumeValue: payload?.resumeValue ?? "",
        errorMessage: null,
        submitting: false,
      };
    } else if (payload) {
      if (payload.mode !== undefined) {
        this.openForm.mode = payload.mode;
      }
      if (payload.to !== undefined) {
        this.openForm.to = payload.to;
      }
      if (payload.briefText !== undefined) {
        this.openForm.briefText = payload.briefText;
      }
      if (payload.briefFile !== undefined) {
        this.openForm.briefFile = payload.briefFile;
      }
      if (payload.cwd !== undefined) {
        this.openForm.cwd = payload.cwd;
      }
      if (payload.resumeValue !== undefined) {
        this.openForm.resumeValue = payload.resumeValue;
      }
    }

    const form = this.openForm;
    if (
      this.rosterUnavailable ||
      allowedForSubmit.length === 0 ||
      !form.to.trim()
    ) {
      form.errorMessage = "目标名单不可用 (roster unavailable)";
      form.submitting = false;
      this.formHostResetGen += 1;
      this.refresh(this.activeTargetKey);
      return {
        ok: false,
        error: "roster_unavailable",
        message: form.errorMessage,
      };
    }
    const cleanText = form.briefText.trim();
    const cleanFile = form.briefFile.trim();
    if (!cleanText && !cleanFile) {
      form.errorMessage = "请填写委派内容或选择任务文件";
      form.submitting = false;
      this.formHostResetGen += 1;
      this.refresh(this.activeTargetKey);
      return {
        ok: false,
        error: "empty_brief",
        message: form.errorMessage,
      };
    }

    const cleanCwd = form.cwd.trim();
    if (!cleanCwd) {
      form.errorMessage = "请填写工作目录";
      form.submitting = false;
      this.formHostResetGen += 1;
      this.refresh(this.activeTargetKey);
      return {
        ok: false,
        error: "empty_cwd",
        message: form.errorMessage,
      };
    }

    let briefTextArg: string | undefined = undefined;
    let briefFileArg: string | undefined = undefined;
    if (cleanFile && !cleanText) {
      briefFileArg = cleanFile;
    } else if (!cleanFile && cleanText) {
      briefTextArg = form.briefText;
    } else {
      try {
        const fileContent = await fs.promises.readFile(cleanFile, "utf8");
        briefTextArg = `${form.briefText}\n\n[附带文件：${cleanFile}]\n${fileContent}`;
      } catch (err) {
        form.errorMessage = `无法读取所选文件：${
          err instanceof Error ? err.message : String(err)
        }`;
        form.submitting = false;
        this.formHostResetGen += 1;
        this.refresh(this.activeTargetKey);
        return {
          ok: false,
          error: "brief_file_unreadable",
          message: form.errorMessage,
        };
      }
    }

    const role: TaskRole = form.mode === "commander" ? "commander" : "worker";
    const resumeVal = form.resumeValue.trim();
    let threadOf: string | undefined = undefined;
    let resume: string | undefined = undefined;
    if (resumeVal.startsWith("member:")) {
      threadOf = resumeVal.slice("member:".length);
    } else if (resumeVal.startsWith("task:")) {
      resume = resumeVal.slice("task:".length);
    }

    form.submitting = true;
    form.errorMessage = null;
    this.formHostResetGen += 1;
    this.refresh(this.activeTargetKey);

    let res: DelegateResult;
    try {
      res = await this.hubClient.delegate({
        to: form.to,
        briefText: briefTextArg,
        briefFile: briefFileArg,
        role,
        cwd: cleanCwd,
        cardId,
        threadOf,
        resume,
        title: payload?.title,
        requestedBy: "user",
      });
    } catch (err) {
      res = {
        ok: false,
        error: "delegate_failed",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    if (!res.ok) {
      let msg = res.message || res.error || "委派失败";
      if (
        res.error === "needs_target" &&
        Array.isArray(res.candidates) &&
        res.candidates.length > 0
      ) {
        const isCcTarget =
          form.to.trim().toLowerCase() === "cc" ||
          form.to.trim().toLowerCase() === "claude";
        msg = isCcTarget
          ? `${msg}（请在“续用”中选择目标 claude 会话）`
          : `${msg}（请在“续用”中选择目标会话）`;
      }
      if (this.openForm && this.openForm.cardId === cardId) {
        this.openForm.errorMessage = msg;
        this.openForm.submitting = false;
        this.formHostResetGen += 1;
        this.refresh(this.activeTargetKey);
      }
      return res;
    }

    this.dispatchedCardIds.add(cardId);
    if (res.task_id) {
      this.dispatchedTaskIds.add(res.task_id);
    }
    this.openForm = null;
    this.formHostResetGen += 1;
    await this.onStateChanged();
    return res;
  }

  openFollowUpBox(taskId: string): void {
    if (!taskId) {
      return;
    }
    const vm = this.lastViewModel ?? this.buildCurrentViewModel();
    const ancestorKeys = collectAncestorNodeKeysForTask(vm.ownership, taskId);
    for (const key of ancestorKeys) {
      this.treeExpandOverrides.set(key, true);
      this.transientExpandOverrides.delete(key);
    }
    if (ancestorKeys.length > 0) {
      this.persistTreeExpandMemento();
    }
    this.openFollowUp = {
      taskId,
      briefText: "",
      errorMessage: null,
      submitting: false,
    };
    this.openSendToTask = null;
    this.followUpHostResetGen += 1;
    this.refresh(this.activeTargetKey);
  }

  toggleWorkRounds(workId: string, taskId?: string): void {
    const cleanWorkId =
      (workId || "").trim() || (taskId ? `work_inferred_${taskId}` : "");
    if (!cleanWorkId) {
      return;
    }
    if (this.expandedWorkRounds.has(cleanWorkId)) {
      this.expandedWorkRounds.delete(cleanWorkId);
    } else {
      this.expandedWorkRounds.add(cleanWorkId);
    }
    this.refresh(this.activeTargetKey);
  }

  openSendToTaskBox(taskOrWorkId: string): void {
    const clean = (taskOrWorkId || "").trim();
    if (!clean) {
      return;
    }
    const vm = this.lastViewModel ?? this.buildCurrentViewModel();
    const oNode = resolveOwnershipNodeForTarget(vm.ownership, clean);
    const workId = oNode?.workId || `work_inferred_${clean}`;
    const taskId = oNode?.taskId || clean;
    const title = (oNode?.task.title || "").trim() || taskId;
    const eff = buildEffectiveWorksView(this.hubClient.readSnapshot().state);
    const workEntry =
      eff.worksById.get(workId) ??
      (eff.roundToWorkId.get(clean)
        ? eff.worksById.get(eff.roundToWorkId.get(clean)!)
        : undefined);
    const hasExecutingRound = workEntry
      ? workEntry.hasExecutingRound
      : Boolean(
          oNode &&
            (oNode.task.status === "running" ||
              oNode.task.status === "waiting_approval" ||
              oNode.task.status === "waiting_user")
        );
    const ancestorKeys = collectAncestorNodeKeysForTask(vm.ownership, taskId);
    for (const key of ancestorKeys) {
      this.treeExpandOverrides.set(key, true);
      this.transientExpandOverrides.delete(key);
    }
    if (ancestorKeys.length > 0) {
      this.persistTreeExpandMemento();
    }
    this.openFollowUp = null;
    this.openSendToTask = {
      taskId,
      workId,
      title,
      hasExecutingRound,
      text: "",
      submitting: false,
      error: null,
    };
    this.refresh(this.activeTargetKey);
  }

  closeSendToTaskBox(): void {
    if (!this.openSendToTask) {
      return;
    }
    this.openSendToTask = null;
    this.refresh(this.activeTargetKey);
  }

  async submitSendToTask(
    taskOrWorkId: string,
    briefOrText?: string
  ): Promise<{ ok: boolean; cancelled?: boolean; message?: string }> {
    const clean = (taskOrWorkId || "").trim();
    const rawText =
      briefOrText !== undefined
        ? briefOrText
        : this.openSendToTask?.text ?? "";
    const trimmed = rawText.trim();
    if (!trimmed) {
      if (this.openSendToTask) {
        this.openSendToTask.error = "请输入要发送的内容";
        this.refresh(this.activeTargetKey);
      }
      return { ok: false, message: "请输入要发送的内容" };
    }
    if (rawText.length > 4000) {
      const msg = `消息长度不能超过 4000 字（当前 ${rawText.length} 字）`;
      if (this.openSendToTask) {
        this.openSendToTask.error = msg;
        this.refresh(this.activeTargetKey);
      }
      return { ok: false, message: msg };
    }

    if (this.openSendToTask) {
      this.openSendToTask.text = rawText;
      this.openSendToTask.submitting = true;
      this.openSendToTask.error = null;
    }

    let result: { ok: boolean; cancelled?: boolean; message?: string } = {
      ok: false,
      message: "发送失败",
    };

    const targetForSend = this.openSendToTask?.taskId || clean;
    if (this.options?.onSendToTask) {
      try {
        const raw = await this.options.onSendToTask(targetForSend, rawText);
        if (raw && typeof raw === "object" && "ok" in raw) {
          result = {
            ok: Boolean(raw.ok),
            cancelled: Boolean(raw.cancelled),
            message: typeof raw.message === "string" ? raw.message : undefined,
          };
        } else {
          result = { ok: true };
        }
      } catch (err) {
        result = {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    } else {
      const snap = this.hubClient.readSnapshot().state;
      const eff = buildEffectiveWorksView(snap);
      const work =
        eff.worksById.get(this.openSendToTask?.workId || clean) ??
        eff.worksById.get(clean) ??
        (eff.roundToWorkId.get(clean)
          ? eff.worksById.get(eff.roundToWorkId.get(clean)!)
          : undefined);
      const execRoundId = work?.hasExecutingRound ? work.executingRoundId : null;

      if (execRoundId && this.options?.onSendTaskMessage) {
        try {
          const raw = await this.options.onSendTaskMessage(execRoundId, rawText);
          result =
            raw && typeof raw === "object" && "ok" in raw
              ? {
                  ok: Boolean(raw.ok),
                  cancelled: Boolean(raw.cancelled),
                  message: typeof raw.message === "string" ? raw.message : undefined,
                }
              : { ok: true };
        } catch (err) {
          result = {
            ok: false,
            message: err instanceof Error ? err.message : String(err),
          };
        }
      } else {
        let triedMessage = false;
        let fellThroughToModal = !execRoundId;
        if (execRoundId && typeof this.hubClient.taskMessage === "function") {
          triedMessage = true;
          const mRes = await this.hubClient.taskMessage(execRoundId, {
            text: rawText,
          });
          if (mRes && mRes.ok) {
            result = { ok: true };
            await this.onStateChanged();
          } else {
            const errCode =
              mRes && "error" in mRes && typeof mRes.error === "string"
                ? mRes.error
                : "";
            if (
              errCode === "no_executing_round" ||
              errCode === "round_not_executing" ||
              errCode === "task_not_active"
            ) {
              fellThroughToModal = true;
            } else {
              result = {
                ok: false,
                message:
                  (mRes && "message" in mRes && typeof mRes.message === "string"
                    ? mRes.message
                    : errCode) || "发送消息失败",
              };
            }
          }
        }
        if (fellThroughToModal) {
          const choice = await vscode.window.showInformationMessage(
            "当前没有执行中的轮次，要作为新一轮追问吗？（会启动执行并消耗额度）",
            { modal: true },
            "作为新一轮追问"
          );
          if (choice !== "作为新一轮追问") {
            result = {
              ok: false,
              cancelled: true,
              message: "已取消作为新一轮追问",
            };
          } else {
            const fuTarget = work?.workId || targetForSend;
            const fuRes =
              typeof this.hubClient.followUpTask === "function"
                ? await this.hubClient.followUpTask(fuTarget, {
                    briefText: rawText,
                    requestedBy: "user",
                  })
                : await this.hubClient.taskFollowUp(fuTarget, {
                    briefText: rawText,
                    requestedBy: "user",
                  });
            if (fuRes && fuRes.ok) {
              result = { ok: true };
              await this.onStateChanged();
            } else {
              result = {
                ok: false,
                message:
                  (fuRes &&
                  "message" in fuRes &&
                  typeof fuRes.message === "string"
                    ? fuRes.message
                    : undefined) || "启动新一轮追问失败",
              };
            }
          }
        } else if (!triedMessage && !result.ok) {
          result = { ok: false, message: "发送消息回调未配置" };
        }
      }
    }

    if (this.openSendToTask) {
      this.openSendToTask.submitting = false;
      if (result.ok) {
        this.openSendToTask = null;
      } else if (!result.cancelled) {
        this.openSendToTask.error = result.message || "发送失败";
      }
    }
    this.refresh(this.activeTargetKey);
    return result;
  }

  async openRoundResult(
    roundOrTaskId: string,
    workId?: string
  ): Promise<void> {
    const clean = (roundOrTaskId || "").trim();
    if (!clean) {
      return;
    }
    const state = this.hubClient.readSnapshot().state;
    const eff = buildEffectiveWorksView(state);
    const wid = workId?.trim() || eff.roundToWorkId.get(clean) || "";
    const work = wid ? eff.worksById.get(wid) : undefined;
    const round = work?.rounds.find(
      (r) => r.round_id === clean || r.task_id === clean
    );
    const targetTid = round?.task_id || clean;
    const task = state.tasks?.[targetTid];
    if (task && isTaskUserOwned(state, task)) {
      await this.markTaskRead(targetTid);
    }
    if (task) {
      await openTaskOutputReadOnly(task, state, {
        provider: this.options?.readonlyProvider,
        preferResult: true,
      });
    } else if (round?.result_path || round?.log_path || round?.brief_path) {
      const synth = work?.repTask;
      if (synth) {
        await openTaskOutputReadOnly(
          {
            ...synth,
            task_id: targetTid,
            result_path: round.result_path ?? null,
            log_path: round.log_path ?? null,
            brief_path: round.brief_path ?? null,
          },
          state,
          { provider: this.options?.readonlyProvider, preferResult: true }
        );
      }
    }
    this.highlightedRoundId = round?.round_id || clean;
    if (wid) {
      this.expandedWorkRounds.add(wid);
    }
    this.refresh(this.activeTargetKey);
  }

  locateWorkOrRound(targetId: string, roundId?: string): void {
    const clean = (targetId || "").trim();
    if (!clean) {
      return;
    }
    const vm = this.lastViewModel ?? this.buildCurrentViewModel();
    const oNode = resolveOwnershipNodeForTarget(vm.ownership, roundId || clean);
    const repId = oNode?.taskId || clean;
    const workId = oNode?.workId;
    const ancestorKeys = collectAncestorNodeKeysForTask(vm.ownership, repId);
    for (const key of ancestorKeys) {
      this.treeExpandOverrides.set(key, true);
      this.transientExpandOverrides.delete(key);
    }
    if (ancestorKeys.length > 0) {
      this.persistTreeExpandMemento();
    }
    if (workId) {
      this.expandedWorkRounds.add(workId);
    }
    this.highlightedRoundId = roundId || clean;
    this.refresh(this.activeTargetKey);
  }

  closeFollowUpBox(): void {
    if (!this.openFollowUp) {
      return;
    }
    this.openFollowUp = null;
    this.followUpHostResetGen += 1;
    this.refresh(this.activeTargetKey);
  }

  async submitFollowUp(
    taskId: string,
    briefText?: string
  ): Promise<TaskFollowUpResult> {
    const rawText =
      briefText !== undefined
        ? briefText
        : this.openFollowUp?.taskId === taskId
        ? this.openFollowUp.briefText
        : "";
    const cleanText = rawText.trim();
    if (!cleanText) {
      this.openFollowUp = {
        taskId,
        briefText: rawText,
        errorMessage: "请输入追加要求",
        submitting: false,
      };
      this.followUpHostResetGen += 1;
      this.refresh(this.activeTargetKey);
      return {
        ok: false,
        error: "empty_brief",
        message: "请输入追加要求",
      };
    }

    this.openFollowUp = {
      taskId,
      briefText: rawText,
      errorMessage: null,
      submitting: true,
    };
    this.followUpHostResetGen += 1;
    this.refresh(this.activeTargetKey);

    let res: TaskFollowUpResult;
    try {
      res = await this.hubClient.taskFollowUp(taskId, {
        briefText: rawText,
        requestedBy: "user",
      });
    } catch (err) {
      res = {
        ok: false,
        error: "follow_up_failed",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    if (!res.ok) {
      this.openFollowUp = {
        taskId,
        briefText: rawText,
        errorMessage: res.message || res.error || "发送追加要求失败",
        submitting: false,
      };
      this.followUpHostResetGen += 1;
      this.refresh(this.activeTargetKey);
      return res;
    }

    const snap = this.hubClient.readSnapshot().state;
    const parentTask = snap.tasks?.[taskId];
    if (parentTask?.card_id) {
      this.dispatchedCardIds.add(parentTask.card_id);
    }
    if ("task_id" in res && res.task_id) {
      this.dispatchedTaskIds.add(res.task_id);
    }
    this.openFollowUp = null;
    this.followUpHostResetGen += 1;
    await this.onStateChanged();
    return res;
  }

  async cancelTaskWithConfirm(
    taskId: string,
    confirmer?: TaskCancelConfirmer
  ): Promise<{ ok: boolean; cancelled?: boolean; result?: TaskCancelResult }> {
    const state = this.hubClient.readSnapshot().state;
    const task = state.tasks?.[taskId];
    if (!task) {
      return { ok: false };
    }
    const ask = confirmer ?? this.taskCancelConfirmer;
    const confirmed = await ask(task);
    if (!confirmed) {
      return { ok: false, cancelled: true };
    }
    const res = await this.hubClient.taskCancel(taskId);
    if (!res.ok || res.termination_failed) {
      const msg = !res.ok
        ? res.message
        : res.kill_warning || "未能确认目标进程已退出，已保留写者锁。";
      const isUnconfirmed =
        (!res.ok && res.error === "termination_unconfirmed") ||
        (res.ok && res.termination_failed);
      if (isUnconfirmed) {
        const pick = await vscode.window.showWarningMessage(
          `停止任务未确认（写者锁仍保留）：${msg}`,
          "重试停止",
          "强制放弃"
        );
        if (pick === "重试停止") {
          const retryRes = await this.hubClient.taskCancel(taskId);
          await this.onStateChanged();
          return { ok: Boolean(retryRes.ok && !retryRes.termination_failed), result: retryRes };
        }
        if (pick === "强制放弃") {
          const forceRes = await this.hubClient.taskCancel(taskId, {
            forceAbandon: true,
            reason: "user_force_abandon",
          });
          await this.onStateChanged();
          return { ok: Boolean(forceRes.ok), result: forceRes };
        }
      } else {
        void vscode.window.showErrorMessage(`停止任务失败：${msg}`);
      }
      await this.onStateChanged();
      return { ok: false, result: res };
    }
    await this.onStateChanged();
    return { ok: true, result: res };
  }

  async releaseHeldFollowup(taskId: string): Promise<boolean> {
    if (!taskId) {
      return false;
    }
    const res = await this.hubClient.taskReleaseHeld(taskId);
    if (!res.ok) {
      void vscode.window.showErrorMessage(
        `放行暂挂续跑失败：${String(res.message || res.error || "unknown_error")}`
      );
      return false;
    }
    await this.onStateChanged();
    return true;
  }

  async takeOverTask(taskId: string): Promise<boolean> {
    if (!taskId) {
      return false;
    }
    await this.markTaskRead(taskId);
    const state = this.hubClient.readSnapshot().state;
    const task = state.tasks?.[taskId];
    if (!task) {
      this.refresh(this.activeTargetKey);
      return false;
    }

    if (isNoteTaskCli(task.cli)) {
      await this.openTask(task.task_id);
      return false;
    }

    const isRunning =
      task.status === "queued" ||
      task.status === "running" ||
      task.status === "waiting_approval";
    if (isRunning) {
      await openTaskOutputReadOnly(task, state, {
        provider: this.options?.readonlyProvider,
        preferResult: false,
      });
      void vscode.window.showInformationMessage(
        "该会话正由后台任务运行，已只读打开实时输出"
      );
      this.refresh(this.activeTargetKey);
      return false;
    }

    const sessionKey =
      task.session_key ||
      (task.native_session_id ? `${task.cli}:${task.native_session_id}` : null);
    if (!sessionKey) {
      await openTaskOutputReadOnly(task, state, {
        provider: this.options?.readonlyProvider,
        preferResult: Boolean(task.result_path),
      });
      this.refresh(this.activeTargetKey);
      return false;
    }

    const runningOther = findRunningTaskForSession(state, sessionKey);
    if (runningOther) {
      await openTaskOutputReadOnly(runningOther, state, {
        provider: this.options?.readonlyProvider,
        preferResult: false,
      });
      void vscode.window.showInformationMessage(
        "该会话正由后台任务运行，已只读打开实时输出"
      );
      this.refresh(this.activeTargetKey);
      return false;
    }

    const sess = state.sessions[sessionKey];
    if (sess && isSessionBoundToLiveTerminal(state, sess)) {
      const focused = await this.terminalManager.focusSession(sessionKey);
      if (focused) {
        if (task.status !== "taken_over") {
          await this.hubClient
            .taskTakeOver(task.task_id, sess.term_id ?? null)
            .catch(() => undefined);
        }
        await this.onStateChanged();
        return true;
      }
    }

    const opened = await this.terminalManager.reopenSession(sessionKey, {
      cardId: task.card_id,
      cliHome: task.cli_home,
      fallbackSession: task.native_session_id
        ? {
            cli: task.cli,
            nativeSessionId: task.native_session_id,
            cwd: task.cwd,
            label: task.title || task.native_session_id,
          }
        : undefined,
    });
    if (opened) {
      const refreshed = this.hubClient.readSnapshot().state;
      const openedTermId =
        this.terminalManager.getLastReopenedTermId?.(sessionKey) ??
        refreshed.sessions[sessionKey]?.term_id ??
        null;
      await this.hubClient
        .taskTakeOver(task.task_id, openedTermId)
        .catch(() => undefined);
    }
    await this.onStateChanged();
    return Boolean(opened);
  }

  private async copyBriefForNote(task: TaskRecord): Promise<string> {
    const briefText = readTaskBriefContent(task);
    await vscode.env.clipboard.writeText(briefText);
    return briefText;
  }

  private showCopiedForNoteMessage(task?: TaskRecord | null): void {
    const msg = isCcNoteTask(task)
      ? "已复制内容到剪贴板，可手动粘贴给 claude"
      : "已复制内容到剪贴板，可手动粘贴";
    void vscode.window.showInformationMessage(msg);
  }

  async copyTaskNote(taskId: string): Promise<string | null> {
    if (!taskId) {
      return null;
    }
    await this.markTaskRead(taskId);
    const state = this.hubClient.readSnapshot().state;
    const task = state.tasks?.[taskId];
    if (!task) {
      this.refresh(this.activeTargetKey);
      return null;
    }
    const briefText = await this.copyBriefForNote(task);
    this.showCopiedForNoteMessage(task);
    this.refresh(this.activeTargetKey);
    this.options?.onAfterTaskOpen?.();
    return briefText;
  }

  async openTask(taskId: string): Promise<void> {
    if (!taskId) {
      return;
    }
    await this.markTaskRead(taskId);
    const state = this.hubClient.readSnapshot().state;
    const task = state.tasks?.[taskId];
    if (!task) {
      this.refresh(this.activeTargetKey);
      this.options?.onAfterTaskOpen?.();
      return;
    }

    if (isNoteTaskCli(task.cli)) {
      await this.copyBriefForNote(task);
      await openTaskBriefReadOnly(task, {
        provider: this.options?.readonlyProvider,
      });
      this.showCopiedForNoteMessage(task);
      this.refresh(this.activeTargetKey);
      this.options?.onAfterTaskOpen?.();
      return;
    }

    const liveTerminal =
      typeof this.terminalManager.getLiveTerminalForTask === "function"
        ? this.terminalManager.getLiveTerminalForTask(state, task)
        : null;
    if (liveTerminal) {
      let focused = false;
      if (liveTerminal.sessionKey) {
        focused = await this.terminalManager.focusSession(
          liveTerminal.sessionKey
        );
      }
      if (!focused) {
        await this.terminalManager.focusTerminalById(liveTerminal.termId);
      }
      this.refresh(this.activeTargetKey);
      this.options?.onAfterTaskOpen?.();
      return;
    }

    const isActive =
      task.status === "queued" ||
      task.status === "running" ||
      task.status === "waiting_approval";
    if (isActive) {
      await openTaskOutputReadOnly(task, state, {
        provider: this.options?.readonlyProvider,
        preferResult: false,
      });
      void vscode.window.showInformationMessage(
        "该会话正由后台任务运行，已只读打开实时输出"
      );
      this.refresh(this.activeTargetKey);
      this.options?.onAfterTaskOpen?.();
      return;
    }

    await openTaskOutputReadOnly(task, state, {
      provider: this.options?.readonlyProvider,
      preferResult: true,
    });
    this.refresh(this.activeTargetKey);
    this.options?.onAfterTaskOpen?.();
  }

  private ensureRoundtableInspectLoaded(rtId: string, revision: number): void {
    const cached = this.roundtableInspectCache.get(rtId);
    if (cached && cached.revision === revision) {
      return;
    }
    if (
      this.roundtableInspectInFlight.has(rtId) ||
      typeof this.hubClient.roundtableInspect !== "function"
    ) {
      return;
    }
    const p = (async () => {
      try {
        const res = await this.hubClient.roundtableInspect(rtId, { noSync: true });
        if (!this.disposed && res && res.ok) {
          this.roundtableInspectCache.set(rtId, {
            revision: Number(res.roundtable?.revision ?? revision),
            data: res,
          });
          this.refresh(this.activeTargetKey);
        }
      } catch {
        // Ignore transient inspect errors; card renders truthful index summary
      } finally {
        this.roundtableInspectInFlight.delete(rtId);
      }
    })();
    this.roundtableInspectInFlight.set(rtId, p);
  }

  async refreshRoundtableDetails(): Promise<void> {
    const rawState = this.latestHubState ?? this.hubClient.readSnapshot().state;
    for (const rt of Object.values(rawState.roundtables ?? {})) {
      if (rt && rt.roundtable_id) {
        this.ensureRoundtableInspectLoaded(rt.roundtable_id, Number(rt.revision ?? 0));
      }
    }
    if (this.roundtableInspectInFlight.size > 0) {
      await Promise.allSettled(Array.from(this.roundtableInspectInFlight.values()));
    }
  }

  private getRoundtableModelsForState(state: HubState): RoundtableUiModel[] {
    const inspectMap = new Map<string, RoundtableInspectSuccessResult>();
    for (const rt of Object.values(state.roundtables ?? {})) {
      if (!rt || !rt.roundtable_id) continue;
      const rev = Number(rt.revision ?? 0);
      const cached = this.roundtableInspectCache.get(rt.roundtable_id);
      if (cached) {
        inspectMap.set(rt.roundtable_id, cached.data);
      }
      if (!cached || cached.revision !== rev) {
        this.ensureRoundtableInspectLoaded(rt.roundtable_id, rev);
      }
    }
    return buildAllRoundtableUiModels(state, inspectMap);
  }

  /** A group starts expanded while any of its roundtables is still running; the user's click wins. */
  private isRoundtableGroupExpanded(groupKey: string, items: readonly RoundtableUiModel[]): boolean {
    const chosen = this.roundtableGroupExpanded.get(groupKey);
    return chosen ?? items.some((it) => !it.isTerminal);
  }

  private renderRoundtableGroupHeader(
    groupKey: string,
    items: readonly RoundtableUiModel[],
    expanded: boolean,
    cls: string
  ): string {
    const running = items.filter((it) => !it.isTerminal).length;
    const countText = running > 0 ? `${items.length}（${running} 进行中）` : `${items.length}`;
    return `<div class="${cls} rt-group-hdr" role="button" tabindex="0" data-act="roundtableGroupToggle" data-card="${escapeHtml(
      groupKey
    )}" aria-expanded="${String(expanded)}" title="${expanded ? "收起" : "展开"}圆桌讨论"><span class="rt-group-chev">${
      expanded ? "▾" : "▸"
    }</span> 圆桌讨论 · ${countText}</div>`;
  }

  private renderRoundtableBlocks(
    items: readonly RoundtableUiModel[],
    opts?: { withHeader?: boolean; groupKey?: string }
  ): string {
    if (items.length === 0) {
      return "";
    }
    const groupKey = opts?.groupKey ?? "";
    const expanded = this.isRoundtableGroupExpanded(groupKey, items);
    // The ungrouped section renders its own (toggle) title; only in-card blocks need a sub-header.
    const headerHtml =
      opts?.withHeader === false
        ? ""
        : this.renderRoundtableGroupHeader(groupKey, items, expanded, "subsec-hdr");
    const blocksHtml = expanded
      ? items
          .map((it) =>
            renderRoundtableBlockHtml(it, {
              expanded: this.expandedRoundtables.has(it.roundtableId),
              activeTab: this.roundtableTabs.get(it.roundtableId) ?? "discussion",
              selectedParticipantId: this.roundtableSelectedParticipant.get(it.roundtableId),
              surface: "sidebar",
            })
          )
          .join("")
      : "";
    return `<div class="subsec rt-subsec${expanded ? "" : " is-collapsed"}">
      ${headerHtml}
      ${blocksHtml}
    </div>`;
  }

  async promptAndSendTaskMessage(task: TaskRecord): Promise<boolean> {
    const lockState = this.hubClient.readSnapshot().state;
    const rtLock = findActiveRoundtableMemberLock(
      lockState,
      task.task_id,
      task.work_id
    );
    if (rtLock) {
      void vscode.window.showWarningMessage(
        `成员 ${rtLock.participantId} 正在参与进行中的圆桌 ${rtLock.roundtableId}，已禁用常规发消息；如需独立介入请先执行“分离此成员”。`
      );
      return false;
    }
    const inboxSummary = computeTaskInboxSummary(task);
    if (!inboxSummary.canSendMessage) {
      return false;
    }
    const title = (task.title || "").trim() || task.task_id;
    const rawText = await vscode.window.showInputBox({
      title: `发消息给：${title}`,
      prompt: "给运行中任务发消息（不注入终端按键，最多 4000 字）",
      placeHolder: "输入要写入任务收件箱的指令或补充说明…",
      ignoreFocusOut: true,
      validateInput: (val: string) => {
        const clean = (val ?? "").trim();
        if (!clean) {
          return "消息不能为空";
        }
        if (val.length > 4000) {
          return `消息长度不能超过 4000 字（当前 ${val.length} 字）`;
        }
        return undefined;
      },
    });
    if (rawText === undefined) {
      return false;
    }
    const trimmed = rawText.trim();
    if (!trimmed || rawText.length > 4000) {
      void vscode.window.showWarningMessage(
        !trimmed ? "消息不能为空" : "消息长度不能超过 4000 字"
      );
      return false;
    }
    let result: { ok: boolean; message?: string } = {
      ok: false,
      message: "发送消息回调未配置",
    };
    if (this.options?.onSendTaskMessage) {
      try {
        const raw = await this.options.onSendTaskMessage(task.task_id, rawText);
        if (raw && typeof raw === "object" && "ok" in raw) {
          result = {
            ok: Boolean(raw.ok),
            message: typeof raw.message === "string" ? raw.message : undefined,
          };
        } else {
          result = { ok: true };
        }
      } catch (err) {
        result = {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }
    if (!result.ok) {
      void vscode.window.showErrorMessage(result.message || "发送消息失败");
      return false;
    }
    return true;
  }

  async openTaskMenu(taskId: string, directAction?: string): Promise<void> {
    if (!taskId) {
      return;
    }
    const state = this.hubClient.readSnapshot().state;
    const task = state.tasks?.[taskId];
    if (!task) {
      return;
    }

    type TaskMenuAction =
      | "copy_note"
      | "send_message"
      | "take_over"
      | "follow_up"
      | "cancel"
      | "dismiss";

    const cleanDirect = typeof directAction === "string" ? directAction.trim() : "";
    if (cleanDirect) {
      if (cleanDirect === "open") {
        await this.openTask(task.task_id);
        return;
      }
      if (cleanDirect === "markRead") {
        await this.markTaskRead(task.task_id);
        return;
      }
      if (cleanDirect === "permissions") {
        const allTasksMap = new Map<string, TaskRecord>();
        for (const t of Object.values(state.tasks ?? {})) {
          if (t && t.task_id) {
            allTasksMap.set(t.task_id, t);
          }
        }
        const deepLink =
          buildTaskPolicyDeniedDeepLink(task, allTasksMap, state.sessions) ?? {
            section: "permissions",
          };
        await this.options?.onOpenSettings?.(deepLink);
        return;
      }
    }

    const aliasMap: Record<string, TaskMenuAction> = {
      copy_note: "copy_note",
      message: "send_message",
      send_message: "send_message",
      takeover: "take_over",
      take_over: "take_over",
      followup: "follow_up",
      follow_up: "follow_up",
      cancel: "cancel",
      release: "dismiss",
      dismiss: "dismiss",
    };
    let chosenAction: TaskMenuAction | null = cleanDirect
      ? aliasMap[cleanDirect] ?? null
      : null;

    if (!chosenAction) {
      const inboxSummary = computeTaskInboxSummary(task);
      const picks: Array<vscode.QuickPickItem & { action: TaskMenuAction }> = [];
      if (isNoteTaskCli(task.cli) || (task.cli as string) === "claude") {
        picks.push(
          { label: "复制", action: "copy_note" },
          { label: "移除", action: "dismiss" }
        );
      } else {
        const isActive =
          task.status === "queued" ||
          task.status === "running" ||
          task.status === "waiting_approval";
        const hasSession = Boolean(task.session_key || task.native_session_id);
        if (inboxSummary.canSendMessage) {
          picks.push({
            label: "发消息",
            description: "发送给运行中任务（不注入终端按键）",
            action: "send_message",
          });
        }
        if (!isActive && hasSession) {
          picks.push({ label: "接管", action: "take_over" });
        }
        picks.push({ label: "追加要求", action: "follow_up" });
        if (isActive) {
          picks.push({ label: "停止", action: "cancel" });
        }
        picks.push({ label: "移除", action: "dismiss" });
      }

      const chosen = await vscode.window.showQuickPick(picks, {
        title: task.title || task.task_id,
        placeHolder: "后台任务操作",
      });
      if (!chosen) {
        return;
      }
      chosenAction = chosen.action;
    }

    switch (chosenAction) {
      case "copy_note": {
        await this.copyTaskNote(task.task_id);
        break;
      }
      case "send_message": {
        await this.promptAndSendTaskMessage(task);
        break;
      }
      case "take_over": {
        await this.takeOverTask(task.task_id);
        break;
      }
      case "follow_up": {
        this.openFollowUpBox(task.task_id);
        break;
      }
      case "cancel": {
        await this.cancelTaskWithConfirm(task.task_id);
        break;
      }
      case "dismiss": {
        await this.markTaskRead(task.task_id, { skipRemote: true });
        await this.unreadStore.flush();
        const res = await this.hubClient.taskDismiss(task.task_id);
        if (!res.ok) {
          void vscode.window.showWarningMessage(`移除记录失败：${res.message}`);
        }
        await this.onStateChanged();
        break;
      }
    }
  }

  async moveMemberPrompt(
    fromCardId: string,
    memberKey: string,
    memberLabel: string
  ): Promise<boolean> {
    const state = this.hubClient.readSnapshot().state;
    const otherCards = [...state.cards]
      .sort((a, b) => a.order - b.order)
      .filter((c) => c.card_id !== fromCardId);

    if (otherCards.length === 0) {
      const createChoice = await vscode.window.showQuickPick(
        [{ label: "+ 新建卡片并移入…", action: "create" as const }],
        {
          title: `移到别的卡片 · ${memberLabel}`,
          placeHolder: "当前没有其他卡片",
        }
      );
      if (!createChoice) {
        return false;
      }
      const created = await this.createCardPrompt();
      if (!created) {
        return false;
      }
      const mv = await this.hubClient.cardMove(memberKey, created.card_id);
      if (!mv.ok) {
        void vscode.window.showErrorMessage(`移动失败：${mv.message}`);
        return false;
      }
      await this.onStateChanged();
      return true;
    }

    const picked = await vscode.window.showQuickPick(
      otherCards.map((c) => ({
        label: c.name,
        description: `${c.members.length} 个成员`,
        cardId: c.card_id,
      })),
      {
        title: `把「${memberLabel}」移到别的卡片…`,
        placeHolder: "选择目标卡片（待附批次会随该对话一起移动）",
      }
    );
    if (!picked) {
      return false;
    }
    const res = await this.hubClient.cardMove(memberKey, picked.cardId);
    if (!res.ok) {
      void vscode.window.showErrorMessage(`移动失败：${res.message}`);
      return false;
    }
    await this.onStateChanged();
    return true;
  }

  async removeCardMemberWithConfirm(
    cardId: string,
    memberKey: string,
    prompter?: StagedConfirmPrompter
  ): Promise<{ ok: boolean; policyUsed?: StagedPolicy; cancelled?: boolean }> {
    const state = this.hubClient.readSnapshot().state;
    const card = state.cards.find((c) => c.card_id === cardId);
    const cardName = card?.name ?? cardId;
    const memberSess = state.sessions[memberKey];
    const memberLabel =
      (memberSess ? resolveSessionDisplayLabel(memberSess) : undefined) ??
      (memberKey.startsWith("term:")
        ? state.terminals[memberKey.slice(5)]?.label
        : undefined) ??
      memberKey;

    const first = await this.hubClient.cardRemove(cardId, memberKey, "refuse");
    if (first.ok) {
      await this.onStateChanged();
      return { ok: true, policyUsed: "refuse" };
    }
    if (first.error !== "staged_batches_present") {
      void vscode.window.showErrorMessage(`移出失败：${first.message}`);
      return { ok: false };
    }

    const ask = prompter ?? this.stagedConfirmPrompter;
    let currentRefusal = first as CardStagedRefusal;
    for (let attempt = 0; attempt < 5; attempt++) {
      const choice = await ask(currentRefusal, {
        kind: "remove_member",
        cardName,
        memberLabel,
      });
      if (choice === "cancel") {
        return { ok: false, cancelled: true };
      }
      const second = await this.hubClient.cardRemove(cardId, memberKey, choice, {
        expectedStagedBatches: buildExpectedStagedSnapshots(currentRefusal),
      });
      if (second.ok) {
        await this.onStateChanged();
        return { ok: true, policyUsed: choice };
      }
      if (second.error === "batch_changed") {
        await this.onStateChanged();
        const updatedTargets = second.staged_targets ?? [];
        if (updatedTargets.length > 0) {
          currentRefusal = {
            ok: false,
            error: "staged_batches_present",
            message: second.message,
            card_id: cardId,
            staged_targets: updatedTargets,
            claimed_targets:
              second.claimed_targets ?? currentRefusal.claimed_targets,
            expected_staged_batches: second.expected_staged_batches,
            expected_members: second.expected_members,
            choices: currentRefusal.choices,
          };
          continue;
        }
        void vscode.window.showWarningMessage(
          "受影响的待附批次在确认期间已发生变化，移出已取消；请检查最新状态后再试。"
        );
        return { ok: false };
      }
      void vscode.window.showErrorMessage(`移出失败：${second.message}`);
      return { ok: false };
    }
    void vscode.window.showWarningMessage(
      "待附批次持续变化，移出未完成，请稍后重试。"
    );
    return { ok: false };
  }

  async deleteCardWithConfirm(
    cardId: string,
    prompter?: StagedConfirmPrompter
  ): Promise<{ ok: boolean; policyUsed?: StagedPolicy; cancelled?: boolean }> {
    const state = this.hubClient.readSnapshot().state;
    const card = state.cards.find((c) => c.card_id === cardId);
    const cardName = card?.name ?? cardId;
    const initialMembers = card ? [...card.members] : undefined;

    const first = await this.hubClient.cardDelete(cardId, "refuse");
    if (first.ok) {
      await this.onStateChanged();
      return { ok: true, policyUsed: "refuse" };
    }
    if (first.error !== "staged_batches_present") {
      void vscode.window.showErrorMessage(`删除卡片失败：${first.message}`);
      return { ok: false };
    }

    const ask = prompter ?? this.stagedConfirmPrompter;
    let currentRefusal = first as CardStagedRefusal;
    for (let attempt = 0; attempt < 5; attempt++) {
      const choice = await ask(currentRefusal, {
        kind: "delete_card",
        cardName,
      });
      if (choice === "cancel") {
        return { ok: false, cancelled: true };
      }
      const expectedMembers =
        currentRefusal.expected_members !== undefined
          ? currentRefusal.expected_members
          : initialMembers;
      const second = await this.hubClient.cardDelete(cardId, choice, {
        expectedStagedBatches: buildExpectedStagedSnapshots(currentRefusal),
        expectedMembers,
      });
      if (second.ok) {
        await this.onStateChanged();
        return { ok: true, policyUsed: choice };
      }
      if (second.error === "batch_changed") {
        await this.onStateChanged();
        const updatedTargets = second.staged_targets ?? [];
        if (updatedTargets.length > 0) {
          currentRefusal = {
            ok: false,
            error: "staged_batches_present",
            message: second.message,
            card_id: cardId,
            staged_targets: updatedTargets,
            claimed_targets:
              second.claimed_targets ?? currentRefusal.claimed_targets,
            expected_staged_batches: second.expected_staged_batches,
            expected_members: second.expected_members,
            choices: currentRefusal.choices,
          };
          continue;
        }
        void vscode.window.showWarningMessage(
          "卡片成员或待附批次在确认期间已发生变化，删除已取消；请检查最新卡片内容后再试。"
        );
        return { ok: false };
      }
      void vscode.window.showErrorMessage(`删除卡片失败：${second.message}`);
      return { ok: false };
    }
    void vscode.window.showWarningMessage(
      "卡片或待附批次持续变化，删除未完成，请稍后重试。"
    );
    return { ok: false };
  }

  async handleMessage(msg: Record<string, unknown>): Promise<void> {
    const type = String(msg.type ?? "");
    switch (type) {
      case "layoutMetrics": {
        if (this.pendingLayoutResolve) {
          const resolver = this.pendingLayoutResolve;
          this.pendingLayoutResolve = null;
          resolver({
            innerWidth: Number(msg.innerWidth ?? 0),
            clientWidth: Number(msg.clientWidth ?? 0),
            scrollWidth: Number(msg.scrollWidth ?? 0),
            rootScrollWidth: Number(msg.rootScrollWidth ?? 0),
            narrowActive: Boolean(msg.narrowActive),
            overflowX: Boolean(msg.overflowX),
          });
        }
        break;
      }
      case "createCard": {
        await this.createCardPrompt();
        break;
      }
      case "toggleCollapse": {
        const cardId = String(msg.cardId ?? "");
        const collapsed = Boolean(msg.collapsed);
        if (!cardId) {
          break;
        }
        const clientFoldSeq =
          typeof msg.foldSeq === "number" && Number.isFinite(msg.foldSeq)
            ? msg.foldSeq
            : undefined;
        const snapCard = this.hubClient
          .readSnapshot()
          .state.cards.find((c) => c.card_id === cardId);
        const prevCollapsed =
          this.pendingCardCollapsed.get(cardId)?.collapsed ??
          Boolean(snapCard?.collapsed);
        const seq = ++this.cardCollapseSeq;
        this.pendingCardCollapsed.set(cardId, { collapsed, seq });
        this.refresh(this.activeTargetKey);

        const prevChain =
          this.cardCollapseChains.get(cardId) ?? Promise.resolve();
        const nextChain = prevChain
          .catch(() => undefined)
          .then(async () => {
            try {
              const res = await this.hubClient.cardCollapsed(cardId, collapsed);
              const latest = this.pendingCardCollapsed.get(cardId);
              if (res && res.ok === false) {
                if (latest && latest.seq === seq) {
                  this.pendingCardCollapsed.delete(cardId);
                  if (this.view && !this.disposed) {
                    void this.view.webview.postMessage({
                      type: "foldResult",
                      foldKind: "card",
                      cardId,
                      collapsed: prevCollapsed,
                      prevCollapsed,
                      foldSeq: clientFoldSeq ?? seq,
                      ok: false,
                      message: res.message || "保存卡片折叠状态失败",
                    });
                    this.refresh(this.activeTargetKey);
                  }
                }
                void vscode.window.showWarningMessage(
                  `保存卡片折叠状态失败：${res.message || "未知错误"}`
                );
                return;
              }
              if (typeof this.hubClient.invalidateSnapshotCache === "function") {
                this.hubClient.invalidateSnapshotCache();
              }
              if (latest && latest.seq === seq) {
                this.pendingCardCollapsed.delete(cardId);
                if (this.view && !this.disposed) {
                  void this.view.webview.postMessage({
                    type: "foldResult",
                    foldKind: "card",
                    cardId,
                    collapsed,
                    prevCollapsed,
                    foldSeq: clientFoldSeq ?? seq,
                    ok: true,
                  });
                }
              }
              if (!this.disposed) {
                await this.onStateChanged();
              }
            } catch (err) {
              const msgText = err instanceof Error ? err.message : String(err);
              const latest = this.pendingCardCollapsed.get(cardId);
              if (latest && latest.seq === seq) {
                this.pendingCardCollapsed.delete(cardId);
                if (this.view && !this.disposed) {
                  void this.view.webview.postMessage({
                    type: "foldResult",
                    foldKind: "card",
                    cardId,
                    collapsed: prevCollapsed,
                    prevCollapsed,
                    foldSeq: clientFoldSeq ?? seq,
                    ok: false,
                    message: msgText,
                  });
                  this.refresh(this.activeTargetKey);
                }
              }
              void vscode.window.showWarningMessage(
                `保存卡片折叠状态失败：${msgText}`
              );
            } finally {
              if (this.cardCollapseChains.get(cardId) === nextChain) {
                this.cardCollapseChains.delete(cardId);
              }
            }
          });
        this.cardCollapseChains.set(cardId, nextChain);
        break;
      }
      case "addToCard": {
        const cardId = String(msg.cardId ?? "");
        if (cardId) {
          await this.addToCardPicker(cardId);
        }
        break;
      }
      case "addExistingToCard": {
        const cardId = String(msg.cardId ?? "");
        if (cardId) {
          await this.addToCardPicker(cardId, { existingOnly: true });
        }
        break;
      }
      case "newTerminalInCard": {
        const cardId = String(msg.cardId ?? "");
        const rawCli =
          typeof msg.cli === "string" ? msg.cli.trim().toLowerCase() : "";
        const explicitCli =
          rawCli && isRecognisedCliKind(rawCli)
            ? (rawCli as CliKind)
            : undefined;
        if (cardId) {
          await this.newTerminalInCard(cardId, explicitCli);
        }
        break;
      }
      case "launchNewCli": {
        const rawCli = String(msg.cli ?? "").trim().toLowerCase();
        if (isRecognisedCliKind(rawCli)) {
          await this.launchUnownedCliTerminal(rawCli);
        }
        break;
      }
      case "cardMenu": {
        const cardId = String(msg.cardId ?? "");
        const directAction =
          typeof msg.action === "string" ? msg.action.trim() : undefined;
        if (cardId) {
          await this.openCardMenu(cardId, directAction);
        }
        break;
      }
      case "editCardNote": {
        const cardId = String(msg.cardId ?? "");
        if (cardId) {
          await this.editCardNotePrompt(cardId);
        }
        break;
      }
      case "editSessionNote": {
        const sessionKey = String(msg.sessionKey ?? "").trim();
        if (sessionKey) {
          await this.editSessionNotePrompt(sessionKey);
        }
        break;
      }
      case "rowMenu": {
        const cardId = String(msg.cardId ?? "");
        const memberKey = String(msg.memberKey ?? "");
        const directAction =
          typeof msg.action === "string" ? msg.action.trim() : undefined;
        if (cardId && memberKey) {
          await this.openRowMenu(cardId, memberKey, directAction);
        }
        break;
      }
      case "openMember": {
        await this.openMember(String(msg.memberKey ?? ""));
        break;
      }
      case "selectMember": {
        const rowType = String(msg.rowType ?? "");
        const sessionKey = String(msg.sessionKey ?? "");
        const termId = String(msg.termId ?? "");
        if (rowType === "pending_terminal" && termId) {
          await this.terminalManager.focusTerminalById(termId);
          await this.onStateChanged();
          break;
        }
        if (sessionKey) {
          const state = this.hubClient.readSnapshot().state;
          const sess = state.sessions[sessionKey];
          const livePendingReopen = resolveLivePendingReopenTerminal(state, sess);
          if (
            !sess ||
            ((sess.closed || sess.status === "closed") && !livePendingReopen)
          ) {
            // Closed row click never relaunches; explicit "打开" click triggers reopen (§6).
            break;
          }
          // Single click only focuses a live terminal; it never opens the bind picker (a picker on
          // the first click of a double-click led to a wrong manual binding, 2026-12-19).
          if (
            (sess.binding_state === "locked" && sess.term_id) ||
            livePendingReopen !== null
          ) {
            await this.terminalManager.focusSession(sessionKey);
          }
          await this.onStateChanged();
        }
        break;
      }
      case "quickSendMain": {
        const cardId = String(msg.cardId ?? "");
        const sessionKey = String(msg.sessionKey ?? "");
        const targetKey = String(msg.targetKey ?? "");
        if (cardId && sessionKey) {
          await this.quickSendLatestRound(
            cardId,
            sessionKey,
            targetKey || undefined
          );
        }
        break;
      }
      case "toggleQuickSendPicker": {
        const cardId = String(msg.cardId ?? "");
        const sessionKey = String(msg.sessionKey ?? "");
        if (
          this.openQuickSendPicker &&
          this.openQuickSendPicker.cardId === cardId &&
          this.openQuickSendPicker.sourceKey === sessionKey
        ) {
          this.openQuickSendPicker = null;
        } else if (cardId && sessionKey) {
          this.openQuickSendPicker = {
            cardId,
            sourceKey: sessionKey,
            search: "",
          };
        }
        this.refresh(this.activeTargetKey);
        break;
      }
      case "closeQuickSendPicker": {
        this.openQuickSendPicker = null;
        this.refresh(this.activeTargetKey);
        break;
      }
      case "quickSendPickerSearch": {
        if (this.openQuickSendPicker) {
          this.openQuickSendPicker.search = String(msg.value ?? "");
        }
        break;
      }
      case "quickSendPickTarget": {
        const cardId = String(msg.cardId ?? this.openQuickSendPicker?.cardId ?? "");
        const sessionKey = String(
          msg.sessionKey ?? this.openQuickSendPicker?.sourceKey ?? ""
        );
        const targetKey = String(msg.targetKey ?? "");
        if (cardId && sessionKey && targetKey) {
          await this.quickSendLatestRound(cardId, sessionKey, targetKey);
        }
        break;
      }
      case "quickSendPinTarget": {
        const cardId = String(msg.cardId ?? this.openQuickSendPicker?.cardId ?? "");
        const sessionKey = String(
          msg.sessionKey ?? this.openQuickSendPicker?.sourceKey ?? ""
        );
        const targetKey = String(msg.targetKey ?? "");
        if (cardId && sessionKey && targetKey) {
          this.pinQuickSendTarget(cardId, sessionKey, targetKey);
        }
        break;
      }
      case "quickSendChooseContent": {
        const sessionKey = String(
          msg.sessionKey ?? this.openQuickSendPicker?.sourceKey ?? ""
        );
        const targetKey = String(msg.targetKey ?? "");
        this.openQuickSendPicker = null;
        this.refresh(this.activeTargetKey);
        if (sessionKey) {
          if (this.options?.onSendFromSource) {
            await this.options.onSendFromSource(sessionKey, targetKey || undefined);
          } else {
            await vscode.commands.executeCommand(
              "lordOfAgent.sendFromSource",
              sessionKey,
              targetKey || undefined
            );
          }
        }
        break;
      }
      case "quickSendUndo": {
        await this.undoQuickSendFeedback();
        break;
      }
      case "quickSendView": {
        const fb = this.quickSendFeedback;
        if (fb?.batchId && fb?.itemId && fb?.targetKey) {
          await this.handleMessage({
            type: "previewItem",
            batchId: fb.batchId,
            targetKey: fb.targetKey,
            itemId: fb.itemId,
          });
        }
        break;
      }
      case "quickSendCopyClosed": {
        const fb = this.quickSendFeedback;
        if (fb?.copyText) {
          await vscode.env.clipboard.writeText(fb.copyText);
          this.quickSendFeedback = {
            ...fb,
            text: "已复制原文到剪贴板（未待附）",
            kind: "info",
            canUndo: false,
          };
          this.refresh(this.activeTargetKey);
        }
        break;
      }
      case "quickSendJumpTarget": {
        const targetKey = String(
          msg.targetKey ?? this.quickSendFeedback?.targetKey ?? ""
        );
        if (targetKey) {
          this.activeTargetKey = targetKey;
          this.refresh(this.activeTargetKey);
        }
        break;
      }
      case "quickSendDismissFeedback": {
        this.quickSendFeedback = null;
        this.refresh(this.activeTargetKey);
        break;
      }
      case "sendFromSource": {
        const sessionKey = String(msg.sessionKey ?? "");
        if (sessionKey) {
          if (this.options?.onSendFromSource) {
            await this.options.onSendFromSource(sessionKey);
          } else {
            await vscode.commands.executeCommand(
              "lordOfAgent.sendFromSource",
              sessionKey
            );
          }
        }
        break;
      }
      case "reopenSession": {
        const sessionKey = String(msg.sessionKey ?? "");
        if (sessionKey) {
          await this.terminalManager.reopenSession(sessionKey);
          await this.onStateChanged();
        }
        break;
      }
      case "locateTerminal": {
        const sessionKey = String(msg.sessionKey ?? "");
        if (sessionKey) {
          await this.terminalManager.locateTerminalPrompt(sessionKey);
          await this.onStateChanged();
        }
        break;
      }
      case "previewItem": {
        const batchId = String(msg.batchId ?? "");
        const targetKey = String(msg.targetKey ?? "");
        const itemId = String(msg.itemId ?? "");
        if (!itemId) {
          break;
        }
        let batch = this.locateBatch(batchId, targetKey);
        if (batchId) {
          try {
            const shown = await this.hubClient.batchShowById(batchId);
            if (shown.ok && shown.batch) {
              batch = shown.batch;
            }
          } catch {
            // Fall back to snapshot batch if batchShowById is unavailable.
          }
        }
        const item = batch?.items.find((it) => it.item_id === itemId);
        if (!batch || !item) {
          void vscode.window.showWarningMessage("未找到对应的已暂存条目。");
          break;
        }
        await this.previewManager.openStagedItemPreview(
          batch.batch_id,
          item.item_id,
          {
            targetKey: batch.target_key,
            batch,
            item,
            onStateChanged: this.onStateChanged,
          }
        );
        break;
      }
      case "editItem": {
        const batchId = String(msg.batchId ?? "");
        const targetKey = String(msg.targetKey ?? "");
        const itemId = String(msg.itemId ?? "");
        const batch = this.locateBatch(batchId, targetKey);
        const item = batch?.items.find((it) => it.item_id === itemId);
        if (!batch || !item) {
          break;
        }
        if (batch.status !== "staged" || item.item_status !== "staged") {
          void vscode.window.showWarningMessage(
            "只有处于“待附加”状态的批次条目才可修改。"
          );
          break;
        }
        await this.previewManager.open({
          sourceKey: item.source_key,
          targetKey: batch.target_key,
          mode: item.mode,
          turns: item.turns,
          neutralPrompt: item.neutral_prompt,
          evidenceFiles: item.evidence_files,
          editingBatchId: batch.batch_id,
          editingItemId: item.item_id,
          sourceTurnCountAtStage: item.source_turn_count_at_stage,
          onStateChanged: this.onStateChanged,
        });
        break;
      }
      case "unstageItem": {
        const renderedBatchId =
          typeof msg.batchId === "string" ? msg.batchId.trim() : "";
        const renderedTargetKey =
          typeof msg.targetKey === "string" ? msg.targetKey.trim() : "";
        const renderedRevision = parsePositiveRevision(msg.revision);
        const itemId = typeof msg.itemId === "string" ? msg.itemId.trim() : "";
        if (
          !renderedTargetKey ||
          !renderedBatchId ||
          renderedRevision === null ||
          !itemId
        ) {
          void vscode.window.showWarningMessage(
            "待附批次已发生变化，已刷新侧栏，请核对后再操作"
          );
          await this.onStateChanged();
          break;
        }
        const res = await this.hubClient.unstage({
          target: renderedTargetKey,
          itemId,
          expectedBatchId: renderedBatchId,
          expectedRevision: renderedRevision,
        });
        if (!res.ok) {
          void vscode.window.showWarningMessage(
            res.error === "batch_changed" ||
              res.error === "batch_not_found" ||
              res.error === "batch_not_staged" ||
              res.error === "item_not_found"
              ? "待附批次已发生变化，已刷新侧栏，请核对后再操作"
              : `撤销待附失败：${res.message}`
          );
        }
        await this.onStateChanged();
        break;
      }
      case "goToTarget": {
        const targetKey = String(msg.targetKey ?? "").trim();
        if (targetKey) {
          if (
            this.quickSendFeedback &&
            this.quickSendFeedback.targetKey === targetKey
          ) {
            this.quickSendFeedback = null;
          }
          await this.focusOrReopenTarget(targetKey);
          await this.onStateChanged();
        }
        break;
      }
      case "reconfirmBatch": {
        const targetKey =
          typeof msg.targetKey === "string" ? msg.targetKey.trim() : "";
        const batchId =
          typeof msg.batchId === "string" ? msg.batchId.trim() : "";
        const revision = parsePositiveRevision(msg.revision);
        if (!targetKey) {
          break;
        }
        const confirmChoice = await vscode.window.showWarningMessage(
          "该待附批次因权限变化或归属信息变更已暂停自动附上。确认由你本人重新放行？",
          {
            modal: true,
            detail: `目标：${targetKey}${batchId ? `\n批次：${batchId}` : ""}`,
          },
          "确认放行"
        );
        if (confirmChoice !== "确认放行") {
          break;
        }
        const reconf = await this.hubClient.batchReconfirm(targetKey, {
          expectedBatchId: batchId || undefined,
          expectedRevision: revision ?? undefined,
        });
        if (!reconf.ok) {
          void vscode.window.showWarningMessage(
            `重新确认失败：${reconf.message}`
          );
        } else {
          void vscode.window.showInformationMessage(
            "已重新确认该待附批次，下次发消息时将自动附上。"
          );
        }
        await this.onStateChanged();
        break;
      }
      case "unstageBatch": {
        const renderedBatchId =
          typeof msg.batchId === "string" ? msg.batchId.trim() : "";
        const renderedTargetKey =
          typeof msg.targetKey === "string" ? msg.targetKey.trim() : "";
        const renderedRevision = parsePositiveRevision(msg.revision);
        if (!renderedTargetKey || !renderedBatchId || renderedRevision === null) {
          void vscode.window.showWarningMessage(
            "待附批次已发生变化，已刷新侧栏，请核对后再操作"
          );
          await this.onStateChanged();
          break;
        }
        const res = await this.hubClient.unstage({
          target: renderedTargetKey,
          all: true,
          expectedBatchId: renderedBatchId,
          expectedRevision: renderedRevision,
        });
        if (!res.ok) {
          void vscode.window.showWarningMessage(
            res.error === "batch_changed" ||
              res.error === "batch_not_found" ||
              res.error === "batch_not_staged"
              ? "待附批次已发生变化，已刷新侧栏，请核对后再操作"
              : `撤销待附失败：${res.message}`
          );
        }
        await this.onStateChanged();
        break;
      }
      case "viewReceipt": {
        const batchId = String(msg.batchId ?? "");
        if (!batchId) {
          break;
        }
        const shown = await this.hubClient.batchShowById(batchId);
        if (!shown.ok || !shown.batch) {
          void vscode.window.showWarningMessage(
            `未找到批次 ${batchId}：${shown.ok ? "无记录" : shown.message}`
          );
          break;
        }
        const doc = await vscode.workspace.openTextDocument({
          language: "markdown",
          content: formatReceiptDocument(shown.batch),
        });
        await vscode.window.showTextDocument(doc, { preview: true });
        break;
      }
      case "copyReceipt": {
        const batchId = String(msg.batchId ?? "");
        if (!batchId) {
          break;
        }
        const copied = await this.hubClient.batchCopyById(batchId);
        if (copied.ok) {
          await vscode.env.clipboard.writeText(copied.text);
          void vscode.window.showInformationMessage(
            `已将批次 ${batchId} 的原文复制到剪贴板。`
          );
        } else {
          void vscode.window.showErrorMessage(`复制失败：${copied.message}`);
        }
        break;
      }
      case "reverifyReceipt": {
        const batchId = String(msg.batchId ?? "");
        if (!batchId) {
          break;
        }
        const batch = findBatchById(this.hubClient.readSnapshot().state, batchId);
        const markMissingUnconfirmed = shouldMarkMissingUnconfirmedOnReverify(batch);
        const res = await this.hubClient.batchVerifyById(
          batchId,
          markMissingUnconfirmed
        );
        if (res.ok && res.all_attached) {
          void vscode.window.showInformationMessage(
            `已确认批次 ${batchId} 的交接记录。`
          );
        } else if (res.ok) {
          if (!markMissingUnconfirmed) {
            void vscode.window.showInformationMessage(
              "暂未在记录中看到全部标记，批次将继续保持核对中等待本轮结束。"
            );
          } else {
            void vscode.window.showWarningMessage(
              `仍未在记录中找到批次 ${batchId} 的全部标记，可手动复制或不再等待。`
            );
          }
        } else {
          void vscode.window.showErrorMessage(`核对失败：${res.message}`);
        }
        await this.onStateChanged();
        break;
      }
      case "dismissReceipt": {
        const batchId = String(msg.batchId ?? "");
        if (!batchId) {
          break;
        }
        const res = await this.hubClient.batchDismissReceipt(batchId);
        if (!res.ok) {
          void vscode.window.showWarningMessage(`无法取消等待：${res.message}`);
        }
        await this.onStateChanged();
        break;
      }
      case "roundtableGroupToggle": {
        const groupKey = String(msg.cardId ?? "").trim();
        this.roundtableGroupExpanded.set(groupKey, msg.currentExpanded !== true);
        this.refresh(this.activeTargetKey);
        break;
      }
      case "roundtableToggle": {
        const rtId = String(msg.rtId ?? "").trim();
        if (rtId) {
          if (this.expandedRoundtables.has(rtId)) {
            this.expandedRoundtables.delete(rtId);
          } else {
            this.expandedRoundtables.add(rtId);
            const st = this.hubClient.readSnapshot().state;
            const rt = st.roundtables?.[rtId];
            if (rt) {
              this.ensureRoundtableInspectLoaded(rtId, Number(rt.revision ?? 0));
            }
          }
          this.refresh(this.activeTargetKey);
        }
        break;
      }
      case "roundtableTab": {
        const rtId = String(msg.rtId ?? "").trim();
        const tabRaw = String(msg.tab ?? "discussion").trim();
        if (
          rtId &&
          (tabRaw === "discussion" ||
            tabRaw === "evidence" ||
            tabRaw === "cost" ||
            tabRaw === "participants")
        ) {
          this.expandedRoundtables.add(rtId);
          this.roundtableTabs.set(rtId, tabRaw);
          this.refresh(this.activeTargetKey);
        }
        break;
      }
      case "roundtableSelectParticipant": {
        const rtId = String(msg.rtId ?? "").trim();
        const pid = String(msg.participant ?? "").trim();
        if (rtId && pid) {
          this.roundtableSelectedParticipant.set(rtId, pid);
          this.refresh(this.activeTargetKey);
        }
        break;
      }
      case "roundtableCopyCmd": {
        const cmdText = String(msg.cmd ?? "").trim();
        if (cmdText) {
          await vscode.env.clipboard.writeText(cmdText);
          void vscode.window.showInformationMessage("已复制主持人圆桌续跑命令。");
        }
        break;
      }
      case "roundtableStop": {
        const rtId = String(msg.rtId ?? "").trim();
        if (!rtId) break;
        const cancelRunning =
          typeof msg.cancelRunning === "boolean"
            ? msg.cancelRunning
            : (await vscode.window.showWarningMessage(
                `确认停止圆桌 ${rtId}？停止后不会再派发新轮次，并可取消本圆桌正在运行的评审任务。`,
                { modal: true },
                "停止并取消运行中任务",
                "仅停止新派发"
              )) === "停止并取消运行中任务"
            ? true
            : undefined;
        const confirmed =
          typeof msg.cancelRunning === "boolean" || cancelRunning !== undefined;
        if (!confirmed) break;
        const res = await this.hubClient.roundtableStop(rtId, {
          cancelRunning: Boolean(cancelRunning),
          reason: typeof msg.reason === "string" ? msg.reason : "Stopped from UI",
        });
        if (!res.ok) {
          void vscode.window.showErrorMessage(`停止圆桌失败：${res.message}`);
        } else {
          this.roundtableInspectCache.delete(rtId);
          await this.onStateChanged();
        }
        break;
      }
      case "roundtableExtend": {
        const rtId = String(msg.rtId ?? "").trim();
        if (!rtId) break;
        const reason =
          typeof msg.reason === "string" && msg.reason.trim()
            ? msg.reason.trim()
            : await vscode.window.showInputBox({
                prompt: `延长圆桌 ${rtId} 轮次上限的原因（必填）`,
                placeHolder: "例如：需要再补充一轮核对",
              });
        if (!reason || !reason.trim()) break;
        const addRounds =
          typeof msg.addRounds === "number" && msg.addRounds > 0
            ? Math.trunc(msg.addRounds)
            : 1;
        const res = await this.hubClient.roundtableExtend(rtId, {
          addRounds,
          addAttempts: typeof msg.addAttempts === "number" ? msg.addAttempts : undefined,
          addExperiments:
            typeof msg.addExperiments === "number" ? msg.addExperiments : undefined,
          reason: reason.trim(),
        });
        if (!res.ok) {
          void vscode.window.showErrorMessage(`延长圆桌上限失败：${res.message}`);
        } else {
          this.roundtableInspectCache.delete(rtId);
          await this.onStateChanged();
        }
        break;
      }
      case "roundtableComment": {
        const rtId = String(msg.rtId ?? "").trim();
        if (!rtId) break;
        const text =
          typeof msg.text === "string" && msg.text.trim()
            ? msg.text.trim()
            : await vscode.window.showInputBox({
                prompt: `给圆桌 ${rtId} 添加轮间留言（将在下一轮资料包生效）`,
                placeHolder: "输入你的补充说明或焦点问题",
              });
        if (!text || !text.trim()) break;
        const res = await this.hubClient.roundtableComment(rtId, text.trim());
        if (!res.ok) {
          void vscode.window.showErrorMessage(`添加圆桌留言失败：${res.message}`);
        } else {
          this.roundtableInspectCache.delete(rtId);
          await this.onStateChanged();
        }
        break;
      }
      case "roundtableDetach": {
        const rtId = String(msg.rtId ?? "").trim();
        const participant = String(msg.participant ?? "").trim() || undefined;
        const taskId = String(msg.taskId ?? "").trim() || undefined;
        if (!rtId || (!participant && !taskId)) break;
        const res = await this.hubClient.roundtableDetach(rtId, {
          participant,
          taskId,
          reason: typeof msg.reason === "string" ? msg.reason : "Detached from UI",
        });
        if (!res.ok) {
          void vscode.window.showErrorMessage(`分离圆桌成员失败：${res.message}`);
        } else {
          this.roundtableInspectCache.delete(rtId);
          await this.onStateChanged();
        }
        break;
      }
      case "toggleFinishedTasks": {
        const cardId = String(msg.cardId ?? "");
        const nodeKey = String(msg.nodeKey ?? "").trim();
        if (nodeKey || cardId) {
          this.toggleFinishedGroup(cardId, nodeKey || undefined);
        }
        break;
      }
      case "toggleTreeNode":
      case "toggleTaskNode": {
        const explicitKey = String(msg.nodeKey ?? "").trim();
        const taskId = String(msg.taskId ?? "").trim();
        const nodeKey = explicitKey || (taskId ? taskTreeNodeKey(taskId) : "");
        if (!nodeKey) {
          break;
        }
        let nextExpanded: boolean;
        if (typeof msg.nextExpanded === "boolean") {
          nextExpanded = msg.nextExpanded;
        } else if (typeof msg.currentExpanded === "boolean") {
          nextExpanded = !msg.currentExpanded;
        } else if (msg.expanded === "true" || msg.expanded === true) {
          nextExpanded = true;
        } else if (msg.expanded === "false" || msg.expanded === false) {
          nextExpanded = false;
        } else {
          const vm = this.lastViewModel ?? this.buildCurrentViewModel();
          const curExpanded = this.resolveCurrentNodeExpanded(vm, nodeKey);
          nextExpanded = !curExpanded;
        }
        this.setTreeNodeExpanded(nodeKey, nextExpanded);
        break;
      }
      case "openDelegateForm": {
        if (!getExtensionPlatform().supportsBackgroundDelegation()) {
          void vscode.window.showInformationMessage(
            "macOS（实验性）暂不支持后台委派"
          );
          break;
        }
        const cardId = String(msg.cardId ?? "");
        const mode = msg.mode === "commander" ? "commander" : "delegate";
        const prefillBrief =
          typeof msg.prefillBrief === "string" ? msg.prefillBrief : undefined;
        if (cardId) {
          await this.openDelegateForm(cardId, mode, prefillBrief);
        }
        break;
      }
      case "closeDelegateForm": {
        this.closeDelegateForm();
        break;
      }
      case "delegateFormFieldChange": {
        if (!this.openForm) {
          break;
        }
        const field = String(msg.field ?? "");
        const value = String(msg.value ?? "");
        if (field === "to") {
          this.openForm.to = value;
          this.openForm.resumeValue = "";
          this.openForm.errorMessage = null;
          this.formHostResetGen += 1;
          this.refresh(this.activeTargetKey);
        }
        break;
      }
      case "delegateFormDraft": {
        if (!this.openForm) {
          break;
        }
        const field = String(msg.field ?? "");
        const value = String(msg.value ?? "");
        if (field === "briefText") {
          this.openForm.briefText = value;
        } else if (field === "cwd") {
          this.openForm.cwd = value;
        } else if (field === "resumeValue") {
          this.openForm.resumeValue = value;
        } else if (field === "to") {
          this.openForm.to = value;
        }
        break;
      }
      case "pickDelegateFile": {
        if (!this.openForm) {
          break;
        }
        const picked = await vscode.window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: false,
          canSelectMany: false,
          openLabel: "选择任务文件",
          defaultUri: this.openForm.cwd
            ? vscode.Uri.file(this.openForm.cwd)
            : undefined,
        });
        if (picked && picked.length > 0 && this.openForm) {
          this.openForm.briefFile = picked[0].fsPath;
          this.openForm.errorMessage = null;
          this.formHostResetGen += 1;
          this.refresh(this.activeTargetKey);
        }
        break;
      }
      case "clearDelegateFile": {
        if (!this.openForm) {
          break;
        }
        this.openForm.briefFile = "";
        this.formHostResetGen += 1;
        this.refresh(this.activeTargetKey);
        break;
      }
      case "refreshDelegateRoster": {
        const roster = await this.loadRoster();
        if (this.openForm) {
          const allowed = this.getRosterForForm(this.openForm.mode, roster);
          if (
            !this.openForm.to ||
            !allowed.some((entry) => entry.canonical === this.openForm?.to)
          ) {
            this.openForm.to = this.resolveDefaultTargetForMode(
              this.openForm.mode,
              allowed
            );
          }
          if (!this.rosterUnavailable && allowed.length > 0) {
            this.openForm.errorMessage = null;
          }
          this.formHostResetGen += 1;
          this.refresh(this.activeTargetKey);
        }
        break;
      }
      case "submitDelegateForm": {
        if (!getExtensionPlatform().supportsBackgroundDelegation()) {
          void vscode.window.showInformationMessage(
            "macOS（实验性）暂不支持后台委派"
          );
          break;
        }
        const cardId = String(msg.cardId ?? this.openForm?.cardId ?? "");
        if (!cardId) {
          break;
        }
        await this.submitDelegateForm(cardId, {
          mode:
            msg.mode === "commander"
              ? "commander"
              : msg.mode === "delegate"
              ? "delegate"
              : undefined,
          to: typeof msg.to === "string" ? msg.to : undefined,
          briefText:
            typeof msg.briefText === "string" ? msg.briefText : undefined,
          cwd: typeof msg.cwd === "string" ? msg.cwd : undefined,
          resumeValue:
            typeof msg.resumeValue === "string" ? msg.resumeValue : undefined,
        });
        break;
      }
      case "closeFollowUpBox": {
        this.closeFollowUpBox();
        break;
      }
      case "followUpDraft": {
        const taskId = String(msg.taskId ?? "");
        const value = String(msg.value ?? "");
        if (this.openFollowUp && this.openFollowUp.taskId === taskId) {
          this.openFollowUp.briefText = value;
        }
        break;
      }
      case "submitFollowUp": {
        const taskId = String(msg.taskId ?? this.openFollowUp?.taskId ?? "");
        if (!taskId) {
          break;
        }
        await this.submitFollowUp(
          taskId,
          typeof msg.briefText === "string" ? msg.briefText : undefined
        );
        break;
      }
      case "toggleWorkRounds": {
        this.toggleWorkRounds(
          String(msg.workId ?? ""),
          String(msg.taskId ?? "")
        );
        break;
      }
      case "openSendToTask": {
        this.openSendToTaskBox(String(msg.taskId ?? msg.workId ?? ""));
        break;
      }
      case "closeSendToTaskBox": {
        this.closeSendToTaskBox();
        break;
      }
      case "sendToTaskDraft": {
        if (this.openSendToTask) {
          this.openSendToTask.text =
            typeof msg.value === "string" ? msg.value : "";
        }
        break;
      }
      case "submitSendToTask": {
        const tid = String(
          msg.taskId ?? this.openSendToTask?.taskId ?? ""
        ).trim();
        if (!tid) {
          break;
        }
        await this.submitSendToTask(
          tid,
          typeof msg.text === "string" ? msg.text : undefined
        );
        break;
      }
      case "viewRoundResult": {
        await this.openRoundResult(
          String(msg.roundId ?? msg.taskId ?? ""),
          String(msg.workId ?? "")
        );
        break;
      }
      case "openTask": {
        await this.openTask(String(msg.taskId ?? ""));
        break;
      }
      case "taskMenu": {
        const directAction =
          typeof msg.action === "string" ? msg.action.trim() : undefined;
        await this.openTaskMenu(String(msg.taskId ?? ""), directAction);
        break;
      }
      case "openTaskPermissions": {
        const taskId = String(msg.taskId ?? "").trim();
        const state = this.hubClient.readSnapshot().state;
        const task = taskId ? state.tasks?.[taskId] : undefined;
        let deepLink: SettingsDeepLink = { section: "permissions" };
        if (task) {
          const allTasksMap = new Map<string, TaskRecord>();
          for (const t of Object.values(state.tasks ?? {})) {
            if (t && t.task_id) {
              allTasksMap.set(t.task_id, t);
            }
          }
          deepLink =
            buildTaskPolicyDeniedDeepLink(task, allTasksMap, state.sessions) ??
            { section: "permissions" };
        }
        await this.options?.onOpenSettings?.(deepLink);
        break;
      }
      case "openMonitor": {
        await vscode.commands.executeCommand("lordOfAgent.openMonitor");
        break;
      }
      case "togglePause": {
        await vscode.commands.executeCommand("lordOfAgent.togglePause");
        break;
      }
      case "restartExtensionHost": {
        await vscode.commands.executeCommand(
          "workbench.action.restartExtensionHost"
        );
        break;
      }
      case "openExtensionsView": {
        await vscode.commands.executeCommand(
          "workbench.extensions.search",
          "@id:lordofagent.lordofagent"
        );
        break;
      }
      case "runDoctor": {
        await vscode.commands.executeCommand("lordOfAgent.doctor");
        break;
      }
      case "applyHooks": {
        await vscode.commands.executeCommand("lordOfAgent.hooksApply");
        break;
      }
      case "installSkills": {
        await vscode.commands.executeCommand("lordOfAgent.installSkills");
        break;
      }
      case "openPythonSettings": {
        await vscode.commands.executeCommand(
          "workbench.action.openSettings",
          "lordOfAgent.pythonPath"
        );
        break;
      }
      case "openSettings": {
        await this.options?.onOpenSettings?.(
          msg.deepLink && typeof msg.deepLink === "object"
            ? (msg.deepLink as SettingsDeepLink)
            : { section: "execution" }
        );
        break;
      }
      case "ready": {
        if (this.view && isModernUiStyle(this.uiStyle) && !this.disposed) {
          this.refresh(this.activeTargetKey);
        }
        break;
      }
      case "setTimelineWindow": {
        this.setScoreWindowHours(normalizeScoreWindowHours(msg.hours));
        break;
      }
      case "setUiStyle": {
        const nextStyle = normalizeUiStyle(msg.style, this.uiStyle);
        if (nextStyle === "score" || nextStyle === "merged") {
          await persistUiStyle(nextStyle);
          this.setUiStyle(nextStyle);
          this.options?.onUiStyleChanged?.(nextStyle);
        }
        break;
      }
      case "fetchDetail": {
        const snap = this.hubClient.readSnapshot().state;
        const itemKind =
          msg.itemKind === "task"
            ? "task"
            : msg.itemKind === "roundtable"
            ? "roundtable"
            : "conversation";
        const rtId =
          typeof msg.roundtableId === "string"
            ? msg.roundtableId.trim()
            : typeof msg.itemId === "string" && msg.itemId.startsWith("rt:")
            ? msg.itemId.slice(3).trim()
            : "";
        if (itemKind === "roundtable" && rtId) {
          const rt = snap.roundtables?.[rtId];
          if (rt) {
            this.ensureRoundtableInspectLoaded(rtId, Number(rt.revision ?? 0));
          }
        }
        const res = await fetchItemDetail(this.hubClient, this.unreadStore, snap, {
          itemKind,
          itemId: String(msg.itemId ?? ""),
          sessionKey: typeof msg.sessionKey === "string" ? msg.sessionKey : undefined,
          taskId: typeof msg.taskId === "string" ? msg.taskId : undefined,
          roundtableId: rtId || undefined,
          markRead: Boolean(msg.markRead),
        });
        if (this.view && !this.disposed) {
          void this.view.webview.postMessage(res);
        }
        if (itemKind === "conversation" && msg.markRead) {
          if (typeof this.hubClient.invalidateSnapshotCache === "function") {
            this.hubClient.invalidateSnapshotCache();
          }
          await this.onStateChanged();
        } else if (itemKind === "task" && msg.markRead) {
          this.refresh(this.activeTargetKey);
          this.options?.onAfterTaskOpen?.();
        }
        break;
      }
      case "dragStageTurn": {
        const snap = this.hubClient.readSnapshot().state;
        const out = await handleDragStageTurn(this.hubClient, snap, {
          sourceKey: String(msg.sourceKey ?? ""),
          targetKey: String(msg.targetKey ?? ""),
          replace: Boolean(msg.replace),
          expectedBatchId:
            typeof msg.expectedBatchId === "string" ? msg.expectedBatchId : undefined,
          expectedRevision:
            typeof msg.expectedRevision === "number" ? msg.expectedRevision : undefined,
        });
        if (this.view && !this.disposed) {
          void this.view.webview.postMessage(out.message);
        }
        if (out.mutated) {
          await this.onStateChanged();
        }
        break;
      }
      case "dragTaskHandoff": {
        const snap = this.hubClient.readSnapshot().state;
        const out = await handleDragTaskHandoff(this.hubClient, snap, {
          taskId: String(msg.taskId ?? ""),
          targetKey: String(msg.targetKey ?? ""),
          text: String(msg.text ?? ""),
          replace: Boolean(msg.replace),
          expectedBatchId:
            typeof msg.expectedBatchId === "string" ? msg.expectedBatchId : undefined,
          expectedRevision:
            typeof msg.expectedRevision === "number" ? msg.expectedRevision : undefined,
        });
        if (this.view && !this.disposed) {
          void this.view.webview.postMessage(out.message);
        }
        if (out.mutated) {
          await this.onStateChanged();
        }
        break;
      }
      case "copyText": {
        const text = typeof msg.text === "string" ? msg.text : "";
        if (text) {
          await vscode.env.clipboard.writeText(text);
          if (typeof msg.notice === "string" && msg.notice.trim()) {
            void vscode.window.showInformationMessage(msg.notice.trim());
          }
        }
        break;
      }
      case "createRoundtable": {
        const snap = this.hubClient.readSnapshot().state;
        const participants = Array.isArray(msg.participants)
          ? msg.participants.map((p) => String(p))
          : [];
        const out = await handleCreateRoundtable(this.hubClient, snap, {
          cardId: typeof msg.cardId === "string" ? msg.cardId : undefined,
          title: String(msg.title ?? ""),
          charterText: String(msg.charterText ?? ""),
          participants,
        });
        if (out.ok) {
          await this.onStateChanged();
        }
        break;
      }
    }
  }

  private getCliWebviewIcon(
    webview: vscode.Webview,
    cli: CliKind | TaskCliKind | null | undefined,
    dim: boolean
  ): string {
    const extUri = this.getExtensionUri();
    const normalizedCli: CliKind | null | undefined = isNoteTaskCli(cli)
      ? "claude"
      : cli;
    return webview
      .asWebviewUri(getCliIconUri(extUri, normalizedCli, dim))
      .toString();
  }

  private renderStatusBadgeHtml(
    spec: StatusBadgeSpec,
    extraClass = ""
  ): string {
    if (spec.hideBadge) {
      return "";
    }
    const cls = ["s1-badge", `s1-tone-${spec.tone}`, `s1-kind-${spec.kind}`, extraClass]
      .filter(Boolean)
      .join(" ");
    if (spec.isRunningAnimated) {
      return `<span class="${cls} s1-running" title="${escapeHtml(
        spec.fullLabel
      )}" aria-label="${escapeHtml(
        spec.fullLabel
      )}"><span class="s1-dots" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span><span class="s1-static-ellipsis" aria-hidden="true">…</span></span>`;
    }
    return `<span class="${cls}" title="${escapeHtml(
      spec.fullLabel
    )}" aria-label="${escapeHtml(spec.fullLabel)}">${escapeHtml(
      spec.text
    )}</span>`;
  }

  private renderQuickSendPicker(
    cardId: string,
    row: CardMemberRowModel
  ): string {
    if (
      !row.sessionKey ||
      !this.openQuickSendPicker ||
      this.openQuickSendPicker.cardId !== cardId ||
      this.openQuickSendPicker.sourceKey !== row.sessionKey
    ) {
      return "";
    }
    const rawState = this.latestHubState ?? this.hubClient.readSnapshot().state;
    const targets = buildQuickSendPickerTargets(
      rawState,
      cardId,
      row.sessionKey,
      this.pinnedQuickSendTargets[makeQuickSendPinKey(cardId, row.sessionKey)] ??
        null
    );
    const searchVal = this.openQuickSendPicker.search || "";
    const searchLower = searchVal.trim().toLowerCase();
    const sameCard = targets.filter((t) => t.isSameCard);
    const otherCards = targets.filter((t) => !t.isSameCard);
    const roundHint = row.quickSend?.roundHintText || "最新完整轮";

    const renderTargetItem = (t: (typeof targets)[number]): string => {
      const filterText = [
        t.cliLabel,
        t.title,
        t.cardName ?? "",
        t.detailText,
      ]
        .join(" ")
        .toLowerCase();
      const hiddenAttr =
        searchLower && !filterText.includes(searchLower) ? ' hidden' : "";
      const closedTag = t.isClosed
        ? `<span class="qs-target-closed">已关</span>`
        : "";
      const subText = t.detailText || t.title;
      const pinBtnHtml = t.isSameCard
        ? `<button class="qs-pin-btn${
            t.isPinned ? " is-pinned" : ""
          }" type="button" data-act="quickSendPinTarget" data-card="${escapeHtml(
            cardId
          )}" data-sess="${escapeHtml(
            row.sessionKey ?? ""
          )}" data-target-key="${escapeHtml(t.targetKey)}" title="${
            t.isPinned ? "取消固定此目标" : "固定为快捷目标（不发送）"
          }" aria-label="${
            t.isPinned ? "取消固定" : "固定目标"
          }">${t.isPinned ? "★" : "☆"}</button>`
        : "";
      return `<div class="qs-target-row${
        t.isClosed ? " is-closed" : ""
      }" data-qs-filter="${escapeHtml(filterText)}"${hiddenAttr}>
        <button class="qs-target-pick" type="button" data-act="quickSendPickTarget" data-card="${escapeHtml(
          cardId
        )}" data-sess="${escapeHtml(
          row.sessionKey ?? ""
        )}" data-target-key="${escapeHtml(t.targetKey)}" title="立即待附${escapeHtml(
        roundHint
      )}到 ${escapeHtml(t.cliLabel)} · ${escapeHtml(t.title)}">
          <span class="qs-target-cli">${escapeHtml(t.cliLabel)}</span>
          ${closedTag}
          <span class="qs-target-title">${escapeHtml(subText)}</span>
        </button>
        <span class="qs-target-acts">
          ${pinBtnHtml}
          <button class="qs-choose-btn" type="button" data-act="quickSendChooseContent" data-sess="${escapeHtml(
            row.sessionKey ?? ""
          )}" data-target-key="${escapeHtml(
            t.targetKey
          )}" title="打开预览挑选多轮、范围或独立审查">挑内容…</button>
        </span>
      </div>`;
    };

    const sameCardHtml =
      sameCard.length > 0
        ? `<div class="qs-group-lbl">本卡片</div>${sameCard
            .map(renderTargetItem)
            .join("")}`
        : "";
    const otherCardsHtml =
      otherCards.length > 0
        ? `<div class="qs-group-lbl">其他卡片</div>${otherCards
            .map(renderTargetItem)
            .join("")}`
        : "";
    const bodyHtml =
      sameCardHtml || otherCardsHtml
        ? `${sameCardHtml}${otherCardsHtml}`
        : `<div class="qs-empty">当前没有其他可发送目标 <button class="inline-link-btn" type="button" data-act="quickSendChooseContent" data-sess="${escapeHtml(
            row.sessionKey
          )}">挑内容…</button></div>`;

    return `<div class="qs-picker" data-card="${escapeHtml(
      cardId
    )}" data-sess="${escapeHtml(row.sessionKey)}">
      <div class="qs-picker-hdr">
        <span class="qs-picker-title">待附 ${escapeHtml(roundHint)} · 问答全文</span>
        <button class="form-close-btn" type="button" data-act="closeQuickSendPicker" aria-label="关闭目标选择器" title="关闭">×</button>
      </div>
      ${
        targets.length > 0
          ? `<input class="qs-search" type="text" data-qs-search="1" data-preserve-id="qs-search-${escapeHtml(
              row.sessionKey
            )}" value="${escapeHtml(searchVal)}" placeholder="按 CLI 或标题筛选目标…" />`
          : ""
      }
      <div class="qs-target-list">${bodyHtml}</div>
    </div>`;
  }

  private renderQuickSendFeedback(
    cardId: string,
    row: CardMemberRowModel
  ): string {
    const fb = this.quickSendFeedback;
    if (
      !fb ||
      !row.sessionKey ||
      fb.cardId !== cardId ||
      fb.sourceKey !== row.sessionKey
    ) {
      return "";
    }
    const acts: string[] = [];
    if (fb.kind === "staged" || (fb.kind === "info" && fb.batchId && fb.itemId)) {
      if (fb.targetKey) {
        const goLabel = fb.goButtonLabel || `去 ${fb.targetCli}`;
        acts.push(
          `<button class="inline-link-btn qs-go-btn" type="button" data-act="goToTarget" data-target-key="${escapeHtml(
            fb.targetKey
          )}">${escapeHtml(goLabel)}</button>`
        );
        acts.push(`<span class="sep-dot">/</span>`);
      }
      acts.push(
        `<button class="inline-link-btn" type="button" data-act="quickSendView">查看</button>`
      );
      if (fb.canUndo) {
        acts.push(`<span class="sep-dot">/</span>`);
        acts.push(
          `<button class="inline-link-btn" type="button" data-act="quickSendUndo">撤销</button>`
        );
      }
    } else if (fb.kind === "closed") {
      if (fb.copyText) {
        acts.push(
          `<button class="inline-link-btn" type="button" data-act="quickSendCopyClosed">复制原文</button>`
        );
        acts.push(`<span class="sep-dot">/</span>`);
      }
      acts.push(
        `<button class="inline-link-btn" type="button" data-act="quickSendJumpTarget" data-target-key="${escapeHtml(
          fb.targetKey
        )}">去目标行</button>`
      );
    } else if (fb.kind === "error") {
      acts.push(
        `<button class="inline-link-btn" type="button" data-act="quickSendChooseContent" data-sess="${escapeHtml(
          row.sessionKey
        )}" data-target-key="${escapeHtml(fb.targetKey)}">挑内容…</button>`
      );
    }
    const actsHtml =
      acts.length > 0 ? `<span class="qs-fb-acts">${acts.join("")}</span>` : "";
    return `<div class="qs-feedback qs-fb-${escapeHtml(fb.kind)}">
      <span class="qs-fb-text">${escapeHtml(fb.text)}</span>
      ${actsHtml}
      <button class="form-close-btn qs-fb-close" type="button" data-act="quickSendDismissFeedback" aria-label="关闭提示" title="关闭">×</button>
    </div>`;
  }

  private renderMemberRow(
    webview: vscode.Webview,
    cardId: string,
    row: CardMemberRowModel,
    conv?: SidebarConversationNodeModel
  ): string {
    const iconUri = this.getCliWebviewIcon(webview, row.cli, row.isDimmed);
    const rowCls = [
      "member-row",
      row.isSelected ? "is-selected" : "",
      row.isDimmed ? "is-dimmed" : "",
    ]
      .filter(Boolean)
      .join(" ");

    const statusToneCls = `tone-${row.statusTone}`;
    let statusBadgeHtml = "";
    if (row.statusKind === "running") {
      statusBadgeHtml = this.renderStatusBadgeHtml(
        getStatusBadgeSpec("running", {
          fullLabelOverride: row.statusDetail || row.statusText,
        })
      );
    } else if (row.statusKind === "waiting_for_approval") {
      statusBadgeHtml = this.renderStatusBadgeHtml(
        getStatusBadgeSpec("waiting_approval", {
          fullLabelOverride: row.statusDetail || row.statusText,
          shortWordOverride: "待审批",
        })
      );
    } else if (row.statusKind === "your_turn") {
      statusBadgeHtml = this.renderStatusBadgeHtml(
        getStatusBadgeSpec("waiting_user", {
          fullLabelOverride: row.statusDetail || row.statusText,
          shortWordOverride: "等你回复",
        })
      );
    } else if (row.statusKind === "idle") {
      statusBadgeHtml = "";
    } else {
      statusBadgeHtml = `<span class="row-status ${statusToneCls}" title="${escapeHtml(
        row.statusDetail
      )}" aria-label="${escapeHtml(row.statusDetail)}">${escapeHtml(
        row.statusText
      )}</span>`;
    }

    const dotHtml = row.showBlueDot
      ? `<span class="dot" title="等你回复"></span>`
      : "";
    const bubbledUnreadHtml = conv?.showBubbledUnreadDot
      ? `<span class="dot task-unread-dot" title="后代有未读任务结果"></span>`
      : "";
    const showDescendantChip =
      Boolean(conv) &&
      Boolean(conv!.hasChildren) &&
      !conv!.isExpanded &&
      Boolean(conv!.descendantCountsPart);
    const descendantChipHtml = showDescendantChip
      ? `<span class="descendant-chip${
          conv!.descendantHasAttention ? " has-attention" : ""
        }" title="后代任务">${escapeHtml(conv!.descendantCountsPart)}</span>`
      : "";
    const turnsInlineHtml = row.turnCountText
      ? `<span class="turns-inline">${escapeHtml(row.turnCountText)}</span>`
      : "";
    const rowBadgesInner = [
      turnsInlineHtml,
      statusBadgeHtml,
      descendantChipHtml,
    ]
      .filter(Boolean)
      .join("");

    let sendSplitHtml = "";
    if (cardId && row.rowType === "session" && row.sessionKey && row.quickSend) {
      const qs = row.quickSend;
      const isPickerOpen = Boolean(
        this.openQuickSendPicker &&
          this.openQuickSendPicker.cardId === cardId &&
          this.openQuickSendPicker.sourceKey === row.sessionKey
      );
      const disambigHtml = qs.targetDisambigTitle
        ? `<span class="qs-disambig">· ${escapeHtml(
            qs.targetDisambigTitle
          )}</span>`
        : "";
      const splitCls = [
        "qs-split",
        qs.disabled ? "is-disabled" : "",
        qs.targetClosed ? "is-closed" : "",
        qs.roundState === "in_flight" ? "is-inflight" : "",
        isPickerOpen ? "is-open" : "",
      ]
        .filter(Boolean)
        .join(" ");
      sendSplitHtml = `<span class="${splitCls}">
        <button class="qs-main" type="button" tabindex="0" data-act="quickSendMain" data-card="${escapeHtml(
          cardId
        )}" data-sess="${escapeHtml(row.sessionKey)}" data-target-key="${escapeHtml(
        qs.targetKey ?? ""
      )}" title="${escapeHtml(qs.mainTooltip)}"${
        qs.disabled && !qs.needsTargetPick ? " disabled" : ""
      }><span class="qs-main-lbl">${escapeHtml(qs.mainLabel)}</span>${disambigHtml}</button><button class="qs-caret" type="button" tabindex="0" data-act="toggleQuickSendPicker" data-card="${escapeHtml(
        cardId
      )}" data-sess="${escapeHtml(row.sessionKey)}" aria-label="选择发送目标" aria-expanded="${String(
        isPickerOpen
      )}" title="选择发送目标、固定目标或挑内容">▾</button>
      </span>`;
    }

    const rowMenuBtnHtml = cardId
      ? `<button class="row-menu-btn" type="button" tabindex="0" aria-label="对话操作" data-act="rowMenu" data-member="${escapeHtml(
          row.memberKey
        )}" data-card="${escapeHtml(cardId)}" title="对话操作">⋯</button>`
      : "";

    const promptBodyHtml = row.latestPromptFull
      ? `“${escapeHtml(row.latestPromptPreview)}”`
      : escapeHtml(row.latestPromptPreview);
    const ageHtml = row.promptAgeText
      ? `<span class="age-inline"> · ${escapeHtml(row.promptAgeText)}</span>`
      : "";

    const noticesHtml =
      row.reopenNotices.length > 0
        ? `<div class="row-notices">${row.reopenNotices
            .map((notice) => {
              const isOk = notice === "附件已跟到新窗口";
              return `<span class="notice-pill ${
                isOk ? "notice-info" : "notice-warn"
              }">${escapeHtml(notice)}</span>`;
            })
            .join("")}</div>`
        : "";

    const rowTooltip = row.hoverTooltip ?? row.line2Tooltip ?? row.label;
    const memberNoteHtml =
      row.rowType === "session" && row.sessionKey && row.note.trim() && cardId
        ? `<div class="member-note" role="button" tabindex="0" data-act="editSessionNote" data-sess="${escapeHtml(
            row.sessionKey
          )}" title="点击编辑备注（仅本地，不随交接附上）">备注：${escapeHtml(
            row.note.trim()
          )}</div>`
        : "";

    const pickerHtml = cardId ? this.renderQuickSendPicker(cardId, row) : "";
    const feedbackHtml = cardId ? this.renderQuickSendFeedback(cardId, row) : "";
    const rowActionsHtml = sendSplitHtml
      ? `<div class="row-actions">${sendSplitHtml}</div>`
      : "";

    return `<div class="${rowCls}" tabindex="0" title="${escapeHtml(
      rowTooltip
    )}" data-member="${escapeHtml(
      row.memberKey
    )}" data-row-type="${escapeHtml(row.rowType)}" data-sess="${escapeHtml(
      row.sessionKey ?? ""
    )}" data-term="${escapeHtml(row.termId ?? "")}" data-card="${escapeHtml(
      cardId
    )}">
      <div class="row-line1">
        <img class="g-icon ${row.isDimmed ? "g-dim" : ""}" src="${escapeHtml(
      iconUri
    )}" alt="${escapeHtml(row.visual.glyph)}">
        <div class="row-head-flow">
          <span class="row-name" title="${escapeHtml(rowTooltip)}">${escapeHtml(
      row.label
    )}</span>
          <div class="row-badges">${rowBadgesInner}</div>
        </div>
        <span class="row-right">
          ${dotHtml}
          ${bubbledUnreadHtml}
          ${rowMenuBtnHtml}
        </span>
      </div>
      <div class="row-line2" title="${escapeHtml(row.line2Tooltip)}">
        <span class="prompt-preview">${promptBodyHtml}</span>${ageHtml}
      </div>
      ${memberNoteHtml}
      ${noticesHtml}
      ${rowActionsHtml}
      ${feedbackHtml}
      ${pickerHtml}
    </div>`;
  }

  private renderPendingBatch(batch: CardPendingBatchModel): string {
    // R13: Short attached receipt that folds away cleanly once dismissed.
    if (batch.status === "attached" && batch.attachedReceiptText) {
      return `<div class="pending-box pending-attached-receipt">
        <div class="pending-top">
          <span class="chip chip-ok">${escapeHtml(batch.attachedReceiptText)}</span>
          <span class="pending-actions">
            <button class="inline-link-btn" type="button" data-act="viewReceipt" data-bid="${escapeHtml(
              batch.batchId
            )}" data-tgt="${escapeHtml(batch.targetKey)}">查看</button>
            <span class="sep-dot">/</span>
            <button class="inline-link-btn" type="button" data-act="dismissReceipt" data-bid="${escapeHtml(
              batch.batchId
            )}" data-tgt="${escapeHtml(batch.targetKey)}">收起</button>
          </span>
        </div>
      </div>`;
    }

    const reconfirmHtml = batch.needsReconfirm
      ? `<div class="pending-reconfirm">
          <span>策略或会话归属已变化，已暂停自动附上${
            batch.policyBlockedReason
              ? `（${escapeHtml(batch.policyBlockedReason)}）`
              : ""
          }</span>
          <button class="inline-link-btn" type="button" data-act="reconfirmBatch" data-target-key="${escapeHtml(
            batch.targetKey
          )}" data-batch-id="${escapeHtml(
            batch.batchId
          )}" data-revision="${escapeHtml(String(batch.revision))}">需要重新确认</button>
        </div>`
      : "";

    const nextStepHtml =
      batch.canModify && !batch.needsReconfirm && batch.nextStepText
        ? `<div class="pending-next-step">
            <span class="pending-next-text">${escapeHtml(batch.nextStepText)}</span>
            <button class="inline-link-btn qs-go-btn" type="button" data-act="goToTarget" data-target-key="${escapeHtml(
              batch.targetKey
            )}">${escapeHtml(batch.goButtonLabel)}</button>
          </div>`
        : "";

    const closedHtml = batch.closedPendingNotice
      ? `<div class="closed-pending-notice">
          <span>${escapeHtml(batch.closedPendingNotice)}</span>
          <span class="closed-pending-acts">
            <button class="inline-link-btn" type="button" data-act="reopenSession" data-sess="${escapeHtml(
              batch.targetKey
            )}">打开</button>
            <span class="sep-dot">/</span>
            <button class="inline-link-btn" type="button" data-act="unstageBatch" data-target-key="${escapeHtml(
              batch.targetKey
            )}" data-batch-id="${escapeHtml(
              batch.batchId
            )}" data-revision="${escapeHtml(String(batch.revision))}">撤销</button>
          </span>
        </div>`
      : "";

    const chipCls =
      batch.statusChipTone === "staged"
        ? "chip-staged"
        : batch.statusChipTone === "verifying"
        ? "chip-verifying"
        : batch.statusChipTone === "attached"
        ? "chip-ok"
        : "chip-warn";

    const itemsHtml = batch.items
      .map((item) => {
        const crossCardHtml = item.crossCardLabel
          ? `<span class="cross-card-tag">${escapeHtml(
              item.crossCardLabel
            )}</span>`
          : "";
        const prefixLabel = batch.canModify
          ? `${batch.targetLabel}的下一问：`
          : `${batch.targetLabel} 回执：`;
        const chipHtml = !batch.canModify
          ? `<span class="chip ${chipCls}">${escapeHtml(
              batch.statusChipText
            )}</span>`
          : "";
        const actsHtml = item.canModify
          ? `<div class="pending-actions">
              <button class="inline-link-btn" type="button" data-act="previewItem" data-bid="${escapeHtml(
                batch.batchId
              )}" data-tgt="${escapeHtml(
              batch.targetKey
            )}" data-itm="${escapeHtml(item.itemId)}">预览</button>
              <button class="inline-link-btn" type="button" data-act="editItem" data-bid="${escapeHtml(
                batch.batchId
              )}" data-tgt="${escapeHtml(
              batch.targetKey
            )}" data-itm="${escapeHtml(item.itemId)}">修改</button>
              <button class="inline-link-btn" type="button" data-act="unstageItem" data-target-key="${escapeHtml(
                batch.targetKey
              )}" data-batch-id="${escapeHtml(
                batch.batchId
              )}" data-revision="${escapeHtml(
                String(batch.revision)
              )}" data-item-id="${escapeHtml(item.itemId)}">撤销</button>
            </div>`
          : "";
        const newTurnsHtml = item.newTurnsNotice
          ? `<div class="pending-notice">${escapeHtml(item.newTurnsNotice)}</div>`
          : "";
        const rewindWarnHtml = item.rewindWarning
          ? `<div class="pending-warning">${escapeHtml(item.rewindWarning)}</div>`
          : "";

        return `<div class="pending-item">
          <div class="pending-top">
            <span class="pending-title">${escapeHtml(prefixLabel)}${escapeHtml(
          item.sourceLabel
        )} ${escapeHtml(item.turnsText)}</span>
            ${crossCardHtml}
            ${chipHtml}
          </div>
          <div class="pending-meta">${escapeHtml(item.modeLabel)} · ${escapeHtml(
          item.budgetText
        )}</div>
          ${rewindWarnHtml}
          ${newTurnsHtml}
          ${actsHtml}
        </div>`;
      })
      .join("");

    const combinedHtml =
      batch.items.length > 1
        ? `<div class="pending-combined">整批合计：${escapeHtml(
            batch.combinedBudgetText
          )}</div>`
        : "";

    const wtCopyActionHtml =
      batch.canModify && batch.targetBackend === "windowsTerminal"
        ? `<div class="pending-actions pending-wt-fallback">
            <span class="muted" style="font-size:10.5px">Windows Terminal 暂不支持直接预填（提交时由钩子附上）：</span>
            <button class="inline-link-btn" type="button" data-act="copyReceipt" data-bid="${escapeHtml(
              batch.batchId
            )}" data-tgt="${escapeHtml(batch.targetKey)}">复制为文本</button>
          </div>`
        : "";

    const receiptActionsHtml = batch.canViewReceipt
      ? `<div class="pending-actions">
          <button class="inline-link-btn" type="button" data-act="viewReceipt" data-bid="${escapeHtml(
            batch.batchId
          )}" data-tgt="${escapeHtml(batch.targetKey)}">查看</button>
          <button class="inline-link-btn" type="button" data-act="copyReceipt" data-bid="${escapeHtml(
            batch.batchId
          )}" data-tgt="${escapeHtml(batch.targetKey)}">复制为文本</button>
          ${
            batch.canReverify
              ? `<button class="inline-link-btn" type="button" data-act="reverifyReceipt" data-bid="${escapeHtml(
                  batch.batchId
                )}" data-tgt="${escapeHtml(
                  batch.targetKey
                )}">重新核对</button>`
              : ""
          }
          ${
            batch.canDismiss
              ? `<button class="inline-link-btn" type="button" data-act="dismissReceipt" data-bid="${escapeHtml(
                  batch.batchId
                )}" data-tgt="${escapeHtml(
                  batch.targetKey
                )}">不再等待</button>`
              : ""
          }
        </div>`
      : "";

    return `<div class="pending-box">
      ${reconfirmHtml}
      ${closedHtml}
      ${nextStepHtml}
      ${itemsHtml}
      ${combinedHtml}
      ${wtCopyActionHtml}
      ${receiptActionsHtml}
    </div>`;
  }

  private renderSendToTaskBox(box: {
    taskId: string;
    workId: string;
    title: string;
    hasExecutingRound: boolean;
    text: string;
    submitting: boolean;
    error: string | null;
  }): string {
    const errHtml = box.error
      ? `<div class="form-error">${escapeHtml(box.error)}</div>`
      : "";
    const placeholder = box.hasExecutingRound
      ? "给当前执行中的轮次发消息（不注入终端按键，最多 4000 字）…"
      : "输入新需求（无执行中轮次，点击发送后确认启动新一轮追问）…";
    return `<div class="followup-box send-to-task-box" data-task-id="${escapeHtml(
      box.taskId
    )}" data-work-id="${escapeHtml(box.workId)}">
      <div class="form-hdr">
        <span class="form-title">发指令：${escapeHtml(box.title)}</span>
        <button class="form-close-btn" type="button" data-act="closeSendToTaskBox" aria-label="取消发送" title="关闭">✕</button>
      </div>
      ${errHtml}
      <textarea class="form-textarea send-to-task-input" rows="2" data-send-task-field="text" data-task-id="${escapeHtml(
        box.taskId
      )}" data-preserve-id="send-to-task-${escapeHtml(
      box.workId
    )}" placeholder="${escapeHtml(placeholder)}">${escapeHtml(
      box.text
    )}</textarea>
      <div class="form-actions">
        <button class="primary-btn form-submit-btn" type="button" data-act="submitSendToTask" data-task-id="${escapeHtml(
          box.taskId
        )}" data-work-id="${escapeHtml(box.workId)}"${
      box.submitting ? " disabled" : ""
    }>发送</button>
        <button class="form-sec-btn" type="button" data-act="closeSendToTaskBox">取消</button>
      </div>
    </div>`;
  }

  private resolveTaskBadgeSpec(
    status: TaskRecord["status"],
    opts: {
      inFinishedFold?: boolean;
      isUserOwned: boolean;
      waitingChildLabel?: string | null;
      workStatusWord?: string;
      runningChildrenCount?: number;
      statusText?: string;
    }
  ): StatusBadgeSpec {
    const runningKids = Math.max(0, Math.trunc(opts.runningChildrenCount ?? 0));
    if (opts.waitingChildLabel || opts.workStatusWord === "调度中") {
      return getStatusBadgeSpec("waiting_child", {
        runningChildrenCount: Math.max(1, runningKids),
        fullLabelOverride:
          opts.waitingChildLabel || `调度中（${Math.max(1, runningKids)} 运行中）`,
      });
    }
    switch (status) {
      case "running":
        return getStatusBadgeSpec("running", {
          fullLabelOverride: opts.statusText || "运行中",
        });
      case "queued":
        return getStatusBadgeSpec("queued", {
          fullLabelOverride: opts.statusText || "排队",
        });
      case "waiting_approval":
        return getStatusBadgeSpec("waiting_approval", {
          fullLabelOverride: opts.statusText || "待审批",
          shortWordOverride: "待审批",
        });
      case "waiting_user":
        return getStatusBadgeSpec("waiting_user", {
          fullLabelOverride: opts.statusText || "等你回复",
          shortWordOverride: "等你回复",
        });
      case "completed":
        return getStatusBadgeSpec("completed", {
          fullLabelOverride: opts.statusText || "已完成",
        });
      case "taken_over":
        return getStatusBadgeSpec("completed", {
          fullLabelOverride: opts.statusText || "已接管",
        });
      case "cancelled":
        return getStatusBadgeSpec("cancelled", {
          fullLabelOverride: opts.statusText || "已取消",
        });
      case "failed":
        if (opts.inFinishedFold || opts.isUserOwned) {
          return getStatusBadgeSpec("failed", {
            fullLabelOverride: "失败",
          });
        }
        if (runningKids > 0) {
          return getStatusBadgeSpec("waiting_child", {
            runningChildrenCount: runningKids,
          });
        }
        return getStatusBadgeSpec("idle");
      default:
        return getStatusBadgeSpec("idle");
    }
  }

  private renderRoundHistoryDrawer(
    task: CardTaskRowModel,
    opts?: { inFinishedFold?: boolean }
  ): string {
    if (!this.expandedWorkRounds.has(task.workId)) {
      return "";
    }
    const items = task.rounds
      .map((r) => {
        const isHi =
          this.highlightedRoundId !== null &&
          (this.highlightedRoundId === r.roundId ||
            this.highlightedRoundId === r.taskId);
        const unreadHtml = r.isUnread
          ? `<span class="round-unread-badge">本轮未读</span>`
          : "";
        const usageHtml = r.usageSummaryText
          ? `<span class="round-usage">${escapeHtml(r.usageSummaryText)}</span>`
          : "";
        const nativeHtml = r.nativeParallelHidden
          ? `<span class="task-chip task-chip-muted">内部并行不可见</span>`
          : "";
        const unknownHtml = r.resultUnknown
          ? `<span class="task-chip task-chip-muted">已接管(结果未知)</span>`
          : "";
        const rSpec = this.resolveTaskBadgeSpec(r.status, {
          inFinishedFold: opts?.inFinishedFold || true,
          isUserOwned: task.isUserOwned,
          statusText: r.statusLabel,
        });
        const badgeHtml = this.renderStatusBadgeHtml(rSpec);
        return `<div class="round-row${isHi ? " round-highlighted" : ""}" data-round-id="${escapeHtml(
          r.roundId
        )}" data-task-id="${escapeHtml(r.taskId)}">
          <div class="round-main">
            <span class="round-idx">第 ${r.roundIndex} 轮</span>
            ${badgeHtml}
            ${unreadHtml}
            ${unknownHtml}
            ${nativeHtml}
            <span class="round-time">${escapeHtml(r.timeRangeText)}</span>
            ${usageHtml}
          </div>
          <button class="round-result-btn" type="button" data-act="viewRoundResult" data-round-id="${escapeHtml(
            r.roundId
          )}" data-task-id="${escapeHtml(r.taskId)}" data-work-id="${escapeHtml(
          task.workId
        )}">查看结果</button>
        </div>`;
      })
      .join("");
    return `<div class="round-history" data-work-id="${escapeHtml(
      task.workId
    )}">${items}</div>`;
  }

  private renderTaskRow(
    webview: vscode.Webview,
    cardId: string,
    node: SidebarTaskTreeNode,
    opts?: { inFinishedFold?: boolean }
  ): string {
    const task = node.row;
    const dimIcon =
      !task.isRunning &&
      task.status !== "completed" &&
      task.status !== "waiting_user" &&
      task.status !== "failed";
    const iconUri = this.getCliWebviewIcon(webview, task.cli, dimIcon);
    const cliLabel = getCanonicalCliLabel(task.cli);
    const concreteModel = sanitizeSecondaryModelDisplay(task.model);
    const directTagHtml = node.isCardDirectRoot
      ? `<span class="task-badge task-direct" title="卡片直接委派">卡片直接委派</span>`
      : "";
    const modelHtml = `<span class="task-badge task-model" title="${escapeHtml(
      concreteModel ? `${cliLabel} (${concreteModel})` : cliLabel
    )}">${escapeHtml(cliLabel)}</span>`;
    const roleHtml = `<span class="task-badge task-role">${escapeHtml(
      task.role
    )}</span>`;
    const roundExpanded = this.expandedWorkRounds.has(task.workId);
    const roundBadgeHtml = task.roundBadgeText
      ? `<button class="task-round-toggle" type="button" data-act="toggleWorkRounds" data-work-id="${escapeHtml(
          task.workId
        )}" data-task-id="${escapeHtml(task.taskId)}" aria-expanded="${String(
          roundExpanded
        )}" title="展开或收起轮次历史">${escapeHtml(
          task.roundBadgeText
        )}</button>`
      : "";
    const inferredBadgeHtml = task.workInferred
      ? `<span class="task-chip task-chip-muted" title="由历史单轮任务归并推断">历史推断</span>`
      : "";
    const nativeParallelHtml = task.nativeParallelHidden
      ? `<span class="task-chip task-chip-muted task-native-hidden">内部并行不可见</span>`
      : "";
    const lineageHtml = task.lineageTags
      .map(
        (tag) =>
          `<span class="task-chip task-chip-muted">${escapeHtml(tag)}</span>`
      )
      .join("");
    const sourceAttrHtml = node.sourceParentTitle
      ? `<span class="task-source-hint" title="来自：${escapeHtml(
          node.sourceParentTitle
        )}"> · ${escapeHtml(node.sourceParentTitle)}</span>`
      : "";
    const unreadDotHtml = task.isUnread
      ? `<span class="dot task-unread-dot" title="未读任务结果"></span>`
      : "";
    const bubbledDotHtml =
      !task.isUnread && node.showBubbledUnreadDot
        ? `<span class="dot task-unread-dot" title="后代有未读任务结果"></span>`
        : "";
    const elapsedHtml = task.elapsedText
      ? `<span class="task-elapsed">${escapeHtml(task.elapsedText)}</span>`
      : "";

    const hasChildren = node.children.length > 0;
    const isExpanded = node.isExpanded;
    const chevronSlotHtml = hasChildren
      ? `<button class="tree-chevron" type="button" tabindex="0" data-act="toggleTreeNode" data-node-key="${escapeHtml(
          node.nodeKey
        )}" data-task-id="${escapeHtml(
          task.taskId
        )}" aria-expanded="${String(isExpanded)}" title="${
          isExpanded ? "折叠子任务" : "展开子任务"
        }">${isExpanded ? "▾" : "▸"}</button>`
      : `<span class="tree-chevron-spacer" aria-hidden="true"></span>`;

    const descendantChipHtml =
      hasChildren && !isExpanded && node.descendantCountsPart
        ? `<span class="descendant-chip${
            node.descendantHasAttention ? " has-attention" : ""
          }" title="后代任务">${escapeHtml(node.descendantCountsPart)}</span>`
        : "";

    const sendToTaskHtml =
      this.openSendToTask &&
      (this.openSendToTask.taskId === task.taskId ||
        this.openSendToTask.workId === task.workId)
        ? `<div class="tree-row-followup">${this.renderSendToTaskBox(
            this.openSendToTask
          )}</div>`
        : "";

    const followUpHtml =
      this.openFollowUp && this.openFollowUp.taskId === task.taskId
        ? `<div class="tree-row-followup">${this.renderFollowUpBox(
            this.openFollowUp
          )}</div>`
        : "";

    const roundHistoryHtml = this.renderRoundHistoryDrawer(task, opts);

    const childrenHtml =
      hasChildren && isExpanded
        ? `<div class="tree-kids">${node.children
            .map((child) => this.renderTaskRow(webview, cardId, child, opts))
            .join("")}</div>`
        : "";

    const policyLink = this.currentPolicyDeniedLinks.get(task.taskId) ?? null;
    const effectivePermWarning =
      task.permissionWarning || (policyLink ? "权限被策略拒绝" : null);
    const permWarningHtml = effectivePermWarning
      ? policyLink
        ? `<button class="task-chip task-chip-warning task-perm-link" type="button" tabindex="0" data-act="openTaskPermissions" data-task-id="${escapeHtml(
            task.taskId
          )}" title="点击在设置中查看权限规则：${escapeHtml(
            effectivePermWarning
          )}">${escapeHtml(effectivePermWarning)}</button>`
        : `<span class="task-chip task-chip-warning" title="${escapeHtml(
            effectivePermWarning
          )}">${escapeHtml(effectivePermWarning)}</span>`
      : "";

    const inboxBadgeHtml =
      task.inboxUnackedCount > 0
        ? `<span class="task-inbox-badge" title="${escapeHtml(
            task.inboxHoverText || `消息 ${task.inboxUnackedCount}`
          )}">消息 ${task.inboxUnackedCount}</span>`
        : "";

    const sendBtnHtml = task.canSendUnified
      ? `<button class="task-send-btn" type="button" tabindex="0" data-act="openSendToTask" data-task-id="${escapeHtml(
          task.taskId
        )}" data-work-id="${escapeHtml(
          task.workId
        )}" title="给此工作发指令">发指令</button>`
      : "";

    const selfRunning = task.status === "running" ? 1 : 0;
    const selfActive =
      task.status === "running" ||
      task.status === "queued" ||
      task.status === "waiting_approval" ||
      task.status === "waiting_user"
        ? 1
        : 0;
    const childRunningCount = Math.max(
      0,
      node.subtreeActiveCounts.running - selfRunning
    );
    const childActiveCount = Math.max(
      0,
      node.subtreeActiveCounts.totalActive - selfActive
    );
    const taskBadgeSpec = this.resolveTaskBadgeSpec(task.status, {
      inFinishedFold: opts?.inFinishedFold,
      isUserOwned: task.isUserOwned,
      waitingChildLabel: task.waitingChildLabel,
      workStatusWord: task.workStatusWord,
      runningChildrenCount: childRunningCount || childActiveCount,
      statusText: task.statusText,
    });
    const statusBadgeHtml = this.renderStatusBadgeHtml(taskBadgeSpec);

    const etaBadgeHtml = task.etaSummaryText
      ? `<span class="task-meta-pill task-eta" title="${escapeHtml(
          task.etaSummaryText
        )}">${escapeHtml(task.etaSummaryText)}</span>`
      : "";
    const costBadgeHtml = task.costSummaryText
      ? `<span class="task-meta-pill task-cost" title="估算费用">${escapeHtml(
          task.costSummaryText
        )}</span>`
      : "";
    const timingHtml = etaBadgeHtml || elapsedHtml;
    const taskLine2Inner = [
      roundBadgeHtml,
      statusBadgeHtml,
      roleHtml,
      directTagHtml,
      modelHtml,
      inferredBadgeHtml,
      nativeParallelHtml,
      lineageHtml,
      descendantChipHtml,
      inboxBadgeHtml,
      permWarningHtml,
      timingHtml,
      costBadgeHtml,
      sendBtnHtml,
    ]
      .filter(Boolean)
      .join("");

    return `<div class="tree-node ${
      hasChildren ? "has-kids" : "is-leaf"
    }${hasChildren && isExpanded ? " is-expanded" : ""}" data-node-key="${escapeHtml(
      node.nodeKey
    )}" data-task-node-id="${escapeHtml(task.taskId)}" data-work-id="${escapeHtml(
      task.workId
    )}" data-depth="${
      node.depth
    }">
      <div class="tree-node-row">
        ${chevronSlotHtml}
        <div class="tree-row-main">
          <div class="task-row" tabindex="0" title="${escapeHtml(
            task.tooltip
          )}" data-task-id="${escapeHtml(task.taskId)}" data-work-id="${escapeHtml(
      task.workId
    )}" data-card="${escapeHtml(
      cardId
    )}">
            <div class="task-line1">
              <img class="g-icon ${dimIcon ? "g-dim" : ""}" src="${escapeHtml(
      iconUri
    )}" alt="${escapeHtml(task.visual.glyph)}">
              <div class="task-head-flow">
                <span class="task-title" title="${escapeHtml(
                  task.title
                )}">${escapeHtml(task.title)}${sourceAttrHtml}</span>
                <div class="task-line2">${taskLine2Inner}</div>
              </div>
              <span class="task-right">
                ${unreadDotHtml}
                ${bubbledDotHtml}
                <button class="task-menu-btn" type="button" tabindex="0" aria-label="任务操作" data-act="taskMenu" data-task-id="${escapeHtml(
                  task.taskId
                )}" data-card="${escapeHtml(cardId)}" title="任务操作">⋯</button>
              </span>
            </div>
          </div>
          ${roundHistoryHtml}
          ${sendToTaskHtml}
          ${followUpHtml}
        </div>
      </div>
      ${childrenHtml}
    </div>`;
  }

  private renderFinishedSummaryNode(
    webview: vscode.Webview,
    cardId: string,
    opts: {
      nodeKey: string;
      depth: number;
      count: number;
      failedCount: number;
      isExpanded: boolean;
      showBubbledUnread: boolean;
      tasks: readonly SidebarTaskTreeNode[];
      isCardDirect?: boolean;
    }
  ): string {
    if (opts.count <= 0) {
      return "";
    }
    const chevronHtml = `<button class="tree-chevron" type="button" tabindex="0" data-act="toggleFinishedTasks" data-node-key="${escapeHtml(
      opts.nodeKey
    )}" data-card="${escapeHtml(cardId)}" aria-expanded="${String(
      opts.isExpanded
    )}" title="${opts.isExpanded ? "收起已完成任务" : "展开已完成任务"}">${
      opts.isExpanded ? "▾" : "▸"
    }</button>`;
    const unreadHtml = opts.showBubbledUnread
      ? `<span class="dot task-unread-dot" title="有未读已完成任务"></span>`
      : "";
    const directTag = opts.isCardDirect
      ? `<span class="task-badge task-direct" title="卡片直接委派">卡片直接委派</span>`
      : "";
    const childrenHtml = opts.isExpanded
      ? `<div class="tree-kids finished-tasks-list">${opts.tasks
          .map((t) =>
            this.renderTaskRow(webview, cardId, t, { inFinishedFold: true })
          )
          .join("")}</div>`
      : "";
    const summaryIconSvg = `<svg class="g-icon finished-archive-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 9v10h14V9M10 12h4"/></svg>`;

    return `<div class="tree-node has-kids is-finished-group${
      opts.isExpanded ? " is-expanded" : ""
    }" data-node-key="${escapeHtml(
      opts.nodeKey
    )}" data-depth="${opts.depth}">
      <div class="tree-node-row">
        ${chevronHtml}
        <div class="tree-row-main">
          <button class="finished-tasks-btn" type="button" data-act="toggleFinishedTasks" data-node-key="${escapeHtml(
            opts.nodeKey
          )}" data-card="${escapeHtml(cardId)}" aria-expanded="${String(
      opts.isExpanded
    )}">
            ${summaryIconSvg}
            <span class="finished-main">${directTag}<span class="finished-label">${
              opts.isExpanded ? "▾" : "▸"
            } 已完成 (${opts.count})</span></span>
            <span class="finished-meta-right">${unreadHtml}</span>
          </button>
        </div>
      </div>
      ${childrenHtml}
    </div>`;
  }

  private renderConversationNode(
    webview: vscode.Webview,
    cardId: string,
    conv: SidebarConversationNodeModel
  ): string {
    const hasChildren = conv.hasChildren;
    const isExpanded = conv.isExpanded;
    const chevronSlotHtml = hasChildren
      ? `<button class="tree-chevron" type="button" tabindex="0" data-act="toggleTreeNode" data-node-key="${escapeHtml(
          conv.nodeKey
        )}" aria-expanded="${String(isExpanded)}" title="${
          isExpanded ? "折叠后代任务" : "展开后代任务"
        }">${isExpanded ? "▾" : "▸"}</button>`
      : `<span class="tree-chevron-spacer" aria-hidden="true"></span>`;

    let childrenHtml = "";
    if (hasChildren && isExpanded) {
      const activeHtml = conv.activeTaskTree
        .map((n) => this.renderTaskRow(webview, cardId, n))
        .join("");
      const finHtml =
        conv.finishedCount > 0
          ? this.renderFinishedSummaryNode(webview, cardId, {
              nodeKey: conv.finishedNodeKey,
              depth: 1,
              count: conv.finishedCount,
              failedCount: conv.finishedFailedCount,
              isExpanded: conv.finishedExpanded,
              showBubbledUnread: conv.finishedShowBubbledUnread,
              tasks: conv.finishedTaskTree,
            })
          : "";
      childrenHtml = `<div class="tree-kids">${activeHtml}${finHtml}</div>`;
    }

    return `<div class="tree-node ${
      hasChildren ? "has-kids" : "is-leaf"
    }${hasChildren && isExpanded ? " is-expanded" : ""} is-conversation" data-node-key="${escapeHtml(conv.nodeKey)}" data-depth="0">
      <div class="tree-node-row">
        ${chevronSlotHtml}
        <div class="tree-row-main">
          ${this.renderMemberRow(webview, cardId, conv.memberRow, conv)}
        </div>
      </div>
      ${childrenHtml}
    </div>`;
  }

  private renderFollowUpBox(box: FollowUpBoxState): string {
    const errHtml = box.errorMessage
      ? `<div class="form-error">${escapeHtml(box.errorMessage)}</div>`
      : "";
    return `<div class="followup-box" data-task-id="${escapeHtml(
      box.taskId
    )}" data-host-followup-gen="${this.followUpHostResetGen}">
      ${errHtml}
      <textarea class="form-textarea followup-input" rows="2" data-followup-field="briefText" data-task-id="${escapeHtml(
        box.taskId
      )}" data-preserve-id="followup-brief-${escapeHtml(
      box.taskId
    )}" placeholder="输入追加要求…">${escapeHtml(box.briefText)}</textarea>
      <div class="form-actions">
        <button class="primary-btn form-submit-btn" type="button" data-act="submitFollowUp" data-task-id="${escapeHtml(
          box.taskId
        )}"${box.submitting ? " disabled" : ""}>发送</button>
        <button class="form-sec-btn" type="button" data-act="closeFollowUpBox">取消</button>
      </div>
    </div>`;
  }

  private renderDelegateForm(card: CardViewModel): string {
    const form = this.openForm;
    if (!form || form.cardId !== card.cardId) {
      return "";
    }
    const state = this.hubClient.readSnapshot().state;
    const rawCard = state.cards.find((c) => c.card_id === card.cardId) ?? null;
    const allowedEntries = this.getRosterForForm(form.mode);
    const unavailable = this.rosterUnavailable || allowedEntries.length === 0;
    const selectedEntry: RosterEntry | undefined =
      allowedEntries.find((r) => r.canonical === form.to) ??
      allowedEntries[0];
    const targetCli: TaskCliKind = selectedEntry?.cli ?? "codex";
    const resumeOptions = buildDelegateResumeOptions(state, rawCard, targetCli);

    const targetOptionsHtml = unavailable
      ? `<option value="">目标名单不可用 (roster unavailable)</option>`
      : allowedEntries
          .map((entry) => {
            const cliName = getCanonicalCliLabel(entry.cli);
            const secModel = sanitizeSecondaryModelDisplay(entry.model);
            const optLabel = secModel ? `${cliName} (${secModel})` : cliName;
            return `<option value="${escapeHtml(entry.canonical)}"${
              entry.canonical === form.to ? " selected" : ""
            }>${escapeHtml(optLabel)}</option>`;
          })
          .join("");

    const resumeOptionsHtml = resumeOptions
      .map(
        (opt) =>
          `<option value="${escapeHtml(opt.value)}"${
            opt.value === form.resumeValue ? " selected" : ""
          }>${escapeHtml(opt.label)}</option>`
      )
      .join("");

    const filePillHtml = form.briefFile
      ? `<span class="form-file-pill" title="${escapeHtml(
          form.briefFile
        )}"><span class="form-file-name">${escapeHtml(
          form.briefFile
        )}</span><button class="form-clear-btn" type="button" data-act="clearDelegateFile" title="清除文件">×</button></span>`
      : "";

    const rosterNoticeHtml = unavailable
      ? `<div class="form-error roster-unavailable"><span>目标名单不可用 (roster unavailable)${
          this.rosterError ? `：${escapeHtml(this.rosterError)}` : ""
        }</span> <button class="form-sec-btn" type="button" data-act="refreshDelegateRoster">刷新名单</button></div>`
      : "";

    const errorHtml = form.errorMessage
      ? `<div class="form-error">${escapeHtml(form.errorMessage)}</div>`
      : "";

    const formTitle =
      form.mode === "commander" ? "启动 Commander" : "委派任务";
    const submitLabel =
      form.mode === "commander" ? "启动 Commander" : "委派";
    const submitDisabledAttr =
      form.submitting || unavailable ? " disabled" : "";
    const targetDisabledAttr = unavailable ? " disabled" : "";

    return `<div class="delegate-form" data-card-id="${escapeHtml(
      card.cardId
    )}" data-mode="${escapeHtml(
      form.mode
    )}" data-host-form-gen="${this.formHostResetGen}">
      <div class="form-hdr">
        <span class="form-title">${escapeHtml(formTitle)}</span>
        <button class="form-close-btn" type="button" data-act="closeDelegateForm" title="关闭">×</button>
      </div>
      ${rosterNoticeHtml}
      ${errorHtml}
      <label class="form-row">
        <span class="form-lbl">对象</span>
        <select class="form-select" data-form-field="to" data-preserve-id="delegate-to"${targetDisabledAttr}>
          ${targetOptionsHtml}
        </select>
      </label>
      <div class="form-row form-col">
        <span class="form-lbl">内容</span>
        <textarea class="form-textarea" rows="3" data-form-field="briefText" data-preserve-id="delegate-brief" placeholder="输入要委派的任务说明…">${escapeHtml(
          form.briefText
        )}</textarea>
        <div class="form-file-row">
          <button class="form-sec-btn" type="button" data-act="pickDelegateFile">选文件</button>
          ${filePillHtml}
        </div>
      </div>
      <label class="form-row">
        <span class="form-lbl">目录</span>
        <input class="form-input" type="text" data-form-field="cwd" data-preserve-id="delegate-cwd" value="${escapeHtml(
          form.cwd
        )}" placeholder="工作目录…" />
      </label>
      <label class="form-row">
        <span class="form-lbl">续用</span>
        <select class="form-select" data-form-field="resumeValue" data-preserve-id="delegate-resume">
          ${resumeOptionsHtml}
        </select>
      </label>
      <div class="form-actions">
        <button class="primary-btn form-submit-btn" type="button" data-act="submitDelegateForm" data-card="${escapeHtml(
          card.cardId
        )}"${submitDisabledAttr}>${escapeHtml(
      submitLabel
    )}</button>
        <button class="form-sec-btn" type="button" data-act="closeDelegateForm">取消</button>
      </div>
    </div>`;
  }

  private renderCard(webview: vscode.Webview, card: CardViewModel): string {
    const chevron = card.collapsed ? "▸" : "▾";
    const cardUnreadDotHtml =
      card.collapsed && card.hasUnreadTasks
        ? `<span class="dot card-unread-dot" title="有未读任务结果"></span>`
        : "";
    const summaryHtml =
      card.collapsed && card.collapsedSummary
        ? `<span class="card-collapsed-sum" title="${escapeHtml(
            card.collapsedSummary
          )}">${escapeHtml(card.collapsedSummary)}</span>`
        : "";

    let bodyHtml = "";
    if (!card.collapsed) {
      const membersTreeHtml =
        card.conversationNodes.length > 0
          ? card.conversationNodes
              .map((conv) =>
                this.renderConversationNode(webview, card.cardId, conv)
              )
              .join("")
          : `<div class="empty-card">
              <span class="empty-card-msg">卡片里还没有对话：</span>
              <button class="inline-link-btn" type="button" data-act="addExistingToCard" data-card="${escapeHtml(
                card.cardId
              )}">添加已有对话</button>
              <span class="sep-dot">·</span>
              <button class="inline-link-btn" type="button" data-act="newTerminalInCard" data-card="${escapeHtml(
                card.cardId
              )}">新开终端</button>
            </div>`;

      const cardDirectActiveHtml = card.cardDirectActiveTree
        .map((node) => this.renderTaskRow(webview, card.cardId, node))
        .join("");
      const cardDirectFinishedHtml =
        card.cardDirectFinishedCount > 0
          ? this.renderFinishedSummaryNode(webview, card.cardId, {
              nodeKey: card.cardDirectFinishedNodeKey,
              depth: 0,
              count: card.cardDirectFinishedCount,
              failedCount: card.cardDirectFinishedFailedCount,
              isExpanded: card.cardDirectFinishedExpanded,
              showBubbledUnread: card.cardDirectFinishedShowBubbledUnread,
              tasks: card.cardDirectFinishedTree,
              isCardDirect: true,
            })
          : "";

      const supportsDelegation =
        getExtensionPlatform().supportsBackgroundDelegation();
      const disabledAttrs = supportsDelegation
        ? ""
        : ` disabled aria-disabled="true"`;
      const delegateTitle = supportsDelegation
        ? "委派任务"
        : "macOS（实验性）暂不支持后台委派";
      const commanderTitle = supportsDelegation
        ? "启动 Commander 编排"
        : "macOS（实验性）暂不支持后台委派";
      const formHtml = supportsDelegation ? this.renderDelegateForm(card) : "";
      const dispatchBarHtml = `<div class="card-dispatch-bar">
        <div class="card-dispatch-acts">
          <button class="hdr-btn tasks-act-btn" type="button" tabindex="0" data-act="openDelegateForm" data-mode="delegate" data-card="${escapeHtml(
            card.cardId
          )}" title="${escapeHtml(delegateTitle)}"${disabledAttrs}>＋ 委派</button>
          <button class="hdr-btn tasks-act-btn" type="button" tabindex="0" data-act="openDelegateForm" data-mode="commander" data-card="${escapeHtml(
            card.cardId
          )}" title="${escapeHtml(commanderTitle)}"${disabledAttrs}>＋ Commander</button>
        </div>
        ${formHtml}
      </div>`;

      const pendingSectionHtml =
        card.pendingBatches.length > 0
          ? `<div class="subsec">
              <div class="subsec-hdr">待附</div>
              ${card.pendingBatches
                .map((b) => this.renderPendingBatch(b))
                .join("")}
            </div>`
          : "";

      const handoffsSectionHtml =
        card.recentHandoffs.length > 0
          ? `<div class="subsec">
              <div class="subsec-hdr">最近交接</div>
              <div class="handoff-list">
                ${card.recentHandoffs
                  .map(
                    (h) => `<div class="handoff-row" title="${escapeHtml(
                      h.rawText
                    )}">
                      <span class="handoff-time">${escapeHtml(h.timeHHMM)}</span>
                      <span class="handoff-text">${escapeHtml(
                        h.sourceLabel
                      )} ${escapeHtml(h.turnsCompact)} → ${escapeHtml(
                      h.targetLabel
                    )} <span class="muted">${escapeHtml(
                      h.modeLabel
                    )} · ${escapeHtml(h.attachedTurnText)}</span></span>
                    </div>`
                  )
                  .join("")}
              </div>
            </div>`
          : "";

      const noteSectionHtml = card.note.trim()
        ? `<div class="subsec">
            <div class="subsec-hdr">备注</div>
            <div class="note-box" role="button" tabindex="0" data-act="editCardNote" data-card="${escapeHtml(
              card.cardId
            )}" title="点击编辑备注（仅本地，不随交接附上）">${escapeHtml(
              card.note
            )}</div>
          </div>`
        : "";

      const rawStateForRt =
        this.latestHubState ?? this.hubClient.readSnapshot().state;
      const cardRoundtablesHtml = this.renderRoundtableBlocks(
        this.getRoundtableModelsForState(rawStateForRt).filter(
          (r) => r.cardId === card.cardId
        ),
        { groupKey: card.cardId }
      );

      bodyHtml = `<div class="card-body">
        <div class="members-wrap card-tree">
          ${membersTreeHtml}
          ${cardDirectActiveHtml}
          ${cardDirectFinishedHtml}
        </div>
        ${cardRoundtablesHtml}
        ${dispatchBarHtml}
        ${pendingSectionHtml}
        ${handoffsSectionHtml}
        ${noteSectionHtml}
      </div>`;
    }

    return `<section class="card-section ${
      card.collapsed ? "is-collapsed" : ""
    }" data-card-id="${escapeHtml(card.cardId)}">
      <div class="card-hdr">
        <button class="chevron-btn" type="button" tabindex="0" data-act="toggleCollapse" data-card="${escapeHtml(
          card.cardId
        )}" data-collapsed="${card.collapsed ? "true" : "false"}" aria-label="${
      card.collapsed ? "展开卡片" : "折叠卡片"
    }">${chevron}</button>
        <span class="card-title" data-act="toggleCollapse" data-card="${escapeHtml(
          card.cardId
        )}" data-collapsed="${card.collapsed ? "true" : "false"}" title="${escapeHtml(
      card.name
    )}">${escapeHtml(card.name)}</span>
        <span class="card-hdr-right">
          ${cardUnreadDotHtml}
          ${summaryHtml}
          <button class="hdr-btn" type="button" tabindex="0" data-act="addToCard" data-card="${escapeHtml(
            card.cardId
          )}" title="向「${escapeHtml(card.name)}」添加对话或新开终端">＋ 添加对话</button>
          <button class="hdr-menu-btn" type="button" tabindex="0" aria-label="卡片菜单" data-act="cardMenu" data-card="${escapeHtml(
            card.cardId
          )}" title="卡片菜单">…</button>
        </span>
      </div>
      ${bodyHtml}
    </section>`;
  }

  private renderEmptySidebarReadinessHtml(): string {
    const r = this.readiness;
    const pyTone =
      r.pythonOk === true ? "ok" : r.pythonOk === false ? "err" : "muted";
    const pyText =
      r.pythonOk === true
        ? `✓ Python ${r.pythonVersion ?? "3.11+"}`
        : r.pythonOk === false
        ? `✗ Python 未就绪${r.pythonVersion ? ` (${r.pythonVersion})` : ""}`
        : "… Python 检测中";
    const pyTitle = r.pythonHelp || r.pythonError || pyText;

    const coreTone =
      r.coreStatus === "compatible"
        ? "ok"
        : r.coreStatus === "incompatible"
        ? "warn"
        : r.coreStatus === "unknown"
        ? "err"
        : "muted";
    const coreText =
      r.coreStatus === "compatible"
        ? `✓ Core ${r.coreVersion ?? "就绪"}`
        : r.coreStatus === "incompatible"
        ? "⚠ Core 需重启插件"
        : r.coreStatus === "unknown"
        ? "✗ Core 未就绪"
        : "… Core 检测中";
    const coreTitle = r.coreError || coreText;

    const cliOrder: CliKind[] = ["claude", "codex", "agy"];
    const clisHtml = this.installedClis
      ? cliOrder
          .map((c) => {
            const ok = this.installedClis![c] === true;
            return `<span class="readiness-pill readiness-${ok ? "ok" : "muted"}" data-readiness-cli="${c}" title="${
              ok ? `${c} 已检测到` : `${c} 未检测到（仅装单个 CLI 也可直接使用）`
            }">${c} ${ok ? "✓" : "—"}</span>`;
          })
          .join("")
      : `<span class="readiness-pill readiness-muted" data-readiness-cli="loading">CLI 检测中…</span>`;

    const pyActionHtml =
      r.pythonOk === false
        ? `<div class="readiness-hint">${escapeHtml(
            r.pythonHelp || r.pythonError || "需要 Python 3.11+，请在设置中配置 lordOfAgent.pythonPath。"
          )} <a href="#" data-act="openPythonSettings">配置 Python</a></div>`
        : "";

    return `<div class="empty-sidebar" data-section="first-run-readiness">
      <div class="empty-title">还没有卡片</div>
      <div class="empty-desc">侧栏显示你创建的卡片。先确认环境就绪，再建卡片或新开终端。</div>
      <div class="readiness-box">
        <div class="readiness-row">
          <span class="readiness-label">运行环境</span>
          <span class="readiness-pills">
            <span class="readiness-pill readiness-${pyTone}" data-readiness="python" title="${escapeHtml(
              pyTitle
            )}">${escapeHtml(pyText)}</span>
            <span class="readiness-pill readiness-${coreTone}" data-readiness="core" title="${escapeHtml(
              coreTitle
            )}">${escapeHtml(coreText)}</span>
          </span>
        </div>
        ${pyActionHtml}
        <div class="readiness-row">
          <span class="readiness-label">已装 CLI</span>
          <span class="readiness-pills">${clisHtml}</span>
        </div>
        <div class="readiness-links">
          <a href="#" data-act="runDoctor">环境诊断 (doctor)</a>
          <span class="sep-dot">·</span>
          <a href="#" data-act="applyHooks">应用 Hooks</a>
          <span class="sep-dot">·</span>
          <a href="#" data-act="installSkills">安装 Skills</a>
        </div>
      </div>
      <button class="primary-btn" id="emptyNewCardBtn" type="button">＋ 新卡片</button>
    </div>`;
  }

  private buildBodyHtml(
    webview: vscode.Webview,
    vm: CardSidebarViewModel
  ): string {
    const rawState = this.latestHubState ?? this.hubClient.readSnapshot().state;
    const allTasksMap = new Map<string, TaskRecord>();
    for (const t of Object.values(rawState.tasks ?? {})) {
      if (t && t.task_id) {
        allTasksMap.set(t.task_id, t);
      }
    }
    this.currentPolicyDeniedLinks.clear();
    for (const t of allTasksMap.values()) {
      const link = buildTaskPolicyDeniedDeepLink(
        t,
        allTasksMap,
        rawState.sessions
      );
      if (link) {
        this.currentPolicyDeniedLinks.set(t.task_id, link);
      }
    }

    const restartBannerText = this.coreRestartWarning
      ? formatCoreRestartWarningMessage(
          this.coreRestartWarning,
          this.coreRestartExtensionVersion,
          this.coreRestartCoreVersion
        )
      : "";
    const restartBannerHtml = restartBannerText
      ? `<div class="restart-bar" title="${escapeHtml(restartBannerText)}">
          <span class="restart-msg">${escapeHtml(restartBannerText)}</span>
          <span class="restart-acts">
            <a href="#" id="restartExtensionLink">重启插件</a>
            <span class="sep-dot">·</span>
            <a href="#" id="openExtensionsLink">打开扩展面板</a>
          </span>
        </div>`
      : "";

    const pauseBannerHtml = vm.paused
      ? `<div class="pause-bar">
          <span>桥接已暂停（钩子放行）</span>
          <a href="#" id="resumeLink">恢复</a>
        </div>`
      : "";

    const cardsHtml =
      vm.cards.length > 0
        ? `<div class="cards-list">${vm.cards
            .map((c) => this.renderCard(webview, c))
            .join("")}</div>`
        : this.renderEmptySidebarReadinessHtml();

    let ungroupedHtml = "";
    if (vm.hasUngroupedTasks) {
      const convHtml = vm.ungroupedConversations
        .map((c) => this.renderConversationNode(webview, "", c))
        .join("");
      const directHtml = vm.ungroupedDirectActiveTree
        .map((n) => this.renderTaskRow(webview, "", n))
        .join("");
      const directFinHtml =
        vm.ungroupedFinishedCount > 0
          ? this.renderFinishedSummaryNode(webview, "", {
              nodeKey: vm.ungroupedFinishedNodeKey,
              depth: 0,
              count: vm.ungroupedFinishedCount,
              failedCount: vm.ungroupedFinishedFailedCount,
              isExpanded: vm.ungroupedFinishedExpanded,
              showBubbledUnread: vm.ungroupedFinishedShowBubbledUnread,
              tasks: vm.ungroupedDirectFinishedTree,
            })
          : "";
      ungroupedHtml = `<section class="card-section ungrouped-section" data-ungrouped="true">
        <div class="card-hdr ungrouped-hdr"><span class="ungrouped-title">未归属</span></div>
        <div class="card-body">
          <div class="members-wrap card-tree ungrouped-tree">
            ${convHtml}
            ${directHtml}
            ${directFinHtml}
          </div>
        </div>
      </section>`;
    }

    let ownerUnverifiedHtml = "";
    if (vm.hasOwnerUnverifiedTasks) {
      const ovActiveHtml = vm.ownerUnverifiedActiveTree
        .map((n) => this.renderTaskRow(webview, "", n))
        .join("");
      const ovFinHtml =
        vm.ownerUnverifiedFinishedCount > 0
          ? this.renderFinishedSummaryNode(webview, "", {
              nodeKey: vm.ownerUnverifiedFinishedNodeKey,
              depth: 0,
              count: vm.ownerUnverifiedFinishedCount,
              failedCount: 0,
              isExpanded: vm.ownerUnverifiedFinishedExpanded,
              showBubbledUnread: false,
              tasks: vm.ownerUnverifiedFinishedTree,
            })
          : "";
      ownerUnverifiedHtml = `<section class="card-section ungrouped-section owner-unverified-section" data-owner-unverified="true">
        <div class="card-hdr ungrouped-hdr"><span class="ungrouped-title">归属待核对</span></div>
        <div class="card-body">
          <div class="members-wrap card-tree owner-unverified-tree">
            ${ovActiveHtml}
            ${ovFinHtml}
          </div>
        </div>
      </section>`;
    }

    const launchClis = resolveConfiguredLaunchClis(this.lastValidRoster);
    const newCliBarHtml = `<div class="new-cli-bar" data-section="new-cli">
    <span class="new-cli-label">新建</span>
    <div class="new-cli-chips">${launchClis
      .map((cli) => {
        const cliName = getCanonicalCliLabel(cli);
        const installed = this.installedClis
          ? this.installedClis[cli] !== false
          : true;
        if (!installed) {
          return `<button class="new-cli-chip is-unavailable" type="button" disabled aria-disabled="true" data-cli="${escapeHtml(
            cli
          )}" title="未检测到 ${escapeHtml(
            cliName
          )}，请先安装或在设置中配置路径">${escapeHtml(cliName)}</button>`;
        }
        return `<button class="new-cli-chip" type="button" tabindex="0" data-act="launchNewCli" data-cli="${escapeHtml(
          cli
        )}" title="新开 ${escapeHtml(cliName)} 终端（不归属卡片）">${escapeHtml(
          cliName
        )}</button>`;
      })
      .join("")}</div>
  </div>`;

    const ungroupedRoundtables = this.getRoundtableModelsForState(rawState).filter(
      (r) => !r.cardId
    );
    const ungroupedRtExpanded = this.isRoundtableGroupExpanded("", ungroupedRoundtables);
    const ungroupedRoundtablesHtml =
      ungroupedRoundtables.length > 0
        ? `<section class="card-section ungrouped-section rt-ungrouped-section" data-ungrouped-roundtables="true">
            <div class="card-hdr ungrouped-hdr">${this.renderRoundtableGroupHeader(
              "",
              ungroupedRoundtables,
              ungroupedRtExpanded,
              "ungrouped-title"
            )}</div>
            ${
              ungroupedRtExpanded
                ? `<div class="card-body">${this.renderRoundtableBlocks(ungroupedRoundtables, { withHeader: false, groupKey: "" })}</div>`
                : ""
            }
          </section>`
        : "";

    return `
  <div class="toolbar">
    <button class="tool-btn" id="newCardBtn" type="button">＋ 新卡片</button>
    <button class="tool-btn" id="openMonitorBtn" type="button" title="打开独立监视窗">监视窗</button>
  </div>
  ${restartBannerHtml}
  ${pauseBannerHtml}
  ${cardsHtml}
  ${ungroupedRoundtablesHtml}
  ${newCliBarHtml}
  ${ungroupedHtml}
  ${ownerUnverifiedHtml}`;
  }

  private buildDocumentHtml(webview: vscode.Webview, bodyHtml: string): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  :root{--tree-step:16px;--tree-chevron-w:16px;--tree-tick-y:13px;--tree-guide-color:var(--vscode-tree-indentGuidesStroke,rgba(160,173,188,0.35))}
  *{box-sizing:border-box}
  html,body{margin:0;padding:0;width:100%;max-width:100%;overflow-x:hidden;background:var(--vscode-sideBar-background,#181818);color:var(--vscode-foreground,#cccccc);font-family:var(--vscode-font-family,'Segoe UI',system-ui,sans-serif);font-size:12px}
  #root{width:100%;max-width:100%;overflow-x:hidden;padding-bottom:16px}
  a{color:#4daafc;text-decoration:none}
  a:hover{color:#7cc0ff;text-decoration:underline}
  button{font-family:inherit}
  button:focus-visible,[tabindex="0"]:focus-visible{outline:1px solid var(--vscode-focusBorder,#007fd4);outline-offset:-1px}
  .toolbar{display:flex;align-items:center;justify-content:space-between;flex-wrap:nowrap;gap:6px;padding:6px 10px 6px 12px;min-width:0}
  .tool-btn{background:transparent;border:0;color:#4daafc;cursor:pointer;font-size:12px;padding:2px 4px;border-radius:3px;white-space:nowrap;flex:none}
  .tool-btn:hover{background:#2a2d2e;color:#7cc0ff}
  .primary-btn{background:#0078d4;color:#ffffff;border:0;border-radius:3px;padding:5px 12px;font-size:12px;cursor:pointer}
  .primary-btn:hover{background:#1887dc}
  .pause-bar{background:#4a3a1c;color:#f0c27a;border-top:1px solid #8a6a2e;border-bottom:1px solid #8a6a2e;padding:5px 12px;font-size:12px;display:flex;align-items:center;justify-content:space-between;gap:8px}
  .restart-bar{background:#4a2520;color:#f5b7ad;border-top:1px solid #96453a;border-bottom:1px solid #96453a;padding:6px 12px;font-size:11.5px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px}
  .restart-msg{overflow-wrap:anywhere;flex:1 1 140px}
  .restart-acts{display:inline-flex;align-items:center;gap:5px;white-space:nowrap}
  .empty-sidebar{padding:16px 12px;display:flex;flex-direction:column;align-items:flex-start;gap:8px;width:100%}
  .empty-title{font-size:13px;font-weight:600;color:var(--vscode-foreground,#e0e0e0)}
  .empty-desc{font-size:12px;color:var(--vscode-descriptionForeground,#9d9d9d);line-height:1.45}
  .readiness-box{width:100%;padding:8px 10px;border:1px solid var(--vscode-panel-border,#2f3237);border-radius:5px;background:var(--vscode-editorWidget-background,#1d1e20);display:flex;flex-direction:column;gap:6px}
  .readiness-row{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}
  .readiness-label{font-size:11px;color:var(--vscode-descriptionForeground,#9d9d9d);flex:none}
  .readiness-pills{display:inline-flex;align-items:center;flex-wrap:wrap;gap:4px;min-width:0}
  .readiness-pill{font-size:11px;padding:1px 6px;border-radius:3px;border:1px solid transparent;white-space:nowrap}
  .readiness-ok{background:rgba(46,160,67,0.16);border-color:rgba(46,160,67,0.4);color:#7ee787}
  .readiness-warn{background:rgba(210,153,34,0.18);border-color:rgba(210,153,34,0.45);color:#f0c27a}
  .readiness-err{background:rgba(248,81,73,0.16);border-color:rgba(248,81,73,0.45);color:#f5b7ad}
  .readiness-muted{background:rgba(128,128,128,0.14);border-color:rgba(128,128,128,0.3);color:var(--vscode-descriptionForeground,#9d9d9d)}
  .readiness-hint{font-size:11px;line-height:1.45;color:#f5b7ad;overflow-wrap:anywhere}
  .readiness-links{display:flex;align-items:center;flex-wrap:wrap;gap:5px;padding-top:2px;border-top:1px solid var(--vscode-panel-border,#2b2b2b);font-size:11.5px}
  .cards-list{display:flex;flex-direction:column;gap:8px;padding:2px 8px 8px}
  .new-cli-bar{margin:0 8px 8px;padding:5px 10px;border:1px solid #2b2b2b;border-radius:5px;background:#1d1e20;display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
  .new-cli-label{font-size:11.5px;font-weight:600;color:#9d9d9d;white-space:nowrap;flex:none}
  .new-cli-chips{display:inline-flex;align-items:center;gap:6px;flex:0 1 auto;min-width:0;flex-wrap:nowrap}
  .new-cli-chip{background:#24282e;border:1px solid #353b44;color:#9fc7ea;border-radius:3px;font-size:11px;line-height:1.4;padding:1px 8px;cursor:pointer;white-space:nowrap;flex:none}
  .new-cli-chip:hover:not(:disabled){background:#2d3642;border-color:#4b6278;color:#ffffff}
  .new-cli-chip.is-unavailable,.new-cli-chip:disabled{opacity:0.45;cursor:not-allowed;color:#8a8a8a}
  .card-section{border:1px solid #2b2b2b;border-radius:5px;background:#1d1e20;overflow:hidden;min-width:0}
  .ungrouped-section{margin:0 8px 8px}
  .ungrouped-title{font-size:11.5px;font-weight:600;color:#a0a8b0}
  .card-hdr{display:grid;grid-template-columns:16px minmax(0,1fr) auto;align-items:center;gap:4px;padding:6px 8px;background:#222426;border-bottom:1px solid #2b2b2b;min-width:0}
  .card-hdr.ungrouped-hdr,.ungrouped-hdr{grid-template-columns:minmax(0,1fr)}
  .card-section.is-collapsed .card-hdr{border-bottom:0}
  .chevron-btn{background:transparent;border:0;color:#cccccc;cursor:pointer;padding:0;width:16px;height:18px;display:inline-flex;align-items:center;justify-content:center;font-size:11px;flex:none}
  .card-title{font-size:12px;font-weight:600;color:#e6e6e6;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;min-width:0}
  .card-hdr-right{display:inline-flex;align-items:center;gap:4px;flex:none;min-width:0}
  .card-collapsed-sum{font-size:11px;color:#9fc7ea;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:130px}
  .hdr-btn{background:transparent;border:0;color:#9d9d9d;cursor:pointer;font-size:11px;padding:2px 4px;border-radius:3px;white-space:nowrap}
  .hdr-btn:hover{color:#e0e0e0;background:#2e3133}
  .hdr-menu-btn{background:transparent;border:0;color:#9d9d9d;cursor:pointer;font-size:12px;padding:1px 4px;border-radius:3px;line-height:1}
  .hdr-menu-btn:hover{color:#e0e0e0;background:#2e3133}
  .card-body{display:flex;flex-direction:column;min-width:0}
  .members-wrap{display:flex;flex-direction:column;padding:3px 4px}
  .card-tree{position:relative;gap:1px}
  .tree-node{display:flex;flex-direction:column;min-width:0;position:relative}
  .tree-node-row{position:relative;display:grid;grid-template-columns:var(--tree-chevron-w) minmax(0,1fr);column-gap:4px;align-items:start;min-width:0}
  .tree-node.is-expanded>.tree-node-row::before{content:"";position:absolute;left:8px;top:22px;bottom:0;width:1px;background:var(--tree-guide-color);pointer-events:none}
  .tree-chevron,.tree-chevron-spacer{width:var(--tree-chevron-w);height:22px;margin-top:2px;flex:none;display:inline-flex;align-items:center;justify-content:center}
  .tree-chevron{background:transparent;border:0;color:#9d9d9d;cursor:pointer;padding:0;border-radius:3px;font-size:11px;line-height:1}
  .tree-chevron:hover{color:#e0e0e0;background:#2e3133}
  .tree-row-main{min-width:0;overflow:hidden}
  .tree-kids{position:relative;margin-left:var(--tree-step);display:flex;flex-direction:column;gap:1px;min-width:0}
  .tree-kids>.tree-node{position:relative}
  .tree-kids>.tree-node::before,.tree-kids>.tree-node::after{content:"";position:absolute;left:calc(8px - var(--tree-step));background:var(--tree-guide-color);pointer-events:none}
  .tree-kids>.tree-node::before{top:0;bottom:-1px;width:1px}
  .tree-kids>.tree-node:last-child::before{height:var(--tree-tick-y);bottom:auto}
  .tree-kids>.tree-node::after{top:var(--tree-tick-y);height:1px;width:calc(var(--tree-step) - 9px)}
  .tree-kids>.tree-node.is-leaf::after{width:calc(var(--tree-step) + 4px)}
  .empty-card{padding:8px 10px;font-size:11.5px;color:#9d9d9d;display:flex;flex-wrap:wrap;align-items:center;gap:4px}
  .inline-link-btn{background:transparent;border:0;color:#4daafc;cursor:pointer;padding:0;font-size:11.5px;white-space:nowrap}
  .inline-link-btn:hover{color:#7cc0ff;text-decoration:underline}
  .sep-dot{color:#6b6b6b}
  .member-row{display:flex;flex-direction:column;gap:2px;padding:4px 6px 4px 6px;cursor:pointer;min-width:0;border-left:2px solid transparent;border-radius:3px}
  .member-row:hover{background:#26292b}
  .member-row.is-selected{background:#093354;border-left-color:#4daafc}
  .member-row.is-selected:hover{background:#0c3b61}
  .member-row.is-dimmed .row-name{color:#8a8a8a}
  .row-line1{display:grid;grid-template-columns:16px minmax(0,1fr) auto;align-items:start;column-gap:5px;min-width:0}
  .row-line1>.g-icon,.task-line1>.g-icon{margin-top:1px}
  .row-head-flow,.task-head-flow{display:flex;flex-wrap:wrap;align-items:center;column-gap:6px;row-gap:3px;min-width:0}
  .row-badges{display:inline-flex;flex-wrap:wrap;align-items:center;gap:4px;flex:0 1 auto;min-width:0;max-width:100%}
  .row-badges:empty,.task-line2:empty{display:none}
  .g-icon{width:16px;height:16px;display:block;flex:none}
  .g-dim{opacity:0.55}
  .row-name{font-size:12.5px;line-height:18px;color:#e4e4e4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:0 0 auto;min-width:0;max-width:100%}
  .row-right{display:inline-flex;align-items:center;gap:4px;flex:none;white-space:nowrap;min-height:18px}
  .descendant-chip{font-size:10px;line-height:1.35;padding:0 5px;border-radius:7px;background:#1b3545;color:#7cc0ff;white-space:nowrap}
  .descendant-chip.has-attention{background:#4a3a1c;color:#f0c27a}
  .turns-inline{font-size:11px;line-height:1.35;color:#8e9297;white-space:nowrap;flex:none}
  .dot{width:7px;height:7px;border-radius:4px;background:#4daafc;display:inline-block;flex:none}
  .row-status{font-size:11px;white-space:nowrap}
  .row-status.tone-info{color:#68b8ff}
  .row-status.tone-warning{color:#f0c27a}
  .row-status.tone-normal{color:#cccccc}
  .row-status.tone-muted{color:#8a8a8a}
  .s1-badge{display:inline-flex;align-items:center;justify-content:center;gap:2px;font-size:10.5px;font-weight:600;line-height:1.35;padding:0 5px;border-radius:8px;white-space:nowrap;flex:none}
  .s1-tone-accent{background:#1d3a52;color:#7cc0ff}
  .s1-tone-green{background:#1e3a29;color:#7fd1a6}
  .s1-tone-red{background:#4a2520;color:#f5b7ad}
  .s1-tone-muted{background:#2b2d30;color:#9d9d9d}
  .s1-tone-amber{background:#4a3a1c;color:#f0c27a}
  .s1-tone-blue{background:#1a3a5c;color:#68b8ff}
  .s1-running .s1-dots{display:inline-flex;align-items:center;gap:1px;letter-spacing:0}
  .s1-running .s1-dots>span{display:inline-block;animation:s1-dot-pulse 1.2s ease-in-out infinite}
  .s1-running .s1-dots>span:nth-child(2){animation-delay:0.2s}
  .s1-running .s1-dots>span:nth-child(3){animation-delay:0.4s}
  .s1-running .s1-static-ellipsis{display:none}
  @keyframes s1-dot-pulse{0%,80%,100%{opacity:0.28}40%{opacity:1}}
  @media (prefers-reduced-motion: reduce){
    .s1-running .s1-dots{display:none}
    .s1-running .s1-static-ellipsis{display:inline}
  }
  .row-actions{padding-left:21px;margin-top:2px;display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:4px;min-width:0}
  .pending-next-step{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:4px;padding:3px 6px;margin-bottom:4px;border-radius:3px;background:rgba(77,170,252,0.10);border:1px solid rgba(77,170,252,0.28);font-size:11px;color:#b8dfff}
  .pending-next-text{flex:1 1 130px;line-height:1.35}
  .qs-go-btn{font-weight:600}
  .pending-reconfirm{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:4px;padding:4px 6px;margin-bottom:4px;border-radius:3px;background:rgba(240,194,122,0.14);border:1px solid rgba(240,194,122,0.45);font-size:11px;color:#f0c27a}
  .pending-attached-receipt{padding:4px 6px}
  html.vscode-light .pending-next-step,body.vscode-light .pending-next-step{background:rgba(0,120,212,0.08);border-color:rgba(0,120,212,0.28);color:#144a75}
  html.vscode-light .pending-reconfirm,body.vscode-light .pending-reconfirm{background:rgba(184,130,0,0.12);border-color:rgba(184,130,0,0.42);color:#7a5200}
  .qs-split{display:inline-flex;align-items:stretch;border-radius:3px;border:1px solid #2b6ea3;background:#0e5585;overflow:hidden;flex:0 1 auto;max-width:100%;min-width:0}
  .qs-split.is-closed{border-color:#7d5f28;background:#3b2c16}
  .qs-split.is-inflight{border-color:#2b6ea3;background:#193549}
  .qs-split.is-disabled{opacity:0.55}
  .qs-main,.qs-caret{border:0;background:transparent;color:#ffffff;cursor:pointer;font-size:10.5px;line-height:1.35;white-space:nowrap}
  .qs-split.is-closed .qs-main,.qs-split.is-closed .qs-caret{color:#f0c27a}
  .qs-split.is-inflight .qs-main,.qs-split.is-inflight .qs-caret{color:#9fc7ea}
  .qs-main{display:inline-flex;align-items:center;gap:3px;padding:1px 6px;min-width:0;max-width:165px;overflow:hidden}
  .qs-main:disabled{cursor:default}
  .qs-main-lbl{flex:none}
  .qs-disambig{color:#cfe3f5;opacity:0.85;font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;max-width:74px}
  .qs-caret{padding:1px 5px;border-left:1px solid rgba(255,255,255,0.22);flex:none}
  .qs-main:hover:not(:disabled),.qs-caret:hover{background:rgba(255,255,255,0.12)}
  .qs-picker{margin:4px 0 2px 21px;background:#181b1f;border:1px solid #353b44;border-radius:4px;padding:5px 6px;display:flex;flex-direction:column;gap:4px;min-width:0;max-width:calc(100% - 21px)}
  .qs-picker-hdr{display:flex;align-items:center;justify-content:space-between;gap:6px}
  .qs-picker-title{font-size:10.5px;color:#9db2c4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .qs-search{width:100%;box-sizing:border-box;background:var(--vscode-input-background,#252526);color:var(--vscode-input-foreground,#cccccc);border:1px solid var(--vscode-input-border,#3c3c3c);border-radius:3px;padding:2px 6px;font-family:inherit;font-size:11px}
  .qs-target-list{display:flex;flex-direction:column;gap:2px;max-height:190px;overflow-y:auto;min-width:0}
  .qs-group-lbl{font-size:10px;color:#8a8f96;padding:2px 2px 0;text-transform:none}
  .qs-target-row{display:flex;align-items:center;gap:4px;min-width:0;padding:2px 3px;border-radius:3px}
  .qs-target-row:hover{background:#262b31}
  .qs-target-row.is-closed{opacity:0.78}
  .qs-target-pick{flex:1 1 auto;min-width:0;display:flex;align-items:center;gap:5px;background:transparent;border:0;color:inherit;text-align:left;cursor:pointer;padding:1px 2px;font-size:11px;overflow:hidden}
  .qs-target-cli{font-weight:600;color:#e6e6e6;flex:none}
  .qs-target-closed{font-size:9.5px;padding:0 4px;border-radius:3px;background:#3b2c16;color:#f0c27a;flex:none}
  .qs-target-title{color:#9ca3af;font-size:10.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1}
  .qs-target-acts{display:inline-flex;align-items:center;gap:3px;flex:none}
  .qs-pin-btn{background:transparent;border:0;color:#8c8c8c;cursor:pointer;font-size:12px;line-height:1;padding:1px 3px;border-radius:3px}
  .qs-pin-btn:hover{color:#f0c27a;background:#323538}
  .qs-pin-btn.is-pinned{color:#f0c27a}
  .qs-choose-btn{background:#24282e;border:1px solid #353b44;color:#9fc7ea;border-radius:3px;font-size:10px;padding:1px 5px;cursor:pointer;white-space:nowrap}
  .qs-choose-btn:hover{background:#2d3642;color:#ffffff}
  .qs-empty{font-size:11px;color:#8c8c8c;padding:4px 2px}
  .qs-feedback{margin:3px 0 1px 21px;padding:3px 6px;border-radius:3px;font-size:10.5px;display:flex;flex-wrap:wrap;align-items:center;gap:5px;min-width:0;max-width:calc(100% - 21px)}
  .qs-fb-staged{background:#182b3a;border:1px solid #2b5778;color:#cfe3f5}
  .qs-fb-info{background:#1f2429;border:1px solid #353b44;color:#cccccc}
  .qs-fb-closed{background:#362714;border:1px solid #7d5f28;color:#f0c27a}
  .qs-fb-error{background:#4a2520;border:1px solid #96453a;color:#f5b7ad}
  .qs-fb-text{flex:1 1 120px;min-width:0;overflow-wrap:anywhere}
  .qs-fb-acts{display:inline-flex;align-items:center;gap:4px;flex:none;white-space:nowrap}
  .qs-fb-close{margin-left:auto}
  .act-link{background:transparent;border:0;color:#4daafc;cursor:pointer;padding:0 2px;font-size:11px;white-space:nowrap}
  .act-link:hover{color:#7cc0ff;text-decoration:underline}
  .act-btn{border-radius:3px;cursor:pointer;font-size:11px;line-height:1.3;white-space:nowrap;background:#0e639c;color:#ffffff}
  .act-btn:hover{background:#1177bb}
  .row-menu-btn{width:0;min-width:0;padding:0;margin:0;border:0;opacity:0;overflow:hidden;white-space:nowrap;background:transparent;color:#9d9d9d;cursor:pointer;border-radius:3px;font-size:11px}
  .member-row:hover .row-menu-btn,
  .member-row:focus-within .row-menu-btn,
  .member-row.is-selected .row-menu-btn,
  .row-menu-btn:focus{width:auto;padding:1px 4px;opacity:1;overflow:visible}
  .row-menu-btn:hover{background:#323538;color:#e0e0e0}
  .row-line2{padding-left:21px;font-size:11px;color:#8c8c8c;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
  .row-notices{padding-left:21px;display:flex;flex-wrap:wrap;gap:4px;margin-top:2px}
  .notice-pill{font-size:10.5px;padding:0 5px;border-radius:3px}
  .notice-info{background:#193549;color:#9fc7ea;border:1px solid #2b5778}
  .notice-warn{background:#3b2c16;color:#f0c27a;border:1px solid #8a6a2e}
  .card-dispatch-bar{border-top:1px solid #292b2e;padding:5px 8px 6px;display:flex;flex-direction:column;gap:4px;min-width:0}
  .card-dispatch-acts{display:flex;align-items:center;justify-content:flex-end;gap:4px;min-width:0}
  .subsec{border-top:1px solid #292b2e;padding:6px 10px 7px;display:flex;flex-direction:column;gap:5px;min-width:0}
  .subsec-hdr{font-size:11px;color:#8c8c8c}
  .pending-box{background:#1a2632;border:1px solid #2c4a64;border-radius:4px;padding:6px 8px;display:flex;flex-direction:column;gap:5px;min-width:0}
  .closed-pending-notice{background:#362714;border:1px solid #7d5f28;border-radius:3px;padding:4px 6px;font-size:11px;color:#f0c27a;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:4px}
  .closed-pending-acts{display:inline-flex;align-items:center;gap:4px}
  .pending-item{display:flex;flex-direction:column;gap:2px;min-width:0}
  .pending-top{display:flex;flex-wrap:wrap;align-items:center;gap:5px;min-width:0}
  .pending-title{font-size:11.5px;color:#e0ebf5;overflow-wrap:anywhere}
  .cross-card-tag{font-size:10.5px;color:#9fc7ea;background:#20364a;border:1px solid #2f516e;border-radius:3px;padding:0 4px;white-space:nowrap}
  .pending-meta{font-size:11px;color:#9db2c4;overflow-wrap:anywhere}
  .pending-notice{font-size:11px;color:#9fc7ea;overflow-wrap:anywhere}
  .pending-warning{font-size:11px;color:#f0c27a;background:#3b2c16;border:1px solid #8a6a2e;border-radius:3px;padding:3px 6px;overflow-wrap:anywhere}
  .pending-combined{font-size:11px;color:#9db2c4;border-top:1px solid #263d52;padding-top:3px}
  .pending-actions{display:flex;flex-wrap:wrap;gap:10px;padding-top:1px}
  .tasks-act-btn{color:#4daafc;font-size:11px;padding:1px 4px}
  .tasks-act-btn:hover{color:#7cc0ff;background:#2e3133}
  .tasks-act-btn:disabled{opacity:0.45;cursor:not-allowed}
  .tasks-act-btn:disabled:hover{background:transparent;color:#4daafc}
  .task-perm-link{border:0;cursor:pointer;font-family:inherit;text-decoration:underline dotted;text-underline-offset:2px}
  .task-perm-link:hover{filter:brightness(1.12)}
  .task-row{display:flex;flex-direction:column;gap:2px;padding:3px 6px 4px 6px;border-left:2px solid transparent;border-radius:3px;cursor:pointer;min-width:0}
  .task-row:hover{background:#26292b}
  .task-line1{display:grid;grid-template-columns:16px minmax(0,1fr) auto;align-items:start;column-gap:5px;min-width:0}
  .task-line2{display:inline-flex;flex-wrap:wrap;align-items:center;gap:4px;flex:0 1 auto;min-width:0;max-width:100%}
  .task-badge{font-size:10px;line-height:1.35;padding:0 4px;border-radius:3px;flex:0 1 auto;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .task-direct{background:#2c2b22;color:#e0c387;flex:none}
  .task-model{background:#263240;color:#9fc7ea;max-width:110px}
  .task-role{background:#2b2d30;color:#b8b8b8;max-width:72px}
  .task-meta-pill{font-size:10px;line-height:1.35;padding:0 4px;border-radius:3px;background:#25282e;color:#a8b0ba;white-space:nowrap;font-variant-numeric:tabular-nums}
  .task-title{display:block;flex:0 0 auto;min-width:0;max-width:100%;font-size:12px;line-height:18px;color:#dedede;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .task-source-hint{color:#8c8c8c;font-size:10.5px}
  .task-right{flex:none;display:inline-flex;align-items:center;gap:4px;white-space:nowrap;min-width:0;min-height:18px}
  .task-chip{font-size:10px;line-height:1.35;padding:0 5px;border-radius:8px;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}
  .task-chip-info{background:#1d3a52;color:#7cc0ff}
  .task-chip-ok{background:#1e3a29;color:#7fd1a6}
  .task-chip-error{background:#4a2520;color:#f5b7ad}
  .task-chip-warning{background:#4a3a1c;color:#f0c27a}
  .task-chip-muted{background:#2b2d30;color:#9d9d9d}
  .task-inbox-badge{font-size:10px;line-height:1.35;padding:0 5px;border-radius:8px;white-space:nowrap;background:#1b3545;color:#7cc0ff}
  .task-elapsed{font-size:10.5px;color:#8e9297;white-space:nowrap;font-variant-numeric:tabular-nums}
  .task-menu-btn{background:transparent;border:0;color:#9d9d9d;cursor:pointer;border-radius:3px;font-size:11px;padding:0 3px;line-height:1.2;flex:none;opacity:0.75}
  .task-row:hover .task-menu-btn,.task-row:focus-within .task-menu-btn,.task-menu-btn:focus{opacity:1;background:#323538;color:#e0e0e0}
  .finished-tasks-btn{width:100%;background:transparent;border:0;border-left:2px solid transparent;color:#8c8c8c;cursor:pointer;font-size:11px;padding:3px 6px 3px 6px;text-align:left;display:grid;grid-template-columns:16px minmax(0,1fr) auto;align-items:center;column-gap:5px;min-width:0;border-radius:3px}
  .finished-tasks-btn:hover{color:#cccccc;background:#26292b}
  .finished-archive-icon{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round;color:#8c8c8c}
  .finished-main{display:flex;align-items:center;gap:4px;min-width:0;overflow:hidden}
  .finished-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
  .finished-meta-right{display:inline-flex;align-items:center;gap:5px;flex:none;white-space:nowrap}
  .task-round-toggle,.task-send-btn,.round-result-btn{background:#24282e;border:1px solid #353b44;color:#9fc7ea;border-radius:3px;font-size:10px;padding:0 5px;line-height:1.45;cursor:pointer;white-space:nowrap;flex:none}
  .task-round-toggle:hover,.task-send-btn:hover,.round-result-btn:hover{background:#2d3642;color:#ffffff}
  .round-history{margin:3px 0 3px 16px;padding:4px 6px;border-left:2px solid #353b44;display:flex;flex-direction:column;gap:4px;background:#191b1f;border-radius:0 4px 4px 0}
  .round-row{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;padding:2px 4px;border-radius:3px}
  .round-row.round-highlighted{background:rgba(77,170,252,0.16);outline:1px solid rgba(77,170,252,0.45)}
  .round-main{display:flex;align-items:center;flex-wrap:wrap;gap:5px;min-width:0}
  .round-idx{font-size:10.5px;font-weight:600;color:#cccccc}
  .round-time,.round-usage{font-size:10px;color:#8e9297}
  .round-unread-badge{font-size:10px;padding:0 5px;border-radius:8px;background:#1a3a5c;color:#7cc0ff}
  .finished-tasks-list{display:flex;flex-direction:column;gap:1px;min-width:0}
  .task-unread-dot{width:7px;height:7px;border-radius:4px;background:#4daafc;display:inline-block;flex:none}
  .delegate-form,.followup-box{background:#191b1e;border:1px solid #30343a;border-radius:4px;padding:7px 8px;margin-top:3px;display:flex;flex-direction:column;gap:6px;min-width:0;max-width:100%}
  .tree-row-followup{margin:2px 0 4px 0;min-width:0}
  .form-hdr{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0}
  .form-title{font-size:11.5px;font-weight:600;color:#e0e0e0}
  .form-close-btn,.form-clear-btn{background:transparent;border:0;color:#9d9d9d;cursor:pointer;font-size:12px;padding:0 3px;line-height:1;flex:none}
  .form-close-btn:hover,.form-clear-btn:hover{color:#ffffff}
  .form-error{background:#4a2520;border:1px solid #96453a;color:#f5b7ad;border-radius:3px;padding:4px 6px;font-size:11px;overflow-wrap:anywhere}
  .form-row{display:flex;align-items:center;gap:6px;min-width:0;width:100%}
  .form-row.form-col{flex-direction:column;align-items:stretch;gap:3px}
  .form-lbl{font-size:11px;color:#9d9d9d;flex:none;min-width:26px}
  .form-select,.form-input,.form-textarea{width:100%;max-width:100%;min-width:0;box-sizing:border-box;background:var(--vscode-input-background,#252526);color:var(--vscode-input-foreground,#cccccc);border:1px solid var(--vscode-input-border,#3c3c3c);border-radius:3px;padding:3px 6px;font-family:inherit;font-size:11.5px}
  .form-textarea{resize:vertical;min-height:46px;line-height:1.4}
  .form-file-row{display:flex;flex-wrap:wrap;align-items:center;gap:5px;min-width:0}
  .form-file-pill{display:inline-flex;align-items:center;gap:3px;background:#263240;border:1px solid #35475c;color:#9fc7ea;border-radius:3px;padding:1px 5px;font-size:10.5px;max-width:100%;min-width:0}
  .form-file-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;max-width:150px}
  .form-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
  .form-submit-btn{padding:3px 10px;font-size:11.5px}
  .form-submit-btn:disabled{opacity:0.55;cursor:default}
  .form-sec-btn{background:#2d2f33;color:#cccccc;border:1px solid #3e4247;border-radius:3px;padding:2px 8px;font-size:11px;cursor:pointer;white-space:nowrap}
  .form-sec-btn:hover{background:#383b40;color:#ffffff}
  .chip{font-size:10.5px;padding:0 5px;border-radius:8px;white-space:nowrap}
  .chip-staged{background:#1d3a52;color:#cfe3f5}
  .chip-verifying{background:#2b313a;color:#cccccc}
  .chip-ok{background:#1e3a29;color:#7fd1a6}
  .chip-warn{background:#4a3a1c;color:#f0c27a;border:1px solid #8a6a2e}
  .handoff-list{display:flex;flex-direction:column;gap:3px;min-width:0}
  .handoff-row{display:flex;align-items:baseline;gap:6px;font-size:11px;color:#b8b8b8;min-width:0}
  .handoff-time{color:#8c8c8c;flex:none;font-variant-numeric:tabular-nums}
  .handoff-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1}
  .muted{color:#8c8c8c}
  .note-box{font-size:11.5px;color:#c8c8c8;line-height:1.45;white-space:pre-wrap;overflow-wrap:anywhere;cursor:pointer;padding:2px 3px;border-radius:3px}
  .note-box:hover{background:#26292c}
  .note-box.note-empty{color:#7e7e7e}
  .member-note{font-size:11px;color:#b8b8b8;padding:1px 0 0 21px;line-height:1.35;white-space:pre-wrap;overflow-wrap:anywhere;cursor:pointer;border-radius:3px}
  .member-note:hover{background:#26292c;color:#e0e0e0}
  html.vscode-light,body.vscode-light{--tree-guide-color:var(--vscode-tree-indentGuidesStroke,rgba(90,104,120,0.35))}
  html.vscode-light .card-section,body.vscode-light .card-section{border-color:var(--vscode-panel-border,#d4d4d4);background:var(--vscode-editor-background,#ffffff)}
  html.vscode-light .card-hdr,body.vscode-light .card-hdr{background:var(--vscode-sideBarSectionHeader-background,#f3f4f6);border-bottom-color:var(--vscode-panel-border,#d4d4d4)}
  html.vscode-light .card-title,body.vscode-light .card-title,html.vscode-light .row-name,body.vscode-light .row-name,html.vscode-light .task-title,body.vscode-light .task-title{color:var(--vscode-foreground,#1f2328)}
  html.vscode-light .chevron-btn,body.vscode-light .chevron-btn,html.vscode-light .tree-chevron,body.vscode-light .tree-chevron,html.vscode-light .hdr-btn,body.vscode-light .hdr-btn,html.vscode-light .hdr-menu-btn,body.vscode-light .hdr-menu-btn,html.vscode-light .row-menu-btn,body.vscode-light .row-menu-btn,html.vscode-light .task-menu-btn,body.vscode-light .task-menu-btn{color:var(--vscode-descriptionForeground,#57606a)}
  html.vscode-light .hdr-btn:hover,body.vscode-light .hdr-btn:hover,html.vscode-light .hdr-menu-btn:hover,body.vscode-light .hdr-menu-btn:hover,html.vscode-light .tree-chevron:hover,body.vscode-light .tree-chevron:hover,html.vscode-light .member-row:hover,body.vscode-light .member-row:hover,html.vscode-light .task-row:hover,body.vscode-light .task-row:hover,html.vscode-light .finished-tasks-btn:hover,body.vscode-light .finished-tasks-btn:hover{background:var(--vscode-list-hoverBackground,#eaeef2);color:var(--vscode-foreground,#1f2328)}
  html.vscode-light .row-line2,body.vscode-light .row-line2,html.vscode-light .turns-inline,body.vscode-light .turns-inline,html.vscode-light .task-elapsed,body.vscode-light .task-elapsed,html.vscode-light .task-source-hint,body.vscode-light .task-source-hint,html.vscode-light .finished-tasks-btn,body.vscode-light .finished-tasks-btn,html.vscode-light .finished-archive-icon,body.vscode-light .finished-archive-icon{color:var(--vscode-descriptionForeground,#57606a)}
  html.vscode-light .card-dispatch-bar,body.vscode-light .card-dispatch-bar,html.vscode-light .subsec,body.vscode-light .subsec{border-top-color:var(--vscode-panel-border,#e1e4e8)}
  html.vscode-light .tool-btn,body.vscode-light .tool-btn,html.vscode-light .tasks-act-btn,body.vscode-light .tasks-act-btn,html.vscode-light .act-link,body.vscode-light .act-link{color:var(--vscode-textLink-foreground,#0969da)}
  html.vscode-light .row-status.tone-info,body.vscode-light .row-status.tone-info{color:#0969da}
  html.vscode-light .row-status.tone-normal,body.vscode-light .row-status.tone-normal{color:#1f2328}
  html.vscode-light .row-status.tone-muted,body.vscode-light .row-status.tone-muted{color:#656d76}
  html.vscode-light .task-model,body.vscode-light .task-model{background:#ddf4ff;color:#0969da}
  html.vscode-light .task-role,body.vscode-light .task-role{background:#eef1f4;color:#424a53}
  html.vscode-light .task-meta-pill,body.vscode-light .task-meta-pill{background:#eef1f4;color:#57606a}
  html.vscode-light .task-direct,body.vscode-light .task-direct{background:#fff8c5;color:#9a6700}
  html.vscode-light .task-chip-info,body.vscode-light .task-chip-info{background:#ddf4ff;color:#0969da}
  html.vscode-light .task-chip-ok,body.vscode-light .task-chip-ok{background:#dafbe1;color:#1a7f37}
  html.vscode-light .task-chip-error,body.vscode-light .task-chip-error{background:#ffebe9;color:#cf222e}
  html.vscode-light .task-chip-warning,body.vscode-light .task-chip-warning{background:#fff8c5;color:#9a6700}
  html.vscode-light .task-chip-muted,body.vscode-light .task-chip-muted{background:#eef1f4;color:#57606a}
  html.vscode-light .s1-tone-accent,body.vscode-light .s1-tone-accent{background:#ddf4ff;color:#0969da}
  html.vscode-light .s1-tone-green,body.vscode-light .s1-tone-green{background:#dafbe1;color:#1a7f37}
  html.vscode-light .s1-tone-red,body.vscode-light .s1-tone-red{background:#ffebe9;color:#cf222e}
  html.vscode-light .s1-tone-muted,body.vscode-light .s1-tone-muted{background:#eef1f4;color:#57606a}
  html.vscode-light .s1-tone-amber,body.vscode-light .s1-tone-amber{background:#fff8c5;color:#9a6700}
  html.vscode-light .s1-tone-blue,body.vscode-light .s1-tone-blue{background:#ddf4ff;color:#0969da}
  html.vscode-light .qs-split,body.vscode-light .qs-split{border-color:#0969da;background:#0969da}
  html.vscode-light .qs-split.is-closed,body.vscode-light .qs-split.is-closed{border-color:#d4a72c;background:#fff8c5}
  html.vscode-light .qs-split.is-closed .qs-main,body.vscode-light .qs-split.is-closed .qs-main,html.vscode-light .qs-split.is-closed .qs-caret,body.vscode-light .qs-split.is-closed .qs-caret{color:#9a6700}
  html.vscode-light .qs-split.is-inflight,body.vscode-light .qs-split.is-inflight{border-color:#80ccff;background:#ddf4ff}
  html.vscode-light .qs-split.is-inflight .qs-main,body.vscode-light .qs-split.is-inflight .qs-main,html.vscode-light .qs-split.is-inflight .qs-caret,body.vscode-light .qs-split.is-inflight .qs-caret{color:#0969da}
  html.vscode-light .qs-picker,body.vscode-light .qs-picker{background:#f6f8fa;border-color:#d0d7de}
  html.vscode-light .qs-target-row:hover,body.vscode-light .qs-target-row:hover{background:#eaeef2}
  html.vscode-light .qs-target-cli,body.vscode-light .qs-target-cli{color:#1f2328}
  html.vscode-light .qs-target-title,body.vscode-light .qs-target-title{color:#57606a}
  html.vscode-light .qs-choose-btn,body.vscode-light .qs-choose-btn{background:#ffffff;border-color:#d0d7de;color:#0969da}
  html.vscode-light .qs-fb-staged,body.vscode-light .qs-fb-staged{background:#ddf4ff;border-color:#80ccff;color:#0550ae}
  html.vscode-light .qs-fb-info,body.vscode-light .qs-fb-info{background:#f6f8fa;border-color:#d0d7de;color:#1f2328}
  html.vscode-light .qs-fb-closed,body.vscode-light .qs-fb-closed{background:#fff8c5;border-color:#d4a72c;color:#9a6700}
  html.vscode-light .qs-fb-error,body.vscode-light .qs-fb-error{background:#ffebe9;border-color:#ff8182;color:#cf222e}
  html.vscode-light .task-inbox-badge,body.vscode-light .task-inbox-badge{background:#ddf4ff;color:#0969da}
  html.vscode-light .task-round-toggle,body.vscode-light .task-round-toggle,html.vscode-light .task-send-btn,body.vscode-light .task-send-btn,html.vscode-light .round-result-btn,body.vscode-light .round-result-btn{background:#eef1f4;border-color:#d0d7de;color:#0969da}
  html.vscode-light .round-history,body.vscode-light .round-history{background:#f6f8fa;border-left-color:#d0d7de}
  html.vscode-light .round-idx,body.vscode-light .round-idx{color:#1f2328}
  html.vscode-light .round-unread-badge,body.vscode-light .round-unread-badge{background:#ddf4ff;color:#0969da}
  html.vscode-light .descendant-chip,body.vscode-light .descendant-chip{background:#ddf4ff;color:#0969da}
  html.vscode-light .descendant-chip.has-attention,body.vscode-light .descendant-chip.has-attention{background:#fff8c5;color:#9a6700}
  html.vscode-light .new-cli-bar,body.vscode-light .new-cli-bar{border-color:var(--vscode-panel-border,#d4d4d4);background:var(--vscode-editor-background,#ffffff)}
  html.vscode-light .new-cli-label,body.vscode-light .new-cli-label{color:var(--vscode-descriptionForeground,#57606a)}
  html.vscode-light .new-cli-chip,body.vscode-light .new-cli-chip{background:#eef1f4;border-color:#d0d7de;color:#0969da}
  html.vscode-light .new-cli-chip:hover,body.vscode-light .new-cli-chip:hover{background:#ddf4ff;border-color:#80ccff;color:#0550ae}
  html.vscode-light .subsec,body.vscode-light .subsec,html.vscode-light .card-dispatch-bar,body.vscode-light .card-dispatch-bar{border-top-color:var(--vscode-panel-border,#d0d7de)}
  html.vscode-light .subsec-hdr,body.vscode-light .subsec-hdr{color:var(--vscode-descriptionForeground,#57606a)}
  html.vscode-light .pending-box,body.vscode-light .pending-box{background:#f4f8fc;border-color:#b6d4f0}
  html.vscode-light .pending-title,body.vscode-light .pending-title{color:#1f2328}
  html.vscode-light .pending-meta,body.vscode-light .pending-meta,html.vscode-light .pending-combined,body.vscode-light .pending-combined{color:#57606a;border-top-color:#d0d7de}
  html.vscode-light .pending-notice,body.vscode-light .pending-notice{color:#0550ae}
  html.vscode-light .pending-warning,body.vscode-light .pending-warning,html.vscode-light .closed-pending-notice,body.vscode-light .closed-pending-notice{background:#fff8c5;border-color:#d4a72c;color:#9a6700}
  html.vscode-light .cross-card-tag,body.vscode-light .cross-card-tag{background:#ddf4ff;border-color:#80ccff;color:#0550ae}
  html.vscode-light .chip-ok,body.vscode-light .chip-ok{background:#dafbe1;color:#1a7f37}
  html.vscode-light .inline-link-btn,body.vscode-light .inline-link-btn{color:#0969da}
  html.vscode-light .inline-link-btn:hover,body.vscode-light .inline-link-btn:hover{color:#0550ae}
  @media (max-width: 280px) {
    .cards-list{padding:2px 4px 6px}
    .new-cli-bar{margin:0 4px 6px;padding:4px 6px;gap:4px}
    .new-cli-chips{gap:4px;flex-wrap:wrap}
    .new-cli-chip{padding:1px 6px;font-size:10.5px}
    .card-hdr{padding:5px 6px;gap:3px}
    .hdr-btn{padding:1px 3px;font-size:10.5px}
    .age-inline{display:none}
    .row-right,.task-right{gap:3px}
    .task-chip{font-size:9.5px;padding:0 4px}
    .task-inbox-badge{font-size:9.5px;padding:0 4px}
    .card-collapsed-sum{max-width:85px}
    .tasks-act-btn{font-size:10px;padding:1px 3px}
    .delegate-form,.followup-box{padding:5px 6px}
    .form-file-name{max-width:105px}
  }
  .rt-subsec{margin-top:6px}
  .rt-group-hdr{cursor:pointer;user-select:none}
  .rt-group-hdr:hover{color:var(--vscode-foreground)}
  .rt-group-chev{display:inline-block;width:10px}
  .rt-block{border:1px solid var(--vscode-panel-border,rgba(128,128,128,0.28));border-radius:5px;padding:6px 7px;margin-top:4px}
  .rt-block.is-terminal{opacity:.82}
  .rt-hdr{display:flex;align-items:center;gap:4px;flex-wrap:wrap}
  .rt-toggle-btn{background:transparent;border:none;color:inherit;cursor:pointer;padding:0 2px;font-size:11px}
  .rt-title{font-weight:600;font-size:11.5px}
  .rt-meta{font-size:10.5px;opacity:.78}
  .rt-row2{display:flex;align-items:center;justify-content:space-between;gap:4px;flex-wrap:wrap;margin-top:4px}
  .rt-pbadges,.rt-quick-tabs,.rt-controls,.rt-ptab-bar{display:flex;align-items:center;gap:3px;flex-wrap:wrap}
  .rt-pbadge,.rt-pill{font-size:10px;padding:1px 5px;border-radius:999px;border:1px solid rgba(128,128,128,0.35)}
  .rt-tone-ok{border-color:#3fb68b;color:#3fb68b}
  .rt-tone-run{border-color:#4c9df3;color:#4c9df3}
  .rt-tone-warn{border-color:#d99b38;color:#d99b38}
  .rt-tone-err{border-color:#e05d5d;color:#e05d5d}
  .rt-tone-muted{opacity:.72}
  .rt-mini-btn{font-size:10px;padding:1px 5px;border-radius:4px;border:1px solid rgba(128,128,128,0.35);background:transparent;color:inherit;cursor:pointer}
  .rt-mini-btn.is-active{border-color:#4c9df3;font-weight:600}
  .rt-danger-btn{border-color:#e05d5d;color:#e05d5d}
  .rt-body{margin-top:6px;padding-top:6px;border-top:1px solid rgba(128,128,128,0.2);font-size:11px}
  .rt-subhead{font-weight:600;font-size:10.5px;margin:4px 0 3px}
  .rt-table{width:100%;border-collapse:collapse;font-size:10.5px;margin-bottom:4px}
  .rt-table th,.rt-table td{border:1px solid rgba(128,128,128,0.22);padding:3px 4px;text-align:left;vertical-align:top}
  .rt-vote-rows,.rt-issue-list,.rt-exp-list{display:flex;flex-direction:column;gap:2px}
  .rt-issue-row{display:flex;align-items:baseline;gap:4px;flex-wrap:wrap}
  .rt-pcols{display:flex;flex-direction:column;gap:4px}
  .rt-pcol{border:1px solid rgba(128,128,128,0.22);border-radius:4px;padding:4px 6px}
  .rt-excerpt{font-size:10.5px;opacity:.85;margin:3px 0;white-space:pre-wrap;word-break:break-word}
  .rt-warn-box{padding:4px 6px;border:1px solid #d99b38;border-radius:4px;color:#d99b38;font-size:10.5px;margin-bottom:4px}
  .rt-empty-note,.rt-pools{font-size:10.5px;opacity:.78;margin:3px 0}
  .rt-controls{margin-top:6px}
</style>
</head>
<body>
  <div id="root">${bodyHtml}</div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const root = document.getElementById('root');
    let appliedFormGen = -1;
    let appliedFollowUpGen = -1;

    function syncAppliedHostGens() {
      const formEl = root.querySelector('.delegate-form');
      if (formEl) {
        appliedFormGen = Number(formEl.dataset.hostFormGen || -1);
      } else {
        appliedFormGen = -1;
      }
      const fuEl = root.querySelector('.followup-box');
      if (fuEl) {
        appliedFollowUpGen = Number(fuEl.dataset.hostFollowupGen || -1);
      } else {
        appliedFollowUpGen = -1;
      }
    }
    syncAppliedHostGens();

    function dispatchActionEl(el) {
      const act = el.dataset.act;
      if (!act) return false;
      if (act === 'toggleCollapse') {
        vscode.postMessage({
          type: 'toggleCollapse',
          cardId: el.dataset.card || '',
          collapsed: el.dataset.collapsed !== 'true'
        });
        return true;
      }
      if (act === 'submitDelegateForm') {
        const formEl = el.closest('.delegate-form');
        const toEl = formEl ? formEl.querySelector('[data-form-field="to"]') : null;
        const briefEl = formEl ? formEl.querySelector('[data-form-field="briefText"]') : null;
        const cwdEl = formEl ? formEl.querySelector('[data-form-field="cwd"]') : null;
        const resumeEl = formEl ? formEl.querySelector('[data-form-field="resumeValue"]') : null;
        vscode.postMessage({
          type: 'submitDelegateForm',
          cardId: el.dataset.card || (formEl ? formEl.dataset.cardId : '') || '',
          to: toEl ? toEl.value : undefined,
          briefText: briefEl ? briefEl.value : undefined,
          cwd: cwdEl ? cwdEl.value : undefined,
          resumeValue: resumeEl ? resumeEl.value : undefined
        });
        return true;
      }
      if (act === 'submitFollowUp') {
        const fuEl = el.closest('.followup-box');
        const briefEl = fuEl ? fuEl.querySelector('[data-followup-field="briefText"]') : null;
        vscode.postMessage({
          type: 'submitFollowUp',
          taskId: el.dataset.taskId || (fuEl ? fuEl.dataset.taskId : '') || '',
          briefText: briefEl ? briefEl.value : undefined
        });
        return true;
      }
      if (act === 'submitSendToTask') {
        const boxEl = el.closest('.send-to-task-box');
        const textEl = boxEl ? boxEl.querySelector('[data-send-task-field="text"]') : null;
        vscode.postMessage({
          type: 'submitSendToTask',
          taskId: el.dataset.taskId || (boxEl ? boxEl.dataset.taskId : '') || '',
          workId: el.dataset.workId || (boxEl ? boxEl.dataset.workId : '') || '',
          text: textEl ? textEl.value : undefined
        });
        return true;
      }
      const rawRev = el.dataset.revision;
      const parsedRev = rawRev !== undefined && rawRev !== '' ? Number(rawRev) : undefined;
      const rawExpandedAttr = el.getAttribute('aria-expanded');
      const curExpanded = rawExpandedAttr === 'true' ? true : rawExpandedAttr === 'false' ? false : undefined;
      vscode.postMessage({
        type: act,
        cli: el.dataset.cli || '',
        mode: el.dataset.mode || '',
        cardId: el.dataset.card || '',
        nodeKey: el.dataset.nodeKey || '',
        currentExpanded: curExpanded,
        memberKey: el.dataset.member || '',
        sessionKey: el.dataset.sess || '',
        termId: el.dataset.term || '',
        taskId: el.dataset.taskId || el.dataset.task || '',
        workId: el.dataset.workId || '',
        roundId: el.dataset.roundId || '',
        batchId: el.dataset.batchId || el.dataset.bid || '',
        targetKey: el.dataset.targetKey || el.dataset.tgt || '',
        itemId: el.dataset.itemId || el.dataset.itm || '',
        rtId: el.dataset.rt || '',
        tab: el.dataset.tab || '',
        participant: el.dataset.participant || '',
        cmd: el.dataset.cmd || '',
        revision: parsedRev
      });
      return true;
    }

    root.addEventListener('input', (e) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      const formField = target.getAttribute('data-form-field');
      if (formField && ('value' in target)) {
        vscode.postMessage({
          type: 'delegateFormDraft',
          field: formField,
          value: target.value
        });
        return;
      }
      const fuField = target.getAttribute('data-followup-field');
      if (fuField && ('value' in target)) {
        vscode.postMessage({
          type: 'followUpDraft',
          taskId: target.getAttribute('data-task-id') || '',
          value: target.value
        });
        return;
      }
      const sendField = target.getAttribute('data-send-task-field');
      if (sendField && ('value' in target)) {
        vscode.postMessage({
          type: 'sendToTaskDraft',
          taskId: target.getAttribute('data-task-id') || '',
          value: target.value
        });
        return;
      }
      if (target.getAttribute('data-qs-search') === '1' && ('value' in target)) {
        const q = String(target.value || '').trim().toLowerCase();
        const pickerEl = target.closest('.qs-picker');
        if (pickerEl) {
          for (const row of pickerEl.querySelectorAll('.qs-target-row')) {
            const hay = row.getAttribute('data-qs-filter') || '';
            row.hidden = Boolean(q && !hay.includes(q));
          }
        }
        vscode.postMessage({
          type: 'quickSendPickerSearch',
          value: target.value
        });
      }
    });

    root.addEventListener('change', (e) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      const formField = target.getAttribute('data-form-field');
      if (!formField || !('value' in target)) return;
      if (formField === 'to') {
        vscode.postMessage({
          type: 'delegateFormFieldChange',
          field: 'to',
          value: target.value
        });
      } else {
        vscode.postMessage({
          type: 'delegateFormDraft',
          field: formField,
          value: target.value
        });
      }
    });

    root.addEventListener('mousedown', (e) => {
      const target = e.target;
      if (target instanceof Element && target.closest('#openMonitorBtn')) {
        // Prevent the sidebar button from grabbing focus right before we switch
        // OS focus to the auxiliary monitor window.
        e.preventDefault();
      }
    });

    let lastRowClick = { key: '', at: 0 };
    let lastTaskClick = { id: '', at: 0 };
    root.addEventListener('click', (e) => {
      const target = e.target;
      if (!(target instanceof Element)) return;

      if (target.closest('#newCardBtn') || target.closest('#emptyNewCardBtn')) {
        e.preventDefault();
        e.stopPropagation();
        vscode.postMessage({ type: 'createCard' });
        return;
      }
      const openMonitorBtn = target.closest('#openMonitorBtn');
      if (openMonitorBtn) {
        e.preventDefault();
        e.stopPropagation();
        if (typeof openMonitorBtn.blur === 'function') {
          openMonitorBtn.blur();
        }
        vscode.postMessage({ type: 'openMonitor' });
        return;
      }
      if (target.closest('#resumeLink')) {
        e.preventDefault();
        e.stopPropagation();
        vscode.postMessage({ type: 'togglePause' });
        return;
      }
      if (target.closest('#restartExtensionLink')) {
        e.preventDefault();
        e.stopPropagation();
        vscode.postMessage({ type: 'restartExtensionHost' });
        return;
      }
      if (target.closest('#openExtensionsLink')) {
        e.preventDefault();
        e.stopPropagation();
        vscode.postMessage({ type: 'openExtensionsView' });
        return;
      }

      const actEl = target.closest('[data-act]');
      if (actEl) {
        e.preventDefault();
        e.stopPropagation();
        dispatchActionEl(actEl);
        return;
      }

      if (target.closest('.delegate-form, .followup-box, .qs-picker, .qs-feedback')) {
        return;
      }

      const rowEl = target.closest('.member-row');
      if (rowEl) {
        const memberKey = rowEl.dataset.member || '';
        const now = Date.now();
        if (memberKey && lastRowClick.key === memberKey && now - lastRowClick.at < 450) {
          lastRowClick = { key: '', at: 0 };
          vscode.postMessage({
            type: 'openMember',
            cardId: rowEl.dataset.card || '',
            memberKey
          });
          return;
        }
        lastRowClick = { key: memberKey, at: now };
        vscode.postMessage({
          type: 'selectMember',
          rowType: rowEl.dataset.rowType || '',
          sessionKey: rowEl.dataset.sess || '',
          termId: rowEl.dataset.term || ''
        });
        return;
      }

      const taskEl = target.closest('.task-row');
      if (taskEl) {
        const taskId = taskEl.dataset.taskId || '';
        const now = Date.now();
        if (taskId && lastTaskClick.id === taskId && now - lastTaskClick.at < 450) {
          lastTaskClick = { id: '', at: 0 };
          vscode.postMessage({
            type: 'openTask',
            cardId: taskEl.dataset.card || '',
            taskId
          });
          return;
        }
        lastTaskClick = { id: taskId, at: now };
      }
    });

    root.addEventListener('contextmenu', (e) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (target.closest('.delegate-form, .followup-box, .qs-picker, .qs-feedback')) {
        return;
      }
      const rowEl = target.closest('.member-row');
      if (rowEl) {
        e.preventDefault();
        e.stopPropagation();
        vscode.postMessage({
          type: 'rowMenu',
          cardId: rowEl.dataset.card || '',
          memberKey: rowEl.dataset.member || ''
        });
        return;
      }
      const taskEl = target.closest('.task-row');
      if (taskEl) {
        e.preventDefault();
        e.stopPropagation();
        vscode.postMessage({
          type: 'taskMenu',
          cardId: taskEl.dataset.card || '',
          taskId: taskEl.dataset.taskId || ''
        });
        return;
      }
      const cardHdrEl = target.closest('.card-hdr');
      if (cardHdrEl) {
        const cardSection = cardHdrEl.closest('.card-section');
        const cardId = (cardSection && cardSection.dataset && cardSection.dataset.cardId) || '';
        if (cardId) {
          e.preventDefault();
          e.stopPropagation();
          vscode.postMessage({
            type: 'cardMenu',
            cardId
          });
        }
      }
    });

    root.addEventListener('keydown', (e) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (e.key === 'Escape') {
        if (target.closest('.qs-picker') || root.querySelector('.qs-picker')) {
          e.preventDefault();
          vscode.postMessage({ type: 'closeQuickSendPicker' });
          return;
        }
        if (target.closest('.qs-feedback')) {
          e.preventDefault();
          vscode.postMessage({ type: 'quickSendDismissFeedback' });
          return;
        }
      }
      if (e.key !== 'Enter' && e.key !== ' ') return;

      if (target.closest('button, textarea, input, select, option')) {
        return;
      }
      const actEl = target.closest('[data-act]');
      if (actEl) {
        e.preventDefault();
        e.stopPropagation();
        dispatchActionEl(actEl);
        return;
      }
      if (e.key === 'Enter' && target.classList.contains('member-row')) {
        e.preventDefault();
        vscode.postMessage({
          type: 'openMember',
          cardId: target.dataset.card || '',
          memberKey: target.dataset.member || ''
        });
        return;
      }
      if (e.key === 'Enter' && target.classList.contains('task-row')) {
        e.preventDefault();
        vscode.postMessage({
          type: 'openTask',
          cardId: target.dataset.card || '',
          taskId: target.dataset.taskId || ''
        });
      }
    });

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'update' && typeof msg.html === 'string') {
        const activeEl = document.activeElement;
        const activePreserveId = activeEl && activeEl.getAttribute ? activeEl.getAttribute('data-preserve-id') : null;
        const activeSelStart = activeEl && 'selectionStart' in activeEl ? activeEl.selectionStart : null;
        const activeSelEnd = activeEl && 'selectionEnd' in activeEl ? activeEl.selectionEnd : null;
        const activeSelDir = activeEl && 'selectionDirection' in activeEl ? activeEl.selectionDirection : null;
        const activeScrollTop = activeEl && 'scrollTop' in activeEl ? activeEl.scrollTop : null;

        const preservedValues = {};
        for (const el of root.querySelectorAll('[data-preserve-id]')) {
          const pid = el.getAttribute('data-preserve-id');
          if (pid && 'value' in el) {
            preservedValues[pid] = el.value;
          }
        }

        root.innerHTML = msg.html;

        const newFormEl = root.querySelector('.delegate-form');
        const newFormGen = newFormEl ? Number(newFormEl.dataset.hostFormGen || -1) : -1;
        if (newFormEl && appliedFormGen !== -1 && newFormGen === appliedFormGen) {
          for (const pid of ['delegate-brief', 'delegate-cwd', 'delegate-resume']) {
            if (Object.prototype.hasOwnProperty.call(preservedValues, pid)) {
              const target = newFormEl.querySelector('[data-preserve-id="' + pid + '"]');
              if (target && 'value' in target) {
                if (target.tagName === 'SELECT') {
                  const hasOpt = Array.from(target.options || []).some((o) => o.value === preservedValues[pid]);
                  if (hasOpt) target.value = preservedValues[pid];
                } else {
                  target.value = preservedValues[pid];
                }
              }
            }
          }
        }
        appliedFormGen = newFormGen;

        const newFuEl = root.querySelector('.followup-box');
        const newFuGen = newFuEl ? Number(newFuEl.dataset.hostFollowupGen || -1) : -1;
        if (newFuEl && appliedFollowUpGen !== -1 && newFuGen === appliedFollowUpGen) {
          for (const el of newFuEl.querySelectorAll('[data-preserve-id]')) {
            const pid = el.getAttribute('data-preserve-id');
            if (pid && Object.prototype.hasOwnProperty.call(preservedValues, pid) && 'value' in el) {
              el.value = preservedValues[pid];
            }
          }
        }
        appliedFollowUpGen = newFuGen;

        if (activePreserveId) {
          const nextActive = Array.from(root.querySelectorAll('[data-preserve-id]')).find(
            (el) => el.getAttribute('data-preserve-id') === activePreserveId
          );
          if (nextActive && typeof nextActive.focus === 'function') {
            nextActive.focus({ preventScroll: true });
            if (activeSelStart !== null && activeSelEnd !== null && typeof nextActive.setSelectionRange === 'function') {
              try {
                nextActive.setSelectionRange(activeSelStart, activeSelEnd, activeSelDir || 'none');
              } catch {}
            }
            if (activeScrollTop !== null && 'scrollTop' in nextActive) {
              nextActive.scrollTop = activeScrollTop;
            }
          }
        }
      } else if (msg.type === 'scrollToTop') {
        window.scrollTo(0, 0);
        if (document.documentElement) document.documentElement.scrollTop = 0;
        if (root) root.scrollTop = 0;
      } else if (msg.type === 'measureLayout') {
        const docEl = document.documentElement;
        const narrowActive = window.matchMedia
          ? window.matchMedia('(max-width: 280px)').matches
          : window.innerWidth <= 280;
        vscode.postMessage({
          type: 'layoutMetrics',
          innerWidth: window.innerWidth,
          clientWidth: docEl.clientWidth,
          scrollWidth: docEl.scrollWidth,
          rootScrollWidth: root ? root.scrollWidth : 0,
          narrowActive,
          overflowX: docEl.scrollWidth > docEl.clientWidth
        });
      }
    });
  </script>
</body>
</html>`;
  }

  dispose(): void {
    this.disposed = true;
    if (this.promptRefreshTimer) {
      clearTimeout(this.promptRefreshTimer);
      this.promptRefreshTimer = null;
    }
    if (this.scoreAsksRefreshTimer) {
      clearTimeout(this.scoreAsksRefreshTimer);
      this.scoreAsksRefreshTimer = null;
    }
    this.visibilitySub?.dispose();
    this.visibilitySub = null;
    this.unreadSub?.dispose();
    this.unreadSub = null;
    if (this.ownsUnreadStore) {
      this.unreadStore.dispose();
    }
    if (this.pendingLayoutResolve) {
      this.pendingLayoutResolve(null);
      this.pendingLayoutResolve = null;
    }
    this.view = null;
    this.htmlInitialized = false;
  }
}
