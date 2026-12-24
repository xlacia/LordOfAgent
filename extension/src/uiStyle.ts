import * as crypto from "crypto";
import * as vscode from "vscode";
import {
  BatchRecord,
  CliKind,
  HubState,
  SessionRecord,
  TaskRecord,
  UsageSnapshotResult,
} from "./types";

export type UiStyle = "score" | "merged" | "classic";
export type ModernUiStyle = "score" | "merged";
export type ScoreWindowHours = 3 | 8 | 24;

export const MODERN_UI_STYLES: readonly ModernUiStyle[] = ["score", "merged"];
export const SCORE_WINDOW_MEMENTO_KEY = "lordOfAgent.scoreWindowHours";

export function normalizeScoreWindowHours(raw: unknown): ScoreWindowHours {
  const n = Number(raw);
  if (n === 3 || n === 24) {
    return n;
  }
  return 8;
}

export function isModernUiStyle(style: unknown): style is ModernUiStyle {
  return style === "score" || style === "merged";
}

export function normalizeUiStyle(
  raw: unknown,
  fallback: UiStyle = "score"
): UiStyle {
  if (raw === "tiles") {
    return "score";
  }
  if (raw === "score" || raw === "merged" || raw === "classic") {
    return raw;
  }
  return fallback;
}

const UI_STYLE_FALLBACK_KEY = "lordOfAgent.uiStyle.fallback";
let uiStyleMemento: vscode.Memento | undefined;

export function initUiStyleStore(memento: vscode.Memento | undefined): void {
  uiStyleMemento = memento;
}

export function readStoredUiStyle(): ModernUiStyle | undefined {
  const stored = uiStyleMemento?.get<unknown>(UI_STYLE_FALLBACK_KEY);
  if (stored === "tiles") {
    return "score";
  }
  return isModernUiStyle(stored) ? stored : undefined;
}

/**
 * Save the chosen style. After a hot update VS Code has not registered the new
 * setting key until the window reloads, so a rejected settings write is kept in
 * extension storage and dropped again once a settings write succeeds.
 */
export async function persistUiStyle(style: ModernUiStyle): Promise<void> {
  try {
    await vscode.workspace
      .getConfiguration("lordOfAgent")
      .update("uiStyle", style, vscode.ConfigurationTarget.Global);
  } catch {
    await uiStyleMemento?.update(UI_STYLE_FALLBACK_KEY, style);
    return;
  }
  if (readStoredUiStyle() !== undefined) {
    await uiStyleMemento?.update(UI_STYLE_FALLBACK_KEY, undefined);
  }
}

/**
 * Resolve the active UI style.
 * - Production default: "score".
 * - Legacy "tiles" migrates transparently to "score".
 * - Unit tests (`LORDOFAGENT_TEST_MODE === "1"`) default to "classic" unless an
 *   explicit option, `LORDOFAGENT_UI_STYLE`, or mocked `lordOfAgent.uiStyle`
 *   value is provided, so existing tests continue covering `classic`.
 */
export function resolveConfiguredUiStyle(explicit?: unknown): UiStyle {
  if (explicit === "tiles") {
    return "score";
  }
  if (explicit === "score" || explicit === "merged" || explicit === "classic") {
    return explicit;
  }
  const envOverride = (process.env.LORDOFAGENT_UI_STYLE ?? "").trim();
  if (envOverride === "tiles") {
    return "score";
  }
  if (
    envOverride === "score" ||
    envOverride === "merged" ||
    envOverride === "classic"
  ) {
    return envOverride;
  }
  const fallback: UiStyle =
    process.env.LORDOFAGENT_TEST_MODE === "1" ? "classic" : "score";
  try {
    const cfg = vscode.workspace?.getConfiguration?.("lordOfAgent");
    if (cfg) {
      if (typeof cfg.inspect === "function") {
        const insp = cfg.inspect<string>("uiStyle");
        const explicitVal =
          insp?.workspaceFolderValue ??
          insp?.workspaceValue ??
          insp?.globalValue;
        if (explicitVal === "tiles") {
          return "score";
        }
        if (
          explicitVal === "score" ||
          explicitVal === "merged" ||
          explicitVal === "classic"
        ) {
          return explicitVal;
        }
      }
      const stored = readStoredUiStyle();
      if (stored) {
        return stored;
      }
      if (typeof cfg.get === "function") {
        const val = cfg.get<string>("uiStyle", fallback);
        if (val === "tiles") {
          return "score";
        }
        if (val === "score" || val === "merged" || val === "classic") {
          return val;
        }
      }
    }
  } catch {
    // Ignore configuration read errors and use fallback.
  }
  return fallback;
}

export function serializeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface ModernWebviewShellOptions {
  webview: vscode.Webview;
  extensionUri: vscode.Uri;
  surface: "monitor" | "sidebar";
  style: ModernUiStyle;
  title: string;
  initialPayload: unknown;
}

/**
 * Shared strict-CSP HTML shell for both `score` and `merged` styles across Monitor and Sidebar.
 * Loads both stylesheets with the inactive one disabled so switching between `score` and `merged`
 * happens instantaneously inside the same webview without reload, preserving folds, drafts & scroll.
 */
export function buildModernWebviewHtml(opts: ModernWebviewShellOptions): string {
  const nonce = crypto.randomBytes(16).toString("hex");
  const { webview, extensionUri, surface, style, title, initialPayload } = opts;
  const uiUri = (...parts: string[]): string =>
    webview
      .asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "ui", ...parts))
      .toString();

  const scoreCss = uiUri("score.css");
  const mergedCss = uiUri("merged.css");
  const rulesJs = uiUri("layoutRules.js");
  const instrumentsJs = uiUri("instruments.js");
  const scoreJs = uiUri("score.js");
  const mergedJs = uiUri("merged.js");
  const sharedJs = uiUri("shared.js");
  const serializedInitial = serializeInlineJson(initialPayload);
  const csp = [
    "default-src 'none'",
    `img-src ${webview.cspSource} data:`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}'`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");

  return `<!doctype html>
<html lang="zh-CN" data-ui-style="${style}" data-surface="${surface}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>${escapeHtmlAttr(title)}</title>
<link rel="stylesheet" id="loa-style-score" href="${escapeHtmlAttr(scoreCss)}"${
    style === "score" ? "" : " disabled"
  }>
<link rel="stylesheet" id="loa-style-merged" href="${escapeHtmlAttr(mergedCss)}"${
    style === "merged" ? "" : " disabled"
  }>
</head>
<body class="loa-body ${surface}" data-ui-style="${style}" data-surface="${surface}">
<div id="loa-root" class="loa-root" data-surface="${surface}"></div>
<div id="loa-menu" class="loa-ctx-menu" role="menu" hidden></div>
<div id="loa-tooltip" class="loa-tooltip" role="tooltip" hidden></div>
<div id="loa-modal-backdrop" class="loa-modal-backdrop" hidden></div>
<div id="loa-toast" class="loa-toast" role="status" aria-live="polite" hidden></div>
<script nonce="${nonce}">window.__LOA_BOOT__=${serializedInitial};</script>
<script nonce="${nonce}" src="${escapeHtmlAttr(rulesJs)}"></script>
<script nonce="${nonce}" src="${escapeHtmlAttr(instrumentsJs)}"></script>
<script nonce="${nonce}" src="${escapeHtmlAttr(scoreJs)}"></script>
<script nonce="${nonce}" src="${escapeHtmlAttr(mergedJs)}"></script>
<script nonce="${nonce}" src="${escapeHtmlAttr(sharedJs)}"></script>
</body>
</html>`;
}

