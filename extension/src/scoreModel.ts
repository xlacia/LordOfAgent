import * as path from "path";
import {
  buildAllRoundtableUiModels,
  collectRoundtableIncludedIds,
  findActiveRoundtableMemberLock,
  RoundtableUiModel,
} from "./roundtableViewModel";
import {
  ScoreRoundtablePoint,
  ScoreTalkEntry,
  isHumanPrompt,
  sharedTranscriptDigestCache,
  TranscriptDigestCache,
} from "./transcriptDigest";
import {
  AgyQuotaGroup,
  BatchRecord,
  CardRecord,
  CliKind,
  HubState,
  LatestUserPromptInfo,
  RosterEntry,
  RoundtableIndexRecord,
  RoundtableInspectSuccessResult,
  SessionRecord,
  TaskRecord,
  UsageSnapshotResult,
  UsageSnapshotSuccessResult,
  UsageWindowQuota,
} from "./types";
import {
  CliInstrumentThreshold,
  InstrumentThresholdsByCli,
  isLiveReceiptBatch,
  resolveInstrumentThresholds,
  resolveSessionDisplayLabelFromState,
  ScoreWindowHours,
} from "./uiStyle";
import {
  buildEffectiveWorksView,
  buildQuickSendRowModel,
  computeCardDefaultCwd,
  computeTaskInboxSummary,
  getEffectiveTaskStatus,
  isActiveTaskStatus,
  isLiveLoaInteractiveSession,
  isNoteTaskCli,
  isRecognisedCliKind,
  isTaskOrphanSession,
  isTaskUserOwned,
  resolveLivePendingReopenTerminal,
} from "./viewModel";

export type { ScoreWindowHours };

export interface ScoreCard {
  id: string;
  name: string;
  order?: number;
  collapsed?: boolean;
  note?: string;
  defaultCwd?: string;
}

export interface ScoreConv {
  id: string;
  cli: CliKind;
  card: string | null;
  title: string;
  closed?: boolean;
  turns?: number;
  b: Array<[number, number]>;
  share?: number | null;
  cost?: number | null;
  asks: Array<[number, string]>;
  talk?: ScoreTalkEntry[];
  liveRunning?: boolean;
  unread?: boolean;
  approvalPending?: boolean;
  approvalSummary?: string | null;
  lastEventAt?: number | null;
  turns24h?: number | null;
  note?: string;
  latestPrompt?: string;
  termId?: string | null;
  isPendingTerminal?: boolean;
  canLocate?: boolean;
  canReopen?: boolean;
  canSend?: boolean;
  quickSend?: {
    targetKey: string | null;
    mainLabel: string;
    mainTooltip: string;
    disabled: boolean;
  } | null;
  fresh?: boolean;
}

export interface ScoreTask {
  id: string;
  workId?: string;
  cli: CliKind;
  role: "commander" | "worker" | "reviewer";
  title: string;
  st: number;
  en: number | null;
  dl: number | null;
  status: string;
  parent: string;
  owner: string | null;
  card: string | null;
  sess: string;
  round?: number;
  b: Array<[number, number]>;
  err?: string;
  log?: Array<[number, string]>;
  share?: number | null;
  unread?: boolean;
  userOwned?: boolean;
  ownerUnverified?: boolean;
  lastWriteAt?: number | null;
  excerpt?: string;
  inbox?: Array<{
    message_id?: string;
    text: string;
    delivered_at?: string | null;
    created_at?: string;
  }>;
  inboxUnackedCount?: number;
  canSendMessage?: boolean;
  canFollowUp?: boolean;
  canCancel?: boolean;
  canTakeOver?: boolean;
  isNoteTask?: boolean;
  partialPermissionDenied?: boolean;
  permissionWarning?: string;
  resultPath?: string | null;
  approvalSummary?: string | null;
}

export interface ScoreRoundtableRound {
  n: number;
  st: number | null;
  at: Record<string, number | null>;
  say: Record<string, string>;
  why: Record<string, Record<string, string>>;
}

/** Usage of one CLI inside a round table: bucket length in seconds and `[unixSec, weightedTokens]` pairs. */
export interface ScoreRoundtableCurve {
  step: number;
  b: Array<[number, number]>;
}

export interface ScoreRoundtable {
  id: string;
  title: string;
  card: string | null;
  st: number;
  en: number | null;
  status?: string;
  outcome?: string | null;
  currentRound?: number;
  maxRounds?: number;
  isTerminal?: boolean;
  openBlockers?: number;
  resolvedIssues?: number;
  costSummaryText?: string;
  projectedNextRoundText?: string | null;
  continuationCommand?: string;
  participants?: Array<{
    participantId: string;
    cli: CliKind;
    isHost?: boolean;
    state: string;
    stateLabel?: string;
    detached?: boolean;
    taskId?: string | null;
    costText?: string;
    latestExcerpt?: string;
  }>;
  pts: ScoreRoundtablePoint[];
  rounds: ScoreRoundtableRound[];
  cv?: Record<string, ScoreRoundtableCurve>;
  issues?: Array<Record<string, unknown>>;
  propositions?: Array<Record<string, unknown>>;
  evidence?: Array<Record<string, unknown>>;
  experiments?: Array<Record<string, unknown>>;
}

export interface ScoreQuotaItem {
  cli: CliKind;
  name: string;
  used: number | null;
  reset: number | null;
  h5?: number | null;
  h5r?: number | null;
  out?: number | null;
  available?: boolean;
  stale?: boolean;
}

export interface ScoreHandoff {
  at: number;
  src: string;
  dst: string;
  srcLabel?: string;
  dstLabel?: string;
  turns: number[];
}

export interface ScoreStagedBatch {
  batchId: string;
  revision: number;
  targetKey: string;
  targetLabel: string;
  status: string;
  statusChipText?: string;
  attachedReceiptText?: string;
  needsReconfirm?: boolean;
  closedPendingNotice?: string;
  canModify?: boolean;
  canViewReceipt?: boolean;
  canReverify?: boolean;
  canDismiss?: boolean;
  items: Array<{
    itemId: string;
    sourceKey: string;
    sourceLabel: string;
    turnsText: string;
    modeLabel: string;
    canModify?: boolean;
    rewindWarning?: string;
  }>;
}

