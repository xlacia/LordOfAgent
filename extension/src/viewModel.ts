import { findActiveRoundtableMemberLock } from "./roundtableViewModel";
import {
  AgyQuotaGroup,
  AgyQuotaSnapshot,
  BatchItem,
  BatchItemStatus,
  BatchRecord,
  BudgetCheck,
  CardRecord,
  ClaudeQuotaSnapshot,
  CliKind,
  CodexQuotaSnapshot,
  HistoryRecord,
  HubState,
  LatestUserPromptInfo,
  MainSessionRateProfile,
  NativeActivityRecord,
  OwnerEventRecord,
  OwnershipActiveCounts,
  OwnershipAttachmentKind,
  OwnershipCardBucket,
  OwnershipConversationGroup,
  OwnershipCycleEdge,
  OwnershipFinishedEntry,
  OwnershipModel,
  OwnershipTaskNode,
  OwnershipUngroupedBucket,
  PackingMode,
  PolicyActionKind,
  PolicyCallerKind,
  PolicyTargetCliKind,
  PoolCalibrationRecord,
  PricingModelRates,
  RosterEntry,
  RoundtableMemberLockInfo,
  SessionRecord,
  SettingsDeepLink,
  TargetDetailSummary,
  TaskCliKind,
  TaskFrozenUsageRecord,
  TaskInboxMessageRecord,
  TaskRecord,
  TaskRole,
  TaskStatus,
  TaskTokenTotals,
  TaskUsageRecord,
  TerminalBackendKind,
  TerminalRecord,
  TimelineRateLevel,
  TokenObservationQuality,
  TurnClassification,
  UsageSnapshotResult,
  UsageSnapshotSuccessResult,
  UsageWindowQuota,
  WeightSourceKind,
  WorkBlockingReasonRecord,
  WorkOwnerKind,
  WorkOwnerRef,
  WorkRecord,
  WorkRoundSummary,
} from "./types";

export const TASK_OLDER_THRESHOLD_MS = 24 * 60 * 60 * 1000;

export const SILENCE_UNKNOWN_THRESHOLD_MS = 5 * 60 * 1000;
export const PREVIEW_FOLD_THRESHOLD_CHARS = 260;
export const PREVIEW_FOLD_HEAD_CHARS = 140;
export const REVIEW_SHORT_PROMPT_MAX_CHARS = 15;

export interface CliVisual {
  glyph: string;
  color: string;
  label: string;
  iconFile: string;
  dimIconFile: string;
}

const RECOGNISED_CLIS = new Set<string>(["claude", "codex", "agy"]);

const PLAIN_SHELL_LABELS = new Set<string>([
  "cmd",
  "cmd.exe",
  "command prompt",
  "powershell",
  "powershell.exe",
  "windows powershell",
  "pwsh",
  "pwsh.exe",
  "bash",
  "bash.exe",
  "git bash",
  "zsh",
  "sh",
  "wsl",
  "wsl.exe",
]);

const LAUNCH_CLI_ORDER: readonly CliKind[] = ["claude", "codex", "agy"];

export function isRecognisedCliKind(
  cli: string | null | undefined
): cli is CliKind {
  return (
    typeof cli === "string" &&
    RECOGNISED_CLIS.has(cli.trim().toLowerCase())
  );
}

export function isPlainShellLabel(label: string | null | undefined): boolean {
  if (typeof label !== "string") {
    return false;
  }
  const clean = label.trim().toLowerCase();
  return clean.length > 0 && PLAIN_SHELL_LABELS.has(clean);
}

export function resolveConfiguredLaunchClis(
  roster?: readonly RosterEntry[] | null
): CliKind[] {
  if (!roster || roster.length === 0) {
    return [...LAUNCH_CLI_ORDER];
  }
  const present = new Set<CliKind>();
  for (const entry of roster) {
    if (!entry) {
      continue;
    }
    const raw = String(entry.cli ?? "").trim().toLowerCase();
    if (raw === "claude" || raw === "claude_note") {
      present.add("claude");
    } else if (raw === "codex") {
      present.add("codex");
    } else if (raw === "agy") {
      present.add("agy");
    }
  }
  const ordered = LAUNCH_CLI_ORDER.filter((cli) => present.has(cli));
  return ordered.length > 0 ? ordered : [...LAUNCH_CLI_ORDER];
}

export function isRecognisedUnassignedConversation(
  conv: OwnershipConversationGroup,
  state: HubState
): boolean {
  const sess = conv.session ?? state.sessions[conv.sessionKey];
  if (!sess || !isRecognisedCliKind(sess.cli)) {
    return false;
  }
  const term = sess.term_id ? state.terminals[sess.term_id] ?? null : null;
  const hasRealTitle = Boolean(
    (typeof sess.user_label === "string" && sess.user_label.trim()) ||
      (typeof sess.native_title === "string" && sess.native_title.trim()) ||
      (typeof sess.first_prompt_title === "string" &&
        sess.first_prompt_title.trim())
  );
  const turns = typeof sess.turn_count === "number" ? sess.turn_count : 0;
  if (
    !hasRealTitle &&
    turns <= 0 &&
    !term?.created_by_hub &&
    conv.activeRootTasks.length === 0 &&
    (isPlainShellLabel(sess.label) || isPlainShellLabel(term?.label))
  ) {
    return false;
  }
  return true;
}

export const CLI_VISUALS: Record<CliKind | "unknown", CliVisual> = {
  claude: {
    glyph: "C",
    color: "#d97757",
    label: "claude",
    iconFile: "cli-claude.svg",
    dimIconFile: "cli-claude-dim.svg",
  },
  codex: {
    glyph: "X",
    color: "#4c9df3",
    label: "codex",
    iconFile: "cli-codex.svg",
    dimIconFile: "cli-codex-dim.svg",
  },
  agy: {
    glyph: "A",
    color: "#3fb68b",
    label: "agy",
    iconFile: "cli-agy.svg",
    dimIconFile: "cli-agy-dim.svg",
  },
  unknown: {
    glyph: "?",
    color: "#6b6b6b",
    label: "终端",
    iconFile: "cli-unknown.svg",
    dimIconFile: "cli-unknown.svg",
  },
};

export type StatusBadgeTone = "accent" | "green" | "red" | "muted" | "amber" | "blue" | "none";

export interface StatusBadgeSpec {
  kind:
    | "running"
    | "completed"
    | "failed"
    | "cancelled"
    | "queued"
    | "waiting_child"
    | "waiting_approval"
    | "waiting_user"
    | "idle";
  symbol: string;
  text: string;
  fullLabel: string;
  tone: StatusBadgeTone;
  isRunningAnimated: boolean;
  hideBadge: boolean;
}

/**
 * Canonical status icon mapping shared across sidebar, monitor, and notifications.
 * Uses only standard Unicode symbols available in default Windows/macOS VS Code fonts (no colour emoji).
 */
export function getStatusBadgeSpec(
  kind: StatusBadgeSpec["kind"],
  opts?: {
    runningChildrenCount?: number;
    fullLabelOverride?: string;
    shortWordOverride?: string;
  }
): StatusBadgeSpec {
  const fullLabelOverride = opts?.fullLabelOverride?.trim();
  const shortWord = opts?.shortWordOverride?.trim();
  switch (kind) {
    case "running":
      return {
        kind,
        symbol: "…",
        text: "…",
        fullLabel: fullLabelOverride || "运行中",
        tone: "accent",
        isRunningAnimated: true,
        hideBadge: false,
      };
    case "completed":
      return {
        kind,
        symbol: "✓",
        text: "✓",
        fullLabel: fullLabelOverride || "已完成",
        tone: "green",
        isRunningAnimated: false,
        hideBadge: false,
      };
    case "failed":
      return {
        kind,
        symbol: "✗",
        text: "✗",
        fullLabel: fullLabelOverride || "失败",
        tone: "red",
        isRunningAnimated: false,
        hideBadge: false,
      };
    case "cancelled":
      return {
        kind,
        symbol: "⊘",
        text: "⊘",
        fullLabel: fullLabelOverride || "已取消",
        tone: "muted",
        isRunningAnimated: false,
        hideBadge: false,
      };
    case "queued":
      return {
        kind,
        symbol: "◷",
        text: "◷",
        fullLabel: fullLabelOverride || "排队",
        tone: "muted",
        isRunningAnimated: false,
        hideBadge: false,
      };
    case "waiting_child": {
      const n = Math.max(1, Math.trunc(opts?.runningChildrenCount ?? 1));
      return {
        kind,
        symbol: `↳${n}`,
        text: `↳${n}`,
        fullLabel: fullLabelOverride || `调度中（${n} 运行中）`,
        tone: "accent",
        isRunningAnimated: false,
        hideBadge: false,
      };
    }
    case "waiting_approval":
      return {
        kind,
        symbol: "!",
        text: `! ${shortWord || "待审批"}`,
        fullLabel: fullLabelOverride || "待审批",
        tone: "amber",
        isRunningAnimated: false,
        hideBadge: false,
      };
    case "waiting_user":
      return {
        kind,
        symbol: "?",
        text: `? ${shortWord || "等你回复"}`,
        fullLabel: fullLabelOverride || "等你回复",
        tone: "blue",
        isRunningAnimated: false,
        hideBadge: false,
      };
    case "idle":
    default:
      return {
        kind: "idle",
        symbol: "",
        text: "",
        fullLabel: fullLabelOverride || "空闲",
        tone: "none",
        isRunningAnimated: false,
        hideBadge: true,
      };
  }
}

export function getCanonicalCliLabel(
  cli: TaskCliKind | CliKind | string | null | undefined
): string {
  if (isNoteTaskCli(cli) || cli === "claude") {
    return "claude";
  }
  if (cli === "codex") {
    return "codex";
  }
  if (cli === "agy") {
    return "agy";
  }
  return String(cli || "终端");
}

/**
 * Filter out bare legacy nickname strings stored in old `task.model` records while keeping
 * real concrete model IDs (which contain digits, hyphens, slashes, or dots) as secondary text.
 */
export function sanitizeSecondaryModelDisplay(
  model: string | null | undefined
): string {
  const raw = typeof model === "string" ? model.trim() : "";
  if (!raw) {
    return "";
  }
  if (/[0-9.\-/]/.test(raw)) {
    return raw;
  }
  return "";
}

/**
 * Return open LoA pending_reopen terminal matching `sess` when `reopen_term_id` points to a
 * live hub-created terminal awaiting confirmation for `sess.session_key`.
 */
export function resolveLivePendingReopenTerminal(
  state: Pick<HubState, "terminals">,
  sess: SessionRecord | null | undefined
): TerminalRecord | null {
  // A closed session whose reopen is still pending already owns the new terminal (codex binds only on
  // its first prompt), so the terminal must resolve to it instead of looking like a separate CLI.
  if (!sess || (sess.closed && sess.reopen_status !== "pending")) {
    return null;
  }
  const rtid =
    typeof sess.reopen_term_id === "string" ? sess.reopen_term_id.trim() : "";
  if (!rtid) {
    return null;
  }
  const term = state.terminals?.[rtid];
  if (!term || term.closed || !term.created_by_hub) {
    return null;
  }
  if (
    term.binding_state === "pending_reopen" &&
    term.reopen_state === "pending" &&
    term.expected_session_key === sess.session_key
  ) {
    return term;
  }
  return null;
}

/**
 * A session may show a blue dot (your_turn / unseen_reply) ONLY when it is bound or
 * pending-reopen to a live LoA interactive terminal and is not a task wrapper or native sub-agent.
 */
export function isLiveLoaInteractiveSession(
  state: Pick<HubState, "terminals" | "tasks">,
  sess: SessionRecord | null | undefined
): boolean {
  if (!sess || sess.closed || sess.status === "closed") {
    return false;
  }
  if (sess.task_id) {
    const linkedTask = state.tasks?.[sess.task_id];
    if (
      linkedTask &&
      (linkedTask.status === "queued" ||
        linkedTask.status === "running" ||
        linkedTask.status === "waiting_approval" ||
        linkedTask.status === "waiting_user")
    ) {
      return false;
    }
  }
  if (sess.parent_session_key) {
    return false;
  }
  const extra = sess.extra;
  if (extra && typeof extra === "object") {
    const pcid = extra["parent_conversation_id"];
    if (typeof pcid === "string" && pcid.trim()) {
      return false;
    }
    const rcid = extra["root_conversation_id"];
    if (
      sess.cli === "agy" &&
      typeof rcid === "string" &&
      rcid.trim() &&
      sess.session_id &&
      rcid.trim() !== sess.session_id.trim()
    ) {
      return false;
    }
  }
  if (sess.term_id) {
    const term = state.terminals?.[sess.term_id];
    if (
      term &&
      !term.closed &&
      term.binding_state === "locked" &&
      term.session_key === sess.session_key
    ) {
      return true;
    }
  }
  return resolveLivePendingReopenTerminal(state, sess) !== null;
}

export const MODE_LABELS_CN: Record<PackingMode, string> = {
  full_qa: "问答全文",
  index_only: "只给每轮问题首行",
  independent_review: "独立审查",
};

export const MODE_HISTORY_LABELS_CN: Record<PackingMode, string> = {
  full_qa: "问答全文",
  index_only: "只给问题首行",
  independent_review: "独立审查",
};

export function isClaudeNoteTaskCli(
  cli: string | null | undefined
): cli is "claude_note" | "claude_handoff" {
  return cli === "claude_note" || cli === "claude_handoff";
}

export function isNoteTaskCli(
  cli: string | null | undefined
): cli is "note_only" | "claude_note" | "claude_handoff" {
  return (
    cli === "note_only" || cli === "claude_note" || cli === "claude_handoff"
  );
}

export function isCcNoteTask(
  task?: Pick<TaskRecord, "cli" | "target_nickname" | "target_snapshot"> | null
): boolean {
  if (!task) {
    return false;
  }
  if (isClaudeNoteTaskCli(task.cli)) {
    return true;
  }
  const snapNick =
    typeof task.target_snapshot?.nickname === "string"
      ? task.target_snapshot.nickname.trim().toLowerCase()
      : "";
  const targetNick =
    typeof task.target_nickname === "string"
      ? task.target_nickname.trim().toLowerCase()
      : "";
  return snapNick === "cc" || targetNick === "cc";
}

export function getTaskCliVisual(
  cli: TaskCliKind | CliKind | null | undefined
): CliVisual {
  if (isNoteTaskCli(cli) || cli === "claude") {
    return CLI_VISUALS.claude;
  }
  return getCliVisual(cli);
}

export function getCliVisual(cli: CliKind | null | undefined): CliVisual {
  if (cli === "claude" || cli === "codex" || cli === "agy") {
    return CLI_VISUALS[cli];
  }
  return CLI_VISUALS.unknown;
}

export function formatTurnsCn(turns: readonly number[]): string {
  return sortedUniqueTurns(turns).join("、");
}

export function sortedUniqueTurns(turns: readonly number[]): number[] {
  if (!Array.isArray(turns)) {
    return [];
  }
  const valid: number[] = [];
  for (const t of turns) {
    if (typeof t === "number" && Number.isFinite(t) && Math.trunc(t) >= 1) {
      valid.push(Math.trunc(t));
    }
  }
  return Array.from(new Set(valid)).sort((a, b) => a - b);
}

export function formatTurnRangeCompact(turns: readonly number[]): string {
  const ordered = sortedUniqueTurns(turns);
  if (ordered.length === 0) {
    return "";
  }
  const ranges: string[] = [];
  let start = ordered[0];
  let end = ordered[0];
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i] === end + 1) {
      end = ordered[i];
    } else {
      ranges.push(start === end ? `${start}` : `${start}–${end}`);
      start = ordered[i];
      end = ordered[i];
    }
  }
  ranges.push(start === end ? `${start}` : `${start}–${end}`);
  return ranges.join("、");
}

export function formatTurnRangeLabel(turns: readonly number[]): string {
  const compact = formatTurnRangeCompact(turns);
  return compact ? `第 ${compact} 轮` : "";
}

export function formatCompactEstimate(value: number, cli?: CliKind): string {
  if (cli === "agy") {
    const kib = value / 1024;
    return `约 ${kib.toFixed(1)} KiB`;
  }
  if (value >= 1000) {
    return `约 ${(value / 1000).toFixed(1)}k`;
  }
  return `约 ${value.toLocaleString("en-US")}`;
}

export function formatBudgetHeaderSummary(
  used: number,
  limit: number,
  cli: CliKind
): string {
  if (cli === "agy") {
    return `${(used / 1024).toFixed(1)} / ${(limit / 1024).toFixed(0)} KiB`;
  }
  return `${used.toLocaleString("en-US")} / ${limit.toLocaleString("en-US")}`;
}

export function formatBudgetUnitName(cli: CliKind): string {
  if (cli === "claude") {
    return "字符";
  }
  if (cli === "codex") {
    return "tokens";
  }
  return "KiB";
}

export function formatTargetUnitEstimate(
  budget: Pick<BudgetCheck, "target_cli" | "effective_value">
): string {
  if (budget.target_cli === "codex") {
    return `约 ${budget.effective_value.toLocaleString("en-US")} tokens`;
  }
  if (budget.target_cli === "claude") {
    return `约 ${budget.effective_value.toLocaleString("en-US")} 字符`;
  }
  return `约 ${(budget.effective_value / 1024).toFixed(1)} KiB`;
}

export function formatTargetBudgetRatio(
  budget: Pick<BudgetCheck, "target_cli" | "effective_value" | "hard_limit"> | null | undefined
): string {
  if (
    !budget ||
    typeof budget !== "object" ||
    typeof budget.effective_value !== "number" ||
    !Number.isFinite(budget.effective_value) ||
    typeof budget.hard_limit !== "number" ||
    !Number.isFinite(budget.hard_limit)
  ) {
    return "预算待计算";
  }
  if (budget.target_cli === "agy") {
    return `约 ${(budget.effective_value / 1024).toFixed(1)} / ${(
      budget.hard_limit / 1024
    ).toFixed(0)} KiB`;
  }
  const unit = formatBudgetUnitName(budget.target_cli);
  return `约 ${budget.effective_value.toLocaleString(
    "en-US"
  )} / ${budget.hard_limit.toLocaleString("en-US")} ${unit}`;
}

export function resolveBatchCombinedBudget(batch: BatchRecord): BudgetCheck {
  const b = (batch as { combined_budget?: unknown }).combined_budget;
  if (
    b &&
    typeof b === "object" &&
    !Array.isArray(b) &&
    typeof (b as BudgetCheck).effective_value === "number" &&
    Number.isFinite((b as BudgetCheck).effective_value) &&
    typeof (b as BudgetCheck).hard_limit === "number" &&
    Number.isFinite((b as BudgetCheck).hard_limit) &&
    typeof (b as BudgetCheck).target_cli === "string"
  ) {
    return b as BudgetCheck;
  }
  const items = Array.isArray(batch.items) ? batch.items : [];
  const rendered = items
    .map((it) => (it && typeof it.rendered_text === "string" ? it.rendered_text : ""))
    .filter(Boolean)
    .join("\n\n");
  return measureTextBudget(batch.target_cli, rendered);
}

export function findBatchById(
  state: HubState,
  batchId: string
): BatchRecord | undefined {
  if (!batchId) {
    return undefined;
  }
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

export function shouldMarkMissingUnconfirmedOnReverify(
  batch: BatchRecord | undefined
): boolean {
  if (!batch) {
    return false;
  }
  const items = Array.isArray(batch.items) ? batch.items : [];
  const hasVerifying =
    batch.status === "verifying" ||
    items.some((it) => it && it.item_status === "verifying");
  if (hasVerifying) {
    return false;
  }
  return (
    batch.status === "unconfirmed" ||
    items.some((it) => it && it.item_status === "unconfirmed")
  );
}

export function computeDistinguishingShortIds(
  sessions: readonly { session_key: string; session_id: string }[]
): Map<string, string> {
  const out = new Map<string, string>();
  if (sessions.length <= 1) {
    for (const s of sessions) {
      out.set(s.session_key, (s.session_id || s.session_key).slice(0, 8));
    }
    return out;
  }

  const raws = sessions.map((s) => s.session_id || s.session_key);
  const trySlices = (picker: (raw: string) => string): boolean => {
    const candidate = new Map<string, string>();
    const seen = new Set<string>();
    for (let i = 0; i < sessions.length; i++) {
      const val = picker(raws[i]);
      if (!val || seen.has(val)) {
        return false;
      }
      seen.add(val);
      candidate.set(sessions[i].session_key, val);
    }
    for (const [k, v] of candidate.entries()) {
      out.set(k, v);
    }
    return true;
  };

  if (trySlices((raw) => raw.slice(0, 8))) {
    return out;
  }
  if (trySlices((raw) => (raw.length > 8 ? raw.slice(-8) : raw))) {
    return out;
  }

  let lcp = 0;
  const minLen = Math.min(...raws.map((r) => r.length));
  while (lcp < minLen && raws.every((r) => r[lcp] === raws[0][lcp])) {
    lcp++;
  }
  if (
    trySlices((raw) => {
      const start = Math.max(0, Math.min(lcp, Math.max(0, raw.length - 8)));
      return raw.slice(start, start + 8);
    })
  ) {
    return out;
  }

  const maxLen = Math.max(...raws.map((r) => r.length));
  for (const width of [12, 16, maxLen]) {
    if (trySlices((raw) => (raw.length > width ? raw.slice(-width) : raw))) {
      return out;
    }
  }

  for (const s of sessions) {
    out.set(s.session_key, s.session_key);
  }
  return out;
}

const GENERIC_SESSION_LABELS = new Set<string>([
  "",
  "Claude 会话",
  "Codex 会话",
  "agy 会话",
  "claude 对话",
  "codex 对话",
  "agy 对话",
  "Claude 对话",
  "Codex 对话",
  "新对话",
  "终端",
]);

const WRAPPER_TAG_RE =
  /<\s*(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|hook_additional_context|hook-output|additional-context|SYSTEM_MESSAGE|SYSTEM_SDK|ADDITIONAL_METADATA|CONTEXT_SUMMARY|environment_context|permissions instructions|user_instructions|collaboration_mode|AGENTS\.md|task-notification)(?=[\s>/])[^>]*?(?:\/>|>[\s\S]*?<\s*\/\s*\1\s*>)/gi;

const WRAPPER_PREAMBLE_RES: RegExp[] = [
  /^\s*Hard\s+rule\s*:\s*never\s+invoke\s+Claude\s+Code\b(?:(?![.!?](?:\s|$)).)*(?:[.!?](?:\s+|$)|$)/i,
  /^\s*Act\s+as\s+an\s+autonomous\b[\s\S]*?return\s+one\s+verified\s+final\s+report\.?(?:\s+|$)/i,
  /^\s*Act\s+as\s+an\s+independent\s+read-only\s+reviewer\.\s*Inspect\s+files\s+and\s+outputs\s+without\s+modifying\s+repository\s+code\.?(?:\s+|$)/i,
  /^\s*Read\s+and\s+execute\s+the\s+full\s+brief\s+in\s+(?:"[^"]+"|'[^']+')(?:\.\s*(?:Follow\s+every\s+requirement\s+and\s+standing\s+rule\s+in\s+that\s+file\.?)?)?(?:\s+|$)/i,
  /^\s*Read\s+and\s+execute\s+the\s+full\s+brief\s+in\s+[^\r\n]+?\.\s*Follow\s+every\s+requirement\s+and\s+standing\s+rule\s+in\s+that\s+file\.?(?:\s+|$)/i,
];

const LEAKED_WRAPPER_PREFIX_RE =
  /^(?:<local-command-|<command-|<system-reminder|<hook_additional_context|<hook-output|<additional-context|<SYSTEM_MESSAGE|<SYSTEM_SDK|<ADDITIONAL_METADATA|<CONTEXT_SUMMARY|<environment_context|<permissions instructions|<user_instructions|<collaboration_mode|<AGENTS\.md|<task-notification|#\s*agents\.md\s+instructions|\[loa-ref v1\s|\[引用资料 · 来自会话\s|\[独立审查题目 · 来自会话\s|hard\s+rule\s*:\s*never\s+invoke\s+claude\s+code\b|act\s+as\s+an\s+autonomous\b[\s\S]*(?:return\s+one\s+verified\s+final\s+report|…$)|act\s+as\s+an\s+independent\s+read-only\s+reviewer\b|read\s+and\s+execute\s+the\s+full\s+brief\s+in\s+)/i;

function isGenericDisplayLabel(
  label: string | null | undefined,
  sessionId?: string | null
): boolean {
  if (typeof label !== "string") {
    return true;
  }
  const clean = label.trim();
  if (!clean || GENERIC_SESSION_LABELS.has(clean)) {
    return true;
  }
  if (/^term_[0-9a-f]+$/i.test(clean)) {
    return true;
  }
  if (typeof sessionId === "string" && sessionId.trim()) {
    if (clean === sessionId.trim().slice(0, 8)) {
      return true;
    }
  }
  return false;
}

function stripWrapperPreambles(raw: string | null | undefined): string {
  if (typeof raw !== "string") {
    return "";
  }
  let cleaned = raw.trim();
  if (!cleaned) {
    return "";
  }
  for (let i = 0; i < 8; i++) {
    const prev = cleaned;
    cleaned = cleaned.replace(WRAPPER_TAG_RE, "").trim();
    for (const re of WRAPPER_PREAMBLE_RES) {
      cleaned = cleaned.replace(re, "").trim();
    }
    if (!cleaned || cleaned === prev) {
      break;
    }
  }
  return cleaned.replace(/\s+/g, " ").trim();
}

function isLeakedWrapperTitle(label: string | null | undefined): boolean {
  if (typeof label !== "string") {
    return false;
  }
  const clean = label.trim();
  if (!clean) {
    return false;
  }
  if (LEAKED_WRAPPER_PREFIX_RE.test(clean)) {
    return true;
  }
  return stripWrapperPreambles(clean).length === 0;
}

function resolveLinkedTaskTitle(
  sess: Pick<SessionRecord, "session_key" | "task_id">,
  tasks?: Record<string, TaskRecord> | null
): string | null {
  if (!tasks || typeof tasks !== "object") {
    return null;
  }
  const acceptTitle = (raw: unknown): string | null => {
    if (typeof raw !== "string") {
      return null;
    }
    const clean = raw.replace(/\s+/g, " ").trim();
    if (!clean || isLeakedWrapperTitle(clean) || isGenericDisplayLabel(clean)) {
      return null;
    }
    return clean;
  };
  const linkedTid = typeof sess.task_id === "string" ? sess.task_id.trim() : "";
  if (linkedTid && tasks[linkedTid]) {
    const direct = acceptTitle(tasks[linkedTid]?.title);
    if (direct) {
      return direct;
    }
  }
  const skey = typeof sess.session_key === "string" ? sess.session_key.trim() : "";
  if (!skey) {
    return null;
  }
  let bestTitle: string | null = null;
  let bestTs = "";
  for (const trec of Object.values(tasks)) {
    if (!trec || trec.session_key !== skey) {
      continue;
    }
    const cand = acceptTitle(trec.title);
    if (!cand) {
      continue;
    }
    const ts = String(trec.updated_at || trec.created_at || "");
    if (!bestTitle || ts >= bestTs) {
      bestTitle = cand;
      bestTs = ts;
    }
  }
  return bestTitle;
}

export function resolveSessionDisplayLabel(
  sess:
    | Pick<
        SessionRecord,
        | "session_key"
        | "session_id"
        | "cli"
        | "label"
        | "user_label"
        | "native_title"
        | "first_prompt_title"
        | "task_id"
      >
    | null
    | undefined,
  tasks?: Record<string, TaskRecord> | null
): string {
  if (!sess) {
    return "";
  }
  for (const raw of [sess.user_label, sess.native_title]) {
    if (typeof raw === "string") {
      const clean = raw.trim();
      if (clean) {
        return clean;
      }
    }
  }
  if (typeof sess.first_prompt_title === "string") {
    const strippedPrompt = stripWrapperPreambles(sess.first_prompt_title);
    if (
      strippedPrompt &&
      !isLeakedWrapperTitle(strippedPrompt) &&
      !isGenericDisplayLabel(strippedPrompt, sess.session_id)
    ) {
      return strippedPrompt;
    }
  }
  const linkedTaskTitle = resolveLinkedTaskTitle(sess, tasks);
  if (linkedTaskTitle) {
    return linkedTaskTitle;
  }
  if (
    typeof sess.label === "string" &&
    sess.label.trim() &&
    !isLeakedWrapperTitle(sess.label)
  ) {
    return sess.label.trim();
  }
  const skey =
    typeof sess.session_key === "string" ? sess.session_key.trim() : "";
  if (skey) {
    return skey;
  }
  return `${getCliVisual(sess.cli).label} 会话`;
}

export function resolveTargetTerminalBackend(
  state: HubState,
  targetKey: string | null | undefined,
  explicitTermId?: string | null
): TerminalBackendKind {
  const candidates: string[] = [];
  if (typeof explicitTermId === "string" && explicitTermId.trim()) {
    candidates.push(explicitTermId.trim());
  }
  if (typeof targetKey === "string") {
    const cleanKey = targetKey.trim();
    if (cleanKey.startsWith("term:")) {
      const tid = cleanKey.slice(5).trim();
      if (tid) {
        candidates.push(tid);
      }
    } else if (cleanKey) {
      const sess = state.sessions[cleanKey];
      if (sess?.term_id) {
        candidates.push(sess.term_id);
      }
      if (sess?.reopen_term_id) {
        candidates.push(sess.reopen_term_id);
      }
    }
  }
  for (const tid of candidates) {
    const term = state.terminals[tid];
    if (term && !term.closed) {
      return term.backend === "windowsTerminal" ? "windowsTerminal" : "vscode";
    }
  }
  for (const tid of candidates) {
    const term = state.terminals[tid];
    if (term?.backend === "windowsTerminal") {
      return "windowsTerminal";
    }
  }
  return "vscode";
}

export function computeSessionShortIdsByKey(
  sessions: Record<string, SessionRecord>,
  tasks?: Record<string, TaskRecord> | null
): Map<string, string> {
  const all = Object.values(sessions).filter((s): s is SessionRecord => Boolean(s));
  const out = new Map<string, string>();
  const labelGroups = new Map<string, SessionRecord[]>();
  const prefixGroups = new Map<string, SessionRecord[]>();

  for (const s of all) {
    const cleanLabel = resolveSessionDisplayLabel(s, tasks);
    const lGroup = labelGroups.get(cleanLabel) ?? [];
    lGroup.push(s);
    labelGroups.set(cleanLabel, lGroup);

    if (cleanLabel.length >= 8) {
      const pfx = cleanLabel.slice(0, 8);
      const pGroup = prefixGroups.get(pfx) ?? [];
      pGroup.push(s);
      prefixGroups.set(pfx, pGroup);
    }
  }

  for (const group of labelGroups.values()) {
    if (group.length > 1) {
      const sub = computeDistinguishingShortIds(group);
      for (const [k, v] of sub.entries()) {
        out.set(k, v);
      }
    }
  }
  for (const group of prefixGroups.values()) {
    if (group.length > 1) {
      const sub = computeDistinguishingShortIds(group);
      for (const [k, v] of sub.entries()) {
        if (!out.has(k)) {
          out.set(k, v);
        }
      }
    }
  }
  return out;
}

export function formatTargetBudgetWithLimit(
  cli: CliKind,
  effectiveValue?: number | null
): string {
  const hasVal =
    effectiveValue !== null &&
    effectiveValue !== undefined &&
    Number.isFinite(effectiveValue);
  if (cli === "codex") {
    return hasVal
      ? `约 ${effectiveValue!.toLocaleString("en-US")} / 10,000 tokens`
      : "上限 10,000 tokens";
  }
  if (cli === "claude") {
    return hasVal
      ? `约 ${effectiveValue!.toLocaleString("en-US")} / 10,000 字符`
      : "上限 10,000 字符";
  }
  return hasVal
    ? `约 ${(effectiveValue! / 1024).toFixed(1)} / 48 KiB（建议 ≤ 40 KiB）`
    : "上限 48 KiB（建议 ≤ 40 KiB）";
}

export function measureTextBudget(targetCli: CliKind, text: string): BudgetCheck {
  const safeText = typeof text === "string" ? text : "";
  let unit: BudgetCheck["unit"];
  let rawValue: number;
  let wrapperOverhead = 0;
  let softLimit: number;
  let hardLimit: number;
  let limitText: string;
  let summaryText: string;

  if (targetCli === "claude") {
    unit = "chars";
    let codePointCount = 0;
    for (const _ch of safeText) {
      codePointCount++;
    }
    rawValue = codePointCount;
    softLimit = 8500;
    hardLimit = 10000;
    limitText = "Claude 上限 10,000 字符";
    summaryText = `约 ${rawValue.toLocaleString("en-US")} 字符 · ${limitText}`;
  } else if (targetCli === "codex") {
    unit = "tokens";
    let ascii = 0;
    let total = 0;
    for (const ch of safeText) {
      total++;
      const cp = ch.codePointAt(0) ?? 0;
      if (cp < 128) {
        ascii++;
      }
    }
    const nonAscii = total - ascii;
    rawValue = Math.ceil(ascii / 4) + nonAscii;
    softLimit = 8500;
    hardLimit = 10000;
    limitText = "Codex 上限 10,000 tokens";
    summaryText = `约 ${rawValue.toLocaleString("en-US")} tokens · ${limitText}`;
  } else {
    unit = "bytes";
    rawValue = new TextEncoder().encode(safeText).length;
    wrapperOverhead = 245;
    softLimit = 40 * 1024;
    hardLimit = 48 * 1024;
    limitText = "agy 上限 48 KiB（建议 ≤ 40 KiB）";
    const effective = rawValue + wrapperOverhead;
    summaryText = `约 ${(effective / 1024).toFixed(1)} KiB（${effective.toLocaleString(
      "en-US"
    )} B，含 ${wrapperOverhead} B 包装） · ${limitText}`;
  }

  const effectiveValue = rawValue + wrapperOverhead;
  const overBudget = effectiveValue > hardLimit;
  const softWarning = effectiveValue > softLimit;
  const status: BudgetCheck["status"] = overBudget
    ? "over_budget"
    : softWarning
    ? "near_limit"
    : "ok";

  return {
    target_cli: targetCli,
    unit,
    raw_value: rawValue,
    wrapper_overhead: wrapperOverhead,
    effective_value: effectiveValue,
    soft_limit: softLimit,
    hard_limit: hardLimit,
    status,
    soft_warning: softWarning,
    over_budget: overBudget,
    summary_text: summaryText,
    limit_text: limitText,
  };
}

export function formatUpgradeableOriginLabel(
  modes: readonly PackingMode[] | undefined
): string {
  const modeSet = new Set(modes ?? []);
  const hasIndex = modeSet.has("index_only");
  const hasReview = modeSet.has("independent_review");
  if (hasIndex && hasReview) {
    return "给过目录和提问";
  }
  if (hasReview) {
    return "只给过提问";
  }
  return "只给过目录";
}

export function reconcileTargetKey(
  state: HubState,
  targetKey: string | null | undefined
): string | null {
  if (!targetKey) {
    return null;
  }
  if (targetKey.startsWith("term:")) {
    const tid = targetKey.slice(5);
    const migrated = state.terminals[tid]?.session_key;
    if (migrated) {
      return migrated;
    }
  }
  return targetKey;
}

export function formatClockHHMM(isoStr: string | null | undefined): string {
  if (!isoStr) {
    return "--:--";
  }
  const ms = Date.parse(isoStr);
  if (Number.isNaN(ms)) {
    return "--:--";
  }
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function formatMonthDay(isoStr: string | null | undefined): string {
  if (!isoStr) {
    return "";
  }
  const ms = Date.parse(isoStr);
  if (Number.isNaN(ms)) {
    return "";
  }
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mm}-${dd}`;
}

function formatElapsedMsCn(tsMs: number, nowMs: number = Date.now()): string {
  if (Number.isNaN(tsMs)) {
    return "";
  }
  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (diffSec < 60) {
    return `${diffSec} 秒`;
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin} 分钟`;
  }
  const diffHr = Math.floor(diffMin / 60);
  return `${diffHr} 小时`;
}

export function formatElapsedCn(
  isoStr: string | null | undefined,
  nowMs: number = Date.now()
): string {
  if (!isoStr) {
    return "";
  }
  return formatElapsedMsCn(Date.parse(isoStr), nowMs);
}

/**
 * Compute running session liveness timestamp in ms as max(last_event_at, transcript_mtime_ms).
 */
export function computeRunningLivenessMs(
  lastEventAt: string | null | undefined,
  transcriptMtimeMs?: number | null
): number {
  const lastTs = lastEventAt ? Date.parse(lastEventAt) : NaN;
  const hasLast = Number.isFinite(lastTs);
  const hasMtime =
    typeof transcriptMtimeMs === "number" &&
    Number.isFinite(transcriptMtimeMs) &&
    transcriptMtimeMs > 0;
  if (hasLast && hasMtime) {
    return Math.max(lastTs, transcriptMtimeMs);
  }
  if (hasLast) {
    return lastTs;
  }
  if (hasMtime) {
    return transcriptMtimeMs;
  }
  return NaN;
}

export function formatPromptAgeCn(
  isoStr: string | null | undefined,
  nowMs: number = Date.now()
): string {
  if (!isoStr) {
    return "";
  }
  const ts = Date.parse(isoStr);
  if (Number.isNaN(ts)) {
    return "";
  }
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) {
    return "刚刚";
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin} 分钟前`;
  }
  const nowD = new Date(nowMs);
  const startOfToday = new Date(
    nowD.getFullYear(),
    nowD.getMonth(),
    nowD.getDate()
  ).getTime();
  const startOfYesterday = new Date(
    nowD.getFullYear(),
    nowD.getMonth(),
    nowD.getDate() - 1
  ).getTime();
  if (ts >= startOfToday) {
    const hrs = Math.max(1, Math.floor(diffMin / 60));
    return `${hrs} 小时前`;
  }
  if (ts >= startOfYesterday) {
    return "昨天";
  }
  return formatMonthDay(isoStr);
}

export type SessionDisplayKind =
  | "running"
  | "waiting_for_approval"
  | "your_turn"
  | "idle"
  | "unknown"
  | "hook_untrusted"
  | "unbound"
  | "pending_first_turn"
  | "closed";

export interface SessionStatusDisplay {
  kind: SessionDisplayKind;
  label: string;
  shortLabel: string;
  detailLabel: string;
  tone: "normal" | "info" | "warning" | "muted";
  showBlueDot: boolean;
  showApprovalChip: boolean;
  isUnbound: boolean;
  canBind: boolean;
  isDimmed: boolean;
}

export function computeSessionStatusDisplay(
  session: SessionRecord,
  options?: {
    terminal?: TerminalRecord | null;
    nowMs?: number;
    untrustedOverride?: boolean;
    transcriptMtimeMs?: number | null;
  }
): SessionStatusDisplay {
  const nowMs = options?.nowMs ?? Date.now();
  const terminal = options?.terminal ?? null;

  if (session.closed || session.status === "closed" || terminal?.closed) {
    return {
      kind: "closed",
      label: "终端已关闭 · 可作来源",
      shortLabel: "终端已关闭 · 可作来源",
      detailLabel: "终端已关闭 · 可作来源",
      tone: "muted",
      showBlueDot: false,
      showApprovalChip: false,
      isUnbound: false,
      canBind: false,
      isDimmed: true,
    };
  }

  if (options?.untrustedOverride || session.status === "hook_untrusted") {
    return {
      kind: "hook_untrusted",
      label: "钩子未信任 · 在这个终端运行 /hooks",
      shortLabel: "钩子未信任 · 在这个终端运行 /hooks",
      detailLabel: "钩子未信任 · 在这个终端运行 /hooks",
      tone: "warning",
      showBlueDot: false,
      showApprovalChip: false,
      isUnbound: session.binding_state === "unbound" || !session.term_id,
      canBind: session.binding_state === "unbound" || !session.term_id,
      isDimmed: false,
    };
  }

  const pendingReopenActive = Boolean(
    terminal &&
      !terminal.closed &&
      terminal.created_by_hub &&
      terminal.binding_state === "pending_reopen" &&
      terminal.reopen_state === "pending" &&
      terminal.expected_session_key === session.session_key
  );
  const isUnbound =
    !pendingReopenActive &&
    (session.binding_state === "unbound" || !session.term_id);

  if (
    session.cli !== "agy" &&
    (session.approval_pending || session.status === "waiting_for_approval")
  ) {
    const elapsed = formatElapsedCn(session.approval_since, nowMs);
    const label = isUnbound ? "等待审批 · 未绑定" : "等待审批";
    const detail = elapsed
      ? `${label} · ${elapsed}`
      : session.approval_summary || label;
    return {
      kind: "waiting_for_approval",
      label,
      shortLabel: "等待审批",
      detailLabel: detail,
      tone: "warning",
      showBlueDot: false,
      showApprovalChip: true,
      isUnbound,
      canBind: isUnbound,
      isDimmed: false,
    };
  }

  const canShowBlueDot =
    !isUnbound &&
    !session.parent_session_key &&
    (session.unseen_reply || session.status === "your_turn");
  if (canShowBlueDot) {
    return {
      kind: "your_turn",
      label: "轮到你 · 回复完未看",
      shortLabel: "轮到你",
      detailLabel: "轮到你 · 回复完未看",
      tone: "info",
      showBlueDot: true,
      showApprovalChip: false,
      isUnbound: false,
      canBind: false,
      isDimmed: false,
    };
  }

  if (isUnbound) {
    const detail =
      session.cli === "codex"
        ? "未绑定 · 共用后台，认不出终端"
        : "未绑定";
    return {
      kind: "unbound",
      label: detail,
      shortLabel: "未绑定",
      detailLabel: detail,
      tone: "warning",
      showBlueDot: false,
      showApprovalChip: false,
      isUnbound: true,
      canBind: true,
      isDimmed: false,
    };
  }

  if (session.status === "running") {
    const livenessMs = computeRunningLivenessMs(
      session.last_event_at,
      options?.transcriptMtimeMs
    );
    const elapsedMs = Number.isNaN(livenessMs)
      ? Infinity
      : Math.max(0, nowMs - livenessMs);
    if (elapsedMs >= SILENCE_UNKNOWN_THRESHOLD_MS) {
      const mins = Number.isFinite(elapsedMs)
        ? Math.max(5, Math.floor(elapsedMs / 60000))
        : 5;
      const text = `状态未知 · ${mins} 分钟无事件`;
      return {
        kind: "unknown",
        label: text,
        shortLabel: text,
        detailLabel: text,
        tone: "warning",
        showBlueDot: false,
        showApprovalChip: false,
        isUnbound: false,
        canBind: false,
        isDimmed: false,
      };
    }

    if (session.cli === "agy") {
      const ago = formatElapsedMsCn(livenessMs, nowMs);
      const detail = ago
        ? `运行中 · 审批未知 · 最近事件 ${ago}前`
        : "运行中 · 审批未知";
      return {
        kind: "running",
        label: "运行中 · 审批未知",
        shortLabel: "运行中 · 审批未知",
        detailLabel: detail,
        tone: "normal",
        showBlueDot: false,
        showApprovalChip: false,
        isUnbound: false,
        canBind: false,
        isDimmed: false,
      };
    }

    const turnNum = Math.max(
      1,
      session.active_turn_number ?? session.turn_count ?? 1
    );
    const label = `运行中 · 第 ${turnNum} 轮`;
    return {
      kind: "running",
      label,
      shortLabel: label,
      detailLabel: label,
      tone: "normal",
      showBlueDot: false,
      showApprovalChip: false,
      isUnbound: false,
      canBind: false,
      isDimmed: false,
    };
  }

  if (session.status === "unknown") {
    const lastTs = session.last_event_at ? Date.parse(session.last_event_at) : NaN;
    const mins = Number.isNaN(lastTs)
      ? 5
      : Math.max(1, Math.floor(Math.max(0, nowMs - lastTs) / 60000));
    const text = `状态未知 · ${mins} 分钟无事件`;
    return {
      kind: "unknown",
      label: text,
      shortLabel: text,
      detailLabel: text,
      tone: "warning",
      showBlueDot: false,
      showApprovalChip: false,
      isUnbound: false,
      canBind: false,
      isDimmed: false,
    };
  }

  return {
    kind: "idle",
    label: "空闲",
    shortLabel: "空闲",
    detailLabel: "空闲",
    tone: "muted",
    showBlueDot: false,
    showApprovalChip: false,
    isUnbound: false,
    canBind: false,
    isDimmed: false,
  };
}

export interface PendingItemModel {
  sessionKey: string;
  cli: CliKind;
  label: string;
  kind: "waiting_for_approval" | "your_turn";
  isBound: boolean;
  termId: string | null;
  quickPickLabel: string;
  quickPickDescription: string;
  detail?: string;
  sinceIso: string | null;
}

export interface PendingSummary {
  totalCount: number;
  approvalsCount: number;
  yourTurnCount: number;
  badgeTooltip: string;
  items: PendingItemModel[];
}

export function isSessionBoundToLiveTerminal(
  state: HubState,
  sess: SessionRecord | null | undefined
): boolean {
  if (!sess || sess.closed || sess.status === "closed") {
    return false;
  }
  if (sess.binding_state !== "locked" || !sess.term_id) {
    return false;
  }
  const boundTerm = state.terminals[sess.term_id];
  return Boolean(boundTerm && !boundTerm.closed);
}

export function isSessionTaskLinked(
  state: HubState,
  sessionKey: string,
  sess?: SessionRecord | null
): boolean {
  const resolved = sess ?? state.sessions[sessionKey];
  if (typeof resolved?.task_id === "string" && resolved.task_id.trim()) {
    return true;
  }
  const tasks = state.tasks;
  if (!tasks) {
    return false;
  }
  for (const task of Object.values(tasks)) {
    if (!task || isNoteTaskCli(task.cli)) {
      continue;
    }
    if (task.session_key && task.session_key === sessionKey) {
      return true;
    }
    if (
      resolved &&
      task.cli === resolved.cli &&
      task.native_session_id &&
      task.native_session_id === resolved.session_id
    ) {
      return true;
    }
  }
  return false;
}

export function isTaskOrphanSession(
  state: HubState,
  sess: SessionRecord | null | undefined
): boolean {
  if (!sess || !sess.session_key) {
    return false;
  }
  if (!isSessionTaskLinked(state, sess.session_key, sess)) {
    return false;
  }
  return !isSessionBoundToLiveTerminal(state, sess);
}

export function findRunningTaskForSession(
  state: HubState,
  sessionKey: string
): TaskRecord | null {
  if (!sessionKey || !state.tasks) {
    return null;
  }
  const sess = state.sessions[sessionKey];
  const normalizeHome = (val: string | null | undefined): string =>
    typeof val === "string" ? val.trim().replace(/\\/g, "/").toLowerCase() : "";
  const sessHome = normalizeHome(sess?.cli_home);

  for (const task of Object.values(state.tasks)) {
    if (!task || isNoteTaskCli(task.cli)) {
      continue;
    }
    if (task.status !== "running" && task.status !== "waiting_approval") {
      continue;
    }
    if (task.session_key && task.session_key === sessionKey) {
      return task;
    }
    if (sess) {
      if (sess.task_id && sess.task_id === task.task_id) {
        return task;
      }
      if (
        task.cli === sess.cli &&
        task.native_session_id &&
        task.native_session_id === sess.session_id
      ) {
        const taskHome = normalizeHome(task.cli_home);
        if (taskHome && sessHome && taskHome !== sessHome) {
          continue;
        }
        return task;
      }
    }
  }
  return null;
}

export function computePendingSummary(
  state: HubState,
  nowMs: number = Date.now()
): PendingSummary {
  const approvals: PendingItemModel[] = [];
  const yourTurns: PendingItemModel[] = [];

  for (const sess of Object.values(state.sessions)) {
    if (!sess || sess.closed || sess.status === "closed") {
      continue;
    }
    if (isTaskOrphanSession(state, sess)) {
      continue;
    }
    const boundTerm = sess.term_id ? state.terminals[sess.term_id] : undefined;
    const pendingReopenTerm = resolveLivePendingReopenTerminal(state, sess);
    const isBound =
      (sess.binding_state === "locked" &&
        Boolean(sess.term_id) &&
        !boundTerm?.closed) ||
      pendingReopenTerm !== null;
    const effectiveTermId =
      sess.binding_state === "locked" && sess.term_id && !boundTerm?.closed
        ? sess.term_id
        : pendingReopenTerm?.term_id ?? null;

    if (
      sess.cli !== "agy" &&
      (sess.approval_pending || sess.status === "waiting_for_approval")
    ) {
      const displayLabel = resolveSessionDisplayLabel(sess, state.tasks);
      const elapsed = formatElapsedCn(sess.approval_since, nowMs);
      const quickPickLabel = isBound
        ? displayLabel
        : `${displayLabel} · 等待审批 · 未绑定`;
      const quickPickDescription = isBound
        ? elapsed
          ? `$(warning) 等待审批 · ${elapsed}`
          : "$(warning) 等待审批"
        : "$(warning) 未绑定 · 点击绑定终端";
      approvals.push({
        sessionKey: sess.session_key,
        cli: sess.cli,
        label: displayLabel,
        kind: "waiting_for_approval",
        isBound,
        termId: effectiveTermId,
        quickPickLabel,
        quickPickDescription,
        detail: sess.approval_summary ?? undefined,
        sinceIso: sess.approval_since,
      });
      continue;
    }

    if (
      (sess.unseen_reply || sess.status === "your_turn") &&
      isLiveLoaInteractiveSession(state, sess)
    ) {
      const displayLabel = resolveSessionDisplayLabel(sess, state.tasks);
      yourTurns.push({
        sessionKey: sess.session_key,
        cli: sess.cli,
        label: displayLabel,
        kind: "your_turn",
        isBound,
        termId: effectiveTermId,
        quickPickLabel: displayLabel,
        quickPickDescription: "等你回复",
        sinceIso: sess.last_event_at,
      });
    }
  }

  approvals.sort((a, b) => a.label.localeCompare(b.label, "zh-CN"));
  yourTurns.sort((a, b) => a.label.localeCompare(b.label, "zh-CN"));

  const items = [...approvals, ...yourTurns];
  const approvalsCount = approvals.length;
  const yourTurnCount = yourTurns.length;
  const totalCount = approvalsCount + yourTurnCount;

  return {
    totalCount,
    approvalsCount,
    yourTurnCount,
    badgeTooltip: `待处理 ${totalCount}：等待审批 ${approvalsCount}、轮到你 ${yourTurnCount}`,
    items,
  };
}

export interface SourceRelativeStats {
  stagedTurns: number[];
  stagedCount: number;
  incrementalTurns: number[];
  newCount: number;
  upgradeableTurns: number[];
  upgradeableCount: number;
  deliveredFullTurns: number[];
  classification: TurnClassification;
  badgeText: string;
}

export function classifyTurnsFromState(
  state: HubState,
  sourceKey: string,
  targetKey: string | null,
  totalTurns: number,
  options?: { excludeItemId?: string | null }
): TurnClassification {
  const avail: number[] = [];
  for (let i = 1; i <= totalTurns; i++) {
    avail.push(i);
  }
  const stagedSet = new Set<number>();
  const verifyingSet = new Set<number>();
  const unconfirmedSet = new Set<number>();

  if (targetKey) {
    const candidateBatches: BatchRecord[] = [];
    const active = state.batches[targetKey];
    if (active) {
      candidateBatches.push(active);
    }
    for (const pb of Object.values(state.pending_receipts)) {
      if (pb && pb.target_key === targetKey) {
        candidateBatches.push(pb);
      }
    }
    for (const batch of candidateBatches) {
      for (const item of batch.items ?? []) {
        if (!item || item.source_key !== sourceKey) {
          continue;
        }
        if (options?.excludeItemId && item.item_id === options.excludeItemId) {
          continue;
        }
        if (
          item.item_status === "staged" ||
          item.item_status === "verifying" ||
          item.item_status === "unconfirmed"
        ) {
          for (const t of Array.isArray(item.turns) ? item.turns : []) {
            if (item.item_status === "staged") {
              stagedSet.add(t);
            } else if (item.item_status === "verifying") {
              verifyingSet.add(t);
            } else {
              unconfirmedSet.add(t);
            }
          }
        }
      }
    }
  }

  const inFlightAll = new Set<number>([
    ...stagedSet,
    ...verifyingSet,
    ...unconfirmedSet,
  ]);
  const targetLedger = targetKey
    ? state.ledger?.[sourceKey]?.[targetKey] ?? {}
    : {};

  // Invalidate delivered ledger entries from the first turn where active fingerprints disagree or end.
  let divergenceTurn = Infinity;
  const srcSess = state.sessions[sourceKey];
  if (srcSess && Array.isArray(srcSess.turn_fingerprints)) {
    const fps = srcSess.turn_fingerprints;
    const srcTurnCount = Math.max(0, srcSess.turn_count || 0);
    for (const [turnKey, entry] of Object.entries(targetLedger)) {
      if (!entry) {
        continue;
      }
      const tNum = Number(turnKey);
      if (!Number.isInteger(tNum) || tNum < 1) {
        continue;
      }
      if (tNum > srcTurnCount) {
        divergenceTurn = Math.min(divergenceTurn, tNum);
        continue;
      }
      const fp = entry.source_turn_fp;
      if (typeof fp === "string" && fp.length > 0) {
        const activeFp = fps[tNum - 1];
        if (typeof activeFp === "string" && activeFp !== fp) {
          divergenceTurn = Math.min(divergenceTurn, tNum);
        } else if (activeFp === undefined && fps.length > 0) {
          divergenceTurn = Math.min(divergenceTurn, tNum);
        }
      }
    }
  }

  const incremental: number[] = [];
  const upgradeable: number[] = [];
  const deliveredFull: number[] = [];
  const upgradeableDetails: TurnClassification["upgradeable_details"] = {};
  const deliveredFullDetails: TurnClassification["delivered_full_details"] = {};

  for (const turn of avail) {
    const entry = turn < divergenceTurn ? targetLedger[String(turn)] : undefined;
    const modes = entry?.modes ?? [];
    if (entry && modes.includes("full_qa")) {
      deliveredFull.push(turn);
      deliveredFullDetails[String(turn)] = {
        possibly_compacted: Boolean(entry.possibly_compacted),
        compacted_at: entry.compacted_at ?? null,
        last_delivered_at: entry.last_delivered_at ?? null,
        latest_mode: entry.latest_mode ?? null,
      };
      continue;
    }
    if (inFlightAll.has(turn)) {
      continue;
    }
    if (!entry || modes.length === 0) {
      incremental.push(turn);
    } else {
      upgradeable.push(turn);
      upgradeableDetails[String(turn)] = {
        modes: [...modes],
        last_delivered_at: entry.last_delivered_at ?? null,
        latest_mode: entry.latest_mode ?? null,
      };
    }
  }

  return {
    incremental,
    upgradeable,
    delivered_full: deliveredFull,
    in_flight: {
      staged: Array.from(stagedSet).sort((a, b) => a - b),
      verifying: Array.from(verifyingSet).sort((a, b) => a - b),
      unconfirmed: Array.from(unconfirmedSet).sort((a, b) => a - b),
    },
    upgradeable_details: upgradeableDetails,
    delivered_full_details: deliveredFullDetails,
  };
}

export function computeSourceRelativeStats(
  state: HubState,
  source: SessionRecord,
  targetKey: string | null
): SourceRelativeStats {
  const classification = classifyTurnsFromState(
    state,
    source.session_key,
    targetKey,
    Math.max(0, source.turn_count || 0)
  );
  const stagedTurns = classification.in_flight.staged;
  const stagedCount = stagedTurns.length;
  const newCount = classification.incremental.length;
  const upgradeableCount = classification.upgradeable.length;

  let badgeText = "";
  if (stagedCount > 0 && newCount > 0) {
    badgeText = `待附 ${stagedCount} · 新增 ${newCount}`;
  } else if (stagedCount > 0) {
    badgeText = `待附 ${stagedCount}`;
  } else if (newCount > 0) {
    badgeText = `新增 ${newCount} 轮`;
  } else {
    badgeText = "无新增";
  }

  return {
    stagedTurns,
    stagedCount,
    incrementalTurns: classification.incremental,
    newCount,
    upgradeableTurns: classification.upgradeable,
    upgradeableCount,
    deliveredFullTurns: classification.delivered_full,
    classification,
    badgeText,
  };
}

export interface AttachSourceCandidate {
  kind: "session" | "separator";
  sessionKey?: string;
  cli?: CliKind;
  label: string;
  description?: string;
  detail?: string;
  dimIcon?: boolean;
  isDefaultHighlighted?: boolean;
  stats?: SourceRelativeStats;
  closed?: boolean;
}

export function getTargetDisplayLabel(
  state: HubState,
  targetKey: string | null
): string {
  if (!targetKey) {
    return "";
  }
  if (targetKey.startsWith("term:")) {
    const tid = targetKey.slice(5);
    return state.terminals[tid]?.label || tid;
  }
  const sess = state.sessions[targetKey];
  if (sess) {
    return resolveSessionDisplayLabel(sess, state.tasks);
  }
  return state.batches[targetKey]?.target_label || targetKey;
}

export function buildAttachSourceItems(
  state: HubState,
  targetKey: string,
  options?: { estimateHintsBySource?: Record<string, string> }
): AttachSourceCandidate[] {
  const targetLabel = getTargetDisplayLabel(state, targetKey);
  const lastSourceKey = state.last_source_by_target[targetKey];

  const activeRows: {
    sess: SessionRecord;
    stats: SourceRelativeStats;
    isLastWithNew: boolean;
  }[] = [];
  const closedRows: {
    sess: SessionRecord;
    stats: SourceRelativeStats;
  }[] = [];

  for (const sess of Object.values(state.sessions)) {
    if (!sess || sess.session_key === targetKey || sess.turn_count <= 0) {
      continue;
    }
    if (isTaskOrphanSession(state, sess) && !findCardForMember(state, sess.session_key)) {
      continue;
    }
    const stats = computeSourceRelativeStats(state, sess, targetKey);
    if (sess.closed || sess.status === "closed") {
      closedRows.push({ sess, stats });
    } else {
      activeRows.push({
        sess,
        stats,
        isLastWithNew:
          sess.session_key === lastSourceKey && stats.newCount > 0,
      });
    }
  }

  activeRows.sort((a, b) => {
    if (a.isLastWithNew !== b.isLastWithNew) {
      return a.isLastWithNew ? -1 : 1;
    }
    if ((a.stats.newCount > 0) !== (b.stats.newCount > 0)) {
      return a.stats.newCount > 0 ? -1 : 1;
    }
    if (a.stats.newCount !== b.stats.newCount) {
      return b.stats.newCount - a.stats.newCount;
    }
    return b.sess.updated_at.localeCompare(a.sess.updated_at);
  });

  closedRows.sort((a, b) =>
    b.sess.updated_at.localeCompare(a.sess.updated_at)
  );

  const result: AttachSourceCandidate[] = [];
  for (const row of activeRows) {
    const hint = options?.estimateHintsBySource?.[row.sess.session_key];
    let description: string;
    if (row.stats.newCount > 0) {
      description = hint
        ? `新增 ${row.stats.newCount} 轮 · ${hint}`
        : `新增 ${row.stats.newCount} 轮`;
    } else if (row.stats.stagedCount > 0) {
      description = `已待附 ${row.stats.stagedCount} 轮 · 无新增`;
    } else {
      description = "无新增";
    }

    result.push({
      kind: "session",
      sessionKey: row.sess.session_key,
      cli: row.sess.cli,
      label: resolveSessionDisplayLabel(row.sess, state.tasks),
      description,
      detail: row.isLastWithNew
        ? `上次给${targetLabel}传过的来源`
        : undefined,
      dimIcon: row.stats.newCount === 0,
      isDefaultHighlighted: row.isLastWithNew || (activeRows[0] === row && row.stats.newCount > 0),
      stats: row.stats,
      closed: false,
    });
  }

  if (closedRows.length > 0) {
    result.push({
      kind: "separator",
      label: "历史 · 已关闭，只读引用，不会启动模型",
    });
    for (const row of closedRows) {
      const mmdd = formatMonthDay(row.sess.updated_at || row.sess.last_event_at);
      const description = mmdd
        ? `${row.sess.turn_count} 轮 · ${mmdd}`
        : `${row.sess.turn_count} 轮`;
      result.push({
        kind: "session",
        sessionKey: row.sess.session_key,
        cli: row.sess.cli,
        label: resolveSessionDisplayLabel(row.sess, state.tasks),
        description,
        dimIcon: true,
        isDefaultHighlighted: false,
        stats: row.stats,
        closed: true,
      });
    }
  }

  return result;
}

export interface SidebarSessionRow {
  rowId: string;
  rowType: "session" | "terminal";
  sessionKey: string | null;
  termId: string | null;
  cli: CliKind | null;
  visual: CliVisual;
  label: string;
  isTarget: boolean;
  statusDisplay: SessionStatusDisplay;
  rightText: string;
  rightTone: "normal" | "info" | "warning" | "muted";
  showBlueDot: boolean;
  approvalChipText: string | null;
  canBind: boolean;
  canAttach: boolean;
  isDimmed: boolean;
  group: "frequent" | "other" | "closed";
}

export interface SidebarBatchItemCard {
  batchId: string;
  revision: number;
  itemId: string;
  sourceKey: string;
  sourceCli: CliKind;
  sourceVisual: CliVisual;
  sourceLabel: string;
  turnsText: string;
  mode: PackingMode;
  modeLabel: string;
  status: BatchItemStatus;
  canModify: boolean;
  chipText: string;
  chipTone: "staged" | "verifying" | "attached" | "warning";
  itemBudget: BudgetCheck;
  budgetSummaryText: string;
  newTurnsNotice: string | null;
}

export interface SidebarBatchCard {
  batchId: string;
  revision: number;
  location: "batches" | "pending_receipts";
  status: BatchItemStatus;
  targetKey: string;
  targetLabel: string;
  targetCli: CliKind;
  targetClosed: boolean;
  targetClosedNotice: string | null;
  headerSummary: string;
  itemCount: number;
  items: SidebarBatchItemCard[];
  footerNote: string;
}

export interface SidebarHistoryRow {
  historyId: string;
  timeHHMM: string;
  sourceLabel: string;
  turnsCompact: string;
  targetLabel: string;
  modeLabel: string;
  attachedTurnText: string;
  rawText: string;
}

export interface SidebarViewModel {
  paused: boolean;
  searchQuery: string;
  activeTargetKey: string | null;
  activeTargetLabel: string;
  pending: PendingSummary;
  frequentRows: SidebarSessionRow[];
  otherRows: SidebarSessionRow[];
  closedRows: SidebarSessionRow[];
  batchCard: SidebarBatchCard | null;
  pendingReceiptCards: SidebarBatchCard[];
  historyRows: SidebarHistoryRow[];
}

export function formatReceiptChipText(
  status: BatchItemStatus,
  attachedTurn: number | null,
  targetLabel?: string
): string {
  switch (status) {
    case "staged":
      return "待附加";
    case "verifying":
      return "提交待核对…";
    case "attached":
      if (attachedTurn !== null) {
        return targetLabel
          ? `已附到 ${targetLabel} 第 ${attachedTurn} 轮`
          : `已附到 第 ${attachedTurn} 轮`;
      }
      return targetLabel ? `已附到 ${targetLabel}` : "已附到";
    case "unconfirmed":
      return "交接未确认";
    case "interrupted":
      return "已附、生成中断";
  }
}

export function buildSidebarViewModel(
  state: HubState,
  options?: {
    activeTargetKey?: string | null;
    searchQuery?: string;
    nowMs?: number;
    untrustedSessions?: Record<string, boolean>;
  }
): SidebarViewModel {
  const nowMs = options?.nowMs ?? Date.now();
  const query = (options?.searchQuery ?? "").trim().toLowerCase();
  const pending = computePendingSummary(state, nowMs);

  let activeTargetKey = options?.activeTargetKey ?? null;
  if (!activeTargetKey) {
    const firstStagedBatch = Object.values(state.batches).find(
      (b) => b && b.items && b.items.length > 0
    );
    if (firstStagedBatch) {
      activeTargetKey = firstStagedBatch.target_key;
    } else {
      const focusedTerm = Object.values(state.terminals).find(
        (t) => t && !t.closed && t.focused
      );
      if (focusedTerm) {
        activeTargetKey = focusedTerm.session_key ?? `term:${focusedTerm.term_id}`;
      }
    }
  }

  const activeTargetLabel = getTargetDisplayLabel(state, activeTargetKey);
  const lastSourceKey = activeTargetKey
    ? state.last_source_by_target[activeTargetKey]
    : undefined;

  const frequentRows: SidebarSessionRow[] = [];
  const otherRows: SidebarSessionRow[] = [];
  const closedRows: SidebarSessionRow[] = [];

  const matchesSearch = (parts: (string | null | undefined)[]): boolean => {
    if (!query) {
      return true;
    }
    return parts.some((p) => (p ?? "").toLowerCase().includes(query));
  };

  for (const sess of Object.values(state.sessions)) {
    if (!sess || !isRecognisedCliKind(sess.cli)) {
      continue;
    }
    const boundTerm = sess.term_id ? state.terminals[sess.term_id] : null;
    const displayLabel = resolveSessionDisplayLabel(sess, state.tasks);
    if (
      !matchesSearch([
        displayLabel,
        sess.label,
        sess.user_label,
        sess.native_title,
        sess.first_prompt_title,
        sess.cli,
        sess.session_key,
        sess.cwd,
        boundTerm?.label,
      ])
    ) {
      continue;
    }

    const isTarget = sess.session_key === activeTargetKey;
    const statusDisplay = computeSessionStatusDisplay(sess, {
      terminal: boundTerm,
      nowMs,
      untrustedOverride: options?.untrustedSessions?.[sess.session_key],
    });
    const relStats =
      activeTargetKey && !isTarget && statusDisplay.kind !== "closed"
        ? computeSourceRelativeStats(state, sess, activeTargetKey)
        : null;

    let rightText = statusDisplay.label;
    let rightTone = statusDisplay.tone;
    if (isTarget) {
      rightText = "当前终端 · 目标";
      rightTone = "info";
    } else if (
      statusDisplay.kind === "your_turn" &&
      relStats &&
      (relStats.stagedCount > 0 || relStats.newCount > 0)
    ) {
      rightText = relStats.badgeText;
      rightTone = "muted";
    } else if (statusDisplay.kind === "waiting_for_approval") {
      rightText = "";
    }

    const approvalChipText = statusDisplay.showApprovalChip
      ? statusDisplay.isUnbound
        ? "等待审批 · 未绑定"
        : "等待审批"
      : null;

    const isClosed = statusDisplay.kind === "closed";
    const isFrequent =
      !isClosed &&
      (isTarget ||
        sess.session_key === lastSourceKey ||
        statusDisplay.kind === "your_turn" ||
        (relStats !== null && (relStats.stagedCount > 0 || relStats.newCount > 0)));

    const row: SidebarSessionRow = {
      rowId: sess.session_key,
      rowType: "session",
      sessionKey: sess.session_key,
      termId: sess.term_id,
      cli: sess.cli,
      visual: getCliVisual(sess.cli),
      label: displayLabel,
      isTarget,
      statusDisplay,
      rightText,
      rightTone,
      showBlueDot: !isTarget && statusDisplay.showBlueDot,
      approvalChipText,
      canBind: statusDisplay.canBind,
      canAttach: !isTarget && sess.turn_count > 0,
      isDimmed: statusDisplay.isDimmed,
      group: isClosed ? "closed" : isFrequent ? "frequent" : "other",
    };

    if (row.group === "closed") {
      closedRows.push(row);
    } else if (row.group === "frequent") {
      frequentRows.push(row);
    } else {
      otherRows.push(row);
    }
  }

  // Include active terminals without a bound session (pre-turn-1 Hub terminals or recognised CLI terminals)
  for (const term of Object.values(state.terminals)) {
    if (!term || term.closed || term.session_key) {
      continue;
    }
    if (!isRecognisedCliKind(term.cli)) {
      continue;
    }
    if (!term.created_by_hub && isPlainShellLabel(term.label)) {
      continue;
    }
    if (!matchesSearch([term.label, term.cli, term.term_id])) {
      continue;
    }
    const targetForm = `term:${term.term_id}`;
    const isTarget = targetForm === activeTargetKey;
    const isPreTurnHub =
      term.created_by_hub && term.binding_state === "pending_first_turn";
    const isUntrustedCodex =
      term.cli === "codex" && Boolean(options?.untrustedSessions?.[targetForm]);
    const statusLabel = isUntrustedCodex
      ? "钩子未信任 · 在这个终端运行 /hooks"
      : isPreTurnHub
      ? "已定位终端 · 等待首轮确认"
      : "未绑定";
    const statusDisplay: SessionStatusDisplay = {
      kind: isUntrustedCodex
        ? "hook_untrusted"
        : isPreTurnHub
        ? "pending_first_turn"
        : "unbound",
      label: statusLabel,
      shortLabel: statusLabel,
      detailLabel: statusLabel,
      tone: isUntrustedCodex ? "warning" : isPreTurnHub ? "info" : "warning",
      showBlueDot: false,
      showApprovalChip: false,
      isUnbound: !isPreTurnHub,
      canBind: !isPreTurnHub,
      isDimmed: false,
    };

    const row: SidebarSessionRow = {
      rowId: targetForm,
      rowType: "terminal",
      sessionKey: null,
      termId: term.term_id,
      cli: term.cli,
      visual: getCliVisual(term.cli),
      label: term.label,
      isTarget,
      statusDisplay,
      rightText: isTarget ? "当前终端 · 目标" : statusLabel,
      rightTone: isTarget ? "info" : statusDisplay.tone,
      showBlueDot: false,
      approvalChipText: null,
      canBind: !isPreTurnHub,
      canAttach: false,
      isDimmed: false,
      group: isTarget ? "frequent" : "other",
    };

    if (row.group === "frequent") {
      frequentRows.push(row);
    } else {
      otherRows.push(row);
    }
  }

  frequentRows.sort((a, b) => {
    if (a.isTarget !== b.isTarget) {
      return a.isTarget ? 1 : -1;
    }
    return a.label.localeCompare(b.label, "zh-CN");
  });
  const otherPriority: Record<SessionDisplayKind, number> = {
    waiting_for_approval: 0,
    hook_untrusted: 1,
    your_turn: 2,
    running: 3,
    unknown: 4,
    idle: 5,
    pending_first_turn: 6,
    unbound: 7,
    closed: 8,
  };
  otherRows.sort((a, b) => {
    const pa = otherPriority[a.statusDisplay.kind] ?? 9;
    const pb = otherPriority[b.statusDisplay.kind] ?? 9;
    if (pa !== pb) {
      return pa - pb;
    }
    return a.label.localeCompare(b.label, "zh-CN");
  });
  closedRows.sort((a, b) => a.label.localeCompare(b.label, "zh-CN"));

  const buildBatchCardModel = (
    targetBatch: BatchRecord,
    location: "batches" | "pending_receipts"
  ): SidebarBatchCard => {
    const targetSess = state.sessions[targetBatch.target_key];
    const targetTerm = targetBatch.target_term_id
      ? state.terminals[targetBatch.target_term_id]
      : undefined;
    const targetClosed = Boolean(
      targetSess?.closed ||
        targetSess?.status === "closed" ||
        targetTerm?.closed
    );
    const parentIsStaged = targetBatch.status === "staged";

    const safeItems = Array.isArray(targetBatch.items)
      ? targetBatch.items.filter((it) => Boolean(it && typeof it === "object"))
      : [];
    const batchRevision = targetBatch.revision ?? 1;

    const cardItems: SidebarBatchItemCard[] = safeItems.map((item) => {
      const srcSess = state.sessions[item.source_key];
      let newTurnsNotice: string | null = null;
      if (
        parentIsStaged &&
        item.item_status === "staged" &&
        srcSess &&
        srcSess.turn_count > item.source_turn_count_at_stage
      ) {
        const delta = srcSess.turn_count - item.source_turn_count_at_stage;
        const addedTurns: number[] = [];
        for (
          let t = item.source_turn_count_at_stage + 1;
          t <= srcSess.turn_count;
          t++
        ) {
          addedTurns.push(t);
        }
        newTurnsNotice = `来源登记后新增 ${delta} 轮（第 ${formatTurnsCn(
          addedTurns
        )} 轮），未含在内 · 点修改可补选`;
      }

      const chipTone: SidebarBatchItemCard["chipTone"] =
        item.item_status === "staged"
          ? "staged"
          : item.item_status === "verifying"
          ? "verifying"
          : item.item_status === "attached"
          ? "attached"
          : "warning";

      const itemBudget = measureTextBudget(
        targetBatch.target_cli,
        item.rendered_text || ""
      );
      const modeLabel = MODE_LABELS_CN[item.mode] ?? String(item.mode ?? "");
      const itemSizeText =
        targetBatch.target_cli === "agy"
          ? `约 ${(itemBudget.effective_value / 1024).toFixed(1)} KiB（含 ${
              itemBudget.wrapper_overhead
            } B 包装）`
          : `约 ${itemBudget.effective_value.toLocaleString("en-US")} ${formatBudgetUnitName(
              targetBatch.target_cli
            )}`;
      const budgetSummaryText =
        safeItems.length > 1
          ? `${modeLabel} · 本项${itemSizeText}`
          : `${modeLabel} · ${itemBudget.summary_text}`;

      return {
        batchId: targetBatch.batch_id,
        revision: batchRevision,
        itemId: item.item_id,
        sourceKey: item.source_key,
        sourceCli: item.source_cli,
        sourceVisual: getCliVisual(item.source_cli),
        sourceLabel: item.source_label,
        turnsText: formatTurnRangeLabel(item.turns),
        mode: item.mode,
        modeLabel,
        status: item.item_status,
        canModify: parentIsStaged && item.item_status === "staged",
        chipText: formatReceiptChipText(item.item_status, item.attached_turn),
        chipTone,
        itemBudget,
        budgetSummaryText,
        newTurnsNotice,
      };
    });

    const budget = resolveBatchCombinedBudget(targetBatch);
    return {
      batchId: targetBatch.batch_id,
      revision: batchRevision,
      location,
      status: targetBatch.status,
      targetKey: targetBatch.target_key,
      targetLabel: targetBatch.target_label,
      targetCli: targetBatch.target_cli,
      targetClosed,
      targetClosedNotice:
        targetClosed && parentIsStaged
          ? "目标已关闭 · 待附内容保留，仅在你明确改投时更换目标"
          : null,
      headerSummary: `共 ${safeItems.length} 项 · ${formatBudgetHeaderSummary(
        budget.effective_value,
        budget.hard_limit,
        targetBatch.target_cli
      )}`,
      itemCount: safeItems.length,
      items: cardItems,
      footerNote:
        location === "pending_receipts" || !parentIsStaged
          ? `批次 ${targetBatch.batch_id}（${formatReceiptChipText(
              targetBatch.status,
              null
            )}）· 不会自动重发`
          : `只在${targetBatch.target_label}下一次提交时附加，同一批一起带上。切到别的终端不会带过去。`,
    };
  };

  // Build batch card for activeTargetKey
  let batchCard: SidebarBatchCard | null = null;
  const targetBatch = activeTargetKey
    ? state.batches[activeTargetKey]
    : undefined;
  if (targetBatch && targetBatch.items && targetBatch.items.length > 0) {
    batchCard = buildBatchCardModel(targetBatch, "batches");
  }

  // Include non-staged receipt batches from pending_receipts (for active target or unconfirmed/verifying)
  // and any other unconfirmed active batches not shown in batchCard
  const pendingReceiptCards: SidebarBatchCard[] = [];
  const seenBatchIds = new Set<string>(batchCard ? [batchCard.batchId] : []);
  for (const pb of Object.values(state.pending_receipts)) {
    if (!pb || !pb.items || pb.items.length === 0 || seenBatchIds.has(pb.batch_id)) {
      continue;
    }
    if (
      pb.target_key === activeTargetKey ||
      pb.status === "unconfirmed" ||
      pb.status === "verifying"
    ) {
      seenBatchIds.add(pb.batch_id);
      pendingReceiptCards.push(buildBatchCardModel(pb, "pending_receipts"));
    }
  }
  for (const ab of Object.values(state.batches)) {
    if (!ab || !ab.items || ab.items.length === 0 || seenBatchIds.has(ab.batch_id)) {
      continue;
    }
    if (ab.status === "unconfirmed") {
      seenBatchIds.add(ab.batch_id);
      pendingReceiptCards.push(buildBatchCardModel(ab, "batches"));
    }
  }

  const historyRows: SidebarHistoryRow[] = [];
  const reversedHistory: HistoryRecord[] = [...state.history].reverse();
  for (const h of reversedHistory) {
    if (
      !matchesSearch([
        h.source_label,
        h.target_label,
        h.mode,
        formatTurnRangeCompact(h.turns),
      ])
    ) {
      continue;
    }
    const timeHHMM = formatClockHHMM(h.timestamp);
    const turnsCompact = formatTurnRangeCompact(h.turns);
    const modeLabel = MODE_HISTORY_LABELS_CN[h.mode];
    const attachedTurnText = h.interrupted
      ? "已附、生成中断"
      : h.attached_turn !== null
      ? `已附第 ${h.attached_turn} 轮`
      : "已附";
    historyRows.push({
      historyId: h.history_id,
      timeHHMM,
      sourceLabel: h.source_label,
      turnsCompact,
      targetLabel: h.target_label,
      modeLabel,
      attachedTurnText,
      rawText: `${timeHHMM} ${h.source_label} ${turnsCompact} → ${h.target_label} ${modeLabel} · ${attachedTurnText}`,
    });
    if (historyRows.length >= 12) {
      break;
    }
  }

  return {
    paused: state.paused,
    searchQuery: options?.searchQuery ?? "",
    activeTargetKey,
    activeTargetLabel,
    pending,
    frequentRows,
    otherRows,
    closedRows,
    batchCard,
    pendingReceiptCards,
    historyRows,
  };
}

export interface StatusBarItemModel {
  visible: boolean;
  text: string;
  tooltip: string;
  command?: string;
  backgroundKind: "none" | "warning";
  color?: string;
}

export interface StatusBarViewModel {
  primary: StatusBarItemModel;
  pendingBatches: StatusBarItemModel;
  yourTurn: StatusBarItemModel;
  approvals: StatusBarItemModel;
  nextShortcut: StatusBarItemModel;
}

export function findUnconfirmedBatches(state: HubState): BatchRecord[] {
  const result: BatchRecord[] = [];
  for (const b of Object.values(state.batches)) {
    if (
      b &&
      (b.status === "unconfirmed" ||
        b.items?.some((it) => it.item_status === "unconfirmed"))
    ) {
      result.push(b);
    }
  }
  for (const b of Object.values(state.pending_receipts)) {
    if (
      b &&
      (b.status === "unconfirmed" ||
        b.items?.some((it) => it.item_status === "unconfirmed"))
    ) {
      result.push(b);
    }
  }
  return result;
}

export interface CoreRestartStatusMeta {
  extensionVersion?: string | null;
  coreVersion?: string | null;
}

/**
 * Format a core-incompatibility restart message with both versions and explicit restart phrasing.
 */
export function formatCoreRestartWarningMessage(
  reason: string,
  extensionVersion?: string | null,
  coreVersion?: string | null
): string {
  const cleanReason = typeof reason === "string" ? reason.trim() : "";
  const extVer =
    typeof extensionVersion === "string" ? extensionVersion.trim() : "";
  const coreVer = typeof coreVersion === "string" ? coreVersion.trim() : "";
  let msg = cleanReason || "核心运行时已超出当前插件兼容范围";
  if (extVer && coreVer) {
    const versionTag = `插件 ${extVer} · 核心 ${coreVer}`;
    if (!msg.includes(versionTag)) {
      msg = `${versionTag}：${msg}`;
    }
  }
  if (!msg.includes("需重启插件")) {
    msg = `${msg}${/[。！？.!?]$/.test(msg) ? "" : "，"}需重启插件。`;
  }
  return msg;
}

export function buildStatusBarViewModel(
  state: HubState,
  activeTargetKey?: string | null,
  nowMs: number = Date.now(),
  coreRestartWarning?: string | null,
  coreRestartMeta?: CoreRestartStatusMeta
): StatusBarViewModel {
  const pending = computePendingSummary(state, nowMs);
  const pendingBatchesList = buildPendingBatchesList(state);
  const stagedBatchCount = pendingBatchesList.filter(
    (b) => b.kind === "staged"
  ).length;
  const claimedBatchCount = pendingBatchesList.filter(
    (b) => b.kind === "claimed"
  ).length;
  const pendingBatchCount = stagedBatchCount + claimedBatchCount;

  let primary: StatusBarItemModel;
  const unconfirmed = findUnconfirmedBatches(state);
  const cleanCoreWarning =
    typeof coreRestartWarning === "string" ? coreRestartWarning.trim() : "";

  if (cleanCoreWarning) {
    const tooltip = formatCoreRestartWarningMessage(
      cleanCoreWarning,
      coreRestartMeta?.extensionVersion,
      coreRestartMeta?.coreVersion
    );
    primary = {
      visible: true,
      text: "$(warning) 需重启插件",
      tooltip,
      command: "workbench.action.restartExtensionHost",
      backgroundKind: "warning",
    };
  } else if (state.paused) {
    primary = {
      visible: true,
      text: "$(circle-slash) 桥接已暂停",
      tooltip: "LordOfAgent 桥接已暂停，钩子直接放行；点击恢复",
      command: "lordOfAgent.togglePause",
      backgroundKind: "warning",
    };
  } else if (unconfirmed.length > 0) {
    const first = unconfirmed[0];
    primary = {
      visible: true,
      text: "$(warning) 交接未确认 · 点击选择 查看 / 人工重试",
      tooltip: `${first.target_label} 有交接未确认条目，不会自动重发；点击处理`,
      command: "lordOfAgent.handleUnconfirmed",
      backgroundKind: "warning",
    };
  } else {
    const allBatches = Object.values(state.batches).filter(
      (b): b is BatchRecord => Boolean(b && b.items && b.items.length > 0)
    );
    const activeBatch = activeTargetKey
      ? state.batches[activeTargetKey]
      : undefined;
    const preferred =
      activeBatch && activeBatch.items && activeBatch.items.length > 0
        ? activeBatch
        : activeTargetKey
        ? undefined
        : allBatches.find((b) => b.status === "verifying") ??
          allBatches.find((b) => b.status === "staged") ??
          allBatches.find((b) => b.status === "interrupted") ??
          allBatches.find((b) => b.status === "attached");

    if (preferred && preferred.items.length > 0) {
      if (preferred.status === "verifying") {
        primary = {
          visible: true,
          text: "$(sync~spin) 提交待核对…",
          tooltip: `正在核对 ${preferred.target_label} 的交接回执`,
          command: "lordOfAgent.openSidebar",
          backgroundKind: "none",
        };
      } else if (preferred.status === "staged") {
        const sizeLabel = formatCompactEstimate(
          resolveBatchCombinedBudget(preferred).effective_value,
          preferred.target_cli
        );
        const summaryDesc =
          preferred.items.length === 1
            ? `${preferred.items[0].source_label} ${formatTurnRangeCompact(
                preferred.items[0].turns
              )}`
            : `共 ${preferred.items.length} 项`;
        primary = {
          visible: true,
          text: `$(add) ${preferred.target_label}下一问附上：${summaryDesc} · ${sizeLabel}`,
          tooltip: "仅在目标终端下一次提交时附加，点击打开 LoA 侧栏",
          command: "lordOfAgent.openSidebar",
          backgroundKind: "none",
        };
      } else if (preferred.status === "interrupted") {
        primary = {
          visible: true,
          text: "$(warning) 已附、生成中断",
          tooltip: `${preferred.target_label} 附件已写入记录，生成被中断`,
          command: "lordOfAgent.openSidebar",
          backgroundKind: "none",
        };
      } else {
        const lastAttached =
          [...preferred.items]
            .reverse()
            .find((it) => it.attached_turn !== null)?.attached_turn ?? null;
        const turnSuffix =
          lastAttached !== null ? ` 第 ${lastAttached} 轮` : "";
        primary = {
          visible: true,
          text: `$(check) 已附到 ${preferred.target_label}${turnSuffix}`,
          tooltip: "会话记录已确认收到附加条目",
          command: "lordOfAgent.openSidebar",
          backgroundKind: "none",
        };
      }
    } else {
      primary = {
        visible: true,
        text: "$(plug) LoA",
        tooltip: "点击打开 LoA 侧栏",
        command: "lordOfAgent.openSidebar",
        backgroundKind: "none",
      };
    }
  }

  let pendingBatchesText = "";
  if (stagedBatchCount > 0 && claimedBatchCount > 0) {
    pendingBatchesText = `待附 ${stagedBatchCount} · 核对 ${claimedBatchCount}`;
  } else if (stagedBatchCount > 0) {
    pendingBatchesText = `待附 ${stagedBatchCount}`;
  } else if (claimedBatchCount > 0) {
    pendingBatchesText = `核对 ${claimedBatchCount}`;
  }

  return {
    primary,
    pendingBatches: {
      visible: pendingBatchCount > 0,
      text: pendingBatchesText,
      tooltip:
        pendingBatchCount > 0
          ? `查看全部待附 / 核对批次（待附 ${stagedBatchCount} 批，核对/未确认 ${claimedBatchCount} 批，不受卡片变化影响）`
          : "当前无待附批次；点击查看",
      command: "lordOfAgent.showPendingBatches",
      backgroundKind: "none",
      color: pendingBatchCount > 0 ? "#9fc7ea" : undefined,
    },
    yourTurn: {
      visible: pending.yourTurnCount > 0,
      text: `$(circle-filled) ${pending.yourTurnCount} 轮到你`,
      tooltip: "点击跳转到待处理的回复完未看会话",
      command: "lordOfAgent.nextPending",
      backgroundKind: "none",
      color: "#4daafc",
    },
    approvals: {
      visible: pending.approvalsCount > 0,
      text: `${pending.approvalsCount} 等你审批`,
      tooltip: "点击跳转到等待审批会话",
      command: "lordOfAgent.nextPending",
      backgroundKind: "none",
      color: "#f0c27a",
    },
    nextShortcut: {
      visible: pending.totalCount > 0,
      text: "Ctrl+Alt+J 下一个",
      tooltip: pending.badgeTooltip,
      command: "lordOfAgent.nextPending",
      backgroundKind: "none",
      color: "#9d9d9d",
    },
  };
}

export type PreviewDisplaySegment =
  | { kind: "text"; text: string }
  | {
      kind: "fold";
      id: string;
      prefix: string;
      hiddenChars: number;
      fullText: string;
      barLabel: string;
    };

export function computeReviewPromptHint(userText: string): string | null {
  const len = userText.trim().length;
  if (len <= REVIEW_SHORT_PROMPT_MAX_CHARS) {
    return `短句 ${len} 字`;
  }
  return null;
}

/**
 * Compute preview-only fold bars for long text segments without mutating the canonical renderedText.
 */
export function computePreviewSegments(
  renderedText: string,
  mode: PackingMode,
  threshold: number = PREVIEW_FOLD_THRESHOLD_CHARS,
  headChars: number = PREVIEW_FOLD_HEAD_CHARS
): PreviewDisplaySegment[] {
  if (!renderedText) {
    return [];
  }
  const lines = renderedText.split("\n");
  const segments: PreviewDisplaySegment[] = [];
  let textBuffer: string[] = [];
  let foldIdx = 0;

  const flushBuffer = () => {
    if (textBuffer.length > 0) {
      segments.push({ kind: "text", text: textBuffer.join("\n") });
      textBuffer = [];
    }
  };

  if (mode === "independent_review") {
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (line.startsWith("- ") && line.endsWith("（正文如下）")) {
        const displayName = line.slice(2, -"（正文如下）".length);
        const shortName =
          displayName.split(/[\\/]/).pop() || displayName;
        textBuffer.push(line);
        i++;
        const bodyLines: string[] = [];
        while (
          i < lines.length &&
          !(lines[i].startsWith("- ") &&
            (lines[i].endsWith("（正文如下）") ||
              lines[i].endsWith("（仅路径，可自行读取）")))
        ) {
          bodyLines.push(lines[i]);
          i++;
        }
        const bodyText = bodyLines.join("\n");
        if (bodyText.length > threshold) {
          flushBuffer();
          const hiddenChars = bodyText.length;
          segments.push({
            kind: "fold",
            id: `fold_${foldIdx++}`,
            prefix: "",
            hiddenChars,
            fullText: bodyText,
            barLabel: `▸ ${shortName} 正文 · 仅预览里折叠 ${hiddenChars.toLocaleString(
              "en-US"
            )} 字，实际发送含全文 · 展开`,
          });
        } else if (bodyText) {
          textBuffer.push(bodyText);
        }
      } else {
        textBuffer.push(line);
        i++;
      }
    }
    flushBuffer();
    return segments;
  }

  for (const line of lines) {
    const isSpeakerLine =
      line.startsWith("用户：") ||
      line.startsWith("Claude：") ||
      line.startsWith("Codex：") ||
      line.startsWith("agy：");
    if (isSpeakerLine && line.length > threshold) {
      flushBuffer();
      const previewPrefix = line.slice(0, headChars);
      const hiddenChars = line.length - headChars;
      segments.push({
        kind: "fold",
        id: `fold_${foldIdx++}`,
        prefix: previewPrefix,
        hiddenChars,
        fullText: line,
        barLabel: `▸ 仅预览里折叠了 ${hiddenChars.toLocaleString(
          "en-US"
        )} 字，实际发送含全文 · 展开`,
      });
    } else {
      textBuffer.push(line);
    }
  }
  flushBuffer();
  return segments;
}

export function findCardForMember(
  state: HubState,
  memberKey: string | null | undefined
): CardRecord | null {
  if (!memberKey) {
    return null;
  }
  const ordered = [...(state.cards ?? [])].sort((a, b) => a.order - b.order);
  for (const card of ordered) {
    if (card.members.includes(memberKey)) {
      return card;
    }
  }
  if (memberKey.startsWith("term:")) {
    const tid = memberKey.slice(5);
    const boundSessKey = state.terminals[tid]?.session_key;
    if (boundSessKey) {
      for (const card of ordered) {
        if (card.members.includes(boundSessKey)) {
          return card;
        }
      }
    }
  } else {
    const termId = state.sessions[memberKey]?.term_id;
    if (termId) {
      const termMemberKey = `term:${termId}`;
      for (const card of ordered) {
        if (card.members.includes(termMemberKey)) {
          return card;
        }
      }
    }
  }
  return null;
}

export function formatCollapsedCardSummary(counts: {
  approvals: number;
  yourTurns: number;
  staged: number;
  unreadTasks?: number;
}): string {
  const parts: string[] = [];
  if (counts.approvals > 0) {
    parts.push(`审批 ${counts.approvals}`);
  }
  if (counts.yourTurns > 0) {
    parts.push(`轮到你 ${counts.yourTurns}`);
  }
  if (counts.staged > 0) {
    parts.push(`待附 ${counts.staged}`);
  }
  if ((counts.unreadTasks ?? 0) > 0) {
    parts.push(`未读任务 ${counts.unreadTasks}`);
  }
  return parts.join(" · ");
}

export type CardMemberStatusKind =
  | "your_turn"
  | "running"
  | "idle"
  | "waiting_for_approval"
  | "closed"
  | "unbound"
  | "pending_first_turn"
  | "hook_untrusted"
  | "unknown";

export interface QuickSendTargetCandidate {
  targetKey: string;
  cli: CliKind;
  cliLabel: string;
  title: string;
  cardId: string | null;
  cardName: string | null;
  isSameCard: boolean;
  isPinned: boolean;
  isClosed: boolean;
  roundState: "incremental" | "upgradeable" | "in_flight" | "already_full" | "none";
  inFlightBatchId: string | null;
  inFlightItemId: string | null;
  detailText: string;
}

export interface QuickSendRowModel {
  sourceKey: string;
  cardId: string;
  latestCompleteRound: number | null;
  latestCompleteTurnFp: string | null;
  isGenerating: boolean;
  roundHintText: string;
  mainLabel: string;
  mainTooltip: string;
  disabled: boolean;
  targetKey: string | null;
  targetCli: CliKind | null;
  targetTitle: string | null;
  targetDisambigTitle: string | null;
  isPinned: boolean;
  targetClosed: boolean;
  needsTargetPick: boolean;
  roundState: "incremental" | "upgradeable" | "in_flight" | "already_full" | "none";
  inFlightBatchId: string | null;
  inFlightItemId: string | null;
}

export function makeQuickSendPinKey(cardId: string, sourceKey: string): string {
  return `${cardId}::${sourceKey}`;
}

export function computeQuickSendLatestRound(sess: SessionRecord): {
  latestCompleteRound: number | null;
  latestCompleteTurnFp: string | null;
  isGenerating: boolean;
} {
  const isGenerating =
    !sess.closed &&
    (sess.status === "running" || sess.status === "waiting_for_approval");
  const rawTc = Math.max(0, Math.trunc(sess.turn_count || 0));
  const explicitComplete =
    typeof sess.latest_complete_turn === "number" &&
    Number.isFinite(sess.latest_complete_turn) &&
    sess.latest_complete_turn > 0
      ? Math.trunc(sess.latest_complete_turn)
      : null;

  let round: number | null = explicitComplete;
  if (round === null) {
    if (isGenerating) {
      // While generating turn N, previous complete round is N - 1 if > 0
      const activeNum =
        typeof sess.active_turn_number === "number" &&
        Number.isFinite(sess.active_turn_number) &&
        sess.active_turn_number > 0
          ? Math.trunc(sess.active_turn_number)
          : rawTc;
      round = activeNum > 1 ? Math.min(rawTc, activeNum - 1) : rawTc > 0 && activeNum > rawTc ? rawTc : null;
    } else if (rawTc > 0) {
      round = rawTc;
    }
  } else if (isGenerating && round >= (sess.active_turn_number ?? round + 1)) {
    round = round > 1 ? round - 1 : null;
  }

  let fp: string | null =
    typeof sess.latest_complete_turn_fp === "string" &&
    sess.latest_complete_turn_fp.trim()
      ? sess.latest_complete_turn_fp.trim()
      : null;
  if (!fp && round !== null && Array.isArray(sess.turn_fingerprints)) {
    const candidate = sess.turn_fingerprints[round - 1];
    if (typeof candidate === "string" && candidate.trim()) {
      fp = candidate.trim();
    }
  }
  return {
    latestCompleteRound: round,
    latestCompleteTurnFp: fp,
    isGenerating,
  };
}

function classifySingleRoundForPair(
  state: HubState,
  sourceKey: string,
  targetKey: string,
  round: number | null
): {
  roundState: QuickSendRowModel["roundState"];
  inFlightBatchId: string | null;
  inFlightItemId: string | null;
} {
  if (round === null || round < 1) {
    return { roundState: "none", inFlightBatchId: null, inFlightItemId: null };
  }
  const activeBatch = state.batches?.[targetKey];
  if (activeBatch && Array.isArray(activeBatch.items)) {
    for (const it of activeBatch.items) {
      if (
        it &&
        it.source_key === sourceKey &&
        Array.isArray(it.turns) &&
        it.turns.includes(round) &&
        (it.item_status === "staged" ||
          it.item_status === "verifying" ||
          it.item_status === "unconfirmed")
      ) {
        return {
          roundState: "in_flight",
          inFlightBatchId: activeBatch.batch_id,
          inFlightItemId: it.item_id,
        };
      }
    }
  }
  const srcSess = state.sessions?.[sourceKey];
  const cls = classifyTurnsFromState(
    state,
    sourceKey,
    targetKey,
    Math.max(round, srcSess?.turn_count ?? round)
  );
  if (
    cls.in_flight.staged.includes(round) ||
    cls.in_flight.verifying.includes(round) ||
    cls.in_flight.unconfirmed.includes(round)
  ) {
    return { roundState: "in_flight", inFlightBatchId: null, inFlightItemId: null };
  }
  if (cls.upgradeable.includes(round)) {
    return { roundState: "upgradeable", inFlightBatchId: null, inFlightItemId: null };
  }
  if (cls.incremental.includes(round)) {
    return { roundState: "incremental", inFlightBatchId: null, inFlightItemId: null };
  }
  return { roundState: "already_full", inFlightBatchId: null, inFlightItemId: null };
}

function resolveMemberSessionKey(
  state: HubState,
  memberKey: string
): { targetKey: string; cli: CliKind; title: string; isClosed: boolean } | null {
  if (memberKey.startsWith("term:")) {
    const tid = memberKey.slice(5);
    const term = state.terminals?.[tid];
    if (!term) {
      return null;
    }
    if (term.session_key && state.sessions?.[term.session_key]) {
      const s = state.sessions[term.session_key];
      const liveReopen = resolveLivePendingReopenTerminal(state, s);
      const isClosed = Boolean(
        s.closed || s.status === "closed" || (term.closed && !liveReopen)
      );
      return {
        targetKey: s.session_key,
        cli: s.cli,
        title: resolveSessionDisplayLabel(s, state.tasks),
        isClosed,
      };
    }
    if (!term.cli || term.closed || !term.created_by_hub) {
      return null;
    }
    return {
      targetKey: memberKey,
      cli: term.cli,
      title: (term.label || "").trim() || term.term_id,
      isClosed: false,
    };
  }
  const s = state.sessions?.[memberKey];
  if (!s) {
    return null;
  }
  const boundTerm = s.term_id ? state.terminals?.[s.term_id] : undefined;
  const liveReopen = resolveLivePendingReopenTerminal(state, s);
  const isClosed = Boolean(
    s.closed || s.status === "closed" || (boundTerm?.closed && !liveReopen)
  );
  return {
    targetKey: s.session_key,
    cli: s.cli,
    title: resolveSessionDisplayLabel(s, state.tasks),
    isClosed,
  };
}

export function buildQuickSendRowModel(
  state: HubState,
  card: CardRecord,
  sess: SessionRecord,
  pinnedTargets?: Readonly<Record<string, string>> | null
): QuickSendRowModel {
  const { latestCompleteRound, latestCompleteTurnFp, isGenerating } =
    computeQuickSendLatestRound(sess);
  const pinKey = makeQuickSendPinKey(card.card_id, sess.session_key);
  const rawPinned = pinnedTargets?.[pinKey];
  const pinnedTargetKey =
    typeof rawPinned === "string" && rawPinned.trim() ? rawPinned.trim() : null;

  const sameCardTargets: Array<{
    targetKey: string;
    cli: CliKind;
    title: string;
    isClosed: boolean;
  }> = [];
  const seenKeys = new Set<string>();
  for (const mk of card.members ?? []) {
    const info = resolveMemberSessionKey(state, mk);
    if (!info || info.targetKey === sess.session_key || seenKeys.has(info.targetKey)) {
      continue;
    }
    seenKeys.add(info.targetKey);
    sameCardTargets.push(info);
  }

  const cliCountsInCard = new Map<CliKind, number>();
  for (const t of sameCardTargets) {
    cliCountsInCard.set(t.cli, (cliCountsInCard.get(t.cli) ?? 0) + 1);
  }

  let resolvedTarget: {
    targetKey: string;
    cli: CliKind;
    title: string;
    isClosed: boolean;
  } | null = null;
  let isPinned = false;

  if (pinnedTargetKey) {
    // Stable card+session identity: never auto-fallback if pinned target moved out, was removed, or closed
    const pinnedInCard = sameCardTargets.find((t) => t.targetKey === pinnedTargetKey);
    if (pinnedInCard) {
      resolvedTarget = pinnedInCard;
      isPinned = true;
    }
  } else {
    // Unambiguous defaults: codex -> claude, claude -> codex (only when unique non-closed opposite CLI in card)
    const defaultCli: CliKind | null =
      sess.cli === "codex" ? "claude" : sess.cli === "claude" ? "codex" : null;
    if (defaultCli) {
      const openMatches = sameCardTargets.filter(
        (t) => t.cli === defaultCli && !t.isClosed
      );
      const allCliMatches = sameCardTargets.filter((t) => t.cli === defaultCli);
      if (openMatches.length === 1 && allCliMatches.length === 1) {
        resolvedTarget = openMatches[0];
      }
    }
  }

  const roundHintText =
    latestCompleteRound === null
      ? "无完整轮"
      : isGenerating
      ? `上一完整轮 · 第 ${latestCompleteRound} 轮`
      : `第 ${latestCompleteRound} 轮`;

  const disabled = latestCompleteRound === null;
  if (!resolvedTarget) {
    return {
      sourceKey: sess.session_key,
      cardId: card.card_id,
      latestCompleteRound,
      latestCompleteTurnFp,
      isGenerating,
      roundHintText,
      mainLabel: "→ 选目标…",
      mainTooltip: disabled
        ? "暂无完整问答轮次可发送"
        : `选择目标待附${roundHintText}问答全文`,
      disabled,
      targetKey: null,
      targetCli: null,
      targetTitle: null,
      targetDisambigTitle: null,
      isPinned: false,
      targetClosed: false,
      needsTargetPick: true,
      roundState: "none",
      inFlightBatchId: null,
      inFlightItemId: null,
    };
  }

  const cliLabel = getCanonicalCliLabel(resolvedTarget.cli);
  const disambigTitle =
    (cliCountsInCard.get(resolvedTarget.cli) ?? 0) > 1
      ? resolvedTarget.title
      : null;
  const pairCls = classifySingleRoundForPair(
    state,
    sess.session_key,
    resolvedTarget.targetKey,
    latestCompleteRound
  );
  const suffixNote =
    resolvedTarget.isClosed
      ? "（目标已关，点击查看复制/跳转）"
      : pairCls.roundState === "upgradeable"
      ? "（补全文）"
      : pairCls.roundState === "in_flight"
      ? "（已待附 · 点击查看）"
      : pairCls.roundState === "already_full"
      ? "（已附全文 · 点击查看回执）"
      : "";
  const disambigBit = disambigTitle ? ` · ${disambigTitle}` : "";
  const mainTooltip = disabled
    ? "暂无完整问答轮次可发送"
    : `一键待附${roundHintText}完整问答到 ${cliLabel}${disambigBit} 的下一问${suffixNote}`;

  return {
    sourceKey: sess.session_key,
    cardId: card.card_id,
    latestCompleteRound,
    latestCompleteTurnFp,
    isGenerating,
    roundHintText,
    mainLabel: `→ ${cliLabel}`,
    mainTooltip,
    disabled,
    targetKey: resolvedTarget.targetKey,
    targetCli: resolvedTarget.cli,
    targetTitle: resolvedTarget.title,
    targetDisambigTitle: disambigTitle,
    isPinned,
    targetClosed: resolvedTarget.isClosed,
    needsTargetPick: false,
    roundState: pairCls.roundState,
    inFlightBatchId: pairCls.inFlightBatchId,
    inFlightItemId: pairCls.inFlightItemId,
  };
}

export function buildQuickSendPickerTargets(
  state: HubState,
  cardId: string,
  sourceKey: string,
  pinnedTargetKey?: string | null
): QuickSendTargetCandidate[] {
  const srcSess = state.sessions?.[sourceKey];
  if (!srcSess) {
    return [];
  }
  const { latestCompleteRound } = computeQuickSendLatestRound(srcSess);
  const orderedCards = [...(state.cards ?? [])].sort((a, b) => a.order - b.order);
  const cardByMember = new Map<string, CardRecord>();
  for (const c of orderedCards) {
    for (const m of c.members ?? []) {
      cardByMember.set(m, c);
    }
  }
  const srcCard = orderedCards.find((c) => c.card_id === cardId) ?? null;

  const out: QuickSendTargetCandidate[] = [];
  const seen = new Set<string>([sourceKey]);

  const pushCandidate = (
    info: { targetKey: string; cli: CliKind; title: string; isClosed: boolean },
    c: CardRecord | null,
    isSameCard: boolean
  ): void => {
    if (seen.has(info.targetKey)) {
      return;
    }
    seen.add(info.targetKey);
    const pairCls = classifySingleRoundForPair(
      state,
      sourceKey,
      info.targetKey,
      latestCompleteRound
    );
    const stateHint = info.isClosed
      ? "目标已关 · 手动恢复"
      : pairCls.roundState === "in_flight"
      ? "已待附 · 查看"
      : pairCls.roundState === "upgradeable"
      ? "补全文"
      : pairCls.roundState === "already_full"
      ? "已附全文"
      : "";
    const detailBits = [
      info.title,
      !isSameCard && c ? c.name : "",
      stateHint,
    ].filter(Boolean);
    out.push({
      targetKey: info.targetKey,
      cli: info.cli,
      cliLabel: getCanonicalCliLabel(info.cli),
      title: info.title,
      cardId: c?.card_id ?? null,
      cardName: c?.name ?? null,
      isSameCard,
      isPinned: Boolean(isSameCard && pinnedTargetKey === info.targetKey),
      isClosed: info.isClosed,
      roundState: pairCls.roundState,
      inFlightBatchId: pairCls.inFlightBatchId,
      inFlightItemId: pairCls.inFlightItemId,
      detailText: detailBits.join(" · "),
    });
  };

  // 1. Same-card targets first (including closed targets so user sees closed notice instead of disappearing)
  if (srcCard) {
    for (const mk of srcCard.members ?? []) {
      const info = resolveMemberSessionKey(state, mk);
      if (info) {
        pushCandidate(info, srcCard, true);
      }
    }
  }
  // 2. Other cards (open targets)
  for (const c of orderedCards) {
    if (c.card_id === cardId) {
      continue;
    }
    for (const mk of c.members ?? []) {
      const info = resolveMemberSessionKey(state, mk);
      if (info && !info.isClosed) {
        pushCandidate(info, c, false);
      }
    }
  }
  // 3. Ungrouped live interactive sessions
  for (const sess of Object.values(state.sessions ?? {})) {
    if (!sess || sess.closed || sess.status === "closed") {
      continue;
    }
    if (isTaskOrphanSession(state, sess) || sess.parent_session_key) {
      continue;
    }
    if (cardByMember.has(sess.session_key)) {
      continue;
    }
    const info = resolveMemberSessionKey(state, sess.session_key);
    if (info && !info.isClosed) {
      pushCandidate(info, null, false);
    }
  }
  return out;
}

export interface CardMemberRowModel {
  memberKey: string;
  rowType: "session" | "pending_terminal";
  sessionKey: string | null;
  termId: string | null;
  cli: CliKind | null;
  visual: CliVisual;
  label: string;
  note: string;
  turnCount: number | null;
  turnCountText: string;
  statusKind: CardMemberStatusKind;
  statusText: string;
  statusDetail: string;
  statusTone: "normal" | "info" | "warning" | "muted";
  showBlueDot: boolean;
  isDimmed: boolean;
  isSelected: boolean;
  canSend: boolean;
  canReopen: boolean;
  canLocate: boolean;
  canOpenTerminal: boolean;
  isPendingReopen?: boolean;
  quickSend?: QuickSendRowModel | null;
  reopenNotices: string[];
  latestPromptFull: string;
  latestPromptPreview: string;
  promptAgeText: string;
  line2Tooltip: string;
  distinctShortId?: string | null;
  hoverTooltip?: string;
}

export function computeItemRewindWarning(
  item: BatchItem,
  srcSess: SessionRecord | undefined
): string | null {
  if (typeof item.rewind_warning === "string" && item.rewind_warning.trim()) {
    return item.rewind_warning.trim();
  }
  if (item.item_status !== "staged" || !srcSess) {
    return null;
  }
  const srcFps = Array.isArray(srcSess.turn_fingerprints)
    ? srcSess.turn_fingerprints
    : null;
  const itemFps = item.source_turn_fps ?? null;
  const rewoundTurns: number[] = [];

  // Never flag a turn as rewound solely because hook-maintained turn_count
  // or turn_fingerprints lags behind the transcript (for example notification-started
  // turns where no UserPromptSubmit fired). Treat missing/absent fingerprints as
  // unknown and flag ONLY on a real fingerprint mismatch or a detected divergence.
  let detectedDivergence: number | null = null;
  if (itemFps && srcFps) {
    for (const [k, storedFp] of Object.entries(itemFps)) {
      const t = Math.trunc(Number(k));
      if (
        !Number.isFinite(t) ||
        t < 1 ||
        t > srcFps.length ||
        typeof storedFp !== "string" ||
        !storedFp
      ) {
        continue;
      }
      const activeFp = srcFps[t - 1];
      if (
        typeof activeFp === "string" &&
        activeFp.length > 0 &&
        activeFp !== storedFp
      ) {
        detectedDivergence =
          detectedDivergence === null ? t : Math.min(detectedDivergence, t);
      }
    }
  }

  for (const rawTurn of Array.isArray(item.turns) ? item.turns : []) {
    const t = Math.trunc(rawTurn);
    if (!Number.isFinite(t) || t < 1) {
      continue;
    }
    const storedFp =
      itemFps && typeof itemFps[String(t)] === "string" && itemFps[String(t)].length > 0
        ? itemFps[String(t)]
        : null;
    const activeFp =
      srcFps && t <= srcFps.length && typeof srcFps[t - 1] === "string" && srcFps[t - 1].length > 0
        ? srcFps[t - 1]
        : null;
    const fpMismatch = Boolean(storedFp && activeFp && activeFp !== storedFp);
    const afterDetectedDivergence =
      detectedDivergence !== null &&
      t >= detectedDivergence &&
      (!activeFp || !storedFp || activeFp !== storedFp);
    if (fpMismatch || afterDetectedDivergence) {
      rewoundTurns.push(t);
    }
  }

  if (rewoundTurns.length > 0) {
    return `来源第 ${formatTurnRangeCompact(
      rewoundTurns
    )} 轮已被回退或改写，已保留待发项，请核对或修改`;
  }
  return null;
}

export interface CardPendingItemModel {
  batchId: string;
  revision: number;
  itemId: string;
  targetKey: string;
  targetLabel: string;
  sourceKey: string;
  sourceLabel: string;
  sourceCli: CliKind;
  sourceVisual: CliVisual;
  sourceCardId: string | null;
  sourceCardName: string | null;
  crossCardLabel: string | null;
  turnsText: string;
  mode: PackingMode;
  modeLabel: string;
  budgetText: string;
  itemStatus: BatchItemStatus;
  canModify: boolean;
  newTurnsNotice: string | null;
  rewindWarning: string | null;
}

export interface TaskStatusChip {
  text: string;
  tone: "info" | "ok" | "error" | "warning" | "muted";
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function entryMatchesModel(entry: RosterEntry, rawLower: string): boolean {
  if (entry.canonical.trim().toLowerCase() === rawLower) {
    return true;
  }
  if (typeof entry.model === "string" && entry.model.trim().toLowerCase() === rawLower) {
    return true;
  }
  if (entry.modelsByEffort) {
    for (const val of Object.values(entry.modelsByEffort)) {
      if (typeof val === "string" && val.trim().toLowerCase() === rawLower) {
        return true;
      }
    }
  }
  if (entry.modelResolver) {
    const fb =
      typeof entry.modelResolver.fallback === "string"
        ? entry.modelResolver.fallback.trim().toLowerCase()
        : "";
    if (fb && fb === rawLower) {
      return true;
    }
    const fam =
      typeof entry.modelResolver.family === "string"
        ? entry.modelResolver.family.trim()
        : "";
    if (fam) {
      const famRe = new RegExp(
        `^gpt-[^-]+-${escapeRegexLiteral(fam)}(?:$|-)` ,
        "i"
      );
      if (famRe.test(rawLower)) {
        return true;
      }
    }
  }
  if (
    typeof entry.model === "string" &&
    entry.model.trim() &&
    entry.default_effort &&
    Array.isArray(entry.allowed_efforts)
  ) {
    const baseModelLower = entry.model.trim().toLowerCase();
    const defSuffix = `-${entry.default_effort.trim().toLowerCase()}`;
    if (baseModelLower.endsWith(defSuffix)) {
      const prefix = baseModelLower.slice(0, baseModelLower.length - defSuffix.length);
      for (const eff of entry.allowed_efforts) {
        const cand = `${prefix}-${String(eff).trim().toLowerCase()}`;
        if (cand === rawLower) {
          return true;
        }
      }
    }
  }
  if (Array.isArray(entry.aliases)) {
    for (const alias of entry.aliases) {
      if (typeof alias === "string" && alias.trim().toLowerCase() === rawLower) {
        return true;
      }
    }
  }
  return false;
}

export function formatModelNickname(
  model: string | null | undefined,
  rosterEntries?: readonly RosterEntry[]
): string {
  const raw = typeof model === "string" ? model.trim() : "";
  if (!raw) {
    return "";
  }
  const lower = raw.toLowerCase();
  if (Array.isArray(rosterEntries) && rosterEntries.length > 0) {
    for (const entry of rosterEntries) {
      if (entry && entryMatchesModel(entry, lower)) {
        return entry.canonical;
      }
    }
  }
  return raw;
}

export function getTaskStatusChip(
  status: TaskStatus,
  task?: Pick<TaskRecord, "cli" | "target_nickname" | "target_snapshot" | "sub_state" | "waiting_on" | "held"> | null
): TaskStatusChip {
  const subState =
    typeof task?.sub_state === "string" ? task.sub_state.trim() : "";
  if (
    subState === "waiting_approval" &&
    (status === "running" || status === "queued" || status === "waiting_approval")
  ) {
    return { text: "待审批", tone: "warning" };
  }
  if (
    subState === "waiting_user" &&
    (status === "running" ||
      status === "queued" ||
      status === "waiting_approval" ||
      status === "waiting_user")
  ) {
    return {
      text: isCcNoteTask(task) ? "需手动复制给 claude" : "等你回复",
      tone: "warning",
    };
  }
  if (status === "queued" && (subState === "held" || task?.held === true)) {
    return { text: "已暂挂", tone: "warning" };
  }
  if (
    status === "running" &&
    (subState === "waiting_child" ||
      (Array.isArray(task?.waiting_on) && task!.waiting_on!.length > 0))
  ) {
    return { text: "调度中", tone: "info" };
  }
  switch (status) {
    case "starting":
      return { text: "启动中", tone: "info" };
    case "queued":
      return { text: "排队", tone: "muted" };
    case "running":
      return { text: "在跑", tone: "info" };
    case "cancelling":
      return { text: "取消中", tone: "warning" };
    case "stop_unconfirmed":
      return { text: "停止未确认", tone: "error" };
    case "completed":
      return { text: "完成", tone: "ok" };
    case "completed_unconfirmed":
    case "needs_review":
      return { text: "待核实", tone: "warning" };
    case "failed":
      return { text: "失败", tone: "error" };
    case "cancelled":
      return { text: "已取消", tone: "muted" };
    case "waiting_approval":
      return { text: "等审批", tone: "warning" };
    case "waiting_user":
      return {
        text: isCcNoteTask(task) ? "需手动复制给 claude" : "需手动复制",
        tone: "warning",
      };
    case "taken_over":
      return { text: "已接管", tone: "muted" };
    default:
      return { text: String(status || "未知"), tone: "muted" };
  }
}

export type WorkDerivedStatusWord =
  | "待审批"
  | "等你回复"
  | "停止未确认"
  | "取消中"
  | "调度中"
  | "运行中"
  | "启动中"
  | "已暂挂"
  | "排队"
  | "待核实"
  | "失败"
  | "已取消"
  | "已完成"
  | "空闲";

export interface TaskStuckHint {
  undeliveredCount: number;
  oldestUndeliveredMs: number | null;
  idleMs: number | null;
  label: string | null;
}

/** Informational stuck-round visibility (never auto-kills). */
export function computeTaskStuckHint(
  task: Pick<
    TaskRecord,
    | "status"
    | "inbox"
    | "started_at"
    | "updated_at"
    | "possible_hang"
    | "cpu_stalled_minutes"
  >,
  nowMs = Date.now()
): TaskStuckHint {
  const parts: string[] = [];
  let undeliveredCount = 0;
  let oldestUndeliveredMs: number | null = null;
  const inbox = Array.isArray(task.inbox) ? task.inbox : [];
  for (const m of inbox) {
    if (!m || m.delivered_at) continue;
    undeliveredCount += 1;
    const createdMs = Date.parse(String(m.created_at || ""));
    if (Number.isFinite(createdMs)) {
      const age = Math.max(0, nowMs - createdMs);
      if (oldestUndeliveredMs === null || age > oldestUndeliveredMs) {
        oldestUndeliveredMs = age;
      }
    }
  }
  if (undeliveredCount > 0 && oldestUndeliveredMs !== null && oldestUndeliveredMs >= 5 * 60_000) {
    parts.push(`${undeliveredCount} 条未送达消息 (已等待 ${Math.floor(oldestUndeliveredMs / 60_000)}m)`);
  }

  let idleMs: number | null = null;
  if (task.status === "running" || task.status === "starting") {
    if (task.possible_hang) {
      const stalledMin =
        typeof task.cpu_stalled_minutes === "number" && task.cpu_stalled_minutes > 0
          ? Math.floor(task.cpu_stalled_minutes)
          : 20;
      parts.push(`疑似挂起 (CPU 停滞 ${stalledMin}m)`);
    } else {
      const refStr = task.updated_at || task.started_at;
      const refMs = refStr ? Date.parse(refStr) : NaN;
      if (Number.isFinite(refMs)) {
        idleMs = Math.max(0, nowMs - refMs);
        if (idleMs >= 20 * 60_000) {
          parts.push(`疑似停滞 (已静止 ${Math.floor(idleMs / 60_000)}m)`);
        }
      }
    }
  }

  return {
    undeliveredCount,
    oldestUndeliveredMs,
    idleMs,
    label: parts.length > 0 ? parts.join(" · ") : null,
  };
}

export interface WorkRoundRowModel {
  roundId: string;
  workId: string;
  roundIndex: number;
  taskId: string;
  title: string;
  status: TaskStatus;
  statusLabel: string;
  statusTone: TaskStatusChip["tone"];
  subState: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  timeRangeText: string;
  durationText: string;
  isExecuting: boolean;
  isFinished: boolean;
  isUnread: boolean;
  isCascadeCancelled: boolean;
  cascadeReason: string | null;
  resultUnknown: boolean;
  briefText: string | null;
  resultPath: string | null;
  logPath: string | null;
  errorReason: string | null;
  usage: MonitorTaskUsageDisplay | null;
  usageSummaryText: string | null;
  costText: string | null;
  nativeActivity: NativeActivityRecord | null;
  nativeParallelHidden: boolean;
  inferred: boolean;
}

export interface EffectiveWorkViewEntry {
  workId: string;
  inferred: boolean;
  inferredLabel: string | null;
  statusWord: WorkDerivedStatusWord;
  status: TaskStatus;
  subState: string | null;
  ownerRef: WorkOwnerRef;
  hasExplicitOwnerRef: boolean;
  ownerWorkId: string | null;
  spawnedInRound: string | null;
  isUserOwned: boolean;
  isOwnerUnverified: boolean;
  cli: TaskCliKind | string;
  model: string | null;
  role: TaskRole | string;
  targetNickname: string | null;
  title: string;
  cwd: string | null;
  cliHome: string | null;
  nativeSessionId: string | null;
  sessionKey: string | null;
  cardId: string | null;
  roundIds: string[];
  rounds: WorkRoundSummary[];
  repTask: TaskRecord;
  roundCount: number;
  activeRoundIndex: number;
  queuedRoundCount: number;
  queueIds: string[];
  headRoundId: string;
  latestRoundId: string;
  executingRoundId: string | null;
  hasExecutingRound: boolean;
  replacesWorkId: string | null;
  replacedByWorkId: string | null;
  forkedFrom: string | null;
  lastBlockingReason: WorkBlockingReasonRecord | null;
  waitingOn: string[];
  waitingChildLabel: string | null;
  nativeActivity: NativeActivityRecord | null;
  nativeParallelHidden: boolean;
  usage: TaskFrozenUsageRecord | null;
  createdAt: string;
  updatedAt: string;
  resultUnknown: boolean;
  takenOverUnknown: boolean;
}

export interface EffectiveWorksViewResult {
  works: EffectiveWorkViewEntry[];
  worksById: Map<string, EffectiveWorkViewEntry>;
  roundToWorkId: Map<string, string>;
}

const VALID_WORK_OWNER_KINDS = new Set<WorkOwnerKind>([
  "session",
  "task",
  "card",
  "human",
  "owner_unverified",
]);

export function normalizeWorkOwnerRef(raw: unknown): WorkOwnerRef {
  if (!raw || typeof raw !== "object") {
    return { kind: "owner_unverified", id: null, session_key: null };
  }
  const obj = raw as Record<string, unknown>;
  const rawKind = typeof obj.kind === "string" ? obj.kind.trim() : "";
  const kind: WorkOwnerKind = VALID_WORK_OWNER_KINDS.has(
    rawKind as WorkOwnerKind
  )
    ? (rawKind as WorkOwnerKind)
    : "owner_unverified";
  const id =
    typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : null;
  const sessionKey =
    typeof obj.session_key === "string" && obj.session_key.trim()
      ? obj.session_key.trim()
      : null;
  return { kind, id, session_key: sessionKey };
}

export function isWorkUserOwned(
  ownerRef: WorkOwnerRef | null | undefined
): boolean {
  return Boolean(
    ownerRef && (ownerRef.kind === "human" || ownerRef.kind === "card")
  );
}

export function getEffectiveTaskStatus(
  task: Pick<TaskRecord, "status" | "sub_state">
): TaskStatus {
  const sub =
    typeof task.sub_state === "string" ? task.sub_state.trim() : "";
  if (
    sub === "waiting_approval" &&
    (task.status === "running" ||
      task.status === "queued" ||
      task.status === "waiting_approval")
  ) {
    return "waiting_approval";
  }
  if (
    sub === "waiting_user" &&
    (task.status === "running" ||
      task.status === "queued" ||
      task.status === "waiting_approval" ||
      task.status === "waiting_user")
  ) {
    return "waiting_user";
  }
  return task.status;
}

function workStatusWordToTaskStatus(word: WorkDerivedStatusWord): TaskStatus {
  switch (word) {
    case "待审批":
      return "waiting_approval";
    case "等你回复":
      return "waiting_user";
    case "调度中":
    case "运行中":
      return "running";
    case "排队":
      return "queued";
    case "失败":
      return "failed";
    case "已取消":
      return "cancelled";
    case "已完成":
    case "空闲":
    default:
      return "completed";
  }
}

export function deriveWorkStatus(
  work: Partial<WorkRecord> & {
    round_ids?: string[] | null;
    rounds?: string[] | WorkRoundSummary[] | null;
    queue?: Array<string | Record<string, unknown>> | null;
    queued_rounds?: number | null;
  },
  stateOrTasks: HubState | Pick<HubState, "tasks"> | ReadonlyMap<string, TaskRecord>
): WorkDerivedStatusWord {
  const isMap = stateOrTasks instanceof Map;
  const tasksMap = isMap ? (stateOrTasks as ReadonlyMap<string, TaskRecord>) : null;
  const tasksRecord = isMap ? null : (stateOrTasks as Pick<HubState, "tasks">).tasks ?? {};
  const lookupTask = (id: string): TaskRecord | undefined =>
    tasksMap ? tasksMap.get(id) : tasksRecord?.[id];
  const roundRecords: Array<{
    status: string;
    sub_state?: string | null;
    waiting_on?: string[];
    cascade_cancelled?: boolean;
  }> = [];

  if (Array.isArray(work.round_ids) && work.round_ids.length > 0) {
    for (const rid of work.round_ids) {
      if (typeof rid === "string") {
        const rec = lookupTask(rid);
        if (rec) {
          roundRecords.push(rec);
        }
      }
    }
  } else if (Array.isArray(work.rounds) && work.rounds.length > 0) {
    for (const item of work.rounds) {
      if (typeof item === "string") {
        const rec = lookupTask(item);
        if (rec) {
          roundRecords.push(rec);
        }
      } else if (item && typeof item === "object") {
        const linked =
          (item.task_id ? lookupTask(item.task_id) : undefined) ??
          (item.round_id ? lookupTask(item.round_id) : undefined) ??
          null;
        roundRecords.push(linked ?? item);
      }
    }
  }

  const queueList = Array.isArray(work.queue)
    ? work.queue.filter(
        (q) =>
          (typeof q === "string" && q.trim().length > 0) ||
          Boolean(q && typeof q === "object")
      )
    : [];
  const hasQueued =
    queueList.length > 0 ||
    (typeof work.queued_rounds === "number" && work.queued_rounds > 0);

  let hasWaitingApproval = false;
  let hasWaitingUser = false;
  let hasWaitingChild = false;
  let hasRunning = false;
  let hasQueuedRound = hasQueued;

  for (const r of roundRecords) {
    const st = String(r.status || "");
    const sub = typeof r.sub_state === "string" ? r.sub_state.trim() : "";
    const waitingOn = r.waiting_on;
    if (
      st === "waiting_approval" ||
      ((st === "running" || st === "queued") && sub === "waiting_approval")
    ) {
      hasWaitingApproval = true;
    }
    if (
      st === "waiting_user" ||
      ((st === "running" ||
        st === "queued" ||
        st === "waiting_approval") &&
        sub === "waiting_user")
    ) {
      hasWaitingUser = true;
    }
    if (
      st === "running" &&
      (sub === "waiting_child" ||
        (Array.isArray(waitingOn) && waitingOn.length > 0))
    ) {
      hasWaitingChild = true;
    }
    if (st === "running") {
      hasRunning = true;
    }
    if (st === "queued") {
      hasQueuedRound = true;
    }
  }

  if (hasWaitingApproval) {
    return "待审批";
  }
  if (hasWaitingUser) {
    return "等你回复";
  }
  if (hasWaitingChild) {
    return "调度中";
  }
  if (hasRunning) {
    return "运行中";
  }
  if (hasQueuedRound) {
    return "排队";
  }

  const nonCascade = roundRecords.filter((r) => !r.cascade_cancelled);
  const decisive =
    nonCascade.length > 0
      ? nonCascade[nonCascade.length - 1]
      : roundRecords.length > 0
      ? roundRecords[roundRecords.length - 1]
      : null;

  const blocking = work.last_blocking_reason ?? work.blocking_reason ?? null;
  const blockingReason =
    blocking && typeof blocking.reason === "string" ? blocking.reason : "";

  if (!decisive) {
    if (blockingReason && blockingReason !== "cancelled") {
      return "失败";
    }
    if (blockingReason === "cancelled") {
      return "已取消";
    }
    const rawWStatus = typeof work.status === "string" ? work.status.trim() : "";
    if (rawWStatus === "failed") {
      return "失败";
    }
    if (rawWStatus === "cancelled") {
      return "已取消";
    }
    if (rawWStatus === "completed" || rawWStatus === "taken_over") {
      return "已完成";
    }
    return "空闲";
  }

  const decStatus = String(decisive.status || "");
  if (decStatus === "failed" || (blockingReason && blockingReason !== "cancelled")) {
    return "失败";
  }
  if (decStatus === "cancelled" || blockingReason === "cancelled") {
    return "已取消";
  }
  if (decStatus === "completed" || decStatus === "taken_over") {
    return "已完成";
  }
  return "空闲";
}

function normFsPathForMigration(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    return "";
  }
  return raw.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function inferOwnerRefForLegacyRoot(
  rootTask: TaskRecord,
  chainRoundIds: ReadonlySet<string>,
  tasksMap: Record<string, TaskRecord>
): { ownerRef: WorkOwnerRef; spawnedInRound: string | null } {
  if (rootTask.owner_ref && typeof rootTask.owner_ref === "object") {
    return {
      ownerRef: normalizeWorkOwnerRef(rootTask.owner_ref),
      spawnedInRound: null,
    };
  }
  const cleanPt =
    typeof rootTask.parent_task_id === "string" &&
    rootTask.parent_task_id.trim()
      ? rootTask.parent_task_id.trim()
      : null;
  const cleanPskey =
    typeof rootTask.parent_session_key === "string" &&
    rootTask.parent_session_key.trim()
      ? rootTask.parent_session_key.trim()
      : null;
  const cleanCid =
    typeof rootTask.card_id === "string" && rootTask.card_id.trim()
      ? rootTask.card_id.trim()
      : null;

  if (cleanPt && !chainRoundIds.has(cleanPt) && tasksMap[cleanPt]) {
    return {
      ownerRef: { kind: "task", id: cleanPt, session_key: cleanPskey },
      spawnedInRound: cleanPt,
    };
  }

  const rawRec = rootTask as unknown as Record<string, unknown>;
  const authCaller = String(rawRec.auth_caller || "").trim().toLowerCase();
  const reqBy = String(rootTask.requested_by || "").trim().toLowerCase();
  if (authCaller === "human" || (!cleanPskey && !cleanCid && reqBy === "user")) {
    return {
      ownerRef: { kind: "human", id: null, session_key: cleanPskey },
      spawnedInRound: null,
    };
  }
  if (cleanPskey) {
    return {
      ownerRef: { kind: "session", id: cleanPskey, session_key: cleanPskey },
      spawnedInRound: null,
    };
  }
  if (cleanCid) {
    return {
      ownerRef: { kind: "card", id: cleanCid, session_key: null },
      spawnedInRound: null,
    };
  }
  return {
    ownerRef: { kind: "owner_unverified", id: null, session_key: null },
    spawnedInRound: null,
  };
}

function legacyChainAcceptsCandidate(
  chainRounds: readonly TaskRecord[],
  candidate: TaskRecord,
  consumedFollowupIds: ReadonlySet<string>
): boolean {
  if (chainRounds.length === 0) {
    return false;
  }
  const root = chainRounds[0];
  const lastRound = chainRounds[chainRounds.length - 1];

  // Criterion 2: Same execution stream (non-empty native_session_id, cli, role, cwd)
  const rootNs =
    typeof root.native_session_id === "string"
      ? root.native_session_id.trim()
      : "";
  const candNs =
    typeof candidate.native_session_id === "string"
      ? candidate.native_session_id.trim()
      : "";
  if (!rootNs || !candNs || rootNs !== candNs) {
    return false;
  }
  if (root.cli !== candidate.cli || root.role !== candidate.role) {
    return false;
  }
  const rootCwd = normFsPathForMigration(root.cwd);
  const candCwd = normFsPathForMigration(candidate.cwd);
  if ((rootCwd || candCwd) && rootCwd !== candCwd) {
    return false;
  }

  // Criterion 1: Explicit parent_task_id inside chain OR matching follow-up entry
  const chainIds = new Set(chainRounds.map((r) => r.task_id));
  const candParentId =
    typeof candidate.parent_task_id === "string" &&
    candidate.parent_task_id.trim()
      ? candidate.parent_task_id.trim()
      : null;
  const candFollowupId =
    typeof candidate.followup_id === "string" && candidate.followup_id.trim()
      ? candidate.followup_id.trim()
      : null;
  let linkedParent: TaskRecord | null = null;
  if (candParentId && chainIds.has(candParentId)) {
    linkedParent =
      chainRounds.find((r) => r.task_id === candParentId) ?? null;
  }
  let linkedViaFollowup = false;
  if (candFollowupId && !consumedFollowupIds.has(candFollowupId)) {
    for (const r of chainRounds) {
      if (!Array.isArray(r.followups)) {
        continue;
      }
      for (const f of r.followups) {
        const fid =
          typeof f?.followup_id === "string" ? f.followup_id.trim() : "";
        const fst = String(
          (f as unknown as Record<string, unknown>)?.status || ""
        );
        if (fid === candFollowupId && fst !== "denied") {
          linkedViaFollowup = true;
          if (!linkedParent) {
            linkedParent = r;
          }
          break;
        }
      }
      if (linkedViaFollowup) {
        break;
      }
    }
  }
  if (!linkedParent && !linkedViaFollowup) {
    return false;
  }

  // Criterion 3 & 4: Sequential execution & temporal continuity (non-overlapping forks stay separate)
  if (isActiveTaskStatus(lastRound.status)) {
    return false;
  }
  const candStartMs = parseMonitorIsoMs(
    candidate.started_at || candidate.created_at
  );
  const lastEndMs = parseMonitorIsoMs(lastRound.ended_at);
  if (candStartMs !== null && lastEndMs !== null && candStartMs < lastEndMs - 1000) {
    return false;
  }
  if (linkedParent) {
    if (isActiveTaskStatus(linkedParent.status)) {
      return false;
    }
    const parentEndMs = parseMonitorIsoMs(linkedParent.ended_at);
    if (
      candStartMs !== null &&
      parentEndMs !== null &&
      candStartMs < parentEndMs - 1000
    ) {
      return false;
    }
  }

  return true;
}

function resolveWaitingChildLabelForWork(
  waitingOn: readonly string[],
  worksById: ReadonlyMap<string, EffectiveWorkViewEntry>,
  roundToWorkId: ReadonlyMap<string, string>,
  tasksMap: Record<string, TaskRecord>
): string | null {
  if (!Array.isArray(waitingOn) || waitingOn.length === 0) {
    return null;
  }
  const names: string[] = [];
  for (const widOrTid of waitingOn) {
    const clean = String(widOrTid ?? "").trim();
    if (!clean) {
      continue;
    }
    const resolvedWid = roundToWorkId.get(clean) ?? clean;
    const childWork = worksById.get(resolvedWid);
    if (childWork) {
      const label =
        getCanonicalCliLabel(childWork.cli) || childWork.title || childWork.workId;
      if (label && !names.includes(label)) {
        names.push(label);
      }
      continue;
    }
    const childTask = tasksMap[clean];
    if (childTask) {
      const label =
        getCanonicalCliLabel(childTask.cli) ||
        (childTask.title || "").trim() ||
        clean;
      if (label && !names.includes(label)) {
        names.push(label);
      }
      continue;
    }
    if (!names.includes(clean)) {
      names.push(clean);
    }
  }
  return names.length > 0 ? `调度中 · ${names.slice(0, 2).join("、")}` : "调度中";
}

function pickRepresentativeRoundTask(
  work: Partial<WorkRecord>,
  rounds: readonly WorkRoundSummary[],
  tasksMap: Record<string, TaskRecord>,
  fallbackStatusWord: WorkDerivedStatusWord
): { repTask: TaskRecord; activeRoundIndex: number } {
  const findTask = (r: WorkRoundSummary): TaskRecord | null => {
    const tid = (r.task_id || r.round_id || "").trim();
    return tid && tasksMap[tid] ? tasksMap[tid] : null;
  };
  const roundToSynthTask = (r: WorkRoundSummary): TaskRecord => {
    const found = findTask(r);
    if (found) {
      return found;
    }
    const ownerRef = work.owner_ref
      ? normalizeWorkOwnerRef(work.owner_ref)
      : undefined;
    return {
      task_id: r.task_id || r.round_id,
      parent_task_id: r.parent_task_id ?? null,
      parent_session_key:
        ownerRef?.kind === "session" ? ownerRef.id : work.owner_session_key ?? null,
      card_id: work.card_id ?? work.owner_card_id ?? null,
      cli: ((work.cli as TaskCliKind) || "codex"),
      model: work.model ?? null,
      role: ((work.role as TaskRole) || "worker"),
      cwd: work.cwd || "",
      cli_home: work.cli_home ?? null,
      native_session_id: work.native_session_id ?? null,
      session_key: work.session_key ?? null,
      writer: null,
      status: r.status || workStatusWordToTaskStatus(fallbackStatusWord),
      created_at: r.created_at || work.created_at || "",
      started_at: r.started_at ?? work.started_at ?? null,
      ended_at: r.ended_at ?? work.ended_at ?? null,
      exit_code: r.exit_code ?? null,
      retries: 0,
      wrapper_pid: null,
      wrapper_started_at_ms: null,
      brief_path: r.brief_path ?? null,
      result_path: r.result_path ?? null,
      log_path: r.log_path ?? null,
      title: r.brief_text || work.title || r.round_id || work.work_id || "后台工作",
      last_message_excerpt: r.last_message_excerpt ?? null,
      error_reason: r.error_reason ?? null,
      updated_at: work.updated_at || r.ended_at || r.started_at || r.created_at || "",
      target_nickname: work.target_nickname ?? null,
      target_snapshot: work.target_snapshot ?? null,
      requested_by: r.requested_by ?? work.requested_by ?? null,
      work_id: work.work_id ?? null,
      round_id: r.round_id,
      round_index: r.round_index,
      owner_ref: ownerRef ?? null,
      sub_state: r.sub_state ?? work.sub_state ?? null,
      waiting_on: r.waiting_on ?? work.waiting_on,
      native_activity: r.native_activity ?? work.native_activity ?? null,
      usage: r.usage ?? work.usage ?? null,
    };
  };

  if (rounds.length === 0) {
    const wid = work.work_id || work.root_task_id || "work_empty";
    const ownerRef = work.owner_ref
      ? normalizeWorkOwnerRef(work.owner_ref)
      : undefined;
    return {
      repTask: {
        task_id: work.root_task_id || wid,
        parent_task_id: null,
        parent_session_key:
          ownerRef?.kind === "session" ? ownerRef.id : work.owner_session_key ?? null,
        card_id: work.card_id ?? work.owner_card_id ?? null,
        cli: ((work.cli as TaskCliKind) || "codex"),
        model: work.model ?? null,
        role: ((work.role as TaskRole) || "worker"),
        cwd: work.cwd || "",
        cli_home: work.cli_home ?? null,
        native_session_id: work.native_session_id ?? null,
        session_key: work.session_key ?? null,
        writer: null,
        status: workStatusWordToTaskStatus(fallbackStatusWord),
        created_at: work.created_at || "",
        started_at: work.started_at ?? null,
        ended_at: work.ended_at ?? null,
        exit_code: null,
        retries: 0,
        wrapper_pid: null,
        wrapper_started_at_ms: null,
        brief_path: null,
        result_path: null,
        log_path: null,
        title: work.title || wid,
        last_message_excerpt: null,
        error_reason: null,
        updated_at: work.updated_at || work.created_at || "",
        target_nickname: work.target_nickname ?? null,
        target_snapshot: work.target_snapshot ?? null,
        requested_by: work.requested_by ?? null,
        work_id: wid,
        owner_ref: ownerRef ?? null,
        sub_state: work.sub_state ?? null,
        waiting_on: work.waiting_on,
        native_activity: work.native_activity ?? null,
        usage: work.usage ?? null,
      },
      activeRoundIndex: 1,
    };
  }

  // Prefer executing round matching priority (waiting_approval > waiting_user > running > queued)
  const rank = (r: WorkRoundSummary): number => {
    const eff = getEffectiveTaskStatus({
      status: r.status,
      sub_state: r.sub_state,
    });
    if (eff === "waiting_approval") {
      return 0;
    }
    if (eff === "waiting_user") {
      return 1;
    }
    if (eff === "running") {
      return 2;
    }
    if (eff === "queued") {
      return 3;
    }
    return 4;
  };
  let bestIdx = -1;
  let bestRank = 4;
  for (let i = 0; i < rounds.length; i++) {
    const rk = rank(rounds[i]);
    if (rk < bestRank) {
      bestRank = rk;
      bestIdx = i;
    }
  }
  if (bestIdx >= 0) {
    return {
      repTask: roundToSynthTask(rounds[bestIdx]),
      activeRoundIndex: rounds[bestIdx].round_index || bestIdx + 1,
    };
  }

  const nonCascade = rounds.filter((r) => !r.cascade_cancelled);
  const picked =
    nonCascade.length > 0
      ? nonCascade[nonCascade.length - 1]
      : rounds[rounds.length - 1];
  return {
    repTask: roundToSynthTask(picked),
    activeRoundIndex: picked.round_index || rounds.length,
  };
}

export function buildEffectiveWorksView(
  state: HubState,
  options?: {
    cardId?: string;
    unreadTaskIds?: Iterable<string>;
  }
): EffectiveWorksViewResult {
  const worksMap = state.works ?? {};
  const tasksMap = state.tasks ?? {};
  const cleanCardFilter =
    typeof options?.cardId === "string" && options.cardId.trim()
      ? options.cardId.trim()
      : null;
  const rawUnread = new Set<string>(
    options?.unreadTaskIds !== undefined
      ? options.unreadTaskIds
      : state.unread_task_ids ?? []
  );

  const coveredRoundIds = new Set<string>();
  const roundToWorkId = new Map<string, string>();
  const entries: EffectiveWorkViewEntry[] = [];

  const toRoundSummary = (
    wid: string,
    rid: string,
    trec: TaskRecord | null,
    roundIdx: number,
    rawRound?: Partial<WorkRoundSummary> | null,
    isInferred: boolean = false
  ): WorkRoundSummary => {
    const status = (rawRound?.status ?? trec?.status ?? "completed") as TaskStatus;
    const subState = rawRound?.sub_state ?? trec?.sub_state ?? null;
    const tid = (rawRound?.task_id ?? trec?.task_id ?? rid).trim();
    return {
      round_id: rid,
      work_id: wid,
      round_index: rawRound?.round_index ?? rawRound?.round_no ?? roundIdx,
      round_no: rawRound?.round_no ?? rawRound?.round_index ?? roundIdx,
      task_id: tid,
      status,
      sub_state: subState,
      blocking_reason: rawRound?.blocking_reason ?? trec?.blocking_reason ?? null,
      waiting_on: rawRound?.waiting_on ?? trec?.waiting_on,
      created_at: rawRound?.created_at ?? trec?.created_at ?? null,
      started_at: rawRound?.started_at ?? trec?.started_at ?? null,
      ended_at: rawRound?.ended_at ?? trec?.ended_at ?? null,
      parent_task_id: rawRound?.parent_task_id ?? trec?.parent_task_id ?? null,
      exit_code: rawRound?.exit_code ?? trec?.exit_code ?? null,
      error_reason: rawRound?.error_reason ?? trec?.error_reason ?? null,
      last_message_excerpt:
        rawRound?.last_message_excerpt ?? trec?.last_message_excerpt ?? null,
      brief_text: rawRound?.brief_text ?? trec?.title ?? null,
      brief_path: rawRound?.brief_path ?? trec?.brief_path ?? null,
      result_path: rawRound?.result_path ?? trec?.result_path ?? null,
      log_path: rawRound?.log_path ?? trec?.log_path ?? null,
      usage: rawRound?.usage ?? trec?.usage ?? null,
      start_receipt: rawRound?.start_receipt ?? trec?.start_receipt ?? null,
      native_activity: rawRound?.native_activity ?? trec?.native_activity ?? null,
      requested_by: rawRound?.requested_by ?? trec?.requested_by ?? null,
      unread: Boolean(rawRound?.unread || rawUnread.has(rid) || rawUnread.has(tid)),
      inferred: rawRound?.inferred ?? isInferred,
      cascade_cancelled: Boolean(
        rawRound?.cascade_cancelled ?? trec?.cascade_cancelled
      ),
      cascade_reason: rawRound?.cascade_reason ?? trec?.cascade_reason ?? null,
      result_unknown: Boolean(
        rawRound?.result_unknown ?? status === "taken_over"
      ),
    };
  };

  // 1. Native works from state.works
  for (const [wid, wobj] of Object.entries(worksMap)) {
    if (!wobj || typeof wobj !== "object") {
      continue;
    }
    const workId = (wobj.work_id || wid).trim();
    if (!workId) {
      continue;
    }
    const rounds: WorkRoundSummary[] = [];
    const roundIds: string[] = [];

    if (Array.isArray(wobj.round_ids) && wobj.round_ids.length > 0) {
      for (let i = 0; i < wobj.round_ids.length; i++) {
        const rid = String(wobj.round_ids[i] || "").trim();
        if (!rid) {
          continue;
        }
        roundIds.push(rid);
        coveredRoundIds.add(rid);
        roundToWorkId.set(rid, workId);
        const trec = tasksMap[rid] ?? null;
        rounds.push(toRoundSummary(workId, rid, trec, i + 1, null, false));
      }
    } else if (Array.isArray(wobj.rounds) && wobj.rounds.length > 0) {
      for (let i = 0; i < wobj.rounds.length; i++) {
        const item = wobj.rounds[i];
        if (typeof item === "string") {
          const rid = item.trim();
          if (!rid) {
            continue;
          }
          roundIds.push(rid);
          coveredRoundIds.add(rid);
          roundToWorkId.set(rid, workId);
          rounds.push(
            toRoundSummary(workId, rid, tasksMap[rid] ?? null, i + 1, null, false)
          );
        } else if (item && typeof item === "object") {
          const rid = String(item.round_id || item.task_id || `r_${i + 1}`).trim();
          const tid = String(item.task_id || rid).trim();
          roundIds.push(rid);
          coveredRoundIds.add(rid);
          roundToWorkId.set(rid, workId);
          if (tid) {
            coveredRoundIds.add(tid);
            roundToWorkId.set(tid, workId);
          }
          rounds.push(
            toRoundSummary(workId, rid, tasksMap[tid] ?? null, i + 1, item, false)
          );
        }
      }
    }

    const workCardId =
      typeof wobj.card_id === "string" && wobj.card_id.trim()
        ? wobj.card_id.trim()
        : typeof wobj.owner_card_id === "string" && wobj.owner_card_id.trim()
        ? wobj.owner_card_id.trim()
        : rounds[0] && tasksMap[rounds[0].task_id ?? rounds[0].round_id]?.card_id
        ? tasksMap[rounds[0].task_id ?? rounds[0].round_id].card_id
        : null;
    if (cleanCardFilter && workCardId !== cleanCardFilter) {
      continue;
    }

    const hasExplicitOwnerRef = Boolean(
      wobj.owner_ref && typeof wobj.owner_ref === "object"
    );
    const ownerRef = normalizeWorkOwnerRef(wobj.owner_ref);
    const isUserOwned = isWorkUserOwned(ownerRef);
    const isOwnerUnverified = ownerRef.kind === "owner_unverified";
    for (const r of rounds) {
      r.unread = isUserOwned && Boolean(r.unread);
    }

    const statusWord = deriveWorkStatus(wobj, state);
    const { repTask, activeRoundIndex } = pickRepresentativeRoundTask(
      wobj,
      rounds,
      tasksMap,
      statusWord
    );
    const queueIds = Array.isArray(wobj.queue)
      ? wobj.queue.map((q) =>
          typeof q === "string"
            ? q
            : String((q as Record<string, unknown>)?.followup_id || "queued")
        )
      : [];
    const queuedRoundCount = Math.max(
      queueIds.length,
      typeof wobj.queued_rounds === "number" && Number.isFinite(wobj.queued_rounds)
        ? Math.max(0, Math.floor(wobj.queued_rounds))
        : 0
    );
    const executingRound = rounds.find(
      (r) =>
        r.status === "running" ||
        r.status === "waiting_approval" ||
        r.status === "waiting_user"
    );
    const waitingOn = Array.from(
      new Set([
        ...(Array.isArray(wobj.waiting_on) ? wobj.waiting_on : []),
        ...(Array.isArray(repTask.waiting_on) ? repTask.waiting_on : []),
      ])
    );
    const nativeActivity =
      wobj.native_activity ?? repTask.native_activity ?? null;
    const cliStr = String(wobj.cli || repTask.cli || "codex");
    const nativeParallelHidden = Boolean(
      (cliStr === "claude" || cliStr === "claude_note" || cliStr === "agy") &&
        ((nativeActivity?.subagents_active ?? 0) > 0 ||
          nativeActivity?.active === true)
    );

    entries.push({
      workId,
      inferred: Boolean(wobj.inferred || wobj.work_inferred),
      inferredLabel:
        wobj.inferred || wobj.work_inferred
          ? wobj.inferred_label || "历史推断"
          : null,
      statusWord,
      status: workStatusWordToTaskStatus(statusWord),
      subState:
        (executingRound?.sub_state ?? wobj.sub_state ?? repTask.sub_state) ||
        null,
      ownerRef,
      hasExplicitOwnerRef,
      ownerWorkId:
        typeof wobj.owner_work_id === "string" && wobj.owner_work_id.trim()
          ? wobj.owner_work_id.trim()
          : null,
      spawnedInRound:
        typeof wobj.spawned_in_round === "string" && wobj.spawned_in_round.trim()
          ? wobj.spawned_in_round.trim()
          : null,
      isUserOwned,
      isOwnerUnverified,
      cli: cliStr,
      model: wobj.model ?? repTask.model ?? null,
      role: String(wobj.role || repTask.role || "worker"),
      targetNickname:
        (typeof wobj.target_nickname === "string" &&
          wobj.target_nickname.trim()) ||
        (typeof repTask.target_nickname === "string" &&
          repTask.target_nickname.trim()) ||
        (typeof repTask.target_snapshot?.nickname === "string" &&
          repTask.target_snapshot.nickname.trim()) ||
        null,
      title:
        (typeof wobj.title === "string" && wobj.title.trim()) ||
        repTask.title ||
        workId,
      cwd: wobj.cwd ?? repTask.cwd ?? null,
      cliHome: wobj.cli_home ?? repTask.cli_home ?? null,
      nativeSessionId:
        wobj.native_session_id ?? repTask.native_session_id ?? null,
      sessionKey: wobj.session_key ?? repTask.session_key ?? null,
      cardId: workCardId,
      roundIds,
      rounds,
      repTask,
      roundCount: Math.max(
        rounds.length,
        typeof wobj.round_count === "number" ? wobj.round_count : 0
      ),
      activeRoundIndex,
      queuedRoundCount,
      queueIds,
      headRoundId:
        (typeof wobj.head_round_id === "string" && wobj.head_round_id.trim()) ||
        executingRound?.round_id ||
        roundIds[0] ||
        repTask.task_id,
      latestRoundId:
        (typeof wobj.latest_round_id === "string" &&
          wobj.latest_round_id.trim()) ||
        roundIds[roundIds.length - 1] ||
        repTask.task_id,
      executingRoundId: executingRound
        ? executingRound.task_id || executingRound.round_id
        : null,
      hasExecutingRound: Boolean(executingRound),
      replacesWorkId:
        (typeof wobj.replaces === "string" && wobj.replaces.trim()) ||
        (typeof wobj.replaces_work_id === "string" &&
          wobj.replaces_work_id.trim()) ||
        (typeof repTask.replaces === "string" && repTask.replaces.trim()) ||
        null,
      replacedByWorkId:
        (typeof wobj.replaced_by === "string" && wobj.replaced_by.trim()) ||
        (typeof wobj.replaced_by_work_id === "string" &&
          wobj.replaced_by_work_id.trim()) ||
        (typeof repTask.replaced_by === "string" && repTask.replaced_by.trim()) ||
        null,
      forkedFrom:
        typeof wobj.forked_from === "string" && wobj.forked_from.trim()
          ? wobj.forked_from.trim()
          : null,
      lastBlockingReason:
        wobj.last_blocking_reason ?? wobj.blocking_reason ?? null,
      waitingOn,
      waitingChildLabel: null,
      nativeActivity,
      nativeParallelHidden,
      usage: wobj.usage ?? repTask.usage ?? null,
      createdAt:
        wobj.created_at || rounds[0]?.created_at || repTask.created_at || "",
      updatedAt:
        wobj.updated_at ||
        rounds[rounds.length - 1]?.ended_at ||
        repTask.updated_at ||
        "",
      resultUnknown: Boolean(wobj.result_unknown),
      takenOverUnknown: Boolean(wobj.taken_over_unknown),
    });
  }

  // 2. Uncovered legacy tasks -> merge strictly validated continuation chains into inferred works
  const legacyCandidates = Object.values(tasksMap)
    .filter(
      (t): t is TaskRecord =>
        Boolean(t && t.task_id && !coveredRoundIds.has(t.task_id))
    )
    .sort(
      (a, b) =>
        (a.created_at || "").localeCompare(b.created_at || "") ||
        a.task_id.localeCompare(b.task_id)
    );

  const chains: TaskRecord[][] = [];
  const consumedFuPerChain: Array<Set<string>> = [];

  for (const cand of legacyCandidates) {
    let mergedIdx = -1;
    const candPt =
      typeof cand.parent_task_id === "string" && cand.parent_task_id.trim()
        ? cand.parent_task_id.trim()
        : null;
    for (let idx = chains.length - 1; idx >= 0; idx--) {
      if (legacyChainAcceptsCandidate(chains[idx], cand, consumedFuPerChain[idx])) {
        mergedIdx = idx;
        if (candPt && chains[idx].some((r) => r.task_id === candPt)) {
          break;
        }
      }
    }
    const candFuid =
      typeof cand.followup_id === "string" && cand.followup_id.trim()
        ? cand.followup_id.trim()
        : null;
    if (mergedIdx >= 0) {
      chains[mergedIdx].push(cand);
      if (candFuid) {
        consumedFuPerChain[mergedIdx].add(candFuid);
      }
    } else {
      chains.push([cand]);
      const fset = new Set<string>();
      if (candFuid) {
        fset.add(candFuid);
      }
      consumedFuPerChain.push(fset);
    }
  }

  for (let cIdx = 0; cIdx < chains.length; cIdx++) {
    const chain = chains[cIdx];
    const consumedFu = consumedFuPerChain[cIdx];
    const r0 = chain[0];
    const lastR = chain[chain.length - 1];
    const wid =
      typeof r0.work_id === "string" && r0.work_id.trim()
        ? r0.work_id.trim()
        : `work_inferred_${r0.task_id}`;
    const chainIds = chain.map((r) => r.task_id);
    const chainSet = new Set(chainIds);
    for (const rid of chainIds) {
      roundToWorkId.set(rid, wid);
    }

    const workCardId =
      typeof r0.card_id === "string" && r0.card_id.trim()
        ? r0.card_id.trim()
        : null;
    if (cleanCardFilter && workCardId !== cleanCardFilter) {
      continue;
    }

    const hasExplicitOwnerRef = Boolean(
      r0.owner_ref && typeof r0.owner_ref === "object"
    );
    const { ownerRef, spawnedInRound } = inferOwnerRefForLegacyRoot(
      r0,
      chainSet,
      tasksMap
    );
    const isUserOwned = isWorkUserOwned(ownerRef);
    const isOwnerUnverified = ownerRef.kind === "owner_unverified";

    // Deduplicate queued legacy followups
    const seenFuIds = new Set<string>();
    const dedupQueueIds: string[] = [];
    for (let idxR = 0; idxR < chain.length; idxR++) {
      const r = chain[idxR];
      if (!Array.isArray(r.followups)) {
        continue;
      }
      for (const f of r.followups) {
        if (!f || typeof f !== "object") {
          continue;
        }
        const fRec = f as unknown as Record<string, unknown>;
        const fst = String(fRec.status || "");
        if (fst === "denied" || fst === "consumed" || fst === "completed") {
          continue;
        }
        const cleanFid =
          typeof f.followup_id === "string" && f.followup_id.trim()
            ? f.followup_id.trim()
            : "";
        if (cleanFid) {
          if (seenFuIds.has(cleanFid) || consumedFu.has(cleanFid)) {
            continue;
          }
          seenFuIds.add(cleanFid);
        }
        if (cleanFid || idxR === chain.length - 1) {
          dedupQueueIds.push(cleanFid || "queued_followup");
        }
      }
    }

    const workLike = {
      work_id: wid,
      round_ids: chainIds,
      queue: dedupQueueIds,
      last_blocking_reason: lastR.blocking_reason ?? null,
    };
    const statusWord = deriveWorkStatus(workLike, state);
    const rounds = chain.map((r, idx) => {
      const summary = toRoundSummary(wid, r.task_id, r, idx + 1, null, true);
      summary.unread = isUserOwned && Boolean(summary.unread);
      return summary;
    });
    const { repTask, activeRoundIndex } = pickRepresentativeRoundTask(
      workLike,
      rounds,
      tasksMap,
      statusWord
    );
    const executingRound = rounds.find(
      (r) =>
        r.status === "running" ||
        r.status === "waiting_approval" ||
        r.status === "waiting_user"
    );
    const waitingOn = Array.from(
      new Set(
        chain.flatMap((r) => (Array.isArray(r.waiting_on) ? r.waiting_on : []))
      )
    );
    const nativeActivity =
      lastR.native_activity ?? repTask.native_activity ?? null;
    const nativeParallelHidden = Boolean(
      (String(r0.cli) === "claude" ||
        r0.cli === "claude_note" ||
        r0.cli === "agy") &&
        ((nativeActivity?.subagents_active ?? 0) > 0 ||
          nativeActivity?.active === true)
    );
    const isTakenOver = lastR.status === "taken_over";

    entries.push({
      workId: wid,
      inferred: true,
      inferredLabel: "历史推断",
      statusWord,
      status: workStatusWordToTaskStatus(statusWord),
      subState:
        (executingRound?.sub_state ?? repTask.sub_state) || null,
      ownerRef,
      hasExplicitOwnerRef,
      ownerWorkId: null,
      spawnedInRound,
      isUserOwned,
      isOwnerUnverified,
      cli: r0.cli,
      model: lastR.model ?? r0.model ?? null,
      role: r0.role || "worker",
      targetNickname:
        (typeof lastR.target_nickname === "string" &&
          lastR.target_nickname.trim()) ||
        (typeof r0.target_nickname === "string" && r0.target_nickname.trim()) ||
        (typeof repTask.target_snapshot?.nickname === "string" &&
          repTask.target_snapshot.nickname.trim()) ||
        null,
      title: r0.title || repTask.title || wid,
      cwd: r0.cwd || null,
      cliHome: r0.cli_home ?? null,
      nativeSessionId: r0.native_session_id ?? null,
      sessionKey: r0.session_key ?? null,
      cardId: workCardId,
      roundIds: chainIds,
      rounds,
      repTask,
      roundCount: chainIds.length,
      activeRoundIndex,
      queuedRoundCount: dedupQueueIds.length,
      queueIds: dedupQueueIds,
      headRoundId: executingRound?.round_id || chainIds[0],
      latestRoundId: chainIds[chainIds.length - 1],
      executingRoundId: executingRound
        ? executingRound.task_id || executingRound.round_id
        : null,
      hasExecutingRound: Boolean(executingRound),
      replacesWorkId:
        (typeof r0.replaces === "string" && r0.replaces.trim()) || null,
      replacedByWorkId:
        (typeof lastR.replaced_by === "string" && lastR.replaced_by.trim()) ||
        null,
      forkedFrom: null,
      lastBlockingReason: lastR.blocking_reason ?? null,
      waitingOn,
      waitingChildLabel: null,
      nativeActivity,
      nativeParallelHidden,
      usage: lastR.usage ?? repTask.usage ?? null,
      createdAt: r0.created_at || "",
      updatedAt: lastR.updated_at || r0.updated_at || "",
      resultUnknown: isTakenOver,
      takenOverUnknown: isTakenOver,
    });
  }

  const worksById = new Map<string, EffectiveWorkViewEntry>();
  for (const e of entries) {
    worksById.set(e.workId, e);
  }

  // Resolve ownerWorkId and waitingChildLabel
  for (const e of entries) {
    if (e.ownerRef.kind === "task" && e.ownerRef.id) {
      e.ownerWorkId =
        e.ownerWorkId ??
        roundToWorkId.get(e.ownerRef.id) ??
        (worksById.has(e.ownerRef.id) ? e.ownerRef.id : null);
    }
    if (e.statusWord === "调度中" || e.waitingOn.length > 0) {
      e.waitingChildLabel = resolveWaitingChildLabelForWork(
        e.waitingOn,
        worksById,
        roundToWorkId,
        tasksMap
      );
    }
  }

  entries.sort(
    (a, b) =>
      a.createdAt.localeCompare(b.createdAt) || a.workId.localeCompare(b.workId)
  );

  return {
    works: entries,
    worksById,
    roundToWorkId,
  };
}

/** `worksView` lets a caller that asks for many tasks pass the view it already built from the same state. */
export function resolveTaskOwnerRef(
  state: HubState,
  taskOrWorkId: string | TaskRecord,
  worksView?: EffectiveWorksViewResult
): WorkOwnerRef {
  const works = state.works ?? {};
  const tasks = state.tasks ?? {};
  let task: TaskRecord | null = null;
  let cleanId = "";

  if (typeof taskOrWorkId === "string") {
    cleanId = taskOrWorkId.trim();
    if (!cleanId) {
      return { kind: "owner_unverified", id: null, session_key: null };
    }
    if (works[cleanId]) {
      return normalizeWorkOwnerRef(works[cleanId].owner_ref);
    }
    if (tasks[cleanId]) {
      task = tasks[cleanId];
    } else if (cleanId.startsWith("work_inferred_")) {
      const ev = worksView ?? buildEffectiveWorksView(state);
      const found = ev.worksById.get(cleanId);
      if (found) {
        return found.ownerRef;
      }
      return { kind: "owner_unverified", id: null, session_key: null };
    } else {
      return { kind: "owner_unverified", id: null, session_key: null };
    }
  } else if (taskOrWorkId && typeof taskOrWorkId === "object") {
    task = taskOrWorkId;
    cleanId = String(task.task_id || "").trim();
  } else {
    return { kind: "owner_unverified", id: null, session_key: null };
  }

  if (task.work_id && works[task.work_id]) {
    return normalizeWorkOwnerRef(works[task.work_id].owner_ref);
  }
  if (cleanId) {
    for (const w of Object.values(works)) {
      if (!w || typeof w !== "object") {
        continue;
      }
      if (
        (Array.isArray(w.round_ids) && w.round_ids.includes(cleanId)) ||
        (Array.isArray(w.rounds) &&
          w.rounds.some((r) =>
            typeof r === "string"
              ? r === cleanId
              : r?.round_id === cleanId || r?.task_id === cleanId
          ))
      ) {
        return normalizeWorkOwnerRef(w.owner_ref);
      }
    }
  }
  if (task.owner_ref && typeof task.owner_ref === "object") {
    return normalizeWorkOwnerRef(task.owner_ref);
  }

  // Resolve merged inferred work so follow-up rounds inherit root owner_ref
  if (cleanId && tasks[cleanId]) {
    const ev = worksView ?? buildEffectiveWorksView(state);
    const wid = ev.roundToWorkId.get(cleanId);
    const ew = wid ? ev.worksById.get(wid) : undefined;
    if (ew) {
      return ew.ownerRef;
    }
  }

  const pt =
    typeof task.parent_task_id === "string" && task.parent_task_id.trim()
      ? task.parent_task_id.trim()
      : null;
  const pskey =
    typeof task.parent_session_key === "string" &&
    task.parent_session_key.trim()
      ? task.parent_session_key.trim()
      : null;
  if (pt) {
    return { kind: "task", id: pt, session_key: pskey };
  }
  if (pskey) {
    return { kind: "session", id: pskey, session_key: pskey };
  }
  const cid =
    typeof task.card_id === "string" && task.card_id.trim()
      ? task.card_id.trim()
      : null;
  if (cid) {
    return { kind: "card", id: cid, session_key: null };
  }
  if (String(task.requested_by || "").trim().toLowerCase() === "user") {
    return { kind: "human", id: null, session_key: null };
  }
  return { kind: "owner_unverified", id: null, session_key: null };
}

export function isTaskUserOwned(
  state: HubState,
  taskOrWorkId: string | TaskRecord,
  worksView?: EffectiveWorksViewResult
): boolean {
  return isWorkUserOwned(resolveTaskOwnerRef(state, taskOrWorkId, worksView));
}

export function filterUserOwnedUnreadIds(
  state: HubState,
  unreadIds?: Iterable<string>
): string[] {
  const source = unreadIds ?? state.unread_task_ids ?? [];
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const rawId of source) {
    const clean = typeof rawId === "string" ? rawId.trim() : "";
    if (!clean || seen.has(clean)) {
      continue;
    }
    seen.add(clean);
    if (isTaskUserOwned(state, clean)) {
      kept.push(clean);
    }
  }
  return kept;
}

export interface CardTaskRowModel {
  taskId: string;
  parentTaskId: string | null;
  cardId: string;
  cli: TaskCliKind;
  visual: CliVisual;
  model: string;
  modelNickname: string;
  targetNickname: string | null;
  role: TaskRole;
  title: string;
  status: TaskStatus;
  statusText: string;
  statusTone: TaskStatusChip["tone"];
  elapsedText: string;
  tooltip: string;
  partialPermissionDenied: boolean;
  permissionWarning: string | null;
  isRunning: boolean;
  isClaudeNote: boolean;
  isHandoff: boolean;
  isUnread: boolean;
  hasChildren: boolean;
  childCount: number;
  followupQueueCount: number;
  isOlderCompleted: boolean;
  resultPath: string | null;
  logPath: string | null;
  sessionKey: string | null;
  nativeSessionId: string | null;
  cliHome: string | null;
  handoffBatchId: string | null;
  handoffItemId: string | null;
  handoffTargetKey: string | null;
  createdAt: string;
  inboxUnackedCount: number;
  inboxDeliveredCount: number;
  inboxTotalCount: number;
  inboxLastDeliveredAt: string | null;
  inboxLastDeliveredTimeText: string | null;
  inboxHoverText: string;
  canSendMessage: boolean;
  canSendUnified: boolean;
  roundtableLock?: RoundtableMemberLockInfo | null;
  hasExecutingRound: boolean;
  executingRoundId: string | null;
  workId: string;
  ownerRef: WorkOwnerRef;
  ownerWorkId: string | null;
  isUserOwned: boolean;
  isOwnerUnverified: boolean;
  workInferred: boolean;
  inferredLabel: string | null;
  workStatusWord: WorkDerivedStatusWord;
  roundCount: number;
  activeRoundIndex: number;
  queuedRoundCount: number;
  roundBadgeText: string | null;
  rounds: WorkRoundRowModel[];
  replacesWorkId: string | null;
  replacedByWorkId: string | null;
  lineageTags: string[];
  waitingChildLabel: string | null;
  nativeActivity: NativeActivityRecord | null;
  nativeParallelHidden: boolean;
  etaSummaryText: string | null;
  isOverdue?: boolean;
  overrunText?: string | null;
  deadlineAt?: string | null;
  costSummaryText: string | null;
}

export interface CardTaskTreeNode {
  row: CardTaskRowModel;
  depth: number;
  isLastChild: boolean;
  ancestorHasNextSibling: boolean[];
  children: CardTaskTreeNode[];
}

export interface CardTaskTreeResult {
  taskTree: CardTaskTreeNode[];
  olderCompletedTree: CardTaskTreeNode[];
  topTaskTree: CardTaskTreeNode[];
  finishedTaskTree: CardTaskTreeNode[];
  finishedTaskCount: number;
  finishedUnreadCount: number;
  hasFinishedUnread: boolean;
  allRows: CardTaskRowModel[];
  unreadCount: number;
}

/**
 * Return true if a root task status stays at the top of the card background section.
 */
export function isTopTaskRootStatus(status: TaskStatus): boolean {
  switch (status) {
    case "running":
    case "queued":
    case "waiting_approval":
    case "waiting_user":
      return true;
    case "failed":
    case "completed":
    case "cancelled":
    case "taken_over":
      return false;
    default:
      return false;
  }
}

function countTaskTreeStats(nodes: readonly CardTaskTreeNode[]): {
  total: number;
  unread: number;
} {
  let total = 0;
  let unread = 0;
  const walk = (node: CardTaskTreeNode): void => {
    total += 1;
    if (node.row.isUnread) {
      unread += 1;
    }
    for (const child of node.children) {
      walk(child);
    }
  };
  for (const root of nodes) {
    walk(root);
  }
  return { total, unread };
}

export interface DelegateResumeOption {
  value: string;
  label: string;
  kind: "new" | "member" | "task";
  sessionKey?: string;
  nativeSessionId?: string;
  taskId?: string;
}

export interface TaskCompletionTransitions {
  nextStatuses: Map<string, TaskStatus>;
  nextAttentionEventIds: Map<string, string | null>;
  newlyUnreadIds: string[];
  notificationsToFire: TaskRecord[];
  attentionEvents: TaskRecord[];
}

export interface TaskInboxSummary {
  inboxUnackedCount: number;
  inboxDeliveredCount: number;
  inboxTotalCount: number;
  inboxLastDeliveredAt: string | null;
  inboxLastDeliveredTimeText: string | null;
  inboxHoverText: string;
  canSendMessage: boolean;
}

export function computeTaskInboxSummary(
  task: TaskRecord,
  nowMs: number = Date.now()
): TaskInboxSummary {
  const rawInbox = Array.isArray(task.inbox) ? task.inbox : [];
  let inboxUnackedCount = 0;
  let inboxDeliveredCount = 0;
  let inboxTotalCount = 0;
  let inboxLastDeliveredAt: string | null = null;
  let latestDeliveredMs = -Infinity;

  for (const item of rawInbox) {
    if (!item || typeof item !== "object") {
      continue;
    }
    inboxTotalCount += 1;
    const rawDelivered =
      typeof (item as TaskInboxMessageRecord).delivered_at === "string"
        ? (item as TaskInboxMessageRecord).delivered_at!.trim()
        : "";
    if (!rawDelivered) {
      inboxUnackedCount += 1;
      continue;
    }
    inboxDeliveredCount += 1;
    const ms = Date.parse(rawDelivered);
    if (Number.isFinite(ms)) {
      if (
        ms > latestDeliveredMs ||
        (ms === latestDeliveredMs &&
          rawDelivered > (inboxLastDeliveredAt ?? ""))
      ) {
        latestDeliveredMs = ms;
        inboxLastDeliveredAt = rawDelivered;
      }
    } else if (inboxLastDeliveredAt === null) {
      inboxLastDeliveredAt = rawDelivered;
    }
  }

  let inboxLastDeliveredTimeText: string | null = null;
  if (inboxLastDeliveredAt) {
    const ms = Date.parse(inboxLastDeliveredAt);
    if (Number.isFinite(ms)) {
      inboxLastDeliveredTimeText = isSameLocalCalendarDay(ms, nowMs)
        ? formatLocalHHMM(ms)
        : formatLocalMonthDayHHMM(ms);
    } else {
      inboxLastDeliveredTimeText = inboxLastDeliveredAt;
    }
  }

  let inboxHoverText = "";
  if (inboxUnackedCount > 0 && inboxDeliveredCount > 0) {
    inboxHoverText = inboxLastDeliveredTimeText
      ? `${inboxUnackedCount} 条未读消息 · 最近已送达 ${inboxLastDeliveredTimeText}`
      : `${inboxUnackedCount} 条未读消息 · 已送达 ${inboxDeliveredCount} 条`;
  } else if (inboxUnackedCount > 0) {
    inboxHoverText = `${inboxUnackedCount} 条未读消息（等待任务读取）`;
  } else if (inboxDeliveredCount > 0) {
    inboxHoverText = inboxLastDeliveredTimeText
      ? `已送达 ${inboxDeliveredCount} 条消息 · ${inboxLastDeliveredTimeText}`
      : `已送达 ${inboxDeliveredCount} 条消息`;
  }

  const cliLower =
    typeof task.cli === "string" ? task.cli.trim().toLowerCase() : "";
  const canSendMessage =
    isActiveTaskStatus(task.status) &&
    !isNoteTaskCli(task.cli) &&
    cliLower !== "claude";

  return {
    inboxUnackedCount,
    inboxDeliveredCount,
    inboxTotalCount,
    inboxLastDeliveredAt,
    inboxLastDeliveredTimeText,
    inboxHoverText,
    canSendMessage,
  };
}

export function buildCardTaskRowModel(
  task: TaskRecord,
  cardId: string,
  nowMs: number = Date.now(),
  options?: {
    isUnread?: boolean;
    hasChildren?: boolean;
    hasActiveChildren?: boolean;
    childCount?: number;
    rosterEntries?: readonly RosterEntry[];
    state?: HubState;
  }
): CardTaskRowModel {
  const chip = getTaskStatusChip(task.status, task);
  const snapNick =
    typeof task.target_snapshot?.nickname === "string"
      ? task.target_snapshot.nickname.trim()
      : "";
  const rawNick =
    typeof task.target_nickname === "string" ? task.target_nickname.trim() : "";
  const snapModel =
    typeof task.target_snapshot?.resolvedModel === "string"
      ? task.target_snapshot.resolvedModel.trim()
      : "";
  const rawModel =
    typeof task.model === "string" && task.model.trim()
      ? task.model.trim()
      : snapModel;
  const model = sanitizeSecondaryModelDisplay(rawModel);
  const isClaudeNote = isNoteTaskCli(task.cli);
  const cliDisplay = getCanonicalCliLabel(task.cli);
  const modelNickname = cliDisplay;
  const targetNickname = cliDisplay;
  const role: TaskRole = task.role ?? "worker";
  const title = (task.title || "").trim() || task.task_id;
  const effStatus = getEffectiveTaskStatus(task);
  const isRunning =
    task.status === "queued" ||
    task.status === "running" ||
    task.status === "waiting_approval";
  const followupQueueCount = Array.isArray(task.followups)
    ? task.followups.length
    : 0;

  let elapsedText = "";
  if (task.ended_at && task.started_at) {
    const startMs = Date.parse(task.started_at);
    const endMs = Date.parse(task.ended_at);
    if (!Number.isNaN(startMs) && !Number.isNaN(endMs) && endMs >= startMs) {
      elapsedText = formatElapsedCn(task.started_at, endMs);
    }
  }
  if (!elapsedText) {
    const refIso =
      isRunning || task.status === "waiting_user"
        ? task.started_at || task.created_at
        : task.ended_at || task.started_at || task.updated_at || task.created_at;
    elapsedText = formatElapsedCn(refIso, nowMs);
  }

  const ageRefIso = task.ended_at || task.updated_at || task.created_at;
  const ageRefMs = ageRefIso ? Date.parse(ageRefIso) : NaN;
  const isOlderCompleted =
    task.status === "completed" &&
    !Number.isNaN(ageRefMs) &&
    nowMs - ageRefMs > TASK_OLDER_THRESHOLD_MS;

  const partialPermissionDenied = Boolean(task.partial_permission_denied);
  const permissionWarning = partialPermissionDenied
    ? typeof task.permission_warning === "string" &&
      task.permission_warning.trim()
      ? task.permission_warning.trim()
      : "部分操作未获授权"
    : null;

  const inbox = computeTaskInboxSummary(task, nowMs);

  const tooltipParts: string[] = [
    title,
    `${modelNickname || model || task.cli} · ${role} · ${chip.text}`,
  ];
  if (inbox.inboxHoverText) {
    tooltipParts.push(inbox.inboxHoverText);
  }
  if (permissionWarning) {
    tooltipParts.push(`警告：${permissionWarning}`);
  }
  if (followupQueueCount > 0) {
    tooltipParts.push(`队列中追加要求：${followupQueueCount} 条`);
  }
  if (task.error_reason) {
    tooltipParts.push(`错误：${task.error_reason}`);
  }
  if (task.last_message_excerpt) {
    tooltipParts.push(task.last_message_excerpt);
  }

  const isExecuting =
    effStatus === "running" ||
    effStatus === "waiting_approval" ||
    effStatus === "waiting_user";
  const singleQueued =
    task.status === "queued" ? 1 : 0;
  const roundsSummary: WorkRoundRowModel[] = [
    {
      roundId: task.round_id || task.task_id,
      workId: task.work_id || `work_inferred_${task.task_id}`,
      roundIndex: task.round_index ?? task.round_no ?? 1,
      taskId: task.task_id,
      title,
      status: effStatus,
      statusLabel: chip.text,
      statusTone: chip.tone,
      subState: task.sub_state ?? null,
      createdAt: task.created_at ?? "",
      startedAt: task.started_at ?? null,
      endedAt: task.ended_at ?? null,
      timeRangeText: elapsedText,
      durationText: elapsedText,
      isExecuting,
      isFinished: !isActiveTaskStatus(effStatus),
      isUnread: Boolean(options?.isUnread),
      isCascadeCancelled: Boolean(task.cascade_cancelled),
      cascadeReason: task.cascade_reason ?? null,
      resultUnknown: task.status === "taken_over",
      briefText: title,
      resultPath: task.result_path ?? null,
      logPath: task.log_path ?? null,
      errorReason: task.error_reason ?? null,
      usage: null,
      usageSummaryText: null,
      costText: null,
      nativeActivity: task.native_activity ?? null,
      nativeParallelHidden: Boolean(
        (String(task.cli) === "claude" ||
          task.cli === "claude_note" ||
          task.cli === "agy") &&
          ((task.native_activity?.subagents_active ?? 0) > 0 ||
            task.native_activity?.active === true)
      ),
      inferred: !task.work_id,
    },
  ];
  const fallbackOwnerRef: WorkOwnerRef = task.owner_ref
    ? normalizeWorkOwnerRef(task.owner_ref)
    : task.parent_task_id
    ? { kind: "task", id: task.parent_task_id, session_key: task.parent_session_key ?? null }
    : task.parent_session_key
    ? { kind: "session", id: task.parent_session_key, session_key: task.parent_session_key }
    : cardId
    ? { kind: "card", id: cardId, session_key: null }
    : String(task.requested_by || "").toLowerCase() === "user"
    ? { kind: "human", id: null, session_key: null }
    : { kind: "owner_unverified", id: null, session_key: null };
  const replacesWorkId =
    typeof task.replaces === "string" && task.replaces.trim()
      ? task.replaces.trim()
      : null;
  const replacedByWorkId =
    typeof task.replaced_by === "string" && task.replaced_by.trim()
      ? task.replaced_by.trim()
      : null;
  const lineageTags: string[] = [];
  if (replacedByWorkId) {
    lineageTags.push("已替代");
  }
  if (replacesWorkId) {
    lineageTags.push(`替代 ${replacesWorkId}`);
  }
  const waitingChildLabel =
    effStatus === "running" &&
    (task.sub_state === "waiting_child" ||
      (Array.isArray(task.waiting_on) && task.waiting_on.length > 0))
      ? Array.isArray(task.waiting_on) && task.waiting_on.length > 0
        ? `调度中 · ${task.waiting_on.slice(0, 2).join("、")}`
        : "调度中"
      : null;

  const etaInfo = computeTaskEtaStatus(task, nowMs, undefined, {
    hasActiveChildren:
      options?.hasActiveChildren ?? hasActiveChildTask(task, null, null),
  });
  const directUsageCost =
    typeof task.usage?.cost_usd === "number" &&
    Number.isFinite(task.usage.cost_usd) &&
    task.usage.cost_usd >= 0
      ? formatUsdCost(task.usage.cost_usd)
      : null;

  const rtLock = options?.state
    ? findActiveRoundtableMemberLock(options.state, task.task_id, task.work_id)
    : null;
  const allowMsg = inbox.canSendMessage && !rtLock;
  const allowUnified =
    !rtLock &&
    !isNoteTaskCli(task.cli) &&
    String(task.cli).trim().toLowerCase() !== "claude";

  return {
    taskId: task.task_id,
    parentTaskId: task.parent_task_id ?? null,
    cardId,
    cli: task.cli,
    visual: getTaskCliVisual(task.cli),
    model,
    modelNickname,
    targetNickname,
    role,
    title,
    status: effStatus,
    statusText: chip.text,
    statusTone: chip.tone,
    elapsedText,
    tooltip: tooltipParts.join("\n"),
    partialPermissionDenied,
    permissionWarning,
    isRunning,
    isClaudeNote,
    isHandoff: isClaudeNote,
    isUnread: Boolean(options?.isUnread),
    hasChildren: Boolean(options?.hasChildren),
    childCount: options?.childCount ?? 0,
    followupQueueCount,
    isOlderCompleted,
    resultPath: task.result_path ?? null,
    logPath: task.log_path ?? null,
    sessionKey: task.session_key ?? null,
    nativeSessionId: task.native_session_id ?? null,
    cliHome: task.cli_home ?? null,
    handoffBatchId: task.handoff_batch_id ?? null,
    handoffItemId: task.handoff_item_id ?? null,
    handoffTargetKey: task.handoff_target_key ?? null,
    createdAt: task.created_at ?? "",
    inboxUnackedCount: inbox.inboxUnackedCount,
    inboxDeliveredCount: inbox.inboxDeliveredCount,
    inboxTotalCount: inbox.inboxTotalCount,
    inboxLastDeliveredAt: inbox.inboxLastDeliveredAt,
    inboxLastDeliveredTimeText: inbox.inboxLastDeliveredTimeText,
    inboxHoverText: inbox.inboxHoverText,
    canSendMessage: allowMsg,
    canSendUnified: allowUnified,
    roundtableLock: rtLock,
    hasExecutingRound: isExecuting,
    executingRoundId: isExecuting ? task.task_id : null,
    workId: task.work_id || `work_inferred_${task.task_id}`,
    ownerRef: fallbackOwnerRef,
    ownerWorkId: task.owner_work_id ?? null,
    isUserOwned: isWorkUserOwned(fallbackOwnerRef),
    isOwnerUnverified: fallbackOwnerRef.kind === "owner_unverified",
    workInferred: !task.work_id,
    inferredLabel: !task.work_id ? "历史推断" : null,
    workStatusWord: deriveWorkStatus(
      {
        work_id: task.work_id || `work_inferred_${task.task_id}`,
        round_ids: [task.task_id],
        queue: followupQueueCount > 0 ? ["queued"] : [],
      },
      { tasks: { [task.task_id]: task } }
    ),
    roundCount: 1,
    activeRoundIndex: 1,
    queuedRoundCount: followupQueueCount + singleQueued * 0,
    roundBadgeText:
      followupQueueCount > 0 ? `第 1 轮 · 后续 ${followupQueueCount} 轮` : null,
    rounds: roundsSummary,
    replacesWorkId,
    replacedByWorkId,
    lineageTags,
    waitingChildLabel,
    nativeActivity: task.native_activity ?? null,
    nativeParallelHidden: roundsSummary[0].nativeParallelHidden,
    etaSummaryText: etaInfo.etaSummaryText,
    isOverdue: etaInfo.isOverdue,
    overrunText: etaInfo.isOverdue
      ? `+${formatCompactEtaDuration(etaInfo.overrunMs / 1000)}`
      : null,
    deadlineAt:
      typeof task.deadline_at === "string" && task.deadline_at.trim()
        ? task.deadline_at.trim()
        : null,
    costSummaryText: directUsageCost,
  };
}

function compareTasksNewestFirst(a: TaskRecord, b: TaskRecord): number {
  const ta = Date.parse(a.created_at || "");
  const tb = Date.parse(b.created_at || "");
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
    return tb - ta;
  }
  const cmp = (b.created_at || "").localeCompare(a.created_at || "");
  if (cmp !== 0) {
    return cmp;
  }
  return b.task_id.localeCompare(a.task_id);
}

function compareTasksOldestFirst(a: TaskRecord, b: TaskRecord): number {
  const ta = Date.parse(a.created_at || "");
  const tb = Date.parse(b.created_at || "");
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
    return ta - tb;
  }
  const cmp = (a.created_at || "").localeCompare(b.created_at || "");
  if (cmp !== 0) {
    return cmp;
  }
  return a.task_id.localeCompare(b.task_id);
}

function isSubtreeAllOlderCompletedAndRead(node: CardTaskTreeNode): boolean {
  if (!node.row.isOlderCompleted || node.row.isUnread) {
    return false;
  }
  return node.children.every(isSubtreeAllOlderCompletedAndRead);
}

export function buildCardTaskTree(
  tasksInput: Record<string, TaskRecord> | readonly TaskRecord[] | null | undefined,
  cardId: string,
  options?: {
    nowMs?: number;
    unreadTaskIds?: ReadonlySet<string> | readonly string[];
    rosterEntries?: readonly RosterEntry[];
  }
): CardTaskTreeResult {
  const nowMs = options?.nowMs ?? Date.now();
  const unreadSet =
    options?.unreadTaskIds instanceof Set
      ? options.unreadTaskIds
      : new Set<string>(options?.unreadTaskIds ?? []);

  const rawList: TaskRecord[] = Array.isArray(tasksInput)
    ? [...tasksInput]
    : tasksInput && typeof tasksInput === "object"
    ? Object.values(tasksInput)
    : [];

  const cardTasks = rawList.filter(
    (t): t is TaskRecord => Boolean(t && t.task_id && t.card_id === cardId)
  );
  const byId = new Map<string, TaskRecord>();
  for (const t of cardTasks) {
    byId.set(t.task_id, t);
  }

  const childrenMap = new Map<string, TaskRecord[]>();
  const rootTasks: TaskRecord[] = [];
  for (const t of cardTasks) {
    const pid =
      typeof t.parent_task_id === "string" && t.parent_task_id.trim()
        ? t.parent_task_id.trim()
        : null;
    if (pid && pid !== t.task_id && byId.has(pid)) {
      const list = childrenMap.get(pid) ?? [];
      list.push(t);
      childrenMap.set(pid, list);
    } else {
      rootTasks.push(t);
    }
  }

  rootTasks.sort(compareTasksNewestFirst);
  for (const list of childrenMap.values()) {
    list.sort(compareTasksOldestFirst);
  }

  const visited = new Set<string>();
  const allRows: CardTaskRowModel[] = [];

  const buildNode = (
    task: TaskRecord,
    depth: number,
    isLastChild: boolean,
    ancestorHasNextSibling: boolean[]
  ): CardTaskTreeNode => {
    visited.add(task.task_id);
    const rawChildren = (childrenMap.get(task.task_id) ?? []).filter(
      (c) => !visited.has(c.task_id)
    );
    const childNodes: CardTaskTreeNode[] = [];
    const childAncestors =
      depth === 0 ? [] : [...ancestorHasNextSibling, !isLastChild];

    // Pre-mark children in a temporary pass? Since DFS mutates visited, filter per step.
    const unvisitedDirectChildren: TaskRecord[] = [];
    for (const c of rawChildren) {
      if (!visited.has(c.task_id)) {
        unvisitedDirectChildren.push(c);
      }
    }
    for (let i = 0; i < unvisitedDirectChildren.length; i++) {
      const childTask = unvisitedDirectChildren[i];
      if (visited.has(childTask.task_id)) {
        continue;
      }
      childNodes.push(
        buildNode(
          childTask,
          depth + 1,
          i === unvisitedDirectChildren.length - 1,
          childAncestors
        )
      );
    }
    if (childNodes.length > 0) {
      for (let i = 0; i < childNodes.length; i++) {
        childNodes[i].isLastChild = i === childNodes.length - 1;
      }
    }

    const row = buildCardTaskRowModel(task, cardId, nowMs, {
      isUnread: unreadSet.has(task.task_id),
      hasChildren: childNodes.length > 0,
      childCount: childNodes.length,
      rosterEntries: options?.rosterEntries,
    });
    allRows.push(row);

    return {
      row,
      depth,
      isLastChild,
      ancestorHasNextSibling,
      children: childNodes,
    };
  };

  const allRootNodes: CardTaskTreeNode[] = [];
  for (let i = 0; i < rootTasks.length; i++) {
    const r = rootTasks[i];
    if (visited.has(r.task_id)) {
      continue;
    }
    allRootNodes.push(buildNode(r, 0, i === rootTasks.length - 1, []));
  }

  // Fallback for disconnected cycles (every member had a parent in the cycle)
  const unvisitedCycles = cardTasks
    .filter((t) => !visited.has(t.task_id))
    .sort(compareTasksNewestFirst);
  for (const cyc of unvisitedCycles) {
    if (visited.has(cyc.task_id)) {
      continue;
    }
    allRootNodes.push(buildNode(cyc, 0, false, []));
  }

  allRootNodes.sort((a, b) =>
    compareTasksNewestFirst(byId.get(a.row.taskId)!, byId.get(b.row.taskId)!)
  );

  for (let i = 0; i < allRootNodes.length; i++) {
    allRootNodes[i].isLastChild = i === allRootNodes.length - 1;
  }

  const taskTree: CardTaskTreeNode[] = [];
  const olderCompletedTree: CardTaskTreeNode[] = [];
  const topTaskTree: CardTaskTreeNode[] = [];
  const finishedTaskTree: CardTaskTreeNode[] = [];
  for (const rootNode of allRootNodes) {
    if (isSubtreeAllOlderCompletedAndRead(rootNode)) {
      olderCompletedTree.push(rootNode);
    } else {
      taskTree.push(rootNode);
    }
    if (isTopTaskRootStatus(rootNode.row.status)) {
      topTaskTree.push(rootNode);
    } else {
      finishedTaskTree.push(rootNode);
    }
  }

  const finishedStats = countTaskTreeStats(finishedTaskTree);
  const unreadCount = allRows.filter((r) => r.isUnread).length;
  return {
    taskTree,
    olderCompletedTree,
    topTaskTree,
    finishedTaskTree,
    finishedTaskCount: finishedStats.total,
    finishedUnreadCount: finishedStats.unread,
    hasFinishedUnread: finishedStats.unread > 0,
    allRows,
    unreadCount,
  };
}

export function computeCardDefaultCwd(
  state: HubState,
  card: CardRecord | null | undefined,
  fallbackCwd?: string
): string {
  const fallback = typeof fallbackCwd === "string" ? fallbackCwd.trim() : "";
  if (!card || !Array.isArray(card.members)) {
    return fallback;
  }
  let bestCwd = "";
  let bestMs = -Infinity;
  let bestIso = "";

  for (const memberKey of card.members) {
    if (typeof memberKey !== "string" || !memberKey.trim()) {
      continue;
    }
    let sess: SessionRecord | undefined;
    if (memberKey.startsWith("term:")) {
      const term = state.terminals[memberKey.slice(5)];
      if (term?.session_key) {
        sess = state.sessions[term.session_key];
      }
    } else {
      sess = state.sessions[memberKey];
    }
    const cwd = typeof sess?.cwd === "string" ? sess.cwd.trim() : "";
    if (!cwd || !sess) {
      continue;
    }
    const ts = sess.last_event_at || sess.updated_at || sess.created_at || "";
    const ms = ts ? Date.parse(ts) : NaN;
    const effectiveMs = Number.isNaN(ms) ? -Infinity : ms;
    if (
      !bestCwd ||
      effectiveMs > bestMs ||
      (effectiveMs === bestMs && ts > bestIso)
    ) {
      bestCwd = cwd;
      bestMs = effectiveMs;
      bestIso = ts;
    }
  }
  return bestCwd || fallback;
}

export function buildDelegateResumeOptions(
  state: HubState,
  card: CardRecord | null | undefined,
  targetCli: TaskCliKind
): DelegateResumeOption[] {
  const options: DelegateResumeOption[] = [
    {
      value: "",
      label: isClaudeNoteTaskCli(targetCli)
        ? "自动选择卡片唯一 claude"
        : isNoteTaskCli(targetCli)
          ? "手动复制（不绑定会话）"
          : "新对话",
      kind: "new",
    },
  ];
  if (!card) {
    return options;
  }

  const expectedCli: CliKind = isNoteTaskCli(targetCli)
    ? "claude"
    : targetCli;
  const seenMemberKeys = new Set<string>();

  for (const rawMember of card.members ?? []) {
    const memberKey = typeof rawMember === "string" ? rawMember.trim() : "";
    if (!memberKey) {
      continue;
    }
    if (memberKey.startsWith("term:")) {
      const tid = memberKey.slice(5);
      const term = state.terminals[tid];
      if (!term) {
        continue;
      }
      if (term.session_key && state.sessions[term.session_key]) {
        const sess = state.sessions[term.session_key];
        if (sess.cli !== expectedCli || seenMemberKeys.has(sess.session_key)) {
          continue;
        }
        seenMemberKeys.add(sess.session_key);
        const baseLabel = resolveSessionDisplayLabel(sess, state.tasks);
        options.push({
          value: `member:${sess.session_key}`,
          label:
            sess.closed || sess.status === "closed"
              ? `${baseLabel}（已关）`
              : baseLabel,
          kind: "member",
          sessionKey: sess.session_key,
        });
        continue;
      }
      if (
        !term.closed &&
        term.cli === expectedCli &&
        isNoteTaskCli(targetCli) &&
        (term.created_by_hub || term.binding_state === "pending_first_turn") &&
        !seenMemberKeys.has(memberKey)
      ) {
        seenMemberKeys.add(memberKey);
        options.push({
          value: `member:${memberKey}`,
          label: `${term.label || tid}（等首问）`,
          kind: "member",
          sessionKey: memberKey,
        });
      }
      continue;
    }

    const sess = state.sessions[memberKey];
    if (!sess || sess.cli !== expectedCli || seenMemberKeys.has(sess.session_key)) {
      continue;
    }
    seenMemberKeys.add(sess.session_key);
    const baseLabel = resolveSessionDisplayLabel(sess, state.tasks);
    options.push({
      value: `member:${sess.session_key}`,
      label:
        sess.closed || sess.status === "closed"
          ? `${baseLabel}（已关）`
          : baseLabel,
      kind: "member",
      sessionKey: sess.session_key,
    });
  }

  if (targetCli === "codex" || targetCli === "agy") {
    const finishedStatuses = new Set<TaskStatus>([
      "completed",
      "failed",
      "cancelled",
      "taken_over",
    ]);
    const finishedTasks = Object.values(state.tasks ?? {})
      .filter(
        (t): t is TaskRecord =>
          Boolean(
            t &&
              t.card_id === card.card_id &&
              t.cli === targetCli &&
              finishedStatuses.has(t.status) &&
              typeof t.native_session_id === "string" &&
              t.native_session_id.trim().length > 0
          )
      )
      .sort((a, b) => {
        const ta = Date.parse(a.ended_at || a.updated_at || a.created_at || "");
        const tb = Date.parse(b.ended_at || b.updated_at || b.created_at || "");
        if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
          return tb - ta;
        }
        return (b.created_at || "").localeCompare(a.created_at || "");
      });

    const seenNativeIds = new Set<string>();
    for (const task of finishedTasks) {
      const natId = task.native_session_id!.trim();
      if (seenNativeIds.has(natId)) {
        continue;
      }
      seenNativeIds.add(natId);
      const chip = getTaskStatusChip(task.status, task);
      options.push({
        value: `task:${natId}`,
        label: `任务：${task.title || task.task_id}（${chip.text}）`,
        kind: "task",
        nativeSessionId: natId,
        taskId: task.task_id,
      });
    }
  }

  return options;
}

export const ATTENTION_TRANSITION_TASK_STATUSES = new Set<TaskStatus>([
  "completed",
  "completed_unconfirmed",
  "needs_review",
  "stop_unconfirmed",
  "failed",
  "waiting_approval",
  "waiting_user",
]);

export function computeTaskCompletionTransitions(
  prevStatuses: ReadonlyMap<string, TaskStatus> | null,
  state: HubState,
  windowCardIds: ReadonlySet<string>,
  notifiedTaskIds: ReadonlySet<string>,
  prevAttentionEventIds?: ReadonlyMap<string, string | null> | null
): TaskCompletionTransitions {
  const nextStatuses = new Map<string, TaskStatus>();
  const nextAttentionEventIds = new Map<string, string | null>();
  const newlyUnreadIds: string[] = [];
  const notificationsToFire: TaskRecord[] = [];
  const attentionEvents: TaskRecord[] = [];
  const tasks = Object.values(state.tasks ?? {})
    .filter((t): t is TaskRecord => Boolean(t && t.task_id))
    .sort(
      (a, b) =>
        (a.created_at || "").localeCompare(b.created_at || "") ||
        a.task_id.localeCompare(b.task_id)
    );

  for (const task of tasks) {
    const effStatus = getEffectiveTaskStatus(task);
    nextStatuses.set(task.task_id, effStatus);
    const evId =
      typeof task.attention_event_id === "string" &&
      task.attention_event_id.trim()
        ? task.attention_event_id.trim()
        : null;
    nextAttentionEventIds.set(task.task_id, evId);
  }

  if (prevStatuses === null) {
    return {
      nextStatuses,
      nextAttentionEventIds,
      newlyUnreadIds,
      notificationsToFire,
      attentionEvents,
    };
  }

  const seenTransitionIds = new Set<string>();
  const hasPrevEventMap =
    prevAttentionEventIds !== undefined && prevAttentionEventIds !== null;

  for (const task of tasks) {
    const effStatus = nextStatuses.get(task.task_id) ?? task.status;
    if (!ATTENTION_TRANSITION_TASK_STATUSES.has(effStatus)) {
      continue;
    }
    const prev = prevStatuses.get(task.task_id);
    const curEventId = nextAttentionEventIds.get(task.task_id) ?? null;
    const prevEventId = hasPrevEventMap
      ? prevAttentionEventIds.get(task.task_id) ?? null
      : null;
    const eventIdChanged =
      hasPrevEventMap &&
      prev !== undefined &&
      Boolean(curEventId) &&
      curEventId !== prevEventId;
    const transitioned =
      prev === undefined || prev !== effStatus || eventIdChanged;
    if (!transitioned || seenTransitionIds.has(task.task_id)) {
      continue;
    }
    seenTransitionIds.add(task.task_id);
    const userOwned = isTaskUserOwned(state, task);
    const isWaitAttention =
      effStatus === "waiting_approval" || effStatus === "waiting_user";

    // waiting_approval / waiting_user always triggers attention flash regardless of owner;
    // completed / failed unread, popup, and flash apply ONLY when user-owned (human / card).
    if (isWaitAttention) {
      attentionEvents.push(task);
      if (userOwned) {
        newlyUnreadIds.push(task.task_id);
      }
      continue;
    }

    if (userOwned) {
      newlyUnreadIds.push(task.task_id);
      attentionEvents.push(task);
      if (
        (effStatus === "completed" || effStatus === "failed") &&
        task.card_id &&
        windowCardIds.has(task.card_id) &&
        (!notifiedTaskIds.has(task.task_id) || eventIdChanged)
      ) {
        notificationsToFire.push(task);
      }
    }
  }

  return {
    nextStatuses,
    nextAttentionEventIds,
    newlyUnreadIds,
    notificationsToFire,
    attentionEvents,
  };
}

export type MonitorSection = "attention" | "active" | "finished";

export type MonitorIconKey =
  | "waiting_approval"
  | "waiting_user"
  | "running"
  | "queued"
  | "done"
  | "failed"
  | "cancelled";

export function formatMonitorDurationCompact(
  ms: number | null | undefined
): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    return "—";
  }
  if (ms < 60_000) {
    return "<1m";
  }
  const totalMins = Math.floor(ms / 60_000);
  if (totalMins < 60) {
    return `${totalMins}m`;
  }
  const hours = Math.floor(totalMins / 60);
  const remMins = totalMins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

export function formatMonitorLastEventTime(
  isoStr: string | null | undefined,
  nowMs: number = Date.now()
): string {
  if (!isoStr || typeof isoStr !== "string" || !isoStr.trim()) {
    return "—";
  }
  const ts = Date.parse(isoStr);
  if (Number.isNaN(ts)) {
    return "—";
  }
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 10) {
    return "刚刚";
  }
  if (diffSec < 60) {
    return `${diffSec} 秒前`;
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin} 分钟前`;
  }
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) {
    return `${diffHr} 小时前`;
  }
  return formatMonthDay(isoStr) || "—";
}

export function getMonitorTaskCliLabel(
  cli: TaskCliKind | CliKind | null | undefined
): string {
  if (isNoteTaskCli(cli) || cli === "claude") {
    return "claude";
  }
  if (cli === "codex") {
    return "codex";
  }
  if (cli === "agy") {
    return "agy";
  }
  return String(cli || "终端");
}

export function getMonitorTaskSection(
  status: TaskStatus,
  subState?: string | null
): MonitorSection {
  const eff = getEffectiveTaskStatus({ status, sub_state: subState ?? null });
  if (eff === "waiting_approval" || eff === "waiting_user") {
    return "attention";
  }
  if (eff === "running" || eff === "queued") {
    return "active";
  }
  return "finished";
}

export function computeMonitorEventSignature(task: TaskRecord): string {
  return [
    task.status,
    task.sub_state || "",
    task.updated_at || "",
    task.last_message_excerpt || "",
    task.attention_event_id || "",
    task.partial_permission_denied ? "1" : "0",
    task.permission_warning || "",
  ].join("|");
}

function parseMonitorIsoMs(isoStr: string | null | undefined): number | null {
  if (!isoStr || typeof isoStr !== "string" || !isoStr.trim()) {
    return null;
  }
  const ms = Date.parse(isoStr);
  return Number.isFinite(ms) ? ms : null;
}

function getMonitorTaskDisplay(
  status: TaskStatus,
  subState?: string | null,
  waitingOn?: readonly string[]
): {
  iconKey: MonitorIconKey;
  label: string;
  tone: TaskStatusChip["tone"];
} {
  const eff = getEffectiveTaskStatus({ status, sub_state: subState ?? null });
  const sub = typeof subState === "string" ? subState.trim() : "";
  if (
    eff === "running" &&
    (sub === "waiting_child" || (Array.isArray(waitingOn) && waitingOn.length > 0))
  ) {
    return { iconKey: "running", label: "调度中", tone: "info" };
  }
  switch (eff) {
    case "waiting_approval":
      return { iconKey: "waiting_approval", label: "待审批", tone: "warning" };
    case "waiting_user":
      return { iconKey: "waiting_user", label: "等回复", tone: "warning" };
    case "starting":
      return { iconKey: "running", label: "启动中", tone: "info" };
    case "running":
      return { iconKey: "running", label: "运行中", tone: "info" };
    case "cancelling":
      return { iconKey: "waiting_approval", label: "取消中", tone: "warning" };
    case "stop_unconfirmed":
      return { iconKey: "failed", label: "停止未确认", tone: "error" };
    case "queued":
      return sub === "held"
        ? { iconKey: "waiting_user", label: "已暂挂", tone: "warning" }
        : { iconKey: "queued", label: "排队", tone: "muted" };
    case "completed":
      return { iconKey: "done", label: "完成", tone: "ok" };
    case "completed_unconfirmed":
    case "needs_review":
      return { iconKey: "waiting_approval", label: "待核实", tone: "warning" };
    case "failed":
      return { iconKey: "failed", label: "失败", tone: "error" };
    case "cancelled":
      return { iconKey: "cancelled", label: "已取消", tone: "muted" };
    case "taken_over":
      return { iconKey: "cancelled", label: "已接管", tone: "muted" };
    default:
      return {
        iconKey: "cancelled",
        label: String(status || "未知"),
        tone: "muted",
      };
  }
}

export function formatCompactEtaDuration(seconds: number): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return "0s";
  }
  if (seconds < 60) {
    const secs = Math.round(seconds);
    if (secs < 60) {
      return `${secs}s`;
    }
    return "1m";
  }
  const totalMins = Math.round(seconds / 60);
  if (totalMins < 60) {
    return `${totalMins}m`;
  }
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  return mins === 0
    ? `${hours}h`
    : `${hours}h${String(mins).padStart(2, "0")}m`;
}

export interface TaskEtaStatus {
  etaSec: number | null;
  deadlineMs: number | null;
  elapsedMs: number | null;
  etaSummaryText: string | null;
  isOverdue: boolean;
  overrunMs: number;
  stallThresholdMs: number;
  suspectedStall: boolean;
  extensionsCount: number;
}

function hasActiveChildTask(
  task: TaskRecord,
  children?: readonly OwnershipTaskNode[] | null,
  tasksById?: ReadonlyMap<string, TaskRecord> | null
): boolean {
  if (Array.isArray(children) && children.length > 0) {
    for (const ch of children) {
      if (isActiveTaskStatus(getEffectiveTaskStatus(ch.task))) {
        return true;
      }
    }
  }
  if (Array.isArray(task.waiting_on) && task.waiting_on.length > 0) {
    if (!tasksById) {
      return true;
    }
    for (const wid of task.waiting_on) {
      const target = tasksById.get(String(wid || "").trim());
      if (!target || isActiveTaskStatus(getEffectiveTaskStatus(target))) {
        return true;
      }
    }
  }
  const sub = typeof task.sub_state === "string" ? task.sub_state.trim() : "";
  if (sub === "waiting_child" && isActiveTaskStatus(getEffectiveTaskStatus(task))) {
    return true;
  }
  return false;
}

export function computeTaskEtaStatus(
  task: TaskRecord,
  nowMs: number,
  lastWriteMs?: number | null,
  options?: { hasActiveChildren?: boolean }
): TaskEtaStatus {
  const etaSec =
    typeof task.eta_s === "number" &&
    Number.isFinite(task.eta_s) &&
    task.eta_s > 0
      ? task.eta_s
      : null;
  const deadlineMs = hasInvalidNonEmptyIso(task.deadline_at)
    ? null
    : parseMonitorIsoMs(task.deadline_at);
  const isActive = isActiveTaskStatus(task.status);

  const startMs = hasInvalidNonEmptyIso(task.started_at)
    ? null
    : parseMonitorIsoMs(task.started_at) ??
      (hasInvalidNonEmptyIso(task.created_at)
        ? null
        : parseMonitorIsoMs(task.created_at));
  const endMs = hasInvalidNonEmptyIso(task.ended_at)
    ? null
    : parseMonitorIsoMs(task.ended_at);

  let elapsedMs: number | null = null;
  if (isActive) {
    if (startMs !== null && nowMs >= startMs) {
      elapsedMs = nowMs - startMs;
    }
  } else if (startMs !== null && endMs !== null && endMs >= startMs) {
    elapsedMs = endMs - startMs;
  }

  const etaSummaryText =
    etaSec !== null && elapsedMs !== null
      ? `预计 ${formatCompactEtaDuration(etaSec)} · 已用 ${formatCompactEtaDuration(
          elapsedMs / 1000
        )}`
      : null;

  const isOverdue = Boolean(isActive && deadlineMs !== null && nowMs > deadlineMs);
  const overrunMs =
    isOverdue && deadlineMs !== null ? Math.max(0, nowMs - deadlineMs) : 0;

  const stallThresholdMs = Math.max(
    15 * 60_000,
    etaSec !== null ? etaSec * 250 : 0
  );
  const refMs =
    typeof lastWriteMs === "number" && Number.isFinite(lastWriteMs)
      ? lastWriteMs
      : startMs;
  const waitingOnActiveChild = Boolean(
    options?.hasActiveChildren ||
      (task.status === "running" &&
        (task.sub_state === "waiting_child" ||
          (Array.isArray(task.waiting_on) && task.waiting_on.length > 0)))
  );
  const suspectedStall = Boolean(
    task.status === "running" &&
      !waitingOnActiveChild &&
      refMs !== null &&
      nowMs - refMs >= stallThresholdMs
  );
  const extensionsCount = Array.isArray(task.deadline_history)
    ? task.deadline_history.length
    : 0;

  return {
    etaSec,
    deadlineMs,
    elapsedMs,
    etaSummaryText,
    isOverdue,
    overrunMs,
    stallThresholdMs,
    suspectedStall,
    extensionsCount,
  };
}

function hasInvalidNonEmptyIso(isoStr: string | null | undefined): boolean {
  if (typeof isoStr !== "string") {
    return false;
  }
  const clean = isoStr.trim();
  if (!clean) {
    return false;
  }
  return !Number.isFinite(Date.parse(clean));
}

function computeMonitorTaskTiming(
  task: TaskRecord,
  nowMs: number
): { elapsedMs: number | null; elapsedLabel: string; timeUnknown: boolean } {
  if (
    hasInvalidNonEmptyIso(task.started_at) ||
    hasInvalidNonEmptyIso(task.ended_at) ||
    hasInvalidNonEmptyIso(task.created_at)
  ) {
    return {
      elapsedMs: null,
      elapsedLabel:
        task.status === "queued"
          ? "排队时长"
          : task.status === "waiting_approval" || task.status === "waiting_user"
          ? "任务总耗时"
          : "运行耗时",
      timeUnknown: true,
    };
  }

  const startMs = parseMonitorIsoMs(task.started_at);
  const endMs = parseMonitorIsoMs(task.ended_at);
  const createdMs = parseMonitorIsoMs(task.created_at);
  if (startMs !== null && endMs !== null && endMs < startMs) {
    return {
      elapsedMs: null,
      elapsedLabel: "运行耗时",
      timeUnknown: true,
    };
  }

  if (task.status === "running") {
    const refMs = startMs ?? createdMs;
    if (refMs === null || nowMs < refMs) {
      return { elapsedMs: null, elapsedLabel: "运行耗时", timeUnknown: true };
    }
    return {
      elapsedMs: Math.max(0, nowMs - refMs),
      elapsedLabel: "运行耗时",
      timeUnknown: false,
    };
  }
  if (task.status === "queued") {
    if (createdMs === null || nowMs < createdMs) {
      return { elapsedMs: null, elapsedLabel: "排队时长", timeUnknown: true };
    }
    return {
      elapsedMs: Math.max(0, nowMs - createdMs),
      elapsedLabel: "排队时长",
      timeUnknown: false,
    };
  }
  if (task.status === "waiting_approval" || task.status === "waiting_user") {
    const refMs = startMs ?? createdMs;
    if (refMs === null || nowMs < refMs) {
      return { elapsedMs: null, elapsedLabel: "任务总耗时", timeUnknown: true };
    }
    return {
      elapsedMs: Math.max(0, nowMs - refMs),
      elapsedLabel: "任务总耗时",
      timeUnknown: false,
    };
  }

  if (startMs !== null && endMs !== null && endMs >= startMs) {
    return {
      elapsedMs: endMs - startMs,
      elapsedLabel: "运行耗时",
      timeUnknown: false,
    };
  }
  if (
    task.status === "cancelled" &&
    startMs === null &&
    createdMs !== null &&
    endMs !== null &&
    endMs >= createdMs
  ) {
    return {
      elapsedMs: endMs - createdMs,
      elapsedLabel: "运行耗时",
      timeUnknown: false,
    };
  }
  return {
    elapsedMs: null,
    elapsedLabel: "运行耗时",
    timeUnknown: true,
  };
}

export type TimelineWindowHours = 1 | 6 | 24;

export const QUOTA_ONLY_COST_LABEL = "额度制，无公开价";

export interface MonitorTaskUsageDisplay {
  taskId: string;
  cli: string;
  isQueuedPlaceholder: boolean;
  isInProgress?: boolean;
  isFrozen?: boolean;
  isNoUsage?: boolean;
  isBackfilled?: boolean;
  isQuotaOnlyPricing?: boolean;
  isUnavailable: boolean;
  tokens: TaskTokenTotals | null;
  inputText: string;
  outputText: string;
  cachedText: string;
  tokensSummaryText: string;
  costUsd: number | null;
  costKnownUsd: number | null;
  hasUnpriced: boolean;
  costText: string;
  unpricedProvider: string | null;
  unpricedModel: string | null;
  weeklySharePct: number | null;
  weeklyShareStatus: string | null;
  weeklyShareText: string;
  hasSubtree: boolean;
  subtreeCostText: string | null;
  subtreeHasUnpriced: boolean;
  subtreeTokensSummaryText: string | null;
  subtreeRollupText: string | null;
  subtreeCliShares: string[];
  tooltipLines: string[];
}

export interface MonitorQuotaWindowModel {
  available: boolean;
  usedPercent: number | null;
  usedPercentText: string;
  resetTimeText: string;
  elapsedPercent?: number | null;
  resetsAtMs?: number | null;
  forecastExhaustAtMs?: number | null;
  forecastText?: string | null;
  isWarn: boolean;
  ariaLabel: string;
}

export interface MonitorQuotaGroupRowModel {
  groupId: string;
  label: string;
  planSubText: string | null;
  isStaleBadge: boolean;
  fiveHour: MonitorQuotaWindowModel;
  sevenDay: MonitorQuotaWindowModel;
}

export interface MonitorQuotaProviderModel {
  provider: "claude" | "codex" | "agy";
  title: string;
  available: boolean;
  ageSec: number | null;
  ageText: string;
  stale: boolean;
  errorText: string | null;
  rows: MonitorQuotaGroupRowModel[];
}

export interface MonitorQuotaViewModel {
  collapsed: boolean;
  hasSnapshot: boolean;
  capturedAtIso: string | null;
  retainedOnError: boolean;
  errorText: string | null;
  collapsedSummaryText: string;
  providers: MonitorQuotaProviderModel[];
}

export interface MonitorTimelineTick {
  index: number;
  frac: number;
  pct: number;
  label: string;
  isNow: boolean;
}

export interface TimelineConsumption {
  cli: string;
  quality: "final" | "partial" | "unknown";
  observationQuality: TokenObservationQuality;
  baselineUncertain: boolean;
  level: TimelineRateLevel;
  weightedTokens: number | null;
  weightedTokensPerMin: number | null;
  costUsd: number | null;
  costPerMinUsd: number | null;
  priced: boolean;
  weightSource: WeightSourceKind | null;
  tokens: TaskTokenTotals | null;
  weeklySharePct: number | null;
  weeklyShareStatus: string | null;
  weeklyShareLabel: string | null;
  weeklyShareReason: string | null;
  quotaOnlyPricing?: boolean;
  quotaPctPerHour?: number | null;
  quotaPctPer1mWt?: number | null;
  quotaCalibrationUnit?: "usd" | "weighted_tokens" | null;
  quotaKPerUnit?: number | null;
  quotaFallbackReason?: string | null;
  durationMs: number;
}

export interface MonitorTimelineHeatProfile {
  sessionKey: string;
  cli: string;
  profileRevision: string;
  coverage: string;
  bucketStepSec: number;
  /** Compact numeric buckets overlapping window: [startSec, weightedTokens, usdOrNull, level] */
  buckets: Array<[number, number, number | null, TimelineRateLevel]>;
  totalWeightedTokens: number;
  totalCostUsd: number | null;
  weightSource: WeightSourceKind | null;
  quotaPctPer1mWt?: number | null;
  quotaCalibrationUnit?: "usd" | "weighted_tokens" | null;
  quotaKPerUnit?: number | null;
  quotaFallbackReason?: string | null;
}

export interface MonitorTimelineRoundSegment {
  segmentId: string;
  roundId: string;
  workId: string;
  roundIndex: number;
  cli: string;
  title: string;
  status: TaskStatus;
  statusLabel: string;
  visualKind:
    | "running"
    | "queued"
    | "completed"
    | "failed"
    | "cancelled"
    | "waiting_approval"
    | "waiting_user";
  startMs: number;
  endMs: number;
  clippedStartMs: number;
  clippedEndMs: number;
  clippedLeft: boolean;
  clippedRight: boolean;
  startFrac: number;
  endFrac: number;
  widthFrac: number;
  anchorFrac: number;
  isEndpoint: boolean;
  isFinished: boolean;
  isUnread: boolean;
  timeRangeText: string;
  durationText: string;
  deadlineFrac: number | null;
  deadlineBeforeWindow: boolean;
  isOverdue: boolean;
  overdueStartFrac: number | null;
  suspectedStall: boolean;
  usage: MonitorTaskUsageDisplay | null;
  consumption: TimelineConsumption;
  heatProfile?: MonitorTimelineHeatProfile | null;
  tooltip: string;
}

export interface MonitorTimelineRowModel {
  rowKind: "task" | "conversation";
  cli: string;
  taskId: string;
  workId: string;
  sessionKey?: string | null;
  parentTaskId: string | null;
  ownerWorkId: string | null;
  parentInWindow: boolean;
  parentOutsideWindow: boolean;
  hasParentTask: boolean;
  originHintTitle: string | null;
  parentTitle: string | null;
  depth: number;
  ownershipDepth: number;
  title: string;
  nickname: string;
  cliLabel: string;
  roleLabel: string;
  status: TaskStatus;
  statusLabel: string;
  visualKind:
    | "running"
    | "queued"
    | "completed"
    | "failed"
    | "cancelled"
    | "waiting_approval"
    | "waiting_user";
  startMs: number;
  endMs: number;
  clippedStartMs: number;
  clippedEndMs: number;
  clippedLeft: boolean;
  clippedRight: boolean;
  startFrac: number;
  endFrac: number;
  widthFrac: number;
  anchorFrac: number;
  isEndpoint: boolean;
  isFinished: boolean;
  isUnread: boolean;
  durationText: string;
  timeRangeText: string;
  usage: MonitorTaskUsageDisplay | null;
  ownTotalDisplay: string;
  ownWeightedTokens: number | null;
  ownCostUsd: number | null;
  ownPriced: boolean;
  ownPartial: boolean;
  hasQuotaCalibration?: boolean;
  quotaFallbackReason?: string | null;
  heatProfile?: MonitorTimelineHeatProfile | null;
  tooltip: string;
  deadlineFrac: number | null;
  deadlineBeforeWindow: boolean;
  isOverdue: boolean;
  overdueStartFrac: number | null;
  suspectedStall: boolean;
  etaSummaryText: string | null;
  deadlineTimeLabel: string | null;
  roundCount: number;
  queuedRoundCount: number;
  roundBadgeText: string | null;
  workInferred: boolean;
  segments: MonitorTimelineRoundSegment[];
}

export interface MonitorTimelineLaneModel {
  laneKey: string;
  cardId: string | null;
  cardName: string;
  isOtherLane: boolean;
  rows: MonitorTimelineRowModel[];
}

export interface MonitorTimelineViewModel {
  windowHours: TimelineWindowHours;
  windowStartMs: number;
  windowEndMs: number;
  nowFrac: number;
  spansMidnight: boolean;
  clockText: string;
  ticks3: MonitorTimelineTick[];
  ticks6: MonitorTimelineTick[];
  totalTaskCount: number;
  plottedTaskCount: number;
  hasTasksOverall: boolean;
  hasVisibleTasks: boolean;
  emptyWindowHint: string | null;
  statusCounts: {
    running: number;
    queued: number;
    completed: number;
    failed: number;
    cancelled: number;
    waitingApproval: number;
    waitingUser: number;
  };
  lanes: MonitorTimelineLaneModel[];
}

export interface MonitorTaskRowModel extends CardTaskRowModel {
  section: MonitorSection;
  cardGroupId: string | null;
  cardName: string;
  nickname: string;
  cliLabel: string;
  iconKey: MonitorIconKey;
  statusLabel: string;
  elapsedMs: number | null;
  elapsedLabel: string;
  timeUnknown?: boolean;
  lastEventIso: string;
  lastEventText: string;
  parentTitle: string | null;
  parentHintTitle: string | null;
  eventSignature: string;
  usage?: MonitorTaskUsageDisplay | null;
  policyDeniedDeepLink?: SettingsDeepLink | null;
  etaSummaryText: string | null;
  isOverdue: boolean;
  overrunText: string | null;
  suspectedStall: boolean;
  deadlineAt: string | null;
  extensionsCount: number;
}

export type MonitorAttentionRowModel = MonitorTaskRowModel;

export interface MonitorTaskTreeNode {
  row: MonitorTaskRowModel;
  depth: number;
  isLastChild: boolean;
  ancestorHasNextSibling: boolean[];
  children: MonitorTaskTreeNode[];
  nodeKey?: string;
  isExpanded?: boolean;
  hasActiveInSubtree?: boolean;
  hasFinishedInSubtree?: boolean;
  subtreeActiveCounts?: OwnershipActiveCounts;
  descendantCountsPart?: string;
  descendantChipText?: string;
  descendantHasAttention?: boolean;
  showBubbledUnreadDot?: boolean;
  cycleDetected?: boolean;
  brokenParentTaskId?: string | null;
  attachmentKind?: OwnershipAttachmentKind;
  ownerSessionKey?: string | null;
  isCardDirectRoot?: boolean;
  sourceParentTitle?: string | null;
}

export interface MonitorRunningGroupModel {
  cardId: string | null;
  cardName: string;
  taskTree: MonitorTaskTreeNode[];
  runningCount: number;
  queuedCount: number;
  totalCount: number;
}

export interface MonitorFinishedGroupModel {
  cardId: string | null;
  cardName: string;
  taskTree: MonitorTaskTreeNode[];
  taskCount: number;
  failedCount: number;
  unreadCount: number;
  hasUnread: boolean;
}

export function formatStagingNextStep(cli: CliKind): string {
  const label = getCliVisual(cli).label;
  return `下次你在 ${label} 里发消息时会自动附上，直接去 ${label} 提问即可`;
}

export function formatStagingGoButtonLabel(cli: CliKind): string {
  return `去 ${getCliVisual(cli).label}`;
}

export interface MonitorConversationNodeModel {
  nodeKey: string;
  sessionKey: string;
  cardId: string | null;
  cli: CliKind;
  cliLabel: string;
  label: string;
  ownStatusKind: CardMemberStatusKind;
  ownStatusLabel: string;
  ownStatusTone: CardMemberRowModel["statusTone"];
  ownStatusDetail: string;
  ownShowBlueDot: boolean;
  hasMainUnseenReply: boolean;
  isClosed: boolean;
  elapsedText: string;
  lastEventIso: string;
  lastEventText: string;
  tooltip: string;
  hasChildren: boolean;
  isExpanded: boolean;
  activeTaskTree: MonitorTaskTreeNode[];
  finishedTaskTree: MonitorTaskTreeNode[];
  finishedCount: number;
  finishedFailedCount: number;
  finishedUnreadCount: number;
  finishedNodeKey: string;
  finishedExpanded: boolean;
  finishedShowBubbledUnread: boolean;
  descendantActiveCounts: OwnershipActiveCounts;
  descendantCountsPart: string;
  descendantChipText: string;
  descendantHasAttention: boolean;
  showBubbledUnreadDot: boolean;
  totalTaskCount: number;
}

export interface MonitorCardGroupModel {
  groupKey: string;
  cardId: string | null;
  cardName: string;
  isOwnerUnverifiedGroup?: boolean;
  conversations: MonitorConversationNodeModel[];
  cardDirectActiveTree: MonitorTaskTreeNode[];
  cardDirectFinishedTree: MonitorTaskTreeNode[];
  cardDirectFinishedCount: number;
  cardDirectFinishedFailedCount: number;
  cardDirectFinishedUnreadCount: number;
  cardDirectFinishedNodeKey: string;
  cardDirectFinishedExpanded: boolean;
  cardDirectFinishedShowBubbledUnread: boolean;
  runningCount: number;
  queuedCount: number;
  attentionCount: number;
  finishedCount: number;
  totalCount: number;
}

export interface RunningBreakdown {
  conversations: number;
  commanders: number;
  workers: number;
  roundtables: number;
  overdue: number;
}

export interface MonitorViewModel {
  ownership: OwnershipModel;
  cardGroups: MonitorCardGroupModel[];
  attentionRows: MonitorAttentionRowModel[];
  attentionCount: number;
  runningGroups: MonitorRunningGroupModel[];
  runningCount: number;
  queuedCount: number;
  runningBreakdown: RunningBreakdown;
  finishedGroups: MonitorFinishedGroupModel[];
  finishedRows: MonitorTaskRowModel[];
  finishedCount: number;
  finishedFailedCount: number;
  finishedUnreadCount: number;
  finishedExpanded: boolean;
  hasFinishedUnread: boolean;
  totalTaskCount: number;
  timeline?: MonitorTimelineViewModel;
  quota?: MonitorQuotaViewModel;
}

export function isActiveTaskStatus(status: TaskStatus): boolean {
  return (
    status === "running" ||
    status === "queued" ||
    status === "waiting_approval" ||
    status === "waiting_user"
  );
}

export function isFinishedTaskStatus(status: TaskStatus): boolean {
  return !isActiveTaskStatus(status);
}

export function sessionTreeNodeKey(sessionKey: string): string {
  return `session:${sessionKey}`;
}

export function taskTreeNodeKey(taskId: string): string {
  return `task:${taskId}`;
}

export function finishedSessionNodeKey(sessionKey: string): string {
  return `finished:session:${sessionKey}`;
}

export function finishedCardNodeKey(cardId: string): string {
  return `finished:card:${cardId}`;
}

export function finishedUngroupedNodeKey(): string {
  return "finished:ungrouped";
}

export function resolveTreeNodeExpanded(
  nodeKey: string,
  hasActiveDescendants: boolean,
  isFinishedGroup: boolean,
  persistedOverrides?: ReadonlyMap<string, boolean>,
  transientOverrides?: ReadonlyMap<string, boolean>,
  forceExpandAllFinished = false
): boolean {
  if (transientOverrides?.get(nodeKey) === true) {
    return true;
  }
  if (persistedOverrides?.has(nodeKey)) {
    return Boolean(persistedOverrides.get(nodeKey));
  }
  if (isFinishedGroup) {
    return Boolean(forceExpandAllFinished);
  }
  return Boolean(hasActiveDescendants);
}

export function formatDescendantActiveSummary(
  counts: OwnershipActiveCounts
): string {
  const parts: string[] = [];
  if (counts.running > 0) {
    parts.push(`${counts.running} 运行`);
  }
  if (counts.queued > 0) {
    parts.push(`${counts.queued} 排队`);
  }
  if (counts.attention > 0) {
    parts.push(`${counts.attention} 待处理`);
  }
  return parts.join(" · ");
}

export function formatDescendantActiveChip(
  counts: OwnershipActiveCounts,
  ownStatusText: string
): string {
  const summary = formatDescendantActiveSummary(counts);
  if (!summary) {
    return "";
  }
  return `${summary} · ${ownStatusText}`;
}

function emptyActiveCounts(): OwnershipActiveCounts {
  return {
    running: 0,
    queued: 0,
    waitingApproval: 0,
    waitingUser: 0,
    attention: 0,
    totalActive: 0,
  };
}

function addActiveCounts(
  target: OwnershipActiveCounts,
  src: OwnershipActiveCounts
): void {
  target.running += src.running;
  target.queued += src.queued;
  target.waitingApproval += src.waitingApproval;
  target.waitingUser += src.waitingUser;
  target.attention = target.waitingApproval + target.waitingUser;
  target.totalActive =
    target.running + target.queued + target.waitingApproval + target.waitingUser;
}

function activeCountsForStatus(
  status: TaskStatus,
  subState?: string | null
): OwnershipActiveCounts {
  const eff = getEffectiveTaskStatus({ status, sub_state: subState ?? null });
  const out = emptyActiveCounts();
  if (eff === "running") {
    out.running = 1;
  } else if (eff === "queued") {
    out.queued = 1;
  } else if (eff === "waiting_approval") {
    out.waitingApproval = 1;
  } else if (eff === "waiting_user") {
    out.waitingUser = 1;
  }
  out.attention = out.waitingApproval + out.waitingUser;
  out.totalActive =
    out.running + out.queued + out.waitingApproval + out.waitingUser;
  return out;
}

function cloneSubtreeForPrunedActive(
  node: OwnershipTaskNode,
  keptChildren: OwnershipTaskNode[]
): OwnershipTaskNode {
  return {
    ...node,
    children: keptChildren,
  };
}

function subtreeAttentionTier(node: OwnershipTaskNode): number {
  if (node.subtreeActiveCounts.waitingApproval > 0) {
    return 0;
  }
  if (node.subtreeActiveCounts.waitingUser > 0) {
    return 1;
  }
  return 2;
}

function compareOwnershipActiveRoots(
  a: OwnershipTaskNode,
  b: OwnershipTaskNode
): number {
  const ta = subtreeAttentionTier(a);
  const tb = subtreeAttentionTier(b);
  if (ta !== tb) {
    return ta - tb;
  }
  return compareTasksNewestFirst(a.task, b.task);
}

function collectUniqueTaskIdsInTrees(
  nodes: readonly OwnershipTaskNode[],
  out: Set<string> = new Set<string>()
): Set<string> {
  const walk = (n: OwnershipTaskNode): void => {
    out.add(n.taskId);
    for (const c of n.children) {
      walk(c);
    }
  };
  for (const r of nodes) {
    walk(r);
  }
  return out;
}

function summarizeFinishedEntries(
  entries: readonly OwnershipFinishedEntry[],
  allTasksById: ReadonlyMap<string, TaskRecord>,
  unreadSet: ReadonlySet<string>
): { count: number; failedCount: number; unreadCount: number } {
  const uniqueIds = collectUniqueTaskIdsInTrees(entries.map((e) => e.node));
  let failedCount = 0;
  let unreadCount = 0;
  for (const tid of uniqueIds) {
    const t = allTasksById.get(tid);
    if (t?.status === "failed") {
      failedCount += 1;
    }
    if (unreadSet.has(tid)) {
      unreadCount += 1;
    }
  }
  return {
    count: uniqueIds.size,
    failedCount,
    unreadCount,
  };
}

function partitionSubtreeForActiveAndFinished(
  node: OwnershipTaskNode,
  finishedOut: OwnershipFinishedEntry[]
): OwnershipTaskNode | null {
  if (!node.hasActiveInSubtree) {
    finishedOut.push({
      node,
      sourceParentTaskId: null,
      sourceParentTitle: null,
    });
    return null;
  }
  const keptChildren: OwnershipTaskNode[] = [];
  for (const child of node.children) {
    if (!child.hasActiveInSubtree) {
      const parentTitle = (node.task.title || "").trim() || node.taskId;
      finishedOut.push({
        node: child,
        sourceParentTaskId: node.taskId,
        sourceParentTitle: parentTitle,
      });
    } else {
      const prunedChild = partitionSubtreeForActiveAndFinished(
        child,
        finishedOut
      );
      if (prunedChild) {
        keptChildren.push(prunedChild);
      }
    }
  }
  return cloneSubtreeForPrunedActive(node, keptChildren);
}

function partitionRootListActiveAndFinished(
  roots: readonly OwnershipTaskNode[]
): {
  activeRootTasks: OwnershipTaskNode[];
  finishedEntries: OwnershipFinishedEntry[];
} {
  const activeRootTasks: OwnershipTaskNode[] = [];
  const finishedEntries: OwnershipFinishedEntry[] = [];
  for (const root of roots) {
    const activeRoot = partitionSubtreeForActiveAndFinished(root, finishedEntries);
    if (activeRoot) {
      activeRootTasks.push(activeRoot);
    }
  }
  activeRootTasks.sort(compareOwnershipActiveRoots);
  finishedEntries.sort((a, b) =>
    compareMonitorFinishedTasksNewestFirst(a.node.task, b.node.task)
  );
  return { activeRootTasks, finishedEntries };
}

function sumActiveCountsInActiveRoots(
  roots: readonly OwnershipTaskNode[]
): OwnershipActiveCounts {
  const total = emptyActiveCounts();
  for (const r of roots) {
    addActiveCounts(total, r.subtreeActiveCounts);
  }
  return total;
}

function buildConversationGroup(
  sessionKey: string,
  cardId: string | null,
  session: SessionRecord | null,
  rawRoots: readonly OwnershipTaskNode[],
  allTasksById: ReadonlyMap<string, TaskRecord>,
  unreadSet: ReadonlySet<string>
): OwnershipConversationGroup {
  const { activeRootTasks, finishedEntries } =
    partitionRootListActiveAndFinished(rawRoots);
  const activeCounts = sumActiveCountsInActiveRoots(activeRootTasks);
  const finSummary = summarizeFinishedEntries(
    finishedEntries,
    allTasksById,
    unreadSet
  );
  const activeUniqueIds = collectUniqueTaskIdsInTrees(activeRootTasks);
  let unreadActiveCount = 0;
  for (const tid of activeUniqueIds) {
    if (unreadSet.has(tid)) {
      unreadActiveCount += 1;
    }
  }
  const allUniqueIds = collectUniqueTaskIdsInTrees(rawRoots);
  let totalUnreadCount = 0;
  for (const tid of allUniqueIds) {
    if (unreadSet.has(tid)) {
      totalUnreadCount += 1;
    }
  }
  return {
    sessionKey,
    cardId,
    session,
    activeRootTasks,
    finishedEntries,
    activeCounts,
    finishedCount: finSummary.count,
    finishedFailedCount: finSummary.failedCount,
    finishedUnreadCount: finSummary.unreadCount,
    unreadActiveCount,
    totalUnreadCount,
    hasActiveDescendants: activeCounts.totalActive > 0,
    hasFinishedDescendants: finSummary.count > 0,
    allFinished: allUniqueIds.size > 0 && activeCounts.totalActive === 0,
    totalTaskCount: allUniqueIds.size,
  };
}

/**
 * Build the single global task ownership forest by task_id BEFORE card/view partitioning.
 * Both Sidebar and Monitor (plus timeline) derive their hierarchies from this model.
 */
export function buildOwnershipModel(
  state: HubState,
  options?: { unreadTaskIds?: Iterable<string> }
): OwnershipModel {
  const rawUnreadSet = new Set<string>(
    options?.unreadTaskIds !== undefined
      ? options.unreadTaskIds
      : state.unread_task_ids ?? []
  );

  const orderedCards = [...(state.cards ?? [])].sort((a, b) => a.order - b.order);
  const cardById = new Map<string, CardRecord>();
  const sessionToCardId = new Map<string, string>();
  for (const card of orderedCards) {
    cardById.set(card.card_id, card);
    for (const memberKey of card.members) {
      if (memberKey.startsWith("term:")) {
        const term = state.terminals[memberKey.slice(5)];
        if (
          term?.session_key &&
          state.sessions[term.session_key] &&
          !sessionToCardId.has(term.session_key)
        ) {
          sessionToCardId.set(term.session_key, card.card_id);
        }
      } else if (!sessionToCardId.has(memberKey)) {
        sessionToCardId.set(memberKey, card.card_id);
      }
    }
  }

  const allTasks = Object.values(state.tasks ?? {}).filter(
    (t): t is TaskRecord => Boolean(t && t.task_id)
  );
  const allTasksById = new Map<string, TaskRecord>();
  for (const task of allTasks) {
    allTasksById.set(task.task_id, task);
  }

  const effectiveView = buildEffectiveWorksView(state, {
    unreadTaskIds: rawUnreadSet,
  });

  // Filter unread IDs so model-owned tasks/works never get unread dots
  const unreadSet = new Set<string>();
  const workByRepTaskId = new Map<string, EffectiveWorkViewEntry>();
  const worksById = new Map<string, WorkRecord>();
  for (const workEntry of effectiveView.works) {
    const repId = workEntry.repTask.task_id;
    workByRepTaskId.set(repId, workEntry);
    const rawWork = state.works?.[workEntry.workId];
    if (rawWork) {
      worksById.set(workEntry.workId, rawWork);
    }
    const workHasUserUnread =
      workEntry.isUserOwned &&
      (rawUnreadSet.has(workEntry.workId) ||
        workEntry.roundIds.some((rid) => rawUnreadSet.has(rid)) ||
        rawUnreadSet.has(repId));
    if (workHasUserUnread) {
      unreadSet.add(repId);
      unreadSet.add(workEntry.workId);
      for (const rid of workEntry.roundIds) {
        if (rawUnreadSet.has(rid)) {
          unreadSet.add(rid);
        }
      }
    }
  }

  const workEntries = effectiveView.works;
  const workByAnyId = new Map<string, EffectiveWorkViewEntry>();
  for (const w of workEntries) {
    workByAnyId.set(w.workId, w);
    workByAnyId.set(w.repTask.task_id, w);
    for (const rid of w.roundIds) {
      workByAnyId.set(rid, w);
    }
  }

  const hasValidParentSession = (w: EffectiveWorkViewEntry): boolean => {
    const sk =
      w.ownerRef.kind === "session"
        ? w.ownerRef.id
        : w.repTask.parent_session_key;
    return Boolean(sk && state.sessions[sk]);
  };

  // Step 1: Resolve single task->parent_work edge & break cycles deterministically.
  const effectiveParentWorkByWorkId = new Map<string, string | null>();
  const cycleEdges: OwnershipCycleEdge[] = [];
  const brokenCycleWorkInfo = new Map<string, string>();

  for (const w of workEntries) {
    let parentTargetId: string | null = null;
    if (w.ownerRef.kind === "task") {
      const candidatePid = w.ownerWorkId || w.ownerRef.id || null;
      const resolvedParent = candidatePid
        ? workByAnyId.get(candidatePid)
        : undefined;
      if (resolvedParent) {
        parentTargetId = resolvedParent.workId;
      }
    }
    if (parentTargetId === w.workId) {
      effectiveParentWorkByWorkId.set(w.workId, null);
      brokenCycleWorkInfo.set(w.workId, w.ownerRef.id || parentTargetId);
      cycleEdges.push({
        taskId: w.repTask.task_id,
        brokenParentTaskId: w.ownerRef.id || parentTargetId,
      });
    } else if (
      !parentTargetId &&
      w.repTask.parent_task_id === w.repTask.task_id
    ) {
      effectiveParentWorkByWorkId.set(w.workId, null);
      brokenCycleWorkInfo.set(w.workId, w.repTask.task_id);
      cycleEdges.push({
        taskId: w.repTask.task_id,
        brokenParentTaskId: w.repTask.task_id,
      });
    } else if (parentTargetId) {
      effectiveParentWorkByWorkId.set(w.workId, parentTargetId);
    } else {
      effectiveParentWorkByWorkId.set(w.workId, null);
    }
  }

  const sortedWorksForCycleCheck = [...workEntries].sort((a, b) =>
    compareTasksNewestFirst(a.repTask, b.repTask)
  );
  let foundCycle = true;
  while (foundCycle) {
    foundCycle = false;
    const visitState = new Map<string, number>();
    for (const startWork of sortedWorksForCycleCheck) {
      if (visitState.get(startWork.workId) === 2) {
        continue;
      }
      const pathIds: string[] = [];
      const indexInPath = new Map<string, number>();
      let curId: string | null = startWork.workId;
      while (curId && visitState.get(curId) !== 2) {
        const prevIdx = indexInPath.get(curId);
        if (prevIdx !== undefined) {
          const cycleIds = pathIds.slice(prevIdx);
          const cycleWorks = cycleIds
            .map((id) => effectiveView.worksById.get(id)!)
            .sort((a, b) => {
              const aValid = hasValidParentSession(a) ? 0 : 1;
              const bValid = hasValidParentSession(b) ? 0 : 1;
              if (aValid !== bValid) {
                return aValid - bValid;
              }
              return compareTasksNewestFirst(a.repTask, b.repTask);
            });
          const victim = cycleWorks[0];
          const brokenPid =
            victim.repTask.parent_task_id ||
            effectiveParentWorkByWorkId.get(victim.workId)!;
          effectiveParentWorkByWorkId.set(victim.workId, null);
          brokenCycleWorkInfo.set(victim.workId, brokenPid);
          cycleEdges.push({
            taskId: victim.repTask.task_id,
            brokenParentTaskId: brokenPid,
          });
          foundCycle = true;
          break;
        }
        indexInPath.set(curId, pathIds.length);
        pathIds.push(curId);
        visitState.set(curId, 1);
        curId = effectiveParentWorkByWorkId.get(curId) ?? null;
      }
      if (foundCycle) {
        break;
      }
      for (const pid of pathIds) {
        visitState.set(pid, 2);
      }
    }
  }

  const childrenWorkMap = new Map<string, EffectiveWorkViewEntry[]>();
  const rootWorks: EffectiveWorkViewEntry[] = [];
  for (const w of workEntries) {
    const pid = effectiveParentWorkByWorkId.get(w.workId) ?? null;
    if (pid) {
      const arr = childrenWorkMap.get(pid) ?? [];
      arr.push(w);
      childrenWorkMap.set(pid, arr);
    } else {
      rootWorks.push(w);
    }
  }
  rootWorks.sort((a, b) => compareTasksNewestFirst(a.repTask, b.repTask));
  for (const arr of childrenWorkMap.values()) {
    arr.sort((a, b) => compareTasksOldestFirst(a.repTask, b.repTask));
  }

  // Step 2: Build OwnershipTaskNode tree (1 node per Work), propagating root owner & subtree metrics.
  const nodesById = new Map<string, OwnershipTaskNode>();

  const buildNodeRecursive = (
    w: EffectiveWorkViewEntry,
    depth: number,
    owner: {
      attachmentKind: OwnershipAttachmentKind;
      ownerSessionKey: string | null;
      ownerCardId: string | null;
    }
  ): OwnershipTaskNode => {
    const childWorks = childrenWorkMap.get(w.workId) ?? [];
    const childNodes = childWorks.map((ch) =>
      buildNodeRecursive(ch, depth + 1, owner)
    );

    const effStatus = getEffectiveTaskStatus(w.repTask);
    const isActive = isActiveTaskStatus(effStatus);
    const isFinished = !isActive;
    const subtreeActiveCounts = activeCountsForStatus(
      w.repTask.status,
      w.repTask.sub_state
    );
    const repId = w.repTask.task_id;
    let subtreeUnreadCount =
      w.isUserOwned && (unreadSet.has(repId) || unreadSet.has(w.workId)) ? 1 : 0;
    let hasFinishedInSubtree = isFinished;

    for (const ch of childNodes) {
      addActiveCounts(subtreeActiveCounts, ch.subtreeActiveCounts);
      subtreeUnreadCount += ch.subtreeUnreadCount;
      if (ch.hasFinishedInSubtree) {
        hasFinishedInSubtree = true;
      }
    }

    const parentWorkId = effectiveParentWorkByWorkId.get(w.workId) ?? null;
    const parentWork = parentWorkId
      ? effectiveView.worksById.get(parentWorkId)
      : undefined;
    const rawPid =
      typeof w.repTask.parent_task_id === "string" &&
      w.repTask.parent_task_id.trim()
        ? w.repTask.parent_task_id.trim()
        : w.ownerRef.kind === "task"
        ? w.ownerRef.id
        : null;
    const brokenParentTaskId = brokenCycleWorkInfo.get(w.workId) ?? null;
    const rawWork = state.works?.[w.workId];

    const node: OwnershipTaskNode = {
      task: w.repTask,
      taskId: repId,
      parentTaskId: rawPid,
      effectiveParentTaskId: parentWork ? parentWork.repTask.task_id : null,
      attachmentKind: owner.attachmentKind,
      ownerSessionKey: owner.ownerSessionKey,
      ownerCardId: owner.ownerCardId,
      isActive,
      isFinished,
      hasActiveInSubtree: subtreeActiveCounts.totalActive > 0,
      hasFinishedInSubtree,
      subtreeActiveCounts,
      subtreeUnreadCount,
      hasUnreadInSubtree: subtreeUnreadCount > 0,
      cycleDetected: brokenParentTaskId !== null,
      brokenParentTaskId,
      depth,
      children: childNodes,
      workId: w.workId,
      work: rawWork,
      ownerRef: w.ownerRef,
      ownerWorkId: w.ownerWorkId,
      isUserOwned: w.isUserOwned,
      isOwnerUnverified: owner.attachmentKind === "owner_unverified",
      workInferred: w.inferred,
      roundCount: w.roundCount,
      activeRoundIndex: w.activeRoundIndex,
      queuedRoundCount: w.queuedRoundCount,
      rounds: w.rounds,
      replacesWorkId: w.replacesWorkId,
      replacedByWorkId: w.replacedByWorkId,
      waitingChildLabel: w.waitingChildLabel,
      nativeParallelHidden: w.nativeParallelHidden,
    };
    nodesById.set(repId, node);
    return node;
  };

  const sessionRootsByKey = new Map<string, OwnershipTaskNode[]>();
  const cardDirectRootsByCardId = new Map<string, OwnershipTaskNode[]>();
  const ungroupedDirectRoots: OwnershipTaskNode[] = [];
  const ownerUnverifiedRoots: OwnershipTaskNode[] = [];

  for (const rootWork of rootWorks) {
    const oref = rootWork.ownerRef;
    const rawPsk =
      typeof rootWork.repTask.parent_session_key === "string" &&
      rootWork.repTask.parent_session_key.trim()
        ? rootWork.repTask.parent_session_key.trim()
        : oref.session_key ?? null;
    const rootCid =
      rootWork.cardId && cardById.has(rootWork.cardId) ? rootWork.cardId : null;

    let owner: {
      attachmentKind: OwnershipAttachmentKind;
      ownerSessionKey: string | null;
      ownerCardId: string | null;
    };

    if (oref.kind === "owner_unverified") {
      owner = {
        attachmentKind: "owner_unverified",
        ownerSessionKey: null,
        ownerCardId: null,
      };
    } else if (oref.kind === "task") {
      // Missing/dangling parent task reference
      if (!rootWork.hasExplicitOwnerRef && rawPsk && state.sessions[rawPsk]) {
        owner = {
          attachmentKind: "session",
          ownerSessionKey: rawPsk,
          ownerCardId: sessionToCardId.get(rawPsk) ?? rootCid,
        };
      } else if (!rootWork.hasExplicitOwnerRef && rootCid) {
        owner = {
          attachmentKind: "card_direct",
          ownerSessionKey: null,
          ownerCardId: rootCid,
        };
      } else if (oref.session_key && state.sessions[oref.session_key]) {
        owner = {
          attachmentKind: "session",
          ownerSessionKey: oref.session_key,
          ownerCardId: sessionToCardId.get(oref.session_key) ?? rootCid,
        };
      } else {
        owner = {
          attachmentKind: "owner_unverified",
          ownerSessionKey: null,
          ownerCardId: null,
        };
      }
    } else if (oref.kind === "session") {
      const skey = oref.id || rawPsk;
      if (skey && state.sessions[skey]) {
        owner = {
          attachmentKind: "session",
          ownerSessionKey: skey,
          ownerCardId: sessionToCardId.get(skey) ?? rootCid,
        };
      } else if (rootCid) {
        owner = {
          attachmentKind: "card_direct",
          ownerSessionKey: null,
          ownerCardId: rootCid,
        };
      } else {
        owner = {
          attachmentKind: "owner_unverified",
          ownerSessionKey: null,
          ownerCardId: null,
        };
      }
    } else if (oref.kind === "human") {
      if (rootCid) {
        owner = {
          attachmentKind: "card_direct",
          ownerSessionKey: null,
          ownerCardId: rootCid,
        };
      } else {
        owner = {
          attachmentKind: "human",
          ownerSessionKey: null,
          ownerCardId: null,
        };
      }
    } else if (oref.kind === "card") {
      const cid =
        oref.id && cardById.has(oref.id) ? oref.id : rootCid;
      if (cid) {
        owner = {
          attachmentKind: "card_direct",
          ownerSessionKey: null,
          ownerCardId: cid,
        };
      } else {
        owner = {
          attachmentKind: "owner_unverified",
          ownerSessionKey: null,
          ownerCardId: null,
        };
      }
    } else {
      owner = {
        attachmentKind: "owner_unverified",
        ownerSessionKey: null,
        ownerCardId: null,
      };
    }

    const rootNode = buildNodeRecursive(rootWork, 0, owner);
    if (owner.attachmentKind === "session" && owner.ownerSessionKey) {
      const list = sessionRootsByKey.get(owner.ownerSessionKey) ?? [];
      list.push(rootNode);
      sessionRootsByKey.set(owner.ownerSessionKey, list);
    } else if (owner.attachmentKind === "card_direct" && owner.ownerCardId) {
      const list = cardDirectRootsByCardId.get(owner.ownerCardId) ?? [];
      list.push(rootNode);
      cardDirectRootsByCardId.set(owner.ownerCardId, list);
    } else if (owner.attachmentKind === "owner_unverified") {
      ownerUnverifiedRoots.push(rootNode);
    } else {
      ungroupedDirectRoots.push(rootNode);
    }
  }

  // Step 2b: Nest native sub-agent sessions that expose a parent conversation ID
  // under their parent conversation like child tasks (never user-owned, zero blue dots).
  const taskCoveredSessions = new Set<string>();
  for (const t of allTasksById.values()) {
    if (t.session_key) {
      taskCoveredSessions.add(t.session_key);
    }
    if (t.cli && t.native_session_id) {
      taskCoveredSessions.add(`${t.cli}:${t.native_session_id}`);
    }
  }
  for (const sess of Object.values(state.sessions ?? {})) {
    if (!sess || !sess.session_key || sessionToCardId.has(sess.session_key)) {
      continue;
    }
    if (taskCoveredSessions.has(sess.session_key)) {
      continue;
    }
    let parentSkey =
      typeof sess.parent_session_key === "string" && sess.parent_session_key.trim()
        ? sess.parent_session_key.trim()
        : null;
    if (!parentSkey && sess.cli === "agy" && sess.extra && typeof sess.extra === "object") {
      const rcid = sess.extra["root_conversation_id"];
      if (
        typeof rcid === "string" &&
        rcid.trim() &&
        sess.session_id &&
        rcid.trim() !== sess.session_id.trim()
      ) {
        parentSkey = `agy:${rcid.trim()}`;
      }
    }
    if (!parentSkey || parentSkey === sess.session_key || !state.sessions[parentSkey]) {
      continue;
    }
    const synthTaskId = `subagent:${sess.session_key}`;
    if (nodesById.has(synthTaskId)) {
      continue;
    }
    const isSubRunning = !sess.closed && sess.status === "running";
    const subStatus: TaskStatus = isSubRunning ? "running" : "completed";
    const extraModel =
      sess.extra && typeof sess.extra["model"] === "string"
        ? String(sess.extra["model"]).trim()
        : null;
    const synthTask: TaskRecord = {
      task_id: synthTaskId,
      work_id: synthTaskId,
      parent_task_id: null,
      parent_session_key: parentSkey,
      card_id: sessionToCardId.get(parentSkey) ?? null,
      cli: (sess.cli === "claude" ? "claude_note" : sess.cli) as TaskCliKind,
      model: extraModel || null,
      role: "worker",
      cwd: sess.cwd || "",
      cli_home: sess.cli_home ?? null,
      native_session_id: sess.session_id,
      session_key: sess.session_key,
      writer: null,
      status: subStatus,
      created_at: sess.created_at,
      started_at: sess.created_at,
      ended_at: isSubRunning ? null : sess.last_event_at || sess.updated_at,
      exit_code: isSubRunning ? null : 0,
      retries: 0,
      wrapper_pid: null,
      wrapper_started_at_ms: null,
      brief_path: null,
      result_path: null,
      log_path: null,
      title: resolveSessionDisplayLabel(sess, state.tasks),
      last_message_excerpt: null,
      error_reason: null,
      updated_at: sess.updated_at || sess.last_event_at || sess.created_at,
      target_nickname: getCanonicalCliLabel(sess.cli),
      owner_ref: { kind: "session", id: parentSkey, session_key: parentSkey },
    };
    allTasksById.set(synthTaskId, synthTask);
    const activeCounts = emptyActiveCounts();
    if (isSubRunning) {
      activeCounts.running = 1;
      activeCounts.totalActive = 1;
    }
    const subNode: OwnershipTaskNode = {
      task: synthTask,
      taskId: synthTaskId,
      parentTaskId: null,
      effectiveParentTaskId: null,
      attachmentKind: "session",
      ownerSessionKey: parentSkey,
      ownerCardId: sessionToCardId.get(parentSkey) ?? null,
      isActive: isSubRunning,
      isFinished: !isSubRunning,
      hasActiveInSubtree: isSubRunning,
      hasFinishedInSubtree: !isSubRunning,
      subtreeActiveCounts: activeCounts,
      subtreeUnreadCount: 0,
      hasUnreadInSubtree: false,
      cycleDetected: false,
      brokenParentTaskId: null,
      depth: 0,
      children: [],
      workId: synthTaskId,
      ownerRef: { kind: "session", id: parentSkey, session_key: parentSkey },
      isUserOwned: false,
      isOwnerUnverified: false,
      workInferred: false,
      roundCount: 1,
      activeRoundIndex: 1,
      queuedRoundCount: 0,
      rounds: [],
      waitingChildLabel: null,
      nativeParallelHidden: false,
    };
    nodesById.set(synthTaskId, subNode);
    const list = sessionRootsByKey.get(parentSkey) ?? [];
    list.push(subNode);
    sessionRootsByKey.set(parentSkey, list);
  }

  // Step 3: Build Conversation groups and Card / Ungrouped / Owner-Unverified buckets.
  const conversationBySessionKey = new Map<string, OwnershipConversationGroup>();
  for (const [skey, sroots] of sessionRootsByKey.entries()) {
    const cid = sessionToCardId.get(skey) ?? null;
    const grp = buildConversationGroup(
      skey,
      cid,
      state.sessions[skey] ?? null,
      sroots,
      allTasksById,
      unreadSet
    );
    conversationBySessionKey.set(skey, grp);
  }

  const cardBuckets: OwnershipCardBucket[] = [];
  const cardBucketById = new Map<string, OwnershipCardBucket>();

  for (const card of orderedCards) {
    const cardConvKeys: string[] = [];
    const seenConvKeys = new Set<string>();
    for (const memberKey of card.members) {
      let sk: string | null = null;
      if (memberKey.startsWith("term:")) {
        const term = state.terminals[memberKey.slice(5)];
        if (term?.session_key && state.sessions[term.session_key]) {
          sk = term.session_key;
        }
      } else if (state.sessions[memberKey]) {
        sk = memberKey;
      }
      if (sk && !seenConvKeys.has(sk) && conversationBySessionKey.has(sk)) {
        seenConvKeys.add(sk);
        cardConvKeys.push(sk);
      }
    }
    const conversations = cardConvKeys.map(
      (sk) => conversationBySessionKey.get(sk)!
    );
    const directRaw = cardDirectRootsByCardId.get(card.card_id) ?? [];
    const directPart = partitionRootListActiveAndFinished(directRaw);
    const cardDirectActiveCounts = sumActiveCountsInActiveRoots(
      directPart.activeRootTasks
    );
    const directFinSum = summarizeFinishedEntries(
      directPart.finishedEntries,
      allTasksById,
      unreadSet
    );
    const directUnique = collectUniqueTaskIdsInTrees(directRaw);
    let directUnreadAny = false;
    for (const tid of directUnique) {
      if (unreadSet.has(tid)) {
        directUnreadAny = true;
        break;
      }
    }

    const bucketTaskIds = new Set<string>(directUnique);
    for (const conv of conversations) {
      collectUniqueTaskIdsInTrees(conv.activeRootTasks, bucketTaskIds);
      for (const fe of conv.finishedEntries) {
        collectUniqueTaskIdsInTrees([fe.node], bucketTaskIds);
      }
    }

    const bucket: OwnershipCardBucket = {
      cardId: card.card_id,
      card,
      conversations,
      cardDirectActiveRoots: directPart.activeRootTasks,
      cardDirectFinishedEntries: directPart.finishedEntries,
      cardDirectActiveCounts,
      cardDirectFinishedCount: directFinSum.count,
      cardDirectFinishedFailedCount: directFinSum.failedCount,
      cardDirectFinishedUnreadCount: directFinSum.unreadCount,
      cardDirectHasUnread: directUnreadAny,
      totalTaskCount: bucketTaskIds.size,
    };
    cardBuckets.push(bucket);
    cardBucketById.set(card.card_id, bucket);
  }

  const ungroupedConvKeys = Array.from(conversationBySessionKey.keys())
    .filter((sk) => !sessionToCardId.has(sk))
    .sort((a, b) => {
      const sa = state.sessions[a];
      const sb = state.sessions[b];
      return (sb?.updated_at || "").localeCompare(sa?.updated_at || "") || a.localeCompare(b);
    });
  const ungroupedConvs = ungroupedConvKeys.map(
    (sk) => conversationBySessionKey.get(sk)!
  );
  const ungroupedPart = partitionRootListActiveAndFinished(ungroupedDirectRoots);
  const ungroupedFinSum = summarizeFinishedEntries(
    ungroupedPart.finishedEntries,
    allTasksById,
    unreadSet
  );
  const ungroupedDirectUnique = collectUniqueTaskIdsInTrees(ungroupedDirectRoots);
  let ungroupedDirectHasUnread = false;
  for (const tid of ungroupedDirectUnique) {
    if (unreadSet.has(tid)) {
      ungroupedDirectHasUnread = true;
      break;
    }
  }
  const ungroupedTotalIds = new Set<string>(ungroupedDirectUnique);
  for (const conv of ungroupedConvs) {
    collectUniqueTaskIdsInTrees(conv.activeRootTasks, ungroupedTotalIds);
    for (const fe of conv.finishedEntries) {
      collectUniqueTaskIdsInTrees([fe.node], ungroupedTotalIds);
    }
  }

  const ungroupedBucket: OwnershipUngroupedBucket = {
    conversations: ungroupedConvs,
    directActiveRoots: ungroupedPart.activeRootTasks,
    directFinishedEntries: ungroupedPart.finishedEntries,
    directFinishedCount: ungroupedFinSum.count,
    directFinishedFailedCount: ungroupedFinSum.failedCount,
    directFinishedUnreadCount: ungroupedFinSum.unreadCount,
    directHasUnread: ungroupedDirectHasUnread,
    totalTaskCount: ungroupedTotalIds.size,
  };

  const ownerUnverifiedPart =
    partitionRootListActiveAndFinished(ownerUnverifiedRoots);
  const ownerUnverifiedIds = collectUniqueTaskIdsInTrees(ownerUnverifiedRoots);

  return {
    allTasksById,
    nodesById,
    worksById,
    sessionToCardId,
    cardBuckets,
    cardBucketById,
    conversationBySessionKey,
    ungroupedBucket,
    ownerUnverifiedRoots: ownerUnverifiedPart.activeRootTasks,
    ownerUnverifiedFinishedEntries: ownerUnverifiedPart.finishedEntries,
    ownerUnverifiedTaskCount: ownerUnverifiedIds.size,
    ownerEvents: state.owner_events ?? [],
    cycleEdges,
    totalTaskCount: nodesById.size,
    sourceState: state,
  };
}

/**
 * Collect DOM ancestor nodeKeys that must be expanded to reveal a target task row.
 */
export function resolveOwnershipNodeForTarget(
  ownership: OwnershipModel,
  taskOrRoundOrWorkId: string
): OwnershipTaskNode | undefined {
  const clean = (taskOrRoundOrWorkId || "").trim();
  if (!clean) {
    return undefined;
  }
  const direct = ownership.nodesById.get(clean);
  if (direct) {
    return direct;
  }
  for (const node of ownership.nodesById.values()) {
    if (node.workId === clean) {
      return node;
    }
    if (
      Array.isArray(node.rounds) &&
      node.rounds.some((r) => r.round_id === clean || r.task_id === clean)
    ) {
      return node;
    }
  }
  return undefined;
}

export function collectAncestorNodeKeysForTask(
  ownership: OwnershipModel,
  taskId: string
): string[] {
  const targetNode = resolveOwnershipNodeForTarget(ownership, taskId);
  if (!targetNode) {
    return [];
  }
  const keys: string[] = [];
  if (targetNode.attachmentKind === "session" && targetNode.ownerSessionKey) {
    keys.push(sessionTreeNodeKey(targetNode.ownerSessionKey));
  }

  // Walk upward to see if this node is inside a wholly-finished subtree vs active tree
  const chain: OwnershipTaskNode[] = [];
  let cur: OwnershipTaskNode | undefined = targetNode;
  while (cur) {
    chain.unshift(cur);
    cur = cur.effectiveParentTaskId
      ? ownership.nodesById.get(cur.effectiveParentTaskId)
      : undefined;
  }

  let finishedBucketEntered = false;
  for (let i = 0; i < chain.length - 1; i++) {
    const ancestor = chain[i];
    const nextNode = chain[i + 1];
    if (!ancestor.hasActiveInSubtree || (!nextNode.hasActiveInSubtree && ancestor.hasActiveInSubtree)) {
      if (!finishedBucketEntered) {
        finishedBucketEntered = true;
        if (targetNode.attachmentKind === "session" && targetNode.ownerSessionKey) {
          keys.push(finishedSessionNodeKey(targetNode.ownerSessionKey));
        } else if (
          targetNode.attachmentKind === "card_direct" &&
          targetNode.ownerCardId
        ) {
          keys.push(finishedCardNodeKey(targetNode.ownerCardId));
        } else if (targetNode.attachmentKind === "owner_unverified") {
          keys.push("finished:owner_unverified");
        } else {
          keys.push(finishedUngroupedNodeKey());
        }
      }
      if (!ancestor.hasActiveInSubtree) {
        keys.push(taskTreeNodeKey(ancestor.taskId));
      }
    } else {
      keys.push(taskTreeNodeKey(ancestor.taskId));
    }
  }

  if (!targetNode.hasActiveInSubtree && !finishedBucketEntered) {
    if (targetNode.attachmentKind === "session" && targetNode.ownerSessionKey) {
      keys.push(finishedSessionNodeKey(targetNode.ownerSessionKey));
    } else if (
      targetNode.attachmentKind === "card_direct" &&
      targetNode.ownerCardId
    ) {
      keys.push(finishedCardNodeKey(targetNode.ownerCardId));
    } else if (targetNode.attachmentKind === "owner_unverified") {
      keys.push("finished:owner_unverified");
    } else {
      keys.push(finishedUngroupedNodeKey());
    }
  }

  return Array.from(new Set(keys));
}

export interface PartitionedCardTaskTrees {
  runningTaskTree: CardTaskTreeNode[];
  runningCount: number;
  finishedTaskTree: CardTaskTreeNode[];
  finishedCount: number;
  finishedUnreadCount: number;
  hasFinishedUnread: boolean;
}

function hasRunningOrQueuedInSubtree(node: CardTaskTreeNode): boolean {
  if (node.row.status === "running" || node.row.status === "queued") {
    return true;
  }
  return node.children.some(hasRunningOrQueuedInSubtree);
}

function countRunningOrQueuedInTree(nodes: readonly CardTaskTreeNode[]): number {
  let count = 0;
  const walk = (node: CardTaskTreeNode): void => {
    if (node.row.status === "running" || node.row.status === "queued") {
      count += 1;
    }
    for (const child of node.children) {
      walk(child);
    }
  };
  for (const root of nodes) {
    walk(root);
  }
  return count;
}

function compareTreeNodesNewestFirst(
  a: CardTaskTreeNode,
  b: CardTaskTreeNode
): number {
  const ta = Date.parse(a.row.createdAt || "");
  const tb = Date.parse(b.row.createdAt || "");
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
    return tb - ta;
  }
  const cmp = (b.row.createdAt || "").localeCompare(a.row.createdAt || "");
  if (cmp !== 0) {
    return cmp;
  }
  return b.row.taskId.localeCompare(a.row.taskId);
}

export function partitionCardTaskTrees(
  treeRes: CardTaskTreeResult,
  unreadSet: ReadonlySet<string>
): PartitionedCardTaskTrees {
  const runningTaskTree: CardTaskTreeNode[] = [];
  const finishedTaskTree: CardTaskTreeNode[] = [];

  for (const node of treeRes.topTaskTree) {
    if (hasRunningOrQueuedInSubtree(node)) {
      runningTaskTree.push(node);
    }
  }

  for (const node of treeRes.finishedTaskTree) {
    if (hasRunningOrQueuedInSubtree(node)) {
      runningTaskTree.push(node);
    } else {
      finishedTaskTree.push(node);
    }
  }

  runningTaskTree.sort(compareTreeNodesNewestFirst);
  finishedTaskTree.sort(compareTreeNodesNewestFirst);

  const runningCount = countRunningOrQueuedInTree(runningTaskTree);
  const finishedStats = countTaskTreeStats(finishedTaskTree);
  return {
    runningTaskTree,
    runningCount,
    finishedTaskTree,
    finishedCount: finishedStats.total,
    finishedUnreadCount: finishedStats.unread,
    hasFinishedUnread: finishedStats.unread > 0,
  };
}

export type AlertKind =
  | "waiting_approval"
  | "waiting_user"
  | "failed"
  | "overdue"
  | "suspectedStall";

export const ALERT_PRIORITY: Record<AlertKind, number> = {
  waiting_approval: 0,
  waiting_user: 1,
  failed: 2,
  overdue: 3,
  suspectedStall: 4,
};

export function classifyTaskAlertKind(
  task: Pick<TaskRecord, "status" | "sub_state">,
  flags?: { isOverdue?: boolean; suspectedStall?: boolean }
): AlertKind | null {
  const eff = getEffectiveTaskStatus(task);
  if (eff === "waiting_approval") return "waiting_approval";
  if (eff === "waiting_user") return "waiting_user";
  if (eff === "failed") return "failed";
  if (flags?.isOverdue) return "overdue";
  if (flags?.suspectedStall) return "suspectedStall";
  return null;
}

export function compareAlertPriority(
  a: { kind: AlertKind; timestampMs?: number | null },
  b: { kind: AlertKind; timestampMs?: number | null }
): number {
  const pa = ALERT_PRIORITY[a.kind] ?? 99;
  const pb = ALERT_PRIORITY[b.kind] ?? 99;
  if (pa !== pb) {
    return pa - pb;
  }
  return (b.timestampMs ?? 0) - (a.timestampMs ?? 0);
}

const MONITOR_ATTENTION_PRIORITY: Partial<Record<TaskStatus, number>> = {
  waiting_approval: ALERT_PRIORITY.waiting_approval,
  waiting_user: ALERT_PRIORITY.waiting_user,
  failed: ALERT_PRIORITY.failed,
};

function compareMonitorTasksByIsoNewest(
  isoA: string,
  isoB: string,
  taskA: TaskRecord,
  taskB: TaskRecord
): number {
  const ta = Date.parse(isoA);
  const tb = Date.parse(isoB);
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
    return tb - ta;
  }
  const cmp = isoB.localeCompare(isoA);
  if (cmp !== 0) {
    return cmp;
  }
  return compareTasksNewestFirst(taskA, taskB);
}

function compareAttentionTasks(a: TaskRecord, b: TaskRecord): number {
  const pa = MONITOR_ATTENTION_PRIORITY[a.status] ?? 99;
  const pb = MONITOR_ATTENTION_PRIORITY[b.status] ?? 99;
  if (pa !== pb) {
    return pa - pb;
  }
  const isoA = a.updated_at || a.ended_at || a.created_at || "";
  const isoB = b.updated_at || b.ended_at || b.created_at || "";
  return compareMonitorTasksByIsoNewest(isoA, isoB, a, b);
}

function compareMonitorFinishedTasksNewestFirst(
  a: TaskRecord,
  b: TaskRecord
): number {
  const isoA = a.ended_at || a.updated_at || a.created_at || "";
  const isoB = b.ended_at || b.updated_at || b.created_at || "";
  return compareMonitorTasksByIsoNewest(isoA, isoB, a, b);
}

function normalizeUsageCliName(
  cli: TaskCliKind | CliKind | string | null | undefined
): string {
  const clean = String(cli || "").trim().toLowerCase();
  if (clean === "claude_note" || clean === "claude_handoff" || clean === "note_only") {
    return "claude";
  }
  return clean || "unknown";
}

function normalizePolicyCallerKind(
  raw: string | null | undefined
): PolicyCallerKind {
  const clean = String(raw || "").trim().toLowerCase();
  if (clean === "human" || clean === "user") {
    return "human";
  }
  if (clean === "claude" || clean === "claude_note" || clean === "claude_handoff") {
    return "claude";
  }
  if (clean === "codex") {
    return "codex";
  }
  if (clean === "agy") {
    return "agy";
  }
  return "unknown";
}

function normalizePolicyTargetCliKind(
  raw: string | null | undefined
): PolicyTargetCliKind {
  const clean = String(raw || "").trim().toLowerCase();
  if (clean === "agy") {
    return "agy";
  }
  if (clean === "claude" || clean === "claude_note" || clean === "claude_handoff" || clean === "note_only") {
    return "claude";
  }
  return "codex";
}

function trimDecimalZeros(raw: string): string {
  return raw.includes(".") ? raw.replace(/\.?0+$/, "") : raw;
}

export function formatTokenCountCompact(
  count: number | null | undefined
): string {
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) {
    return "0";
  }
  const n = Math.round(count);
  if (n === 0) {
    return "0";
  }
  if (n >= 1_000_000) {
    const raw = trimDecimalZeros((n / 1_000_000).toFixed(3));
    return `${raw}M`;
  }
  if (n >= 1_000) {
    const decimals = n >= 100_000 ? 0 : 1;
    const raw = trimDecimalZeros((n / 1_000).toFixed(decimals));
    return `${raw}k`;
  }
  return String(n);
}

export function formatUsdCost(usd: number | null | undefined): string {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) {
    return "费用未知";
  }
  if (usd > 0 && usd < 0.01) {
    return `$${usd.toFixed(3)}`;
  }
  return `$${usd.toFixed(2)}`;
}

/**
 * Calibrated weighted-token rate thresholds (eq-tokens / min), shared across all rows, CLIs & windows.
 * Levels (eq-tokens / min):
 *   level 0 = confirmed zero, 1 = <10k/m, 2 = 10k-50k/m, 3 = 50k-200k/m, 4 = 200k-800k/m, 5 = >=800k/m, null = unknown.
 */
export const WEIGHTED_RATE_THRESHOLDS = [10_000, 50_000, 200_000, 800_000] as const;

export const DEFAULT_RELATIVE_WEIGHTS: Record<string, PricingModelRates> = {
  claude: { input: 1.0, cached_input: 0.1, cache_write: 1.25, output: 5.0 },
  codex: { input: 1.0, cached_input: 0.1, cache_write: 1.25, output: 5.0 },
  agy: { input: 1.0, cached_input: 0.1, cache_write: 1.25, output: 5.0 },
};

const _tsPriceIndexCache = new WeakMap<
  Record<string, PricingModelRates>,
  Map<string, { key: string; rates: PricingModelRates }>
>();

function lookupModelPriceTs(
  pricing: UsageSnapshotSuccessResult["pricing"] | null | undefined,
  cli: string,
  model: string | null | undefined
): PricingModelRates | null {
  if (!pricing?.providers || !model) {
    return null;
  }
  const prov = normalizeUsageCliName(cli);
  const provMap = pricing.providers[prov];
  if (!provMap || typeof provMap !== "object") {
    return null;
  }
  const clean = model.trim();
  if (!clean) {
    return null;
  }
  if (provMap[clean]) {
    return provMap[clean];
  }
  let idx = _tsPriceIndexCache.get(provMap);
  if (!idx) {
    idx = new Map();
    for (const [k, rates] of Object.entries(provMap)) {
      if (rates && typeof rates === "object") {
        idx.set(k.toLowerCase(), { key: k, rates });
      }
    }
    _tsPriceIndexCache.set(provMap, idx);
  }
  const direct = idx.get(clean.toLowerCase());
  if (direct) {
    return direct.rates;
  }
  // Conservative prefix / context / date normalization matching Python usage.py
  const strippedPref = clean.replace(/^(?:anthropic|openai|google)\//i, "");
  const strippedCtx = strippedPref.replace(/\[\d+[mk]\]$/i, "");
  const strippedDate = strippedCtx.replace(/(?:-\d{8}|-\d{4}-\d{2}-\d{2})$/, "");
  for (const cand of [strippedPref, strippedCtx, strippedDate]) {
    if (cand && cand !== clean) {
      const hit = idx.get(cand.toLowerCase());
      if (hit) {
        return hit.rates;
      }
    }
  }
  return null;
}

export function isQuotaOnlyUnpricedModelTs(
  pricing: UsageSnapshotSuccessResult["pricing"] | null | undefined,
  cli: string,
  model: string | null | undefined
): boolean {
  const prov = normalizeUsageCliName(cli);
  if (prov !== "agy" || typeof model !== "string") {
    return false;
  }
  const clean = model.trim();
  if (!clean || clean.toLowerCase() === "unknown") {
    return false;
  }
  if (!pricing) {
    return false;
  }
  // Manually set or catalogue-matched price ALWAYS takes precedence over negative_cache
  if (lookupModelPriceTs(pricing, prov, clean) !== null) {
    return false;
  }
  const neg = pricing.negative_cache;
  if (!neg || typeof neg !== "object") {
    return false;
  }
  const targetExact = `agy:${clean}`;
  let tsVal = neg[targetExact];
  if (tsVal === undefined) {
    const low = targetExact.toLowerCase();
    for (const [k, v] of Object.entries(neg)) {
      if (k.trim().toLowerCase() === low) {
        tsVal = v;
        break;
      }
    }
  }
  return typeof tsVal === "string" && Number.isFinite(Date.parse(tsVal));
}

export function formatQuotaRatePerHour(pctPerHour: number | null | undefined): string {
  if (typeof pctPerHour !== "number" || !Number.isFinite(pctPerHour) || pctPerHour < 0) {
    return "—";
  }
  if (pctPerHour === 0) {
    return "0%/h";
  }
  if (pctPerHour < 0.01) {
    return `${pctPerHour.toFixed(3)}%/h`;
  }
  if (pctPerHour < 10) {
    return `${pctPerHour.toFixed(2)}%/h`;
  }
  return `${pctPerHour.toFixed(1)}%/h`;
}

export function computeQuotaPctPerHourFromRate(params: {
  rateWpm: number | null | undefined;
  costPerMinUsd?: number | null;
  quotaPctPer1mWt?: number | null;
  quotaCalibrationUnit?: "usd" | "weighted_tokens" | null;
  quotaKPerUnit?: number | null;
}): number | null {
  const { rateWpm, costPerMinUsd, quotaPctPer1mWt, quotaCalibrationUnit, quotaKPerUnit } = params;
  if (typeof rateWpm !== "number" || !Number.isFinite(rateWpm) || rateWpm < 0) {
    return null;
  }
  if (rateWpm === 0) {
    return 0;
  }
  if (
    quotaCalibrationUnit === "usd" &&
    typeof costPerMinUsd === "number" &&
    Number.isFinite(costPerMinUsd) &&
    costPerMinUsd > 0 &&
    typeof quotaKPerUnit === "number" &&
    Number.isFinite(quotaKPerUnit) &&
    quotaKPerUnit > 0
  ) {
    return costPerMinUsd * 60 * quotaKPerUnit;
  }
  if (
    typeof quotaPctPer1mWt === "number" &&
    Number.isFinite(quotaPctPer1mWt) &&
    quotaPctPer1mWt > 0
  ) {
    return ((rateWpm * 60) / 1_000_000) * quotaPctPer1mWt;
  }
  return null;
}

function getRelativeWeightsTs(
  pricing: UsageSnapshotSuccessResult["pricing"] | null | undefined,
  cli: string
): PricingModelRates {
  const prov = normalizeUsageCliName(cli);
  const base = DEFAULT_RELATIVE_WEIGHTS[prov] ?? DEFAULT_RELATIVE_WEIGHTS.codex;
  const custom = pricing?.relativeWeights?.[prov];
  if (
    custom &&
    typeof custom.input === "number" &&
    custom.input > 0 &&
    Number.isFinite(custom.input)
  ) {
    return {
      input: custom.input,
      cached_input:
        typeof custom.cached_input === "number" && custom.cached_input >= 0
          ? custom.cached_input
          : base.cached_input,
      cache_write:
        typeof custom.cache_write === "number" && custom.cache_write >= 0
          ? custom.cache_write
          : base.cache_write,
      output:
        typeof custom.output === "number" && custom.output >= 0
          ? custom.output
          : base.output,
    };
  }
  return base;
}

export function normalizeTokensTs(
  raw: Partial<TaskTokenTotals> & { cached?: number; reasoning?: number } | null | undefined
): TaskTokenTotals {
  if (!raw || typeof raw !== "object") {
    return { input: 0, cached_input: 0, cache_write: 0, output: 0, total: 0 };
  }
  const input = Math.max(0, Math.floor(Number(raw.input ?? 0) || 0));
  const cached = Math.max(
    0,
    Math.floor(
      Number(
        raw.cached !== undefined && raw.cached !== null
          ? raw.cached
          : raw.cached_input ?? 0
      ) || 0
    )
  );
  const cacheWrite = Math.max(0, Math.floor(Number(raw.cache_write ?? 0) || 0));
  const output = Math.max(0, Math.floor(Number(raw.output ?? 0) || 0));
  return {
    input,
    cached_input: cached,
    cache_write: cacheWrite,
    output,
    total: input + cached + cacheWrite + output,
  };
}

export function computeWeightedTokensTs(
  tokens: Partial<TaskTokenTotals> & { cached?: number } | null | undefined,
  pricing: UsageSnapshotSuccessResult["pricing"] | null | undefined,
  cli: string,
  model: string | null | undefined
): {
  weightedTokens: number;
  weightSource: WeightSourceKind;
  priced: boolean;
  costUsd: number | null;
} {
  const norm = normalizeTokensTs(tokens);
  const rates = lookupModelPriceTs(pricing, cli, model);
  const fallback = getRelativeWeightsTs(pricing, cli);
  let weights = fallback;
  let weightSource: WeightSourceKind = "default_weights";
  let costUsd: number | null = null;
  if (rates && rates.input > 0) {
    weights = {
      input: 1.0,
      cached_input: rates.cached_input / rates.input,
      cache_write: rates.cache_write / rates.input,
      output: rates.output / rates.input,
    };
    weightSource = "model_price";
    costUsd =
      Math.round(
        ((norm.input * rates.input +
          norm.cached_input * rates.cached_input +
          norm.cache_write * rates.cache_write +
          norm.output * rates.output) /
          1_000_000) *
          1e8
      ) / 1e8;
  } else if (rates) {
    costUsd =
      Math.round(
        ((norm.input * rates.input +
          norm.cached_input * rates.cached_input +
          norm.cache_write * rates.cache_write +
          norm.output * rates.output) /
          1_000_000) *
          1e8
      ) / 1e8;
  }
  const wt =
    norm.input * weights.input +
    norm.cached_input * weights.cached_input +
    norm.cache_write * weights.cache_write +
    norm.output * weights.output;
  return {
    weightedTokens: Math.round(wt * 1e4) / 1e4,
    weightSource,
    priced: rates !== null,
    costUsd,
  };
}

export function rateToHeatLevel(
  weightedTokensPerMin: number | null | undefined,
  confirmedZero: boolean = false
): TimelineRateLevel {
  if (
    typeof weightedTokensPerMin !== "number" ||
    !Number.isFinite(weightedTokensPerMin) ||
    weightedTokensPerMin < 0
  ) {
    return null;
  }
  if (weightedTokensPerMin === 0) {
    return confirmedZero ? 0 : null;
  }
  if (weightedTokensPerMin < WEIGHTED_RATE_THRESHOLDS[0]) {
    return 1;
  }
  if (weightedTokensPerMin < WEIGHTED_RATE_THRESHOLDS[1]) {
    return 2;
  }
  if (weightedTokensPerMin < WEIGHTED_RATE_THRESHOLDS[2]) {
    return 3;
  }
  if (weightedTokensPerMin < WEIGHTED_RATE_THRESHOLDS[3]) {
    return 4;
  }
  return 5;
}

export function formatWeightedRateCompact(
  wpm: number | null | undefined
): string {
  if (typeof wpm !== "number" || !Number.isFinite(wpm) || wpm < 0) {
    return "—";
  }
  if (wpm === 0) {
    return "0/m";
  }
  return `${formatTokenCountCompact(wpm)}/m`;
}

export function formatUsdRatePerMin(usdPerMin: number | null | undefined): string {
  if (typeof usdPerMin !== "number" || !Number.isFinite(usdPerMin) || usdPerMin < 0) {
    return "";
  }
  if (usdPerMin > 0 && usdPerMin < 0.01) {
    return `$${usdPerMin.toFixed(4)}/min`;
  }
  return `$${usdPerMin.toFixed(2)}/min`;
}

export function formatRowOwnTotal(params: {
  costUsd: number | null;
  weightedTokens: number | null;
  priced: boolean;
  partial: boolean;
  hasMeasured: boolean;
  isNoUsage?: boolean;
}): string {
  if (!params.hasMeasured) {
    return params.isNoUsage ? "0" : "—";
  }
  if (params.isNoUsage && !params.partial && (params.weightedTokens ?? 0) === 0) {
    return "0";
  }
  const suffix = params.partial ? "+" : "";
  if (params.priced && typeof params.costUsd === "number" && Number.isFinite(params.costUsd)) {
    return `${formatUsdCost(params.costUsd)}${suffix}`;
  }
  if (typeof params.weightedTokens === "number" && Number.isFinite(params.weightedTokens)) {
    return `${formatTokenCountCompact(params.weightedTokens)}${suffix}`;
  }
  return "—";
}

function isConfirmedNoUsageTerminalTaskTs(
  task: Pick<TaskRecord, "status"> &
    Partial<Pick<TaskRecord, "started_at" | "native_session_id" | "session_key" | "transcript_path">>
): boolean {
  const st = String(task.status || "").trim().toLowerCase();
  if (st !== "completed" && st !== "failed" && st !== "cancelled" && st !== "taken_over") {
    return false;
  }
  if ("started_at" in task && (!task.started_at || !String(task.started_at).trim())) {
    return true;
  }
  if (st === "failed" || st === "cancelled") {
    const hasSessionFields =
      "native_session_id" in task || "session_key" in task || "transcript_path" in task;
    if (hasSessionFields) {
      const hasNsid = typeof task.native_session_id === "string" && task.native_session_id.trim().length > 0;
      const hasSkey = typeof task.session_key === "string" && task.session_key.trim().length > 0;
      const hasTp = typeof task.transcript_path === "string" && task.transcript_path.trim().length > 0;
      if (!hasNsid && !hasSkey && !hasTp) {
        return true;
      }
    }
  }
  return false;
}

function inferPoolNameTs(cli: string, model: string | null | undefined, quotaObj?: Record<string, unknown> | null): string {
  const rawPool = typeof quotaObj?.pool === "string" ? quotaObj.pool.trim().toLowerCase() : "";
  if (rawPool) {
    if (cli === "agy") {
      if (rawPool.includes("claude") || rawPool.includes("gpt")) {
        return "claude_gpt";
      }
      if (rawPool.includes("gemini")) {
        return "gemini";
      }
    }
    return rawPool;
  }
  if (cli === "claude") {
    return "claude";
  }
  if (cli === "codex") {
    return "codex";
  }
  if (cli === "agy") {
    const mLow = String(model || "").toLowerCase();
    return mLow.includes("claude") || mLow.includes("gpt") ? "claude_gpt" : "gemini";
  }
  return "default";
}

function lookupInMemoryPoolCalibration(
  cli: string,
  pool: string,
  resetIso: string | null,
  usageSnapshot?: UsageSnapshotResult | null
): PoolCalibrationRecord | null {
  if (!usageSnapshot?.ok || !usageSnapshot.pool_calibrations) {
    return null;
  }
  const all = Object.values(usageSnapshot.pool_calibrations);
  const matching = all.filter((c) => c && c.cli === cli && c.pool === pool);
  if (matching.length === 0) {
    return null;
  }
  if (resetIso) {
    const targetMs = Date.parse(resetIso);
    const exact = matching.find((c) => {
      if (!c.resets_at_iso) {
        return false;
      }
      const cMs = Date.parse(c.resets_at_iso);
      return Number.isFinite(targetMs) && Number.isFinite(cMs)
        ? Math.abs(cMs - targetMs) <= 60_000
        : c.resets_at_iso === resetIso;
    });
    if (exact) {
      return exact;
    }
  }
  // Prefer calibrated pool with latest reset_key
  const sorted = [...matching].sort((a, b) => {
    const aCal = a.status === "calibrated" ? 1 : 0;
    const bCal = b.status === "calibrated" ? 1 : 0;
    if (aCal !== bCal) {
      return bCal - aCal;
    }
    return String(b.reset_key || "").localeCompare(String(a.reset_key || ""));
  });
  return sorted[0] ?? null;
}

/**
 * Round-specific usage & rate resolver:
 * 1. NEVER falls back to usageSnapshot.works[work_id].
 * 2. Frozen final task.usage beats stale/in_progress/unavailable usageSnapshot.tasks[task_id].
 * 3. Respects observation_quality so missing != $0.00 / level 0.
 * 4. Computes weekly share in memory from pool_calibrations when state changed since last snapshot.
 */
export function resolveRoundUsage(
  task: Pick<
    TaskRecord,
    "task_id" | "cli" | "status" | "model" | "target_snapshot" | "usage"
  > &
    Partial<Pick<TaskRecord, "started_at" | "native_session_id" | "session_key" | "transcript_path">>,
  durationMs: number,
  usageSnapshot?: UsageSnapshotResult | null
): TimelineConsumption {
  const cli = normalizeUsageCliName(task.cli);
  const durMin = Math.max(durationMs, 1_000) / 60_000;
  const pricing = usageSnapshot && usageSnapshot.ok ? usageSnapshot.pricing : null;
  const snapRec =
    usageSnapshot && usageSnapshot.ok
      ? usageSnapshot.tasks?.[task.task_id] ?? null
      : null;
  const frozenRaw =
    task.usage && typeof task.usage === "object" ? task.usage : null;
  const taskHasFrozen = Boolean(frozenRaw && frozenRaw.frozen !== false);

  const model =
    (typeof frozenRaw?.model === "string" && frozenRaw.model.trim()
      ? frozenRaw.model.trim()
      : null) ??
    (snapRec?.models_used?.[0] ?? null) ??
    (typeof task.model === "string" && task.model.trim() ? task.model.trim() : null) ??
    task.target_snapshot?.resolvedModel ??
    null;

  // Queued round (not yet started) -> confirmed zero
  if (task.status === "queued" && (!snapRec || snapRec.usage_status === "queued") && !taskHasFrozen) {
    return {
      cli,
      quality: "final",
      observationQuality: "observed",
      baselineUncertain: false,
      level: 0,
      weightedTokens: 0,
      weightedTokensPerMin: 0,
      costUsd: 0,
      costPerMinUsd: 0,
      priced: false,
      weightSource: null,
      tokens: { input: 0, cached_input: 0, cache_write: 0, output: 0, total: 0 },
      weeklySharePct: null,
      weeklyShareStatus: "unavailable",
      weeklyShareLabel: null,
      weeklyShareReason: null,
      durationMs,
    };
  }

  // Decide canonical source: frozen final task.usage beats stale / non-frozen snapshot
  const useFrozenDirect =
    taskHasFrozen &&
    (!snapRec || !snapRec.frozen || snapRec.usage_status === "in_progress" || snapRec.usage_available === false);

  let obsQuality: TokenObservationQuality = "unavailable";
  let baselineUncertain = false;
  let tokens: TaskTokenTotals | null = null;
  let weightedTokens: number | null = null;
  let weightSource: WeightSourceKind | null = null;
  let costUsd: number | null = null;
  let priced = false;
  let quality: "final" | "partial" | "unknown" = "unknown";
  let weeklySharePct: number | null = null;
  let weeklyShareStatus: string | null = null;
  let weeklyShareLabel: string | null = null;
  let weeklyShareReason: string | null = null;

  const isTerminalTask =
    task.status === "completed" ||
    task.status === "failed" ||
    task.status === "cancelled" ||
    task.status === "taken_over";

  if (useFrozenDirect && frozenRaw) {
    const normTok = normalizeTokensTs(frozenRaw.tokens ?? (frozenRaw as unknown as Partial<TaskTokenTotals>));
    const rawOq = frozenRaw.observation_quality;
    if (
      rawOq === "no_usage" ||
      frozenRaw.usage_status === "no_usage" ||
      (isTerminalTask &&
        frozenRaw.tokens !== undefined &&
        frozenRaw.tokens !== null &&
        normTok.total === 0 &&
        rawOq !== "unavailable")
    ) {
      obsQuality = "no_usage";
    } else if (
      rawOq === "observed" ||
      rawOq === "partial" ||
      rawOq === "backfilled" ||
      rawOq === "unavailable"
    ) {
      obsQuality = rawOq;
    } else {
      obsQuality = normTok.total > 0 ? "observed" : "unavailable";
    }
    baselineUncertain = Boolean(frozenRaw.baseline_uncertain);
    if (obsQuality === "no_usage") {
      tokens = { input: 0, cached_input: 0, cache_write: 0, output: 0, total: 0 };
      weightedTokens = 0;
      weightSource = null;
      priced = false;
      costUsd = 0;
      quality = "final";
      weeklySharePct = 0;
      weeklyShareStatus = "no_usage";
      weeklyShareLabel = "无用量";
      weeklyShareReason = null;
    } else if (obsQuality !== "unavailable") {
      tokens = normTok;
      const calc = computeWeightedTokensTs(normTok, pricing, cli, model);
      weightedTokens =
        typeof frozenRaw.weighted_tokens === "number" && Number.isFinite(frozenRaw.weighted_tokens)
          ? frozenRaw.weighted_tokens
          : calc.weightedTokens;
      weightSource = frozenRaw.weight_source ?? calc.weightSource;
      priced = calc.priced || (typeof frozenRaw.cost_usd === "number" && Number.isFinite(frozenRaw.cost_usd) && !frozenRaw.has_unpriced);
      costUsd =
        typeof frozenRaw.cost_usd === "number" && Number.isFinite(frozenRaw.cost_usd) && !frozenRaw.has_unpriced
          ? frozenRaw.cost_usd
          : calc.costUsd;
      quality = obsQuality === "partial" ? "partial" : "final";
    }
  } else if (snapRec) {
    const normTok = normalizeTokensTs(snapRec.tokens);
    const rawOq = snapRec.observation_quality;
    if (snapRec.usage_status === "no_usage" || rawOq === "no_usage") {
      obsQuality = "no_usage";
    } else if (
      snapRec.usage_available === false ||
      snapRec.usage_status === "unavailable" ||
      snapRec.usage_status === "in_progress"
    ) {
      obsQuality = "unavailable";
    } else if (
      rawOq === "observed" ||
      rawOq === "partial" ||
      rawOq === "backfilled" ||
      rawOq === "unavailable"
    ) {
      obsQuality = rawOq;
    } else {
      obsQuality = normTok.total > 0 ? (snapRec.usage_status === "streaming" ? "partial" : "observed") : "unavailable";
    }
    baselineUncertain = Boolean(snapRec.baseline_uncertain || frozenRaw?.baseline_uncertain);
    if (obsQuality === "no_usage") {
      tokens = { input: 0, cached_input: 0, cache_write: 0, output: 0, total: 0 };
      weightedTokens = 0;
      weightSource = null;
      priced = false;
      costUsd = 0;
      quality = "final";
      weeklySharePct = 0;
      weeklyShareStatus = "no_usage";
      weeklyShareLabel = "无用量";
      weeklyShareReason = null;
    } else if (obsQuality !== "unavailable") {
      tokens = normTok;
      const calc = computeWeightedTokensTs(normTok, pricing, cli, model);
      weightedTokens =
        typeof snapRec.weighted_tokens === "number" && Number.isFinite(snapRec.weighted_tokens)
          ? snapRec.weighted_tokens
          : calc.weightedTokens;
      weightSource = snapRec.weight_source ?? calc.weightSource;
      priced = !snapRec.has_unpriced && typeof snapRec.cost_usd === "number" && Number.isFinite(snapRec.cost_usd);
      costUsd = priced ? snapRec.cost_usd : null;
      quality =
        snapRec.frozen && (obsQuality === "observed" || obsQuality === "backfilled")
          ? "final"
          : "partial";
      weeklySharePct = typeof snapRec.weekly_share_pct === "number" ? snapRec.weekly_share_pct : null;
      weeklyShareStatus = snapRec.weekly_share_status ?? null;
      weeklyShareLabel = snapRec.weekly_share_label ?? null;
      weeklyShareReason = snapRec.weekly_share_reason ?? null;
    } else {
      weeklySharePct = typeof snapRec.weekly_share_pct === "number" ? snapRec.weekly_share_pct : null;
      weeklyShareStatus = snapRec.weekly_share_status ?? null;
      weeklyShareLabel = snapRec.weekly_share_label ?? null;
      weeklyShareReason = snapRec.weekly_share_reason ?? null;
    }
  } else if (isConfirmedNoUsageTerminalTaskTs(task)) {
    obsQuality = "no_usage";
    tokens = { input: 0, cached_input: 0, cache_write: 0, output: 0, total: 0 };
    weightedTokens = 0;
    weightSource = null;
    priced = false;
    costUsd = 0;
    quality = "final";
    weeklySharePct = 0;
    weeklyShareStatus = "no_usage";
    weeklyShareLabel = "无用量";
    weeklyShareReason = null;
  }

  // In-memory pool calibration lookup & quota %/hour rate conversion
  let matchedCal: PoolCalibrationRecord | null = null;
  if (quality !== "unknown" && obsQuality !== "no_usage" && weightedTokens !== null) {
    const exactPoolKey = snapRec?.weekly_share_pool_key ?? null;
    if (exactPoolKey && usageSnapshot?.ok && usageSnapshot.pool_calibrations?.[exactPoolKey]) {
      matchedCal = usageSnapshot.pool_calibrations[exactPoolKey];
    } else if (
      weeklySharePct === null &&
      weeklyShareStatus !== "insufficient_calibration" &&
      weeklyShareReason !== "pool_not_calibrated_for_window"
    ) {
      const qEnd = (frozenRaw?.quota_end as Record<string, unknown> | null | undefined) ?? null;
      const qStart = (frozenRaw?.quota_start as Record<string, unknown> | null | undefined) ?? null;
      const pool =
        snapRec?.weekly_share_pool ??
        inferPoolNameTs(cli, model, qEnd ?? qStart);
      const resetIso =
        (typeof qEnd?.resets_at_iso === "string" ? qEnd.resets_at_iso : null) ??
        (typeof qStart?.resets_at_iso === "string" ? qStart.resets_at_iso : null);
      matchedCal = lookupInMemoryPoolCalibration(cli, pool, resetIso, usageSnapshot);
    }

    if (weeklySharePct === null) {
      if (matchedCal && matchedCal.status === "calibrated") {
        const unitVal = matchedCal.unit === "usd" ? costUsd : weightedTokens;
        if (unitVal !== null && typeof matchedCal.k_pct_per_unit === "number" && Number.isFinite(matchedCal.k_pct_per_unit)) {
          weeklySharePct = Math.round(Math.min(100, Math.max(0, unitVal * matchedCal.k_pct_per_unit)) * 100) / 100;
          weeklyShareStatus = "estimated";
          weeklyShareLabel = "估算";
          weeklyShareReason = null;
        } else if (
          typeof matchedCal.k_pct_per_1m_weighted_tokens === "number" &&
          Number.isFinite(matchedCal.k_pct_per_1m_weighted_tokens)
        ) {
          weeklySharePct =
            Math.round(
              Math.min(100, Math.max(0, (weightedTokens / 1_000_000) * matchedCal.k_pct_per_1m_weighted_tokens)) * 100
            ) / 100;
          weeklyShareStatus = "estimated";
          weeklyShareLabel = "估算";
          weeklyShareReason = null;
        }
      } else if (matchedCal && matchedCal.status === "insufficient" && (!weeklyShareStatus || weeklyShareReason === "no_task_usage")) {
        weeklyShareStatus = "insufficient_calibration";
        weeklyShareLabel = "校准不足";
        weeklyShareReason = matchedCal.reason ?? "too_few_quota_samples";
      } else if (!weeklyShareStatus || weeklyShareReason === "no_task_usage") {
        weeklyShareStatus = "insufficient_calibration";
        weeklyShareLabel = "该时段配额池未校准";
        weeklyShareReason = "pool_not_calibrated_for_window";
      }
    }
  } else if (quality === "unknown" && !weeklyShareLabel) {
    weeklyShareStatus = weeklyShareStatus ?? "unavailable";
    weeklyShareLabel = "无记录";
  }

  const wpm =
    quality !== "unknown" && weightedTokens !== null
      ? weightedTokens / durMin
      : null;
  const costPerMin =
    quality !== "unknown" && priced && costUsd !== null
      ? costUsd / durMin
      : null;
  const calIsValid = Boolean(
    matchedCal &&
      matchedCal.status === "calibrated" &&
      ((typeof matchedCal.k_pct_per_1m_weighted_tokens === "number" &&
        Number.isFinite(matchedCal.k_pct_per_1m_weighted_tokens) &&
        matchedCal.k_pct_per_1m_weighted_tokens > 0) ||
        (matchedCal.unit === "usd" &&
          typeof matchedCal.k_pct_per_unit === "number" &&
          Number.isFinite(matchedCal.k_pct_per_unit) &&
          matchedCal.k_pct_per_unit > 0))
  );
  const quotaPctPer1mWt = calIsValid
    ? matchedCal!.k_pct_per_1m_weighted_tokens ?? null
    : null;
  const quotaCalibrationUnit = calIsValid ? matchedCal!.unit : null;
  const quotaKPerUnit = calIsValid ? matchedCal!.k_pct_per_unit : null;
  const quotaPctPerHour =
    obsQuality === "no_usage"
      ? 0
      : calIsValid
      ? computeQuotaPctPerHourFromRate({
          rateWpm: wpm,
          costPerMinUsd: costPerMin,
          quotaPctPer1mWt,
          quotaCalibrationUnit,
          quotaKPerUnit,
        })
      : weeklySharePct !== null && wpm !== null && wpm > 0
      ? (weeklySharePct / durMin) * 60
      : null;
  const quotaFallbackReason =
    quality !== "unknown" && obsQuality !== "no_usage" && quotaPctPerHour === null && wpm !== null && wpm > 0
      ? formatWeeklyShareStatusLabel(null, weeklyShareStatus, weeklyShareReason, weeklyShareLabel)
      : null;
  const quotaOnlyPricing =
    !priced &&
    quality !== "unknown" &&
    obsQuality !== "no_usage" &&
    Boolean(
      snapRec?.quota_only_pricing ||
        snapRec?.cost_status === "quota_only" ||
        isQuotaOnlyUnpricedModelTs(pricing, cli, model)
    );
  const level = rateToHeatLevel(
    wpm,
    obsQuality === "no_usage" ||
      ((obsQuality === "observed" || obsQuality === "backfilled") &&
        tokens !== null &&
        tokens.total === 0)
  );

  return {
    cli,
    quality,
    observationQuality: obsQuality,
    baselineUncertain,
    level,
    weightedTokens,
    weightedTokensPerMin: wpm,
    costUsd,
    costPerMinUsd: costPerMin,
    priced,
    weightSource,
    tokens,
    weeklySharePct,
    weeklyShareStatus,
    weeklyShareLabel,
    weeklyShareReason,
    quotaOnlyPricing,
    quotaPctPerHour,
    quotaPctPer1mWt,
    quotaCalibrationUnit,
    quotaKPerUnit,
    quotaFallbackReason,
    durationMs,
  };
}

function formatWeeklyShareStatusLabel(
  pct: number | null | undefined,
  status: string | null | undefined,
  reason?: string | null,
  explicitLabel?: string | null
): string {
  const cleanStatus = typeof status === "string" ? status.trim() : "";
  const cleanReason = typeof reason === "string" ? reason.trim() : "";
  if (
    cleanStatus === "no_usage" ||
    cleanReason === "no_usage" ||
    explicitLabel === "无用量"
  ) {
    return "无用量（0%）";
  }
  if (
    cleanStatus === "overlap_ambiguous" ||
    cleanStatus === "overlapped" ||
    cleanReason === "overlap_ambiguous" ||
    explicitLabel === "与其他任务重叠，无法单独计算"
  ) {
    return "与其他任务重叠，无法单独计算";
  }
  if (typeof pct === "number" && Number.isFinite(pct)) {
    return `估算周占比 ${pct.toFixed(2)}%`;
  }
  if (
    cleanReason === "pool_not_calibrated_for_window" ||
    explicitLabel === "该时段配额池未校准"
  ) {
    return "该时段配额池未校准";
  }
  if (cleanStatus === "insufficient_calibration" || explicitLabel === "校准不足") {
    return "校准不足";
  }
  if (cleanReason === "cross_reset" || explicitLabel === "跨重置周期") {
    return "跨重置周期";
  }
  if (cleanReason === "no_task_usage" || explicitLabel === "无记录") {
    return "无记录";
  }
  if (cleanStatus === "coverage_insufficient") {
    return "覆盖不足";
  }
  return "周占比未知";
}

export function buildTaskUsageDisplay(
  task: Pick<
    TaskRecord,
    "task_id" | "work_id" | "cli" | "status" | "model" | "target_snapshot" | "usage"
  > &
    Partial<
      Pick<TaskRecord, "started_at" | "native_session_id" | "session_key" | "transcript_path">
    > & { role?: TaskRole | string | null },
  usageSnapshot?: UsageSnapshotResult | null,
  options?: { roundOnly?: boolean }
): MonitorTaskUsageDisplay | null {
  const roundOnly = Boolean(options?.roundOnly);
  const snapTaskRec =
    usageSnapshot && usageSnapshot.ok
      ? usageSnapshot.tasks?.[task.task_id]
      : undefined;
  const snapWorkRec =
    !roundOnly && usageSnapshot && usageSnapshot.ok && task.work_id
      ? usageSnapshot.works?.[task.work_id]
      : undefined;
  const liveRec = snapTaskRec ?? snapWorkRec;

  const taskHasFrozen = Boolean(
    task.usage && typeof task.usage === "object" && task.usage.frozen !== false
  );
  const preferFrozen =
    taskHasFrozen &&
    (!liveRec ||
      !liveRec.frozen ||
      liveRec.usage_status === "in_progress" ||
      liveRec.usage_available === false);

  const buildFrozenRec = (): TaskUsageRecord | undefined => {
    if (!task.usage || typeof task.usage !== "object") {
      return undefined;
    }
    const normTok = normalizeTokensTs(task.usage.tokens ?? null);
    const rawOq = task.usage.observation_quality;
    const isTerm =
      task.status === "completed" ||
      task.status === "failed" ||
      task.status === "cancelled" ||
      task.status === "taken_over";
    const obsQuality: TokenObservationQuality =
      rawOq === "no_usage" ||
      task.usage.usage_status === "no_usage" ||
      (isTerm &&
        task.usage.tokens !== undefined &&
        task.usage.tokens !== null &&
        normTok.total === 0 &&
        rawOq !== "unavailable")
        ? "no_usage"
        : rawOq === "observed" ||
          rawOq === "partial" ||
          rawOq === "backfilled" ||
          rawOq === "unavailable"
        ? rawOq
        : normTok.total > 0
        ? "observed"
        : "unavailable";
    const cli = normalizeUsageCliName(task.cli);
    const model =
      (typeof task.usage.model === "string" && task.usage.model.trim()
        ? task.usage.model.trim()
        : null) ??
      task.model ??
      task.target_snapshot?.resolvedModel ??
      null;
    const pricing = usageSnapshot && usageSnapshot.ok ? usageSnapshot.pricing : null;
    const calc =
      obsQuality !== "unavailable"
        ? computeWeightedTokensTs(normTok, pricing, cli, model)
        : null;
    const explicitCost =
      typeof task.usage.cost_usd === "number" && Number.isFinite(task.usage.cost_usd)
        ? task.usage.cost_usd
        : null;
    const effCost = explicitCost ?? calc?.costUsd ?? null;
    const hasUnpriced =
      task.usage.has_unpriced !== undefined
        ? Boolean(task.usage.has_unpriced)
        : Boolean(
            explicitCost === null &&
              obsQuality !== "unavailable" &&
              calc &&
              !calc.priced &&
              normTok.total > 0
          );

    // In-memory weekly share from frozen record, live snapshot record, or pool_calibrations
    const liveRecAny = liveRec as Record<string, unknown> | undefined;
    let sharePct =
      typeof task.usage.weekly_share_pct === "number"
        ? task.usage.weekly_share_pct
        : typeof liveRec?.weekly_share_pct === "number"
        ? liveRec.weekly_share_pct
        : null;
    let shareStatus =
      task.usage.weekly_share_status ??
      liveRec?.weekly_share_status ??
      null;
    let shareReason =
      task.usage.weekly_share_reason ??
      (typeof liveRecAny?.weekly_share_reason === "string"
        ? liveRecAny.weekly_share_reason
        : null);
    let shareLabel =
      task.usage.weekly_share_label ??
      (typeof liveRecAny?.weekly_share_label === "string"
        ? liveRecAny.weekly_share_label
        : null);
    if (
      sharePct === null &&
      !shareStatus &&
      !shareReason &&
      !shareLabel &&
      obsQuality !== "unavailable" &&
      calc &&
      usageSnapshot?.ok
    ) {
      const qEnd = (task.usage.quota_end as Record<string, unknown> | null | undefined) ?? null;
      const qStart = (task.usage.quota_start as Record<string, unknown> | null | undefined) ?? null;
      const pool = inferPoolNameTs(cli, model, qEnd ?? qStart);
      const resetIso =
        (typeof qEnd?.resets_at_iso === "string" ? qEnd.resets_at_iso : null) ??
        (typeof qStart?.resets_at_iso === "string" ? qStart.resets_at_iso : null);
      const cal = lookupInMemoryPoolCalibration(cli, pool, resetIso, usageSnapshot);
      if (cal && cal.status === "calibrated") {
        const uVal = cal.unit === "usd" ? effCost : calc.weightedTokens;
        if (uVal !== null && typeof cal.k_pct_per_unit === "number") {
          sharePct = Math.round(Math.min(100, Math.max(0, uVal * cal.k_pct_per_unit)) * 100) / 100;
          shareStatus = "estimated";
          shareLabel = "估算";
        }
      } else if (cal && cal.status === "insufficient") {
        shareStatus = "insufficient_calibration";
        shareLabel = "校准不足";
        shareReason = cal.reason ?? null;
      }
    }

    const effectiveAvailable =
      obsQuality === "no_usage"
        ? true
        : task.usage.usage_available !== undefined
        ? Boolean(task.usage.usage_available)
        : obsQuality !== "unavailable" || explicitCost !== null;
    const effectiveUsageStatus =
      obsQuality === "no_usage"
        ? "no_usage"
        : task.usage.usage_status ??
          (!effectiveAvailable
            ? "unavailable"
            : hasUnpriced
            ? "unpriced"
            : "ok");

    return {
      task_id: task.task_id,
      cli: task.cli,
      tokens: normTok,
      weighted_tokens: obsQuality === "no_usage" ? 0 : calc ? calc.weightedTokens : null,
      weight_source: obsQuality === "no_usage" ? null : calc ? calc.weightSource : null,
      observation_quality: obsQuality,
      backfilled: Boolean(task.usage.backfilled) || obsQuality === "backfilled",
      baseline_uncertain: Boolean(task.usage.baseline_uncertain),
      models_used: Array.isArray(task.usage.models_used)
        ? task.usage.models_used
        : model
        ? [model]
        : [],
      unpriced_models: Array.isArray(task.usage.unpriced_models)
        ? task.usage.unpriced_models
        : hasUnpriced && model
        ? [model]
        : [],
      cost_usd: obsQuality === "no_usage" ? 0 : hasUnpriced ? null : effCost,
      cost_known_usd:
        obsQuality === "no_usage"
          ? 0
          : typeof task.usage.cost_known_usd === "number"
          ? task.usage.cost_known_usd
          : effCost ?? 0,
      has_unpriced: obsQuality === "no_usage" ? false : hasUnpriced,
      usage_available: effectiveAvailable,
      usage_status: effectiveUsageStatus,
      usage_label: obsQuality === "no_usage" ? "无用量" : task.usage.usage_label ?? null,
      weekly_share_pct: obsQuality === "no_usage" ? 0 : sharePct,
      weekly_share_status: obsQuality === "no_usage" ? "no_usage" : shareStatus,
      weekly_share_reason: obsQuality === "no_usage" ? null : shareReason,
      weekly_share_label: obsQuality === "no_usage" ? "无用量" : shareLabel,
      frozen: Boolean(task.usage.frozen ?? true),
    };
  };

  const rec = preferFrozen ? buildFrozenRec() ?? liveRec : liveRec ?? buildFrozenRec();
  if (!rec) {
    if (isConfirmedNoUsageTerminalTaskTs(task)) {
      const noCli = normalizeUsageCliName(task.cli);
      return {
        taskId: task.task_id,
        cli: noCli,
        isQueuedPlaceholder: false,
        isInProgress: false,
        isFrozen: true,
        isNoUsage: true,
        isUnavailable: false,
        tokens: { input: 0, cached_input: 0, cache_write: 0, output: 0, total: 0 },
        inputText: "0",
        outputText: "0",
        cachedText: "0",
        tokensSummaryText: "0 tokens",
        costUsd: 0,
        costKnownUsd: 0,
        hasUnpriced: false,
        costText: "无用量",
        unpricedProvider: null,
        unpricedModel: null,
        weeklySharePct: 0,
        weeklyShareStatus: "no_usage",
        weeklyShareText: "周占比 0%",
        hasSubtree: false,
        subtreeCostText: null,
        subtreeHasUnpriced: false,
        subtreeTokensSummaryText: null,
        subtreeRollupText: null,
        subtreeCliShares: [],
        tooltipLines: ["周占比：0%（无用量）", "本任务无消耗（0 tokens）", "费用：无用量"],
      };
    }
    return null;
  }
  const recAny = rec as Record<string, unknown>;
  const cli = normalizeUsageCliName(rec.cli ?? task.cli);
  const usageStatus =
    typeof recAny.usage_status === "string" ? recAny.usage_status : null;
  const isFrozen = Boolean(recAny.frozen || task.usage?.frozen);
  const isBackfilled = Boolean(
    recAny.backfilled ||
      rec.observation_quality === "backfilled" ||
      task.usage?.backfilled ||
      task.usage?.observation_quality === "backfilled"
  );
  const tok = rec.tokens;
  const totalTok = tok && typeof tok.total === "number" ? tok.total : 0;

  if (usageStatus === "no_usage" || rec.observation_quality === "no_usage") {
    return {
      taskId: task.task_id,
      cli,
      isQueuedPlaceholder: false,
      isInProgress: false,
      isFrozen: true,
      isNoUsage: true,
      isBackfilled: false,
      isUnavailable: false,
      tokens: { input: 0, cached_input: 0, cache_write: 0, output: 0, total: 0 },
      inputText: "0",
      outputText: "0",
      cachedText: "0",
      tokensSummaryText: "0 tokens",
      costUsd: 0,
      costKnownUsd: 0,
      hasUnpriced: false,
      costText: "无用量",
      unpricedProvider: null,
      unpricedModel: null,
      weeklySharePct: 0,
      weeklyShareStatus: "no_usage",
      weeklyShareText: "周占比 0%",
      hasSubtree: false,
      subtreeCostText: null,
      subtreeHasUnpriced: false,
      subtreeTokensSummaryText: null,
      subtreeRollupText: null,
      subtreeCliShares: [],
      tooltipLines: ["本任务无消耗（0 tokens）", "无用量  ·  周占比 0%"],
    };
  }

  if (
    task.status === "queued" &&
    (usageStatus === "queued" || totalTok === 0)
  ) {
    return {
      taskId: task.task_id,
      cli,
      isQueuedPlaceholder: true,
      isInProgress: false,
      isFrozen,
      isUnavailable: false,
      tokens: tok ?? null,
      inputText: "0",
      outputText: "0",
      cachedText: "0",
      tokensSummaryText: "",
      costUsd: null,
      costKnownUsd: null,
      hasUnpriced: false,
      costText: "尚未计费",
      unpricedProvider: null,
      unpricedModel: null,
      weeklySharePct: null,
      weeklyShareStatus: rec.weekly_share_status ?? null,
      weeklyShareText: "",
      hasSubtree: false,
      subtreeCostText: null,
      subtreeHasUnpriced: false,
      subtreeTokensSummaryText: null,
      subtreeRollupText: null,
      subtreeCliShares: [],
      tooltipLines: ["尚未开始 · 无用量"],
    };
  }

  // Running tasks waiting for CLI final output must show "进行中", never "费用未知" or "$0"
  if (usageStatus === "in_progress") {
    const inProgressLabel =
      typeof recAny.usage_label === "string" && recAny.usage_label.trim()
        ? recAny.usage_label.trim()
        : "进行中";
    const shareText = formatWeeklyShareStatusLabel(
      rec.weekly_share_pct,
      rec.weekly_share_status,
      typeof recAny.weekly_share_reason === "string"
        ? recAny.weekly_share_reason
        : null,
      typeof recAny.weekly_share_label === "string"
        ? recAny.weekly_share_label
        : null
    );
    const hasPartialTok = Boolean(tok && totalTok > 0);
    const pIn = formatTokenCountCompact(tok?.input ?? 0);
    const pOut = formatTokenCountCompact(tok?.output ?? 0);
    const pCache = formatTokenCountCompact(
      (tok?.cached_input ?? 0) + (tok?.cache_write ?? 0)
    );
    return {
      taskId: task.task_id,
      cli,
      isQueuedPlaceholder: false,
      isInProgress: true,
      isFrozen: false,
      isUnavailable: false,
      tokens: hasPartialTok ? tok ?? null : null,
      inputText: hasPartialTok ? pIn : inProgressLabel,
      outputText: hasPartialTok ? pOut : inProgressLabel,
      cachedText: hasPartialTok ? pCache : "0",
      tokensSummaryText: hasPartialTok
        ? `入 ${pIn}  出 ${pOut}  缓存 ${pCache}`
        : inProgressLabel,
      costUsd: null,
      costKnownUsd: null,
      hasUnpriced: false,
      costText: inProgressLabel,
      unpricedProvider: null,
      unpricedModel: null,
      weeklySharePct: rec.weekly_share_pct ?? null,
      weeklyShareStatus: rec.weekly_share_status ?? null,
      weeklyShareText: shareText,
      hasSubtree: false,
      subtreeCostText: null,
      subtreeHasUnpriced: false,
      subtreeTokensSummaryText: null,
      subtreeRollupText: null,
      subtreeCliShares: [],
      tooltipLines: [`${shareText} · ${inProgressLabel}`],
    };
  }

  if (usageStatus === "transcript_missing" || recAny.usage_available === false) {
    const shareText = formatWeeklyShareStatusLabel(
      rec.weekly_share_pct,
      rec.weekly_share_status,
      typeof recAny.weekly_share_reason === "string"
        ? recAny.weekly_share_reason
        : null,
      typeof recAny.weekly_share_label === "string"
        ? recAny.weekly_share_label
        : null
    );
    return {
      taskId: task.task_id,
      cli,
      isQueuedPlaceholder: false,
      isInProgress: false,
      isFrozen,
      isUnavailable: true,
      tokens: null,
      inputText: "未知",
      outputText: "未知",
      cachedText: "未知",
      tokensSummaryText: "用量未知",
      costUsd: null,
      costKnownUsd: null,
      hasUnpriced: false,
      costText: "费用未知",
      unpricedProvider: null,
      unpricedModel: null,
      weeklySharePct: rec.weekly_share_pct ?? null,
      weeklyShareStatus: rec.weekly_share_status ?? null,
      weeklyShareText: shareText,
      hasSubtree: false,
      subtreeCostText: null,
      subtreeHasUnpriced: false,
      subtreeTokensSummaryText: null,
      subtreeRollupText: null,
      subtreeCliShares: [],
      tooltipLines: [`${shareText} · 费用未知`],
    };
  }

  const inputNum = tok?.input ?? 0;
  const outputNum = tok?.output ?? 0;
  const cachedNum = (tok?.cached_input ?? 0) + (tok?.cache_write ?? 0);
  const inputText = formatTokenCountCompact(inputNum);
  const outputText = formatTokenCountCompact(outputNum);
  const cachedText = formatTokenCountCompact(cachedNum);
  const tokensSummaryText = `入 ${inputText}  出 ${outputText}  缓存 ${cachedText}`;

  const hasUnpriced = Boolean(rec.has_unpriced);
  const pricingObj = usageSnapshot && usageSnapshot.ok ? usageSnapshot.pricing : null;
  let unpricedProvider: string | null = null;
  let unpricedModel: string | null = null;
  if (hasUnpriced && usageSnapshot?.ok) {
    const matchUnpriced = (usageSnapshot.unpriced_models ?? []).find(
      (u) => Array.isArray(u.task_ids) && u.task_ids.includes(task.task_id)
    );
    unpricedProvider = matchUnpriced?.provider || cli;
    unpricedModel =
      matchUnpriced?.model ||
      rec.unpriced_models?.[0] ||
      task.model ||
      task.target_snapshot?.resolvedModel ||
      null;
  }

  const unpricedModelsList =
    Array.isArray(rec.unpriced_models) && rec.unpriced_models.length > 0
      ? rec.unpriced_models
      : unpricedModel
      ? [unpricedModel]
      : [];
  const isQuotaOnlyPricing = Boolean(
    hasUnpriced &&
      (rec.quota_only_pricing === true ||
        rec.cost_status === "quota_only" ||
        (cli === "agy" &&
          unpricedModelsList.length > 0 &&
          unpricedModelsList.every((m) => isQuotaOnlyUnpricedModelTs(pricingObj, cli, m))))
  );

  const costUsd =
    !hasUnpriced && typeof rec.cost_usd === "number" && Number.isFinite(rec.cost_usd)
      ? rec.cost_usd
      : null;
  const costKnownUsd =
    typeof rec.cost_known_usd === "number" && Number.isFinite(rec.cost_known_usd)
      ? rec.cost_known_usd
      : null;
  const costText = isQuotaOnlyPricing
    ? QUOTA_ONLY_COST_LABEL
    : hasUnpriced
    ? "单价未知"
    : costUsd !== null
    ? formatUsdCost(costUsd)
    : "费用未知";
  const weeklyShareText = formatWeeklyShareStatusLabel(
    rec.weekly_share_pct,
    rec.weekly_share_status,
    typeof recAny.weekly_share_reason === "string"
      ? recAny.weekly_share_reason
      : null,
    typeof recAny.weekly_share_label === "string"
      ? recAny.weekly_share_label
      : null
  );

  // Details & hover order: weekly quota share FIRST, then tokens, then USD LAST
  const costLineText = isQuotaOnlyPricing
    ? `费用：${QUOTA_ONLY_COST_LABEL}`
    : hasUnpriced
    ? "费用：单价未知"
    : costUsd !== null
    ? `估算费用 ${costText}`
    : "费用未知";
  const tooltipLines: string[] = [
    `周占比：${weeklyShareText}`,
    `本任务${isBackfilled ? "（转录回填）" : ""} · ${tokensSummaryText} tokens`,
    costLineText,
  ];

  const sub = rec.subtree_usage;
  const subDescCount =
    typeof (sub as Record<string, unknown> | null | undefined)?.descendant_count ===
    "number"
      ? Number((sub as Record<string, unknown>).descendant_count)
      : Array.isArray(sub?.task_ids)
      ? Math.max(0, sub.task_ids.length - 1)
      : 0;
  const hasSubtree = Boolean(
    sub && (task.role === "commander" || subDescCount > 0)
  );

  let subtreeCostText: string | null = null;
  let subtreeHasUnpriced = false;
  let subtreeTokensSummaryText: string | null = null;
  let subtreeRollupText: string | null = null;
  const subtreeCliShares: string[] = [];

  if (hasSubtree && sub) {
    subtreeHasUnpriced = Boolean(sub.has_unpriced);
    const subQuotaOnly = Boolean(sub.quota_only_pricing || sub.cost_status === "quota_only");
    if (subQuotaOnly) {
      const knownVal =
        typeof sub.cost_known_usd === "number" &&
        Number.isFinite(sub.cost_known_usd)
          ? sub.cost_known_usd
          : 0;
      subtreeCostText =
        knownVal > 0
          ? `${formatUsdCost(knownVal)} + ${QUOTA_ONLY_COST_LABEL}`
          : QUOTA_ONLY_COST_LABEL;
    } else if (subtreeHasUnpriced) {
      const knownVal =
        typeof sub.cost_known_usd === "number" &&
        Number.isFinite(sub.cost_known_usd)
          ? sub.cost_known_usd
          : 0;
      subtreeCostText = `${formatUsdCost(knownVal)} + 未知`;
    } else if (
      typeof sub.cost_usd === "number" &&
      Number.isFinite(sub.cost_usd)
    ) {
      subtreeCostText = formatUsdCost(sub.cost_usd);
    } else {
      subtreeCostText = "费用未知";
    }

    const st = sub.tokens;
    const sIn = formatTokenCountCompact(st?.input ?? 0);
    const sOut = formatTokenCountCompact(st?.output ?? 0);
    const sCache = formatTokenCountCompact(
      (st?.cached_input ?? 0) + (st?.cache_write ?? 0)
    );
    subtreeTokensSummaryText = `入 ${sIn} · 出 ${sOut} · 缓存 ${sCache}`;
    subtreeRollupText = `含下级 ${subtreeCostText} | ${subtreeTokensSummaryText}`;

    const byCli = sub.weekly_share_by_cli;
    if (byCli && typeof byCli === "object") {
      for (const [cKey, rawVal] of Object.entries(byCli)) {
        const labelCli = getMonitorTaskCliLabel(cKey as CliKind);
        if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
          subtreeCliShares.push(`${labelCli} 估算周占比 ${rawVal.toFixed(2)}%`);
        } else if (rawVal && typeof rawVal === "object") {
          const obj = rawVal as {
            weekly_share_pct?: number | null;
            status?: string | null;
            reason?: string | null;
            label?: string | null;
          };
          subtreeCliShares.push(
            `${labelCli} ${formatWeeklyShareStatusLabel(
              obj.weekly_share_pct,
              obj.status,
              obj.reason ?? null,
              obj.label ?? null
            )}`
          );
        } else {
          subtreeCliShares.push(`${labelCli} 周占比未知`);
        }
      }
    }

    tooltipLines.push("");
    for (const cs of subtreeCliShares) {
      tooltipLines.push(cs);
    }
    tooltipLines.push(`含下级 Token：${subtreeTokensSummaryText} tokens`);
    tooltipLines.push(`含下级合计 ${subtreeCostText}${subQuotaOnly ? "" : "（估算）"}`);
  }

  return {
    taskId: task.task_id,
    cli,
    isQueuedPlaceholder: false,
    isInProgress: false,
    isFrozen,
    isNoUsage: false,
    isBackfilled,
    isQuotaOnlyPricing,
    isUnavailable: false,
    tokens: tok ?? null,
    inputText,
    outputText,
    cachedText,
    tokensSummaryText,
    costUsd,
    costKnownUsd,
    hasUnpriced,
    costText,
    unpricedProvider,
    unpricedModel,
    weeklySharePct: rec.weekly_share_pct ?? null,
    weeklyShareStatus: rec.weekly_share_status ?? null,
    weeklyShareText,
    hasSubtree,
    subtreeCostText,
    subtreeHasUnpriced,
    subtreeTokensSummaryText,
    subtreeRollupText,
    subtreeCliShares,
    tooltipLines,
  };
}

export function buildTaskPolicyDeniedDeepLink(
  task: TaskRecord,
  allTasksById?: ReadonlyMap<string, TaskRecord>,
  sessions?: Record<string, SessionRecord>
): SettingsDeepLink | null {
  const raw = task as unknown as Record<string, unknown>;
  const isDenied =
    Boolean(task.partial_permission_denied) ||
    Boolean(raw.permission_denied) ||
    raw.error_code === "policy_denied" ||
    task.error_reason === "policy_denied" ||
    (typeof task.error_reason === "string" &&
      task.error_reason.toLowerCase().includes("policy_denied"));

  if (!isDenied) {
    return null;
  }

  const rawCaller =
    typeof raw.policy_caller === "string" && raw.policy_caller.trim()
      ? raw.policy_caller.trim()
      : null;
  let caller: PolicyCallerKind;
  if (rawCaller) {
    caller = normalizePolicyCallerKind(rawCaller);
  } else if (
    task.parent_task_id &&
    allTasksById?.get(task.parent_task_id)
  ) {
    caller = normalizePolicyCallerKind(
      allTasksById.get(task.parent_task_id)!.cli
    );
  } else if (
    task.parent_session_key &&
    sessions?.[task.parent_session_key]
  ) {
    caller = normalizePolicyCallerKind(sessions[task.parent_session_key].cli);
  } else if (task.requested_by === "user") {
    caller = "human";
  } else {
    caller = "unknown";
  }

  const rawTarget =
    typeof raw.policy_target === "string" && raw.policy_target.trim()
      ? raw.policy_target.trim()
      : task.cli;
  const target = normalizePolicyTargetCliKind(rawTarget);

  const rawAction =
    typeof raw.policy_action === "string" ? raw.policy_action.trim() : "";
  const action: PolicyActionKind =
    rawAction === "resume" ||
    rawAction === "stage_into_interactive" ||
    rawAction === "launch_new"
      ? rawAction
      : "launch_new";

  const targetEntry =
    typeof raw.policy_target_entry === "string" && raw.policy_target_entry.trim()
      ? raw.policy_target_entry.trim()
      : task.target_snapshot?.nickname || task.target_nickname || undefined;

  const reason =
    typeof raw.policy_reason === "string" && raw.policy_reason.trim()
      ? raw.policy_reason.trim()
      : task.permission_warning || task.error_reason || undefined;

  return {
    section: "permissions",
    caller,
    target,
    action,
    ...(targetEntry ? { targetEntry } : {}),
    ...(reason ? { reason } : {}),
  };
}

function parseQuotaTimestampMs(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val < 1e12 ? val * 1000 : val;
  }
  if (typeof val === "string") {
    const clean = val.trim();
    if (!clean) {
      return null;
    }
    if (/^\d+(\.\d+)?$/.test(clean)) {
      const n = Number(clean);
      if (Number.isFinite(n)) {
        return n < 1e12 ? n * 1000 : n;
      }
    }
    const ms = Date.parse(clean);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function formatLocalHHMM(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes()
  ).padStart(2, "0")}`;
}

function formatLocalMonthDayHHMM(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(
    d.getDate()
  ).padStart(2, "0")} ${formatLocalHHMM(ms)}`;
}

function isSameLocalCalendarDay(aMs: number, bMs: number): boolean {
  const da = new Date(aMs);
  const db = new Date(bMs);
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  );
}

function formatQuotaAgeText(ageSec: number | null, available: boolean): string {
  if (!available || ageSec === null || !Number.isFinite(ageSec)) {
    return "无快照";
  }
  const s = Math.max(0, Math.floor(ageSec));
  if (s < 60) {
    return "刚刚";
  }
  const mins = Math.floor(s / 60);
  if (mins < 60) {
    return `${mins} 分钟前`;
  }
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) {
    return `${hrs} 小时前`;
  }
  return `${Math.floor(hrs / 24)} 天前`;
}

function computeProviderAgeSec(
  providerObj: Record<string, unknown> | null | undefined,
  nowMs: number
): number | null {
  if (!providerObj) {
    return null;
  }
  const capMs =
    parseQuotaTimestampMs(providerObj.captured_at) ??
    parseQuotaTimestampMs(providerObj.snapshot_at);
  if (capMs !== null) {
    return Math.max(0, Math.floor((nowMs - capMs) / 1000));
  }
  if (
    typeof providerObj.age_sec === "number" &&
    Number.isFinite(providerObj.age_sec) &&
    providerObj.age_sec >= 0
  ) {
    return Math.floor(providerObj.age_sec);
  }
  return null;
}

function buildQuotaWindowModel(
  win: UsageWindowQuota | Record<string, unknown> | null | undefined,
  isWeekly: boolean,
  nowMs: number
): MonitorQuotaWindowModel {
  if (!win || typeof win !== "object") {
    return {
      available: false,
      usedPercent: null,
      usedPercentText: "未知",
      resetTimeText: "",
      isWarn: false,
      ariaLabel: `${isWeekly ? "7 天" : "5 小时"}未知`,
    };
  }
  const raw = win as Record<string, unknown>;
  let usedPct: number | null = null;
  if (
    typeof raw.remaining_fraction === "number" &&
    Number.isFinite(raw.remaining_fraction)
  ) {
    usedPct = Math.max(
      0,
      Math.min(100, Math.round(100 * (1 - raw.remaining_fraction) * 10) / 10)
    );
  } else if (
    typeof raw.used_percent === "number" &&
    Number.isFinite(raw.used_percent)
  ) {
    usedPct = Math.max(0, Math.min(100, Math.round(raw.used_percent * 10) / 10));
  }

  if (usedPct === null) {
    return {
      available: false,
      usedPercent: null,
      usedPercentText: "未知",
      resetTimeText: "",
      isWarn: false,
      ariaLabel: `${isWeekly ? "7 天" : "5 小时"}未知`,
    };
  }

  const resetMs =
    parseQuotaTimestampMs(raw.resets_at_iso) ??
    parseQuotaTimestampMs(raw.resets_at) ??
    parseQuotaTimestampMs(raw.reset_time);
  let resetTimeText = "";
  if (resetMs !== null) {
    resetTimeText =
      !isWeekly && isSameLocalCalendarDay(resetMs, nowMs)
        ? formatLocalHHMM(resetMs)
        : formatLocalMonthDayHHMM(resetMs);
  } else if (typeof raw.resets_at === "string" && raw.resets_at.trim()) {
    resetTimeText = raw.resets_at.trim();
  }

  let elapsedPercent: number | null = null;
  if (resetMs !== null) {
    const rawWinMin =
      typeof raw.window_minutes === "number" &&
      Number.isFinite(raw.window_minutes) &&
      raw.window_minutes > 0
        ? raw.window_minutes
        : isWeekly
        ? 7 * 24 * 60
        : 5 * 60;
    const winMs = rawWinMin * 60_000;
    const frac = 1 - (resetMs - nowMs) / winMs;
    elapsedPercent = Math.max(0, Math.min(100, Math.round(frac * 100)));
  }

  let forecastExhaustAtMs: number | null = null;
  let forecastText: string | null = null;
  const rawForecast =
    raw.forecast && typeof raw.forecast === "object"
      ? (raw.forecast as Record<string, unknown>)
      : null;
  if (rawForecast && resetMs !== null && usedPct < 100) {
    const exMs = parseQuotaTimestampMs(rawForecast.exhaust_at_iso);
    if (exMs !== null && exMs > nowMs && exMs < resetMs - 60_000) {
      forecastExhaustAtMs = exMs;
      const exDate = new Date(exMs);
      const nowDate = new Date(nowMs);
      const hhmm = formatLocalHHMM(exMs);
      const dayDiff = Math.floor(
        (Date.UTC(exDate.getFullYear(), exDate.getMonth(), exDate.getDate()) -
          Date.UTC(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate())) /
          86_400_000
      );
      if (dayDiff === 0) {
        forecastText = `预计今日 ${hhmm} 用完`;
      } else if (dayDiff === 1) {
        forecastText = `预计明日 ${hhmm} 用完`;
      } else {
        forecastText = `预计 ${exDate.getMonth() + 1}.${exDate.getDate()} ${hhmm} 用完`;
      }
    }
  }

  const usedPercentText = `${Number.isInteger(usedPct) ? usedPct : usedPct.toFixed(1)}%`;
  const isWarn = usedPct >= 80;
  const ariaLabel = `${isWeekly ? "7 天" : "5 小时"}已用 ${usedPercentText}${
    resetTimeText ? `，${resetTimeText} 重置` : ""
  }${forecastText ? `，${forecastText}` : ""}`;
  return {
    available: true,
    usedPercent: usedPct,
    usedPercentText,
    resetTimeText,
    elapsedPercent,
    resetsAtMs: resetMs,
    forecastExhaustAtMs,
    forecastText,
    isWarn,
    ariaLabel,
  };
}

function resolveAgyGroupWindow(
  group: AgyQuotaGroup,
  kind: "5h" | "weekly"
): UsageWindowQuota | Record<string, unknown> | null {
  if (kind === "5h" && group.five_hour) {
    return group.five_hour;
  }
  if (kind === "weekly" && group.weekly) {
    return group.weekly;
  }
  if (Array.isArray(group.buckets)) {
    for (const b of group.buckets) {
      if (!b || typeof b !== "object") {
        continue;
      }
      const w = String((b as Record<string, unknown>).window || "")
        .trim()
        .toLowerCase();
      if (
        kind === "5h" &&
        (w === "5h" || w === "five_hour" || w === "5_hour")
      ) {
        return b;
      }
      if (
        kind === "weekly" &&
        (w === "weekly" || w === "7d" || w === "seven_day" || w === "7_day")
      ) {
        return b;
      }
    }
  }
  return null;
}

function formatAgyGroupDisplayLabel(group: AgyQuotaGroup, idx: number): string {
  const raw = String(group.label || group.name || group.id || "").trim();
  if (/gemini/i.test(raw)) {
    return raw.includes("模型") ? raw : "Gemini 模型";
  }
  if (/claude|gpt/i.test(raw)) {
    return raw.includes("模型") ? raw : "Claude/GPT 模型";
  }
  if (raw) {
    return raw;
  }
  return idx === 0 ? "Gemini 模型" : "Claude/GPT 模型";
}

export function buildMonitorQuotaViewModel(
  snapshot: UsageSnapshotResult | null | undefined,
  nowMs: number = Date.now(),
  options?: {
    collapsed?: boolean;
    retainedOnError?: boolean;
    errorMessage?: string | null;
  }
): MonitorQuotaViewModel {
  const collapsed = Boolean(options?.collapsed);
  const retainedOnError = Boolean(options?.retainedOnError);
  const validSnap: UsageSnapshotSuccessResult | null =
    snapshot && snapshot.ok ? snapshot : null;
  const globalErr =
    options?.errorMessage ??
    (snapshot && !snapshot.ok ? snapshot.message || snapshot.error : null);

  // 1. Claude
  const claudeRaw = validSnap?.providers?.claude as
    | (ClaudeQuotaSnapshot & Record<string, unknown>)
    | undefined;
  const claudeAvail = Boolean(claudeRaw?.available);
  const claudeAgeSec = computeProviderAgeSec(claudeRaw, nowMs);
  const claudeStale =
    Boolean(claudeRaw?.stale) ||
    retainedOnError ||
    (claudeAgeSec !== null && claudeAgeSec > 1200) ||
    Boolean(claudeRaw?.error);
  const claudePlan =
    typeof claudeRaw?.plan === "string" && claudeRaw.plan.trim()
      ? claudeRaw.plan.trim()
      : null;
  const claudeProvider: MonitorQuotaProviderModel = {
    provider: "claude",
    title: "claude",
    available: claudeAvail,
    ageSec: claudeAgeSec,
    ageText: formatQuotaAgeText(claudeAgeSec, claudeAvail),
    stale: claudeStale,
    errorText: typeof claudeRaw?.error === "string" ? claudeRaw.error : null,
    rows: [
      {
        groupId: "claude_default",
        label: claudePlan || (claudeAvail ? "" : "未知"),
        planSubText: claudeStale && claudeAvail ? "快照较早" : null,
        isStaleBadge: claudeStale && claudeAvail,
        fiveHour: buildQuotaWindowModel(claudeRaw?.five_hour, false, nowMs),
        sevenDay: buildQuotaWindowModel(claudeRaw?.seven_day, true, nowMs),
      },
    ],
  };

  // 2. Codex
  const codexRaw = validSnap?.providers?.codex as
    | (CodexQuotaSnapshot & Record<string, unknown>)
    | undefined;
  const codexAvail = Boolean(codexRaw?.available);
  const codexAgeSec = computeProviderAgeSec(codexRaw, nowMs);
  const codexStale =
    Boolean(codexRaw?.stale) ||
    retainedOnError ||
    (codexAgeSec !== null && codexAgeSec > 1200) ||
    Boolean(codexRaw?.error);
  const codexPlan =
    typeof codexRaw?.plan_type === "string" && codexRaw.plan_type.trim()
      ? codexRaw.plan_type.trim()
      : codexAvail
      ? ""
      : "未知";
  const creditsObj =
    codexRaw?.credits && typeof codexRaw.credits === "object"
      ? (codexRaw.credits as Record<string, unknown>)
      : null;
  const rawBal =
    codexRaw?.credits_balance !== undefined && codexRaw?.credits_balance !== null
      ? codexRaw.credits_balance
      : creditsObj?.balance;
  let creditsText: string | null = null;
  if (creditsObj?.unlimited === true) {
    creditsText = "无限 credits";
  } else if (typeof rawBal === "number" && Number.isFinite(rawBal)) {
    const rounded = Math.round(rawBal * 100) / 100;
    creditsText = `${rounded} credits`;
  } else if (typeof rawBal === "string" && rawBal.trim()) {
    creditsText = rawBal.toLowerCase().includes("credit")
      ? rawBal.trim()
      : `${rawBal.trim()} credits`;
  }
  const codexProvider: MonitorQuotaProviderModel = {
    provider: "codex",
    title: "codex",
    available: codexAvail,
    ageSec: codexAgeSec,
    ageText: formatQuotaAgeText(codexAgeSec, codexAvail),
    stale: codexStale,
    errorText: typeof codexRaw?.error === "string" ? codexRaw.error : null,
    rows: [
      {
        groupId: "codex_default",
        label: codexPlan || "未知",
        planSubText: creditsText,
        isStaleBadge: false,
        fiveHour: buildQuotaWindowModel(codexRaw?.five_hour, false, nowMs),
        sevenDay: buildQuotaWindowModel(codexRaw?.weekly, true, nowMs),
      },
    ],
  };

  // 3. agy (two model group sub-rows)
  const agyRaw = validSnap?.providers?.agy as
    | (AgyQuotaSnapshot & Record<string, unknown>)
    | undefined;
  const agyAvail = Boolean(agyRaw?.available);
  const agyAgeSec = computeProviderAgeSec(agyRaw, nowMs);
  const agyErr =
    (typeof agyRaw?.last_error === "string" && agyRaw.last_error) ||
    (typeof agyRaw?.error === "string" && agyRaw.error) ||
    null;
  const agyStale =
    Boolean(agyRaw?.stale) ||
    retainedOnError ||
    Boolean(agyErr) ||
    (agyAgeSec !== null && agyAgeSec > 1200);
  const rawGroups = Array.isArray(agyRaw?.groups) ? agyRaw.groups : [];
  const agyRows: MonitorQuotaGroupRowModel[] =
    rawGroups.length > 0
      ? rawGroups.map((g, idx) => ({
          groupId: String(g.id || g.name || `agy_g_${idx}`),
          label: formatAgyGroupDisplayLabel(g, idx),
          planSubText: idx === 0 && agyStale && agyAvail ? "快照较早" : null,
          isStaleBadge: idx === 0 && agyStale && agyAvail,
          fiveHour: buildQuotaWindowModel(
            resolveAgyGroupWindow(g, "5h"),
            false,
            nowMs
          ),
          sevenDay: buildQuotaWindowModel(
            resolveAgyGroupWindow(g, "weekly"),
            true,
            nowMs
          ),
        }))
      : [
          {
            groupId: "gemini",
            label: "Gemini 模型",
            planSubText: null,
            isStaleBadge: false,
            fiveHour: buildQuotaWindowModel(null, false, nowMs),
            sevenDay: buildQuotaWindowModel(null, true, nowMs),
          },
          {
            groupId: "claude_gpt",
            label: "Claude/GPT 模型",
            planSubText: null,
            isStaleBadge: false,
            fiveHour: buildQuotaWindowModel(null, false, nowMs),
            sevenDay: buildQuotaWindowModel(null, true, nowMs),
          },
        ];

  const agyProvider: MonitorQuotaProviderModel = {
    provider: "agy",
    title: "agy",
    available: agyAvail,
    ageSec: agyAgeSec,
    ageText: formatQuotaAgeText(agyAgeSec, agyAvail),
    stale: agyStale,
    errorText: agyErr,
    rows: agyRows,
  };

  const providers = [claudeProvider, codexProvider, agyProvider];
  const summaryBits: string[] = [];
  if (claudeProvider.rows[0].fiveHour.available) {
    summaryBits.push(`Claude ${claudeProvider.rows[0].fiveHour.usedPercentText}`);
  }
  if (codexProvider.rows[0].sevenDay.available) {
    summaryBits.push(`Codex ${codexProvider.rows[0].sevenDay.usedPercentText}`);
  }
  if (agyProvider.rows[0]?.fiveHour.available) {
    summaryBits.push(`agy ${agyProvider.rows[0].fiveHour.usedPercentText}`);
  }
  const collapsedSummaryText =
    summaryBits.length > 0 ? summaryBits.join(" · ") : "展开查看 3 个 CLI";

  return {
    collapsed,
    hasSnapshot: validSnap !== null,
    capturedAtIso: validSnap?.captured_at ?? null,
    retainedOnError,
    errorText: globalErr,
    collapsedSummaryText,
    providers,
  };
}

export interface TaskTimelineSpan {
  startMs: number;
  endMs: number;
}

export function resolveTaskTimelineSpan(
  task: TaskRecord,
  nowMs: number
): TaskTimelineSpan | null {
  if (
    hasInvalidNonEmptyIso(task.started_at) ||
    hasInvalidNonEmptyIso(task.ended_at) ||
    hasInvalidNonEmptyIso(task.created_at)
  ) {
    return null;
  }

  const startMs = parseMonitorIsoMs(task.started_at);
  const endMs = parseMonitorIsoMs(task.ended_at);
  const createdMs = parseMonitorIsoMs(task.created_at);

  if (task.status === "queued") {
    if (createdMs === null || nowMs < createdMs) {
      return null;
    }
    return { startMs: createdMs, endMs: nowMs };
  }

  if (
    task.status === "running" ||
    task.status === "waiting_approval" ||
    task.status === "waiting_user"
  ) {
    const effStart = startMs ?? createdMs;
    if (effStart === null || nowMs < effStart) {
      return null;
    }
    return { startMs: effStart, endMs: nowMs };
  }

  // Finished / failed / cancelled / taken_over require explicit valid started_at & ended_at with ended_at >= started_at.
  if (startMs === null || endMs === null || endMs < startMs) {
    return null;
  }
  return { startMs, endMs };
}

function buildTimelineTicks(
  windowStartMs: number,
  windowEndMs: number,
  intervals: number,
  spansMidnight: boolean,
  nowMs: number = windowEndMs,
  nowFrac: number = 1
): MonitorTimelineTick[] {
  const ticks: MonitorTimelineTick[] = [];
  const spanMs = Math.max(1, windowEndMs - windowStartMs);
  const hasFuture = nowFrac < 1 - 1e-6;
  const minSep = intervals <= 3 ? 0.12 : 0.08;
  for (let i = 0; i <= intervals; i++) {
    const frac = i / intervals;
    const ms = windowStartMs + spanMs * frac;
    if (hasFuture && Math.abs(frac - nowFrac) < minSep) {
      continue;
    }
    const isNow = !hasFuture && i === intervals;
    let label: string;
    if (isNow) {
      label = "现在";
    } else if (spansMidnight && !isSameLocalCalendarDay(ms, nowMs)) {
      label = formatLocalMonthDayHHMM(ms);
    } else {
      label = formatLocalHHMM(ms);
    }
    ticks.push({
      index: i,
      frac,
      pct: Math.round(frac * 10000) / 100,
      label,
      isNow,
    });
  }
  if (hasFuture) {
    ticks.push({
      index: -1,
      frac: nowFrac,
      pct: Math.round(nowFrac * 10000) / 100,
      label: "现在",
      isNow: true,
    });
    ticks.sort((a, b) => a.frac - b.frac);
  }
  return ticks;
}

function getTimelineVisualKind(
  status: TaskStatus
): MonitorTimelineRowModel["visualKind"] {
  switch (status) {
    case "running":
      return "running";
    case "queued":
      return "queued";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "waiting_approval":
      return "waiting_approval";
    case "waiting_user":
      return "waiting_user";
    case "cancelled":
    case "taken_over":
    default:
      return "cancelled";
  }
}

function getTimelineRoleLabel(task: TaskRecord): string {
  if (task.role === "commander") {
    return "Commander";
  }
  if (task.role === "reviewer") {
    return "Reviewer";
  }
  if (task.parent_task_id) {
    return "子任务";
  }
  return "Worker";
}

function isOwnershipNodeOwnUnread(node: OwnershipTaskNode): boolean {
  let childUnread = 0;
  for (const ch of node.children) {
    childUnread += ch.subtreeUnreadCount;
  }
  return node.subtreeUnreadCount - childUnread > 0;
}

function buildConsumptionTooltipLines(
  cons: TimelineConsumption,
  ownTotalDisplay?: string | null
): string[] {
  const lines: string[] = [];
  if (cons.quality === "unknown") {
    if (cons.weeklyShareLabel) {
      lines.push(`周占比：${cons.weeklyShareLabel}`);
    }
    lines.push("消耗速率：未知（无用量记录）");
    return lines;
  }
  if (
    cons.observationQuality === "no_usage" ||
    (cons.level === 0 && cons.weightedTokens === 0 && (!cons.tokens || cons.tokens.total === 0))
  ) {
    lines.push("周占比：无用量（0%）");
    lines.push("消耗速率：0（无用量）");
    lines.push("费用：无用量");
    return lines;
  }

  // Order: weekly quota share FIRST, then rate + tokens, then USD LAST
  const shareLabel = formatWeeklyShareStatusLabel(
    cons.weeklySharePct,
    cons.weeklyShareStatus,
    cons.weeklyShareReason,
    cons.weeklyShareLabel
  );
  lines.push(
    cons.weeklyShareStatus === "insufficient_calibration" &&
      cons.weeklyShareReason &&
      cons.weeklyShareReason !== "pool_not_calibrated_for_window"
      ? `周占比：${shareLabel}（${cons.weeklyShareReason}）`
      : `周占比：${shareLabel}`
  );

  const wpmStr = formatWeightedRateCompact(cons.weightedTokensPerMin);
  const rateParts: string[] = [];
  if (typeof cons.quotaPctPerHour === "number" && Number.isFinite(cons.quotaPctPerHour)) {
    rateParts.push(`周额度速率 ${formatQuotaRatePerHour(cons.quotaPctPerHour)}`);
  }
  rateParts.push(`速率 ${wpmStr} 等效 token`);
  if (cons.observationQuality === "backfilled") {
    rateParts.push("转录回填");
  }
  if (cons.quality === "partial") {
    rateParts.push("部分");
  }
  if (cons.baselineUncertain) {
    rateParts.push("续聊基线不确定");
  }
  lines.push(rateParts.join(" · "));

  if (cons.tokens && cons.tokens.total > 0) {
    const t = cons.tokens;
    const parts = [
      `入 ${formatTokenCountCompact(t.input)}`,
      `缓读 ${formatTokenCountCompact(t.cached_input)}`,
    ];
    if (t.cache_write > 0) {
      parts.push(`缓写 ${formatTokenCountCompact(t.cache_write)}`);
    }
    parts.push(`出 ${formatTokenCountCompact(t.output)}`);
    lines.push(`Token：${parts.join(" / ")}`);
  }

  const totalParts: string[] = [];
  if (cons.weightedTokens !== null) {
    totalParts.push(`本轮 ${formatTokenCountCompact(cons.weightedTokens)} 等效 token`);
  }
  if (ownTotalDisplay && ownTotalDisplay !== "—") {
    totalParts.push(`本任务累计 ${ownTotalDisplay}`);
  }
  if (totalParts.length > 0) {
    lines.push(totalParts.join(" · "));
  }

  // USD LAST
  if (cons.priced && cons.costUsd !== null) {
    const usdParts = [`估算费用 ${formatUsdCost(cons.costUsd)}`];
    if (cons.costPerMinUsd !== null) {
      usdParts.push(formatUsdRatePerMin(cons.costPerMinUsd));
    }
    lines.push(usdParts.join(" · "));
  } else if (cons.quotaOnlyPricing) {
    lines.push(`费用：${QUOTA_ONLY_COST_LABEL}`);
  } else if (cons.weightSource === "default_weights") {
    lines.push("费用：单价未知（按默认权重）");
  }
  return lines;
}

export function buildMonitorTimelineViewModel(
  ownership: OwnershipModel,
  windowHours: TimelineWindowHours = 6,
  nowMs: number = Date.now(),
  usageSnapshot?: UsageSnapshotResult | null,
  taskLastWriteMsById?: ReadonlyMap<string, number | null>,
  sessions?: Record<string, SessionRecord>,
  liveState?: Pick<HubState, "terminals" | "tasks" | "cards">
): MonitorTimelineViewModel {
  const hours: TimelineWindowHours =
    windowHours === 1 || windowHours === 24 ? windowHours : 6;
  const windowMs = hours * 3_600_000;
  const maxFutureMs = Math.round(windowMs * 0.5);
  const minFutureMs = Math.round(windowMs * 0.08);
  const padFutureMs = Math.round(windowMs * 0.03);
  let fittingMaxFutureMs = 0;
  for (const node of ownership.nodesById.values()) {
    const t = node.task;
    if (
      !isActiveTaskStatus(getEffectiveTaskStatus(t)) ||
      hasInvalidNonEmptyIso(t.deadline_at)
    ) {
      continue;
    }
    const dMs = parseMonitorIsoMs(t.deadline_at);
    if (dMs !== null && dMs > nowMs && dMs - nowMs <= maxFutureMs) {
      fittingMaxFutureMs = Math.max(fittingMaxFutureMs, dMs - nowMs);
    }
  }
  const futureMs =
    fittingMaxFutureMs > 0
      ? Math.min(maxFutureMs, Math.max(minFutureMs, fittingMaxFutureMs + padFutureMs))
      : 0;
  const windowEndMs = nowMs + futureMs;
  const windowStartMs = windowEndMs - windowMs;
  const nowFrac =
    futureMs > 0 ? Math.max(0, Math.min(1, (nowMs - windowStartMs) / windowMs)) : 1;
  const spansMidnight = !isSameLocalCalendarDay(windowStartMs, windowEndMs);
  const clockBase = formatLocalHHMM(nowMs);
  const clockText = spansMidnight ? `跨日 · ${clockBase}` : clockBase;

  const statusCounts = {
    running: 0,
    queued: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    waitingApproval: 0,
    waitingUser: 0,
  };
  for (const node of ownership.nodesById.values()) {
    const effStatus = getEffectiveTaskStatus(node.task);
    switch (effStatus) {
      case "running":
        statusCounts.running += 1;
        break;
      case "queued":
        statusCounts.queued += 1;
        break;
      case "completed":
        statusCounts.completed += 1;
        break;
      case "failed":
        statusCounts.failed += 1;
        break;
      case "waiting_approval":
        statusCounts.waitingApproval += 1;
        break;
      case "waiting_user":
        statusCounts.waitingUser += 1;
        break;
      default:
        statusCounts.cancelled += 1;
        break;
    }
  }

  // Group root work nodes by cardId (null -> "其他" or "归属待核对")
  const rootsByCardAndOwner = new Map<string, OwnershipTaskNode[]>();
  const cardKeyOf = (node: OwnershipTaskNode): string =>
    node.isOwnerUnverified
      ? "__owner_unverified__"
      : node.ownerCardId ?? "__other__";
  for (const node of ownership.nodesById.values()) {
    if (node.effectiveParentTaskId !== null) {
      continue;
    }
    const ck = cardKeyOf(node);
    const list = rootsByCardAndOwner.get(ck) ?? [];
    list.push(node);
    rootsByCardAndOwner.set(ck, list);
  }

  const orderedLanesMeta: Array<{
    laneKey: string;
    cardId: string | null;
    cardName: string;
    isOtherLane: boolean;
    sessionOrder: string[];
  }> = [];
  for (const b of ownership.cardBuckets) {
    if (b.totalTaskCount === 0) {
      continue;
    }
    orderedLanesMeta.push({
      laneKey: b.cardId,
      cardId: b.cardId,
      cardName: b.card.name,
      isOtherLane: false,
      sessionOrder: b.conversations.map((c) => c.sessionKey),
    });
  }
  if (ownership.ungroupedBucket.totalTaskCount > 0) {
    orderedLanesMeta.push({
      laneKey: "__other__",
      cardId: null,
      cardName: "其他",
      isOtherLane: true,
      sessionOrder: ownership.ungroupedBucket.conversations.map(
        (c) => c.sessionKey
      ),
    });
  }
  if ((rootsByCardAndOwner.get("__owner_unverified__")?.length ?? 0) > 0) {
    orderedLanesMeta.push({
      laneKey: "__owner_unverified__",
      cardId: null,
      cardName: "归属待核对",
      isOtherLane: true,
      sessionOrder: [],
    });
  }

  const lanes: MonitorTimelineLaneModel[] = [];
  let plottedTaskCount = 0;

  for (const laneMeta of orderedLanesMeta) {
    const rawRoots = [...(rootsByCardAndOwner.get(laneMeta.laneKey) ?? [])];
    const sessionIndex = new Map<string, number>();
    laneMeta.sessionOrder.forEach((sk, idx) => sessionIndex.set(sk, idx));

    rawRoots.sort((a, b) => {
      const aOrd =
        a.attachmentKind === "session" && a.ownerSessionKey
          ? sessionIndex.get(a.ownerSessionKey) ?? 9999
          : 10000;
      const bOrd =
        b.attachmentKind === "session" && b.ownerSessionKey
          ? sessionIndex.get(b.ownerSessionKey) ?? 9999
          : 10000;
      if (aOrd !== bOrd) {
        return aOrd - bOrd;
      }
      return compareTasksOldestFirst(a.task, b.task);
    });

    const laneRows: MonitorTimelineRowModel[] = [];
    const plottedIdsInLane = new Set<string>();

    const visitDfs = (
      node: OwnershipTaskNode,
      visiblePlottedDepth: number
    ): void => {
      const task = node.task;
      const workId = node.workId || `work_inferred_${task.task_id}`;
      const roundsList: WorkRoundSummary[] =
        Array.isArray(node.rounds) && node.rounds.length > 0
          ? node.rounds
          : [
              {
                round_id: task.round_id || task.task_id,
                work_id: workId,
                round_index: 1,
                task_id: task.task_id,
                status: task.status,
                sub_state: task.sub_state ?? null,
                created_at: task.created_at,
                started_at: task.started_at,
                ended_at: task.ended_at,
                usage: task.usage ?? null,
                unread: isOwnershipNodeOwnUnread(node),
              },
            ];

      const roundCount = Math.max(1, node.roundCount ?? roundsList.length);
      const activeRoundIndex = Math.max(1, node.activeRoundIndex ?? roundCount);
      const queuedRoundCount = Math.max(0, node.queuedRoundCount ?? 0);
      const roundBadgeText =
        queuedRoundCount > 0
          ? `第 ${activeRoundIndex} 轮 · 后续 ${queuedRoundCount} 轮`
          : roundCount > 1
          ? `第 ${activeRoundIndex} 轮`
          : null;

      const cli = normalizeUsageCliName(task.cli);
      const cliLabel = getMonitorTaskCliLabel(task.cli);
      const nickname = cliLabel;
      const roleLabel = getTimelineRoleLabel(task);
      const title = (task.title || "").trim() || task.task_id;
      const isWorkUnread = isOwnershipNodeOwnUnread(node);

      // Compute own-round cumulative total across ALL rounds of this work (excluding descendants!)
      let ownWtSum = 0;
      let ownUsdSum = 0;
      let ownHasMeasured = false;
      let ownAllPriced = true;
      let ownPartial = false;
      let ownHasNoUsage = false;
      const roundConsumptionById = new Map<string, TimelineConsumption>();
      for (let rIdx = 0; rIdx < roundsList.length; rIdx++) {
        const r = roundsList[rIdx];
        const rTid = (r.task_id || r.round_id).trim();
        const rTask: TaskRecord =
          ownership.allTasksById.get(rTid) ?? {
            ...task,
            task_id: rTid,
            round_id: r.round_id,
            status: r.status,
            sub_state: r.sub_state ?? null,
            created_at: r.created_at || task.created_at,
            started_at: r.started_at ?? null,
            ended_at: r.ended_at ?? null,
            usage: r.usage ?? null,
          };
        if (roundsList.length > 1 && rTask.status === "queued" && !rTask.started_at) {
          continue;
        }
        const span = resolveTaskTimelineSpan(rTask, nowMs);
        const durMs = span ? Math.max(0, span.endMs - span.startMs) : 0;
        const cons = resolveRoundUsage(rTask, durMs, usageSnapshot);
        roundConsumptionById.set(rTid, cons);
        if (cons.quality !== "unknown" && cons.weightedTokens !== null) {
          const isQueuedZero = rTask.status === "queued" && cons.weightedTokens === 0;
          if (!isQueuedZero) {
            ownHasMeasured = true;
            if (cons.observationQuality === "no_usage") {
              ownHasNoUsage = true;
            }
            ownWtSum += cons.weightedTokens;
            if (cons.priced && cons.costUsd !== null) {
              ownUsdSum += cons.costUsd;
            } else {
              ownAllPriced = false;
            }
            if (cons.quality === "partial" || isActiveTaskStatus(getEffectiveTaskStatus(rTask))) {
              ownPartial = true;
            }
          }
        } else if (rTask.status !== "queued") {
          ownPartial = true;
        }
      }
      const ownIsPureNoUsage = ownHasNoUsage && ownWtSum === 0 && !ownPartial;
      const ownTotalDisplay = formatRowOwnTotal({
        costUsd: ownHasMeasured && ownAllPriced ? ownUsdSum : null,
        weightedTokens: ownHasMeasured ? ownWtSum : null,
        priced: ownHasMeasured && ownAllPriced && !ownIsPureNoUsage,
        partial: ownPartial,
        hasMeasured: ownHasMeasured,
        isNoUsage: ownIsPureNoUsage,
      });

      const segments: MonitorTimelineRoundSegment[] = [];
      const segTaskIdBySegId = new Map<string, string>();
      for (let rIdx = 0; rIdx < roundsList.length; rIdx++) {
        const r = roundsList[rIdx];
        const rTid = (r.task_id || r.round_id).trim();
        const rTask: TaskRecord =
          ownership.allTasksById.get(rTid) ?? {
            ...task,
            task_id: rTid,
            round_id: r.round_id,
            status: r.status,
            sub_state: r.sub_state ?? null,
            created_at: r.created_at || task.created_at,
            started_at: r.started_at ?? null,
            ended_at: r.ended_at ?? null,
            usage: r.usage ?? null,
          };

        // Never fabricate fake execution bars for queued followups after executed rounds
        if (
          roundsList.length > 1 &&
          rTask.status === "queued" &&
          !rTask.started_at
        ) {
          continue;
        }

        const span = resolveTaskTimelineSpan(rTask, nowMs);
        if (span === null) {
          continue;
        }
        const overlaps =
          span.startMs === span.endMs
            ? span.startMs >= windowStartMs && span.startMs <= windowEndMs
            : span.endMs > windowStartMs && span.startMs <= windowEndMs;
        if (!overlaps) {
          continue;
        }

        const clippedStartMs = Math.max(span.startMs, windowStartMs);
        const clippedEndMs = Math.min(span.endMs, windowEndMs);
        const startFrac = Math.max(
          0,
          Math.min(1, (clippedStartMs - windowStartMs) / windowMs)
        );
        const endFrac = Math.max(
          startFrac,
          Math.min(1, (clippedEndMs - windowStartMs) / windowMs)
        );
        const widthFrac = Math.max(0, endFrac - startFrac);
        const rawDurMs = Math.max(0, span.endMs - span.startMs);
        const isEndpoint = rawDurMs === 0 || widthFrac < 0.02;

        const rEffStatus = getEffectiveTaskStatus(rTask);
        const rDisplay = getMonitorTaskDisplay(
          rTask.status,
          rTask.sub_state,
          rTask.waiting_on
        );
        const rFinished = isFinishedTaskStatus(rEffStatus);
        const rStartText = isSameLocalCalendarDay(span.startMs, nowMs)
          ? formatLocalHHMM(span.startMs)
          : formatLocalMonthDayHHMM(span.startMs);
        const rEndText = rFinished
          ? isSameLocalCalendarDay(span.endMs, nowMs)
            ? formatLocalHHMM(span.endMs)
            : formatLocalMonthDayHHMM(span.endMs)
          : "现在";
        const rTimeRangeText = `${rStartText} – ${rEndText}`;
        const rDurationText = formatMonitorDurationCompact(rawDurMs);
        const rUsage = buildTaskUsageDisplay(rTask, usageSnapshot, { roundOnly: true });
        const rConsumption =
          roundConsumptionById.get(rTid) ?? resolveRoundUsage(rTask, rawDurMs, usageSnapshot);
        const rCli = normalizeUsageCliName(rTask.cli);
        const lastWriteMs = taskLastWriteMsById?.get(rTask.task_id) ?? null;
        const rEta = computeTaskEtaStatus(rTask, nowMs, lastWriteMs, {
          hasActiveChildren: hasActiveChildTask(
            rTask,
            node.children,
            ownership.allTasksById
          ),
        });
        const rActive = isActiveTaskStatus(rEffStatus);
        const deadlineMs = rEta.deadlineMs;
        const deadlineInWindow =
          rActive &&
          deadlineMs !== null &&
          deadlineMs >= windowStartMs &&
          deadlineMs <= windowEndMs;
        const deadlineBeforeWindow = Boolean(
          rActive &&
            rEta.isOverdue &&
            deadlineMs !== null &&
            deadlineMs < windowStartMs
        );
        const deadlineFrac =
          deadlineInWindow && deadlineMs !== null
            ? Math.max(0, Math.min(1, (deadlineMs - windowStartMs) / windowMs))
            : null;
        const barSpanMs = Math.max(1, clippedEndMs - clippedStartMs);
        const overdueStartFrac =
          rEta.isOverdue && deadlineMs !== null
            ? deadlineMs <= clippedStartMs
              ? 0
              : deadlineMs >= clippedEndMs
              ? null
              : Math.max(0, Math.min(1, (deadlineMs - clippedStartMs) / barSpanMs))
            : null;
        const rUnread = Boolean(node.isUserOwned && r.unread);
        const rInbox = computeTaskInboxSummary(rTask, nowMs);
        const rDeadlineTimeLabel =
          rActive && deadlineMs !== null ? formatLocalHHMM(deadlineMs) : null;
        const rParentTaskId = node.effectiveParentTaskId;
        const rParentTask = rParentTaskId
          ? ownership.allTasksById.get(rParentTaskId) ?? null
          : null;
        const rParentTitle = rParentTask
          ? (rParentTask.title || "").trim() || rParentTask.task_id
          : null;
        const rParentInWindow = Boolean(
          (rParentTaskId && plottedIdsInLane.has(rParentTaskId)) ||
            (node.ownerWorkId && plottedIdsInLane.has(node.ownerWorkId))
        );
        const rOriginHintTitle =
          (rParentTaskId || node.ownerWorkId) && !rParentInWindow
            ? rParentTitle
            : null;
        const rTitle = r.brief_text || (rTask.title || "").trim() || r.round_id;
        const rIsUserOwned = Boolean(node.isUserOwned);
        const rSuppressFailVisual = rEffStatus === "failed" && !rIsUserOwned;
        const rSafeStatusLabel = rSuppressFailVisual ? "已结束" : rDisplay.label;
        const rSafeVisualKind = rSuppressFailVisual
          ? "cancelled"
          : getTimelineVisualKind(rEffStatus);
        const segTips: string[] = [
          roundCount > 1 ? `第 ${r.round_index || rIdx + 1} 轮 · ${rTitle}` : title,
          `${laneMeta.cardName} · ${cliLabel} · ${roleLabel} · ${rSafeStatusLabel}`,
          `${rTimeRangeText}  ·  ${
            rTask.status === "queued" ? "排队 " : ""
          }${rDurationText}`,
        ];
        if (rEta.etaSummaryText) {
          segTips.push(rEta.etaSummaryText);
        }
        if (rDeadlineTimeLabel) {
          segTips.push(`预计截止 ${rDeadlineTimeLabel}`);
        }
        if (rEta.isOverdue) {
          segTips.push(`超时 +${formatCompactEtaDuration(rEta.overrunMs / 1000)}`);
        }
        if (rEta.suspectedStall) {
          segTips.push("疑似停滞");
        }
        if (rEta.extensionsCount > 0) {
          segTips.push(`已延期 ${rEta.extensionsCount} 次`);
        }
        if (rInbox.inboxHoverText) {
          segTips.push(rInbox.inboxHoverText);
        }
        if (rOriginHintTitle) {
          segTips.push(`来自 ${rOriginHintTitle}（窗口外）`);
        } else if (rParentTitle) {
          segTips.push(`来自 ${rParentTitle}`);
        }
        if (rUnread) {
          segTips.push("未读");
        }
        segTips.push(...buildConsumptionTooltipLines(rConsumption, ownTotalDisplay));
        if (rUsage && rUsage.hasSubtree) {
          const subIdx = rUsage.tooltipLines.findIndex((ln) => ln.includes("含下级合计"));
          if (subIdx >= 0) {
            segTips.push(...rUsage.tooltipLines.slice(subIdx));
          }
        }

        const segId = `${workId}:${r.round_id}`;
        segTaskIdBySegId.set(segId, rTid);
        segments.push({
          segmentId: segId,
          roundId: r.round_id,
          workId,
          roundIndex: r.round_index || rIdx + 1,
          cli: rCli,
          title: rTitle,
          status: rEffStatus,
          statusLabel: rSafeStatusLabel,
          visualKind: rSafeVisualKind,
          startMs: span.startMs,
          endMs: span.endMs,
          clippedStartMs,
          clippedEndMs,
          clippedLeft: span.startMs < windowStartMs,
          clippedRight: span.endMs > windowEndMs,
          startFrac,
          endFrac,
          widthFrac,
          anchorFrac: endFrac,
          isEndpoint,
          isFinished: rFinished,
          isUnread: rUnread,
          timeRangeText: rTimeRangeText,
          durationText: rDurationText,
          deadlineFrac,
          deadlineBeforeWindow,
          isOverdue: rEta.isOverdue,
          overdueStartFrac,
          suspectedStall: rEta.suspectedStall,
          usage: rUsage,
          consumption: rConsumption,
          tooltip: segTips.join("\n"),
        });
      }

      let plottedThisNode = false;
      if (segments.length > 0) {
        plottedThisNode = true;
        plottedIdsInLane.add(task.task_id);
        plottedIdsInLane.add(workId);
        for (const r of roundsList) {
          plottedIdsInLane.add(r.round_id);
          if (r.task_id) {
            plottedIdsInLane.add(r.task_id);
          }
        }

        const firstSeg = segments[0];
        const lastSeg = segments[segments.length - 1];
        const parentTaskId = node.effectiveParentTaskId;
        const parentTask = parentTaskId
          ? ownership.allTasksById.get(parentTaskId) ?? null
          : null;
        const parentTitle = parentTask
          ? (parentTask.title || "").trim() || parentTask.task_id
          : null;
        const parentInWindow = Boolean(
          (parentTaskId && plottedIdsInLane.has(parentTaskId)) ||
            (node.ownerWorkId && plottedIdsInLane.has(node.ownerWorkId))
        );
        const parentOutsideWindow = Boolean(
          (parentTaskId || node.ownerWorkId) && !parentInWindow
        );
        const originHintTitle = parentOutsideWindow ? parentTitle : null;

        const workDisplay = getMonitorTaskDisplay(
          task.status,
          task.sub_state,
          task.waiting_on
        );
        const effWorkStatus = getEffectiveTaskStatus(task);
        const workUsage = buildTaskUsageDisplay(task, usageSnapshot);
        const lastWriteMs = taskLastWriteMsById?.get(task.task_id) ?? null;
        const eta = computeTaskEtaStatus(task, nowMs, lastWriteMs, {
          hasActiveChildren: hasActiveChildTask(
            task,
            node.children,
            ownership.allTasksById
          ),
        });
        const inbox = computeTaskInboxSummary(task, nowMs);
        const isActive = isActiveTaskStatus(effWorkStatus);
        const deadlineTimeLabel =
          isActive && eta.deadlineMs !== null
            ? formatLocalHHMM(eta.deadlineMs)
            : null;
        const totalDurationText = formatMonitorDurationCompact(
          Math.max(0, lastSeg.endMs - firstSeg.startMs)
        );
        const totalTimeRangeText =
          segments.length === 1
            ? firstSeg.timeRangeText
            : `${firstSeg.timeRangeText.split(" – ")[0]} – ${
                lastSeg.timeRangeText.split(" – ")[1] ?? "现在"
              }`;

        const workIsUserOwned = Boolean(node.isUserOwned);
        const workSuppressFailVisual =
          effWorkStatus === "failed" && !workIsUserOwned;
        const workSafeStatusLabel = workSuppressFailVisual
          ? "已结束"
          : workDisplay.label;
        const workSafeVisualKind = workSuppressFailVisual
          ? "cancelled"
          : getTimelineVisualKind(effWorkStatus);
        const tipLines: string[] = [
          roundBadgeText ? `${title}（${roundBadgeText}）` : title,
          `${laneMeta.cardName} · ${cliLabel} · ${roleLabel} · ${workSafeStatusLabel}`,
          `${totalTimeRangeText}  ·  ${totalDurationText}`,
        ];
        if (eta.etaSummaryText) {
          tipLines.push(eta.etaSummaryText);
        }
        if (deadlineTimeLabel) {
          tipLines.push(`预计截止 ${deadlineTimeLabel}`);
        }
        if (eta.isOverdue) {
          tipLines.push(`超时 +${formatCompactEtaDuration(eta.overrunMs / 1000)}`);
        }
        if (eta.suspectedStall) {
          tipLines.push("疑似停滞");
        }
        if (eta.extensionsCount > 0) {
          tipLines.push(`已延期 ${eta.extensionsCount} 次`);
        }
        if (inbox.inboxHoverText) {
          tipLines.push(inbox.inboxHoverText);
        }
        if (originHintTitle) {
          tipLines.push(`来自 ${originHintTitle}（窗口外）`);
        } else if (parentTitle) {
          tipLines.push(`来自 ${parentTitle}`);
        }
        if (isWorkUnread) {
          tipLines.push("未读");
        }
        if (workUsage) {
          tipLines.push(...workUsage.tooltipLines);
        }

        const startFrac = firstSeg.startFrac;
        const endFrac = lastSeg.endFrac;
        const widthFrac = Math.max(0, endFrac - startFrac);

        const buildTaskHeatProfileForSegment = (
          segTaskId: string,
          segRoundId: string,
          segCli: string,
          segVisualKind: MonitorTimelineRoundSegment["visualKind"],
          segClippedStartMs: number,
          segClippedEndMs: number,
          segCons: TimelineConsumption,
          fallbackWt: number,
          fallbackUsd: number | null
        ): MonitorTimelineHeatProfile | null => {
          if (segVisualKind === "queued" || !usageSnapshot || !usageSnapshot.ok) {
            return null;
          }
          const snapT =
            usageSnapshot.tasks?.[segTaskId] ?? usageSnapshot.tasks?.[segRoundId];
          if (!snapT) {
            return null;
          }
          let chosenStep = hours === 1 ? 60 : hours === 24 ? 900 : 300;
          let rawTaskBuckets =
            hours === 1
              ? snapT.buckets_1m
              : hours === 24
              ? snapT.buckets_15m
              : snapT.buckets_5m;
          if (hours === 1) {
            if (
              (!Array.isArray(rawTaskBuckets) || rawTaskBuckets.length === 0) &&
              Array.isArray(snapT.buckets_5m) &&
              snapT.buckets_5m.length > 0
            ) {
              rawTaskBuckets = snapT.buckets_5m;
              chosenStep = 300;
            }
          } else if (hours === 6) {
            if (
              (!Array.isArray(rawTaskBuckets) || rawTaskBuckets.length < 2) &&
              Array.isArray(snapT.buckets_1m) &&
              (snapT.buckets_1m.length >= 2 ||
                ((!Array.isArray(rawTaskBuckets) || rawTaskBuckets.length === 0) &&
                  snapT.buckets_1m.length > 0))
            ) {
              rawTaskBuckets = snapT.buckets_1m;
              chosenStep = 60;
            }
          } else if (hours === 24) {
            if (
              (!Array.isArray(rawTaskBuckets) || rawTaskBuckets.length < 2) &&
              Array.isArray(snapT.buckets_5m) &&
              (snapT.buckets_5m.length >= 2 ||
                ((!Array.isArray(rawTaskBuckets) || rawTaskBuckets.length === 0) &&
                  snapT.buckets_5m.length > 0))
            ) {
              rawTaskBuckets = snapT.buckets_5m;
              chosenStep = 300;
            }
            if (
              (!Array.isArray(rawTaskBuckets) || rawTaskBuckets.length < 2) &&
              Array.isArray(snapT.buckets_1m) &&
              (snapT.buckets_1m.length >= 2 ||
                ((!Array.isArray(rawTaskBuckets) || rawTaskBuckets.length === 0) &&
                  snapT.buckets_1m.length > 0))
            ) {
              rawTaskBuckets = snapT.buckets_1m;
              chosenStep = 60;
            }
          }
          if (!Array.isArray(rawTaskBuckets) || rawTaskBuckets.length === 0) {
            return null;
          }
          const tVis: Array<[number, number, number | null, TimelineRateLevel]> = [];
          const stepMinT = chosenStep / 60;
          let visWtSum = 0;
          let lastBucketTs = 0;
          for (const tb of rawTaskBuckets) {
            if (!Array.isArray(tb) || tb.length < 2) {
              continue;
            }
            const bTsSec = Number(tb[0]);
            const bStartMs = bTsSec * 1000;
            const bEndMs = bStartMs + chosenStep * 1000;
            const wt = Number(tb[1]) || 0;
            const usd =
              typeof tb[2] === "number" && Number.isFinite(tb[2]) ? tb[2] : null;
            if (
              wt <= 0 ||
              bEndMs <= segClippedStartMs ||
              bStartMs >= segClippedEndMs
            ) {
              continue;
            }
            visWtSum += wt;
            if (bTsSec > lastBucketTs) {
              lastBucketTs = bTsSec;
            }
            tVis.push([bTsSec, wt, usd, rateToHeatLevel(wt / stepMinT, false)]);
          }
          if (tVis.length === 0) {
            return null;
          }
          const snapRev =
            typeof snapT.profile_revision === "string" && snapT.profile_revision.trim()
              ? snapT.profile_revision.trim()
              : null;
          const profileRevision = snapRev
            ? `tk_${snapRev}_${chosenStep}_${tVis.length}`
            : `tk_${segTaskId}_${chosenStep}_${tVis.length}_${lastBucketTs}_${Math.round(visWtSum)}`;
          const covRaw =
            typeof snapT.bucket_coverage === "string" && snapT.bucket_coverage.trim()
              ? snapT.bucket_coverage.trim()
              : snapT.in_progress || segCons.quality === "partial"
              ? "partial"
              : "complete";
          return {
            sessionKey: `task:${segTaskId}`,
            cli: segCli,
            profileRevision,
            coverage: covRaw,
            bucketStepSec: chosenStep,
            buckets: tVis,
            totalWeightedTokens:
              typeof segCons.weightedTokens === "number" && Number.isFinite(segCons.weightedTokens)
                ? segCons.weightedTokens
                : fallbackWt > 0
                ? fallbackWt
                : Math.round(visWtSum * 100) / 100,
            totalCostUsd:
              segCons.priced && segCons.costUsd !== null
                ? segCons.costUsd
                : fallbackUsd,
            weightSource: segCons.weightSource ?? "default_weights",
            quotaPctPer1mWt: segCons.quotaPctPer1mWt ?? null,
            quotaCalibrationUnit: segCons.quotaCalibrationUnit ?? null,
            quotaKPerUnit: segCons.quotaKPerUnit ?? null,
            quotaFallbackReason: segCons.quotaFallbackReason ?? null,
          };
        };

        // Attach incremental/backfilled per-minute buckets for both single-round and multi-round tasks.
        let taskHeatProfile: MonitorTimelineHeatProfile | null = null;
        if (segments.length === 1) {
          const singleTid = segTaskIdBySegId.get(firstSeg.segmentId) || task.task_id;
          taskHeatProfile = buildTaskHeatProfileForSegment(
            singleTid,
            firstSeg.roundId,
            cli,
            firstSeg.visualKind,
            firstSeg.clippedStartMs,
            firstSeg.clippedEndMs,
            firstSeg.consumption,
            ownWtSum,
            ownHasMeasured && ownAllPriced ? Math.round(ownUsdSum * 1e8) / 1e8 : null
          );
        } else {
          for (const seg of segments) {
            const segTid = segTaskIdBySegId.get(seg.segmentId) || seg.roundId;
            const segHp = buildTaskHeatProfileForSegment(
              segTid,
              seg.roundId,
              seg.cli || cli,
              seg.visualKind,
              seg.clippedStartMs,
              seg.clippedEndMs,
              seg.consumption,
              seg.consumption?.weightedTokens ?? 0,
              seg.consumption?.priced ? seg.consumption.costUsd : null
            );
            if (segHp) {
              seg.heatProfile = segHp;
            }
          }
        }

        const rowHasMeasuredPos = segments.some(
          (s) =>
            s.visualKind !== "queued" &&
            typeof s.consumption?.weightedTokensPerMin === "number" &&
            s.consumption.weightedTokensPerMin > 0
        );
        const rowHasQuotaCal =
          !rowHasMeasuredPos ||
          segments.some(
            (s) =>
              typeof s.consumption?.quotaPctPerHour === "number" &&
              Number.isFinite(s.consumption.quotaPctPerHour)
          );
        const rowQuotaFallbackReason = !rowHasQuotaCal
          ? segments.find((s) => s.consumption?.quotaFallbackReason)?.consumption?.quotaFallbackReason ??
            "该时段配额池未校准"
          : null;

        laneRows.push({
          rowKind: "task",
          cli,
          taskId: task.task_id,
          workId,
          parentTaskId,
          ownerWorkId: node.ownerWorkId ?? null,
          parentInWindow,
          parentOutsideWindow,
          hasParentTask: Boolean(parentTaskId),
          originHintTitle,
          parentTitle,
          depth: visiblePlottedDepth,
          ownershipDepth: node.depth,
          title,
          nickname,
          cliLabel,
          roleLabel,
          status: effWorkStatus,
          statusLabel: workSafeStatusLabel,
          visualKind: workSafeVisualKind,
          startMs: firstSeg.startMs,
          endMs: lastSeg.endMs,
          clippedStartMs: firstSeg.clippedStartMs,
          clippedEndMs: lastSeg.clippedEndMs,
          clippedLeft: firstSeg.clippedLeft,
          clippedRight: lastSeg.clippedRight,
          startFrac,
          endFrac,
          widthFrac,
          anchorFrac: lastSeg.anchorFrac,
          isEndpoint:
            segments.length === 1 ? firstSeg.isEndpoint : widthFrac < 0.02,
          isFinished: isFinishedTaskStatus(effWorkStatus),
          isUnread: isWorkUnread,
          durationText: totalDurationText,
          timeRangeText: totalTimeRangeText,
          usage: workUsage,
          ownTotalDisplay,
          ownWeightedTokens: ownHasMeasured ? Math.round(ownWtSum * 1e4) / 1e4 : null,
          ownCostUsd: ownHasMeasured && ownAllPriced ? Math.round(ownUsdSum * 1e8) / 1e8 : null,
          ownPriced: ownHasMeasured && ownAllPriced && !ownIsPureNoUsage,
          ownPartial,
          hasQuotaCalibration: rowHasQuotaCal,
          quotaFallbackReason: rowQuotaFallbackReason,
          heatProfile: taskHeatProfile,
          tooltip: tipLines.join("\n"),
          deadlineFrac: lastSeg.deadlineFrac,
          deadlineBeforeWindow: lastSeg.deadlineBeforeWindow,
          isOverdue: eta.isOverdue || lastSeg.isOverdue,
          overdueStartFrac:
            segments.length === 1 ? firstSeg.overdueStartFrac : lastSeg.overdueStartFrac,
          suspectedStall: eta.suspectedStall || lastSeg.suspectedStall,
          etaSummaryText: eta.etaSummaryText,
          deadlineTimeLabel,
          roundCount,
          queuedRoundCount,
          roundBadgeText,
          workInferred: Boolean(node.workInferred),
          segments,
        });
      }

      const nextDepth = plottedThisNode
        ? visiblePlottedDepth + 1
        : visiblePlottedDepth;
      for (const ch of node.children) {
        visitDfs(ch, nextDepth);
      }
    };

    for (const root of rawRoots) {
      visitDfs(root, 0);
    }

    if (laneRows.length > 0) {
      lanes.push({
        laneKey: laneMeta.laneKey,
        cardId: laneMeta.cardId,
        cardName: laneMeta.cardName,
        isOtherLane: laneMeta.isOtherLane,
        rows: laneRows,
      });
      plottedTaskCount += laneRows.length;
    }
  }

  // Main conversation rows (heat strip for Claude/Codex profiles, unknown hollow bar for active agy sessions)
  const mainProfiles =
    usageSnapshot && usageSnapshot.ok && usageSnapshot.main_sessions
      ? usageSnapshot.main_sessions
      : {};
  const bucketStepSec = hours === 1 ? 60 : hours === 24 ? 900 : 300;
  const bucketField: "buckets_1m" | "buckets_5m" | "buckets_15m" =
    hours === 1 ? "buckets_1m" : hours === 24 ? "buckets_15m" : "buckets_5m";

  const sessionCardByKey = new Map<string, { laneKey: string; cardId: string | null; cardName: string; isOtherLane: boolean }>();
  for (const b of ownership.cardBuckets) {
    for (const c of b.conversations) {
      sessionCardByKey.set(c.sessionKey, {
        laneKey: b.cardId,
        cardId: b.cardId,
        cardName: b.card.name,
        isOtherLane: false,
      });
    }
    for (const mKey of b.card.members ?? []) {
      if (!sessionCardByKey.has(mKey)) {
        sessionCardByKey.set(mKey, {
          laneKey: b.cardId,
          cardId: b.cardId,
          cardName: b.card.name,
          isOtherLane: false,
        });
      }
    }
  }

  // Also map live card-bound terminals (`term:<id>` in card.members or `term.card_id`) to their card lane
  if (liveState?.terminals && sessions) {
    const cardMetaById = new Map<string, { laneKey: string; cardId: string | null; cardName: string; isOtherLane: boolean }>();
    const termMemberToCard = new Map<string, { laneKey: string; cardId: string | null; cardName: string; isOtherLane: boolean }>();
    for (const b of ownership.cardBuckets) {
      const meta = {
        laneKey: b.cardId,
        cardId: b.cardId,
        cardName: b.card.name,
        isOtherLane: false,
      };
      cardMetaById.set(b.cardId, meta);
      for (const mKey of b.card.members ?? []) {
        if (mKey.startsWith("term:")) {
          termMemberToCard.set(mKey.slice(5), meta);
        }
      }
    }
    for (const [skey, srec] of Object.entries(sessions)) {
      if (!srec || sessionCardByKey.has(skey)) {
        continue;
      }
      const tid = srec.term_id || "";
      const term = tid ? liveState.terminals[tid] : undefined;
      const byTermMember = tid ? termMemberToCard.get(tid) : undefined;
      const byTermCard = term?.card_id ? cardMetaById.get(term.card_id) : undefined;
      if (byTermMember) {
        sessionCardByKey.set(skey, byTermMember);
      } else if (byTermCard) {
        sessionCardByKey.set(skey, byTermCard);
      }
    }
  }

  const coveredTaskSessionKeys = new Set<string>();
  for (const t of ownership.allTasksById.values()) {
    if (t.session_key) {
      coveredTaskSessionKeys.add(t.session_key);
    }
  }

  const laneByKey = new Map<string, MonitorTimelineLaneModel>();
  for (const lane of lanes) {
    laneByKey.set(lane.laneKey, lane);
  }
  const appendConvRow = (
    targetMeta: { laneKey: string; cardId: string | null; cardName: string; isOtherLane: boolean },
    row: MonitorTimelineRowModel
  ): void => {
    let lane = laneByKey.get(targetMeta.laneKey);
    if (!lane) {
      lane = {
        laneKey: targetMeta.laneKey,
        cardId: targetMeta.cardId,
        cardName: targetMeta.cardName,
        isOtherLane: targetMeta.isOtherLane,
        rows: [],
      };
      lanes.push(lane);
      laneByKey.set(targetMeta.laneKey, lane);
    }
    const insertIdx = lane.rows.findIndex((r) => r.rowKind !== "conversation");
    if (insertIdx < 0) {
      lane.rows.push(row);
    } else {
      lane.rows.splice(insertIdx, 0, row);
    }
    plottedTaskCount += 1;
  };

  const addedConvKeys = new Set<string>();
  for (const [skey, prof] of Object.entries(mainProfiles)) {
    const isInteractiveMain = Boolean(
      !coveredTaskSessionKeys.has(skey) ||
        sessionCardByKey.has(skey) ||
        Boolean(sessions?.[skey]?.term_id)
    );
    if (!prof || typeof prof !== "object" || !isInteractiveMain) {
      continue;
    }
    const rawBuckets = prof[bucketField] ?? [];
    const visBuckets: Array<[number, number, number | null, TimelineRateLevel]> = [];
    let minMs = Number.POSITIVE_INFINITY;
    let maxMs = Number.NEGATIVE_INFINITY;
    let winWt = 0;
    let winUsd = 0;
    let winAllPriced = true;
    const stepMin = bucketStepSec / 60;
    for (const b of rawBuckets) {
      if (!Array.isArray(b) || b.length < 2) {
        continue;
      }
      const bStartMs = Number(b[0]) * 1000;
      const bEndMs = bStartMs + bucketStepSec * 1000;
      const wt = Number(b[1]) || 0;
      const usd = typeof b[2] === "number" && Number.isFinite(b[2]) ? b[2] : null;
      if (wt <= 0 || bEndMs <= windowStartMs || bStartMs >= windowEndMs) {
        continue;
      }
      const lvl = rateToHeatLevel(wt / stepMin, false);
      visBuckets.push([Number(b[0]), wt, usd, lvl]);
      if (bStartMs < minMs) {
        minMs = bStartMs;
      }
      if (bEndMs > maxMs) {
        maxMs = bEndMs;
      }
      winWt += wt;
      if (usd !== null) {
        winUsd += usd;
      } else {
        winAllPriced = false;
      }
    }
    if (visBuckets.length === 0) {
      continue;
    }
    addedConvKeys.add(skey);
    const sessRec = sessions?.[skey];
    const convCli = normalizeUsageCliName(prof.cli || sessRec?.cli);
    const convCliLabel = getMonitorTaskCliLabel(convCli as TaskCliKind);
    const convTitle =
      (sessRec?.label && sessRec.label.trim()) ||
      `${convCliLabel} 主会话`;
    const isRunningSess = Boolean(
      sessRec && !sessRec.closed && (sessRec.status === "running" || sessRec.status === "waiting_for_approval")
    );
    const hasUnreadMain = Boolean(
      sessRec && !isRunningSess && !sessRec.closed && !sessRec.task_id &&
      (!liveState || isLiveLoaInteractiveSession(liveState, sessRec)) &&
      (sessRec.unseen_reply || sessRec.status === "your_turn")
    );
    const clippedStartMs = Math.max(minMs, windowStartMs);
    const clippedEndMs = Math.min(Math.max(maxMs, isRunningSess ? nowMs : maxMs), windowEndMs);
    const startFrac = Math.max(0, Math.min(1, (clippedStartMs - windowStartMs) / windowMs));
    const endFrac = Math.max(startFrac, Math.min(1, (clippedEndMs - windowStartMs) / windowMs));
    const widthFrac = Math.max(0, endFrac - startFrac);
    const spanMs = Math.max(bucketStepSec * 1000, maxMs - minMs);
    const avgWpm = winWt / (spanMs / 60_000);
    const avgLevel = rateToHeatLevel(avgWpm, false);
    const totalPriced = prof.total_cost_usd !== null && Number.isFinite(prof.total_cost_usd);
    const ownTotalDisplay = formatRowOwnTotal({
      costUsd: totalPriced ? prof.total_cost_usd : null,
      weightedTokens: prof.total_weighted_tokens,
      priced: totalPriced,
      partial: prof.coverage !== "complete" || isRunningSess,
      hasMeasured: prof.total_weighted_tokens > 0 || (totalPriced && (prof.total_cost_usd ?? 0) > 0),
    });
    const targetMeta = sessionCardByKey.get(skey) ?? {
      laneKey: "__other__",
      cardId: null,
      cardName: "其他",
      isOtherLane: true,
    };
    const convSharePct =
      typeof prof.weekly_share_pct === "number" && Number.isFinite(prof.weekly_share_pct)
        ? prof.weekly_share_pct
        : null;
    const convShareStatus = prof.weekly_share_status ?? null;
    const convShareLabel = prof.weekly_share_label ?? null;
    const convShareReason = prof.weekly_share_reason ?? null;
    const convPoolKey = prof.weekly_share_pool_key ?? null;
    const convCal =
      convPoolKey && usageSnapshot && usageSnapshot.ok && usageSnapshot.pool_calibrations
        ? usageSnapshot.pool_calibrations[convPoolKey] ?? null
        : null;
    const convCalValid = Boolean(
      convCal &&
        convCal.status === "calibrated" &&
        ((typeof convCal.k_pct_per_1m_weighted_tokens === "number" &&
          Number.isFinite(convCal.k_pct_per_1m_weighted_tokens) &&
          convCal.k_pct_per_1m_weighted_tokens > 0) ||
          (convCal.unit === "usd" &&
            typeof convCal.k_pct_per_unit === "number" &&
            Number.isFinite(convCal.k_pct_per_unit) &&
            convCal.k_pct_per_unit > 0))
    );
    const convQuotaPctPer1mWt = convCalValid ? convCal!.k_pct_per_1m_weighted_tokens ?? null : null;
    const convQuotaCalUnit = convCalValid ? convCal!.unit : null;
    const convQuotaKPerUnit = convCalValid ? convCal!.k_pct_per_unit : null;
    const convCostPerMin = winAllPriced ? winUsd / (spanMs / 60_000) : null;
    const convQuotaPctPerHour = convCalValid
      ? computeQuotaPctPerHourFromRate({
          rateWpm: avgWpm,
          costPerMinUsd: convCostPerMin,
          quotaPctPer1mWt: convQuotaPctPer1mWt,
          quotaCalibrationUnit: convQuotaCalUnit,
          quotaKPerUnit: convQuotaKPerUnit,
        })
      : null;
    const convQuotaFallbackReason =
      !convCalValid && avgWpm > 0
        ? formatWeeklyShareStatusLabel(null, convShareStatus, convShareReason, convShareLabel)
        : null;
    const convPricingObj = usageSnapshot && usageSnapshot.ok ? usageSnapshot.pricing : null;
    const convQuotaOnlyPricing =
      !totalPriced &&
      Boolean(
        prof.quota_only_pricing ||
          prof.cost_status === "quota_only" ||
          isQuotaOnlyUnpricedModelTs(convPricingObj, convCli, prof.model ?? null)
      );

    const heatProfile: MonitorTimelineHeatProfile = {
      sessionKey: skey,
      cli: convCli,
      profileRevision: prof.profile_revision || "v1",
      coverage: prof.coverage || "partial",
      bucketStepSec,
      buckets: visBuckets,
      totalWeightedTokens: prof.total_weighted_tokens,
      totalCostUsd: prof.total_cost_usd,
      weightSource: prof.weight_source ?? (totalPriced ? "model_price" : "default_weights"),
      quotaPctPer1mWt: convQuotaPctPer1mWt,
      quotaCalibrationUnit: convQuotaCalUnit,
      quotaKPerUnit: convQuotaKPerUnit,
      quotaFallbackReason: convQuotaFallbackReason,
    };
    const convStatus: TaskStatus = isRunningSess ? "running" : hasUnreadMain ? "waiting_user" : "completed";
    const convTimeRange = `${formatLocalHHMM(minMs)} – ${isRunningSess ? "现在" : formatLocalHHMM(maxMs)}`;
    const convDurText = formatMonitorDurationCompact(spanMs);
    // Hover order: weekly share FIRST, then rate/tokens, then USD LAST
    const convTips: string[] = [
      `${convTitle}（主会话）`,
      `${targetMeta.cardName} · ${convCliLabel} · ${isRunningSess ? "进行中" : "主会话活动"}`,
      `${convTimeRange}  ·  ${convDurText}`,
    ];
    if (convSharePct !== null || convShareStatus || convShareLabel || convShareReason) {
      const shareTxt = formatWeeklyShareStatusLabel(
        convSharePct,
        convShareStatus,
        convShareReason,
        convShareLabel
      );
      convTips.push(
        convShareStatus === "insufficient_calibration" &&
          convShareReason &&
          convShareReason !== "pool_not_calibrated_for_window"
          ? `周占比：${shareTxt}（${convShareReason}）`
          : `周占比：${shareTxt}`
      );
    }
    const convRateBits: string[] = [];
    if (convQuotaPctPerHour !== null) {
      convRateBits.push(`周额度 ${formatQuotaRatePerHour(convQuotaPctPerHour)}`);
    }
    convRateBits.push(`${formatWeightedRateCompact(avgWpm)} 等效 token`);
    convTips.push(`窗口平均 ${convRateBits.join(" · ")}`);
    convTips.push(
      `会话累计 ${formatTokenCountCompact(prof.total_weighted_tokens)} 等效 token${
        prof.coverage !== "complete" ? "（部分覆盖）" : ""
      }`
    );
    if (totalPriced && prof.total_cost_usd !== null) {
      const usdBits = [`会话费用 ${formatUsdCost(prof.total_cost_usd)}`];
      if (winAllPriced && winUsd > 0 && convCostPerMin !== null) {
        usdBits.push(formatUsdRatePerMin(convCostPerMin));
      }
      convTips.push(usdBits.join(" · "));
    } else if (convQuotaOnlyPricing) {
      convTips.push(`费用：${QUOTA_ONLY_COST_LABEL}`);
    } else {
      convTips.push("费用：单价未知（按默认权重）");
    }

    const convConsumption: TimelineConsumption = {
      cli: convCli,
      quality: prof.coverage === "complete" && !isRunningSess ? "final" : "partial",
      observationQuality: prof.coverage === "complete" ? "observed" : "partial",
      baselineUncertain: false,
      level: avgLevel,
      weightedTokens: winWt,
      weightedTokensPerMin: avgWpm,
      costUsd: winAllPriced ? winUsd : null,
      costPerMinUsd: convCostPerMin,
      priced: winAllPriced && winUsd > 0,
      weightSource: heatProfile.weightSource,
      tokens: null,
      weeklySharePct: convSharePct,
      weeklyShareStatus: convShareStatus,
      weeklyShareLabel: convShareLabel,
      weeklyShareReason: convShareReason,
      quotaOnlyPricing: convQuotaOnlyPricing,
      quotaPctPerHour: convQuotaPctPerHour,
      quotaPctPer1mWt: convQuotaPctPer1mWt,
      quotaCalibrationUnit: convQuotaCalUnit,
      quotaKPerUnit: convQuotaKPerUnit,
      quotaFallbackReason: convQuotaFallbackReason,
      durationMs: spanMs,
    };
    const convRowId = `conv:${skey}`;
    const convSeg: MonitorTimelineRoundSegment = {
      segmentId: convRowId,
      roundId: convRowId,
      workId: convRowId,
      roundIndex: 1,
      cli: convCli,
      title: convTitle,
      status: convStatus,
      statusLabel: isRunningSess ? "进行中" : hasUnreadMain ? "等你回复" : "主会话",
      visualKind: isRunningSess ? "running" : "completed",
      startMs: minMs,
      endMs: isRunningSess ? nowMs : maxMs,
      clippedStartMs,
      clippedEndMs,
      clippedLeft: minMs < windowStartMs,
      clippedRight: maxMs > windowEndMs,
      startFrac,
      endFrac,
      widthFrac,
      anchorFrac: endFrac,
      isEndpoint: widthFrac < 0.02,
      isFinished: !isRunningSess,
      isUnread: hasUnreadMain,
      timeRangeText: convTimeRange,
      durationText: convDurText,
      deadlineFrac: null,
      deadlineBeforeWindow: false,
      isOverdue: false,
      overdueStartFrac: null,
      suspectedStall: false,
      usage: null,
      consumption: convConsumption,
      tooltip: convTips.join("\n"),
    };
    appendConvRow(targetMeta, {
      rowKind: "conversation",
      cli: convCli,
      taskId: convRowId,
      workId: convRowId,
      sessionKey: skey,
      parentTaskId: null,
      ownerWorkId: null,
      parentInWindow: false,
      parentOutsideWindow: false,
      hasParentTask: false,
      originHintTitle: null,
      parentTitle: null,
      depth: 0,
      ownershipDepth: 0,
      title: convTitle,
      nickname: convCliLabel,
      cliLabel: convCliLabel,
      roleLabel: "主会话",
      status: convStatus,
      statusLabel: isRunningSess ? "进行中" : hasUnreadMain ? "等你回复" : "主会话",
      visualKind: isRunningSess ? "running" : "completed",
      startMs: minMs,
      endMs: isRunningSess ? nowMs : maxMs,
      clippedStartMs,
      clippedEndMs,
      clippedLeft: minMs < windowStartMs,
      clippedRight: maxMs > windowEndMs,
      startFrac,
      endFrac,
      widthFrac,
      anchorFrac: endFrac,
      isEndpoint: widthFrac < 0.02,
      isFinished: !isRunningSess,
      isUnread: hasUnreadMain,
      durationText: convDurText,
      timeRangeText: convTimeRange,
      usage: null,
      ownTotalDisplay,
      ownWeightedTokens: prof.total_weighted_tokens,
      ownCostUsd: prof.total_cost_usd,
      ownPriced: totalPriced,
      ownPartial: prof.coverage !== "complete" || isRunningSess,
      hasQuotaCalibration: convCalValid,
      quotaFallbackReason: convQuotaFallbackReason,
      heatProfile,
      tooltip: convTips.join("\n"),
      deadlineFrac: null,
      deadlineBeforeWindow: false,
      isOverdue: false,
      overdueStartFrac: null,
      suspectedStall: false,
      etaSummaryText: null,
      deadlineTimeLabel: null,
      roundCount: 1,
      queuedRoundCount: 0,
      roundBadgeText: null,
      workInferred: false,
      segments: [convSeg],
    });
  }

  // Active / live non-task-covered interactive main conversations (agy or unprofiled claude/codex) -> hollow unknown row
  if (sessions && typeof sessions === "object") {
    for (const [skey, srec] of Object.entries(sessions)) {
      if (!srec || addedConvKeys.has(skey) || coveredTaskSessionKeys.has(skey)) {
        continue;
      }
      const isLiveMain = liveState
        ? isLiveLoaInteractiveSession(liveState, srec)
        : !srec.closed &&
          !srec.task_id &&
          (srec.status === "running" ||
            srec.status === "waiting_for_approval" ||
            srec.status === "your_turn");
      if (!isLiveMain) {
        continue;
      }
      const convCli = normalizeUsageCliName(srec.cli);
      if (convCli !== "agy" && convCli !== "claude" && convCli !== "codex") {
        continue;
      }
      const isRunningMain =
        srec.status === "running" || srec.status === "waiting_for_approval";
      const isWaitingUserMain =
        !isRunningMain && (Boolean(srec.unseen_reply) || srec.status === "your_turn");
      const rawStartMs =
        parseMonitorIsoMs(srec.created_at) ??
        parseMonitorIsoMs(srec.last_event_at || srec.updated_at);
      const rawLastMs =
        parseMonitorIsoMs(srec.last_event_at || srec.updated_at) ?? rawStartMs;
      if (rawStartMs === null || rawLastMs === null) {
        continue;
      }
      const endMs = isRunningMain ? nowMs : Math.min(Math.max(rawLastMs, rawStartMs), nowMs);
      if (rawStartMs > windowEndMs || (!isRunningMain && !isWaitingUserMain && endMs < windowStartMs)) {
        continue;
      }
      const effStartMs = Math.max(windowStartMs, Math.min(rawStartMs, endMs));
      const effEndMs = Math.max(effStartMs, Math.min(endMs, windowEndMs));
      const startFrac = Math.max(0, Math.min(1, (effStartMs - windowStartMs) / windowMs));
      const endFrac = Math.max(startFrac, Math.min(1, (effEndMs - windowStartMs) / windowMs));
      const widthFrac = Math.max(0, endFrac - startFrac);
      const convCliLabel = getMonitorTaskCliLabel(convCli as TaskCliKind);
      const convTitle = resolveSessionDisplayLabel(srec, liveState?.tasks) || `${convCliLabel} 主会话`;
      const targetMeta = sessionCardByKey.get(skey) ?? {
        laneKey: "__uncarded__",
        cardId: null,
        cardName: "未归卡",
        isOtherLane: true,
      };
      const convRowId = `conv:${skey}`;
      const durMs = Math.max(0, endMs - rawStartMs);
      const convStatusLabel =
        srec.status === "waiting_for_approval"
          ? "待审批"
          : isRunningMain
          ? "回复中"
          : isWaitingUserMain
          ? "等你回复"
          : "空闲";
      const convStatus: TaskStatus =
        srec.status === "waiting_for_approval"
          ? "waiting_approval"
          : isRunningMain
          ? "running"
          : isWaitingUserMain
          ? "waiting_user"
          : "completed";
      const convVisualKind: "running" | "completed" = isRunningMain
        ? "running"
        : "completed";
      const timeRangeText = `${formatLocalHHMM(effStartMs)} – ${isRunningMain ? "现在" : formatLocalHHMM(effEndMs)}`;
      const convTips = [
        `${convTitle}（主会话）`,
        `${targetMeta.cardName} · ${convCliLabel} · ${convStatusLabel}`,
        timeRangeText,
        "消耗速率：未知（当前主会话无逐轮用量记录）",
      ];
      const unknownCons: TimelineConsumption = {
        cli: convCli,
        quality: "unknown",
        observationQuality: "unavailable",
        baselineUncertain: false,
        level: null,
        weightedTokens: null,
        weightedTokensPerMin: null,
        costUsd: null,
        costPerMinUsd: null,
        priced: false,
        weightSource: null,
        tokens: null,
        weeklySharePct: null,
        weeklyShareStatus: "unavailable",
        weeklyShareLabel: "无记录",
        weeklyShareReason: "no_task_usage",
        durationMs: durMs,
      };
      const convSeg: MonitorTimelineRoundSegment = {
        segmentId: convRowId,
        roundId: convRowId,
        workId: convRowId,
        roundIndex: 1,
        cli: convCli,
        title: convTitle,
        status: convStatus,
        statusLabel: convStatusLabel,
        visualKind: convVisualKind,
        startMs: effStartMs,
        endMs: effEndMs,
        clippedStartMs: effStartMs,
        clippedEndMs: effEndMs,
        clippedLeft: rawStartMs < windowStartMs,
        clippedRight: false,
        startFrac,
        endFrac,
        widthFrac,
        anchorFrac: endFrac,
        isEndpoint: widthFrac < 0.02,
        isFinished: !isRunningMain,
        isUnread: isWaitingUserMain,
        timeRangeText,
        durationText: formatMonitorDurationCompact(durMs),
        deadlineFrac: null,
        deadlineBeforeWindow: false,
        isOverdue: false,
        overdueStartFrac: null,
        suspectedStall: false,
        usage: null,
        consumption: unknownCons,
        tooltip: convTips.join("\n"),
      };
      appendConvRow(targetMeta, {
        rowKind: "conversation",
        cli: convCli,
        taskId: convRowId,
        workId: convRowId,
        sessionKey: skey,
        parentTaskId: null,
        ownerWorkId: null,
        parentInWindow: false,
        parentOutsideWindow: false,
        hasParentTask: false,
        originHintTitle: null,
        parentTitle: null,
        depth: 0,
        ownershipDepth: 0,
        title: convTitle,
        nickname: convCliLabel,
        cliLabel: convCliLabel,
        roleLabel: "主会话",
        status: convStatus,
        statusLabel: convStatusLabel,
        visualKind: convVisualKind,
        startMs: effStartMs,
        endMs: effEndMs,
        clippedStartMs: effStartMs,
        clippedEndMs: effEndMs,
        clippedLeft: rawStartMs < windowStartMs,
        clippedRight: false,
        startFrac,
        endFrac,
        widthFrac,
        anchorFrac: endFrac,
        isEndpoint: widthFrac < 0.02,
        isFinished: !isRunningMain,
        isUnread: isWaitingUserMain,
        durationText: formatMonitorDurationCompact(durMs),
        timeRangeText,
        usage: null,
        ownTotalDisplay: "—",
        ownWeightedTokens: null,
        ownCostUsd: null,
        ownPriced: false,
        ownPartial: isRunningMain,
        heatProfile: null,
        tooltip: convTips.join("\n"),
        deadlineFrac: null,
        deadlineBeforeWindow: false,
        isOverdue: false,
        overdueStartFrac: null,
        suspectedStall: false,
        etaSummaryText: null,
        deadlineTimeLabel: null,
        roundCount: 1,
        queuedRoundCount: 0,
        roundBadgeText: null,
        workInferred: false,
        segments: [convSeg],
      });
    }
  }

  return {
    windowHours: hours,
    windowStartMs,
    windowEndMs,
    nowFrac,
    spansMidnight,
    clockText,
    ticks3: buildTimelineTicks(
      windowStartMs,
      windowEndMs,
      3,
      spansMidnight,
      nowMs,
      nowFrac
    ),
    ticks6: buildTimelineTicks(
      windowStartMs,
      windowEndMs,
      6,
      spansMidnight,
      nowMs,
      nowFrac
    ),
    totalTaskCount: ownership.totalTaskCount,
    plottedTaskCount,
    hasTasksOverall: ownership.totalTaskCount > 0,
    hasVisibleTasks: plottedTaskCount > 0,
    emptyWindowHint:
      ownership.totalTaskCount > 0 && plottedTaskCount === 0
        ? "当前时间段内无任务"
        : null,
    statusCounts,
    lanes,
  };
}

function enrichTaskRowFromOwnership(
  row: CardTaskRowModel,
  oNode: OwnershipTaskNode | undefined,
  ownership: OwnershipModel,
  nowMs: number,
  usageSnapshot?: UsageSnapshotResult | null
): void {
  if (!oNode) {
    return;
  }
  const workId = oNode.workId || row.workId;
  const roundsSrc =
    Array.isArray(oNode.rounds) && oNode.rounds.length > 0 ? oNode.rounds : [];
  const roundCount = Math.max(1, oNode.roundCount ?? roundsSrc.length ?? 1);
  const activeRoundIndex = Math.max(1, oNode.activeRoundIndex ?? roundCount);
  const queuedRoundCount = Math.max(0, oNode.queuedRoundCount ?? 0);
  const roundBadgeText =
    queuedRoundCount > 0
      ? `第 ${activeRoundIndex} 轮 · 后续 ${queuedRoundCount} 轮`
      : roundCount > 1
      ? `第 ${activeRoundIndex} 轮`
      : null;

  const workStatusWord = deriveWorkStatus(
    {
      work_id: workId,
      round_ids:
        roundsSrc.length > 0
          ? roundsSrc.map((r) => r.task_id || r.round_id)
          : [oNode.taskId],
      rounds: roundsSrc,
      queue: oNode.work?.queue ?? null,
      queued_rounds: queuedRoundCount,
      last_blocking_reason:
        oNode.work?.last_blocking_reason ?? oNode.work?.blocking_reason ?? null,
    },
    ownership.allTasksById
  );

  const mappedRounds: WorkRoundRowModel[] =
    roundsSrc.length > 0
      ? roundsSrc.map((r, idx) => {
          const rTid = (r.task_id || r.round_id).trim();
          const rTask = ownership.allTasksById.get(rTid);
          const effSt = getEffectiveTaskStatus({
            status: rTask?.status ?? r.status,
            sub_state: rTask?.sub_state ?? r.sub_state ?? null,
          });
          const chip = getTaskStatusChip(effSt, {
            cli: rTask?.cli ?? oNode.task.cli,
            target_nickname: rTask?.target_nickname ?? oNode.task.target_nickname,
            target_snapshot: rTask?.target_snapshot ?? oNode.task.target_snapshot,
            sub_state: rTask?.sub_state ?? r.sub_state ?? null,
            waiting_on: rTask?.waiting_on ?? r.waiting_on,
          });
          const startIso = rTask?.started_at ?? r.started_at ?? rTask?.created_at ?? r.created_at ?? "";
          const endIso = rTask?.ended_at ?? r.ended_at ?? "";
          const startMs = parseMonitorIsoMs(startIso);
          const endMs = parseMonitorIsoMs(endIso);
          const isFin = !isActiveTaskStatus(effSt);
          const startTxt =
            startMs !== null
              ? isSameLocalCalendarDay(startMs, nowMs)
                ? formatLocalHHMM(startMs)
                : formatLocalMonthDayHHMM(startMs)
              : "—";
          const endTxt = isFin
            ? endMs !== null
              ? isSameLocalCalendarDay(endMs, nowMs)
                ? formatLocalHHMM(endMs)
                : formatLocalMonthDayHHMM(endMs)
              : "—"
            : "现在";
          const durMs =
            startMs !== null
              ? Math.max(0, (isFin && endMs !== null ? endMs : nowMs) - startMs)
              : null;
          const durTxt = formatMonitorDurationCompact(durMs);
          const rUsage = buildTaskUsageDisplay(
            {
              task_id: rTid,
              work_id: workId,
              cli: rTask?.cli ?? oNode.task.cli,
              status: effSt,
              model: rTask?.model ?? oNode.task.model,
              target_snapshot: rTask?.target_snapshot ?? oNode.task.target_snapshot,
              usage: r.usage ?? rTask?.usage ?? null,
            },
            usageSnapshot,
            { roundOnly: true }
          );
          const rNativeAct = r.native_activity ?? rTask?.native_activity ?? null;
          const rNativeHidden = Boolean(
            (String(oNode.task.cli) === "claude" ||
              oNode.task.cli === "claude_note" ||
              oNode.task.cli === "agy") &&
              ((rNativeAct?.subagents_active ?? 0) > 0 || rNativeAct?.active === true)
          );
          return {
            roundId: r.round_id,
            workId,
            roundIndex: r.round_index ?? r.round_no ?? idx + 1,
            taskId: rTid,
            title:
              r.brief_text || rTask?.title || row.title || `第 ${idx + 1} 轮`,
            status: effSt,
            statusLabel: chip.text,
            statusTone: chip.tone,
            subState: rTask?.sub_state ?? r.sub_state ?? null,
            createdAt: rTask?.created_at ?? r.created_at ?? "",
            startedAt: rTask?.started_at ?? r.started_at ?? null,
            endedAt: rTask?.ended_at ?? r.ended_at ?? null,
            timeRangeText: `${startTxt} – ${endTxt}`,
            durationText: durTxt,
            isExecuting:
              effSt === "running" ||
              effSt === "waiting_approval" ||
              effSt === "waiting_user",
            isFinished: isFin,
            isUnread: Boolean(oNode.isUserOwned && r.unread),
            isCascadeCancelled: Boolean(r.cascade_cancelled),
            cascadeReason: r.cascade_reason ?? null,
            resultUnknown: Boolean(r.result_unknown || effSt === "taken_over"),
            briefText: r.brief_text ?? rTask?.title ?? null,
            resultPath: r.result_path ?? rTask?.result_path ?? null,
            logPath: r.log_path ?? rTask?.log_path ?? null,
            errorReason: r.error_reason ?? rTask?.error_reason ?? null,
            usage: rUsage,
            usageSummaryText: rUsage
              ? rUsage.isInProgress
                ? rUsage.costText
                : [rUsage.costText, rUsage.tokensSummaryText]
                    .filter(Boolean)
                    .join(" · ")
              : null,
            costText: rUsage?.costText ?? null,
            nativeActivity: rNativeAct,
            nativeParallelHidden: rNativeHidden,
            inferred: Boolean(r.inferred ?? oNode.workInferred),
          };
        })
      : row.rounds;

  const execRound = mappedRounds.find((r) => r.isExecuting) ?? null;
  const anyRoundUnread =
    Boolean(oNode.isUserOwned) &&
    (row.isUnread || mappedRounds.some((r) => r.isUnread));
  const replacesWorkId =
    oNode.replacesWorkId ?? row.replacesWorkId ?? null;
  const replacedByWorkId =
    oNode.replacedByWorkId ?? row.replacedByWorkId ?? null;
  const lineageTags: string[] = [];
  if (replacedByWorkId) {
    lineageTags.push("已替代");
  }
  if (replacesWorkId) {
    lineageTags.push(`替代 ${replacesWorkId}`);
  }
  if (oNode.work?.forked_from) {
    lineageTags.push(`分支自 ${oNode.work.forked_from}`);
  }

  row.workId = workId;
  row.ownerRef = oNode.ownerRef ?? row.ownerRef;
  row.ownerWorkId = oNode.ownerWorkId ?? row.ownerWorkId;
  row.isUserOwned = Boolean(oNode.isUserOwned ?? row.isUserOwned);
  row.isOwnerUnverified = Boolean(
    oNode.isOwnerUnverified ?? row.isOwnerUnverified
  );
  row.workInferred = Boolean(oNode.workInferred);
  row.inferredLabel = oNode.workInferred ? "历史推断" : null;
  row.workStatusWord = workStatusWord;
  row.roundCount = roundCount;
  row.activeRoundIndex = activeRoundIndex;
  row.queuedRoundCount = queuedRoundCount;
  row.roundBadgeText = roundBadgeText;
  row.followupQueueCount = queuedRoundCount;
  row.rounds = mappedRounds;
  row.replacesWorkId = replacesWorkId;
  row.replacedByWorkId = replacedByWorkId;
  row.lineageTags = lineageTags;
  row.waitingChildLabel = oNode.waitingChildLabel ?? row.waitingChildLabel;
  row.nativeParallelHidden = Boolean(
    oNode.nativeParallelHidden ?? row.nativeParallelHidden
  );
  row.hasExecutingRound = Boolean(execRound);
  row.executingRoundId = execRound ? execRound.taskId || execRound.roundId : null;
  row.isUnread = anyRoundUnread;

  const etaSourceTask =
    (execRound ? ownership.allTasksById.get(execRound.taskId) : undefined) ??
    oNode.task;
  const workEta = computeTaskEtaStatus(etaSourceTask, nowMs, undefined, {
    hasActiveChildren: hasActiveChildTask(
      etaSourceTask,
      oNode.children,
      ownership.allTasksById
    ),
  });
  row.etaSummaryText = workEta.etaSummaryText ?? row.etaSummaryText;

  let totalCostUsd = 0;
  let hasAnyRoundCost = false;
  let hasInProgressRound = false;
  for (const r of mappedRounds) {
    if (
      typeof r.usage?.costUsd === "number" &&
      Number.isFinite(r.usage.costUsd) &&
      r.usage.costUsd >= 0
    ) {
      totalCostUsd += r.usage.costUsd;
      hasAnyRoundCost = true;
    } else if (r.usage?.isInProgress) {
      hasInProgressRound = true;
    }
  }
  if (hasAnyRoundCost) {
    row.costSummaryText = formatUsdCost(totalCostUsd);
  } else if (
    typeof oNode.task.usage?.cost_usd === "number" &&
    Number.isFinite(oNode.task.usage.cost_usd) &&
    oNode.task.usage.cost_usd >= 0
  ) {
    row.costSummaryText = formatUsdCost(oNode.task.usage.cost_usd);
  } else if (hasInProgressRound) {
    row.costSummaryText = "进行中";
  }
}

function buildMonitorTaskRow(
  task: TaskRecord,
  context: {
    section: MonitorSection;
    cardGroupId: string | null;
    cardName: string;
    nowMs: number;
    unreadSet: ReadonlySet<string>;
    allTasksById: ReadonlyMap<string, TaskRecord>;
    ownership?: OwnershipModel;
    oNode?: OwnershipTaskNode;
    sessions?: Record<string, SessionRecord>;
    taskSectionById: ReadonlyMap<string, MonitorSection>;
    taskCardBucketById: ReadonlyMap<string, string>;
    hasChildren?: boolean;
    childCount?: number;
    rosterEntries?: readonly RosterEntry[];
    usageSnapshot?: UsageSnapshotResult | null;
    taskLastWriteMsById?: ReadonlyMap<string, number | null>;
  }
): MonitorTaskRowModel {
  const oNode = context.oNode ?? context.ownership?.nodesById.get(task.task_id);
  const effUnread =
    oNode && context.ownership
      ? Boolean(
          oNode.isUserOwned &&
            (context.unreadSet.has(task.task_id) ||
              (oNode.workId ? context.unreadSet.has(oNode.workId) : false) ||
              (oNode.rounds ?? []).some((r) =>
                context.unreadSet.has(r.round_id)
              ))
        )
      : context.unreadSet.has(task.task_id);
  const base = buildCardTaskRowModel(task, context.cardGroupId ?? "", context.nowMs, {
    isUnread: effUnread,
    hasChildren: context.hasChildren,
    hasActiveChildren: hasActiveChildTask(
      task,
      oNode?.children,
      context.allTasksById
    ),
    childCount: context.childCount,
    rosterEntries: context.rosterEntries,
    state: context.ownership?.sourceState,
  });
  if (oNode && context.ownership) {
    enrichTaskRowFromOwnership(
      base,
      oNode,
      context.ownership,
      context.nowMs,
      context.usageSnapshot
    );
  }
  const display = getMonitorTaskDisplay(
    task.status,
    task.sub_state,
    task.waiting_on
  );
  const cliLabel = getMonitorTaskCliLabel(task.cli);
  const nickname = cliLabel;
  const { elapsedMs, elapsedLabel, timeUnknown } = computeMonitorTaskTiming(
    task,
    context.nowMs
  );
  const elapsedText = timeUnknown
    ? "时间未知"
    : formatMonitorDurationCompact(elapsedMs);
  const lastEventIso =
    task.updated_at || task.ended_at || task.started_at || task.created_at || "";
  const lastEventText = formatMonitorLastEventTime(lastEventIso, context.nowMs);

  const pid =
    typeof task.parent_task_id === "string" && task.parent_task_id.trim()
      ? task.parent_task_id.trim()
      : null;
  const parentTask =
    pid && pid !== task.task_id ? context.allTasksById.get(pid) : undefined;
  const parentTitle = parentTask
    ? (parentTask.title || "").trim() || parentTask.task_id
    : null;
  let parentHintTitle: string | null = null;
  if (parentTask && parentTitle) {
    const parentSection = context.taskSectionById.get(parentTask.task_id);
    const parentBucket = context.taskCardBucketById.get(parentTask.task_id);
    const thisBucket = context.taskCardBucketById.get(task.task_id);
    if (
      parentSection !== context.section ||
      (context.section === "active" && parentBucket !== thisBucket)
    ) {
      parentHintTitle = parentTitle;
    }
  }

  const policyDeniedDeepLink = buildTaskPolicyDeniedDeepLink(
    task,
    context.allTasksById,
    context.sessions
  );
  const permissionWarning =
    base.permissionWarning ||
    (policyDeniedDeepLink ? "权限被策略拒绝" : null);
  const usage = buildTaskUsageDisplay(task, context.usageSnapshot);
  const lastWriteMs = context.taskLastWriteMsById?.get(task.task_id) ?? null;
  const eta = computeTaskEtaStatus(task, context.nowMs, lastWriteMs, {
    hasActiveChildren: hasActiveChildTask(
      task,
      oNode?.children,
      context.allTasksById
    ),
  });
  const overrunText = eta.isOverdue
    ? `+${formatCompactEtaDuration(eta.overrunMs / 1000)}`
    : null;
  const deadlineAt =
    typeof task.deadline_at === "string" && task.deadline_at.trim()
      ? task.deadline_at.trim()
      : null;

  const identityBits = [
    context.cardName,
    nickname.toLowerCase() === cliLabel.toLowerCase() ? null : nickname,
    cliLabel,
    base.model || null,
  ].filter(Boolean);
  const effStatus = getEffectiveTaskStatus(task);
  const statusDetail =
    base.isClaudeNote && effStatus === "waiting_user"
      ? `${display.label}（需手动复制给 claude）`
      : display.label;
  const tooltipParts: string[] = [
    base.roundBadgeText ? `${base.title}（${base.roundBadgeText}）` : base.title,
    identityBits.join(" · "),
    `${statusDetail} · ${elapsedLabel} ${elapsedText}`,
    base.waitingChildLabel ? base.waitingChildLabel : "",
    base.workInferred ? "历史推断（只读兼容聚合）" : "",
    eta.etaSummaryText ? eta.etaSummaryText : "",
    eta.isOverdue && overrunText ? `超时 ${overrunText}` : "",
    eta.suspectedStall ? "疑似停滞" : "",
    eta.extensionsCount > 0 ? `已延期 ${eta.extensionsCount} 次` : "",
    base.inboxHoverText ? base.inboxHoverText : "",
    permissionWarning ? `警告：${permissionWarning}` : "",
    lastEventText !== "—" ? `最近事件 ${lastEventText}` : "",
    parentTitle ? `父任务 ${parentTitle}` : "",
    task.error_reason ? `错误：${task.error_reason}` : "",
    task.last_message_excerpt ? task.last_message_excerpt : "",
    base.isUnread ? "未读" : "",
    ...(usage ? usage.tooltipLines : []),
  ].filter(Boolean);

  return {
    ...base,
    permissionWarning,
    section: context.section,
    cardGroupId: context.cardGroupId,
    cardName: context.cardName,
    nickname,
    cliLabel,
    iconKey: display.iconKey,
    statusLabel: display.label,
    statusText: display.label,
    statusTone: display.tone,
    elapsedMs,
    elapsedText,
    elapsedLabel,
    timeUnknown,
    lastEventIso,
    lastEventText,
    parentTitle,
    parentHintTitle,
    tooltip: tooltipParts.join("\n"),
    eventSignature: computeMonitorEventSignature(task),
    usage,
    policyDeniedDeepLink,
    etaSummaryText: eta.etaSummaryText,
    isOverdue: eta.isOverdue,
    overrunText,
    suspectedStall: eta.suspectedStall,
    deadlineAt,
    extensionsCount: eta.extensionsCount,
  };
}

function findCardNameForOwnership(
  cardId: string | null,
  cardNameById: ReadonlyMap<string, string>
): string {
  return (cardId ? cardNameById.get(cardId) : undefined) ?? "未归属";
}

function buildMonitorTaskNodeFromOwnership(
  oNode: OwnershipTaskNode,
  depth: number,
  isLastChild: boolean,
  ancestorHasNextSibling: boolean[],
  context: {
    nowMs: number;
    unreadSet: ReadonlySet<string>;
    ownership: OwnershipModel;
    sessions?: Record<string, SessionRecord>;
    cardNameById: ReadonlyMap<string, string>;
    taskSectionById: ReadonlyMap<string, MonitorSection>;
    taskCardBucketById: ReadonlyMap<string, string>;
    rosterEntries?: readonly RosterEntry[];
    persistedOverrides?: ReadonlyMap<string, boolean>;
    transientOverrides?: ReadonlyMap<string, boolean>;
    isCardDirectRoot?: boolean;
    sourceParentTitle?: string | null;
    usageSnapshot?: UsageSnapshotResult | null;
    taskLastWriteMsById?: ReadonlyMap<string, number | null>;
  }
): MonitorTaskTreeNode {
  const section = context.taskSectionById.get(oNode.taskId) ?? "active";
  const cardGroupId = oNode.ownerCardId;
  const cardName = findCardNameForOwnership(cardGroupId, context.cardNameById);
  const childAncestors =
    depth === 0 ? [] : [...ancestorHasNextSibling, !isLastChild];
  const childNodes = oNode.children.map((ch, idx) =>
    buildMonitorTaskNodeFromOwnership(
      ch,
      depth + 1,
      idx === oNode.children.length - 1,
      childAncestors,
      {
        ...context,
        isCardDirectRoot: false,
        sourceParentTitle: null,
      }
    )
  );
  const row = buildMonitorTaskRow(oNode.task, {
    section,
    cardGroupId,
    cardName,
    nowMs: context.nowMs,
    unreadSet: context.unreadSet,
    allTasksById: context.ownership.allTasksById,
    ownership: context.ownership,
    oNode,
    sessions: context.sessions,
    taskSectionById: context.taskSectionById,
    taskCardBucketById: context.taskCardBucketById,
    hasChildren: childNodes.length > 0,
    childCount: childNodes.length,
    rosterEntries: context.rosterEntries,
    usageSnapshot: context.usageSnapshot,
    taskLastWriteMsById: context.taskLastWriteMsById,
  });
  if (oNode.cycleDetected && oNode.brokenParentTaskId) {
    row.tooltip = `${row.tooltip}\n⚠ 检测到循环父任务引用，已断开：${oNode.brokenParentTaskId}`;
  }
  const nKey = taskTreeNodeKey(oNode.taskId);
  const isExpanded =
    childNodes.length > 0
      ? resolveTreeNodeExpanded(
          nKey,
          oNode.hasActiveInSubtree,
          false,
          context.persistedOverrides,
          context.transientOverrides
        )
      : false;
  const childActiveCounts = emptyActiveCounts();
  for (const ch of oNode.children) {
    addActiveCounts(childActiveCounts, ch.subtreeActiveCounts);
  }
  const descendantCountsPart = formatDescendantActiveSummary(childActiveCounts);
  const descendantChipText = formatDescendantActiveChip(
    childActiveCounts,
    row.statusLabel
  );
  const showBubbledUnreadDot =
    childNodes.length > 0 &&
    !isExpanded &&
    oNode.children.some((c) => c.hasUnreadInSubtree);

  return {
    row,
    depth,
    isLastChild,
    ancestorHasNextSibling,
    children: childNodes,
    nodeKey: nKey,
    isExpanded,
    hasActiveInSubtree: oNode.hasActiveInSubtree,
    hasFinishedInSubtree: oNode.hasFinishedInSubtree,
    subtreeActiveCounts: oNode.subtreeActiveCounts,
    descendantCountsPart,
    descendantChipText,
    descendantHasAttention: childActiveCounts.attention > 0,
    showBubbledUnreadDot,
    cycleDetected: oNode.cycleDetected,
    brokenParentTaskId: oNode.brokenParentTaskId,
    attachmentKind: oNode.attachmentKind,
    ownerSessionKey: oNode.ownerSessionKey,
    isCardDirectRoot: Boolean(context.isCardDirectRoot),
    sourceParentTitle: context.sourceParentTitle ?? null,
  };
}

function buildMonitorConversationNode(
  state: HubState,
  conv: OwnershipConversationGroup,
  context: {
    nowMs: number;
    unreadSet: ReadonlySet<string>;
    ownership: OwnershipModel;
    sessions?: Record<string, SessionRecord>;
    cardNameById: ReadonlyMap<string, string>;
    taskSectionById: ReadonlyMap<string, MonitorSection>;
    taskCardBucketById: ReadonlyMap<string, string>;
    rosterEntries?: readonly RosterEntry[];
    persistedOverrides?: ReadonlyMap<string, boolean>;
    transientOverrides?: ReadonlyMap<string, boolean>;
    finishedExpanded: boolean;
    usageSnapshot?: UsageSnapshotResult | null;
    taskLastWriteMsById?: ReadonlyMap<string, number | null>;
  }
): MonitorConversationNodeModel {
  const sess = conv.session ?? state.sessions[conv.sessionKey] ?? null;
  const boundTerm = sess?.term_id ? state.terminals[sess.term_id] ?? null : null;
  const pendingReopenTerm = sess
    ? resolveLivePendingReopenTerminal(state, sess)
    : null;
  const term =
    boundTerm && !boundTerm.closed ? boundTerm : pendingReopenTerm ?? boundTerm;
  const dummyRow = sess
    ? buildSessionCardMemberRow(sess, term, {
        isSelected: false,
        nowMs: context.nowMs,
        untrustedOverride: false,
        latestPrompt: null,
        tasks: state.tasks,
        pendingReopenTerm,
        isLiveLoaInteractive: isLiveLoaInteractiveSession(state, sess),
      })
    : null;
  const cli: CliKind = sess?.cli ?? "claude";
  const cliLabel = getMonitorTaskCliLabel(cli);
  const label = dummyRow?.label ?? conv.sessionKey;
  const ownStatusKind: CardMemberStatusKind = dummyRow?.statusKind ?? "closed";
  const ownStatusLabel = dummyRow?.statusText ?? "已关闭";
  const ownStatusTone = dummyRow?.statusTone ?? "muted";
  const ownStatusDetail = dummyRow?.statusDetail ?? ownStatusLabel;
  const ownShowBlueDot = Boolean(dummyRow?.showBlueDot);
  const isClosed = Boolean(dummyRow?.isDimmed ?? true);
  const lastEventIso = sess?.last_event_at || sess?.updated_at || "";
  const lastEventText = formatMonitorLastEventTime(lastEventIso, context.nowMs);
  let elapsedText = "";
  if (
    !isClosed &&
    (ownStatusKind === "running" || ownStatusKind === "waiting_for_approval")
  ) {
    const turnStartIso =
      ownStatusKind === "waiting_for_approval" && sess?.approval_since
        ? sess.approval_since
        : sess?.last_event_at || sess?.updated_at || sess?.created_at || "";
    const turnStartMs = parseMonitorIsoMs(turnStartIso);
    if (turnStartMs !== null && turnStartMs <= context.nowMs) {
      elapsedText = formatMonitorDurationCompact(
        Math.max(0, context.nowMs - turnStartMs)
      );
    }
  }

  const nodeKey = sessionTreeNodeKey(conv.sessionKey);
  const finNodeKey = finishedSessionNodeKey(conv.sessionKey);
  const activeTaskTree = conv.activeRootTasks.map((oNode, idx) =>
    buildMonitorTaskNodeFromOwnership(
      oNode,
      1,
      idx === conv.activeRootTasks.length - 1 && conv.finishedCount === 0,
      [],
      context
    )
  );
  const finishedTaskTree = conv.finishedEntries.map((entry, idx) =>
    buildMonitorTaskNodeFromOwnership(
      entry.node,
      2,
      idx === conv.finishedEntries.length - 1,
      [],
      {
        ...context,
        sourceParentTitle: entry.sourceParentTitle,
      }
    )
  );
  const hasChildren = activeTaskTree.length > 0 || conv.finishedCount > 0;
  const isExpanded = hasChildren
    ? resolveTreeNodeExpanded(
        nodeKey,
        conv.hasActiveDescendants,
        false,
        context.persistedOverrides,
        context.transientOverrides
      )
    : false;
  const finishedExpanded =
    conv.finishedCount > 0
      ? resolveTreeNodeExpanded(
          finNodeKey,
          false,
          true,
          context.persistedOverrides,
          context.transientOverrides,
          context.finishedExpanded
        )
      : false;
  const finishedShowBubbledUnread =
    conv.finishedCount > 0 && !finishedExpanded && conv.finishedUnreadCount > 0;
  const descendantCountsPart = formatDescendantActiveSummary(conv.activeCounts);
  const descendantChipText = formatDescendantActiveChip(
    conv.activeCounts,
    ownStatusLabel
  );
  const showBubbledUnreadDot =
    hasChildren && !isExpanded && conv.totalUnreadCount > 0;
  const tooltipParts = [
    label,
    `${cliLabel} · 会话 · ${ownStatusDetail}${elapsedText ? ` · 已用 ${elapsedText}` : ""}`,
    descendantCountsPart ? `后代任务：${descendantCountsPart}` : "",
    lastEventText !== "—" ? `最近事件 ${lastEventText}` : "",
  ].filter(Boolean);

  return {
    nodeKey,
    sessionKey: conv.sessionKey,
    cardId: conv.cardId,
    cli,
    cliLabel,
    label,
    ownStatusKind,
    ownStatusLabel,
    ownStatusTone,
    ownStatusDetail,
    ownShowBlueDot,
    hasMainUnseenReply: ownShowBlueDot,
    isClosed,
    elapsedText,
    lastEventIso,
    lastEventText,
    tooltip: tooltipParts.join("\n"),
    hasChildren,
    isExpanded,
    activeTaskTree,
    finishedTaskTree,
    finishedCount: conv.finishedCount,
    finishedFailedCount: conv.finishedFailedCount,
    finishedUnreadCount: conv.finishedUnreadCount,
    finishedNodeKey: finNodeKey,
    finishedExpanded,
    finishedShowBubbledUnread,
    descendantActiveCounts: conv.activeCounts,
    descendantCountsPart,
    descendantChipText,
    descendantHasAttention: conv.activeCounts.attention > 0,
    showBubbledUnreadDot,
    totalTaskCount: conv.totalTaskCount,
  };
}

function extractFilteredMonitorSubtree(
  oNode: OwnershipTaskNode,
  depth: number,
  isLastChild: boolean,
  ancestorHasNextSibling: boolean[],
  predicate: (n: OwnershipTaskNode) => boolean,
  context: {
    section: MonitorSection;
    nowMs: number;
    unreadSet: ReadonlySet<string>;
    ownership: OwnershipModel;
    sessions?: Record<string, SessionRecord>;
    cardNameById: ReadonlyMap<string, string>;
    taskSectionById: ReadonlyMap<string, MonitorSection>;
    taskCardBucketById: ReadonlyMap<string, string>;
    rosterEntries?: readonly RosterEntry[];
    usageSnapshot?: UsageSnapshotResult | null;
    taskLastWriteMsById?: ReadonlyMap<string, number | null>;
  },
  outRows: MonitorTaskRowModel[]
): MonitorTaskTreeNode[] {
  if (!predicate(oNode)) {
    const lifted: MonitorTaskTreeNode[] = [];
    for (const ch of oNode.children) {
      lifted.push(
        ...extractFilteredMonitorSubtree(
          ch,
          depth,
          isLastChild,
          ancestorHasNextSibling,
          predicate,
          context,
          outRows
        )
      );
    }
    return lifted;
  }
  const childAncestors =
    depth === 0 ? [] : [...ancestorHasNextSibling, !isLastChild];
  const rawChildren: MonitorTaskTreeNode[] = [];
  for (const ch of oNode.children) {
    rawChildren.push(
      ...extractFilteredMonitorSubtree(
        ch,
        depth + 1,
        false,
        childAncestors,
        predicate,
        context,
        outRows
      )
    );
  }
  for (let i = 0; i < rawChildren.length; i++) {
    rawChildren[i].isLastChild = i === rawChildren.length - 1;
  }
  const cardGroupId = oNode.ownerCardId;
  const cardName = oNode.isOwnerUnverified
    ? "归属待核对"
    : findCardNameForOwnership(cardGroupId, context.cardNameById);
  const row = buildMonitorTaskRow(oNode.task, {
    section: context.section,
    cardGroupId,
    cardName,
    nowMs: context.nowMs,
    unreadSet: context.unreadSet,
    allTasksById: context.ownership.allTasksById,
    ownership: context.ownership,
    oNode,
    sessions: context.sessions,
    taskSectionById: context.taskSectionById,
    taskCardBucketById: context.taskCardBucketById,
    hasChildren: rawChildren.length > 0,
    childCount: rawChildren.length,
    rosterEntries: context.rosterEntries,
    usageSnapshot: context.usageSnapshot,
    taskLastWriteMsById: context.taskLastWriteMsById,
  });
  outRows.push(row);
  return [
    {
      row,
      depth,
      isLastChild,
      ancestorHasNextSibling,
      children: rawChildren,
    },
  ];
}

export function buildMonitorViewModel(
  state: HubState,
  options?: {
    unreadTaskIds?: Iterable<string>;
    finishedExpanded?: boolean;
    nowMs?: number;
    rosterEntries?: readonly RosterEntry[];
    treeExpandOverrides?: ReadonlyMap<string, boolean>;
    transientExpandOverrides?: ReadonlyMap<string, boolean>;
    usageSnapshot?: UsageSnapshotResult | null;
    timelineWindowHours?: TimelineWindowHours;
    quotaCollapsed?: boolean;
    quotaRetainedOnError?: boolean;
    quotaErrorMessage?: string | null;
    taskLastWriteMsById?: ReadonlyMap<string, number | null>;
    ownership?: OwnershipModel;
  }
): MonitorViewModel {
  const nowMs = options?.nowMs ?? Date.now();
  const finishedExpanded = Boolean(options?.finishedExpanded);
  const unreadSet = new Set<string>(
    options?.unreadTaskIds !== undefined
      ? options.unreadTaskIds
      : state.unread_task_ids ?? []
  );

  const ownership =
    options?.ownership ?? buildOwnershipModel(state, { unreadTaskIds: unreadSet });

  const orderedCards = [...(state.cards ?? [])].sort(
    (a, b) => a.order - b.order
  );
  const cardNameById = new Map<string, string>();
  for (const card of orderedCards) {
    cardNameById.set(card.card_id, card.name);
  }

  const UNATTACHED_BUCKET = "__loa_monitor_unattached__";
  const effectiveNodes = Array.from(ownership.nodesById.values());
  const allTasks = effectiveNodes.map((n) => n.task);
  const taskSectionById = new Map<string, MonitorSection>();
  const taskCardBucketById = new Map<string, string>();

  for (const node of effectiveNodes) {
    const task = node.task;
    const sec = getMonitorTaskSection(task.status, task.sub_state);
    taskSectionById.set(task.task_id, sec);
    for (const r of node.rounds ?? []) {
      const rTid = (r.task_id || r.round_id).trim();
      if (!taskSectionById.has(rTid)) {
        taskSectionById.set(rTid, sec);
      }
    }
    const cid =
      node.ownerCardId && cardNameById.has(node.ownerCardId)
        ? node.ownerCardId
        : UNATTACHED_BUCKET;
    taskCardBucketById.set(task.task_id, cid);
  }

  // Quick strip: waiting_approval and waiting_user ONLY (regardless of owner)
  const attentionTasks = allTasks
    .filter((t) => taskSectionById.get(t.task_id) === "attention")
    .sort(compareAttentionTasks);

  const attentionRows: MonitorAttentionRowModel[] = attentionTasks.map(
    (task) => {
      const oNode = ownership.nodesById.get(task.task_id);
      const cardGroupId = oNode?.ownerCardId ?? null;
      const cardName = oNode?.isOwnerUnverified
        ? "归属待核对"
        : findCardNameForOwnership(cardGroupId, cardNameById);
      return buildMonitorTaskRow(task, {
        section: "attention",
        cardGroupId,
        cardName,
        nowMs,
        unreadSet,
        allTasksById: ownership.allTasksById,
        ownership,
        oNode,
        sessions: state.sessions,
        taskSectionById,
        taskCardBucketById,
        rosterEntries: options?.rosterEntries,
        usageSnapshot: options?.usageSnapshot,
        taskLastWriteMsById: options?.taskLastWriteMsById,
      });
    }
  );

  // Build cardGroups from ownership buckets
  const cardGroups: MonitorCardGroupModel[] = [];
  const treeCtx = {
    nowMs,
    unreadSet,
    ownership,
    sessions: state.sessions,
    cardNameById,
    taskSectionById,
    taskCardBucketById,
    rosterEntries: options?.rosterEntries,
    persistedOverrides: options?.treeExpandOverrides,
    transientOverrides: options?.transientExpandOverrides,
    finishedExpanded,
    usageSnapshot: options?.usageSnapshot,
    taskLastWriteMsById: options?.taskLastWriteMsById,
  };

  // Collect ALL live interactive main conversations (same eligibility as blue dot: isLiveLoaInteractiveSession)
  const liveSessionCardId = new Map<string, string>();
  const termMemberCardId = new Map<string, string>();
  for (const card of orderedCards) {
    for (const mKey of card.members ?? []) {
      if (mKey.startsWith("term:")) {
        termMemberCardId.set(mKey.slice(5), card.card_id);
      } else {
        liveSessionCardId.set(mKey, card.card_id);
      }
    }
  }
  const liveMainByCardId = new Map<string, SessionRecord[]>();
  const uncardedLiveMain: SessionRecord[] = [];
  const liveMainSessions = Object.values(state.sessions ?? {})
    .filter((s): s is SessionRecord => Boolean(s && isLiveLoaInteractiveSession(state, s)))
    .sort((a, b) => {
      const ta = String(a.last_event_at || a.updated_at || a.created_at || "");
      const tb = String(b.last_event_at || b.updated_at || b.created_at || "");
      if (ta !== tb) {
        return tb.localeCompare(ta);
      }
      return a.session_key.localeCompare(b.session_key);
    });
  for (const sess of liveMainSessions) {
    const term = sess.term_id ? state.terminals?.[sess.term_id] : undefined;
    const mappedCid =
      liveSessionCardId.get(sess.session_key) ??
      (sess.term_id ? termMemberCardId.get(sess.term_id) : undefined) ??
      (term?.card_id && cardNameById.has(term.card_id) ? term.card_id : undefined);
    if (mappedCid && cardNameById.has(mappedCid)) {
      const arr = liveMainByCardId.get(mappedCid) ?? [];
      arr.push(sess);
      liveMainByCardId.set(mappedCid, arr);
    } else {
      uncardedLiveMain.push(sess);
    }
  }

  const makeTasklessConvGroup = (
    sess: SessionRecord,
    cardId: string | null
  ): OwnershipConversationGroup => ({
    sessionKey: sess.session_key,
    session: sess,
    cardId,
    activeRootTasks: [],
    finishedEntries: [],
    activeCounts: {
      running: 0,
      queued: 0,
      waitingApproval: 0,
      waitingUser: 0,
      attention: 0,
      totalActive: 0,
    },
    hasActiveDescendants: false,
    hasFinishedDescendants: false,
    allFinished: false,
    unreadActiveCount: 0,
    finishedCount: 0,
    finishedFailedCount: 0,
    finishedUnreadCount: 0,
    totalUnreadCount: 0,
    totalTaskCount: 0,
  });

  for (const bucket of ownership.cardBuckets) {
    const extraLiveSessions = (liveMainByCardId.get(bucket.cardId) ?? []).filter(
      (s) => !bucket.conversations.some((c) => c.sessionKey === s.session_key)
    );
    if (bucket.totalTaskCount === 0 && extraLiveSessions.length === 0) {
      continue;
    }
    const allBucketConvs: OwnershipConversationGroup[] = [
      ...bucket.conversations,
      ...extraLiveSessions.map((s) => makeTasklessConvGroup(s, bucket.cardId)),
    ];
    const conversations = allBucketConvs.map((conv) =>
      buildMonitorConversationNode(state, conv, treeCtx)
    );
    const cardDirectActiveTree = bucket.cardDirectActiveRoots.map((oNode, idx) =>
      buildMonitorTaskNodeFromOwnership(
        oNode,
        0,
        idx === bucket.cardDirectActiveRoots.length - 1 &&
          bucket.cardDirectFinishedCount === 0,
        [],
        { ...treeCtx, isCardDirectRoot: true }
      )
    );
    const cardDirectFinishedTree = bucket.cardDirectFinishedEntries.map(
      (entry, idx) =>
        buildMonitorTaskNodeFromOwnership(
          entry.node,
          1,
          idx === bucket.cardDirectFinishedEntries.length - 1,
          [],
          { ...treeCtx, sourceParentTitle: entry.sourceParentTitle }
        )
    );
    const finNodeKey = finishedCardNodeKey(bucket.cardId);
    const cardDirectFinishedExpanded =
      bucket.cardDirectFinishedCount > 0
        ? resolveTreeNodeExpanded(
            finNodeKey,
            false,
            true,
            options?.treeExpandOverrides,
            options?.transientExpandOverrides,
            finishedExpanded
          )
        : false;
    const cardDirectFinishedShowBubbledUnread =
      bucket.cardDirectFinishedCount > 0 &&
      !cardDirectFinishedExpanded &&
      bucket.cardDirectFinishedUnreadCount > 0;

    let grpRunning = bucket.cardDirectActiveCounts.running;
    let grpQueued = bucket.cardDirectActiveCounts.queued;
    let grpAttention = bucket.cardDirectActiveCounts.attention;
    let grpFinished = bucket.cardDirectFinishedCount;
    for (const conv of conversations) {
      grpRunning += conv.descendantActiveCounts.running;
      grpQueued += conv.descendantActiveCounts.queued;
      grpAttention += conv.descendantActiveCounts.attention;
      grpFinished += conv.finishedCount;
    }

    cardGroups.push({
      groupKey: bucket.cardId,
      cardId: bucket.cardId,
      cardName: bucket.card.name,
      conversations,
      cardDirectActiveTree,
      cardDirectFinishedTree,
      cardDirectFinishedCount: bucket.cardDirectFinishedCount,
      cardDirectFinishedFailedCount: bucket.cardDirectFinishedFailedCount,
      cardDirectFinishedUnreadCount: bucket.cardDirectFinishedUnreadCount,
      cardDirectFinishedNodeKey: finNodeKey,
      cardDirectFinishedExpanded,
      cardDirectFinishedShowBubbledUnread,
      runningCount: grpRunning,
      queuedCount: grpQueued,
      attentionCount: grpAttention,
      finishedCount: grpFinished,
      totalCount:
        bucket.totalTaskCount > 0 ? bucket.totalTaskCount : conversations.length,
    });
  }

  const emittedUncardedKeys = new Set<string>();
  if (ownership.ungroupedBucket.totalTaskCount > 0) {
    const ug = ownership.ungroupedBucket;
    for (const c of ug.conversations) {
      emittedUncardedKeys.add(c.sessionKey);
    }
    const conversations = ug.conversations.map((conv) =>
      buildMonitorConversationNode(state, conv, treeCtx)
    );
    const directActiveTree = ug.directActiveRoots.map((oNode, idx) =>
      buildMonitorTaskNodeFromOwnership(
        oNode,
        0,
        idx === ug.directActiveRoots.length - 1 && ug.directFinishedCount === 0,
        [],
        { ...treeCtx, isCardDirectRoot: false }
      )
    );
    const directFinishedTree = ug.directFinishedEntries.map((entry, idx) =>
      buildMonitorTaskNodeFromOwnership(
        entry.node,
        1,
        idx === ug.directFinishedEntries.length - 1,
        [],
        { ...treeCtx, sourceParentTitle: entry.sourceParentTitle }
      )
    );
    const finNodeKey = finishedUngroupedNodeKey();
    const directFinishedExpanded =
      ug.directFinishedCount > 0
        ? resolveTreeNodeExpanded(
            finNodeKey,
            false,
            true,
            options?.treeExpandOverrides,
            options?.transientExpandOverrides,
            finishedExpanded
          )
        : false;
    const directFinishedShowBubbledUnread =
      ug.directFinishedCount > 0 &&
      !directFinishedExpanded &&
      ug.directFinishedUnreadCount > 0;
    const directCounts = sumActiveCountsInActiveRoots(ug.directActiveRoots);
    let grpRunning = directCounts.running;
    let grpQueued = directCounts.queued;
    let grpAttention = directCounts.attention;
    let grpFinished = ug.directFinishedCount;
    for (const conv of conversations) {
      grpRunning += conv.descendantActiveCounts.running;
      grpQueued += conv.descendantActiveCounts.queued;
      grpAttention += conv.descendantActiveCounts.attention;
      grpFinished += conv.finishedCount;
    }

    cardGroups.push({
      groupKey: "__unattached__",
      cardId: null,
      cardName: "未归属",
      conversations,
      cardDirectActiveTree: directActiveTree,
      cardDirectFinishedTree: directFinishedTree,
      cardDirectFinishedCount: ug.directFinishedCount,
      cardDirectFinishedFailedCount: ug.directFinishedFailedCount,
      cardDirectFinishedUnreadCount: ug.directFinishedUnreadCount,
      cardDirectFinishedNodeKey: finNodeKey,
      cardDirectFinishedExpanded: directFinishedExpanded,
      cardDirectFinishedShowBubbledUnread: directFinishedShowBubbledUnread,
      runningCount: grpRunning,
      queuedCount: grpQueued,
      attentionCount: grpAttention,
      finishedCount: grpFinished,
      totalCount: ug.totalTaskCount,
    });
  }

  const remainingUncardedLive = uncardedLiveMain.filter(
    (s) => !emittedUncardedKeys.has(s.session_key)
  );
  if (remainingUncardedLive.length > 0) {
    const uncardedConvs = remainingUncardedLive.map((s) =>
      buildMonitorConversationNode(state, makeTasklessConvGroup(s, null), treeCtx)
    );
    cardGroups.push({
      groupKey: "__uncarded__",
      cardId: null,
      cardName: "未归卡",
      conversations: uncardedConvs,
      cardDirectActiveTree: [],
      cardDirectFinishedTree: [],
      cardDirectFinishedCount: 0,
      cardDirectFinishedFailedCount: 0,
      cardDirectFinishedUnreadCount: 0,
      cardDirectFinishedNodeKey: "finished:uncarded",
      cardDirectFinishedExpanded: false,
      cardDirectFinishedShowBubbledUnread: false,
      runningCount: 0,
      queuedCount: 0,
      attentionCount: 0,
      finishedCount: 0,
      totalCount: uncardedConvs.length,
    });
  }

  const ovActiveRoots = ownership.ownerUnverifiedRoots ?? [];
  const ovFinishedEntries = ownership.ownerUnverifiedFinishedEntries ?? [];
  const ovCount = ownership.ownerUnverifiedTaskCount ?? 0;
  if (ovCount > 0) {
    const ovActiveTree = ovActiveRoots.map((oNode, idx) =>
      buildMonitorTaskNodeFromOwnership(
        oNode,
        0,
        idx === ovActiveRoots.length - 1 && ovFinishedEntries.length === 0,
        [],
        { ...treeCtx, isCardDirectRoot: false }
      )
    );
    const ovFinCount = collectUniqueTaskIdsInTrees(
      ovFinishedEntries.map((e) => e.node)
    ).size;
    const ovFinishedTree = ovFinishedEntries.map((entry, idx) =>
      buildMonitorTaskNodeFromOwnership(
        entry.node,
        1,
        idx === ovFinishedEntries.length - 1,
        [],
        { ...treeCtx, sourceParentTitle: entry.sourceParentTitle }
      )
    );
    const ovFinKey = "finished:owner_unverified";
    const ovFinExpanded =
      ovFinCount > 0
        ? resolveTreeNodeExpanded(
            ovFinKey,
            false,
            true,
            options?.treeExpandOverrides,
            options?.transientExpandOverrides,
            finishedExpanded
          )
        : false;
    const ovCounts = sumActiveCountsInActiveRoots(ovActiveRoots);
    cardGroups.push({
      groupKey: "__owner_unverified__",
      cardId: null,
      cardName: "归属待核对",
      isOwnerUnverifiedGroup: true,
      conversations: [],
      cardDirectActiveTree: ovActiveTree,
      cardDirectFinishedTree: ovFinishedTree,
      cardDirectFinishedCount: ovFinCount,
      cardDirectFinishedFailedCount: 0,
      cardDirectFinishedUnreadCount: 0,
      cardDirectFinishedNodeKey: ovFinKey,
      cardDirectFinishedExpanded: ovFinExpanded,
      cardDirectFinishedShowBubbledUnread: false,
      runningCount: ovCounts.running,
      queuedCount: ovCounts.queued,
      attentionCount: ovCounts.attention,
      finishedCount: ovFinCount,
      totalCount: ovCount,
    });
  }

  // Compatible runningGroups / finishedGroups derived from ownership buckets
  const runningGroups: MonitorRunningGroupModel[] = [];
  const collectRootsForBucket = (
    cardId: string | null
  ): OwnershipTaskNode[] => {
    const out: OwnershipTaskNode[] = [];
    for (const node of ownership.nodesById.values()) {
      if (!node.effectiveParentTaskId && node.ownerCardId === cardId) {
        out.push(node);
      }
    }
    out.sort((a, b) => compareTasksNewestFirst(a.task, b.task));
    return out;
  };

  const orderedBucketRefs: Array<{ cardId: string | null; cardName: string }> = [
    ...orderedCards.map((c) => ({ cardId: c.card_id, cardName: c.name })),
    { cardId: null, cardName: "未归属" },
  ];

  let runningCount = 0;
  let queuedCount = 0;
  for (const bref of orderedBucketRefs) {
    const topRoots = collectRootsForBucket(bref.cardId);
    const rows: MonitorTaskRowModel[] = [];
    const trees: MonitorTaskTreeNode[] = [];
    for (const r of topRoots) {
      trees.push(
        ...extractFilteredMonitorSubtree(
          r,
          0,
          false,
          [],
          (n) => taskSectionById.get(n.taskId) === "active",
          {
            section: "active",
            nowMs,
            unreadSet,
            ownership,
            sessions: state.sessions,
            cardNameById,
            taskSectionById,
            taskCardBucketById,
            rosterEntries: options?.rosterEntries,
            usageSnapshot: options?.usageSnapshot,
            taskLastWriteMsById: options?.taskLastWriteMsById,
          },
          rows
        )
      );
    }
    for (let i = 0; i < trees.length; i++) {
      trees[i].isLastChild = i === trees.length - 1;
    }
    if (rows.length === 0) {
      continue;
    }
    const groupRunning = rows.filter((r) => r.status === "running").length;
    const groupQueued = rows.filter((r) => r.status === "queued").length;
    runningCount += groupRunning;
    queuedCount += groupQueued;
    runningGroups.push({
      cardId: bref.cardId,
      cardName: bref.cardName,
      taskTree: trees,
      runningCount: groupRunning,
      queuedCount: groupQueued,
      totalCount: rows.length,
    });
  }

  const finishedTasks = allTasks
    .filter((t) => taskSectionById.get(t.task_id) === "finished")
    .sort(compareMonitorFinishedTasksNewestFirst);

  const finishedRows: MonitorTaskRowModel[] = finishedTasks.map((task) => {
    const oNode = ownership.nodesById.get(task.task_id);
    const cardGroupId = oNode?.ownerCardId ?? null;
    const cardName = oNode?.isOwnerUnverified
      ? "归属待核对"
      : findCardNameForOwnership(cardGroupId, cardNameById);
    return buildMonitorTaskRow(task, {
      section: "finished",
      cardGroupId,
      cardName,
      nowMs,
      unreadSet,
      allTasksById: ownership.allTasksById,
      ownership,
      oNode,
      sessions: state.sessions,
      taskSectionById,
      taskCardBucketById,
      rosterEntries: options?.rosterEntries,
      usageSnapshot: options?.usageSnapshot,
      taskLastWriteMsById: options?.taskLastWriteMsById,
    });
  });

  const finishedGroups: MonitorFinishedGroupModel[] = [];
  for (const bref of orderedBucketRefs) {
    const topRoots = collectRootsForBucket(bref.cardId);
    const rows: MonitorTaskRowModel[] = [];
    const trees: MonitorTaskTreeNode[] = [];
    for (const r of topRoots) {
      trees.push(
        ...extractFilteredMonitorSubtree(
          r,
          0,
          false,
          [],
          (n) => taskSectionById.get(n.taskId) === "finished",
          {
            section: "finished",
            nowMs,
            unreadSet,
            ownership,
            sessions: state.sessions,
            cardNameById,
            taskSectionById,
            taskCardBucketById,
            rosterEntries: options?.rosterEntries,
            usageSnapshot: options?.usageSnapshot,
            taskLastWriteMsById: options?.taskLastWriteMsById,
          },
          rows
        )
      );
    }
    trees.sort((a, b) =>
      compareMonitorFinishedTasksNewestFirst(
        ownership.allTasksById.get(a.row.taskId)!,
        ownership.allTasksById.get(b.row.taskId)!
      )
    );
    for (let i = 0; i < trees.length; i++) {
      trees[i].isLastChild = i === trees.length - 1;
    }
    if (rows.length === 0) {
      continue;
    }
    const failedCount = rows.filter((r) => r.status === "failed").length;
    const unreadCount = rows.filter((r) => r.isUnread).length;
    finishedGroups.push({
      cardId: bref.cardId,
      cardName: bref.cardName,
      taskTree: trees,
      taskCount: rows.length,
      failedCount,
      unreadCount,
      hasUnread: unreadCount > 0,
    });
  }

  const finishedCount = finishedRows.length;
  const finishedFailedCount = finishedRows.filter(
    (r) => r.status === "failed"
  ).length;
  const finishedUnreadCount = finishedRows.filter((r) => r.isUnread).length;
  const hasFinishedUnread = finishedUnreadCount > 0;
  const totalTaskCount = ownership.totalTaskCount;

  const timeline = buildMonitorTimelineViewModel(
    ownership,
    options?.timelineWindowHours ?? 6,
    nowMs,
    options?.usageSnapshot,
    options?.taskLastWriteMsById,
    state.sessions,
    state
  );
  const quota = buildMonitorQuotaViewModel(options?.usageSnapshot, nowMs, {
    collapsed: options?.quotaCollapsed,
    retainedOnError: options?.quotaRetainedOnError,
    errorMessage: options?.quotaErrorMessage,
  });

  const countedConvKeys = new Set<string>();
  let runningConversations = 0;
  for (const cg of cardGroups) {
    for (const cv of cg.conversations) {
      if (countedConvKeys.has(cv.sessionKey)) continue;
      countedConvKeys.add(cv.sessionKey);
      if (cv.ownStatusKind === "running") {
        runningConversations += 1;
      }
    }
  }
  const countedTaskIds = new Set<string>();
  let runningCommanders = 0;
  let runningWorkers = 0;
  let overdueCount = 0;
  const visitRunningBreakdownTree = (nodes: readonly MonitorTaskTreeNode[]): void => {
    for (const nd of nodes) {
      const r = nd.row;
      if (!countedTaskIds.has(r.taskId)) {
        countedTaskIds.add(r.taskId);
        if (r.status === "running") {
          const isCmd =
            r.role === "commander" ||
            nd.children.length > 0 ||
            Boolean(r.waitingChildLabel);
          if (isCmd) {
            runningCommanders += 1;
          } else {
            runningWorkers += 1;
          }
        }
        if (isActiveTaskStatus(r.status) && r.isOverdue) {
          overdueCount += 1;
        }
      }
      if (nd.children.length > 0) {
        visitRunningBreakdownTree(nd.children);
      }
    }
  };
  for (const rg of runningGroups) {
    visitRunningBreakdownTree(rg.taskTree);
  }
  const TERMINAL_RT = new Set([
    "finished",
    "stopped",
    "completed",
    "cancelled",
    "failed",
    "closed",
    "ended",
  ]);
  let runningRoundtables = 0;
  for (const rt of Object.values(state.roundtables ?? {})) {
    if (!rt) continue;
    const st = String(rt.status ?? "").trim().toLowerCase();
    if (!TERMINAL_RT.has(st) && !rt.ended_at) {
      runningRoundtables += 1;
    }
  }
  const runningBreakdown: RunningBreakdown = {
    conversations: runningConversations,
    commanders: runningCommanders,
    workers: runningWorkers,
    roundtables: runningRoundtables,
    overdue: overdueCount,
  };

  return {
    ownership,
    cardGroups,
    attentionRows,
    attentionCount: attentionRows.length,
    runningGroups,
    runningCount,
    queuedCount,
    runningBreakdown,
    finishedGroups,
    finishedRows,
    finishedCount,
    finishedFailedCount,
    finishedUnreadCount,
    finishedExpanded,
    hasFinishedUnread,
    totalTaskCount,
    timeline,
    quota,
  };
}

export interface SidebarTaskTreeNode extends CardTaskTreeNode {
  nodeKey: string;
  isExpanded: boolean;
  hasActiveInSubtree: boolean;
  subtreeActiveCounts: OwnershipActiveCounts;
  descendantCountsPart: string;
  descendantChipText: string;
  descendantHasAttention: boolean;
  showBubbledUnreadDot: boolean;
  cycleDetected: boolean;
  brokenParentTaskId: string | null;
  attachmentKind: OwnershipAttachmentKind;
  ownerSessionKey: string | null;
  isCardDirectRoot: boolean;
  sourceParentTitle: string | null;
  children: SidebarTaskTreeNode[];
}

export interface SidebarConversationNodeModel {
  nodeKey: string;
  memberRow: CardMemberRowModel;
  sessionKey: string | null;
  cardId: string | null;
  hasTasks: boolean;
  hasChildren: boolean;
  isExpanded: boolean;
  activeTaskTree: SidebarTaskTreeNode[];
  finishedTaskTree: SidebarTaskTreeNode[];
  finishedCount: number;
  finishedFailedCount: number;
  finishedUnreadCount: number;
  finishedNodeKey: string;
  finishedExpanded: boolean;
  finishedShowBubbledUnread: boolean;
  descendantActiveCounts: OwnershipActiveCounts;
  descendantCountsPart: string;
  descendantChipText: string;
  descendantHasAttention: boolean;
  ownStatusText: string;
  showBubbledUnreadDot: boolean;
  totalTaskCount: number;
}

export interface CardPendingBatchModel {
  batchId: string;
  revision: number;
  location: "batches" | "pending_receipts";
  targetKey: string;
  targetLabel: string;
  targetCli: CliKind;
  targetBackend: TerminalBackendKind;
  targetCardId: string;
  targetClosed: boolean;
  reopenPending: boolean;
  closedPendingNotice: string | null;
  needsReconfirm: boolean;
  policyBlockedReason: string | null;
  policyBlockedEffect: string | null;
  nextStepText: string | null;
  goButtonLabel: string;
  attachedTurn: number | null;
  attachedReceiptText: string | null;
  status: BatchItemStatus;
  statusChipText: string;
  statusChipTone: "staged" | "verifying" | "attached" | "warning";
  combinedBudgetText: string;
  items: CardPendingItemModel[];
  canModify: boolean;
  canViewReceipt: boolean;
  canReverify: boolean;
  canDismiss: boolean;
}

export interface CardViewModel {
  cardId: string;
  name: string;
  note: string;
  order: number;
  collapsed: boolean;
  collapsedSummary: string;
  isFirst: boolean;
  isLast: boolean;
  members: CardMemberRowModel[];
  conversationNodes: SidebarConversationNodeModel[];
  cardDirectActiveTree: SidebarTaskTreeNode[];
  cardDirectFinishedTree: SidebarTaskTreeNode[];
  cardDirectFinishedCount: number;
  cardDirectFinishedFailedCount: number;
  cardDirectFinishedUnreadCount: number;
  cardDirectFinishedNodeKey: string;
  cardDirectFinishedExpanded: boolean;
  cardDirectFinishedShowBubbledUnread: boolean;
  pendingBatches: CardPendingBatchModel[];
  recentHandoffs: SidebarHistoryRow[];
  tasks: CardTaskRowModel[];
  recentTasks: CardTaskRowModel[];
  olderCompletedTasks: CardTaskRowModel[];
  taskTree: CardTaskTreeNode[];
  olderTaskTree: CardTaskTreeNode[];
  topTaskTree: CardTaskTreeNode[];
  finishedTaskTree: CardTaskTreeNode[];
  finishedTaskCount: number;
  finishedUnreadCount: number;
  hasFinishedUnread: boolean;
  unreadTaskCount: number;
  hasUnreadTasks: boolean;
  defaultCwd: string;
}

export interface CardSidebarViewModel {
  paused: boolean;
  activeTargetKey: string | null;
  pending: PendingSummary;
  ownership: OwnershipModel;
  cards: CardViewModel[];
  ungroupedConversations: SidebarConversationNodeModel[];
  ungroupedDirectActiveTree: SidebarTaskTreeNode[];
  ungroupedDirectFinishedTree: SidebarTaskTreeNode[];
  ungroupedFinishedCount: number;
  ungroupedFinishedFailedCount: number;
  ungroupedFinishedUnreadCount: number;
  ungroupedFinishedNodeKey: string;
  ungroupedFinishedExpanded: boolean;
  ungroupedFinishedShowBubbledUnread: boolean;
  hasUngroupedTasks: boolean;
  ownerUnverifiedActiveTree: SidebarTaskTreeNode[];
  ownerUnverifiedFinishedTree: SidebarTaskTreeNode[];
  ownerUnverifiedFinishedCount: number;
  ownerUnverifiedFinishedNodeKey: string;
  ownerUnverifiedFinishedExpanded: boolean;
  hasOwnerUnverifiedTasks: boolean;
}

function buildPendingTerminalRow(
  term: TerminalRecord,
  memberKey: string,
  options: {
    isSelected: boolean;
    untrustedOverride: boolean;
  }
): CardMemberRowModel {
  const isUntrustedCodex =
    term.cli === "codex" && options.untrustedOverride;
  return {
    memberKey,
    rowType: "pending_terminal",
    sessionKey: null,
    termId: term.term_id,
    cli: term.cli,
    visual: getCliVisual(term.cli),
    label: term.label || term.term_id,
    note: "",
    turnCount: null,
    turnCountText: "",
    statusKind: isUntrustedCodex ? "hook_untrusted" : "pending_first_turn",
    statusText: isUntrustedCodex ? "钩子未信任" : "等首问",
    statusDetail: isUntrustedCodex
      ? "钩子未信任 · 在这个终端运行 /hooks"
      : "已开独立窗口 · 等待第一轮提交后自动记入卡片",
    statusTone: isUntrustedCodex ? "warning" : "info",
    showBlueDot: false,
    isDimmed: false,
    isSelected: options.isSelected,
    canSend: false,
    canReopen: false,
    canLocate: false,
    canOpenTerminal: true,
    reopenNotices: [],
    latestPromptFull: "",
    latestPromptPreview: "在终端发出第一问后自动关联",
    promptAgeText: "",
    line2Tooltip: "等待第一轮提交后自动关联",
    distinctShortId: null,
    hoverTooltip: `${term.label || term.term_id} · 等待第一轮提交后自动关联`,
  };
}

function buildSessionCardMemberRow(
  sess: SessionRecord,
  term: TerminalRecord | null,
  options: {
    isSelected: boolean;
    nowMs: number;
    untrustedOverride: boolean;
    latestPrompt: LatestUserPromptInfo | null;
    transcriptMtimeMs?: number | null;
    distinctShortId?: string | null;
    tasks?: Record<string, TaskRecord> | null;
    pendingReopenTerm?: TerminalRecord | null;
    isLiveLoaInteractive?: boolean;
    quickSend?: QuickSendRowModel | null;
  }
): CardMemberRowModel {
  const { isSelected, nowMs, untrustedOverride, latestPrompt, distinctShortId } = options;
  const pendingReopenTerm = options.pendingReopenTerm ?? null;
  const hasLivePendingReopen = Boolean(
    pendingReopenTerm &&
      !pendingReopenTerm.closed &&
      pendingReopenTerm.created_by_hub &&
      pendingReopenTerm.binding_state === "pending_reopen" &&
      pendingReopenTerm.reopen_state === "pending" &&
      pendingReopenTerm.expected_session_key === sess.session_key
  );
  const isClosed = Boolean(
    !hasLivePendingReopen &&
      (sess.closed || sess.status === "closed" || term?.closed)
  );
  const isUnbound =
    !isClosed &&
    !hasLivePendingReopen &&
    (sess.binding_state === "unbound" || !sess.term_id || !term || term.closed);

  let statusKind: CardMemberStatusKind;
  let statusText: string;
  let statusDetail: string;
  let statusTone: CardMemberRowModel["statusTone"];
  let showBlueDot = false;
  let isDimmed = false;
  let canReopen = false;
  let canLocate = false;
  let canOpenTerminal = false;

  const allowBlueDot =
    options.isLiveLoaInteractive !== undefined
      ? options.isLiveLoaInteractive
      : !isUnbound && !sess.task_id && !sess.parent_session_key;

  if (isClosed) {
    statusKind = "closed";
    statusText = "终端已关";
    statusDetail =
      sess.reopen_status === "pending"
        ? "正在打开恢复窗口，双击切换到该窗口"
        : "终端已关闭 · 双击恢复原对话，或直接一键待附只读引用";
    statusTone = "muted";
    isDimmed = true;
    canReopen = true;
  } else if (untrustedOverride || sess.status === "hook_untrusted") {
    statusKind = "hook_untrusted";
    statusText = "钩子未信任";
    statusDetail = "钩子未信任 · 在这个终端运行 /hooks";
    statusTone = "warning";
    canLocate = isUnbound;
    canOpenTerminal = !isUnbound;
  } else if (
    sess.cli !== "agy" &&
    (sess.approval_pending || sess.status === "waiting_for_approval")
  ) {
    const elapsed = formatElapsedCn(sess.approval_since, nowMs);
    statusKind = "waiting_for_approval";
    statusText = "待审批";
    statusDetail = elapsed
      ? `待审批 · ${elapsed}${sess.approval_summary ? ` (${sess.approval_summary})` : ""}`
      : sess.approval_summary || "待审批";
    statusTone = "warning";
    canLocate = isUnbound;
    canOpenTerminal = !isUnbound;
  } else if (allowBlueDot && (sess.unseen_reply || sess.status === "your_turn")) {
    statusKind = "your_turn";
    statusText = "等你回复";
    statusDetail = "等你回复 · 回复完未看";
    statusTone = "info";
    showBlueDot = true;
    canLocate = false;
    canOpenTerminal = true;
  } else if (isUnbound) {
    statusKind = "unbound";
    statusText = "未定位";
    statusDetail =
      sess.cli === "codex"
        ? "未定位 · 自开 codex 需双击手动定位终端"
        : "未定位 · 双击选择所在终端";
    statusTone = "warning";
    canLocate = true;
  } else if (sess.status === "running") {
    const livenessMs = computeRunningLivenessMs(
      sess.last_event_at,
      options.transcriptMtimeMs
    );
    const elapsedMs = Number.isNaN(livenessMs)
      ? Infinity
      : Math.max(0, nowMs - livenessMs);
    if (elapsedMs >= SILENCE_UNKNOWN_THRESHOLD_MS) {
      const mins = Number.isFinite(elapsedMs)
        ? Math.max(5, Math.floor(elapsedMs / 60000))
        : 5;
      statusKind = "unknown";
      statusText = "状态未知";
      statusDetail = `状态未知 · ${mins} 分钟无事件`;
      statusTone = "warning";
    } else if (sess.cli === "agy") {
      const ago = formatElapsedMsCn(livenessMs, nowMs);
      statusKind = "running";
      statusText = "运行中";
      statusDetail = ago
        ? `运行中 · 审批未知 · 最近事件 ${ago}前`
        : "运行中 · 审批未知";
      statusTone = "normal";
    } else {
      const turnNum = Math.max(
        1,
        sess.active_turn_number ?? sess.turn_count ?? 1
      );
      statusKind = "running";
      statusText = "运行中";
      statusDetail = `运行中 · 第 ${turnNum} 轮`;
      statusTone = "normal";
    }
    canOpenTerminal = true;
  } else if (sess.status === "unknown") {
    const lastTs = sess.last_event_at ? Date.parse(sess.last_event_at) : NaN;
    const mins = Number.isNaN(lastTs)
      ? 5
      : Math.max(1, Math.floor(Math.max(0, nowMs - lastTs) / 60000));
    statusKind = "unknown";
    statusText = "状态未知";
    statusDetail = `状态未知 · ${mins} 分钟无事件`;
    statusTone = "warning";
    canOpenTerminal = true;
  } else {
    statusKind = "idle";
    statusText = "空闲";
    statusDetail = "空闲";
    statusTone = "muted";
    canOpenTerminal = true;
  }

  const reopenNotices: string[] = [];
  if (sess.reopen_notice) {
    reopenNotices.push(sess.reopen_notice);
  }
  if (sess.last_unattached_notice) {
    reopenNotices.push(sess.last_unattached_notice);
  }

  const turnCount = Math.max(0, sess.turn_count || 0);
  const turnCountText = `${turnCount} 轮`;
  const latestPromptFull = latestPrompt?.fullText ?? "";
  const latestPromptPreview = latestPrompt?.previewText
    ? latestPrompt.previewText
    : turnCount > 0
    ? "暂无提问记录"
    : "等待首次提问";
  const promptAgeText = formatPromptAgeCn(
    latestPrompt?.timestamp ?? sess.last_event_at ?? sess.updated_at,
    nowMs
  );
  const quotedPrompt = latestPromptFull ? `“${latestPromptFull}”` : latestPromptPreview;
  const line2Tooltip = [turnCountText, quotedPrompt, promptAgeText]
    .filter(Boolean)
    .join(" · ");
  const displayLabel = resolveSessionDisplayLabel(sess, options.tasks);
  const nameWithShortId = distinctShortId
    ? `${displayLabel} (${distinctShortId})`
    : displayLabel;
  const hoverTooltip = [nameWithShortId, quotedPrompt, promptAgeText]
    .filter(Boolean)
    .join(" · ");

  return {
    memberKey: sess.session_key,
    rowType: "session",
    sessionKey: sess.session_key,
    termId: hasLivePendingReopen
      ? pendingReopenTerm!.term_id
      : sess.term_id,
    cli: sess.cli,
    visual: getCliVisual(sess.cli),
    label: displayLabel,
    note: typeof sess.note === "string" ? sess.note : "",
    turnCount,
    turnCountText,
    statusKind,
    statusText,
    statusDetail,
    statusTone,
    showBlueDot,
    isDimmed,
    isSelected,
    canSend: turnCount > 0,
    canReopen,
    canLocate,
    canOpenTerminal,
    isPendingReopen: hasLivePendingReopen,
    quickSend: options.quickSend ?? null,
    reopenNotices,
    latestPromptFull,
    latestPromptPreview,
    promptAgeText,
    line2Tooltip,
    distinctShortId: distinctShortId ?? null,
    hoverTooltip,
  };
}

function buildSidebarTaskNodeFromOwnership(
  oNode: OwnershipTaskNode,
  cardIdForRow: string,
  depth: number,
  isLastChild: boolean,
  ancestorHasNextSibling: boolean[],
  context: {
    nowMs: number;
    unreadSet: ReadonlySet<string>;
    ownership?: OwnershipModel;
    usageSnapshot?: UsageSnapshotResult | null;
    rosterEntries?: readonly RosterEntry[];
    persistedOverrides?: ReadonlyMap<string, boolean>;
    transientOverrides?: ReadonlyMap<string, boolean>;
    isCardDirectRoot?: boolean;
    sourceParentTitle?: string | null;
  }
): SidebarTaskTreeNode {
  const childAncestors =
    depth === 0 ? [] : [...ancestorHasNextSibling, !isLastChild];
  const children = oNode.children.map((ch, idx) =>
    buildSidebarTaskNodeFromOwnership(
      ch,
      cardIdForRow,
      depth + 1,
      idx === oNode.children.length - 1,
      childAncestors,
      {
        ...context,
        isCardDirectRoot: false,
        sourceParentTitle: null,
      }
    )
  );
  const effUnread =
    oNode.isUserOwned
      ? Boolean(
          context.unreadSet.has(oNode.taskId) ||
            (oNode.workId ? context.unreadSet.has(oNode.workId) : false) ||
            (oNode.rounds ?? []).some((r) => context.unreadSet.has(r.round_id))
        )
      : false;
  const row = buildCardTaskRowModel(
    oNode.task,
    cardIdForRow,
    context.nowMs,
    {
      isUnread: effUnread,
      hasChildren: children.length > 0,
      childCount: children.length,
      rosterEntries: context.rosterEntries,
      state: context.ownership?.sourceState,
    }
  );
  if (context.ownership) {
    enrichTaskRowFromOwnership(
      row,
      oNode,
      context.ownership,
      context.nowMs,
      context.usageSnapshot
    );
  }
  if (oNode.cycleDetected && oNode.brokenParentTaskId) {
    row.tooltip = `${row.tooltip}\n⚠ 检测到循环父任务引用，已断开：${oNode.brokenParentTaskId}`;
  }
  const nKey = taskTreeNodeKey(oNode.taskId);
  const isExpanded =
    children.length > 0
      ? resolveTreeNodeExpanded(
          nKey,
          oNode.hasActiveInSubtree,
          false,
          context.persistedOverrides,
          context.transientOverrides
        )
      : false;
  const childActiveCounts = emptyActiveCounts();
  for (const ch of oNode.children) {
    addActiveCounts(childActiveCounts, ch.subtreeActiveCounts);
  }
  const descendantCountsPart = formatDescendantActiveSummary(childActiveCounts);
  const descendantChipText = formatDescendantActiveChip(
    childActiveCounts,
    row.statusText
  );
  const showBubbledUnreadDot =
    children.length > 0 &&
    !isExpanded &&
    oNode.children.some((c) => c.hasUnreadInSubtree);

  return {
    row,
    depth,
    isLastChild,
    ancestorHasNextSibling,
    children,
    nodeKey: nKey,
    isExpanded,
    hasActiveInSubtree: oNode.hasActiveInSubtree,
    subtreeActiveCounts: oNode.subtreeActiveCounts,
    descendantCountsPart,
    descendantChipText,
    descendantHasAttention: childActiveCounts.attention > 0,
    showBubbledUnreadDot,
    cycleDetected: oNode.cycleDetected,
    brokenParentTaskId: oNode.brokenParentTaskId,
    attachmentKind: oNode.attachmentKind,
    ownerSessionKey: oNode.ownerSessionKey,
    isCardDirectRoot: Boolean(context.isCardDirectRoot),
    sourceParentTitle: context.sourceParentTitle ?? null,
  };
}

function buildSidebarConversationNodeModel(
  memberRow: CardMemberRowModel,
  conv: OwnershipConversationGroup | null,
  cardId: string | null,
  context: {
    nowMs: number;
    unreadSet: ReadonlySet<string>;
    rosterEntries?: readonly RosterEntry[];
    persistedOverrides?: ReadonlyMap<string, boolean>;
    transientOverrides?: ReadonlyMap<string, boolean>;
    forceExpandAllFinished?: boolean;
  }
): SidebarConversationNodeModel {
  const sessionKey = memberRow.sessionKey;
  const nodeKey = sessionKey
    ? sessionTreeNodeKey(sessionKey)
    : `member:${memberRow.memberKey}`;
  const finNodeKey = sessionKey
    ? finishedSessionNodeKey(sessionKey)
    : `finished:member:${memberRow.memberKey}`;
  if (!conv) {
    return {
      nodeKey,
      memberRow,
      sessionKey,
      cardId,
      hasTasks: false,
      hasChildren: false,
      isExpanded: false,
      activeTaskTree: [],
      finishedTaskTree: [],
      finishedCount: 0,
      finishedFailedCount: 0,
      finishedUnreadCount: 0,
      finishedNodeKey: finNodeKey,
      finishedExpanded: false,
      finishedShowBubbledUnread: false,
      descendantActiveCounts: emptyActiveCounts(),
      descendantCountsPart: "",
      descendantChipText: "",
      descendantHasAttention: false,
      ownStatusText: memberRow.statusText,
      showBubbledUnreadDot: false,
      totalTaskCount: 0,
    };
  }
  const cardIdForRow = cardId ?? "";
  const activeTaskTree = conv.activeRootTasks.map((oNode, idx) =>
    buildSidebarTaskNodeFromOwnership(
      oNode,
      cardIdForRow,
      1,
      idx === conv.activeRootTasks.length - 1 && conv.finishedCount === 0,
      [],
      context
    )
  );
  const finishedTaskTree = conv.finishedEntries.map((entry, idx) =>
    buildSidebarTaskNodeFromOwnership(
      entry.node,
      cardIdForRow,
      2,
      idx === conv.finishedEntries.length - 1,
      [],
      {
        ...context,
        sourceParentTitle: entry.sourceParentTitle,
      }
    )
  );
  const hasChildren = activeTaskTree.length > 0 || conv.finishedCount > 0;
  const isExpanded = hasChildren
    ? resolveTreeNodeExpanded(
        nodeKey,
        conv.hasActiveDescendants,
        false,
        context.persistedOverrides,
        context.transientOverrides
      )
    : false;
  const finishedExpanded =
    conv.finishedCount > 0
      ? resolveTreeNodeExpanded(
          finNodeKey,
          false,
          true,
          context.persistedOverrides,
          context.transientOverrides,
          context.forceExpandAllFinished
        )
      : false;
  const finishedShowBubbledUnread =
    conv.finishedCount > 0 && !finishedExpanded && conv.finishedUnreadCount > 0;
  const descendantCountsPart = formatDescendantActiveSummary(conv.activeCounts);
  const descendantChipText = formatDescendantActiveChip(
    conv.activeCounts,
    memberRow.statusText
  );
  const showBubbledUnreadDot =
    hasChildren && !isExpanded && conv.totalUnreadCount > 0;

  return {
    nodeKey,
    memberRow,
    sessionKey,
    cardId,
    hasTasks: conv.totalTaskCount > 0,
    hasChildren,
    isExpanded,
    activeTaskTree,
    finishedTaskTree,
    finishedCount: conv.finishedCount,
    finishedFailedCount: conv.finishedFailedCount,
    finishedUnreadCount: conv.finishedUnreadCount,
    finishedNodeKey: finNodeKey,
    finishedExpanded,
    finishedShowBubbledUnread,
    descendantActiveCounts: conv.activeCounts,
    descendantCountsPart,
    descendantChipText,
    descendantHasAttention: conv.activeCounts.attention > 0,
    ownStatusText: memberRow.statusText,
    showBubbledUnreadDot,
    totalTaskCount: conv.totalTaskCount,
  };
}

function flattenSidebarTaskRows(
  nodes: readonly SidebarTaskTreeNode[],
  out: CardTaskRowModel[] = [],
  seenIds: Set<string> = new Set<string>()
): CardTaskRowModel[] {
  const walk = (n: SidebarTaskTreeNode): void => {
    if (!seenIds.has(n.row.taskId)) {
      seenIds.add(n.row.taskId);
      out.push(n.row);
    }
    for (const c of n.children) {
      walk(c);
    }
  };
  for (const r of nodes) {
    walk(r);
  }
  return out;
}

export function buildCardSidebarViewModel(
  state: HubState,
  options?: {
    activeTargetKey?: string | null;
    nowMs?: number;
    untrustedSessions?: Record<string, boolean>;
    unreadTaskIds?: ReadonlySet<string> | readonly string[];
    fallbackCwd?: string;
    rosterEntries?: readonly RosterEntry[];
    usageSnapshot?: UsageSnapshotResult | null;
    treeExpandOverrides?: ReadonlyMap<string, boolean>;
    transientExpandOverrides?: ReadonlyMap<string, boolean>;
    forceExpandAllFinished?: boolean;
    pinnedQuickSendTargets?: Readonly<Record<string, string>> | null;
    readLatestPrompt?: (
      cli: CliKind,
      transcriptPath: string | null | undefined
    ) => LatestUserPromptInfo | null;
    readTranscriptMtimeMs?: (
      cli: CliKind,
      transcriptPath: string | null | undefined
    ) => number | null;
  }
): CardSidebarViewModel {
  const nowMs = options?.nowMs ?? Date.now();
  const pending = computePendingSummary(state, nowMs);
  const activeTargetKey = options?.activeTargetKey ?? null;
  const orderedCards = [...(state.cards ?? [])].sort((a, b) => a.order - b.order);
  const shortIdBySessionKey = computeSessionShortIdsByKey(
    state.sessions,
    state.tasks
  );
  const unreadSet =
    options?.unreadTaskIds !== undefined
      ? options.unreadTaskIds instanceof Set
        ? options.unreadTaskIds
        : new Set<string>(options.unreadTaskIds)
      : new Set<string>(state.unread_task_ids ?? []);
  const ownership = buildOwnershipModel(state, { unreadTaskIds: unreadSet });

  const cardByMember = new Map<string, CardRecord>();
  for (const card of orderedCards) {
    for (const member of card.members) {
      cardByMember.set(member, card);
    }
  }

  const allPendingBatches: Array<{
    batch: BatchRecord;
    location: "batches" | "pending_receipts";
  }> = [];
  const seenBatchIds = new Set<string>();
  for (const batch of Object.values(state.batches)) {
    if (
      !batch ||
      !batch.items ||
      batch.items.length === 0 ||
      seenBatchIds.has(batch.batch_id)
    ) {
      continue;
    }
    if (
      batch.status === "staged" ||
      batch.status === "verifying" ||
      batch.status === "unconfirmed" ||
      batch.status === "interrupted" ||
      batch.status === "attached"
    ) {
      seenBatchIds.add(batch.batch_id);
      allPendingBatches.push({ batch, location: "batches" });
    }
  }
  for (const batch of Object.values(state.pending_receipts)) {
    if (
      !batch ||
      !batch.items ||
      batch.items.length === 0 ||
      seenBatchIds.has(batch.batch_id)
    ) {
      continue;
    }
    if (
      batch.status === "staged" ||
      batch.status === "verifying" ||
      batch.status === "unconfirmed" ||
      batch.status === "interrupted" ||
      batch.status === "attached"
    ) {
      seenBatchIds.add(batch.batch_id);
      allPendingBatches.push({ batch, location: "pending_receipts" });
    }
  }

  const buildMemberRow = (
    sessObj: SessionRecord,
    termObj: TerminalRecord | null,
    ownerCard?: CardRecord | null
  ): CardMemberRowModel => {
    const pendingReopenTerm = resolveLivePendingReopenTerminal(state, sessObj);
    const effectiveTerm =
      termObj && !termObj.closed ? termObj : pendingReopenTerm ?? termObj;
    const isRunningLive =
      !sessObj.closed &&
      sessObj.status === "running" &&
      !effectiveTerm?.closed;
    const transcriptMtimeMs = isRunningLive
      ? options?.readTranscriptMtimeMs?.(
          sessObj.cli,
          sessObj.transcript_path
        ) ?? null
      : null;
    const quickSend = ownerCard
      ? buildQuickSendRowModel(
          state,
          ownerCard,
          sessObj,
          options?.pinnedQuickSendTargets
        )
      : null;
    return buildSessionCardMemberRow(sessObj, effectiveTerm, {
      isSelected: sessObj.session_key === activeTargetKey,
      nowMs,
      untrustedOverride: Boolean(
        options?.untrustedSessions?.[sessObj.session_key]
      ),
      latestPrompt:
        options?.readLatestPrompt?.(sessObj.cli, sessObj.transcript_path) ?? null,
      transcriptMtimeMs,
      distinctShortId: shortIdBySessionKey.get(sessObj.session_key) ?? null,
      tasks: state.tasks,
      pendingReopenTerm,
      isLiveLoaInteractive: isLiveLoaInteractiveSession(state, sessObj),
      quickSend,
    });
  };

  const treeNodeCtx = {
    nowMs,
    unreadSet,
    ownership,
    usageSnapshot: options?.usageSnapshot,
    rosterEntries: options?.rosterEntries,
    persistedOverrides: options?.treeExpandOverrides,
    transientOverrides: options?.transientExpandOverrides,
    forceExpandAllFinished: Boolean(options?.forceExpandAllFinished),
  };

  const cards: CardViewModel[] = orderedCards.map((card, cardIdx) => {
    const memberSet = new Set<string>(card.members);
    const members: CardMemberRowModel[] = [];

    for (const memberKey of card.members) {
      if (memberKey.startsWith("term:")) {
        const tid = memberKey.slice(5);
        const term = state.terminals[tid];
        if (!term) {
          continue;
        }
        if (term.session_key && state.sessions[term.session_key]) {
          const boundSess = state.sessions[term.session_key];
          memberSet.add(boundSess.session_key);
          members.push(buildMemberRow(boundSess, term, card));
          continue;
        }
        if (term.closed) {
          continue;
        }
        members.push(
          buildPendingTerminalRow(term, memberKey, {
            isSelected: memberKey === activeTargetKey,
            untrustedOverride: Boolean(options?.untrustedSessions?.[memberKey]),
          })
        );
        continue;
      }

      const sess = state.sessions[memberKey];
      if (!sess) {
        continue;
      }
      const term = sess.term_id ? state.terminals[sess.term_id] ?? null : null;
      members.push(buildMemberRow(sess, term, card));
    }

    const pendingBatches: CardPendingBatchModel[] = [];
    for (const { batch, location } of allPendingBatches) {
      const targetTermMember = batch.target_term_id
        ? `term:${batch.target_term_id}`
        : null;
      const belongsToCard =
        memberSet.has(batch.target_key) ||
        (targetTermMember !== null && memberSet.has(targetTermMember));
      if (!belongsToCard) {
        continue;
      }
      const targetSess = state.sessions[batch.target_key];
      const targetTerm = batch.target_term_id
        ? state.terminals[batch.target_term_id]
        : targetSess?.term_id
        ? state.terminals[targetSess.term_id]
        : undefined;
      const targetClosed = Boolean(
        targetSess?.closed ||
          targetSess?.status === "closed" ||
          (targetTerm?.closed && !targetSess) ||
          (targetSess?.closed && batch.target_term_id === targetSess.term_id)
      );
      const reopenPending = targetSess?.reopen_status === "pending";
      const isStaged = batch.status === "staged";
      const closedPendingNotice =
        targetClosed && isStaged
          ? "原终端已关 · 打开后会跟过去"
          : null;

      const safeBatchItems = Array.isArray(batch.items)
        ? batch.items.filter((it) => Boolean(it && typeof it === "object"))
        : [];
      const batchRevision = batch.revision ?? 1;

      const items: CardPendingItemModel[] = safeBatchItems.map((item) => {
        const srcCard =
          cardByMember.get(item.source_key) ??
          findCardForMember(state, item.source_key);
        const crossCardLabel =
          srcCard && srcCard.card_id !== card.card_id
            ? `来自「${srcCard.name}」`
            : null;
        const srcSess = state.sessions[item.source_key];
        let newTurnsNotice: string | null = null;
        if (
          isStaged &&
          item.item_status === "staged" &&
          srcSess &&
          srcSess.turn_count > item.source_turn_count_at_stage
        ) {
          const delta = srcSess.turn_count - item.source_turn_count_at_stage;
          const added: number[] = [];
          for (
            let t = item.source_turn_count_at_stage + 1;
            t <= srcSess.turn_count;
            t++
          ) {
            added.push(t);
          }
          newTurnsNotice = `来源新增 ${delta} 轮（第 ${formatTurnRangeCompact(
            added
          )} 轮）· 点修改可补选`;
        }
        const itemBudget = measureTextBudget(
          batch.target_cli,
          typeof item.rendered_text === "string" ? item.rendered_text : ""
        );
        const budgetText =
          safeBatchItems.length > 1
            ? formatTargetUnitEstimate(itemBudget)
            : formatTargetBudgetRatio(itemBudget);
        const rewindWarning = computeItemRewindWarning(item, srcSess);
        return {
          batchId: batch.batch_id,
          revision: batchRevision,
          itemId: item.item_id,
          targetKey: batch.target_key,
          targetLabel: batch.target_label,
          sourceKey: item.source_key,
          sourceLabel: item.source_label,
          sourceCli: item.source_cli,
          sourceVisual: getCliVisual(item.source_cli),
          sourceCardId: srcCard?.card_id ?? null,
          sourceCardName: srcCard?.name ?? null,
          crossCardLabel,
          turnsText: formatTurnRangeLabel(item.turns),
          mode: item.mode,
          modeLabel: MODE_LABELS_CN[item.mode] ?? String(item.mode ?? ""),
          budgetText,
          itemStatus: item.item_status,
          canModify: isStaged && item.item_status === "staged",
          newTurnsNotice,
          rewindWarning,
        };
      });

      const needsReconfirm = Boolean(batch.needs_reconfirm);
      const policyBlockedReason =
        typeof batch.policy_blocked_reason === "string" &&
        batch.policy_blocked_reason.trim()
          ? batch.policy_blocked_reason.trim()
          : null;
      const policyBlockedEffect =
        typeof batch.policy_blocked_effect === "string" &&
        batch.policy_blocked_effect.trim()
          ? batch.policy_blocked_effect.trim()
          : null;
      const itemAttachedTurn =
        (Array.isArray(batch.items) ? batch.items : []).find(
          (it) =>
            Boolean(it) &&
            typeof it.attached_turn === "number" &&
            Number.isFinite(it.attached_turn)
        )?.attached_turn ?? null;
      const attachedTurn =
        typeof batch.attached_turn === "number" &&
        Number.isFinite(batch.attached_turn)
          ? batch.attached_turn
          : itemAttachedTurn;
      const cliLabel = getCliVisual(batch.target_cli).label;
      const attachedReceiptText =
        batch.status === "attached"
          ? attachedTurn !== null
            ? `已附到 ${cliLabel} 第 ${attachedTurn} 轮`
            : `已附到 ${cliLabel}`
          : null;

      const statusChipTone: CardPendingBatchModel["statusChipTone"] =
        needsReconfirm
          ? "warning"
          : batch.status === "staged"
          ? "staged"
          : batch.status === "verifying"
          ? "verifying"
          : batch.status === "attached"
          ? "attached"
          : "warning";

      pendingBatches.push({
        batchId: batch.batch_id,
        revision: batchRevision,
        location,
        targetKey: batch.target_key,
        targetLabel: batch.target_label,
        targetCli: batch.target_cli,
        targetBackend: resolveTargetTerminalBackend(
          state,
          batch.target_key,
          batch.target_term_id
        ),
        targetCardId: card.card_id,
        targetClosed,
        reopenPending,
        closedPendingNotice,
        needsReconfirm,
        policyBlockedReason,
        policyBlockedEffect,
        nextStepText:
          isStaged && !needsReconfirm
            ? formatStagingNextStep(batch.target_cli)
            : null,
        goButtonLabel: formatStagingGoButtonLabel(batch.target_cli),
        attachedTurn,
        attachedReceiptText,
        status: batch.status,
        statusChipText: needsReconfirm
          ? "需要重新确认"
          : formatReceiptChipText(batch.status, attachedTurn),
        statusChipTone,
        combinedBudgetText: formatTargetBudgetRatio(
          resolveBatchCombinedBudget(batch)
        ),
        items,
        canModify: isStaged,
        canViewReceipt: !isStaged,
        canReverify:
          batch.status === "verifying" || batch.status === "unconfirmed",
        canDismiss:
          batch.status === "unconfirmed" || batch.status === "attached",
      });
    }

    const recentHandoffs: SidebarHistoryRow[] = [];
    for (let i = state.history.length - 1; i >= 0; i--) {
      const h = state.history[i];
      if (!memberSet.has(h.source_key) && !memberSet.has(h.target_key)) {
        continue;
      }
      const timeHHMM = formatClockHHMM(h.timestamp);
      const turnsCompact = formatTurnRangeCompact(h.turns);
      const modeLabel = MODE_HISTORY_LABELS_CN[h.mode];
      const attachedTurnText = h.interrupted
        ? "已附、生成中断"
        : h.attached_turn !== null
        ? `已附到第 ${h.attached_turn} 轮`
        : "已附";
      recentHandoffs.push({
        historyId: h.history_id,
        timeHHMM,
        sourceLabel: h.source_label,
        turnsCompact,
        targetLabel: h.target_label,
        modeLabel,
        attachedTurnText,
        rawText: `${timeHHMM} ${h.source_label} ${turnsCompact} → ${h.target_label} ${modeLabel} · ${attachedTurnText}`,
      });
      if (recentHandoffs.length >= 3) {
        break;
      }
    }

    const cardBucket = ownership.cardBucketById.get(card.card_id);
    const approvalsCount =
      members.filter((m) => m.statusKind === "waiting_for_approval").length +
      (cardBucket?.cardDirectActiveCounts.waitingApproval ?? 0) +
      (cardBucket?.conversations.reduce(
        (acc, c) => acc + c.activeCounts.waitingApproval,
        0
      ) ?? 0);
    const yourTurnsCount =
      members.filter((m) => m.statusKind === "your_turn").length +
      (cardBucket?.cardDirectActiveCounts.waitingUser ?? 0) +
      (cardBucket?.conversations.reduce(
        (acc, c) => acc + c.activeCounts.waitingUser,
        0
      ) ?? 0);
    const stagedCount = pendingBatches.filter(
      (b) => b.status === "staged"
    ).length;
    const attachedConvKeys = new Set<string>();
    const conversationNodes: SidebarConversationNodeModel[] = members.map(
      (memberRow) => {
        const sk = memberRow.sessionKey;
        let convGroup: OwnershipConversationGroup | null = null;
        if (sk && !attachedConvKeys.has(sk)) {
          attachedConvKeys.add(sk);
          convGroup = ownership.conversationBySessionKey.get(sk) ?? null;
        }
        return buildSidebarConversationNodeModel(
          memberRow,
          convGroup,
          card.card_id,
          treeNodeCtx
        );
      }
    );

    const cardDirectActiveTree = (cardBucket?.cardDirectActiveRoots ?? []).map(
      (oNode, idx, arr) =>
        buildSidebarTaskNodeFromOwnership(
          oNode,
          card.card_id,
          0,
          idx === arr.length - 1 &&
            (cardBucket?.cardDirectFinishedCount ?? 0) === 0,
          [],
          { ...treeNodeCtx, isCardDirectRoot: true }
        )
    );
    const cardDirectFinishedTree = (
      cardBucket?.cardDirectFinishedEntries ?? []
    ).map((entry, idx, arr) =>
      buildSidebarTaskNodeFromOwnership(
        entry.node,
        card.card_id,
        1,
        idx === arr.length - 1,
        [],
        { ...treeNodeCtx, sourceParentTitle: entry.sourceParentTitle }
      )
    );
    const cardDirectFinishedCount = cardBucket?.cardDirectFinishedCount ?? 0;
    const cardDirectFinishedFailedCount =
      cardBucket?.cardDirectFinishedFailedCount ?? 0;
    const cardDirectFinishedUnreadCount =
      cardBucket?.cardDirectFinishedUnreadCount ?? 0;
    const cardDirectFinishedNodeKey = finishedCardNodeKey(card.card_id);
    const cardDirectFinishedExpanded =
      cardDirectFinishedCount > 0
        ? resolveTreeNodeExpanded(
            cardDirectFinishedNodeKey,
            false,
            true,
            options?.treeExpandOverrides,
            options?.transientExpandOverrides,
            options?.forceExpandAllFinished
          )
        : false;
    const cardDirectFinishedShowBubbledUnread =
      cardDirectFinishedCount > 0 &&
      !cardDirectFinishedExpanded &&
      cardDirectFinishedUnreadCount > 0;

    // Aggregate card-level compatible task arrays strictly from ownership bucket (deduplicated by task_id)
    const topTaskTree: SidebarTaskTreeNode[] = [];
    const finishedTaskTree: SidebarTaskTreeNode[] = [];
    for (const conv of conversationNodes) {
      topTaskTree.push(...conv.activeTaskTree);
      finishedTaskTree.push(...conv.finishedTaskTree);
    }
    topTaskTree.push(...cardDirectActiveTree);
    finishedTaskTree.push(...cardDirectFinishedTree);
    topTaskTree.sort((a, b) =>
      compareTasksNewestFirst(
        ownership.allTasksById.get(a.row.taskId)!,
        ownership.allTasksById.get(b.row.taskId)!
      )
    );
    finishedTaskTree.sort((a, b) =>
      compareTasksNewestFirst(
        ownership.allTasksById.get(a.row.taskId)!,
        ownership.allTasksById.get(b.row.taskId)!
      )
    );

    const seenRowIds = new Set<string>();
    const allCardRows: CardTaskRowModel[] = [];
    flattenSidebarTaskRows(topTaskTree, allCardRows, seenRowIds);
    flattenSidebarTaskRows(finishedTaskTree, allCardRows, seenRowIds);
    allCardRows.sort((a, b) =>
      compareTasksNewestFirst(
        ownership.allTasksById.get(a.taskId)!,
        ownership.allTasksById.get(b.taskId)!
      )
    );

    const finishedStats = countTaskTreeStats(finishedTaskTree);
    const unreadTaskCount = allCardRows.filter((r) => r.isUnread).length;
    const recentTasks = allCardRows.filter((t) => !t.isOlderCompleted);
    const olderCompletedTasks = allCardRows.filter((t) => t.isOlderCompleted);
    const taskTree: CardTaskTreeNode[] = [];
    const olderTaskTree: CardTaskTreeNode[] = [];
    for (const node of [...topTaskTree, ...finishedTaskTree]) {
      if (isSubtreeAllOlderCompletedAndRead(node)) {
        olderTaskTree.push(node);
      } else {
        taskTree.push(node);
      }
    }
    const defaultCwd = computeCardDefaultCwd(
      state,
      card,
      options?.fallbackCwd
    );

    return {
      cardId: card.card_id,
      name: card.name,
      note: card.note,
      order: card.order,
      collapsed: card.collapsed,
      collapsedSummary: formatCollapsedCardSummary({
        approvals: approvalsCount,
        yourTurns: yourTurnsCount,
        staged: stagedCount,
        unreadTasks: unreadTaskCount,
      }),
      isFirst: cardIdx === 0,
      isLast: cardIdx === orderedCards.length - 1,
      members,
      conversationNodes,
      cardDirectActiveTree,
      cardDirectFinishedTree,
      cardDirectFinishedCount,
      cardDirectFinishedFailedCount,
      cardDirectFinishedUnreadCount,
      cardDirectFinishedNodeKey,
      cardDirectFinishedExpanded,
      cardDirectFinishedShowBubbledUnread,
      pendingBatches,
      recentHandoffs,
      tasks: allCardRows,
      recentTasks,
      olderCompletedTasks,
      taskTree,
      olderTaskTree,
      topTaskTree,
      finishedTaskTree,
      finishedTaskCount: finishedStats.total,
      finishedUnreadCount: finishedStats.unread,
      hasFinishedUnread: finishedStats.unread > 0,
      unreadTaskCount,
      hasUnreadTasks: unreadTaskCount > 0,
      defaultCwd,
    };
  });

  // Build ungrouped section (recognised CLI sessions not in any card with delegated tasks + cardless orphan tasks)
  const ug = ownership.ungroupedBucket;
  const ungroupedConversations: SidebarConversationNodeModel[] = ug.conversations
    .filter((conv) => isRecognisedUnassignedConversation(conv, state))
    .map((conv) => {
      const sess = (conv.session ?? state.sessions[conv.sessionKey])!;
      const term = sess.term_id ? state.terminals[sess.term_id] ?? null : null;
      const memberRow: CardMemberRowModel = buildMemberRow(sess, term);
      return buildSidebarConversationNodeModel(
        memberRow,
        conv,
        null,
        treeNodeCtx
      );
    });

  const ungroupedDirectActiveTree = ug.directActiveRoots.map(
    (oNode, idx, arr) =>
      buildSidebarTaskNodeFromOwnership(
        oNode,
        "",
        0,
        idx === arr.length - 1 && ug.directFinishedCount === 0,
        [],
        { ...treeNodeCtx, isCardDirectRoot: false }
      )
  );
  const ungroupedDirectFinishedTree = ug.directFinishedEntries.map(
    (entry, idx, arr) =>
      buildSidebarTaskNodeFromOwnership(
        entry.node,
        "",
        1,
        idx === arr.length - 1,
        [],
        { ...treeNodeCtx, sourceParentTitle: entry.sourceParentTitle }
      )
  );
  const ungroupedFinishedNodeKey = finishedUngroupedNodeKey();
  const ungroupedFinishedExpanded =
    ug.directFinishedCount > 0
      ? resolveTreeNodeExpanded(
          ungroupedFinishedNodeKey,
          false,
          true,
          options?.treeExpandOverrides,
          options?.transientExpandOverrides,
          options?.forceExpandAllFinished
        )
      : false;
  const ungroupedFinishedShowBubbledUnread =
    ug.directFinishedCount > 0 &&
    !ungroupedFinishedExpanded &&
    ug.directFinishedUnreadCount > 0;

  const ovActiveRoots = ownership.ownerUnverifiedRoots ?? [];
  const ovFinishedEntries = ownership.ownerUnverifiedFinishedEntries ?? [];
  const ownerUnverifiedActiveTree = ovActiveRoots.map((oNode, idx, arr) =>
    buildSidebarTaskNodeFromOwnership(
      oNode,
      "",
      0,
      idx === arr.length - 1 && ovFinishedEntries.length === 0,
      [],
      { ...treeNodeCtx, isCardDirectRoot: false }
    )
  );
  const ownerUnverifiedFinishedTree = ovFinishedEntries.map((entry, idx, arr) =>
    buildSidebarTaskNodeFromOwnership(
      entry.node,
      "",
      1,
      idx === arr.length - 1,
      [],
      { ...treeNodeCtx, sourceParentTitle: entry.sourceParentTitle }
    )
  );
  const ownerUnverifiedFinishedCount = ovFinishedEntries.length;
  const ownerUnverifiedFinishedNodeKey = "finished:owner_unverified";
  const ownerUnverifiedFinishedExpanded =
    ownerUnverifiedFinishedCount > 0
      ? resolveTreeNodeExpanded(
          ownerUnverifiedFinishedNodeKey,
          false,
          true,
          options?.treeExpandOverrides,
          options?.transientExpandOverrides,
          options?.forceExpandAllFinished
        )
      : false;

  return {
    paused: state.paused,
    activeTargetKey,
    pending,
    ownership,
    cards,
    ungroupedConversations,
    ungroupedDirectActiveTree,
    ungroupedDirectFinishedTree,
    ungroupedFinishedCount: ug.directFinishedCount,
    ungroupedFinishedFailedCount: ug.directFinishedFailedCount,
    ungroupedFinishedUnreadCount: ug.directFinishedUnreadCount,
    ungroupedFinishedNodeKey,
    ungroupedFinishedExpanded,
    ungroupedFinishedShowBubbledUnread,
    hasUngroupedTasks:
      ungroupedConversations.length > 0 ||
      ungroupedDirectActiveTree.length > 0 ||
      ug.directFinishedCount > 0,
    ownerUnverifiedActiveTree,
    ownerUnverifiedFinishedTree,
    ownerUnverifiedFinishedCount,
    ownerUnverifiedFinishedNodeKey,
    ownerUnverifiedFinishedExpanded,
    hasOwnerUnverifiedTasks: (ownership.ownerUnverifiedTaskCount ?? 0) > 0,
  };
}

export interface GlobalPendingBatchEntry {
  kind: "staged" | "claimed";
  batchId: string;
  revision: number;
  location: "batches" | "pending_receipts";
  status: BatchItemStatus;
  targetKey: string;
  targetLabel: string;
  targetCli: CliKind;
  targetCardName: string;
  targetClosed: boolean;
  items: Array<{
    itemId: string;
    sourceKey: string;
    sourceLabel: string;
    sourceCli: CliKind;
    sourceCardName: string;
    turnsText: string;
    mode: PackingMode;
    modeLabel: string;
    budgetText: string;
  }>;
  combinedBudgetText: string;
  summaryLabel: string;
  description: string;
  detail: string;
}

export function buildPendingBatchesList(
  state: HubState
): GlobalPendingBatchEntry[] {
  const result: GlobalPendingBatchEntry[] = [];
  const seenBatchIds = new Set<string>();
  const sources: Array<{
    batch: BatchRecord;
    location: "batches" | "pending_receipts";
  }> = [];

  for (const b of Object.values(state.batches)) {
    if (b && b.items && b.items.length > 0 && !seenBatchIds.has(b.batch_id)) {
      seenBatchIds.add(b.batch_id);
      sources.push({ batch: b, location: "batches" });
    }
  }
  for (const b of Object.values(state.pending_receipts)) {
    if (b && b.items && b.items.length > 0 && !seenBatchIds.has(b.batch_id)) {
      seenBatchIds.add(b.batch_id);
      sources.push({ batch: b, location: "pending_receipts" });
    }
  }

  for (const { batch, location } of sources) {
    const safeItems = Array.isArray(batch.items)
      ? batch.items.filter((it) => Boolean(it && typeof it === "object"))
      : [];
    const isStaged = batch.status === "staged";
    const isClaimedInFlight =
      batch.status === "verifying" ||
      batch.status === "unconfirmed" ||
      safeItems.some(
        (it) =>
          it.item_status === "verifying" || it.item_status === "unconfirmed"
      );
    if (!isStaged && !isClaimedInFlight) {
      continue;
    }

    const targetCard =
      findCardForMember(state, batch.target_key) ??
      (batch.target_term_id
        ? findCardForMember(state, `term:${batch.target_term_id}`)
        : null);
    const targetCardName = targetCard?.name ?? "未在卡片中";
    const targetSess = state.sessions[batch.target_key];
    const targetClosed = Boolean(targetSess?.closed || targetSess?.status === "closed");

    const mappedItems = safeItems.map((item) => {
      const srcCard = findCardForMember(state, item.source_key);
      const itemBudget = measureTextBudget(
        batch.target_cli,
        item.rendered_text || ""
      );
      return {
        itemId: item.item_id,
        sourceKey: item.source_key,
        sourceLabel: item.source_label,
        sourceCli: item.source_cli,
        sourceCardName: srcCard?.name ?? "未在卡片中",
        turnsText: formatTurnRangeLabel(item.turns),
        mode: item.mode,
        modeLabel: MODE_LABELS_CN[item.mode] ?? String(item.mode ?? ""),
        budgetText: formatTargetBudgetRatio(itemBudget),
      };
    });

    const combinedBudgetText = formatTargetBudgetRatio(
      resolveBatchCombinedBudget(batch)
    );
    const itemSummaries = mappedItems
      .map((it) => `${it.sourceLabel}（${it.sourceCardName}）${it.turnsText}`)
      .join("；");
    const statusLabel = isStaged
      ? targetClosed
        ? "待附（原终端已关）"
        : "待附"
      : formatReceiptChipText(batch.status, null);

    result.push({
      kind: isStaged ? "staged" : "claimed",
      batchId: batch.batch_id,
      revision: batch.revision ?? 1,
      location,
      status: batch.status,
      targetKey: batch.target_key,
      targetLabel: batch.target_label,
      targetCli: batch.target_cli,
      targetCardName,
      targetClosed,
      items: mappedItems,
      combinedBudgetText,
      summaryLabel: isStaged
        ? `${batch.target_label} · ${itemSummaries}`
        : `${batch.target_label} · ${statusLabel} (${batch.batch_id})`,
      description: `目标卡：${targetCardName} · ${statusLabel}`,
      detail: isStaged
        ? `${combinedBudgetText}${
            targetClosed ? " · 原终端已关 · 打开后会跟过去" : ""
          }`
        : `${itemSummaries} · ${combinedBudgetText} · ${
            batch.status === "verifying"
              ? "核对中，仅可查看/核对/复制"
              : "已超时未确认，可查看/核对/复制/不再等待"
          }`,
    });
  }

  result.sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === "staged" ? -1 : 1;
    }
    return a.targetLabel.localeCompare(b.targetLabel, "zh-CN");
  });
  return result;
}

function formatUpgradeableDetailPart(
  upgradeable: readonly number[],
  upgradeableDetails: TurnClassification["upgradeable_details"]
): string {
  const upgRange = formatTurnRangeCompact(upgradeable);
  const seenModes = new Set<PackingMode>();
  for (const t of upgradeable) {
    const det = upgradeableDetails[String(t)];
    for (const m of det?.modes ?? []) {
      seenModes.add(m);
    }
  }
  const hasIndex = seenModes.has("index_only");
  const hasReview = seenModes.has("independent_review");
  if (hasIndex && hasReview) {
    return `${upgRange} 只给过标题和问题，可补正文`;
  }
  if (hasReview) {
    return `${upgRange} 只给过问题，可补正文`;
  }
  return `${upgRange} 只给过标题，可补正文`;
}

export function buildTargetDetailFromState(
  state: HubState,
  sourceKey: string,
  targetKey: string,
  availableTurns: readonly number[],
  incrementalBudget?: Pick<BudgetCheck, "target_cli" | "effective_value"> | null
): {
  detail: string;
  action: TargetDetailSummary["action"];
  has_staged_from_source: boolean;
  staged_batch_id: string | null;
  staged_item_ids: string[];
  staged_turns: number[];
  incremental: number[];
  upgradeable: number[];
  delivered_full: number[];
  in_flight: TurnClassification["in_flight"];
  has_ledger_record: boolean;
  default_turns: number[];
  estimate_text: string | null;
} {
  const avail = sortedUniqueTurns(availableTurns);
  const maxTurn = avail.length > 0 ? avail[avail.length - 1] : 0;
  const cls = classifyTurnsFromState(state, sourceKey, targetKey, maxTurn);
  const availSet = new Set(avail);
  const incremental = cls.incremental.filter((t) => availSet.has(t));
  const upgradeable = cls.upgradeable.filter((t) => availSet.has(t));
  const deliveredFull = cls.delivered_full.filter((t) => availSet.has(t));

  const targetEntries = state.ledger?.[sourceKey]?.[targetKey] ?? {};
  const hasLedgerRecord = Object.keys(targetEntries).length > 0;
  const hasInFlight =
    cls.in_flight.staged.length > 0 ||
    cls.in_flight.verifying.length > 0 ||
    cls.in_flight.unconfirmed.length > 0;
  const hasVerifyingOrUnconfirmed =
    cls.in_flight.verifying.length > 0 || cls.in_flight.unconfirmed.length > 0;

  const estimateText =
    incrementalBudget && incremental.length > 0
      ? formatTargetUnitEstimate(incrementalBudget)
      : null;

  let stagedBatchId: string | null = null;
  const stagedItemIds: string[] = [];
  const stagedTurnsSet = new Set<number>();
  const activeBatch = state.batches[targetKey];
  if (activeBatch && activeBatch.status === "staged") {
    for (const item of activeBatch.items ?? []) {
      if (!item || item.source_key !== sourceKey) {
        continue;
      }
      if (item.item_id) {
        stagedItemIds.push(item.item_id);
      }
      for (const t of Array.isArray(item.turns) ? item.turns : []) {
        stagedTurnsSet.add(Math.trunc(t));
      }
    }
    if (stagedItemIds.length > 0 || stagedTurnsSet.size > 0) {
      stagedBatchId = activeBatch.batch_id || null;
    }
  }
  const stagedTurns = Array.from(stagedTurnsSet).sort((a, b) => a - b);
  const hasStagedFromSource = stagedItemIds.length > 0 || stagedTurns.length > 0;

  let detail: string;
  let action: TargetDetailSummary["action"];
  let defaultTurns: number[];

  if (hasStagedFromSource) {
    detail = `已待附 ${stagedTurns.length} 轮 · 查看`;
    action = "view_staged";
    defaultTurns = [];
  } else if (!hasLedgerRecord && !hasInFlight) {
    if (avail.length > 0) {
      detail = `从没给过 · 共 ${avail.length} 轮`;
      action = "stage_new";
      defaultTurns = [...avail];
    } else {
      detail = "暂无可发送轮次";
      action = "none";
      defaultTurns = [];
    }
  } else {
    let incPart = "";
    if (incremental.length > 0) {
      const incRange = formatTurnRangeCompact(incremental);
      incPart = `新增第 ${incRange} 轮还没给过它`;
      if (estimateText) {
        incPart = `${incPart} · ${estimateText}`;
      }
    }
    const upgPart =
      upgradeable.length > 0
        ? formatUpgradeableDetailPart(upgradeable, cls.upgradeable_details)
        : "";

    if (incPart && upgPart) {
      detail = `${incPart} · ${upgPart}`;
    } else if (incPart) {
      detail = incPart;
    } else if (upgPart) {
      detail = `无新增轮次 · ${upgPart}`;
    } else if (hasVerifyingOrUnconfirmed) {
      detail = "有轮次正在核对中";
    } else if (avail.length === 0) {
      detail = "暂无可发送轮次";
    } else {
      detail = `全部 ${avail.length} 轮已给过`;
    }

    if (incremental.length > 0) {
      action = "stage_new";
    } else if (avail.length === 0 && !hasVerifyingOrUnconfirmed) {
      action = "none";
    } else {
      action = "preview_only";
    }
    defaultTurns = [...incremental];
  }

  return {
    detail,
    action,
    has_staged_from_source: hasStagedFromSource,
    staged_batch_id: stagedBatchId,
    staged_item_ids: stagedItemIds,
    staged_turns: stagedTurns,
    incremental,
    upgradeable,
    delivered_full: deliveredFull,
    in_flight: cls.in_flight,
    has_ledger_record: hasLedgerRecord,
    default_turns: defaultTurns,
    estimate_text: estimateText,
  };
}

export interface SendTargetPickDescriptor {
  kind: "separator" | "target";
  label: string;
  description?: string;
  detail?: string;
  summary?: TargetDetailSummary;
}

export function buildSendTargetCandidates(
  state: HubState,
  sourceKey: string,
  precomputedTargets?: readonly TargetDetailSummary[] | null
): SendTargetPickDescriptor[] {
  let summaries: TargetDetailSummary[];
  const srcCard = findCardForMember(state, sourceKey);

  if (precomputedTargets) {
    summaries = [...precomputedTargets];
  } else {
    const srcSess = state.sessions[sourceKey];
    const totalTurns = Math.max(0, srcSess?.turn_count ?? 0);
    const availTurns: number[] = [];
    for (let t = 1; t <= totalTurns; t++) {
      availTurns.push(t);
    }

    const orderedCards = [...(state.cards ?? [])].sort((a, b) => a.order - b.order);
    const cardInfoByMember = new Map<
      string,
      { cardId: string; cardName: string; cardOrder: number; memberIdx: number }
    >();
    for (const card of orderedCards) {
      card.members.forEach((m, mIdx) => {
        cardInfoByMember.set(m, {
          cardId: card.card_id,
          cardName: card.name,
          cardOrder: card.order,
          memberIdx: mIdx,
        });
      });
    }

    const rawCandidates: Array<{
      targetKey: string;
      targetKind: "session" | "pending_terminal";
      cli: CliKind;
      label: string;
      termId: string | null;
      status: string;
    }> = [];

    for (const sess of Object.values(state.sessions)) {
      if (
        !sess ||
        sess.session_key === sourceKey ||
        sess.closed ||
        sess.status === "closed" ||
        isTaskOrphanSession(state, sess)
      ) {
        continue;
      }
      rawCandidates.push({
        targetKey: sess.session_key,
        targetKind: "session",
        cli: sess.cli,
        label: resolveSessionDisplayLabel(sess, state.tasks),
        termId: sess.term_id,
        status: sess.status || "idle",
      });
    }
    for (const term of Object.values(state.terminals)) {
      if (
        !term ||
        term.closed ||
        !term.created_by_hub ||
        term.session_key ||
        term.binding_state !== "pending_first_turn" ||
        !term.cli
      ) {
        continue;
      }
      rawCandidates.push({
        targetKey: `term:${term.term_id}`,
        targetKind: "pending_terminal",
        cli: term.cli,
        label: term.label || term.term_id,
        termId: term.term_id,
        status: "pending_first_turn",
      });
    }

    const sortedRows: Array<{
      sortGroup: number;
      sortCardOrder: number;
      sortMemberIdx: number;
      summary: TargetDetailSummary;
    }> = [];

    for (const cand of rawCandidates) {
      const det = buildTargetDetailFromState(state, sourceKey, cand.targetKey, availTurns, null);
      const cinfo = cardInfoByMember.get(cand.targetKey);
      let group: TargetDetailSummary["group"];
      let sortGroup: number;
      let sortCardOrder: number;
      let sortMemberIdx: number;
      if (cinfo && srcCard && cinfo.cardId === srcCard.card_id) {
        group = "same_card";
        sortGroup = 0;
        sortCardOrder = 0;
        sortMemberIdx = cinfo.memberIdx;
      } else if (cinfo) {
        group = "other_card";
        sortGroup = 1;
        sortCardOrder = cinfo.cardOrder;
        sortMemberIdx = cinfo.memberIdx;
      } else {
        group = "uncarded";
        sortGroup = 2;
        sortCardOrder = cand.targetKind === "session" ? 0 : 1;
        sortMemberIdx = 0;
      }
      sortedRows.push({
        sortGroup,
        sortCardOrder,
        sortMemberIdx,
        summary: {
          target_key: cand.targetKey,
          target_kind: cand.targetKind,
          cli: cand.cli,
          label: cand.label,
          term_id: cand.termId,
          status: cand.status,
          card_id: cinfo?.cardId ?? null,
          card_name: cinfo?.cardName ?? null,
          card_order: cinfo?.cardOrder ?? null,
          group,
          detail: det.detail,
          action: det.action,
          budget: null,
          estimate_text: det.estimate_text,
          has_staged_from_source: det.has_staged_from_source,
          staged_batch_id: det.staged_batch_id,
          staged_item_ids: det.staged_item_ids,
          staged_turns: det.staged_turns,
          incremental: det.incremental,
          upgradeable: det.upgradeable,
          delivered_full: det.delivered_full,
          in_flight: det.in_flight,
          has_ledger_record: det.has_ledger_record,
          default_turns: det.default_turns,
        },
      });
    }

    sortedRows.sort((a, b) => {
      if (a.sortGroup !== b.sortGroup) {
        return a.sortGroup - b.sortGroup;
      }
      if (a.sortCardOrder !== b.sortCardOrder) {
        return a.sortCardOrder - b.sortCardOrder;
      }
      if (a.sortMemberIdx !== b.sortMemberIdx) {
        return a.sortMemberIdx - b.sortMemberIdx;
      }
      const lblCmp = a.summary.label.localeCompare(b.summary.label, "zh-CN");
      if (lblCmp !== 0) {
        return lblCmp;
      }
      return a.summary.target_key.localeCompare(b.summary.target_key);
    });
    summaries = sortedRows.map((r) => r.summary);
  }

  const sameCard = summaries.filter((t) => t.group === "same_card");
  const otherCard = summaries.filter((t) => t.group === "other_card");
  const uncarded = summaries.filter((t) => t.group === "uncarded");

  const items: SendTargetPickDescriptor[] = [];
  if (sameCard.length > 0) {
    items.push({
      kind: "separator",
      label: sameCard[0].card_name || srcCard?.name || "同卡片",
    });
    for (const t of sameCard) {
      items.push({
        kind: "target",
        label: t.label,
        description:
          t.target_kind === "pending_terminal" ? "等首问" : undefined,
        detail: t.detail,
        summary: t,
      });
    }
  }
  if (otherCard.length > 0) {
    items.push({
      kind: "separator",
      label: "其他卡片",
    });
    for (const t of otherCard) {
      items.push({
        kind: "target",
        label: t.label,
        description: t.card_name ?? undefined,
        detail: t.detail,
        summary: t,
      });
    }
  }
  if (uncarded.length > 0) {
    items.push({
      kind: "separator",
      label: "未在卡片中",
    });
    for (const t of uncarded) {
      items.push({
        kind: "target",
        label: t.label,
        description:
          t.target_kind === "pending_terminal" ? "新开终端 · 等首问" : undefined,
        detail: t.detail,
        summary: t,
      });
    }
  }
  return items;
}

