/**
 * Asynchronous backward bounded-chunk latest-prompt reader with append cursor
 * and bounded concurrency (Audit §3).
 *
 * Eliminates synchronous full-file fs.readFileSync stalls on the Extension Host
 * while preserving Claude sidechain/synthetic/active-branch filtering and
 * <= 300 char capped sidebar previews.
 */

import * as fs from "fs";
import * as path from "path";
import { CliKind, LatestUserPromptInfo } from "./types";
import { recordPerfCounter } from "./perfCounters";

export const LATEST_PROMPT_PREVIEW_MAX_CHARS = 300;
const INITIAL_BACKWARD_CHUNK_BYTES = 64 * 1024;
const ASYNC_STEP_CHUNK_BYTES = 512 * 1024;
const MAX_BACKWARD_SCAN_BYTES = 512 * 1024;
const MAX_ASYNC_BACKWARD_SCAN_BYTES = 32 * 1024 * 1024;
const MAX_APPEND_FAST_BYTES = 128 * 1024;
const MAX_CONCURRENCY = 4;
const CACHE_MAX_ENTRIES = 512;

const HUB_ATTACHMENT_LINE2_PREFIXES = [
  "[引用资料 · 来自会话 ",
  "[独立审查题目 · 来自会话 ",
];
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;
const AGY_USER_REQUEST_RE =
  /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/;
const CODEX_SYSTEM_PREFIXES = [
  "# AGENTS.md instructions",
  "<environment_context>",
  "<permissions instructions>",
  "<user_instructions>",
  "<collaboration_mode>",
];
const CLAUDE_SYNTHETIC_PREFIXES = [
  "<task-notification>",
  "<system-reminder>",
  "<scheduled-task",
  "<subagent",
  "<channel",
  "<local-command-",
  "<command-name>",
];

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function isHubAttachmentBlock(text: string): boolean {
  if (!text.startsWith("[LOA-REF v1 ")) {
    return false;
  }
  const lines = text.split(/\r?\n/);
  if (lines.length < 2) {
    return false;
  }
  const line2 = lines[1].trimStart();
  return HUB_ATTACHMENT_LINE2_PREFIXES.some((prefix) =>
    line2.startsWith(prefix)
  );
}

function stripClaudeUserTextBlock(text: string): string {
  const cleaned = text.replace(SYSTEM_REMINDER_RE, "").trim();
  if (!cleaned || isHubAttachmentBlock(cleaned)) {
    return "";
  }
  const lower = cleaned.toLowerCase();
  if (CLAUDE_SYNTHETIC_PREFIXES.some((p) => lower.startsWith(p))) {
    return "";
  }
  return cleaned;
}

function stripMarkerLines(text: string): string {
  const stripped = text.trim();
  if (!stripped || isHubAttachmentBlock(stripped)) {
    return "";
  }
  return stripped;
}

function capPreviewText(raw: string, maxChars = LATEST_PROMPT_PREVIEW_MAX_CHARS): string {
  const single = raw.replace(/\s+/g, " ").trim();
  if (single.length <= maxChars) {
    return single;
  }
  return `${single.slice(0, Math.max(1, maxChars - 1))}…`;
}