export interface ScoreModel {
  t0?: number;
  now: number;
  cards: ScoreCard[];
  convs: ScoreConv[];
  tasks: ScoreTask[];
  rts: ScoreRoundtable[];
  quota: ScoreQuotaItem[];
  hand: ScoreHandoff[];
  live?: boolean;
  windowHours?: ScoreWindowHours;
  instrumentThresholds?: Record<
    CliKind,
    Pick<CliInstrumentThreshold, "rate_p50" | "rate_p75" | "total_p75">
  >;
  paused?: boolean;
  restartBannerText?: string;
  readiness?: Record<string, unknown> | null;
  installedClis?: Record<string, boolean> | null;
  launchClis?: string[];
  supportsDelegation?: boolean;
  roster?: Array<{ canonical: string; cli: string; label?: string }>;
  openDelegateForm?: Record<string, unknown> | null;
  delegateRoster?: Array<Record<string, unknown>>;
  delegateResumeOptions?: Array<Record<string, unknown>>;
  rosterUnavailable?: boolean;
  openFollowUp?: Record<string, unknown> | null;
  openSendToTask?: Record<string, unknown> | null;
  openQuickSendPicker?: Record<string, unknown> | null;
  quickSendPickerTargets?: Array<Record<string, unknown>>;
  quickSendFeedback?: Record<string, unknown> | null;
  staged?: ScoreStagedBatch[];
  roundtableUi?: {
    expandedIds?: string[];
    tabs?: Record<string, string>;
    selectedParticipants?: Record<string, string>;
    groupExpanded?: Record<string, boolean>;
  };
  quotaError?: string | null;
  quotaUnavailable?: boolean;
}

export interface BuildScoreModelOptions {
  state: HubState;
  usageSnapshot?: UsageSnapshotResult | null;
  unreadTaskIds?: Iterable<string>;
  roundtables?: readonly RoundtableUiModel[];
  roundtableInspectCache?: ReadonlyMap<string, RoundtableInspectSuccessResult>;
  instrumentThresholds?: InstrumentThresholdsByCli;
  scoreWindowHours?: ScoreWindowHours;
  nowMs?: number;
  fallbackCwd?: string;
  pendingCardCollapsed?: ReadonlyMap<string, { collapsed: boolean; seq: number }>;
  taskLastWriteMsById?: ReadonlyMap<string, number | null>;
  pinnedQuickSendTargets?: Readonly<Record<string, string>> | null;
  readLatestPrompt?: (
    cli: CliKind,
    transcriptPath: string | null | undefined
  ) => LatestUserPromptInfo | null;
  digestCache?: TranscriptDigestCache;
  onAsksReady?: () => void;
  roster?: ReadonlyArray<RosterEntry>;
  paused?: boolean;
  restartBannerText?: string;
  readiness?: Record<string, unknown> | null;
  installedClis?: Record<string, boolean> | null;
  launchClis?: string[];
  supportsDelegation?: boolean;
  openDelegateForm?: Record<string, unknown> | null;
  delegateRoster?: Array<Record<string, unknown>>;
  delegateResumeOptions?: Array<Record<string, unknown>>;
  rosterUnavailable?: boolean;
  openFollowUp?: Record<string, unknown> | null;
  openSendToTask?: Record<string, unknown> | null;
  openQuickSendPicker?: Record<string, unknown> | null;
  quickSendPickerTargets?: Array<Record<string, unknown>>;
  quickSendFeedback?: Record<string, unknown> | null;
  roundtableUi?: ScoreModel["roundtableUi"];
  quotaError?: string | null;
}

const MAX_SCORE_BUCKETS = 96;
const MAX_SCORE_ASKS = 64;
const MAX_SCORE_HANDOFFS = 50;

function normalizeScoreCli(raw: unknown): CliKind {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "codex") return "codex";
  if (s === "agy") return "agy";
  return "claude";
}

function parseIsoSec(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.trunc(raw / 1000) : Math.trunc(raw);
  }
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? Math.trunc(ms / 1000) : null;
}