/**
 * Resolve 24h user turn counts per card strictly from the core usage snapshot
 * (zero synchronous disk reads in the extension host).
 * Counts ONLY the card's main conversation (the hero), never substituting another member.
 * Unknown stays `null` (and gets floor size 0.4 in layoutRules.js).
 */
export function buildCardTurns24hMap(
  state: HubState,
  usageSnapshot?: UsageSnapshotResult | null
): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  const cards = Array.isArray(state.cards) ? state.cards : [];
  const snapObj =
    usageSnapshot && usageSnapshot.ok
      ? (usageSnapshot as unknown as Record<string, unknown>)
      : null;
  const turnsMap =
    snapObj && snapObj.session_turns_24h && typeof snapObj.session_turns_24h === "object"
      ? (snapObj.session_turns_24h as Record<string, unknown>)
      : null;
  const mainSessions =
    snapObj && snapObj.main_sessions && typeof snapObj.main_sessions === "object"
      ? (snapObj.main_sessions as Record<string, Record<string, unknown>>)
      : null;

  for (const card of cards) {
    if (!card || !card.card_id) {
      continue;
    }
    const members = Array.isArray(card.members) ? card.members : [];
    // Card's main conversation is strictly its first valid session member (the hero).
    const mainKey = members.find((m) => Boolean(state.sessions?.[m])) ?? null;
    if (!mainKey) {
      out[card.card_id] = null;
      continue;
    }
    let resolved: number | null = null;
    if (turnsMap && typeof turnsMap[mainKey] === "number" && Number.isFinite(turnsMap[mainKey])) {
      resolved = Math.max(0, Math.trunc(turnsMap[mainKey] as number));
    } else if (
      mainSessions?.[mainKey] &&
      typeof mainSessions[mainKey].turns_24h === "number" &&
      Number.isFinite(mainSessions[mainKey].turns_24h)
    ) {
      resolved = Math.max(0, Math.trunc(mainSessions[mainKey].turns_24h as number));
    } else {
      const extra = state.sessions?.[mainKey]?.extra;
      if (extra && typeof extra === "object") {
        const raw = (extra as Record<string, unknown>).turns_24h;
        if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
          resolved = Math.trunc(raw);
        }
      }
    }
    out[card.card_id] = resolved;
  }
  return out;
}

/**
 * Resolve a human-readable session display label from HubState, avoiding raw short hex IDs
 * such as "4a4dc52d" when a real label / title exists on the session record.
 */
export function resolveSessionDisplayLabelFromState(
  state: HubState,
  sessionKey: string | null | undefined,
  fallback?: string | null
): string {
  const cleanKey = String(sessionKey ?? "").trim();
  const rawFallback = String(fallback ?? "").trim();
  const looksHexId = (s: string): boolean => /^[0-9a-f]{6,12}$/i.test(s);

  let sess: SessionRecord | undefined = cleanKey
    ? state.sessions?.[cleanKey]
    : undefined;
  // When only a short hex prefix (e.g. "4a4dc52d") is available in handoff/receipt metadata,
  // resolve it against state.sessions by matching session_id or session_key prefix.
  if (!sess && rawFallback && looksHexId(rawFallback)) {
    const low = rawFallback.toLowerCase();
    for (const s of Object.values(state.sessions ?? {})) {
      if (!s) continue;
      const sid = String(s.session_id ?? "").toLowerCase();
      const sk = String(s.session_key ?? "").toLowerCase();
      if (sid.startsWith(low) || sk.includes(`:${low}`)) {
        sess = s;
        break;
      }
    }
  }

  const candidates: Array<string | null | undefined> = sess
    ? [sess.user_label, sess.label, sess.native_title, sess.first_prompt_title]
    : [];

  for (const cand of candidates) {
    const t = String(cand ?? "").trim();
    if (t && !looksHexId(t)) {
      return t;
    }
  }
  if (rawFallback && !looksHexId(rawFallback)) {
    return rawFallback;
  }
  for (const cand of candidates) {
    const t = String(cand ?? "").trim();
    if (t) {
      return t;
    }
  }
  return rawFallback || cleanKey;
}

/**
 * Determine whether a receipt batch should still be displayed as a live "已附" receipt.
 * Rule: "The receipt '已附' shows until the receiver finishes that turn, then moves into history."
 */
export function isLiveReceiptBatch(
  batch: BatchRecord | null | undefined,
  state: HubState
): boolean {
  if (!batch || !batch.target_key) {
    return false;
  }
  if (batch.status === "staged") {
    return false;
  }
  if (
    batch.status === "verifying" ||
    batch.status === "unconfirmed" ||
    batch.status === "interrupted"
  ) {
    return true;
  }
  if (batch.status === "attached") {
    const sess = state.sessions?.[batch.target_key];
    if (!sess || sess.closed || sess.status === "closed") {
      return false;
    }
    // If verified_at is set and receiver is no longer running that turn, the turn finished -> history only.
    if (sess.status !== "running") {
      return false;
    }
    if (
      typeof batch.attached_turn === "number" &&
      typeof sess.turn_count === "number" &&
      sess.turn_count > batch.attached_turn
    ) {
      return false;
    }
    return true;
  }
  return false;
}

export interface CliInstrumentThreshold {
  rate_p50: number;
  rate_p75: number;
  total_p75: number;
  rate_samples: number;
  total_samples: number;
  fallback_rate: boolean;
  fallback_total: boolean;
}

export type InstrumentThresholdsByCli = Record<CliKind, CliInstrumentThreshold>;

const FALLBACK_RATE_P50 = 6000;
const FALLBACK_RATE_P75 = 8000;
const FALLBACK_TOTAL_P75 = 500000;
const MIN_RELATIVE_SAMPLES = 10;

function percentileSorted(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const pos = Math.max(0, Math.min(sorted.length - 1, q * (sorted.length - 1)));
  const lo = Math.floor(pos);
  const hi = Math.min(sorted.length - 1, lo + 1);
  const frac = pos - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

function normalizeThresholdCli(raw: unknown): CliKind | null {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "claude" || s === "claude_note" || s === "claude_handoff" || s === "note_only") {
    return "claude";
  }
  if (s === "codex") return "codex";
  if (s === "agy") return "agy";
  return null;
}

/**
 * Resolve per-CLI relative thresholds (p50/p75 recent active rates, p75 finished task totals)
 * from `usageSnapshot.instrument_thresholds`, or compute directly from `usageSnapshot.tasks`
 * + `main_sessions` when reading an older snapshot on disk. Falls back to fixed thresholds
 * (6k / 8k tok/min, 500k total) whenever a CLI has fewer than 10 samples.
 */