function extractPromptFromRecord(
  cli: CliKind,
  rec: Record<string, unknown>
): { text: string; timestamp: string | null } | null {
  if (cli === "claude") {
    if (
      rec.type !== "user" ||
      rec.isMeta ||
      rec.isCompactSummary ||
      rec.isSidechain ||
      rec.is_sidechain ||
      rec.isSynthetic
    ) {
      return null;
    }
    const rawOrigin = rec.origin;
    const origin =
      isPlainObject(rawOrigin) && typeof rawOrigin.kind === "string"
        ? rawOrigin.kind.toLowerCase()
        : typeof rawOrigin === "string"
        ? rawOrigin.toLowerCase()
        : typeof rec.source === "string"
        ? rec.source.toLowerCase()
        : "";
    if (
      origin &&
      origin !== "user" &&
      origin !== "interactive" &&
      origin !== "human" &&
      origin !== "tui" &&
      origin !== "cli_user"
    ) {
      return null;
    }
    const msg = isPlainObject(rec.message) ? rec.message : null;
    const content = msg ? msg.content : rec.content;
    let text = "";
    if (typeof content === "string") {
      text = stripClaudeUserTextBlock(content);
    } else if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const block of content) {
        if (!isPlainObject(block) || block.type !== "text") {
          continue;
        }
        if (typeof block.text !== "string") {
          continue;
        }
        const cleaned = stripClaudeUserTextBlock(block.text);
        if (cleaned) {
          parts.push(cleaned);
        }
      }
      text = parts.join("\n").trim();
    }
    if (!text) {
      return null;
    }
    return {
      text,
      timestamp: typeof rec.timestamp === "string" ? rec.timestamp : null,
    };
  }

  if (cli === "codex") {
    if (rec.type === "event_msg" && isPlainObject(rec.payload)) {
      const payload = rec.payload;
      if (
        payload.type === "item_completed" &&
        isPlainObject(payload.item) &&
        payload.item.type === "UserMessage"
      ) {
        const content = payload.item.content;
        let text = "";
        if (typeof content === "string") {
          text = stripMarkerLines(content);
        } else if (Array.isArray(content)) {
          const parts: string[] = [];
          for (const blk of content) {
            if (!isPlainObject(blk)) {
              continue;
            }
            if (
              (blk.type === "text" || blk.type === "input_text") &&
              typeof blk.text === "string"
            ) {
              const cleaned = stripMarkerLines(blk.text);
              if (cleaned) {
                parts.push(cleaned);
              }
            }
          }
          text = parts.join("\n").trim();
        }
        if (text) {
          return {
            text,
            timestamp: typeof rec.timestamp === "string" ? rec.timestamp : null,
          };
        }
      }
      return null;
    }

    if (rec.type === "response_item" && isPlainObject(rec.payload)) {
      const payload = rec.payload;
      if (payload.type !== "message" || payload.role !== "user") {
        return null;
      }
      const meta = payload.internal_chat_message_metadata_passthrough;
      if (isPlainObject(meta) && Array.isArray(meta.content_item_kinds)) {
        if (!meta.content_item_kinds.includes("user.text")) {
          return null;
        }
      }
      const content = payload.content;
      const parts: string[] = [];
      if (typeof content === "string") {
        const cleaned = stripMarkerLines(content);
        if (
          cleaned &&
          !CODEX_SYSTEM_PREFIXES.some((p) => cleaned.trimStart().startsWith(p))
        ) {
          parts.push(cleaned);
        }
      } else if (Array.isArray(content)) {
        for (const blk of content) {
          if (!isPlainObject(blk)) {
            continue;
          }
          if (
            (blk.type === "input_text" ||
              blk.type === "output_text" ||
              blk.type === "text") &&
            typeof blk.text === "string"
          ) {
            const cleaned = stripMarkerLines(blk.text);
            if (
              cleaned &&
              !CODEX_SYSTEM_PREFIXES.some((p) =>
                cleaned.trimStart().startsWith(p)
              )
            ) {
              parts.push(cleaned);
            }
          }
        }
      }
      const text = parts.join("\n").trim();
      if (text) {
        return {
          text,
          timestamp: typeof rec.timestamp === "string" ? rec.timestamp : null,
        };
      }
    }
    return null;
  }

  // agy
  if (rec.type === "USER_INPUT" && rec.source === "USER_EXPLICIT") {
    if (typeof rec.content !== "string") {
      return null;
    }
    const match = AGY_USER_REQUEST_RE.exec(rec.content);
    const inner = match ? match[1] : rec.content;
    const text = stripMarkerLines(inner);
    if (!text) {
      return null;
    }
    const ts =
      typeof rec.created_at === "string"
        ? rec.created_at
        : typeof rec.timestamp === "string"
        ? rec.timestamp
        : null;
    return { text, timestamp: ts };
  }

  return null;
}

/**
 * Parse lines backward from a decoded buffer chunk.
 * For Claude, tracks active-branch parentUuid chain within the chunk so abandoned
 * rewound sibling branches inside the tail chunk are ignored.
 */