function numOrNull(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

/**
 * Normalize usage buckets into 15-minute aligned tuples `[unixSec, weightedTokens]`.
 * Prefers `buckets_15m` when present; aggregates `buckets_5m` or `buckets_1m` into
 * 900s buckets when `buckets_15m` is absent.
 */
export function normalizeBucketsTo15m(
  rec: Record<string, unknown> | null | undefined,
  maxBuckets = MAX_SCORE_BUCKETS
): Array<[number, number]> {
  if (!rec || typeof rec !== "object") {
    return [];
  }
  const source =
    Array.isArray(rec.buckets_15m) && rec.buckets_15m.length > 0
      ? rec.buckets_15m
      : Array.isArray(rec.buckets_5m) && rec.buckets_5m.length > 0
      ? rec.buckets_5m
      : Array.isArray(rec.buckets_1m) && rec.buckets_1m.length > 0
      ? rec.buckets_1m
      : [];
  if (source.length === 0) {
    return [];
  }
  const bySlot = new Map<number, number>();
  for (const pt of source) {
    if (!Array.isArray(pt) || pt.length < 2) {
      continue;
    }
    const ts = Number(pt[0]);
    const wt = Number(pt[1]);
    if (!Number.isFinite(ts) || !Number.isFinite(wt) || wt < 0) {
      continue;
    }
    const slot = Math.floor(ts / 900) * 900;
    bySlot.set(slot, (bySlot.get(slot) ?? 0) + wt);
  }
  const entries = Array.from(bySlot.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([k, v]): [number, number] => [k, Math.round(v)]);
  return entries.length > maxBuckets ? entries.slice(-maxBuckets) : entries;
}

function mergeBuckets15m(
  a: ReadonlyArray<[number, number]>,
  b: ReadonlyArray<[number, number]>,
  maxBuckets = MAX_SCORE_BUCKETS
): Array<[number, number]> {
  const sum = new Map<number, number>();
  for (const [k, v] of a) {
    sum.set(k, (sum.get(k) ?? 0) + v);
  }
  for (const [k, v] of b) {
    sum.set(k, (sum.get(k) ?? 0) + v);
  }
  const sorted = Array.from(sum.entries()).sort((x, y) => x[0] - y[0]);
  return sorted.length > maxBuckets ? sorted.slice(-maxBuckets) : sorted;
}

/** Usage tiers kept by the snapshot: bucket seconds, field, and how far back the tier reaches. */
const USAGE_TIERS: ReadonlyArray<[number, string, number]> = [
  [60, "buckets_1m", 3600],
  [300, "buckets_5m", 6 * 3600],
  [900, "buckets_15m", 24 * 3600],
];

/**
 * Usage per CLI over the life of a round table, in the finest tier that still reaches back to its start.
 * Every curve shares one bucket length so that the overlaid curves line up.
 */
export function buildRoundtableCurves(
  sources: ReadonlyArray<[string, Record<string, unknown> | null | undefined]>,
  stSec: number,
  enSec: number,
  capturedSec: number
): Record<string, ScoreRoundtableCurve> {
  let tier = USAGE_TIERS.findIndex(([, , reach]) => stSec >= capturedSec - reach);
  if (tier < 0) {
    tier = USAGE_TIERS.length - 1;
  }
  const step = USAGE_TIERS[tier][0];
  const sums = new Map<string, Map<number, number>>();
  for (const [cli, rec] of sources) {
    let rows: unknown[] = [];
    // A record may lack the wanted tier; a finer one can be summed into it.
    for (let i = tier; i >= 0 && rows.length === 0; i--) {
      const field = rec?.[USAGE_TIERS[i][1]];
      rows = Array.isArray(field) ? field : [];
    }
    for (const row of rows) {
      const ts = Array.isArray(row) ? Number(row[0]) : NaN;
      const wt = Array.isArray(row) ? Number(row[1]) : NaN;
      const slot = Math.floor(ts / step) * step;
      if (!(wt > 0) || !(slot + step > stSec) || !(slot < enSec)) {
        continue;
      }
      const bySlot = sums.get(cli) ?? new Map<number, number>();
      bySlot.set(slot, (bySlot.get(slot) ?? 0) + wt);
      sums.set(cli, bySlot);
    }
  }
  const out: Record<string, ScoreRoundtableCurve> = {};
  for (const [cli, bySlot] of sums) {
    out[cli] = {
      step,
      b: Array.from(bySlot.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([k, v]): [number, number] => [k, Math.round(v)]),
    };
  }
  return out;
}

function isNativeSubagentSession(sess: SessionRecord): boolean {
  if (sess.parent_session_key) {
    return true;
  }
  const raw = sess as unknown as { is_subagent?: boolean };
  if (raw.is_subagent) {
    return true;
  }
  const extra = sess.extra;
  if (extra && typeof extra === "object") {
    if (extra["is_subagent"] === true) {
      return true;
    }
    const pcid = extra["parent_conversation_id"];
    if (typeof pcid === "string" && pcid.trim()) {
      return true;
    }
    const rcid = extra["root_conversation_id"];
    if (
      sess.cli === "agy" &&
      typeof rcid === "string" &&
      rcid.trim() &&
      sess.session_id &&
      rcid.trim() !== sess.session_id.trim()
    ) {
      return true;
    }
  }
  return false;
}

function resolveAgyGroupWin(
  group: AgyQuotaGroup,
  kind: "5h" | "weekly"
): (UsageWindowQuota & Record<string, unknown>) | null {
  if (kind === "5h" && group.five_hour) {
    return group.five_hour as UsageWindowQuota & Record<string, unknown>;
  }
  if (kind === "weekly" && group.weekly) {
    return group.weekly as UsageWindowQuota & Record<string, unknown>;
  }
  if (Array.isArray(group.buckets)) {
    for (const b of group.buckets) {
      if (!b || typeof b !== "object") {
        continue;
      }
      const w = String((b as Record<string, unknown>).window ?? "")
        .trim()
        .toLowerCase();
      if (
        kind === "5h" &&
        (w === "5h" || w === "five_hour" || w === "5_hour")
      ) {
        return b as UsageWindowQuota & Record<string, unknown>;
      }
      if (
        kind === "weekly" &&
        (w === "weekly" || w === "7d" || w === "seven_day" || w === "7_day")
      ) {
        return b as UsageWindowQuota & Record<string, unknown>;
      }
    }
  }
  return null;
}

function extractWindowUsedPct(
  win: (UsageWindowQuota & Record<string, unknown>) | null | undefined
): number | null {
  if (!win || typeof win !== "object") {
    return null;
  }
  if (
    typeof win.remaining_fraction === "number" &&
    Number.isFinite(win.remaining_fraction)
  ) {
    return Math.max(
      0,
      Math.min(100, Math.round(100 * (1 - win.remaining_fraction) * 10) / 10)
    );
  }
  if (typeof win.used_percent === "number" && Number.isFinite(win.used_percent)) {
    return Math.max(0, Math.min(100, Math.round(win.used_percent * 10) / 10));
  }
  return null;
}

function extractWindowResetSec(
  win: (UsageWindowQuota & Record<string, unknown>) | null | undefined
): number | null {
  if (!win || typeof win !== "object") {
    return null;
  }
  return (
    parseIsoSec(win.resets_at_iso) ??
    parseIsoSec(win.resets_at) ??
    parseIsoSec(win.reset_time)
  );
}

function extractForecastExhaustSec(
  win: (UsageWindowQuota & Record<string, unknown>) | null | undefined
): number | null {
  if (!win || typeof win !== "object") {
    return null;
  }
  const forecast =
    win.forecast && typeof win.forecast === "object"
      ? (win.forecast as Record<string, unknown>)
      : null;
  return forecast ? parseIsoSec(forecast.exhaust_at_iso) : null;
}

function buildScoreQuota(
  usageSnapshot: UsageSnapshotResult | null | undefined
): {
  quota: ScoreQuotaItem[];
  quotaUnavailable: boolean;
  quotaError: string | null;
} {
  if (!usageSnapshot || !usageSnapshot.ok) {
    const err =
      usageSnapshot && !usageSnapshot.ok
        ? usageSnapshot.message || usageSnapshot.error || "usage_unavailable"
        : null;
    return { quota: [], quotaUnavailable: true, quotaError: err };
  }
  const snap = usageSnapshot as UsageSnapshotSuccessResult;
  const providers = snap.providers;
  const quota: ScoreQuotaItem[] = [];

  if (providers?.claude) {
    const c = providers.claude;
    const w7 = c.seven_day as (UsageWindowQuota & Record<string, unknown>) | null | undefined;
    const w5 = c.five_hour as (UsageWindowQuota & Record<string, unknown>) | null | undefined;
    quota.push({
      cli: "claude",
      name: "Claude",
      used: extractWindowUsedPct(w7),
      reset: extractWindowResetSec(w7),
      h5: extractWindowUsedPct(w5),
      h5r: extractWindowResetSec(w5),
      out: extractForecastExhaustSec(w7),
      available: Boolean(c.available),
      stale: Boolean(c.stale),
    });
  }

  if (providers?.codex) {
    const x = providers.codex as typeof providers.codex & {
      seven_day?: UsageWindowQuota | null;
    };
    const w7 = (x.weekly ?? x.seven_day) as
      | (UsageWindowQuota & Record<string, unknown>)
      | null
      | undefined;
    const w5 = x.five_hour as (UsageWindowQuota & Record<string, unknown>) | null | undefined;
    quota.push({
      cli: "codex",
      name: "Codex",
      used: extractWindowUsedPct(w7),
      reset: extractWindowResetSec(w7),
      h5: extractWindowUsedPct(w5),
      h5r: extractWindowResetSec(w5),
      out: extractForecastExhaustSec(w7),
      available: Boolean(x.available),
      stale: Boolean(x.stale),
    });
  }

  if (providers?.agy) {
    const a = providers.agy;
    const groups = Array.isArray(a.groups) ? a.groups : [];
    // Explicitly exclude agy Claude/GPT group; pick Gemini group ONLY.
    const geminiGroup = groups.find((g) => {
      if (!g || typeof g !== "object") return false;
      const ident = String(g.id ?? g.name ?? g.label ?? "");
      return /gemini/i.test(ident) && !/claude|gpt/i.test(ident);
    });
    if (geminiGroup) {
      const w7 = resolveAgyGroupWin(geminiGroup, "weekly");
      const w5 = resolveAgyGroupWin(geminiGroup, "5h");
      quota.push({
        cli: "agy",
        name: "agy",
        used: extractWindowUsedPct(w7),
        reset: extractWindowResetSec(w7),
        h5: extractWindowUsedPct(w5),
        h5r: extractWindowResetSec(w5),
        out: extractForecastExhaustSec(w7),
        available: Boolean(a.available),
        stale: Boolean(a.stale),
      });
    } else if (groups.length === 0) {
      quota.push({
        cli: "agy",
        name: "agy",
        used: null,
        reset: null,
        h5: null,
        h5r: null,
        out: null,
        available: Boolean(a.available),
        stale: Boolean(a.stale),
      });
    }
  }

  return {
    quota,
    quotaUnavailable: quota.length === 0,
    quotaError: null,
  };
}

export function buildScoreModel(opts: BuildScoreModelOptions): ScoreModel {
  const { state } = opts;
  const nowMs = opts.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const windowHours: ScoreWindowHours =
    opts.scoreWindowHours === 3 || opts.scoreWindowHours === 24
      ? opts.scoreWindowHours
      : 8;
  const t0 = nowSec - windowHours * 3600;
  const digestCache = opts.digestCache ?? sharedTranscriptDigestCache;
  const usageSnap =
    opts.usageSnapshot && opts.usageSnapshot.ok
      ? (opts.usageSnapshot as UsageSnapshotSuccessResult)
      : null;
  const unreadSet = new Set<string>(
    opts.unreadTaskIds !== undefined
      ? opts.unreadTaskIds
      : state.unread_task_ids ?? []
  );
  const thresholds =
    opts.instrumentThresholds ??
    resolveInstrumentThresholds(opts.usageSnapshot, state, nowMs);

  const orderedCards: CardRecord[] = [...(state.cards ?? [])].sort(
    (a, b) => a.order - b.order
  );
  const cardById = new Map<string, CardRecord>();
  const cards: ScoreCard[] = orderedCards.map((c) => {
    cardById.set(c.card_id, c);
    const pending = opts.pendingCardCollapsed?.get(c.card_id);
    return {
      id: c.card_id,
      name: c.name,
      order: c.order,
      collapsed: pending ? pending.collapsed : Boolean(c.collapsed),
      note: c.note || "",
      defaultCwd: computeCardDefaultCwd(state, c, opts.fallbackCwd),
    };
  });

  // Pre-aggregate hosted task 15m buckets per session_key.
  const snapTasks = ((usageSnap?.tasks ?? {}) as unknown) as Record<
    string,
    Record<string, unknown>
  >;
  const snapMain = ((usageSnap?.main_sessions ?? {}) as unknown) as Record<
    string,
    Record<string, unknown>
  >;
  const turns24hMap =
    (usageSnap as unknown as { session_turns_24h?: Record<string, unknown> })
      ?.session_turns_24h ?? null;
  const hostedBucketsBySession = new Map<string, Array<[number, number]>>();
  for (const tu of Object.values(snapTasks)) {
    if (!tu || typeof tu !== "object") continue;
    const sk = typeof tu.session_key === "string" ? tu.session_key : "";
    if (!sk || tu.is_native_subagent) continue;
    const tb = normalizeBucketsTo15m(tu);
    if (tb.length > 0) {
      hostedBucketsBySession.set(
        sk,
        mergeBuckets15m(hostedBucketsBySession.get(sk) ?? [], tb)
      );
    }
  }

  const emittedSessionKeys = new Set<string>();
  const convs: ScoreConv[] = [];

  const emitSessionConv = (
    sess: SessionRecord,
    cardId: string | null,
    cardObj?: CardRecord
  ): void => {
    if (emittedSessionKeys.has(sess.session_key)) {
      return;
    }
    emittedSessionKeys.add(sess.session_key);
    const term = sess.term_id ? state.terminals?.[sess.term_id] ?? null : null;
    const pendingReopen = resolveLivePendingReopenTerminal(state, sess);
    const effectiveTerm =
      term && !term.closed ? term : pendingReopen ?? term;
    const isClosed =
      Boolean(sess.closed || sess.status === "closed") && !pendingReopen;
    const isLiveInteractive = isLiveLoaInteractiveSession(state, sess);
    const mainRec = snapMain[sess.session_key];
    const ownBuckets = normalizeBucketsTo15m(mainRec);
    const hostedBuckets = hostedBucketsBySession.get(sess.session_key) ?? [];
    const combinedBuckets = mergeBuckets15m(ownBuckets, hostedBuckets);

    if (sess.transcript_path) {
      digestCache.scheduleAsksLoad(
        sess.cli,
        sess.transcript_path,
        opts.onAsksReady,
        sess.session_id
      );
    }
    const rawAsks = sess.transcript_path
      ? digestCache.getCachedAsks(
          sess.cli,
          sess.transcript_path,
          sess.session_id
        )
      : [];
    const asks =
      rawAsks.length > MAX_SCORE_ASKS
        ? rawAsks.slice(-MAX_SCORE_ASKS)
        : rawAsks;

    const latestPromptInfo = opts.readLatestPrompt?.(
      sess.cli,
      sess.transcript_path
    );
    // `asks` holds only what the person typed; the raw latest prompt may be an agent's brief.
    const latestPrompt =
      [...asks].reverse().find((a) => isHumanPrompt(a[1]))?.[1] ||
      latestPromptInfo?.previewText?.trim() ||
      (sess.extra && typeof sess.extra.latest_prompt_preview === "string"
        ? sess.extra.latest_prompt_preview.trim()
        : "");

    const rawTurns24h =
      turns24hMap && typeof turns24hMap[sess.session_key] === "number"
        ? (turns24hMap[sess.session_key] as number)
        : typeof mainRec?.turns_24h === "number"
        ? (mainRec.turns_24h as number)
        : sess.extra && typeof sess.extra.turns_24h === "number"
        ? (sess.extra.turns_24h as number)
        : null;

    const quickSend = cardObj
      ? buildQuickSendRowModel(
          state,
          cardObj,
          sess,
          opts.pinnedQuickSendTargets
        )
      : null;

    const isBound =
      (sess.binding_state === "locked" &&
        Boolean(sess.term_id) &&
        !term?.closed) ||
      pendingReopen !== null;

    convs.push({
      id: sess.session_key,
      cli: normalizeScoreCli(sess.cli),
      card: cardId,
      title: resolveSessionDisplayLabelFromState(state, sess.session_key),
      closed: isClosed,
      turns:
        typeof sess.turn_count === "number" && Number.isFinite(sess.turn_count)
          ? sess.turn_count
          : 0,
      b: combinedBuckets,
      share: numOrNull(mainRec?.weekly_share_pct),
      cost: numOrNull(mainRec?.total_cost_usd),
      asks,
      liveRunning: Boolean(
        !isClosed &&
          sess.status === "running" &&
          !isTaskOrphanSession(state, sess) &&
          !effectiveTerm?.closed
      ),
      unread: Boolean(
        isLiveInteractive &&
          (sess.unseen_reply || sess.status === "your_turn")
      ),
      approvalPending: Boolean(
        !isClosed &&
          sess.cli !== "agy" &&
          (sess.approval_pending || sess.status === "waiting_for_approval")
      ),
      approvalSummary: sess.approval_summary ?? null,
      lastEventAt: parseIsoSec(sess.last_event_at ?? sess.updated_at),
      turns24h: numOrNull(rawTurns24h),
      note: typeof sess.note === "string" ? sess.note : "",
      latestPrompt: latestPrompt || undefined,
      termId: effectiveTerm?.term_id ?? sess.term_id ?? null,
      isPendingTerminal: false,
      canLocate: !isClosed && !isBound,
      canReopen: isClosed,
      canSend: Boolean(sess.turn_count > 0 && !isClosed),
      quickSend: quickSend
        ? {
            targetKey: quickSend.targetKey,
            mainLabel: quickSend.mainLabel,
            mainTooltip: quickSend.mainTooltip,
            disabled: quickSend.disabled,
          }
        : null,
      fresh: Boolean(
        !isClosed &&
          sess.turn_count === 0 &&
          parseIsoSec(sess.created_at) !== null &&
          nowSec - (parseIsoSec(sess.created_at) ?? 0) < 1800
      ),
    });
  };

  for (const card of orderedCards) {
    for (const memberKey of card.members ?? []) {
      if (memberKey.startsWith("term:")) {
        const tid = memberKey.slice(5);
        const term = state.terminals?.[tid];
        if (!term) continue;
        if (term.session_key && state.sessions?.[term.session_key]) {
          emitSessionConv(
            state.sessions[term.session_key],
            card.card_id,
            card
          );
          continue;
        }
        if (term.closed) continue;
        convs.push({
          id: memberKey,
          cli: normalizeScoreCli(term.cli ?? "claude"),
          card: card.card_id,
          title: term.label || memberKey,
          closed: false,
          turns: 0,
          b: [],
          asks: [],
          liveRunning: false,
          unread: false,
          approvalPending: false,
          note: "",
          termId: tid,
          isPendingTerminal: true,
          canLocate: false,
          canReopen: false,
          canSend: false,
          quickSend: null,
          fresh: true,
        });
        continue;
      }
      const sess = state.sessions?.[memberKey];
      if (!sess) continue;
      emitSessionConv(sess, card.card_id, card);
    }
  }

  // Uncarded live interactive sessions (rendered in "自由 CLI", card: null).
  // Strictly exclude dead/unbound historical sessions without a live terminal (they remain reachable via "加入已有对话…").
  const activeTaskOwnerSessions = new Set<string>();
  for (const t of Object.values(state.tasks ?? {})) {
    if (!t || !t.task_id) continue;
    if (String(t.title ?? "").startsWith("[RT ")) continue;
    if (isActiveTaskStatus(getEffectiveTaskStatus(t)) && t.parent_session_key) {
      activeTaskOwnerSessions.add(t.parent_session_key);
    }
  }
  const uncardedSessions = Object.values(state.sessions ?? {})
    .filter((s): s is SessionRecord => Boolean(s && s.session_key))
    .filter((s) => !emittedSessionKeys.has(s.session_key))
    .filter((s) => isRecognisedCliKind(s.cli))
    .filter((s) => !isTaskOrphanSession(state, s))
    .filter((s) => !isNativeSubagentSession(s))
    .filter((s) => {
      if (isLiveLoaInteractiveSession(state, s)) {
        return true;
      }
      if (s.closed || s.status === "closed") {
        return false;
      }
      const term = s.term_id ? state.terminals?.[s.term_id] : undefined;
      if (term && !term.closed) {
        return true;
      }
      if (activeTaskOwnerSessions.has(s.session_key)) {
        return true;
      }
      return false;
    })
    .sort((a, b) => {
      const ta = String(a.last_event_at || a.updated_at || a.created_at || "");
      const tb = String(b.last_event_at || b.updated_at || b.created_at || "");
      return tb.localeCompare(ta) || a.session_key.localeCompare(b.session_key);
    });
  for (const sess of uncardedSessions) {
    emitSessionConv(sess, null);
  }

  // Also include uncarded pending terminals not bound to any session or card.
  for (const term of Object.values(state.terminals ?? {})) {
    if (
      !term ||
      term.closed ||
      term.session_key ||
      (term.expected_session_key &&
        resolveLivePendingReopenTerminal(
          state,
          state.sessions?.[term.expected_session_key]
        ) === term) ||
      (term.card_id && cardById.has(term.card_id)) ||
      !isRecognisedCliKind(term.cli)
    ) {
      continue;
    }
    const id = `term:${term.term_id}`;
    if (convs.some((c) => c.id === id)) continue;
    convs.push({
      id,
      cli: normalizeScoreCli(term.cli),
      card: null,
      title: term.label || id,
      closed: false,
      turns: 0,
      b: [],
      asks: [],
      liveRunning: false,
      unread: false,
      approvalPending: false,
      termId: term.term_id,
      isPendingTerminal: true,
      canLocate: false,
      canReopen: false,
      canSend: false,
      quickSend: null,
      fresh: true,
    });
  }

  // Roundtables & included task/work exclusions.
  const rtUiModels =
    opts.roundtables ??
    buildAllRoundtableUiModels(
      state,
      opts.roundtableInspectCache,
      opts.usageSnapshot
    );
  const { taskIds: rtTaskIds, workIds: rtWorkIds } =
    collectRoundtableIncludedIds(rtUiModels);

  const effWorks = buildEffectiveWorksView(state);
  const rawTasks = Object.values(state.tasks ?? {}).filter(
    (t): t is TaskRecord => Boolean(t && t.task_id)
  );

  // Build tasks list, excluding roundtable internal tasks.
  const tasks: ScoreTask[] = [];
  for (const t of rawTasks) {
    if (String(t.title ?? "").startsWith("[RT ")) {
      continue;
    }
    if (
      t.roundtable_id ||
      rtTaskIds.has(t.task_id) ||
      (t.work_id && rtWorkIds.has(t.work_id)) ||
      findActiveRoundtableMemberLock(state, t.task_id, t.work_id)
    ) {
      continue;
    }
    const stSec =
      parseIsoSec(t.started_at) ?? parseIsoSec(t.created_at) ?? null;
    if (stSec === null) {
      continue;
    }
    const effStatus = getEffectiveTaskStatus(t);
    const active = isActiveTaskStatus(effStatus);
    const enSec = active
      ? null
      : parseIsoSec(t.ended_at) ?? parseIsoSec(t.updated_at) ?? stSec;
    const dlSec = parseIsoSec(t.deadline_at);

    const wid =
      (typeof t.work_id === "string" && t.work_id.trim()) ||
      effWorks.roundToWorkId.get(t.task_id) ||
      t.task_id;
    const workEntry = effWorks.worksById.get(wid);
    const userOwned = isTaskUserOwned(state, t, effWorks);
    const ownerRef = workEntry?.ownerRef ?? null;
    const ownerSession =
      t.parent_session_key ??
      (ownerRef?.kind === "session" ? ownerRef.id : ownerRef?.session_key ?? null);
    const cardId =
      t.card_id ??
      workEntry?.cardId ??
      (ownerRef?.kind === "card" ? ownerRef.id : null) ??
      null;

    const tu = snapTasks[t.task_id];
    const buckets = normalizeBucketsTo15m(tu);
    const share =
      numOrNull(tu?.weekly_share_pct) ??
      numOrNull((t.usage as Record<string, unknown> | null | undefined)?.weekly_share_pct);

    const inboxSummary = computeTaskInboxSummary(t, nowMs);
    const inboxList = Array.isArray(t.inbox)
      ? t.inbox.map((m) => ({
          message_id: m.message_id,
          text: m.text,
          delivered_at: m.delivered_at ?? null,
          created_at: m.created_at,
        }))
      : undefined;

    const lastWriteMs = opts.taskLastWriteMsById?.get(t.task_id) ?? null;
    const lastWriteAt =
      typeof lastWriteMs === "number" && Number.isFinite(lastWriteMs)
        ? Math.trunc(lastWriteMs / 1000)
        : null;

    const cachedLog = digestCache.getCachedTaskProgress(t.task_id);
    const isNote = isNoteTaskCli(t.cli);
    const isUnread = Boolean(userOwned && unreadSet.has(t.task_id));
    const hasSession = Boolean(t.session_key || t.native_session_id);

    tasks.push({
      id: t.task_id,
      workId: wid,
      cli: normalizeScoreCli(t.cli),
      role:
        t.role === "commander"
          ? "commander"
          : t.role === "reviewer"
          ? "reviewer"
          : "worker",
      title: (t.title || "").trim() || t.task_id,
      st: stSec,
      en: enSec,
      dl: dlSec,
      status: effStatus,
      parent: t.parent_task_id || "",
      owner: ownerSession ?? null,
      card: cardId,
      sess: t.session_key || wid || t.task_id,
      round: t.round_index ?? t.round_no ?? 1,
      b: buckets,
      ...(t.error_reason ? { err: String(t.error_reason).slice(0, 120) } : {}),
      ...(cachedLog ? { log: cachedLog } : {}),
      share,
      unread: isUnread,
      userOwned,
      ownerUnverified: Boolean(ownerRef?.kind === "owner_unverified"),
      lastWriteAt,
      ...(t.last_message_excerpt
        ? { excerpt: String(t.last_message_excerpt).slice(0, 320) }
        : {}),
      ...(inboxList && inboxList.length > 0 ? { inbox: inboxList } : {}),
      inboxUnackedCount: inboxSummary.inboxUnackedCount,
      canSendMessage: inboxSummary.canSendMessage,
      canFollowUp: !isNote && String(t.cli) !== "claude",
      canCancel: active && !isNote,
      canTakeOver: !active && hasSession && !isNote,
      isNoteTask: isNote,
      partialPermissionDenied: Boolean(t.partial_permission_denied),
      ...(t.permission_warning
        ? { permissionWarning: String(t.permission_warning) }
        : {}),
      resultPath: t.result_path ?? null,
      approvalSummary:
        effStatus === "waiting_approval"
          ? t.blocking_reason?.reason || t.last_message_excerpt || null
          : null,
    });
  }
  tasks.sort((a, b) => a.st - b.st || a.id.localeCompare(b.id));

  // Build roundtables.
  const rts: ScoreRoundtable[] = rtUiModels.map((rtVm) => {
    const rawRt: RoundtableIndexRecord | undefined =
      state.roundtables?.[rtVm.roundtableId];
    const hostPid = String(
      rawRt?.host?.participant_id ?? rtVm.hostParticipantId ?? "claude"
    );
    const whoCli: Record<string, CliKind> = {
      [hostPid]: normalizeScoreCli(rawRt?.host?.cli ?? "claude"),
    };
    for (const [pid, rev] of Object.entries(rawRt?.reviewers ?? {})) {
      whoCli[pid] = normalizeScoreCli(rev?.cli ?? rev?.to ?? pid);
    }
    for (const p of rtVm.participants) {
      if (!whoCli[p.participantId]) {
        whoCli[p.participantId] = normalizeScoreCli(p.cli);
      }
    }

    const artifactDir = String(rawRt?.artifact_dir ?? "")
      .trim()
      .replace(/^\\\\\?\\/, "");
    const conclusionPath =
      typeof rawRt?.conclusion_path === "string" && rawRt.conclusion_path.trim()
        ? rawRt.conclusion_path.trim().replace(/^\\\\\?\\/, "")
        : artifactDir
        ? path.join(artifactDir, "conclusion.md")
        : "";
    const cachedPts = conclusionPath
      ? digestCache.getCachedRoundtablePoints(conclusionPath)
      : undefined;

    const pts: ScoreRoundtablePoint[] =
      cachedPts && cachedPts.length > 0
        ? cachedPts
        : rtVm.propositions.map((prop) => {
            const nonAccept: Record<string, string> = {};
            for (const [pid, v] of Object.entries(prop.votesByParticipant)) {
              if (v.vote && v.vote !== "accept" && v.vote !== "—") {
                nonAccept[whoCli[pid] ?? normalizeScoreCli(pid)] = v.vote;
              }
            }
            return [prop.id, prop.text, nonAccept];
          });

    const rounds: ScoreRoundtableRound[] = (rawRt?.rounds ?? []).map((rnd) => {
      const n = Number(rnd.number ?? 1);
      const at: Record<string, number | null> = {};
      const hostCli = whoCli[hostPid] ?? "claude";
      if (rnd.host_answer?.sealed_at) {
        at[hostCli] = parseIsoSec(rnd.host_answer.sealed_at);
      }
      const launchTimes: number[] = [];
      for (const [pid, attList] of Object.entries(rnd.attempts ?? {})) {
        if (!Array.isArray(attList) || attList.length === 0) {
          continue;
        }
        const cliKey = whoCli[pid] ?? normalizeScoreCli(pid);
        const firstLaunch = parseIsoSec(
          attList[0]?.launched_at ?? attList[0]?.started_at
        );
        if (firstLaunch !== null) {
          launchTimes.push(firstLaunch);
        }
        const lastDone = parseIsoSec(
          attList[attList.length - 1]?.completed_at ??
            attList[attList.length - 1]?.ended_at
        );
        if (lastDone !== null || !(cliKey in at)) {
          at[cliKey] = lastDone;
        }
      }

      const say: Record<string, string> = {};
      const why: Record<string, Record<string, string>> = {};
      if (artifactDir && n > 0) {
        const padRound = String(n).padStart(3, "0");
        for (const [pid, cliKey] of Object.entries(whoCli)) {
          const candPaths: string[] = [];
          if (
            pid === hostPid &&
            rnd.host_answer &&
            typeof rnd.host_answer.artifact_rel === "string" &&
            rnd.host_answer.artifact_rel.trim()
          ) {
            candPaths.push(path.join(artifactDir, rnd.host_answer.artifact_rel));
          }
          candPaths.push(
            path.join(artifactDir, "rounds", padRound, "answers", `${pid}.md`)
          );
          for (const p of candPaths) {
            const stCached = digestCache.getCachedRoundtableStance(p);
            if (stCached) {
              if (stCached.say) say[cliKey] = stCached.say;
              if (Object.keys(stCached.why).length > 0) why[cliKey] = stCached.why;
              break;
            }
          }
        }
      }

      const roundSt =
        launchTimes.length > 0
          ? Math.min(...launchTimes)
          : parseIsoSec(rnd.started_at ?? rnd.created_at) ?? null;
      return { n, st: roundSt, at, say, why };
    });

    const rtSt =
      parseIsoSec(rawRt?.created_at) ??
      rounds.find((r) => r.st !== null)?.st ??
      nowSec;
    const rtEn = rtVm.isTerminal
      ? parseIsoSec(rawRt?.finished_at) ??
        parseIsoSec(rawRt?.updated_at) ??
        nowSec
      : null;

    const curveSources: Array<[string, Record<string, unknown> | null | undefined]> = [];
    const hostSessionKey = rawRt?.host?.owner_session_key;
    if (hostSessionKey) {
      curveSources.push([
        whoCli[hostPid],
        usageSnap?.main_sessions?.[hostSessionKey] as Record<string, unknown> | undefined,
      ]);
    }
    const curveTaskIds = new Set<string>();
    for (const rnd of rawRt?.rounds ?? []) {
      for (const [pid, attList] of Object.entries(rnd.attempts ?? {})) {
        for (const att of Array.isArray(attList) ? attList : []) {
          const taskId = att?.task_id;
          if (!taskId || curveTaskIds.has(taskId)) {
            continue;
          }
          curveTaskIds.add(taskId);
          curveSources.push([
            whoCli[pid] ?? normalizeScoreCli(pid),
            usageSnap?.tasks?.[taskId] as Record<string, unknown> | undefined,
          ]);
        }
      }
    }
    const cv = buildRoundtableCurves(
      curveSources,
      rtSt,
      rtEn ?? nowSec,
      parseIsoSec(usageSnap?.captured_at) ?? nowSec
    );

    return {
      id: rtVm.roundtableId,
      title: rtVm.title,
      card: rtVm.cardId ?? null,
      st: rtSt,
      en: rtEn,
      status: rtVm.status,
      outcome: rtVm.outcome,
      currentRound: rtVm.currentRound,
      maxRounds: rtVm.maxRounds,
      isTerminal: rtVm.isTerminal,
      openBlockers: rtVm.openBlockers,
      resolvedIssues: rtVm.resolvedIssues,
      costSummaryText: rtVm.costSummaryText,
      projectedNextRoundText: rtVm.projectedNextRoundText,
      continuationCommand: rtVm.continuationCommand,
      participants: rtVm.participants.map((p) => ({
        participantId: p.participantId,
        cli: normalizeScoreCli(p.cli),
        isHost: p.isHost,
        state: p.state,
        stateLabel: p.stateLabel,
        detached: p.detached,
        taskId: p.taskId,
        costText: p.costText,
        latestExcerpt: p.latestExcerpt,
      })),
      pts,
      rounds,
      ...(Object.keys(cv).length > 0 ? { cv } : {}),
      issues: rtVm.issues as unknown as Array<Record<string, unknown>>,
      propositions: rtVm.propositions as unknown as Array<Record<string, unknown>>,
      evidence: rtVm.evidence as unknown as Array<Record<string, unknown>>,
      experiments: rtVm.experiments as unknown as Array<Record<string, unknown>>,
    };
  });

  // Build quota (Claude, Codex, agy Gemini ONLY).
  const quotaRes = buildScoreQuota(opts.usageSnapshot);

  // Build handoffs from history.
  const historyList = Array.isArray(state.history) ? state.history : [];
  const hand: ScoreHandoff[] = historyList
    .slice(-MAX_SCORE_HANDOFFS)
    .map((h) => ({
      at: parseIsoSec(h.timestamp) ?? 0,
      src: h.source_key,
      dst: h.target_key,
      srcLabel: resolveSessionDisplayLabelFromState(
        state,
        h.source_key,
        h.source_label
      ),
      dstLabel: resolveSessionDisplayLabelFromState(
        state,
        h.target_key,
        h.target_label
      ),
      turns: Array.isArray(h.turns) ? h.turns : [],
    }))
    .filter((h) => h.at > 0);

  // Build staged batches & live receipts.
  const staged: ScoreStagedBatch[] = [];
  const seenBatchIds = new Set<string>();
  const allBatches: BatchRecord[] = [
    ...Object.values(state.batches ?? {}),
    ...Object.values(state.pending_receipts ?? {}),
  ];
  for (const b of allBatches) {
    if (!b || !b.batch_id || seenBatchIds.has(b.batch_id)) {
      continue;
    }
    if (b.status !== "staged" && !isLiveReceiptBatch(b, state)) {
      continue;
    }
    seenBatchIds.add(b.batch_id);
    const resolvedTarget = resolveSessionDisplayLabelFromState(
      state,
      b.target_key,
      b.target_label
    );
    const items = (b.items ?? []).map((it) => ({
      itemId: it.item_id,
      sourceKey: it.source_key,
      sourceLabel: resolveSessionDisplayLabelFromState(
        state,
        it.source_key,
        it.source_label
      ),
      turnsText:
        Array.isArray(it.turns) && it.turns.length > 0
          ? `#${it.turns.join(",")}`
          : "",
      modeLabel:
        it.mode === "full_qa"
          ? "问答全文"
          : it.mode === "independent_review"
          ? "独立审查"
          : "只带索引",
      canModify: b.status === "staged" && it.item_status === "staged",
      rewindWarning: it.rewind_warning ?? undefined,
    }));
    const targetSess = state.sessions?.[b.target_key];
    const targetClosed = Boolean(
      targetSess?.closed || targetSess?.status === "closed"
    );
    staged.push({
      batchId: b.batch_id,
      revision: b.revision ?? 1,
      targetKey: b.target_key,
      targetLabel: resolvedTarget,
      status: b.status,
      statusChipText: b.needs_reconfirm
        ? "需要重新确认"
        : b.status === "verifying"
        ? "核对中"
        : b.status === "unconfirmed"
        ? "未确认"
        : b.status === "interrupted"
        ? "已中断"
        : b.status === "attached"
        ? "已附"
        : "待附",
      attachedReceiptText:
        items.length > 0
          ? `${items[0].sourceLabel} ${items[0].turnsText} → ${resolvedTarget}`.trim()
          : resolvedTarget,
      needsReconfirm: Boolean(b.needs_reconfirm),
      closedPendingNotice:
        targetClosed && b.status === "staged"
          ? "原终端已关 · 打开后会跟过去"
          : undefined,
      canModify: b.status === "staged",
      canViewReceipt: b.status !== "staged",
      canReverify: b.status === "verifying" || b.status === "unconfirmed",
      canDismiss: b.status === "unconfirmed" || b.status === "attached",
      items,
    });
  }

  return {
    t0,
    now: nowSec,
    cards,
    convs,
    tasks,
    rts,
    quota: quotaRes.quota,
    hand,
    live: true,
    windowHours,
    instrumentThresholds: {
      claude: {
        rate_p50: thresholds.claude.rate_p50,
        rate_p75: thresholds.claude.rate_p75,
        total_p75: thresholds.claude.total_p75,
      },
      codex: {
        rate_p50: thresholds.codex.rate_p50,
        rate_p75: thresholds.codex.rate_p75,
        total_p75: thresholds.codex.total_p75,
      },
      agy: {
        rate_p50: thresholds.agy.rate_p50,
        rate_p75: thresholds.agy.rate_p75,
        total_p75: thresholds.agy.total_p75,
      },
    },
    paused: Boolean(opts.paused ?? state.paused),
    restartBannerText: opts.restartBannerText ?? "",
    readiness: opts.readiness ?? null,
    installedClis: opts.installedClis ?? null,
    launchClis: opts.launchClis,
    supportsDelegation: opts.supportsDelegation,
    roster: opts.roster
      ? opts.roster.map((r) => ({
          canonical: r.canonical,
          cli: r.cli,
          label: r.label,
        }))
      : undefined,
    openDelegateForm: opts.openDelegateForm ?? null,
    delegateRoster: opts.delegateRoster,
    delegateResumeOptions: opts.delegateResumeOptions,
    rosterUnavailable: opts.rosterUnavailable,
    openFollowUp: opts.openFollowUp ?? null,
    openSendToTask: opts.openSendToTask ?? null,
    openQuickSendPicker: opts.openQuickSendPicker ?? null,
    quickSendPickerTargets: opts.quickSendPickerTargets,
    quickSendFeedback: opts.quickSendFeedback ?? null,
    staged,
    roundtableUi: opts.roundtableUi,
    quotaError: opts.quotaError ?? quotaRes.quotaError,
    quotaUnavailable: quotaRes.quotaUnavailable,
  };
}