export function resolveInstrumentThresholds(
  usageSnapshot: UsageSnapshotResult | null | undefined,
  state: HubState,
  nowMs: number = Date.now()
): InstrumentThresholdsByCli {
  const makeDefault = (): CliInstrumentThreshold => ({
    rate_p50: FALLBACK_RATE_P50,
    rate_p75: FALLBACK_RATE_P75,
    total_p75: FALLBACK_TOTAL_P75,
    rate_samples: 0,
    total_samples: 0,
    fallback_rate: true,
    fallback_total: true,
  });
  const out: InstrumentThresholdsByCli = {
    claude: makeDefault(),
    codex: makeDefault(),
    agy: makeDefault(),
  };
  if (!usageSnapshot || !usageSnapshot.ok) {
    return out;
  }
  const snapObj = usageSnapshot as unknown as Record<string, unknown>;
  const pre = snapObj.instrument_thresholds;
  if (pre && typeof pre === "object") {
    let valid = true;
    for (const cli of ["claude", "codex", "agy"] as const) {
      const entry = (pre as Record<string, unknown>)[cli];
      if (entry && typeof entry === "object") {
        const e = entry as Record<string, unknown>;
        if (
          typeof e.rate_p50 === "number" &&
          typeof e.rate_p75 === "number" &&
          typeof e.total_p75 === "number"
        ) {
          out[cli] = {
            rate_p50: e.rate_p50,
            rate_p75: e.rate_p75,
            total_p75: e.total_p75,
            rate_samples: Number(e.rate_samples ?? 0),
            total_samples: Number(e.total_samples ?? 0),
            fallback_rate: Boolean(e.fallback_rate),
            fallback_total: Boolean(e.fallback_total),
          };
          continue;
        }
      }
      valid = false;
    }
    if (valid) {
      return out;
    }
  }

  const nowSec = nowMs / 1000;
  const cutoffSec = nowSec - 7 * 86400;
  const ratesByCli: Record<CliKind, number[]> = { claude: [], codex: [], agy: [] };
  const totalsByCli: Record<CliKind, number[]> = { claude: [], codex: [], agy: [] };

  const collectBuckets = (cli: CliKind, obj: Record<string, unknown>): void => {
    const specs: Array<[string, number]> = [
      ["buckets_5m", 300],
      ["buckets_1m", 60],
      ["buckets_15m", 900],
    ];
    for (const [k, step] of specs) {
      const b = obj[k];
      if (Array.isArray(b) && b.length > 0) {
        for (const pt of b) {
          if (!Array.isArray(pt) || pt.length < 2) continue;
          const ts = Number(pt[0]);
          const wt = Number(pt[1]);
          if (
            Number.isFinite(ts) &&
            Number.isFinite(wt) &&
            wt > 0 &&
            ts >= cutoffSec &&
            ts + step <= nowSec
          ) {
            ratesByCli[cli].push((wt * 60) / step);
          }
        }
        return;
      }
    }
  };

  const tasksUsage =
    snapObj.tasks && typeof snapObj.tasks === "object"
      ? (snapObj.tasks as Record<string, Record<string, unknown>>)
      : {};
  const terminalStatuses = new Set([
    "completed",
    "completed_unconfirmed",
    "needs_review",
    "failed",
    "cancelled",
    "taken_over",
  ]);
  for (const [tid, tu] of Object.entries(tasksUsage)) {
    if (!tu || typeof tu !== "object") continue;
    const cli = normalizeThresholdCli(tu.cli ?? state.tasks?.[tid]?.cli);
    if (!cli) continue;
    collectBuckets(cli, tu);
    const tRec = state.tasks?.[tid];
    const st = String(tRec?.status ?? "").toLowerCase();
    if (terminalStatuses.has(st)) {
      const refIso = tRec?.ended_at || tRec?.updated_at || tRec?.created_at;
      const refMs = refIso ? Date.parse(refIso) : NaN;
      if (!Number.isFinite(refMs) || refMs / 1000 >= cutoffSec) {
        const tokObj = tu.tokens as Record<string, unknown> | undefined;
        let tot =
          tokObj && typeof tokObj.total === "number" && Number.isFinite(tokObj.total)
            ? tokObj.total
            : Number(tu.weighted_tokens ?? 0);
        if (Number.isFinite(tot) && tot > 0) {
          totalsByCli[cli].push(tot);
        }
      }
    }
  }
  const mainProfs =
    snapObj.main_sessions && typeof snapObj.main_sessions === "object"
      ? (snapObj.main_sessions as Record<string, Record<string, unknown>>)
      : {};
  for (const prof of Object.values(mainProfs)) {
    if (!prof || typeof prof !== "object") continue;
    const cli = normalizeThresholdCli(prof.cli);
    if (cli) collectBuckets(cli, prof);
  }

  for (const cli of ["claude", "codex", "agy"] as const) {
    const r = ratesByCli[cli].sort((a, b) => a - b);
    const t = totalsByCli[cli].sort((a, b) => a - b);
    const hasRate = r.length >= MIN_RELATIVE_SAMPLES;
    const hasTotal = t.length >= MIN_RELATIVE_SAMPLES;
    out[cli] = {
      rate_p50: hasRate ? Math.round(percentileSorted(r, 0.5) * 10) / 10 : FALLBACK_RATE_P50,
      rate_p75: hasRate ? Math.round(percentileSorted(r, 0.75) * 10) / 10 : FALLBACK_RATE_P75,
      total_p75: hasTotal ? Math.round(percentileSorted(t, 0.75) * 10) / 10 : FALLBACK_TOTAL_P75,
      rate_samples: r.length,
      total_samples: t.length,
      fallback_rate: !hasRate,
      fallback_total: !hasTotal,
    };
  }
  return out;
}

const MAX_EXPANDED_FINISHED_TASKS = 60;
const MAX_SPARK_BUCKETS = 96;

function compactBucketTupleList(
  rawBuckets: unknown,
  stepSec: number,
  maxCount = MAX_SPARK_BUCKETS
): { buckets: Array<[number, number]>; bucketStepSec: number } {
  if (!Array.isArray(rawBuckets) || rawBuckets.length === 0) {
    return { buckets: [], bucketStepSec: stepSec };
  }
  const clean: Array<[number, number]> = [];
  for (const b of rawBuckets) {
    if (!Array.isArray(b) || b.length < 2) continue;
    const ts = Number(b[0]);
    const val = Number(b[1]);
    if (Number.isFinite(ts) && Number.isFinite(val) && val >= 0) {
      clean.push([Math.trunc(ts), Math.round(val)]);
    }
  }
  const sliced = clean.length > maxCount ? clean.slice(-maxCount) : clean;
  return { buckets: sliced, bucketStepSec: stepSec };
}

export function extractCompactUsageBuckets(
  rec: Record<string, unknown> | null | undefined
): { buckets: Array<[number, number]>; bucketStepSec: number } {
  if (!rec || typeof rec !== "object") {
    return { buckets: [], bucketStepSec: 300 };
  }
  // Fine buckets are only retained for the latest hours, 15m ones span the whole run: use those
  // as soon as they give a readable curve, otherwise a long task shows only its tail.
  if (Array.isArray(rec.buckets_15m) && rec.buckets_15m.length >= 4) {
    return compactBucketTupleList(rec.buckets_15m, 900);
  }
  if (Array.isArray(rec.buckets_5m) && rec.buckets_5m.length > 0) {
    return compactBucketTupleList(rec.buckets_5m, 300);
  }
  if (Array.isArray(rec.buckets_1m) && rec.buckets_1m.length > 0) {
    return compactBucketTupleList(rec.buckets_1m, 60);
  }
  if (Array.isArray(rec.buckets_15m) && rec.buckets_15m.length > 0) {
    return compactBucketTupleList(rec.buckets_15m, 900);
  }
  return { buckets: [], bucketStepSec: 300 };
}

