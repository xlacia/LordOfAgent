import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { performance } from "perf_hooks";
import { StringDecoder } from "string_decoder";
import { CliKind, RoundtableIndexRecord } from "./types";

export type TranscriptEventKind = "user" | "brief" | "say" | "end";

export interface TranscriptEvent {
  time: number;
  kind: TranscriptEventKind;
  text: string;
}

export type ScoreTalkEntry =
  | ["u", number, string]
  | ["a", number, string, string];

export type ScoreRoundtablePoint = [string, string, Record<string, string>];

export interface RoundtableStanceDigest {
  say: string;
  why: Record<string, string>;
}

export interface RoundtableRoundDigest {
  n: number;
  say: Record<string, string>;
  why: Record<string, Record<string, string>>;
}

export interface RoundtableFullDigest {
  pts: ScoreRoundtablePoint[];
  rounds: RoundtableRoundDigest[];
}

const CHUNK_BYTES = 64 * 1024;
const LINES_PER_YIELD = 100;
const SLICE_BUDGET_MS = 6;
const MAX_WINDOW_SEC = 24 * 3600;
const MAX_EVENT_TEXT_CHARS = 3072;
const MAX_USER_TEXT_CHARS = 1600;
const MAX_PARTIAL_LINE_CHARS = 8 * 1024 * 1024;
const MAX_EVENTS_PER_FILE = 512;
const EVENTS_PRUNE_THRESHOLD = 1024;
const MIN_RETAINED_TURNS = 16;
const MAX_ASKS_PER_FILE = 1024;
const ASKS_PRUNE_THRESHOLD = 2048;
const MIN_RETAINED_ASKS = 64;
const TAIL_FP_BYTES = 1024;
const HEAD_FP_BYTES = 512;
const MAX_SESSION_META_READ_BYTES = 512 * 1024;
const MAX_SESSION_META_LINES = 20;
const MAX_CONCURRENT_PARSES = 2;
const MAX_SINGLE_FILE_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_FILE_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_FILE_ENTRIES = 128;
const MAX_ASKS_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_ASKS_ENTRIES = 256;
const MAX_PROGRESS_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_PROGRESS_ENTRIES = 256;
const MAX_MARKDOWN_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_MARKDOWN_ENTRIES = 256;
const MAX_RESOLVED_FILES_ENTRIES = 256;
const MAX_TOTAL_CACHE_BYTES =
  MAX_FILE_CACHE_BYTES +
  MAX_ASKS_CACHE_BYTES +
  MAX_PROGRESS_CACHE_BYTES +
  MAX_MARKDOWN_CACHE_BYTES;

const CODEX_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODEX_ROLLOUT_NAME_RE =
  /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([A-Za-z0-9-]+)(?:_([A-Za-z0-9-]+))?\.jsonl$/;

const WAIT_RE =
  /^(waiting|still waiting|等待|正在等待|继续等待|i'll wait|i will wait|standing by)/i;
const ASK_RE =
  /(你来?定|你决定|你(来)?[选挑]|你点头|你同意|你确认一下|告诉我(就行|即可|选))/;
const PROGRESS_WAIT_TAIL_RE =
  /(?<=[.。；;!]) ?(?:Waiting|Continuing to wait|Still waiting|正在等待|继续等待|等待)[^。]*$/;

const GREEK_MAP: Record<string, string> = {
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  eta: "η",
  theta: "θ",
  lambda: "λ",
  mu: "μ",
  tau: "τ",
  phi: "φ",
  Lambda: "Λ",
  Delta: "Δ",
  le: "≤",
  ge: "≥",
  times: "×",
  approx: "≈",
};

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function stripWinLongPrefix(rawPath: string | null | undefined): string {
  return String(rawPath ?? "")
    .trim()
    .replace(/^\\\\\?\\/, "");
}

function parseIsoSeconds(raw: unknown): number | null {
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  const s = raw.trim();
  const ms = Date.parse(s);
  if (Number.isFinite(ms)) {
    return Math.trunc(ms / 1000);
  }
  const trimmedNs = s.replace(/(\.\d{3})\d+(?=(?:Z|[+-]\d{2}:?\d{2})?$)/i, "$1");
  const ms2 = Date.parse(trimmedNs);
  return Number.isFinite(ms2) ? Math.trunc(ms2 / 1000) : null;
}

export function replaceGreek(text: string): string {
  return String(text ?? "").replace(/\\([a-zA-Z]+)/g, (full, name: string) => {
    if (Object.prototype.hasOwnProperty.call(GREEK_MAP, name)) {
      return GREEK_MAP[name];
    }
    return full;
  });
}

export function toPlainLine(text: string): string {
  let t = replaceGreek(text);
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  t = t.replace(/\*{2,}|__|`/g, "");
  t = t.replace(/\(?\bsha-?256\s*[=:]?\s*[0-9a-f]{6,}[.…]*\)?/gi, "");
  t = t.replace(/\s*\((?:task_[0-9a-f]+|[^()]*\bsha\b[^()]*)\)/g, "");
  t = t.replace(/\$([^$]{1,60})\$/g, (_m, inner: string) =>
    inner.replace(/\\\\?[a-zA-Z]+|[{}]/g, "")
  );
  t = t.replace(/\s*[(（][^()（）]{32,}[)）]/g, "");
  return t.replace(/\s+/g, " ").trim();
}

export function extractParagraphs(text: string): string[] {
  const cleaned = String(text ?? "").replace(/```[\s\S]*?(?:```|$)/g, "\n\n");
  const out: string[] = [];
  for (const block of cleaned.split(/\n\s*\n/)) {
    const lines = block
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .filter((l) => !/^(?:\||#{1,6}\s|---+$|\*\*\*+$|>|!\[|<)/.test(l));
    if (lines.length > 0) {
      const joined = lines
        .map((l) => toPlainLine(l.replace(/^(?:[-*•]|\d+[.、)])\s+/, "")))
        .join(" ")
        .trim();
      if (joined.length > 3) {
        out.push(joined);
      }
    }
  }
  return out;
}

export function cutAtSentence(text: string, limit: number): string {
  const t = String(text ?? "");
  if (t.length <= limit) {
    return t;
  }
  const head = t.slice(0, limit);
  const re = /[。！？；!?;]|\.(?=\s|$)/g;
  let best = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(head)) !== null) {
    best = m.index + m[0].length;
  }
  if (best > limit * 0.4) {
    return t.slice(0, best);
  }
  return head.trimEnd() + "…";
}

export function digestMessage(
  text: string,
  limit = 240
): { lead: string; question: string } {
  const ps = extractParagraphs(text);
  if (ps.length === 0) {
    return { lead: "", question: "" };
  }
  let q = "";
  const lastPara = ps[ps.length - 1];
  const rawSents = lastPara.match(/[^。！？!?]+[。！？!?]*/g) ?? [];
  const sents = rawSents.map((s) => s.trim()).filter(Boolean);
  if (sents.length > 0) {
    const tail = sents[sents.length - 1];
    const lastCh = tail[tail.length - 1];
    if (lastCh === "?" || lastCh === "？" || ASK_RE.test(tail)) {
      q =
        tail.length >= 14 || sents.length < 2
          ? tail
          : sents[sents.length - 2] + tail;
    }
  }
  let lead = ps[0];
  if (
    ps.length > 1 &&
    (lead.length < 60 || lead.endsWith(":") || lead.endsWith("：")) &&
    ps[1] !== q
  ) {
    lead += " " + ps[1];
  }
  lead = cutAtSentence(lead, limit);
  if (
    lead.length > 0 &&
    (lead.endsWith(":") || lead.endsWith("：")) &&
    /[。！？]/.test(lead)
  ) {
    lead = lead.replace(/[^。！？]*[:：]$/, "");
  }
  const finalLead = lead.trim();
  const finalQuestion =
    q && finalLead.includes(q) ? "" : cutAtSentence(q, 160);
  return { lead: finalLead, question: finalQuestion };
}

export function isHumanPrompt(text: string): boolean {
  const t = String(text ?? "").trim();
  return (
    Boolean(t) &&
    t[0] !== "<" &&
    t[0] !== "[" &&
    !/^(This session is being|# |Caveat|You are |Read `)/.test(t) &&
    t.length < 1500
  );
}

export function parseTranscriptLine(
  cli: CliKind | string,
  rawLine: string
): TranscriptEvent | null {
  const line = String(rawLine ?? "").trim();
  if (!line) {
    return null;
  }
  let d: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    d = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const normCli = String(cli ?? "claude").trim().toLowerCase();
  if (normCli === "agy") {
    const k = parseIsoSeconds(d.created_at);
    if (!k) {
      return null;
    }
    const c = typeof d.content === "string" ? d.content : "";
    if (d.type === "USER_INPUT") {
      const m = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(c);
      const clean = (m ? m[1] : c).trim();
      return { time: k, kind: "user", text: clean };
    }
    if (d.type === "PLANNER_RESPONSE" && c.trim()) {
      return { time: k, kind: "say", text: c };
    }
    return null;
  }

  if (normCli === "codex") {
    const q = d.payload;
    if (!q || typeof q !== "object" || Array.isArray(q)) {
      return null;
    }
    const payload = q as Record<string, unknown>;
    if (payload.type !== "message") {
      return null;
    }
    const k = parseIsoSeconds(d.timestamp);
    if (!k) {
      return null;
    }
    const blocks = Array.isArray(payload.content) ? payload.content : [];
    const c = blocks
      .map((b) =>
        b && typeof b === "object" && typeof (b as Record<string, unknown>).text === "string"
          ? ((b as Record<string, unknown>).text as string)
          : ""
      )
      .join("");
    if (payload.role === "user") {
      return { time: k, kind: "user", text: c };
    }
    if (payload.role === "assistant" && c.trim()) {
      return {
        time: k,
        kind: payload.phase === "final_answer" ? "end" : "say",
        text: c,
      };
    }
    return null;
  }

  // Claude transcript format
  if (
    d.isMeta ||
    d.isSidechain ||
    d.isCompactSummary ||
    (d.type !== "user" && d.type !== "assistant")
  ) {
    return null;
  }
  const msg = d.message;
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return null;
  }
  const k = parseIsoSeconds(d.timestamp);
  if (!k) {
    return null;
  }
  const rawContent = (msg as Record<string, unknown>).content;
  let c = "";
  if (typeof rawContent === "string") {
    c = rawContent;
  } else if (Array.isArray(rawContent)) {
    c = rawContent
      .filter(
        (b): b is Record<string, unknown> =>
          Boolean(b) &&
          typeof b === "object" &&
          (b as Record<string, unknown>).type === "text" &&
          typeof (b as Record<string, unknown>).text === "string"
      )
      .map((b) => b.text as string)
      .join("\n\n");
  }
  c = c.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
  if (!c) {
    return null;
  }
  return {
    time: k,
    kind: d.type === "user" ? "user" : "say",
    text: c,
  };
}