function findLatestPromptInLines(
  cli: CliKind,
  lines: readonly string[],
  opts?: { capFullText?: number }
): LatestUserPromptInfo | null {
  if (cli === "claude") {
    const parsedRecs: Record<string, unknown>[] = [];
    for (let i = 0; i < lines.length; i++) {
      const stripped = lines[i].trim();
      if (!stripped) {
        continue;
      }
      try {
        const obj = JSON.parse(stripped);
        if (isPlainObject(obj)) {
          parsedRecs.push(obj);
        }
      } catch {
        // skip partial/corrupt edge line
      }
    }
    // Build active-branch uuid set from the tail-most non-sidechain record with a uuid
    const byUuid = new Map<string, Record<string, unknown>>();
    let leafUuid: string | null = null;
    for (const rec of parsedRecs) {
      const u = typeof rec.uuid === "string" && rec.uuid.trim() ? rec.uuid.trim() : null;
      if (u) {
        byUuid.set(u, rec);
        if (!rec.isSidechain && !rec.is_sidechain && (rec.type === "user" || rec.type === "assistant")) {
          leafUuid = u;
        }
      }
    }
    let activeUuids: Set<string> | null = null;
    if (leafUuid && byUuid.size > 1) {
      activeUuids = new Set<string>();
      let cur: string | null = leafUuid;
      const guard = byUuid.size + 4;
      for (let step = 0; step < guard && cur; step++) {
        if (activeUuids.has(cur)) {
          break;
        }
        activeUuids.add(cur);
        const r = byUuid.get(cur);
        if (!r) {
          break;
        }
        const parent =
          typeof r.parentUuid === "string" && r.parentUuid.trim()
            ? r.parentUuid.trim()
            : typeof r.parent_uuid === "string" && r.parent_uuid.trim()
            ? r.parent_uuid.trim()
            : null;
        if (!parent || !byUuid.has(parent)) {
          break;
        }
        cur = parent;
      }
    }
    // First pass: prefer active-branch uuid chain (ignores abandoned rewound sibling branches).
    for (let i = parsedRecs.length - 1; i >= 0; i--) {
      const rec = parsedRecs[i];
      const u = typeof rec.uuid === "string" && rec.uuid.trim() ? rec.uuid.trim() : null;
      if (activeUuids && u && !activeUuids.has(u)) {
        continue;
      }
      const extracted = extractPromptFromRecord("claude", rec);
      if (extracted && extracted.text) {
        const fullText =
          opts?.capFullText && extracted.text.length > opts.capFullText
            ? extracted.text.slice(0, opts.capFullText)
            : extracted.text;
        return {
          fullText,
          previewText: capPreviewText(extracted.text),
          timestamp: extracted.timestamp,
        };
      }
    }
    // Second pass: if the tail-most chain broke across a compact/reset boundary (parentUuid === null
    // or outside this chunk) without finding a user prompt, scan remaining non-sidechain records
    // in reverse order, skipping only explicit sibling forks of an active branch parent.
    if (activeUuids && activeUuids.size > 0) {
      const activeParents = new Set<string>();
      for (const au of activeUuids) {
        const r = byUuid.get(au);
        const p =
          r && typeof r.parentUuid === "string" && r.parentUuid.trim()
            ? r.parentUuid.trim()
            : r && typeof r.parent_uuid === "string" && r.parent_uuid.trim()
            ? r.parent_uuid.trim()
            : null;
        if (p) activeParents.add(p);
      }
      for (let i = parsedRecs.length - 1; i >= 0; i--) {
        const rec = parsedRecs[i];
        const u = typeof rec.uuid === "string" && rec.uuid.trim() ? rec.uuid.trim() : null;
        if (u && activeUuids.has(u)) {
          continue;
        }
        const p =
          typeof rec.parentUuid === "string" && rec.parentUuid.trim()
            ? rec.parentUuid.trim()
            : typeof rec.parent_uuid === "string" && rec.parent_uuid.trim()
            ? rec.parent_uuid.trim()
            : null;
        // Skip genuine abandoned sibling branches that forked off a parent already followed by the active leaf.
        if (p && activeParents.has(p)) {
          continue;
        }
        const extracted = extractPromptFromRecord("claude", rec);
        if (extracted && extracted.text) {
          const fullText =
            opts?.capFullText && extracted.text.length > opts.capFullText
              ? extracted.text.slice(0, opts.capFullText)
              : extracted.text;
          return {
            fullText,
            previewText: capPreviewText(extracted.text),
            timestamp: extracted.timestamp,
          };
        }
      }
    }
    return null;
  }

  for (let i = lines.length - 1; i >= 0; i--) {
    const stripped = lines[i].trim();
    if (!stripped) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripped);
    } catch {
      continue;
    }
    if (!isPlainObject(parsed)) {
      continue;
    }
    const extracted = extractPromptFromRecord(cli, parsed);
    if (extracted && extracted.text) {
      const fullText =
        opts?.capFullText && extracted.text.length > opts.capFullText
          ? extracted.text.slice(0, opts.capFullText)
          : extracted.text;
      return {
        fullText,
        previewText: capPreviewText(extracted.text),
        timestamp: extracted.timestamp,
      };
    }
  }
  return null;
}