function slimUsageObj(u: unknown): Record<string, unknown> | null {
  if (!u || typeof u !== "object") return null;
  const r = u as Record<string, unknown>;
  const tok = r.tokens && typeof r.tokens === "object" ? (r.tokens as Record<string, unknown>) : null;
  return {
    isUnavailable: Boolean(r.isUnavailable),
    costUsd: typeof r.costUsd === "number" ? r.costUsd : null,
    costKnownUsd: typeof r.costKnownUsd === "number" ? r.costKnownUsd : null,
    hasUnpriced: Boolean(r.hasUnpriced),
    costText: typeof r.costText === "string" ? r.costText : null,
    weeklySharePct: typeof r.weeklySharePct === "number" ? r.weeklySharePct : null,
    weeklyShareText: typeof r.weeklyShareText === "string" ? r.weeklyShareText : null,
    tokensSummaryText: typeof r.tokensSummaryText === "string" ? r.tokensSummaryText : null,
    subtreeRollupText: typeof r.subtreeRollupText === "string" ? r.subtreeRollupText : null,
    tokens: tok
      ? {
          total: Number(tok.total ?? 0),
          input: Number(tok.input ?? 0),
          output: Number(tok.output ?? 0),
        }
      : null,
  };
}

function slimMonitorTreeNode(
  node: Record<string, unknown>,
  finishedExpanded: boolean,
  inFinishedFold = false
): Record<string, unknown> {
  const kind = String(node.kind ?? "task");
  if (kind === "finished_summary") {
    const rawKids = Array.isArray(node.children)
      ? (node.children as Record<string, unknown>[])
      : [];
    const keptKids = finishedExpanded
      ? rawKids.slice(0, MAX_EXPANDED_FINISHED_TASKS)
      : rawKids.filter((ch) => Boolean(ch && ch.isUnread));
    return {
      kind: "finished_summary",
      nodeKey: node.nodeKey,
      count: Number(node.count ?? rawKids.length),
      failedCount: Number(node.failedCount ?? 0),
      unreadCount: Number(node.unreadCount ?? 0),
      isExpanded: finishedExpanded,
      children: keptKids.map((ch) => slimMonitorTreeNode(ch, finishedExpanded, true)),
    };
  }
  const rawKids = Array.isArray(node.children)
    ? (node.children as Record<string, unknown>[])
    : [];
  const base: Record<string, unknown> = {
    kind,
    nodeKey: node.nodeKey,
    title: node.title,
    status: node.status,
    statusLabel: node.statusLabel,
    statusTone: node.statusTone,
    cli: node.cli ?? node.cliLabel,
    isExpanded: node.isExpanded !== false,
    tooltip: typeof node.tooltip === "string" ? node.tooltip.slice(0, 260) : "",
    children: rawKids.map((ch) => slimMonitorTreeNode(ch, finishedExpanded, inFinishedFold)),
  };
  if (kind === "conversation") {
    base.sessionKey = node.sessionKey;
    base.isClosed = Boolean(node.isClosed);
    base.isUnread = Boolean(node.isUnread || node.hasMainUnseenReply);
    base.elapsedText = node.elapsedText ?? "";
    base.lastEventText = node.lastEventText ?? "";
  } else {
    base.taskId = node.taskId;
    base.workId = node.workId;
    base.role = node.role;
    base.model = node.model;
    base.isUnread = Boolean(node.isUnread);
    base.isUserOwned = node.isUserOwned !== false;
    base.isOverdue = Boolean(node.isOverdue);
    base.overrunText = node.overrunText ?? "";
    base.etaSummaryText = node.etaSummaryText ?? "";
    base.deadlineAt = node.deadlineAt ?? null;
    base.extensionsCount = Number(node.extensionsCount ?? 0);
    base.elapsedText = node.elapsedText ?? "";
    base.lastEventText = node.lastEventText ?? "";
    base.waitingChildLabel = node.waitingChildLabel ?? null;
    base.suspectedStall = Boolean(node.suspectedStall);
    base.roundBadgeText = node.roundBadgeText ?? "";
    base.queuedRoundCount = Number(node.queuedRoundCount ?? 0);
    base.inboxUnackedCount = Number(node.inboxUnackedCount ?? 0);
    base.inboxDeliveredCount = Number(node.inboxDeliveredCount ?? 0);
    base.inboxTotalCount = Number(node.inboxTotalCount ?? 0);
    base.canSendMessage = Boolean(node.canSendMessage || node.canSendUnified);
    base.canFollowUp = Boolean(node.canFollowUp);
    base.canCancel = Boolean(node.canCancel);
    base.canTakeOver = Boolean(node.canTakeOver);
    base.isNoteTask = Boolean(node.isNoteTask);
    base.partialPermissionDenied = Boolean(node.partialPermissionDenied);
    base.permissionWarning = node.permissionWarning ?? "";
    base.usage = slimUsageObj(node.usage);
    if (!inFinishedFold && Array.isArray(node.rounds) && node.rounds.length > 1) {
      base.rounds = (node.rounds as Record<string, unknown>[]).slice(0, 8).map((rd) => ({
        roundId: rd.roundId,
        taskId: rd.taskId,
        roundIndex: rd.roundIndex,
        status: rd.status,
        statusLabel: rd.statusLabel,
        durationText: rd.durationText,
        usageText: rd.usageText,
      }));
    }
  }
  return base;
}