export function normalizeTranscriptEvents(
  events: readonly TranscriptEvent[]
): TranscriptEvent[] {
  const valid = events.filter((e) => Boolean(e && e.time));
  valid.sort((a, b) => a.time - b.time);
  const out: TranscriptEvent[] = [];
  for (const e of valid) {
    const prev = out[out.length - 1];
    if (!prev || prev.kind !== e.kind || prev.text !== e.text) {
      out.push(e);
    }
  }
  return out;
}

export function extractTalkFromEvents(
  events: readonly TranscriptEvent[],
  t0: number,
  now: number,
  before = 3
): ScoreTalkEntry[] {
  const out: ScoreTalkEntry[] = [];
  let pend: [number, string] | null = null;
  const seen = new Set<string>();

  const flush = (): void => {
    if (pend) {
      const { lead, question } = digestMessage(pend[1]);
      if (lead && out.length > 0 && !WAIT_RE.test(lead)) {
        out.push(["a", pend[0], lead, question]);
      }
    }
    pend = null;
  };

  for (const e of events) {
    if (e.time > now) {
      break;
    }
    if (e.kind !== "user") {
      pend = [e.time, e.text];
      continue;
    }
    flush();
    if (isHumanPrompt(e.text)) {
      const ask = cutAtSentence(toPlainLine(e.text), 180);
      if (seen.has(ask)) {
        continue;
      }
      seen.add(ask);
      out.push(["u", e.time, ask]);
    }
  }
  flush();

  const userIndices: number[] = [];
  for (let i = 0; i < out.length; i++) {
    if (out[i][0] === "u") {
      userIndices.push(i);
    }
  }
  if (userIndices.length === 0) {
    return [];
  }
  let first = userIndices.length;
  for (let n = 0; n < userIndices.length; n++) {
    if (out[userIndices[n]][1] >= t0) {
      first = n;
      break;
    }
  }
  return out.slice(userIndices[Math.max(0, first - before)]);
}

export function extractProgressFromEvents(
  events: readonly TranscriptEvent[],
  st: number,
  en: number
): Array<[number, string]> {
  const out: Array<[number, string]> = [];
  for (const e of events) {
    if (e.kind === "user" || e.time < st - 60 || e.time > en + 120) {
      continue;
    }
    const rawPs = extractParagraphs(e.text).filter((p) => !WAIT_RE.test(p));
    if (rawPs.length === 0) {
      continue;
    }
    const ps = rawPs.map(
      (p) => p.replace(PROGRESS_WAIT_TAIL_RE, "").trim() || p
    );
    const chosen =
      ps[0].length > 40 || ps.length < 2 ? ps[0] : `${ps[0]} ${ps[1]}`;
    out.push([e.time, cutAtSentence(chosen, 260)]);
  }
  return out;
}

function extractAskTextFromUserText(rawText: string): string | null {
  const cleaned = rawText.includes("<system-reminder>")
    ? rawText.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    : rawText;
  const compact = cleaned.replace(/\s+/g, " ").trim();
  if (
    !compact ||
    compact[0] === "<" ||
    compact[0] === "[" ||
    compact.startsWith("This session is being") ||
    compact.startsWith("# AGENTS") ||
    compact.startsWith("Caveat")
  ) {
    return null;
  }
  return compact.slice(0, 90);
}

export function extractAsksFromEvents(
  events: readonly TranscriptEvent[]
): Array<[number, string]> {
  const raw: Array<[number, string]> = [];
  for (const e of events) {
    if (e.kind !== "user") {
      continue;
    }
    const ask = extractAskTextFromUserText(e.text);
    if (!ask) {
      continue;
    }
    raw.push([e.time, ask]);
  }
  raw.sort((a, b) => a[0] - b[0]);
  const seen = new Set<string>();
  const out: Array<[number, string]> = [];
  for (const [time, txt] of raw) {
    if (seen.has(txt)) {
      continue;
    }
    seen.add(txt);
    out.push([time, txt]);
  }
  return out;
}