function splitCompleteLines(buf: Buffer, atFileStart: boolean): string[] {
  const text = buf.toString("utf8");
  const lines = text.split(/\r?\n/);
  if (!atFileStart && lines.length > 1) {
    // First fragment may start mid-line; drop it cleanly.
    lines.shift();
  }
  return lines;
}

async function resolveAgyTranscriptPathAsync(
  cli: CliKind,
  transcriptPath: string
): Promise<string> {
  const trimmed = transcriptPath.trim();
  if (cli === "agy" && path.basename(trimmed) === "transcript.jsonl") {
    const fullSibling = path.join(path.dirname(trimmed), "transcript_full.jsonl");
    try {
      const st = await fs.promises.stat(fullSibling);
      if (st.isFile()) {
        return fullSibling;
      }
    } catch {
      // fall back to transcript.jsonl
    }
  }
  return trimmed;
}

function resolveAgyTranscriptPathSync(
  cli: CliKind,
  transcriptPath: string
): string {
  const trimmed = transcriptPath.trim();
  if (cli === "agy" && path.basename(trimmed) === "transcript.jsonl") {
    const fullSibling = path.join(path.dirname(trimmed), "transcript_full.jsonl");
    try {
      if (fs.existsSync(fullSibling)) {
        return fullSibling;
      }
    } catch {
      // ignore
    }
  }
  return trimmed;
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  result: LatestUserPromptInfo | null;
}