function slimTimelineForModern(timeline: unknown): unknown {
  if (!timeline || typeof timeline !== "object") return null;
  const tl = timeline as Record<string, unknown>;
  const rawLanes = Array.isArray(tl.lanes) ? (tl.lanes as Record<string, unknown>[]) : [];
  const lanes = rawLanes.map((lane) => {
    const rawRows = Array.isArray(lane.rows) ? (lane.rows as Record<string, unknown>[]) : [];
    const rows = rawRows.slice(0, 40).map((row) => {
      const hp =
        row.heatProfile && typeof row.heatProfile === "object"
          ? (row.heatProfile as Record<string, unknown>)
          : null;
      const segs = Array.isArray(row.segments)
        ? (row.segments as Record<string, unknown>[]).slice(-4).map((seg) => {
            const shp =
              seg.heatProfile && typeof seg.heatProfile === "object"
                ? (seg.heatProfile as Record<string, unknown>)
                : null;
            return {
              startFrac: seg.startFrac,
              endFrac: seg.endFrac,
              visualKind: seg.visualKind,
              isOverdue: Boolean(seg.isOverdue),
              overdueStartFrac: seg.overdueStartFrac,
              deadlineFrac: seg.deadlineFrac,
              heatProfile: shp
                ? {
                    bucketStepSec: Number(shp.bucketStepSec ?? 300),
                    quotaPctPer1mWt: shp.quotaPctPer1mWt,
                    buckets: compactBucketTupleList(
                      shp.buckets,
                      Number(shp.bucketStepSec ?? 300),
                      72
                    ).buckets,
                  }
                : null,
            };
          })
        : undefined;
      return {
        rowKind: row.rowKind,
        taskId: row.taskId,
        sessionKey: row.sessionKey,
        cli: row.cli,
        title: row.title,
        parentTitle: row.parentTitle,
        depth: row.depth,
        status: row.status,
        statusLabel: row.statusLabel,
        visualKind: row.visualKind,
        isOverdue: Boolean(row.isOverdue),
        overdueStartFrac: row.overdueStartFrac,
        deadlineFrac: row.deadlineFrac,
        startFrac: row.startFrac,
        endFrac: row.endFrac,
        startMs: row.startMs,
        endMs: row.endMs,
        ownTotalDisplay: row.ownTotalDisplay,
        durationText: row.durationText,
        tooltip: typeof row.tooltip === "string" ? row.tooltip.slice(0, 180) : "",
        heatProfile: hp
          ? {
              bucketStepSec: Number(hp.bucketStepSec ?? 300),
              quotaPctPer1mWt: hp.quotaPctPer1mWt,
              buckets: compactBucketTupleList(
                hp.buckets,
                Number(hp.bucketStepSec ?? 300),
                72
              ).buckets,
            }
          : null,
        ...(segs ? { segments: segs } : {}),
      };
    });
    return {
      laneKey: lane.laneKey,
      cardId: lane.cardId,
      cardName: lane.cardName,
      rows,
    };
  });
  return {
    windowHours: tl.windowHours,
    windowStartMs: tl.windowStartMs,
    windowEndMs: tl.windowEndMs,
    nowFrac: tl.nowFrac,
    clockText: tl.clockText,
    hasVisibleTasks: Boolean(tl.hasVisibleTasks),
    hasTasksOverall: Boolean(tl.hasTasksOverall),
    emptyWindowHint: tl.emptyWindowHint,
    statusCounts: tl.statusCounts,
    ticks3: tl.ticks3,
    ticks6: tl.ticks6,
    lanes,
  };
}

function slimRoundtableForModern(
  rt: Record<string, unknown>,
  expandedIds: readonly string[]
): Record<string, unknown> {
  const rtId = String(rt.roundtableId ?? "");
  const isExp = expandedIds.includes(rtId);
  const participants = Array.isArray(rt.participants)
    ? (rt.participants as Record<string, unknown>[]).map((p) => ({
        participantId: p.participantId,
        cli: p.cli,
        state: p.state,
        stateLabel: p.stateLabel,
        isHost: Boolean(p.isHost),
        detached: Boolean(p.detached),
        taskId: p.taskId,
        costText: p.costText,
        ...(isExp ? { latestExcerpt: typeof p.latestExcerpt === "string" ? p.latestExcerpt.slice(0, 320) : "" } : {}),
      }))
    : [];
  const base: Record<string, unknown> = {
    roundtableId: rtId,
    cardId: rt.cardId ?? null,
    title: rt.title,
    status: rt.status,
    statusLabel: rt.statusLabel,
    outcome: rt.outcome ?? null,
    currentRound: rt.currentRound,
    maxRounds: rt.maxRounds,
    openBlockers: rt.openBlockers ?? 0,
    resolvedIssues: rt.resolvedIssues ?? 0,
    isTerminal: Boolean(rt.isTerminal),
    costSummaryText: rt.costSummaryText ?? "",
    projectedNextRoundText: rt.projectedNextRoundText ?? "",
    continuationCommand: isExp ? rt.continuationCommand ?? "" : "",
    participants,
  };
  if (isExp) {
    base.issues = Array.isArray(rt.issues) ? (rt.issues as unknown[]).slice(0, 12) : [];
    base.propositions = Array.isArray(rt.propositions) ? (rt.propositions as unknown[]).slice(0, 12) : [];
    base.evidence = Array.isArray(rt.evidence) ? (rt.evidence as unknown[]).slice(0, 10) : [];
    base.experiments = Array.isArray(rt.experiments) ? (rt.experiments as unknown[]).slice(0, 10) : [];
  }
  return base;
}

/**
 * Whitelisted, deduplicated Monitor modern payload (< 200 KB on live & large states).
 * Strips classic-only HTML/duplicates and defers collapsed finished trees until expanded.
 */
export interface TaskFamilyFacts {
  toneSlot?: number;
}

/** Facts the slim tree drops: a stable tone slot per work. */
export function buildTaskFamilyFacts(state: HubState): Record<string, TaskFamilyFacts> {
  const tasks = Object.values(state.tasks ?? {}).filter((t) => Boolean(t && t.task_id));
  const out: Record<string, TaskFamilyFacts> = {};
  const fact = (id: string): TaskFamilyFacts => (out[id] ??= {});
  const time = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : NaN);
  const workOf = (t: TaskRecord): string => t.work_id || t.task_id;
  const byAge = [...tasks].sort((a, b) => (time(a.created_at) || 0) - (time(b.created_at) || 0));

  // Tone: rank of the work among same-card, same-CLI roots by age. New works append, so tones never move.
  const slotByWork = new Map<string, number>();
  const nextSlot = new Map<string, number>();
  for (const t of byAge) {
    if (t.parent_task_id) continue;
    const work = workOf(t);
    if (!slotByWork.has(work)) {
      const group = `${t.card_id ?? ""}|${t.cli}|${t.role === "commander" ? "c" : "w"}`;
      const slot = nextSlot.get(group) ?? 0;
      nextSlot.set(group, slot + 1);
      slotByWork.set(work, slot);
    }
    fact(t.task_id).toneSlot = slotByWork.get(work);
  }
  return out;
}

function attachFamilyFacts(nodes: unknown, facts: Record<string, TaskFamilyFacts>): void {
  if (!Array.isArray(nodes)) return;
  for (const n of nodes as Record<string, unknown>[]) {
    const row = (n.row as Record<string, unknown>) || n;
    if (typeof row.taskId === "string" && facts[row.taskId]) Object.assign(row, facts[row.taskId]);
    attachFamilyFacts(n.children, facts);
  }
}