export function parseRoundtablePoints(
  mdContent: string,
  participantsOrder: readonly string[] = ["claude", "codex", "agy"]
): ScoreRoundtablePoint[] {
  const md = String(mdContent ?? "").replace(/\r\n/g, "\n");
  if (!md) {
    return [];
  }
  const joined = md.replace(/\n(?=[^\n|#-])/g, " ");
  const out: ScoreRoundtablePoint[] = [];

  for (const line of joined.split("\n")) {
    const tableMatch = /^\| (P\d+)[^:|]*: (.*?) \|(.*)\|\s*$/.exec(line);
    if (tableMatch) {
      const votes = tableMatch[3]
        .split("|")
        .map((x) => x.replace(/[^\w]/g, ""));
      const stmt = cutAtSentence(
        tableMatch[2].replace(/[`*]/g, "").replace(/\s+/g, " "),
        260
      );
      const nonAccept: Record<string, string> = {};
      for (let i = 0; i < participantsOrder.length && i < votes.length; i++) {
        if (votes[i] !== "accept") {
          nonAccept[participantsOrder[i]] = votes[i];
        }
      }
      out.push([tableMatch[1], stmt, nonAccept]);
      continue;
    }
    const listMatch = /^- (P\d+)(?: v\d+)?(?: \((.*)\))?: (.*)/.exec(line);
    if (!listMatch) {
      continue;
    }
    const voteMatch = /^(\w+) \/ (\w+) \/ (\w+)/.exec(listMatch[3]);
    const body = voteMatch && listMatch[2] ? listMatch[2] : listMatch[3];
    const stmt = cutAtSentence(body.replace(/[`*]/g, ""), 260);
    const nonAccept: Record<string, string> = {};
    if (voteMatch) {
      const voteVals = [voteMatch[1], voteMatch[2], voteMatch[3]];
      for (let i = 0; i < participantsOrder.length && i < voteVals.length; i++) {
        if (voteVals[i] !== "accept") {
          nonAccept[participantsOrder[i]] = voteVals[i];
        }
      }
    }
    out.push([listMatch[1], stmt, nonAccept]);
  }
  return out;
}

export function parseRoundtableStance(
  mdContent: string
): RoundtableStanceDigest {
  const s = replaceGreek(String(mdContent ?? "").replace(/\r\n/g, "\n"));
  const posMatch = /## Position\s*\n([\s\S]*?)(?=\n## |$)/.exec(s);
  let body = (posMatch ? posMatch[1] : s).replace(
    /\\\((.*?)\\\)/g,
    (_m, inner: string) => inner.replace(/\\\\[a-zA-Z]+|[{}\\]/g, "")
  );
  body = body.replace(/^(?: {4,}|\\\[|\$\$).*$/gm, "");

  const why: Record<string, string> = {};
  const jsonBlocks: string[] = [];
  const jsonRe = /```json\s*(\{[\s\S]*?\})\s*```/g;
  let jm: RegExpExecArray | null;
  while ((jm = jsonRe.exec(s)) !== null) {
    jsonBlocks.push(jm[1]);
  }
  if (jsonBlocks.length > 0) {
    try {
      const parsed = JSON.parse(jsonBlocks[jsonBlocks.length - 1]) as {
        propositions?: Array<{
          id?: unknown;
          vote?: unknown;
          qualification?: unknown;
        }>;
      };
      if (Array.isArray(parsed?.propositions)) {
        for (const p of parsed.propositions) {
          if (
            p &&
            p.vote !== null &&
            p.vote !== undefined &&
            p.vote !== "accept" &&
            typeof p.qualification === "string" &&
            p.qualification &&
            typeof p.id === "string" &&
            p.id
          ) {
            why[p.id] = cutAtSentence(toPlainLine(p.qualification), 420);
          }
        }
      }
    } catch {
      // Ignore malformed trailing JSON blocks.
    }
  }
  return {
    say: digestMessage(body, 300).lead,
    why,
  };
}

function normalizeDigestCli(raw: string | null | undefined): "claude" | "codex" | "agy" {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "codex") return "codex";
  if (s === "agy") return "agy";
  return "claude";
}

function capStoredEventText(kind: TranscriptEventKind, text: string): string {
  if (kind === "user") {
    if (text.length <= MAX_USER_TEXT_CHARS) {
      return text;
    }
    const trimmed = text.trim();
    if (trimmed.length <= MAX_USER_TEXT_CHARS) {
      return trimmed;
    }
    // Preserve length >= 1500 so isHumanPrompt stays false for oversized user payloads.
    return trimmed.slice(0, MAX_USER_TEXT_CHARS);
  }
  if (text.length <= MAX_EVENT_TEXT_CHARS) {
    return text;
  }
  // Strip fenced code blocks (which extractParagraphs ignores anyway) before keeping head + tail prose.
  const prose = text.includes("```")
    ? text.replace(/```[\s\S]*?(?:```|$)/g, "\n\n")
    : text;
  if (prose.length <= MAX_EVENT_TEXT_CHARS) {
    return prose;
  }
  const head = prose.slice(0, 2048);
  let tail = prose.slice(-1024);
  const paraBreak = tail.indexOf("\n\n");
  if (paraBreak >= 0 && paraBreak < 512) {
    tail = tail.slice(paraBreak + 2);
  }
  return `${head}\n\n${tail}`;
}

function estimateEventBytes(ev: TranscriptEvent): number {
  return 96 + ev.text.length * 2;
}

function estimateAsksBytes(asks: ReadonlyArray<[number, string]>): number {
  let total = 64;
  for (const a of asks) {
    total += 96 + a[1].length * 2;
  }
  return total;
}

function estimateProgressBytes(log: ReadonlyArray<[number, string]>): number {
  let total = 64;
  for (const item of log) {
    total += 96 + item[1].length * 2;
  }
  return total;
}

function estimatePointsBytes(pts: ReadonlyArray<ScoreRoundtablePoint>): number {
  let total = 64;
  for (const p of pts) {
    total += 128 + p[0].length * 2 + p[1].length * 2;
    for (const [k, v] of Object.entries(p[2])) {
      total += 64 + k.length * 2 + v.length * 2;
    }
  }
  return total;
}

function estimateStanceBytes(stance: RoundtableStanceDigest | null): number {
  if (!stance) {
    return 64;
  }
  let total = 96 + stance.say.length * 2;
  for (const [k, v] of Object.entries(stance.why)) {
    total += 64 + k.length * 2 + v.length * 2;
  }
  return total;
}

function pruneEventsToBounds(
  events: TranscriptEvent[],
  maxEvents = MAX_EVENTS_PER_FILE
): TranscriptEvent[] {
  if (events.length === 0) {
    return [];
  }
  let sorted = true;
  for (let i = 1; i < events.length; i++) {
    if (events[i].time < events[i - 1].time) {
      sorted = false;
      break;
    }
  }
  if (!sorted) {
    events.sort((a, b) => a.time - b.time);
  }
  const deduped: TranscriptEvent[] = [];
  for (const e of events) {
    const prev = deduped[deduped.length - 1];
    if (!prev || prev.kind !== e.kind || prev.text !== e.text) {
      deduped.push(e);
    }
  }
  const n = deduped.length;
  if (n === 0) {
    return [];
  }
  const maxTime = deduped[n - 1].time;
  const cutoff24h = maxTime - MAX_WINDOW_SEC;

  // Find earliest index needed to keep the 24h window plus MIN_RETAINED_TURNS prior human turns.
  let windowStart = n;
  for (let i = 0; i < n; i++) {
    if (deduped[i].time >= cutoff24h) {
      windowStart = i;
      break;
    }
  }
  let preTurns = 0;
  let keepFrom = windowStart;
  for (let i = windowStart - 1; i >= 0 && preTurns < MIN_RETAINED_TURNS; i--) {
    keepFrom = i;
    if (deduped[i].kind === "user" && isHumanPrompt(deduped[i].text)) {
      preTurns += 1;
    }
  }
  const sliced = keepFrom > 0 ? deduped.slice(keepFrom) : deduped;
  if (sliced.length <= maxEvents) {
    return sliced;
  }

  // When a single window holds more than maxEvents, keep the newest tail AND guarantee
  // at least MIN_RETAINED_TURNS recent human turns with their trailing assistant replies.
  const keep = new Uint8Array(sliced.length);
  const tailBudget = Math.max(64, maxEvents - MIN_RETAINED_TURNS * 2);
  const tailStart = Math.max(0, sliced.length - tailBudget);
  let keptCount = 0;
  for (let i = tailStart; i < sliced.length; i++) {
    keep[i] = 1;
    keptCount += 1;
  }

  let humanTurnsFound = 0;
  let needReply = true;
  for (let i = sliced.length - 1; i >= 0 && humanTurnsFound < MIN_RETAINED_TURNS; i--) {
    const ev = sliced[i];
    if (ev.kind === "user") {
      if (isHumanPrompt(ev.text)) {
        if (!keep[i] && keptCount < maxEvents) {
          keep[i] = 1;
          keptCount += 1;
        }
        humanTurnsFound += 1;
        needReply = true;
      }
    } else if (needReply) {
      if (!keep[i] && keptCount < maxEvents) {
        keep[i] = 1;
        keptCount += 1;
      }
      needReply = false;
    }
  }

  const out: TranscriptEvent[] = [];
  for (let i = 0; i < sliced.length; i++) {
    if (keep[i]) {
      out.push(sliced[i]);
    }
  }
  return out.length > maxEvents ? out.slice(-maxEvents) : out;
}

function pruneAsksList(
  asks: Array<[number, string]>,
  maxAsks = MAX_ASKS_PER_FILE
): Array<[number, string]> {
  if (asks.length === 0) {
    return [];
  }
  let sorted = true;
  for (let i = 1; i < asks.length; i++) {
    if (asks[i][0] < asks[i - 1][0]) {
      sorted = false;
      break;
    }
  }
  if (!sorted) {
    asks.sort((a, b) => a[0] - b[0]);
  }
  const seen = new Set<string>();
  const deduped: Array<[number, string]> = [];
  for (const item of asks) {
    if (seen.has(item[1])) {
      continue;
    }
    seen.add(item[1]);
    deduped.push(item);
  }
  if (deduped.length <= MIN_RETAINED_ASKS) {
    return deduped;
  }
  const maxTime = deduped[deduped.length - 1][0];
  const cutoff24h = maxTime - MAX_WINDOW_SEC;
  let firstIn24h = deduped.length;
  for (let i = 0; i < deduped.length; i++) {
    if (deduped[i][0] >= cutoff24h) {
      firstIn24h = i;
      break;
    }
  }
  const keepStart = Math.min(firstIn24h, Math.max(0, deduped.length - MIN_RETAINED_ASKS));
  const retained = keepStart > 0 ? deduped.slice(keepStart) : deduped;
  return retained.length > maxAsks ? retained.slice(-maxAsks) : retained;
}

export function matchesCodexSiblingName(
  fileName: string,
  sessionId: string
): boolean {
  const sid = String(sessionId ?? "").trim();
  if (!sid) {
    return false;
  }
  const m = CODEX_ROLLOUT_NAME_RE.exec(fileName);
  if (!m) {
    return false;
  }
  const id1 = m[1];
  const id2 = m[2];
  const sidLow = sid.toLowerCase();
  if (!id2) {
    return id1.toLowerCase() === sidLow;
  }
  if (id1.toLowerCase() === sidLow) {
    return CODEX_UUID_RE.test(id2);
  }
  if (id2.toLowerCase() === sidLow) {
    return CODEX_UUID_RE.test(id1);
  }
  return false;
}

async function verifyCodexSessionMeta(
  filePath: string,
  sessionId: string
): Promise<boolean> {
  const sid = String(sessionId ?? "").trim();
  if (!sid) {
    return false;
  }
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(filePath, "r");
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");
    let pos = 0;
    let partial = "";
    let linesChecked = 0;

    while (
      pos < MAX_SESSION_META_READ_BYTES &&
      linesChecked < MAX_SESSION_META_LINES
    ) {
      const toRead = Math.min(CHUNK_BYTES, MAX_SESSION_META_READ_BYTES - pos);
      const { bytesRead } = await fh.read(buf, 0, toRead, pos);
      if (bytesRead <= 0) {
        break;
      }
      pos += bytesRead;
      const text = partial + decoder.write(buf.subarray(0, bytesRead));
      const parts = text.split("\n");
      partial = parts.pop() ?? "";
      for (const rawLine of parts) {
        const trimmed = rawLine.trim();
        if (!trimmed) {
          continue;
        }
        linesChecked += 1;
        if (trimmed.includes("session_meta")) {
          const matched = matchCodexSessionMetaLine(trimmed, sid);
          if (matched !== null) {
            return matched;
          }
        }
        if (linesChecked >= MAX_SESSION_META_LINES) {
          return false;
        }
      }
    }
    const tail = (partial + decoder.end()).trim();
    if (tail && linesChecked < MAX_SESSION_META_LINES && tail.includes("session_meta")) {
      return matchCodexSessionMetaLine(tail, sid) === true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
  }
}

function matchCodexSessionMetaLine(
  line: string,
  sessionId: string
): boolean | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.type !== "session_meta") {
    return null;
  }
  const payload = obj.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return false;
  }
  const pl = payload as Record<string, unknown>;
  const rawId = typeof pl.id === "string" ? pl.id.trim() : "";
  const rawSid = typeof pl.session_id === "string" ? pl.session_id.trim() : "";
  if (rawId && rawSid) {
    return rawId === sessionId && rawSid === sessionId;
  }
  return (rawId || rawSid) === sessionId;
}

