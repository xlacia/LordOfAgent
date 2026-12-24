import * as fs from "fs";
import * as path from "path";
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

const CHUNK_BYTES = 256 * 1024;
const LINES_PER_YIELD = 400;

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

export function extractAsksFromEvents(
  events: readonly TranscriptEvent[]
): Array<[number, string]> {
  const raw: Array<[number, string]> = [];
  for (const e of events) {
    if (e.kind !== "user") {
      continue;
    }
    const compact = e.text
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (
      !compact ||
      compact[0] === "<" ||
      compact[0] === "[" ||
      compact.startsWith("This session is being") ||
      compact.startsWith("# AGENTS") ||
      compact.startsWith("Caveat")
    ) {
      continue;
    }
    raw.push([e.time, compact.slice(0, 90)]);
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

interface IncrementalFileState {
  resolvedPath: string;
  cli: "claude" | "codex" | "agy";
  size: number;
  mtimeMs: number;
  offset: number;
  partialLine: string;
  decoder: StringDecoder;
  committedEvents: TranscriptEvent[];
  eofTailEvents: TranscriptEvent[];
  asks: Array<[number, string]>;
}

interface MarkdownCacheEntry<T> {
  size: number;
  mtimeMs: number;
  value: T;
}

export class TranscriptDigestCache {
  private readonly fileEntries = new Map<string, IncrementalFileState>();
  private readonly inFlightFiles = new Map<string, Promise<void>>();
  private readonly inFlightAsks = new Map<string, Promise<void>>();
  private readonly asksByKey = new Map<string, Array<[number, string]>>();
  private readonly taskProgressCache = new Map<
    string,
    { key: string; log: Array<[number, string]> }
  >();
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

  clear(): void {
    this.fileEntries.clear();
    this.inFlightFiles.clear();
    this.inFlightAsks.clear();
    this.asksByKey.clear();
    this.taskProgressCache.clear();
    this.pointsCache.clear();
    this.stanceCache.clear();
    this.resolvedFilesCache.clear();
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
      const sid = String(sessionId ?? "").trim();
      if (sid) {
        const dir = path.dirname(cleanPath);
        try {
          const dirEntries = await fs.promises.readdir(dir);
          for (const name of dirEntries) {
            if (name.endsWith(".jsonl") && name.includes(sid)) {
              const cand = path.resolve(path.join(dir, name));
              const low = cand.toLowerCase();
              if (!seen.has(low)) {
                seen.add(low);
                out.push(cand);
              }
            }
          }
        } catch {
          // Ignore directory read errors.
        }
      }
      const resolvedPrimary = path.resolve(cleanPath);
      if (!seen.has(resolvedPrimary.toLowerCase())) {
        out.push(resolvedPrimary);
      }
      out.sort((a, b) => a.localeCompare(b));
      files = out;
    } else {
      files = [cleanPath];
    }

    this.resolvedFilesCache.set(cacheKey, {
      files,
      checkedAtMs: Date.now(),
    });
    return files;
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
        this.fileEntries.delete(key);
        return null;
      }
    } catch {
      this.fileEntries.delete(key);
      return null;
    }

    const existing = this.fileEntries.get(key);
    if (
      existing &&
      existing.size === stat.size &&
      existing.mtimeMs === stat.mtimeMs
    ) {
      return existing;
    }

    const pending = this.inFlightFiles.get(key);
    if (pending) {
      await pending;
      return this.fileEntries.get(key) ?? null;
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

  private async readFileIncremental(
    cli: "claude" | "codex" | "agy",
    resolvedPath: string,
    key: string,
    stat: fs.Stats
  ): Promise<void> {
    let entry = this.fileEntries.get(key);
    if (!entry || stat.size < entry.offset) {
      entry = {
        resolvedPath,
        cli,
        size: 0,
        mtimeMs: 0,
        offset: 0,
        partialLine: "",
        decoder: new StringDecoder("utf8"),
        committedEvents: [],
        eofTailEvents: [],
        asks: [],
      };
      this.fileEntries.set(key, entry);
    }

    if (stat.size === entry.offset) {
      entry.size = stat.size;
      entry.mtimeMs = stat.mtimeMs;
      return;
    }

    let fh: fs.promises.FileHandle | null = null;
    try {
      fh = await fs.promises.open(resolvedPath, "r");
      const buf = Buffer.allocUnsafe(CHUNK_BYTES);
      let pos = entry.offset;

      while (pos < stat.size) {
        const toRead = Math.min(CHUNK_BYTES, stat.size - pos);
        const { bytesRead } = await fh.read(buf, 0, toRead, pos);
        if (bytesRead <= 0) {
          break;
        }
        pos += bytesRead;
        entry.offset = pos;
        const text = entry.partialLine + entry.decoder.write(buf.subarray(0, bytesRead));
        const parts = text.split("\n");
        entry.partialLine = parts.pop() ?? "";

        let parsedInSlice = 0;
        for (const raw of parts) {
          const ev = parseTranscriptLine(cli, raw);
          if (ev) {
            entry.committedEvents.push(ev);
          }
          parsedInSlice += 1;
          if (parsedInSlice >= LINES_PER_YIELD) {
            parsedInSlice = 0;
            await yieldEventLoop();
          }
        }
        if (pos < stat.size) {
          await yieldEventLoop();
        }
      }

      // Speculatively parse trailing line if a file does not end with a newline.
      entry.eofTailEvents = [];
      if (entry.partialLine.trim()) {
        const tailEv = parseTranscriptLine(cli, entry.partialLine);
        if (tailEv) {
          entry.eofTailEvents.push(tailEv);
        }
      }
      const allRawEvents =
        entry.eofTailEvents.length > 0
          ? [...entry.committedEvents, ...entry.eofTailEvents]
          : entry.committedEvents;
      entry.asks = extractAsksFromEvents(allRawEvents);
      entry.size = stat.size;
      entry.mtimeMs = stat.mtimeMs;
    } catch {
      this.fileEntries.delete(key);
    } finally {
      if (fh) {
        await fh.close().catch(() => undefined);
      }
    }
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
    const sigParts: string[] = [];
    for (const f of files) {
      const entry = await this.ensureFileUpToDate(cli, f);
      if (!entry) {
        continue;
      }
      sigParts.push(`${entry.resolvedPath}:${entry.size}:${entry.mtimeMs}`);
      for (const ev of entry.committedEvents) {
        rawEvents.push(ev);
      }
      for (const ev of entry.eofTailEvents) {
        rawEvents.push(ev);
      }
    }
    const normalized = normalizeTranscriptEvents(rawEvents);
    const asks = extractAsksFromEvents(normalized);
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
    const direct = this.asksByKey.get(key);
    if (direct) {
      return direct;
    }
    // Check single-file entry when no combined entry has been populated yet.
    const resolved = path.resolve(cleanPath);
    const single = this.fileEntries.get(this.fileCacheKey(normCli, resolved));
    return single ? single.asks : [];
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
    const prevAsks = this.asksByKey.get(key);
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
        this.asksByKey.set(key, res.asks);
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
      this.asksByKey.set(this.asksCacheKey(normCli, cleanPath, sessionId), asks);
      return extractTalkFromEvents(events, t0, nowSec, before);
    } catch {
      return [];
    }
  }

  getCachedTaskProgress(taskId: string): Array<[number, string]> | undefined {
    return this.taskProgressCache.get(taskId)?.log;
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
        return cached.log;
      }
      const log = extractProgressFromEvents(events, st, en);
      if (taskId) {
        this.taskProgressCache.set(taskId, { key: cacheKey, log });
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
        return prev.value;
      }
      const md = await fs.promises.readFile(resolved, "utf8");
      const pts = parseRoundtablePoints(md, participantsOrder);
      this.pointsCache.set(cacheKey, {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        value: pts,
      });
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
    return this.pointsCache.get(cacheKey)?.value;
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
        return prev.value;
      }
      const md = await fs.promises.readFile(resolved, "utf8");
      const stance = parseRoundtableStance(md);
      this.stanceCache.set(key, {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        value: stance,
      });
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
    return this.stanceCache.get(path.resolve(cleanPath).toLowerCase())?.value;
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