export function buildSlimModernMonitorPayload(
  fullPayload: Record<string, unknown>,
  familyFacts: Record<string, TaskFamilyFacts> = {}
): Record<string, unknown> {
  const finishedExpanded = Boolean(fullPayload.finishedExpanded);
  const rawGroups = Array.isArray(fullPayload.cardGroups)
    ? (fullPayload.cardGroups as Record<string, unknown>[])
    : [];
  const slimGroups = rawGroups.map((g) => ({
    groupKey: g.groupKey,
    cardId: g.cardId ?? null,
    cardName: g.cardName,
    runningCount: Number(g.runningCount ?? 0),
    queuedCount: Number(g.queuedCount ?? 0),
    attentionCount: Number(g.attentionCount ?? 0),
    finishedCount: Number(g.finishedCount ?? 0),
    totalCount: Number(g.totalCount ?? 0),
    nodes: (Array.isArray(g.nodes) ? (g.nodes as Record<string, unknown>[]) : []).map((n) =>
      slimMonitorTreeNode(n, finishedExpanded, false)
    ),
  }));

  for (const g of slimGroups) attachFamilyFacts(g.nodes, familyFacts);

  const rtUi = (fullPayload.roundtableUi as Record<string, unknown>) || {};
  const expRtIds = Array.isArray(rtUi.expandedIds) ? (rtUi.expandedIds as string[]) : [];
  const rawRts = Array.isArray(fullPayload.roundtables)
    ? (fullPayload.roundtables as Record<string, unknown>[])
    : [];

  // Only keep sessionMetaByKey entries referenced by cardsSnapshot or cardGroups
  const referencedSkeys = new Set<string>();
  const cardsSnap = Array.isArray(fullPayload.cardsSnapshot)
    ? (fullPayload.cardsSnapshot as Record<string, unknown>[])
    : [];
  for (const c of cardsSnap) {
    for (const cv of (Array.isArray(c.conversations) ? c.conversations : []) as Record<string, unknown>[]) {
      if (typeof cv.sessionKey === "string") referencedSkeys.add(cv.sessionKey);
    }
  }
  const collectGroupSkeys = (nodes: Record<string, unknown>[]) => {
    for (const n of nodes) {
      if (typeof n.sessionKey === "string") referencedSkeys.add(n.sessionKey);
      if (Array.isArray(n.children)) collectGroupSkeys(n.children as Record<string, unknown>[]);
    }
  };
  for (const g of slimGroups) collectGroupSkeys(g.nodes as Record<string, unknown>[]);

  const rawMeta =
    fullPayload.sessionMetaByKey && typeof fullPayload.sessionMetaByKey === "object"
      ? (fullPayload.sessionMetaByKey as Record<string, Record<string, unknown>>)
      : {};
  const slimMeta: Record<string, Record<string, unknown>> = {};
  for (const sk of referencedSkeys) {
    const m = rawMeta[sk];
    if (m) {
      slimMeta[sk] = {
        turnCount: m.turnCount ?? null,
        latestPromptPreview: typeof m.latestPromptPreview === "string" ? m.latestPromptPreview.slice(0, 200) : "",
        note: typeof m.note === "string" ? m.note.slice(0, 140) : "",
        ...(Array.isArray(m.buckets) && m.buckets.length > 0
          ? { buckets: m.buckets, bucketStepSec: m.bucketStepSec ?? 300 }
          : {}),
      };
    }
  }

  return {
    version: fullPayload.version,
    nowMs: fullPayload.nowMs ?? Date.now(),
    totalTaskCount: fullPayload.totalTaskCount,
    attentionCount: fullPayload.attentionCount,
    runningCount: fullPayload.runningCount,
    runningBreakdown: fullPayload.runningBreakdown ?? null,
    queuedCount: fullPayload.queuedCount,
    finishedCount: fullPayload.finishedCount,
    finishedFailedCount: fullPayload.finishedFailedCount,
    finishedUnreadCount: fullPayload.finishedUnreadCount,
    finishedExpanded,
    compact: Boolean(fullPayload.compact),
    paused: Boolean(fullPayload.paused),
    cardGroups: slimGroups,
    cardsSnapshot: cardsSnap,
    turns24hByCard: fullPayload.turns24hByCard ?? {},
    cardOrderById: fullPayload.cardOrderById ?? {},
    sessionMetaByKey: slimMeta,
    stagedByTarget: fullPayload.stagedByTarget ?? {},
    receiptsByTarget: fullPayload.receiptsByTarget ?? {},
    timelineWindowHours: fullPayload.timelineWindowHours,
    timelineStyle: fullPayload.timelineStyle,
    timelineUnit: fullPayload.timelineUnit,
    timeline: slimTimelineForModern(fullPayload.timeline),
    quota: fullPayload.quota ?? null,
    roundtablesCollapsed: Boolean(fullPayload.roundtablesCollapsed),
    roundtablesSummaryText: fullPayload.roundtablesSummaryText ?? "",
    roundtables: rawRts.map((rt) => slimRoundtableForModern(rt, expRtIds)),
    roundtableUi: rtUi,
    roster: fullPayload.roster ?? [],
    supportsDelegation: Boolean(fullPayload.supportsDelegation),
  };
}

function slimSidebarTaskTreeNode(
  node: Record<string, unknown>,
  inFinishedFold = false
): Record<string, unknown> {
  const row = (node.row as Record<string, unknown>) || node;
  const rawKids = Array.isArray(node.children)
    ? (node.children as Record<string, unknown>[])
    : [];
  return {
    nodeKey: node.nodeKey ?? `task:${row.taskId ?? ""}`,
    isExpanded: node.isExpanded !== false,
    row: {
      taskId: row.taskId,
      workId: row.workId,
      parentTaskId: row.parentTaskId ?? null,
      cardId: row.cardId ?? "",
      cli: row.cli,
      model: row.model ?? "",
      role: row.role ?? "worker",
      title: row.title,
      status: row.status,
      statusLabel: row.statusText ?? row.statusLabel ?? "",
      statusTone: row.statusTone ?? "muted",
      elapsedText: row.elapsedText ?? "",
      etaSummaryText: row.etaSummaryText ?? "",
      isOverdue: Boolean(row.isOverdue),
      overrunText: row.overrunText ?? "",
      deadlineAt: row.deadlineAt ?? null,
      isUnread: Boolean(row.isUnread),
      isUserOwned: row.isUserOwned !== false,
      waitingChildLabel: row.waitingChildLabel ?? null,
      roundBadgeText: row.roundBadgeText ?? "",
      queuedRoundCount: Number(row.queuedRoundCount ?? 0),
      inboxUnackedCount: Number(row.inboxUnackedCount ?? 0),
      inboxDeliveredCount: Number(row.inboxDeliveredCount ?? 0),
      inboxTotalCount: Number(row.inboxTotalCount ?? 0),
      canSendMessage: Boolean(row.canSendMessage || row.canSendUnified),
      canFollowUp: Boolean(row.canFollowUp),
      canCancel: Boolean(row.canCancel),
      canTakeOver: Boolean(row.canTakeOver),
      isNoteTask: Boolean(row.isNoteTask),
      partialPermissionDenied: Boolean(row.partialPermissionDenied),
      permissionWarning: row.permissionWarning ?? "",
      costSummaryText: row.costSummaryText ?? null,
      tooltip: typeof row.tooltip === "string" ? row.tooltip.slice(0, 220) : "",
    },
    children: rawKids.map((ch) => slimSidebarTaskTreeNode(ch, inFinishedFold)),
  };
}