interface FileFingerprint {
  headFp: string;
  tailOffset: number;
  tailFp: string;
}

async function computeFileFingerprint(
  fh: fs.promises.FileHandle,
  offset: number
): Promise<FileFingerprint> {
  if (offset <= 0) {
    return { headFp: "", tailOffset: 0, tailFp: "" };
  }
  const headLen = Math.min(offset, HEAD_FP_BYTES);
  const headBuf = Buffer.allocUnsafe(headLen);
  const headRes = await fh.read(headBuf, 0, headLen, 0);
  const headFp = crypto
    .createHash("sha256")
    .update(headBuf.subarray(0, headRes.bytesRead))
    .digest("hex");

  const tailLen = Math.min(offset, TAIL_FP_BYTES);
  const tailOffset = Math.max(0, offset - tailLen);
  const tailBuf = Buffer.allocUnsafe(tailLen);
  const tailRes = await fh.read(tailBuf, 0, tailLen, tailOffset);
  const tailFp = crypto
    .createHash("sha256")
    .update(tailBuf.subarray(0, tailRes.bytesRead))
    .digest("hex");

  return { headFp, tailOffset, tailFp };
}

interface IncrementalFileState {
  resolvedPath: string;
  cli: "claude" | "codex" | "agy";
  size: number;
  mtimeMs: number;
  ino: number;
  offset: number;
  headFp: string;
  tailOffset: number;
  tailFp: string;
  partialLine: string;
  skipLongLine: boolean;
  decoder: StringDecoder;
  committedEvents: TranscriptEvent[];
  eofTailEvents: TranscriptEvent[];
  asks: Array<[number, string]>;
  askSeen: Set<string>;
  eofTailAsk: [number, string] | null;
  estimatedBytes: number;
}

function computeFileEntryBytes(entry: IncrementalFileState): number {
  let bytes =
    512 +
    entry.resolvedPath.length * 2 +
    entry.partialLine.length * 2 +
    entry.headFp.length * 2 +
    entry.tailFp.length * 2;
  for (const ev of entry.committedEvents) {
    bytes += estimateEventBytes(ev);
  }
  for (const ev of entry.eofTailEvents) {
    bytes += estimateEventBytes(ev);
  }
  bytes += estimateAsksBytes(entry.asks);
  for (const s of entry.askSeen) {
    bytes += 64 + s.length * 2;
  }
  if (entry.eofTailAsk) {
    bytes += 96 + entry.eofTailAsk[1].length * 2;
  }
  return bytes;
}

interface MarkdownCacheEntry<T> {
  size: number;
  mtimeMs: number;
  estimatedBytes: number;
  value: T;
}

interface AsksCacheEntry {
  asks: Array<[number, string]>;
  estimatedBytes: number;
}

interface ProgressCacheEntry {
  key: string;
  log: Array<[number, string]>;
  estimatedBytes: number;
}

export interface DigestCacheStats {
  fileEntryCount: number;
  fileBytes: number;
  asksEntryCount: number;
  asksBytes: number;
  progressEntryCount: number;
  progressBytes: number;
  markdownEntryCount: number;
  markdownBytes: number;
  totalBytes: number;
  maxTotalBytes: number;
  activeParses: number;
  maxConcurrentParses: number;
}