export class LatestPromptService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<LatestUserPromptInfo | null>>();
  private readonly activePromises = new Set<Promise<unknown>>();
  private readonly waitQueue: Array<() => void> = [];
  private activeReads = 0;

  clear(): void {
    this.cache.clear();
  }

  async awaitInflight(): Promise<void> {
    while (this.activePromises.size > 0 || this.inflight.size > 0) {
      await Promise.allSettled([
        ...Array.from(this.activePromises),
        ...Array.from(this.inflight.values()),
      ]);
    }
  }

  private cacheKey(cli: CliKind, resolvedPath: string): string {
    return `${cli}::${path.resolve(resolvedPath).toLowerCase()}`;
  }

  private setCache(key: string, entry: CacheEntry): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) {
        this.cache.delete(oldest);
      }
    }
    this.cache.set(key, entry);
  }

  private async acquireSlot(): Promise<void> {
    if (this.activeReads < MAX_CONCURRENCY) {
      this.activeReads += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waitQueue.push(() => {
        this.activeReads += 1;
        resolve();
      });
    });
  }

  private releaseSlot(): void {
    this.activeReads = Math.max(0, this.activeReads - 1);
    const next = this.waitQueue.shift();
    if (next) {
      next();
    }
  }

  /**
   * Non-blocking lookup for sidebar rendering: returns the last known cached prompt
   * immediately (ZERO synchronous disk I/O!) and schedules a bounded async refresh
   * when missing or stale, calling onUpdated when a new value arrives.
   */
  getCachedOrSchedule(
    cli: CliKind,
    transcriptPath: string | null | undefined,
    onUpdated?: () => void
  ): LatestUserPromptInfo | null {
    if (!transcriptPath || !transcriptPath.trim()) {
      return null;
    }
    const rawTrimmed = transcriptPath.trim();
    const rawKey = this.cacheKey(cli, rawTrimmed);
    const altKey =
      cli === "agy" && path.basename(rawTrimmed) === "transcript.jsonl"
        ? this.cacheKey(
            cli,
            path.join(path.dirname(rawTrimmed), "transcript_full.jsonl")
          )
        : null;
    const cached =
      (altKey ? this.cache.get(altKey) : undefined) ?? this.cache.get(rawKey);
    const prevPreview = cached?.result?.previewText ?? null;
    const prevTs = cached?.result?.timestamp ?? null;

    const p = this.readAsync(cli, rawTrimmed, {
      capFullText: LATEST_PROMPT_PREVIEW_MAX_CHARS,
    })
      .then((fresh) => {
        const nextPreview = fresh?.previewText ?? null;
        const nextTs = fresh?.timestamp ?? null;
        if (nextPreview !== prevPreview || nextTs !== prevTs) {
          onUpdated?.();
        }
      })
      .catch(() => undefined);
    this.activePromises.add(p);
    void p.finally(() => {
      this.activePromises.delete(p);
    });

    return cached?.result ?? null;
  }

  /**
   * Async backward bounded-chunk reader with append cursor and bounded concurrency.
   */
  async readAsync(
    cli: CliKind,
    transcriptPath: string | null | undefined,
    opts?: { capFullText?: number }
  ): Promise<LatestUserPromptInfo | null> {
    if (!transcriptPath || !transcriptPath.trim()) {
      return null;
    }
    const resolvedPath = await resolveAgyTranscriptPathAsync(cli, transcriptPath);
    const key = this.cacheKey(cli, resolvedPath);

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(resolvedPath);
      if (!stat.isFile()) {
        this.cache.delete(key);
        return null;
      }
    } catch {
      this.cache.delete(key);
      return null;
    }

    const cached = this.cache.get(key);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      recordPerfCounter("latestPromptCacheHits", 1);
      return cached.result;
    }

    const existing = this.inflight.get(key);
    if (existing) {
      return existing;
    }

    const task = (async (): Promise<LatestUserPromptInfo | null> => {
      await this.acquireSlot();
      try {
        // Re-check cache after waiting for slot
        const cachedNow = this.cache.get(key);
        if (
          cachedNow &&
          cachedNow.mtimeMs === stat.mtimeMs &&
          cachedNow.size === stat.size
        ) {
          recordPerfCounter("latestPromptCacheHits", 1);
          return cachedNow.result;
        }

        const capFull = opts?.capFullText;
        let result: LatestUserPromptInfo | null = null;
        let fh: fs.promises.FileHandle | null = null;
        try {
          fh = await fs.promises.open(resolvedPath, "r");
          const fileSize = stat.size;
          if (fileSize <= 0) {
            result = null;
          } else if (
            cachedNow &&
            cachedNow.size > 0 &&
            fileSize > cachedNow.size &&
            fileSize - cachedNow.size <= MAX_APPEND_FAST_BYTES &&
            cachedNow.result !== null
          ) {
            // Append cursor fast path: read only newly appended bytes!
            const delta = fileSize - cachedNow.size;
            const buf = Buffer.allocUnsafe(delta);
            const { bytesRead } = await fh.read(buf, 0, delta, cachedNow.size);
            recordPerfCounter("latestPromptReads", 1);
            recordPerfCounter("latestPromptBytes", bytesRead);
            const lines = splitCompleteLines(
              buf.subarray(0, bytesRead),
              cachedNow.size === 0
            );
            const appendedPrompt = findLatestPromptInLines(cli, lines, {
              capFullText: capFull,
            });
            result = appendedPrompt ?? cachedNow.result;
          } else {
            // Non-overlapping backward chunk scan from EOF (64 KiB tail first, then 512 KiB chunks up to 32 MiB async max).
            // Never re-reads overlapping bytes; preserves partial first-line carry cleanly across chunks.
            let pos = fileSize;
            let scannedBytes = 0;
            let carryBuf: Buffer = Buffer.alloc(0);
            let stepBytes = INITIAL_BACKWARD_CHUNK_BYTES;
            while (pos > 0 && scannedBytes < MAX_ASYNC_BACKWARD_SCAN_BYTES) {
              const remainingBudget = MAX_ASYNC_BACKWARD_SCAN_BYTES - scannedBytes;
              const readLen = Math.min(pos, stepBytes, remainingBudget);
              if (readLen <= 0) break;
              pos -= readLen;
              const buf = Buffer.allocUnsafe(readLen);
              const { bytesRead } = await fh.read(buf, 0, readLen, pos);
              recordPerfCounter("latestPromptReads", 1);
              recordPerfCounter("latestPromptBytes", bytesRead);
              scannedBytes += bytesRead;
              const chunk = buf.subarray(0, bytesRead);
              const combined =
                carryBuf.length > 0 ? Buffer.concat([chunk, carryBuf]) : chunk;
              const text = combined.toString("utf8");
              const rawLines = text.split(/\r?\n/);
              if (pos > 0 && rawLines.length > 1) {
                const firstFrag = rawLines.shift() ?? "";
                carryBuf =
                  firstFrag.length <= 2 * 1024 * 1024
                    ? Buffer.from(firstFrag, "utf8")
                    : Buffer.alloc(0);
              } else {
                carryBuf = Buffer.alloc(0);
              }
              const found = findLatestPromptInLines(cli, rawLines, {
                capFullText: capFull,
              });
              if (found) {
                result = found;
                break;
              }
              stepBytes = ASYNC_STEP_CHUNK_BYTES;
            }
            if (!result) {
              result = cachedNow?.result ?? null;
            }
          }
        } catch {
          result = cachedNow?.result ?? null;
        } finally {
          if (fh) {
            await fh.close().catch(() => undefined);
          }
        }

        this.setCache(key, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          result,
        });
        return result;
      } finally {
        this.releaseSlot();
        this.inflight.delete(key);
      }
    })();

    this.inflight.set(key, task);
    return task;
  }

  /**
   * Bounded synchronous backward-chunk fallback for legacy synchronous callers/tests.
   * Never reads an unbounded multi-megabyte file via readFileSync.
   */
  readBoundedSync(
    cli: CliKind,
    transcriptPath: string | null | undefined
  ): LatestUserPromptInfo | null {
    if (!transcriptPath || !transcriptPath.trim()) {
      return null;
    }
    const resolvedPath = resolveAgyTranscriptPathSync(cli, transcriptPath);
    const key = this.cacheKey(cli, resolvedPath);

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedPath);
      if (!stat.isFile()) {
        this.cache.delete(key);
        return null;
      }
    } catch {
      this.cache.delete(key);
      return null;
    }

    const cached = this.cache.get(key);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      recordPerfCounter("latestPromptCacheHits", 1);
      return cached.result;
    }

    let result: LatestUserPromptInfo | null = null;
    let fd: number | null = null;
    try {
      fd = fs.openSync(resolvedPath, "r");
      const fileSize = stat.size;
      if (fileSize <= 0) {
        result = null;
      } else if (
        cached &&
        cached.size > 0 &&
        fileSize > cached.size &&
        fileSize - cached.size <= MAX_APPEND_FAST_BYTES &&
        cached.result !== null
      ) {
        const delta = fileSize - cached.size;
        const buf = Buffer.allocUnsafe(delta);
        const bytesRead = fs.readSync(fd, buf, 0, delta, cached.size);
        recordPerfCounter("latestPromptReads", 1);
        recordPerfCounter("latestPromptBytes", bytesRead);
        const lines = splitCompleteLines(
          buf.subarray(0, bytesRead),
          cached.size === 0
        );
        result = findLatestPromptInLines(cli, lines) ?? cached.result;
      } else {
        let scanBytes = INITIAL_BACKWARD_CHUNK_BYTES;
        while (true) {
          const readLen = Math.min(fileSize, scanBytes);
          const startPos = fileSize - readLen;
          const buf = Buffer.allocUnsafe(readLen);
          const bytesRead = fs.readSync(fd, buf, 0, readLen, startPos);
          recordPerfCounter("latestPromptReads", 1);
          recordPerfCounter("latestPromptBytes", bytesRead);
          const lines = splitCompleteLines(
            buf.subarray(0, bytesRead),
            startPos === 0
          );
          const found = findLatestPromptInLines(cli, lines);
          if (found) {
            result = found;
            break;
          }
          if (startPos === 0 || scanBytes >= MAX_BACKWARD_SCAN_BYTES) {
            result = cached?.result ?? null;
            break;
          }
          scanBytes = Math.min(MAX_BACKWARD_SCAN_BYTES, scanBytes * 4);
        }
      }
    } catch {
      result = cached?.result ?? null;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }

    this.setCache(key, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      result,
    });
    return result;
  }
}

export const sharedLatestPromptService = new LatestPromptService();