function slimSidebarMemberRow(row: Record<string, unknown>): Record<string, unknown> {
  const qs =
    row.quickSend && typeof row.quickSend === "object"
      ? (row.quickSend as Record<string, unknown>)
      : null;
  return {
    rowType: row.rowType ?? "session",
    memberKey: row.memberKey,
    sessionKey: row.sessionKey ?? null,
    termId: row.termId ?? null,
    cli: row.cli,
    label: row.label,
    note: typeof row.note === "string" ? row.note.slice(0, 160) : "",
    turnCount: typeof row.turnCount === "number" ? row.turnCount : null,
    turnCountText: row.turnCountText ?? "",
    statusKind: row.statusKind ?? "idle",
    statusText: row.statusText ?? "",
    statusDetail: row.statusDetail ?? "",
    statusTone: row.statusTone ?? "muted",
    isClosed: Boolean(row.isClosed),
    showBlueDot: Boolean(row.showBlueDot),
    isSelected: Boolean(row.isSelected),
    isPendingReopen: Boolean(row.isPendingReopen),
    canSend: Boolean(row.canSend),
    canReopen: Boolean(row.canReopen),
    canLocate: Boolean(row.canLocate),
    canOpenTerminal: Boolean(row.canOpenTerminal),
    latestPromptPreview:
      typeof row.latestPromptFull === "string" && row.latestPromptFull.trim()
        ? typeof row.latestPromptPreview === "string"
          ? row.latestPromptPreview.slice(0, 200)
          : row.latestPromptFull.slice(0, 200)
        : typeof row.latestPromptPreview === "string" &&
          row.latestPromptPreview !== "暂无提问记录" &&
          row.latestPromptPreview !== "等待首次提问"
        ? row.latestPromptPreview.slice(0, 200)
        : "",
    latestPromptFull:
      typeof row.latestPromptFull === "string"
        ? row.latestPromptFull.slice(0, 320)
        : "",
    promptAgeText: row.promptAgeText ?? "",
    hoverTooltip:
      typeof row.hoverTooltip === "string" ? row.hoverTooltip.slice(0, 240) : "",
    quickSend: qs
      ? {
          targetKey: qs.targetKey ?? null,
          mainLabel: qs.mainLabel ?? "",
          mainTooltip: qs.mainTooltip ?? "",
          disabled: Boolean(qs.disabled),
        }
      : null,
  };
}

function slimSidebarConvNode(
  cn: Record<string, unknown>
): Record<string, unknown> {
  const row = (cn.memberRow as Record<string, unknown>) || {};
  const finExpanded = Boolean(cn.finishedExpanded);
  const actTree = Array.isArray(cn.activeTaskTree)
    ? (cn.activeTaskTree as Record<string, unknown>[]).map((t) =>
        slimSidebarTaskTreeNode(t, false)
      )
    : [];
  const rawFinTree = Array.isArray(cn.finishedTaskTree)
    ? (cn.finishedTaskTree as Record<string, unknown>[])
    : [];
  const keptFinTree = finExpanded
    ? rawFinTree.slice(0, MAX_EXPANDED_FINISHED_TASKS)
    : rawFinTree.filter((t) => {
        const r = (t.row as Record<string, unknown>) || t;
        return Boolean(r.isUnread);
      });
  const finTree = keptFinTree.map((t) => slimSidebarTaskTreeNode(t, true));

  return {
    nodeKey: cn.nodeKey,
    sessionKey: cn.sessionKey,
    isExpanded: cn.isExpanded !== false,
    memberRow: slimSidebarMemberRow(row),
    activeTaskTree: actTree,
    finishedTaskTree: finTree,
    finishedCount: Number(cn.finishedCount ?? rawFinTree.length),
    finishedFailedCount: Number(cn.finishedFailedCount ?? 0),
    finishedUnreadCount: Number(cn.finishedUnreadCount ?? 0),
    finishedNodeKey: cn.finishedNodeKey ?? "",
    finishedExpanded: finExpanded,
    finishedShowBubbledUnread: Boolean(cn.finishedShowBubbledUnread),
  };
}

/**
 * Whitelisted, deduplicated Sidebar modern payload (< 200 KB on live & large states).
 * Eliminates the 6x task-tree duplication on CardSidebarCardModel and loads finished trees lazily.
 */