export class TranscriptDigestCache {
  private readonly fileEntries = new Map<string, IncrementalFileState>();
  private readonly inFlightFiles = new Map<string, Promise<void>>();
  private readonly inFlightAsks = new Map<string, Promise<void>>();
  private readonly asksByKey = new Map<string, AsksCacheEntry>();
  private readonly taskProgressCache = new Map<string, ProgressCacheEntry>();
  private readonly pointsCache = new Map<
    string,
    MarkdownCacheEntry<ScoreRoundtablePoint[]>
  >();
  private readonly stanceCache = new Map<
    string,
    MarkdownCacheEntry<RoundtableStanceDigest | null>
  >();
  private readonly resolvedFilesCache = new Map<
    string,
    { files: string[]; checkedAtMs: number }
  >();
  private fileCacheBytes = 0;
  private asksCacheBytes = 0;
  private progressCacheBytes = 0;
  private markdownCacheBytes = 0;
  private activeParses = 0;
  private readonly parseWaiters: Array<() => void> = [];

  clear(): void {
    this.fileEntries.clear();
    this.inFlightFiles.clear();
    this.inFlightAsks.clear();
    this.asksByKey.clear();
    this.taskProgressCache.clear();
    this.pointsCache.clear();
    this.stanceCache.clear();
    this.resolvedFilesCache.clear();
    this.fileCacheBytes = 0;
    this.asksCacheBytes = 0;
    this.progressCacheBytes = 0;
    this.markdownCacheBytes = 0;
  }

  getCacheStats(): DigestCacheStats {
    return {
      fileEntryCount: this.fileEntries.size,
      fileBytes: this.fileCacheBytes,
      asksEntryCount: this.asksByKey.size,
      asksBytes: this.asksCacheBytes,
      progressEntryCount: this.taskProgressCache.size,
      progressBytes: this.progressCacheBytes,
      markdownEntryCount: this.pointsCache.size + this.stanceCache.size,
      markdownBytes: this.markdownCacheBytes,
      totalBytes:
        this.fileCacheBytes +
        this.asksCacheBytes +
        this.progressCacheBytes +
        this.markdownCacheBytes,
      maxTotalBytes: MAX_TOTAL_CACHE_BYTES,
      activeParses: this.activeParses,
      maxConcurrentParses: MAX_CONCURRENT_PARSES,
    };
  }