export function buildSlimModernSidebarPayload(opts: {
  version: number;
  vm: Record<string, unknown>;
  rawState: HubState;
  roundtables: Record<string, unknown>[];
  roundtableUi: Record<string, unknown>;
  restartBannerText: string;
  readiness: unknown;
  installedClis: unknown;
  launchClis: string[];
  supportsDelegation: boolean;
  openDelegateForm: unknown;
  delegateRoster: unknown[];
  delegateResumeOptions: unknown[];
  rosterUnavailable: boolean;
  openFollowUp: unknown;
  openSendToTask: unknown;
  openQuickSendPicker: unknown;
  quickSendPickerTargets: unknown[];
  quickSendFeedback: unknown;
}): Record<string, unknown> {
  const { vm, rawState } = opts;

  const filterAndResolveBatch = (b: Record<string, unknown>): Record<string, unknown> | null => {
    const status = String(b.status ?? "");
    const targetKey = String(b.targetKey ?? "");
    if (status !== "staged") {
      // Check against real HubState whether receipt is still live (gone once receiver finished that turn)
      const rawBatch =
        Object.values(rawState.pending_receipts ?? {}).find(
          (pb) => pb && pb.batch_id === b.batchId
        ) ??
        Object.values(rawState.batches ?? {}).find(
          (sb) => sb && sb.batch_id === b.batchId
        );
      if (rawBatch && !isLiveReceiptBatch(rawBatch, rawState)) {
        return null;
      }
      if (!rawBatch && status === "attached") {
        return null;
      }
    }
    const resolvedTarget = resolveSessionDisplayLabelFromState(
      rawState,
      targetKey,
      String(b.targetLabel ?? "")
    );
    const items = (Array.isArray(b.items) ? (b.items as Record<string, unknown>[]) : []).map((it) => ({
      itemId: it.itemId,
      sourceKey: it.sourceKey,
      sourceLabel: resolveSessionDisplayLabelFromState(
        rawState,
        String(it.sourceKey ?? ""),
        String(it.sourceLabel ?? "")
      ),
      turnsText: it.turnsText ?? "",
      modeLabel: it.modeLabel ?? "",
      canModify: Boolean(it.canModify),
      rewindWarning: it.rewindWarning ?? "",
    }));
    return {
      batchId: b.batchId,
      revision: b.revision ?? 1,
      targetKey,
      targetLabel: resolvedTarget,
      status,
      statusChipText: b.statusChipText ?? "",
      attachedReceiptText:
        items.length > 0
          ? `${items[0].sourceLabel} ${items[0].turnsText} → ${resolvedTarget}`.trim()
          : resolvedTarget,
      combinedBudgetText: b.combinedBudgetText ?? "",
      goButtonLabel: b.goButtonLabel ?? "去目标",
      needsReconfirm: Boolean(b.needsReconfirm),
      closedPendingNotice: b.closedPendingNotice ?? "",
      canModify: Boolean(b.canModify),
      canViewReceipt: Boolean(b.canViewReceipt),
      canReverify: Boolean(b.canReverify),
      canDismiss: Boolean(b.canDismiss),
      items,
    };
  };

  const resolveHandoff = (h: Record<string, unknown>): Record<string, unknown> => {
    const srcLbl = resolveSessionDisplayLabelFromState(
      rawState,
      String(h.sourceKey ?? ""),
      String(h.sourceLabel ?? "")
    );
    const tgtLbl = resolveSessionDisplayLabelFromState(
      rawState,
      String(h.targetKey ?? ""),
      String(h.targetLabel ?? "")
    );
    return {
      timeHHMM: h.timeHHMM ?? "",
      sourceLabel: srcLbl,
      targetLabel: tgtLbl,
      turnsCompact: h.turnsCompact ?? "",
      rawText: `${h.timeHHMM ?? ""} ${srcLbl} ${h.turnsCompact ?? ""} → ${tgtLbl}`.trim(),
    };
  };

  const rawCards = Array.isArray(vm.cards) ? (vm.cards as Record<string, unknown>[]) : [];
  const slimCards = rawCards.map((c) => {
    const convNodes = (
      Array.isArray(c.conversationNodes) ? (c.conversationNodes as Record<string, unknown>[]) : []
    ).map((cn) => slimSidebarConvNode(cn));

    const dirAct = (
      Array.isArray(c.cardDirectActiveTree) ? (c.cardDirectActiveTree as Record<string, unknown>[]) : []
    ).map((t) => slimSidebarTaskTreeNode(t, false));
    const dirFinExp = Boolean(c.cardDirectFinishedExpanded);
    const rawDirFin = Array.isArray(c.cardDirectFinishedTree)
      ? (c.cardDirectFinishedTree as Record<string, unknown>[])
      : [];
    const keptDirFin = dirFinExp
      ? rawDirFin.slice(0, MAX_EXPANDED_FINISHED_TASKS)
      : rawDirFin.filter((t) => Boolean(((t.row as Record<string, unknown>) || t).isUnread));
    const dirFin = keptDirFin.map((t) => slimSidebarTaskTreeNode(t, true));

    const pendingBatches = (
      Array.isArray(c.pendingBatches) ? (c.pendingBatches as Record<string, unknown>[]) : []
    )
      .map(filterAndResolveBatch)
      .filter((x): x is Record<string, unknown> => x !== null);

    // Recent handoffs are history (kept compact, max 3, resolved labels; never shown as live "已附" receipts)
    const recentHandoffs = (
      Array.isArray(c.recentHandoffs) ? (c.recentHandoffs as Record<string, unknown>[]) : []
    )
      .slice(0, 3)
      .map(resolveHandoff);

    return {
      cardId: c.cardId,
      name: c.name,
      note: typeof c.note === "string" ? c.note.slice(0, 160) : "",
      order: c.order ?? 0,
      collapsed: Boolean(c.collapsed),
      collapsedSummary: c.collapsedSummary ?? "",
      hasUnreadTasks: Boolean(c.hasUnreadTasks),
      unreadTaskCount: Number(c.unreadTaskCount ?? 0),
      defaultCwd: c.defaultCwd ?? "",
      conversationNodes: convNodes,
      cardDirectActiveTree: dirAct,
      cardDirectFinishedTree: dirFin,
      cardDirectFinishedCount: Number(c.cardDirectFinishedCount ?? rawDirFin.length),
      cardDirectFinishedFailedCount: Number(c.cardDirectFinishedFailedCount ?? 0),
      cardDirectFinishedNodeKey: c.cardDirectFinishedNodeKey ?? "",
      cardDirectFinishedExpanded: dirFinExp,
      cardDirectFinishedShowBubbledUnread: Boolean(c.cardDirectFinishedShowBubbledUnread),
      pendingBatches,
      recentHandoffs,
    };
  });

  const familyFacts = buildTaskFamilyFacts(rawState);
  for (const c of slimCards as Record<string, unknown>[]) {
    attachFamilyFacts(c.cardDirectActiveTree, familyFacts);
    for (const n of (c.conversationNodes ?? []) as Record<string, unknown>[]) {
      attachFamilyFacts(n.activeTaskTree, familyFacts);
    }
  }

  const rtUi = opts.roundtableUi || {};
  const expRtIds = Array.isArray(rtUi.expandedIds) ? (rtUi.expandedIds as string[]) : [];

  return {
    version: opts.version,
    nowMs: Date.now(),
    viewModel: {
      paused: Boolean(vm.paused),
      cards: slimCards,
      hasUngroupedTasks: Boolean(vm.hasUngroupedTasks),
      ungroupedConversations: (
        Array.isArray(vm.ungroupedConversations)
          ? (vm.ungroupedConversations as Record<string, unknown>[])
          : []
      ).map((cn) => slimSidebarConvNode(cn)),
      ungroupedDirectActiveTree: (
        Array.isArray(vm.ungroupedDirectActiveTree)
          ? (vm.ungroupedDirectActiveTree as Record<string, unknown>[])
          : []
      ).map((t) => slimSidebarTaskTreeNode(t, false)),
      ungroupedDirectFinishedTree: Boolean(vm.ungroupedFinishedExpanded)
        ? (
            Array.isArray(vm.ungroupedDirectFinishedTree)
              ? (vm.ungroupedDirectFinishedTree as Record<string, unknown>[])
              : []
          )
            .slice(0, MAX_EXPANDED_FINISHED_TASKS)
            .map((t) => slimSidebarTaskTreeNode(t, true))
        : [],
      ungroupedFinishedCount: Number(vm.ungroupedFinishedCount ?? 0),
      ungroupedFinishedFailedCount: Number(vm.ungroupedFinishedFailedCount ?? 0),
      ungroupedFinishedNodeKey: vm.ungroupedFinishedNodeKey ?? "",
      ungroupedFinishedExpanded: Boolean(vm.ungroupedFinishedExpanded),
      ungroupedFinishedShowBubbledUnread: Boolean(vm.ungroupedFinishedShowBubbledUnread),
      hasOwnerUnverifiedTasks: Boolean(vm.hasOwnerUnverifiedTasks),
      ownerUnverifiedActiveTree: (
        Array.isArray(vm.ownerUnverifiedActiveTree)
          ? (vm.ownerUnverifiedActiveTree as Record<string, unknown>[])
          : []
      ).map((t) => slimSidebarTaskTreeNode(t, false)),
      ownerUnverifiedFinishedTree: Boolean(vm.ownerUnverifiedFinishedExpanded)
        ? (
            Array.isArray(vm.ownerUnverifiedFinishedTree)
              ? (vm.ownerUnverifiedFinishedTree as Record<string, unknown>[])
              : []
          )
            .slice(0, MAX_EXPANDED_FINISHED_TASKS)
            .map((t) => slimSidebarTaskTreeNode(t, true))
        : [],
      ownerUnverifiedFinishedCount: Number(vm.ownerUnverifiedFinishedCount ?? 0),
      ownerUnverifiedFinishedNodeKey: vm.ownerUnverifiedFinishedNodeKey ?? "",
      ownerUnverifiedFinishedExpanded: Boolean(vm.ownerUnverifiedFinishedExpanded),
    },
    restartBannerText: opts.restartBannerText,
    readiness: opts.readiness,
    installedClis: opts.installedClis,
    launchClis: opts.launchClis,
    supportsDelegation: opts.supportsDelegation,
    openDelegateForm: opts.openDelegateForm,
    delegateRoster: opts.delegateRoster,
    delegateResumeOptions: opts.delegateResumeOptions,
    rosterUnavailable: opts.rosterUnavailable,
    openFollowUp: opts.openFollowUp,
    openSendToTask: opts.openSendToTask,
    openQuickSendPicker: opts.openQuickSendPicker,
    quickSendPickerTargets: opts.quickSendPickerTargets,
    quickSendFeedback: opts.quickSendFeedback,
    roundtables: opts.roundtables.map((rt) => slimRoundtableForModern(rt, expRtIds)),
    roundtableUi: rtUi,
  };
}