  private async acquireParseSlot(): Promise<void> {
    if (this.activeParses < MAX_CONCURRENT_PARSES) {
      this.activeParses += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.parseWaiters.push(resolve);
    });
  }

  private releaseParseSlot(): void {
    const next = this.parseWaiters.shift();
    if (next) {
      next();
    } else {
      this.activeParses = Math.max(0, this.activeParses - 1);
    }
  }

  private touchFileEntry(key: string, entry: IncrementalFileState): void {
    const prev = this.fileEntries.get(key);
    if (prev) {
      this.fileCacheBytes -= prev.estimatedBytes;
      this.fileEntries.delete(key);
    }
    // Enforce single-entry byte ceiling before storing.
    let bytes = computeFileEntryBytes(entry);
    while (bytes > MAX_SINGLE_FILE_ENTRY_BYTES && entry.committedEvents.length > 32) {
      const targetLen = Math.max(32, Math.floor(entry.committedEvents.length / 2));
      entry.committedEvents = pruneEventsToBounds(entry.committedEvents, targetLen);
      bytes = computeFileEntryBytes(entry);
    }
    while (bytes > MAX_SINGLE_FILE_ENTRY_BYTES && entry.asks.length > MIN_RETAINED_ASKS) {
      const targetAsks = Math.max(
        MIN_RETAINED_ASKS,
        Math.floor(entry.asks.length / 2)
      );
      entry.asks = entry.asks.slice(-targetAsks);
      entry.askSeen = new Set(entry.asks.map((a) => a[1]));
      bytes = computeFileEntryBytes(entry);
    }
    entry.estimatedBytes = bytes;
    this.fileEntries.set(key, entry);
    this.fileCacheBytes += entry.estimatedBytes;
    this.evictFileEntriesLru(key);
  }

  private deleteFileEntry(key: string): void {
    const prev = this.fileEntries.get(key);
    if (prev) {
      this.fileCacheBytes = Math.max(0, this.fileCacheBytes - prev.estimatedBytes);
      this.fileEntries.delete(key);
    }
  }

  private evictFileEntriesLru(protectedKey?: string): void {
    if (
      this.fileCacheBytes <= MAX_FILE_CACHE_BYTES &&
      this.fileEntries.size <= MAX_FILE_ENTRIES
    ) {
      return;
    }
    for (const [k, entry] of this.fileEntries) {
      if (
        this.fileCacheBytes <= MAX_FILE_CACHE_BYTES &&
        this.fileEntries.size <= MAX_FILE_ENTRIES
      ) {
        break;
      }
      if (k === protectedKey || this.inFlightFiles.has(k)) {
        continue;
      }
      this.fileEntries.delete(k);
      this.fileCacheBytes = Math.max(0, this.fileCacheBytes - entry.estimatedBytes);
    }
  }

  private setAsksEntry(key: string, asks: Array<[number, string]>): void {
    const prev = this.asksByKey.get(key);
    if (prev) {
      this.asksCacheBytes = Math.max(0, this.asksCacheBytes - prev.estimatedBytes);
      this.asksByKey.delete(key);
    }
    const bounded = pruneAsksList([...asks]);
    const estimatedBytes = estimateAsksBytes(bounded) + key.length * 2;
    this.asksByKey.set(key, { asks: bounded, estimatedBytes });
    this.asksCacheBytes += estimatedBytes;
    for (const [k, entry] of this.asksByKey) {
      if (
        this.asksCacheBytes <= MAX_ASKS_CACHE_BYTES &&
        this.asksByKey.size <= MAX_ASKS_ENTRIES
      ) {
        break;
      }
      if (k === key) {
        continue;
      }
      this.asksByKey.delete(k);
      this.asksCacheBytes = Math.max(0, this.asksCacheBytes - entry.estimatedBytes);
    }
  }

  private getAsksEntry(key: string): Array<[number, string]> | undefined {
    const hit = this.asksByKey.get(key);
    if (!hit) {
      return undefined;
    }
    this.asksByKey.delete(key);
    this.asksByKey.set(key, hit);
    return hit.asks;
  }

  private setProgressEntry(
    taskId: string,
    key: string,
    log: Array<[number, string]>
  ): void {
    const prev = this.taskProgressCache.get(taskId);
    if (prev) {
      this.progressCacheBytes = Math.max(
        0,
        this.progressCacheBytes - prev.estimatedBytes
      );
      this.taskProgressCache.delete(taskId);
    }
    const bounded = log.length > MAX_EVENTS_PER_FILE ? log.slice(-MAX_EVENTS_PER_FILE) : log;
    const estimatedBytes =
      estimateProgressBytes(bounded) + taskId.length * 2 + key.length * 2;
    this.taskProgressCache.set(taskId, { key, log: bounded, estimatedBytes });
    this.progressCacheBytes += estimatedBytes;
    for (const [k, entry] of this.taskProgressCache) {
      if (
        this.progressCacheBytes <= MAX_PROGRESS_CACHE_BYTES &&
        this.taskProgressCache.size <= MAX_PROGRESS_ENTRIES
      ) {
        break;
      }
      if (k === taskId) {
        continue;
      }
      this.taskProgressCache.delete(k);
      this.progressCacheBytes = Math.max(
        0,
        this.progressCacheBytes - entry.estimatedBytes
      );
    }
  }

  private setResolvedFilesCache(
    key: string,
    files: string[],
    checkedAtMs: number
  ): void {
    this.resolvedFilesCache.delete(key);
    this.resolvedFilesCache.set(key, { files, checkedAtMs });
    while (this.resolvedFilesCache.size > MAX_RESOLVED_FILES_ENTRIES) {
      const oldest = this.resolvedFilesCache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.resolvedFilesCache.delete(oldest);
    }
  }

  private evictMarkdownCachesLru(protectedKey?: string): void {
    while (
      this.pointsCache.size > MAX_MARKDOWN_ENTRIES ||
      this.markdownCacheBytes > MAX_MARKDOWN_CACHE_BYTES
    ) {
      let evicted = false;
      for (const [k, entry] of this.pointsCache) {
        if (k === protectedKey) continue;
        this.pointsCache.delete(k);
        this.markdownCacheBytes = Math.max(
          0,
          this.markdownCacheBytes - entry.estimatedBytes
        );
        evicted = true;
        break;
      }
      if (
        !evicted ||
        (this.pointsCache.size <= MAX_MARKDOWN_ENTRIES &&
          this.stanceCache.size <= MAX_MARKDOWN_ENTRIES &&
          this.markdownCacheBytes <= MAX_MARKDOWN_CACHE_BYTES)
      ) {
        break;
      }
    }
    while (
      this.stanceCache.size > MAX_MARKDOWN_ENTRIES ||
      this.markdownCacheBytes > MAX_MARKDOWN_CACHE_BYTES
    ) {
      let evicted = false;
      for (const [k, entry] of this.stanceCache) {
        if (k === protectedKey) continue;
        this.stanceCache.delete(k);
        this.markdownCacheBytes = Math.max(
          0,
          this.markdownCacheBytes - entry.estimatedBytes
        );
        evicted = true;
        break;
      }
      if (!evicted) {
        break;
      }
    }
  }

  private fileCacheKey(cli: "claude" | "codex" | "agy", resolvedPath: string): string {
    return `${cli}::${resolvedPath.toLowerCase()}`;
  }

  private asksCacheKey(
    cli: "claude" | "codex" | "agy",
    transcriptPath: string,
    sessionId?: string | null
  ): string {
    return `${cli}::${path.resolve(stripWinLongPrefix(transcriptPath)).toLowerCase()}::${String(sessionId ?? "").trim()}`;
  }

  private async resolveTranscriptFiles(
    cli: "claude" | "codex" | "agy",
    rawPath: string | null | undefined,
    sessionId?: string | null
  ): Promise<string[]> {
    const cleanPath = stripWinLongPrefix(rawPath);
    if (!cleanPath) {
      return [];
    }
    const cacheKey = `${cli}::${cleanPath.toLowerCase()}::${String(sessionId ?? "").trim()}`;
    const cached = this.resolvedFilesCache.get(cacheKey);
    if (cached && Date.now() - cached.checkedAtMs < 5000) {
      this.resolvedFilesCache.delete(cacheKey);
      this.resolvedFilesCache.set(cacheKey, cached);
      return cached.files;
    }

    let files: string[] = [];
    if (cli === "agy") {
      if (path.basename(cleanPath).toLowerCase() === "transcript.jsonl") {
        const fullSibling = path.join(path.dirname(cleanPath), "transcript_full.jsonl");
        try {
          const st = await fs.promises.stat(fullSibling);
          if (st.isFile()) {
            files = [fullSibling];
          }
        } catch {
          // Fall back to transcript.jsonl when transcript_full.jsonl does not exist.
        }
      }
      if (files.length === 0) {
        files = [cleanPath];
      }
    } else if (cli === "codex") {
      const seen = new Set<string>();
      const out: string[] = [];
      const resolvedPrimary = path.resolve(cleanPath);
      const primaryLow = resolvedPrimary.toLowerCase();
      seen.add(primaryLow);
      out.push(resolvedPrimary);

      const sid = String(sessionId ?? "").trim();
      if (sid) {
        const dir = path.dirname(cleanPath);
        try {
          const dirEntries = await fs.promises.readdir(dir);
          for (const name of dirEntries) {
            if (!matchesCodexSiblingName(name, sid)) {
              continue;
            }
            const cand = path.resolve(path.join(dir, name));
            const low = cand.toLowerCase();
            if (seen.has(low)) {
              continue;
            }
            if (await verifyCodexSessionMeta(cand, sid)) {
              seen.add(low);
              out.push(cand);
            }
          }
        } catch {
          // Ignore directory read errors.
        }
      }
      out.sort((a, b) => a.localeCompare(b));
      files = out;
    } else {
      files = [cleanPath];
    }

    this.setResolvedFilesCache(cacheKey, files, Date.now());
    return files;
  }

  private async verifyExistingFingerprint(
    resolvedPath: string,
    existing: IncrementalFileState
  ): Promise<boolean> {
    if (existing.offset === 0) {
      return true;
    }
    let fh: fs.promises.FileHandle | null = null;
    try {
      fh = await fs.promises.open(resolvedPath, "r");
      const fp = await computeFileFingerprint(fh, existing.offset);
      return (
        fp.headFp === existing.headFp &&
        fp.tailOffset === existing.tailOffset &&
        fp.tailFp === existing.tailFp
      );
    } catch {
      return false;
    } finally {
      if (fh) {
        await fh.close().catch(() => undefined);
      }
    }
  }

  private async ensureFileUpToDate(
    cli: "claude" | "codex" | "agy",
    filePath: string
  ): Promise<IncrementalFileState | null> {
    const resolvedPath = path.resolve(stripWinLongPrefix(filePath));
    const key = this.fileCacheKey(cli, resolvedPath);

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(resolvedPath);
      if (!stat.isFile()) {
        this.deleteFileEntry(key);
        return null;
      }
    } catch {
      this.deleteFileEntry(key);
      return null;
    }

    const existing = this.fileEntries.get(key);
    if (
      existing &&
      existing.size === stat.size &&
      existing.mtimeMs === stat.mtimeMs &&
      existing.ino === stat.ino &&
      !this.inFlightFiles.has(key)
    ) {
      if (await this.verifyExistingFingerprint(resolvedPath, existing)) {
        this.touchFileEntry(key, existing);
        return existing;
      }
    }

    const pending = this.inFlightFiles.get(key);
    if (pending) {
      await pending;
      const after = this.fileEntries.get(key) ?? null;
      if (after) {
        this.touchFileEntry(key, after);
      }
      return after;
    }

    const run = this.readFileIncremental(cli, resolvedPath, key, stat).finally(
      () => {
        this.inFlightFiles.delete(key);
      }
    );
    this.inFlightFiles.set(key, run);
    await run;
    return this.fileEntries.get(key) ?? null;
  }

  private createFreshFileState(
    cli: "claude" | "codex" | "agy",
    resolvedPath: string
  ): IncrementalFileState {
    return {
      resolvedPath,
      cli,
      size: 0,
      mtimeMs: 0,
      ino: 0,
      offset: 0,
      headFp: "",
      tailOffset: 0,
      tailFp: "",
      partialLine: "",
      skipLongLine: false,
      decoder: new StringDecoder("utf8"),
      committedEvents: [],
      eofTailEvents: [],
      asks: [],
      askSeen: new Set<string>(),
      eofTailAsk: null,
      estimatedBytes: 0,
    };
  }

  private async readFileIncremental(
    cli: "claude" | "codex" | "agy",
    resolvedPath: string,
    key: string,
    stat: fs.Stats
  ): Promise<void> {
    await this.acquireParseSlot();
    let fh: fs.promises.FileHandle | null = null;
    try {
      fh = await fs.promises.open(resolvedPath, "r");
      const liveStat = await fh.stat().catch(() => stat);
      if (!liveStat.isFile()) {
        this.deleteFileEntry(key);
        return;
      }

      let entry = this.fileEntries.get(key);
      let mustRebuild = !entry || liveStat.size < entry.offset;

      if (!mustRebuild && entry) {
        if (entry.ino !== liveStat.ino) {
          mustRebuild = true;
        } else if (liveStat.size === entry.offset) {
          if (liveStat.mtimeMs !== entry.mtimeMs) {
            mustRebuild = true;
          } else if (entry.offset > 0) {
            const fp = await computeFileFingerprint(fh, entry.offset);
            if (
              fp.headFp !== entry.headFp ||
              fp.tailOffset !== entry.tailOffset ||
              fp.tailFp !== entry.tailFp
            ) {
              mustRebuild = true;
            } else {
              this.touchFileEntry(key, entry);
              return;
            }
          } else {
            this.touchFileEntry(key, entry);
            return;
          }
        } else if (entry.offset > 0) {
          // File grew: verify the previously read head & tail fingerprint before appending.
          const fp = await computeFileFingerprint(fh, entry.offset);
          if (
            fp.headFp !== entry.headFp ||
            fp.tailOffset !== entry.tailOffset ||
            fp.tailFp !== entry.tailFp
          ) {
            mustRebuild = true;
          }
        }
      }

      if (mustRebuild || !entry) {
        entry = this.createFreshFileState(cli, resolvedPath);
      }

      const buf = Buffer.allocUnsafe(CHUNK_BYTES);
      let pos = entry.offset;
      let sliceStart = performance.now();

      while (pos < liveStat.size) {
        const toRead = Math.min(CHUNK_BYTES, liveStat.size - pos);
        const { bytesRead } = await fh.read(buf, 0, toRead, pos);
        if (bytesRead <= 0) {
          break;
        }
        pos += bytesRead;
        entry.offset = pos;

        const chunkStr = entry.decoder.write(buf.subarray(0, bytesRead));
        let text: string;
        if (entry.skipLongLine) {
          const nl = chunkStr.indexOf("\n");
          if (nl === -1) {
            if (performance.now() - sliceStart >= SLICE_BUDGET_MS) {
              await yieldEventLoop();
              sliceStart = performance.now();
            }
            continue;
          }
          entry.skipLongLine = false;
          text = chunkStr.slice(nl + 1);
        } else {
          text = entry.partialLine + chunkStr;
        }

        const parts = text.split("\n");
        const nextPartial = parts.pop() ?? "";
        if (nextPartial.length > MAX_PARTIAL_LINE_CHARS) {
          entry.partialLine = "";
          entry.skipLongLine = true;
        } else {
          entry.partialLine = nextPartial;
        }

        let parsedInSlice = 0;
        for (const raw of parts) {
          const ev = parseTranscriptLine(cli, raw);
          if (ev) {
            if (ev.kind === "user") {
              const askTxt = extractAskTextFromUserText(ev.text);
              if (askTxt && !entry.askSeen.has(askTxt)) {
                entry.askSeen.add(askTxt);
                entry.asks.push([ev.time, askTxt]);
                if (entry.asks.length >= ASKS_PRUNE_THRESHOLD) {
                  entry.asks = pruneAsksList(entry.asks);
                  entry.askSeen = new Set(entry.asks.map((a) => a[1]));
                }
              }
            }
            entry.committedEvents.push({
              time: ev.time,
              kind: ev.kind,
              text: capStoredEventText(ev.kind, ev.text),
            });
            if (entry.committedEvents.length >= EVENTS_PRUNE_THRESHOLD) {
              entry.committedEvents = pruneEventsToBounds(entry.committedEvents);
            }
          }
          parsedInSlice += 1;
          if (
            parsedInSlice >= LINES_PER_YIELD ||
            performance.now() - sliceStart >= SLICE_BUDGET_MS
          ) {
            parsedInSlice = 0;
            await yieldEventLoop();
            sliceStart = performance.now();
          }
        }
        if (pos < liveStat.size) {
          await yieldEventLoop();
          sliceStart = performance.now();
        }
      }

      // Speculatively parse trailing line if the file does not end with a newline.
      entry.eofTailEvents = [];
      entry.eofTailAsk = null;
      if (!entry.skipLongLine && entry.partialLine.trim()) {
        const tailEv = parseTranscriptLine(cli, entry.partialLine);
        if (tailEv) {
          if (tailEv.kind === "user") {
            const askTxt = extractAskTextFromUserText(tailEv.text);
            if (askTxt) {
              entry.eofTailAsk = [tailEv.time, askTxt];
            }
          }
          entry.eofTailEvents.push({
            time: tailEv.time,
            kind: tailEv.kind,
            text: capStoredEventText(tailEv.kind, tailEv.text),
          });
        }
      }

      entry.committedEvents = pruneEventsToBounds(entry.committedEvents);
      entry.asks = pruneAsksList(entry.asks);
      entry.askSeen = new Set(entry.asks.map((a) => a[1]));

      const endFp = await computeFileFingerprint(fh, entry.offset);
      entry.headFp = endFp.headFp;
      entry.tailOffset = endFp.tailOffset;
      entry.tailFp = endFp.tailFp;
      entry.size = liveStat.size;
      entry.mtimeMs = liveStat.mtimeMs;
      entry.ino = liveStat.ino;

      this.touchFileEntry(key, entry);
    } catch {
      this.deleteFileEntry(key);
    } finally {
      if (fh) {
        await fh.close().catch(() => undefined);
      }
      this.releaseParseSlot();
    }
  }

  private getEntryEffectiveAsks(
    entry: IncrementalFileState
  ): Array<[number, string]> {
    if (!entry.eofTailAsk) {
      return entry.asks;
    }
    if (entry.askSeen.has(entry.eofTailAsk[1])) {
      return entry.asks;
    }
    return pruneAsksList([...entry.asks, entry.eofTailAsk]);
  }

  private async readCombinedEvents(
    cli: "claude" | "codex" | "agy",
    transcriptPath: string | null | undefined,
    sessionId?: string | null
  ): Promise<{ events: TranscriptEvent[]; asks: Array<[number, string]>; sig: string }> {
    const files = await this.resolveTranscriptFiles(cli, transcriptPath, sessionId);
    if (files.length === 0) {
      return { events: [], asks: [], sig: "" };
    }
    const rawEvents: TranscriptEvent[] = [];
    const rawAsks: Array<[number, string]> = [];
    const sigParts: string[] = [];
    for (const f of files) {
      const entry = await this.ensureFileUpToDate(cli, f);
      if (!entry) {
        continue;
      }
      sigParts.push(
        `${entry.resolvedPath}:${entry.size}:${entry.mtimeMs}:${entry.tailFp.slice(0, 12)}`
      );
      for (const ev of entry.committedEvents) {
        rawEvents.push(ev);
      }
      for (const ev of entry.eofTailEvents) {
        rawEvents.push(ev);
      }
      for (const a of entry.asks) {
        rawAsks.push(a);
      }
      if (entry.eofTailAsk) {
        rawAsks.push(entry.eofTailAsk);
      }
    }
    const normalized = normalizeTranscriptEvents(rawEvents);
    const asks = pruneAsksList(rawAsks);
    return { events: normalized, asks, sig: sigParts.join("|") };
  }

  getCachedAsks(
    cli: CliKind | string,
    transcriptPath: string | null | undefined,
    sessionId?: string | null
  ): Array<[number, string]> {
    const cleanPath = stripWinLongPrefix(transcriptPath);
    if (!cleanPath) {
      return [];
    }
    const normCli = normalizeDigestCli(cli);
    const key = this.asksCacheKey(normCli, cleanPath, sessionId);
    const direct = this.getAsksEntry(key);
    if (direct) {
      return direct;
    }
    // Check single-file entry when no combined entry has been populated yet.
    const resolved = path.resolve(cleanPath);
    const fkey = this.fileCacheKey(normCli, resolved);
    const single = this.fileEntries.get(fkey);
    if (single) {
      this.touchFileEntry(fkey, single);
      return this.getEntryEffectiveAsks(single);
    }
    return [];
  }

  scheduleAsksLoad(
    cli: CliKind | string,
    transcriptPath: string | null | undefined,
    onReady?: () => void,
    sessionId?: string | null
  ): void {
    const cleanPath = stripWinLongPrefix(transcriptPath);
    if (!cleanPath) {
      return;
    }
    const normCli = normalizeDigestCli(cli);
    const key = this.asksCacheKey(normCli, cleanPath, sessionId);
    if (this.inFlightAsks.has(key)) {
      return;
    }
    const prevAsks = this.asksByKey.get(key)?.asks;
    const run = (async () => {
      try {
        const res = await this.readCombinedEvents(normCli, cleanPath, sessionId);
        const changed =
          !prevAsks ||
          prevAsks.length !== res.asks.length ||
          (res.asks.length > 0 &&
            (prevAsks[prevAsks.length - 1]?.[0] !==
              res.asks[res.asks.length - 1]?.[0] ||
              prevAsks[prevAsks.length - 1]?.[1] !==
                res.asks[res.asks.length - 1]?.[1]));
        this.setAsksEntry(key, res.asks);
        if (changed && onReady) {
          onReady();
        }
      } catch {
        // Never throw on background ask loading.
      }
    })().finally(() => {
      this.inFlightAsks.delete(key);
    });
    this.inFlightAsks.set(key, run);
  }

  async getConversationTalk(
    cli: CliKind | string,
    transcriptPath: string | null | undefined,
    sessionId: string | null | undefined,
    t0: number,
    nowSec: number,
    before = 3
  ): Promise<ScoreTalkEntry[]> {
    const cleanPath = stripWinLongPrefix(transcriptPath);
    if (!cleanPath) {
      return [];
    }
    try {
      const normCli = normalizeDigestCli(cli);
      const { events, asks } = await this.readCombinedEvents(
        normCli,
        cleanPath,
        sessionId
      );
      this.setAsksEntry(this.asksCacheKey(normCli, cleanPath, sessionId), asks);
      return extractTalkFromEvents(events, t0, nowSec, before);
    } catch {
      return [];
    }
  }

  getCachedTaskProgress(taskId: string): Array<[number, string]> | undefined {
    const hit = this.taskProgressCache.get(taskId);
    if (!hit) {
      return undefined;
    }
    this.taskProgressCache.delete(taskId);
    this.taskProgressCache.set(taskId, hit);
    return hit.log;
  }

  async getTaskProgress(
    taskId: string,
    cli: CliKind | string,
    transcriptPath: string | null | undefined,
    sessionId: string | null | undefined,
    st: number,
    en: number
  ): Promise<Array<[number, string]>> {
    const cleanPath = stripWinLongPrefix(transcriptPath);
    if (!cleanPath) {
      return [];
    }
    try {
      const normCli = normalizeDigestCli(cli);
      const { events, sig } = await this.readCombinedEvents(
        normCli,
        cleanPath,
        sessionId
      );
      const cacheKey = `${sig}::${st}::${en}`;
      const cached = this.taskProgressCache.get(taskId);
      if (cached && cached.key === cacheKey) {
        this.taskProgressCache.delete(taskId);
        this.taskProgressCache.set(taskId, cached);
        return cached.log;
      }
      const log = extractProgressFromEvents(events, st, en);
      if (taskId) {
        this.setProgressEntry(taskId, cacheKey, log);
      }
      return log;
    } catch {
      return [];
    }
  }

  async getRoundtablePoints(
    conclusionPath: string | null | undefined,
    participantsOrder?: readonly string[]
  ): Promise<ScoreRoundtablePoint[]> {
    const cleanPath = stripWinLongPrefix(conclusionPath);
    if (!cleanPath) {
      return [];
    }
    const resolved = path.resolve(cleanPath);
    try {
      const stat = await fs.promises.stat(resolved);
      if (!stat.isFile()) {
        return [];
      }
      const cacheKey = `${resolved.toLowerCase()}::${(participantsOrder ?? ["claude", "codex", "agy"]).join(",")}`;
      const prev = this.pointsCache.get(cacheKey);
      if (prev && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs) {
        this.pointsCache.delete(cacheKey);
        this.pointsCache.set(cacheKey, prev);
        return prev.value;
      }
      const md = await fs.promises.readFile(resolved, "utf8");
      const pts = parseRoundtablePoints(md, participantsOrder);
      if (prev) {
        this.markdownCacheBytes = Math.max(
          0,
          this.markdownCacheBytes - prev.estimatedBytes
        );
        this.pointsCache.delete(cacheKey);
      }
      const estimatedBytes = estimatePointsBytes(pts) + cacheKey.length * 2;
      this.pointsCache.set(cacheKey, {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        estimatedBytes,
        value: pts,
      });
      this.markdownCacheBytes += estimatedBytes;
      this.evictMarkdownCachesLru(cacheKey);
      return pts;
    } catch {
      return [];
    }
  }

  getCachedRoundtablePoints(
    conclusionPath: string | null | undefined,
    participantsOrder?: readonly string[]
  ): ScoreRoundtablePoint[] | undefined {
    const cleanPath = stripWinLongPrefix(conclusionPath);
    if (!cleanPath) {
      return undefined;
    }
    const cacheKey = `${path.resolve(cleanPath).toLowerCase()}::${(participantsOrder ?? ["claude", "codex", "agy"]).join(",")}`;
    const hit = this.pointsCache.get(cacheKey);
    if (!hit) {
      return undefined;
    }
    this.pointsCache.delete(cacheKey);
    this.pointsCache.set(cacheKey, hit);
    return hit.value;
  }

  async getRoundtableStance(
    answerPath: string | null | undefined
  ): Promise<RoundtableStanceDigest | null> {
    const cleanPath = stripWinLongPrefix(answerPath);
    if (!cleanPath) {
      return null;
    }
    const resolved = path.resolve(cleanPath);
    try {
      const stat = await fs.promises.stat(resolved);
      if (!stat.isFile()) {
        return null;
      }
      const key = resolved.toLowerCase();
      const prev = this.stanceCache.get(key);
      if (prev && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs) {
        this.stanceCache.delete(key);
        this.stanceCache.set(key, prev);
        return prev.value;
      }
      const md = await fs.promises.readFile(resolved, "utf8");
      const stance = parseRoundtableStance(md);
      if (prev) {
        this.markdownCacheBytes = Math.max(
          0,
          this.markdownCacheBytes - prev.estimatedBytes
        );
        this.stanceCache.delete(key);
      }
      const estimatedBytes = estimateStanceBytes(stance) + key.length * 2;
      this.stanceCache.set(key, {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        estimatedBytes,
        value: stance,
      });
      this.markdownCacheBytes += estimatedBytes;
      this.evictMarkdownCachesLru(key);
      return stance;
    } catch {
      return null;
    }
  }

  getCachedRoundtableStance(
    answerPath: string | null | undefined
  ): RoundtableStanceDigest | null | undefined {
    const cleanPath = stripWinLongPrefix(answerPath);
    if (!cleanPath) {
      return undefined;
    }
    const key = path.resolve(cleanPath).toLowerCase();
    const hit = this.stanceCache.get(key);
    if (!hit) {
      return undefined;
    }
    this.stanceCache.delete(key);
    this.stanceCache.set(key, hit);
    return hit.value;
  }

  async getRoundtableDigest(
    rt: RoundtableIndexRecord
  ): Promise<RoundtableFullDigest> {
    const artifactDir = stripWinLongPrefix(rt.artifact_dir);
    const conclusionPath =
      typeof rt.conclusion_path === "string" && rt.conclusion_path.trim()
        ? stripWinLongPrefix(rt.conclusion_path)
        : artifactDir
        ? path.join(artifactDir, "conclusion.md")
        : "";

    const hostPid = String(rt.host?.participant_id ?? rt.participants?.[0] ?? "claude");
    const whoCli: Record<string, "claude" | "codex" | "agy"> = {
      [hostPid]: normalizeDigestCli(rt.host?.cli ?? "claude"),
    };
    for (const [pid, spec] of Object.entries(rt.reviewers ?? {})) {
      whoCli[pid] = normalizeDigestCli(spec?.cli ?? spec?.to ?? pid);
    }

    const pts = await this.getRoundtablePoints(conclusionPath);
    const rounds: RoundtableRoundDigest[] = [];

    for (const rnd of rt.rounds ?? []) {
      const n = Number(rnd.number ?? 0);
      const say: Record<string, string> = {};
      const why: Record<string, Record<string, string>> = {};
      if (!artifactDir || n <= 0) {
        rounds.push({ n, say, why });
        continue;
      }
      const padRound = String(n).padStart(3, "0");
      const entries = Object.entries(whoCli);
      await Promise.all(
        entries.map(async ([pid, cli]) => {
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
          let stance: RoundtableStanceDigest | null = null;
          for (const p of candPaths) {
            stance = await this.getRoundtableStance(p);
            if (stance) {
              break;
            }
          }
          if (stance) {
            if (stance.say) {
              say[cli] = stance.say;
            }
            if (Object.keys(stance.why).length > 0) {
              why[cli] = stance.why;
            }
          }
        })
      );
      rounds.push({ n, say, why });
    }

    return { pts, rounds };
  }
}

export const sharedTranscriptDigestCache = new TranscriptDigestCache();
