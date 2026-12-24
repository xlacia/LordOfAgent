const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");

const CLAUDE_MODEL_RE = /(claude|anthropic|\bopus\b|\bsonnet\b|\bhaiku\b)/i;
const CLAUDE_EXE_RE = /(^|[\\/])claude(\.(exe|cmd|bat|ps1))?$/i;
const CLAUDE_NATIVE_HOME_RE = /\.claude-native-home/i;
const STRIPPED_ENV_KEYS = new Set([
  "CLI_HUB_TERM_ID",
  "CLI_HUB_REOPEN_ID",
  "LORDOFAGENT_TERM_ID",
  "LORDOFAGENT_UI_AUTH_URL",
  "LORDOFAGENT_UI_AUTH_TOKEN",
  "LORDOFAGENT_WRAPPER_TOKEN",
  "LORDOFAGENT_EXECUTION_GENERATION",
]);
const EXEC_EXTS = new Set([".exe", ".cmd", ".bat", ".ps1", ".com"]);
const SHARED_TOOL_NAMES = new Set(["python", "agy", "codex", "node"]);

function readRequest(requestPath) {
  if (!requestPath) throw new Error("Request file path is required");
  const raw = fs.readFileSync(requestPath, "utf8").replace(/^\uFEFF/, "");
  const request = JSON.parse(raw);
  if (!Array.isArray(request.arguments) || typeof request.task !== "string") {
    throw new Error("Request must contain arguments[] and task");
  }
  return request;
}

function getEnvKey(env, targetName) {
  const upper = targetName.toUpperCase();
  return Object.keys(env).find((k) => k.toUpperCase() === upper);
}

function getEnvValue(env, targetName) {
  const key = getEnvKey(env, targetName);
  return key ? env[key] : undefined;
}

function isClaudePathString(candidate) {
  if (!candidate || typeof candidate !== "string") return false;
  const trimmed = candidate.trim().replace(/^"+|"+$/g, "");
  return CLAUDE_EXE_RE.test(trimmed) || CLAUDE_NATIVE_HOME_RE.test(trimmed);
}

function assertNotForbiddenModel(model, forbiddenPatterns, contextLabel) {
  if (!model) return;
  const text = String(model);
  if (CLAUDE_MODEL_RE.test(text)) {
    throw new Error(
      `Model '${text}' is forbidden: delegated wrappers may not target Claude or Anthropic models.`,
    );
  }
  if (!Array.isArray(forbiddenPatterns)) return;
  for (const pat of forbiddenPatterns) {
    if (typeof pat !== "string" || !pat) continue;
    let matched = false;
    try {
      matched = new RegExp(pat, "i").test(text);
    } catch {
      matched = text.toLowerCase().includes(pat.toLowerCase());
    }
    if (matched) {
      const label = contextLabel ? ` in ${contextLabel}` : "";
      throw new Error(
        `Model '${text}' is forbidden${label} by profile pattern '${pat}'.`,
      );
    }
  }
}

function assertNotClaudeExecutable(executablePath) {
  if (!executablePath) return;
  if (isClaudePathString(executablePath)) {
    throw new Error(
      `Executable '${executablePath}' is forbidden: delegated wrappers may not launch Claude Code.`,
    );
  }
  const candidates = [executablePath];
  try {
    candidates.push(fs.realpathSync.native(executablePath));
  } catch {
    try {
      candidates.push(fs.realpathSync(executablePath));
    } catch {
      // File or target may not exist yet; still check symlink target if readable.
    }
  }
  try {
    if (fs.lstatSync(executablePath).isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(executablePath);
      candidates.push(linkTarget);
      candidates.push(path.resolve(path.dirname(executablePath), linkTarget));
    }
  } catch {
    // Ignore non-symlink or inaccessible path.
  }
  for (const candidate of candidates) {
    if (isClaudePathString(candidate)) {
      throw new Error(
        `Executable '${executablePath}' resolves to forbidden Claude target '${candidate}'.`,
      );
    }
  }
}

function isDedicatedClaudePathDir(dirEntry) {
  const clean = dirEntry.trim().replace(/^"+|"+$/g, "");
  if (!clean) return false;
  const norm = clean.replace(/\//g, "\\").replace(/\\+$/, "");
  if (/(^|[\\/])\.claude-native-home([\\/]|$)/i.test(norm)) return true;
  if (/[\\/]\.claude([\\/]|$)/i.test(norm)) return true;
  if (/[\\/]\.local[\\/]bin([\\/]|$)/i.test(norm)) return true;

  let entries;
  try {
    if (!fs.statSync(norm).isDirectory()) return false;
    entries = fs.readdirSync(norm, { withFileTypes: true });
  } catch {
    return false;
  }

  const execNames = [];
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const lower = entry.name.toLowerCase();
    const ext = path.extname(lower);
    const stem = path.basename(lower, ext);
    if (
      EXEC_EXTS.has(ext) ||
      SHARED_TOOL_NAMES.has(lower) ||
      stem === "claude"
    ) {
      execNames.push(lower);
    }
  }
  if (execNames.length === 0) return false;
  return execNames.every((name) => name.startsWith("claude"));
}

function stripClaudeAndHubEnv(baseEnv) {
  const cleanEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (STRIPPED_ENV_KEYS.has(k.toUpperCase())) continue;
    if (k.toUpperCase() === "PATH" && typeof v === "string") {
      const kept = v
        .split(path.delimiter)
        .filter((part) => part.trim() && !isDedicatedClaudePathDir(part));
      cleanEnv[k] = kept.join(path.delimiter);
      continue;
    }
    cleanEnv[k] = v;
  }
  return cleanEnv;
}

function extractUuidV7UtcMs(sessionId) {
  if (typeof sessionId !== "string") return null;
  const clean = sessionId.trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(clean)) {
    return null;
  }
  const ms = Number.parseInt(clean.replace(/-/g, "").slice(0, 12), 16);
  if (!Number.isFinite(ms) || ms < 946684800000 || ms > 5680281600000) {
    return null;
  }
  return ms;
}

function scanSingleSessionDayDir(dayDir, suffix) {
  let entries;
  try {
    entries = fs.readdirSync(dayDir, { withFileTypes: true });
  } catch {
    return null;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(suffix)) {
      return path.join(dayDir, entry.name);
    }
  }
  return null;
}

function findSessionRollout(codexHome, sessionId, opts = {}) {
  if (!codexHome || !sessionId) return null;
  const sessionsRoot = path.join(codexHome, "sessions");
  if (!fs.existsSync(sessionsRoot)) return null;
  const suffix = `-${sessionId}.jsonl`;

  // 1. Non-recursive lookup in UUIDv7 timestamp day folders (±1 day) or fallback run-start day folders (±1 day).
  const candidateBaseMs = [];
  const v7Ms = extractUuidV7UtcMs(sessionId);
  if (v7Ms !== null) candidateBaseMs.push(v7Ms);
  if (Number.isFinite(opts?.fallbackTimestampMs)) {
    candidateBaseMs.push(Number(opts.fallbackTimestampMs));
  }
  const checkedDayDirs = new Set();
  for (const baseMs of candidateBaseMs) {
    for (const deltaDays of [0, -1, 1]) {
      const d = new Date(baseMs + deltaDays * 86400000);
      const yyyy = String(d.getUTCFullYear()).padStart(4, "0");
      const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
      const dd = String(d.getUTCDate()).padStart(2, "0");
      const dayDir = path.join(sessionsRoot, yyyy, mm, dd);
      const key = dayDir.toLowerCase();
      if (checkedDayDirs.has(key)) continue;
      checkedDayDirs.add(key);
      const hit = scanSingleSessionDayDir(dayDir, suffix);
      if (hit) return hit;
    }
  }

  // 2. Recursive scan is strictly opt-in (privacy.readAccountUsageFiles) and budgeted.
  if (!opts?.allowRecursive) return null;
  const maxDirs = Number.isFinite(opts?.maxDirs) ? Number(opts.maxDirs) : 256;
  const maxEntries = Number.isFinite(opts?.maxEntries) ? Number(opts.maxEntries) : 2000;
  let dirsScanned = 0;
  let entriesScanned = 0;
  const stack = [sessionsRoot];
  while (stack.length > 0 && dirsScanned < maxDirs && entriesScanned < maxEntries) {
    const dir = stack.pop();
    dirsScanned += 1;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    // Sort ascending so popping visits newest YYYY/MM/DD directories first.
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      entriesScanned += 1;
      if (entriesScanned > maxEntries) break;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(suffix)) {
        return fullPath;
      }
    }
  }
  return null;
}

function readTailText(filePath, maxBytes = 65536) {
  if (!filePath || !fs.existsSync(filePath)) return "";
  let fd = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0) return "";
    const offset = Math.max(0, stat.size - maxBytes);
    const len = stat.size - offset;
    const buf = Buffer.allocUnsafe(len);
    fd = fs.openSync(filePath, "r");
    const bytesRead = fs.readSync(fd, buf, 0, len, offset);
    let text = buf.slice(0, bytesRead).toString("utf8");
    if (offset > 0) {
      const nl = text.indexOf("\n");
      if (nl === -1) return "";
      text = text.slice(nl + 1);
    }
    return text;
  } catch {
    return "";
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function readLatestTurnContext(sessionPath) {
  if (!sessionPath || !fs.existsSync(sessionPath)) return null;
  try {
    const text = readTailText(sessionPath, 262144);
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line || !line.includes('"turn_context"')) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.type === "turn_context" && obj.payload) {
          return {
            model: obj.payload.model || null,
            effort: obj.payload.effort || null,
            sandbox: obj.payload.sandbox_policy?.type || null,
            approvalPolicy: obj.payload.approval_policy || null,
          };
        }
      } catch {
        continue;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function nonnegInt(v) {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return 0;
  return Math.floor(v);
}

function parseTimestampIso(val) {
  if (val === null || val === undefined || typeof val === "boolean") return null;
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    const ms = val > 1e12 ? val : val * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof val === "string" && val.trim()) {
    const s = val.trim();
    if (/^\d+(?:\.\d+)?$/.test(s)) {
      return parseTimestampIso(Number(s));
    }
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

function normalizeCodexWindow(raw) {
  if (!raw || typeof raw !== "object") return null;
  const rawUsed = raw.used_percent !== undefined ? raw.used_percent : raw.used_percentage;
  let used = null;
  if (typeof rawUsed === "number" && Number.isFinite(rawUsed)) {
    used = Math.min(100, Math.max(0, rawUsed));
  }
  const wmin = Number.isInteger(raw.window_minutes) ? raw.window_minutes : null;
  const resetsRaw = raw.resets_at !== undefined ? raw.resets_at : null;
  const resetsIso = parseTimestampIso(resetsRaw);
  if (used === null && wmin === null && resetsRaw === null) return null;
  return {
    used_percent: used,
    window_minutes: wmin,
    resets_at: resetsRaw,
    resets_at_iso: resetsIso,
  };
}

function normalizeCodexCredits(raw) {
  if (!raw || typeof raw !== "object") return null;
  let balance = null;
  if (typeof raw.balance === "number" && Number.isFinite(raw.balance)) {
    balance = raw.balance;
  } else if (typeof raw.balance === "string" && raw.balance.trim()) {
    const num = Number(raw.balance.trim());
    if (Number.isFinite(num)) balance = num;
  }
  return {
    balance,
    has_credits: typeof raw.has_credits === "boolean" ? raw.has_credits : null,
    unlimited: typeof raw.unlimited === "boolean" ? raw.unlimited : null,
  };
}

function extractQuotaReadingFromRateLimits(rateLimits, observedAtIso = null) {
  if (!rateLimits || typeof rateLimits !== "object") return null;
  const primary = normalizeCodexWindow(rateLimits.primary);
  const secondary = normalizeCodexWindow(rateLimits.secondary);
  let fiveHour = null;
  let weekly = null;
  for (const w of [primary, secondary]) {
    if (!w) continue;
    if (w.window_minutes === 300 && !fiveHour) fiveHour = w;
    else if (w.window_minutes >= 7200 && !weekly) weekly = w;
  }
  const chosen = weekly || primary || secondary;
  if (!chosen || chosen.used_percent === null) return null;
  const isWeekly = Boolean(weekly && chosen === weekly);
  const pool =
    typeof rateLimits.limit_id === "string" && rateLimits.limit_id.trim()
      ? rateLimits.limit_id.trim().toLowerCase()
      : "codex";
  return {
    pool,
    used_percent: chosen.used_percent,
    resets_at_iso: chosen.resets_at_iso || null,
    window: isWeekly ? "weekly" : "non_weekly",
    window_minutes: chosen.window_minutes ?? null,
    is_weekly: isWeekly,
    observed_at: observedAtIso || null,
  };
}

function readRolloutTailQuotaAndUsage(sessionPath) {
  const text = readTailText(sessionPath, 65536);
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  let rateLimits = null;
  let rateLimitsTs = null;
  let totalTokenUsage = null;
  let lastTokenUsage = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line || (!line.includes("token_count") && !line.includes("rate_limits"))) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj?.type === "event_msg" && obj.payload?.type === "token_count") {
      if (!rateLimits && obj.payload.rate_limits && typeof obj.payload.rate_limits === "object") {
        rateLimits = obj.payload.rate_limits;
        rateLimitsTs = parseTimestampIso(obj.timestamp);
      }
      if (!totalTokenUsage && obj.payload.info?.total_token_usage) {
        totalTokenUsage = obj.payload.info.total_token_usage;
      }
      if (!lastTokenUsage && obj.payload.info?.last_token_usage) {
        lastTokenUsage = obj.payload.info.last_token_usage;
      }
      if (rateLimits && totalTokenUsage) break;
    }
  }
  return { rateLimits, rateLimitsTs, totalTokenUsage, lastTokenUsage };
}

// Cumulative session totals before and after this run, read from the rollout itself. The baseline is
// the first in-run total minus its own step, so it also covers history inherited by a fork.
function readRunTotalsFromRollout(sessionPath, runStartMs) {
  const text = readTailText(sessionPath, 256 * 1024 * 1024);
  let base = null;
  let post = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('"token_count"')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const info = obj?.payload?.type === "token_count" ? obj.payload.info : null;
    if (!info?.total_token_usage) continue;
    const ts = Date.parse(obj.timestamp || "");
    if (!Number.isFinite(ts) || ts < runStartMs - 1000) continue;
    if (base === null) {
      if (!info.last_token_usage) return null;
      base = subtractRawUsage(info.total_token_usage, info.last_token_usage);
    }
    post = info.total_token_usage;
  }
  return base && post ? { base, post } : null;
}

function sameRawUsage(a, b) {
  return ["input_tokens", "cached_input_tokens", "output_tokens"].every(
    (k) => nonnegInt(a?.[k]) === nonnegInt(b?.[k]),
  );
}

function findNewestRolloutFile(codexHome) {
  if (!codexHome) return null;
  const sessionsRoot = path.join(codexHome, "sessions");
  if (!fs.existsSync(sessionsRoot)) return null;
  let bestPath = null;
  let bestMtime = -1;
  // Walk newest YYYY/MM/DD branches first (bounded)
  const walkNewestDirs = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => b.name.localeCompare(a.name));
    const dirs = [];
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) {
        try {
          const st = fs.statSync(fullPath);
          if (st.mtimeMs > bestMtime) {
            bestMtime = st.mtimeMs;
            bestPath = fullPath;
          }
        } catch {
          // Ignore stat error.
        }
      } else if (entry.isDirectory()) {
        dirs.push(fullPath);
      }
    }
    const maxBranches = depth < 3 ? 2 : 1;
    for (let i = 0; i < Math.min(dirs.length, maxBranches); i += 1) {
      walkNewestDirs(dirs[i], depth + 1);
    }
  };
  walkNewestDirs(sessionsRoot, 0);
  return bestPath;
}

function isTestModeActive() {
  for (const k of ["LORDOFAGENT_TEST_MODE", "LOA_TEST_HARNESS"]) {
    const v = (getEnvValue(process.env, k) || "").trim().toLowerCase();
    if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  }
  return false;
}

function isProtectedLivePath(targetPath) {
  if (!targetPath || !isTestModeActive()) return false;
  let norm;
  try {
    norm = path.resolve(targetPath).toLowerCase();
  } catch {
    return true;
  }
  if (norm.includes(".claude-native-home")) return true;
  const lad = (process.env.LOCALAPPDATA || "").trim();
  const prof = (process.env.USERPROFILE || process.env.HOME || "").trim();
  const protectedRoots = [];
  if (lad) {
    for (const sub of ["runtime", "state", "config"]) {
      protectedRoots.push(path.resolve(lad, "LordOfAgent", sub).toLowerCase());
    }
  }
  if (prof) {
    for (const dot of [".claude", ".codex", ".gemini"]) {
      protectedRoots.push(path.resolve(prof, dot).toLowerCase());
    }
    protectedRoots.push(path.resolve(prof, ".agents", "skills").toLowerCase());
  }
  return protectedRoots.some(
    (r) => norm === r || norm.startsWith(r + path.sep),
  );
}

function atomicWriteJsonFailOpen(targetPath, data) {
  if (!targetPath || typeof targetPath !== "string" || !targetPath.trim()) return false;
  const cleanTarget = targetPath.trim();
  if (isProtectedLivePath(cleanTarget)) return false;
  let tmpPath = null;
  try {
    fs.mkdirSync(path.dirname(cleanTarget), { recursive: true });
    tmpPath = `${cleanTarget}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    for (let i = 0; i < 6; i += 1) {
      try {
        fs.renameSync(tmpPath, cleanTarget);
        tmpPath = null;
        return true;
      } catch {
        // Retry briefly on transient Windows sharing errors.
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    if (tmpPath) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup error.
      }
    }
  }
}

function splitCodexTokens(rawBlock) {
  if (!rawBlock || typeof rawBlock !== "object") return null;
  const rawIn = nonnegInt(
    rawBlock.input_tokens !== undefined ? rawBlock.input_tokens : rawBlock.input,
  );
  const cached = nonnegInt(
    rawBlock.cached_input_tokens !== undefined
      ? rawBlock.cached_input_tokens
      : rawBlock.cached !== undefined
        ? rawBlock.cached
        : rawBlock.cached_input,
  );
  const cacheWrite = nonnegInt(
    rawBlock.cache_write_input_tokens !== undefined
      ? rawBlock.cache_write_input_tokens
      : rawBlock.cache_write,
  );
  const output = nonnegInt(
    rawBlock.output_tokens !== undefined ? rawBlock.output_tokens : rawBlock.output,
  );
  const reasoning = nonnegInt(
    rawBlock.reasoning_output_tokens !== undefined
      ? rawBlock.reasoning_output_tokens
      : rawBlock.reasoning_tokens !== undefined
        ? rawBlock.reasoning_tokens
        : rawBlock.reasoning,
  );
  const rawTotal = nonnegInt(
    rawBlock.total_tokens !== undefined ? rawBlock.total_tokens : rawBlock.total,
  );
  let uncached;
  if (
    cached > 0 &&
    rawTotal > 0 &&
    rawIn + cached + cacheWrite + output === rawTotal &&
    rawIn + cacheWrite + output !== rawTotal
  ) {
    uncached = rawIn;
  } else {
    uncached = Math.max(0, rawIn - cached);
  }
  return {
    input: uncached,
    cached,
    cached_input: cached,
    cache_write: cacheWrite,
    output,
    reasoning,
    total: uncached + cached + cacheWrite + output,
  };
}

function subtractRawUsage(postRaw, preRaw) {
  if (!postRaw || typeof postRaw !== "object") return null;
  if (!preRaw || typeof preRaw !== "object") return postRaw;
  const dIn = nonnegInt(postRaw.input_tokens) - nonnegInt(preRaw.input_tokens);
  const dCached = nonnegInt(postRaw.cached_input_tokens) - nonnegInt(preRaw.cached_input_tokens);
  const dWrite = nonnegInt(postRaw.cache_write_input_tokens) - nonnegInt(preRaw.cache_write_input_tokens);
  const dOut = nonnegInt(postRaw.output_tokens) - nonnegInt(preRaw.output_tokens);
  const dReason = nonnegInt(postRaw.reasoning_output_tokens) - nonnegInt(preRaw.reasoning_output_tokens);
  if (dIn < 0 || dCached < 0 || dWrite < 0 || dOut < 0) return postRaw;
  const dTot =
    postRaw.total_tokens !== undefined && preRaw.total_tokens !== undefined
      ? Math.max(0, nonnegInt(postRaw.total_tokens) - nonnegInt(preRaw.total_tokens))
      : undefined;
  return {
    input_tokens: dIn,
    cached_input_tokens: dCached,
    cache_write_input_tokens: dWrite,
    output_tokens: dOut,
    reasoning_output_tokens: Math.max(0, dReason),
    ...(dTot !== undefined ? { total_tokens: dTot } : {}),
  };
}

function psSingleQuote(value) {
  return `'${String(value).replace(/['\u2018\u2019\u201a\u201b]/g, (m) => m + m)}'`;
}

function cmdQuoteArg(value) {
  const s = String(value);
  if (s.length === 0) {
    return '""';
  }
  if (!/[\s"&|<>^()%!]/.test(s)) {
    return s;
  }
  return `"${s.replace(/"/g, '""').replace(/(\\+)$/, "$1$1")}"`;
}

function spawnCodexProcess(executable, args, childEnv, cwd) {
  const ext = path.extname(executable).toLowerCase();
  if (ext === ".ps1") {
    const cmdLine = `& ${psSingleQuote(executable)}${args.length ? " " + args.map(psSingleQuote).join(" ") : ""}; exit $LASTEXITCODE`;
    const encoded = Buffer.from(cmdLine, "utf16le").toString("base64");
    return spawn(
      "powershell.exe",
      ["-NoProfile", "-InputFormat", "None", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      {
        env: childEnv,
        cwd,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
  }
  if (ext === ".cmd" || ext === ".bat") {
    const innerCmd = [`"${String(executable)}"`, ...args.map(cmdQuoteArg)].join(" ");
    return spawn(
      process.env.ComSpec || "cmd.exe",
      ["/d", "/s", "/c", `"${innerCmd}"`],
      {
        env: childEnv,
        cwd,
        windowsHide: true,
        windowsVerbatimArguments: true,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
  }
  return spawn(executable, args, {
    env: childEnv,
    cwd,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function setPinnedCodexHome(env, cliHome) {
  if (!cliHome || typeof cliHome !== "string" || !cliHome.trim()) return;
  for (const k of Object.keys(env)) {
    if (k.toUpperCase() === "CODEX_HOME") delete env[k];
  }
  env.CODEX_HOME = cliHome.trim();
}

async function resolveLauncher(request, baseCleanEnv) {
  const overrideExe = (getEnvValue(process.env, "LORDOFAGENT_CODEX_EXE") || "").trim();
  if (overrideExe) {
    assertNotClaudeExecutable(overrideExe);
    let stat;
    try {
      stat = fs.statSync(overrideExe);
    } catch {
      throw new Error(`LORDOFAGENT_CODEX_EXE does not exist: ${overrideExe}`);
    }
    if (!stat.isFile()) {
      throw new Error(`LORDOFAGENT_CODEX_EXE is not a file: ${overrideExe}`);
    }
    const childEnv = { ...baseCleanEnv };
    setPinnedCodexHome(childEnv, request.cliHome);
    return {
      executable: overrideExe,
      codexVersion: "shim",
      childEnv,
    };
  }

  const runtimeModule =
    typeof request.codexRuntimeModule === "string" ? request.codexRuntimeModule.trim() : "";
  if (runtimeModule) {
    assertNotClaudeExecutable(runtimeModule);
    const resolvedModPath = path.resolve(runtimeModule);
    if (!fs.existsSync(resolvedModPath)) {
      throw new Error(`Configured codexRuntimeModule does not exist: ${resolvedModPath}`);
    }
    const mod = require(resolvedModPath);
    if (!mod || typeof mod.resolveRuntime !== "function") {
      throw new Error(`Invalid codexRuntimeModule (missing resolveRuntime): ${resolvedModPath}`);
    }
    const runtime = mod.resolveRuntime({ env: baseCleanEnv });
    if (!runtime || !runtime.executable) {
      throw new Error(`codexRuntimeModule returned empty executable: ${resolvedModPath}`);
    }
    assertNotClaudeExecutable(runtime.executable);
    if (request.useProxyCheck && typeof mod.ensureProxyAvailable === "function") {
      await mod.ensureProxyAvailable(runtime);
    }
    const childEnv = stripClaudeAndHubEnv(runtime.env || baseCleanEnv);
    setPinnedCodexHome(childEnv, request.cliHome);
    return {
      executable: runtime.executable,
      codexVersion: runtime.version || "runtime",
      childEnv,
    };
  }

  const planExe = typeof request.executable === "string" ? request.executable.trim() : "";
  if (!planExe) {
    throw new Error(
      "Unable to locate codex executable (checked LORDOFAGENT_CODEX_EXE, profile paths.codexRuntimeModule, profile paths.codex, and PATH).",
    );
  }
  assertNotClaudeExecutable(planExe);
  let stat;
  try {
    stat = fs.statSync(planExe);
  } catch {
    throw new Error(`Codex executable does not exist: ${planExe}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Codex executable is not a file: ${planExe}`);
  }
  const childEnv = { ...baseCleanEnv };
  setPinnedCodexHome(childEnv, request.cliHome);
  return {
    executable: planExe,
    codexVersion: "cli",
    childEnv,
  };
}

async function main() {
  const request = readRequest(process.argv[2]);
  const forbiddenPatterns = Array.isArray(request.forbiddenModelPatterns)
    ? request.forbiddenModelPatterns
    : [];
  assertNotForbiddenModel(request.model, forbiddenPatterns, "request");

  const baseCleanEnv = stripClaudeAndHubEnv(process.env);
  const { executable, codexVersion, childEnv } = await resolveLauncher(request, baseCleanEnv);
  const codexHomeForUsage = getEnvValue(childEnv, "CODEX_HOME") || request.cliHome || null;
  const allowAccountUsageFiles = request.readAccountUsageFiles === true;

  // Capture pre-run baseline & quota_start fail-open before launching Codex (F5 gated).
  const runStartMs = Date.now();
  let preRunTokenBaseline = null;
  let quotaStart = null;
  try {
    let bestStartTs = -1;
    const considerQuota = (reading, tsIso) => {
      if (!reading) return;
      const t = tsIso ? Date.parse(tsIso) : 0;
      const effT = Number.isFinite(t) ? t : 0;
      if (quotaStart === null || effT > bestStartTs) {
        bestStartTs = effT;
        quotaStart = reading;
      }
    };
    if (allowAccountUsageFiles && typeof request.codexQuotaPath === "string" && request.codexQuotaPath.trim() && fs.existsSync(request.codexQuotaPath.trim())) {
      try {
        const cq = JSON.parse(fs.readFileSync(request.codexQuotaPath.trim(), "utf8").replace(/^\uFEFF/, ""));
        const win = cq?.weekly || cq?.primary || cq?.secondary;
        const isWeekly = Boolean(cq?.weekly && win === cq.weekly) || (typeof win?.window_minutes === "number" && win.window_minutes >= 7200);
        const obsIso = cq.snapshot_at || cq.captured_at || null;
        if (win && typeof win.used_percent === "number") {
          considerQuota(
            {
              pool: (cq.limit_id || "codex").toString().toLowerCase(),
              used_percent: win.used_percent,
              resets_at_iso: win.resets_at_iso || null,
              window: isWeekly ? "weekly" : "non_weekly",
              window_minutes: typeof win.window_minutes === "number" ? win.window_minutes : null,
              is_weekly: isWeekly,
              observed_at: obsIso,
              source_quality: "cached",
            },
            obsIso,
          );
        }
      } catch {
        // Ignore corrupt codex_quota.json.
      }
    }
    const targetSid = request.resumeSessionId || request.forkSessionId || null;
    if (allowAccountUsageFiles && targetSid && codexHomeForUsage) {
      const preSessionPath = findSessionRollout(codexHomeForUsage, targetSid, { allowRecursive: true });
      const preTail = readRolloutTailQuotaAndUsage(preSessionPath);
      if (preTail?.totalTokenUsage) preRunTokenBaseline = preTail.totalTokenUsage;
      if (preTail?.rateLimits) {
        considerQuota(extractQuotaReadingFromRateLimits(preTail.rateLimits, preTail.rateLimitsTs), preTail.rateLimitsTs);
      }
    }
    if (allowAccountUsageFiles && codexHomeForUsage) {
      const newestRollout = findNewestRolloutFile(codexHomeForUsage);
      if (newestRollout) {
        const rTail = readRolloutTailQuotaAndUsage(newestRollout);
        if (rTail?.rateLimits) {
          considerQuota(extractQuotaReadingFromRateLimits(rTail.rateLimits, rTail.rateLimitsTs), rTail.rateLimitsTs);
        }
      }
    }
  } catch {
    // Fail-open on pre-run baseline/quota probe.
  }

  let logFd = null;
  if (typeof request.logPath === "string" && request.logPath.trim()) {
    const logPath = request.logPath.trim();
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    logFd = fs.openSync(logPath, "w");
  }

  const writeLogChunk = (chunk) => {
    if (logFd === null || !chunk) return;
    try {
      fs.writeSync(logFd, chunk, null, "utf8");
    } catch {
      // Never fail execution due to log write errors.
    }
  };

  // Audit §14.2: Parse JSONL incrementally and retain only bounded tails in RAM.
  const MAX_RETAINED_TAIL_CHARS = 262144;
  let stdout = "";
  let stderr = "";
  let stdoutLineBuf = "";
  let exitCode = 1;

  let sessionId = request.resumeSessionId || null;
  let finalMessage = null;
  let usage = null;
  const turnUsages = [];
  const stdoutTokenCounts = [];
  const tokenUsageRecords = [];
  let stdoutModel = null;
  let stdoutRateLimits = null;
  let stdoutRateLimitsTs = null;
  let explicitQuotaStart = null;
  let explicitQuotaEnd = null;

  const appendTail = (cur, chunk) => {
    const combined = cur + chunk;
    return combined.length > MAX_RETAINED_TAIL_CHARS
      ? combined.slice(combined.length - MAX_RETAINED_TAIL_CHARS)
      : combined;
  };

  const processCodexStdoutLine = (line) => {
    if (!line || !line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event.type === "thread.started" && event.thread_id) {
      sessionId = event.thread_id;
    }
    if ((event.type === "turn.context" || event.type === "turn_context") && (event.model || event.payload?.model)) {
      stdoutModel = event.model || event.payload.model;
    }
    if (event.type === "item.completed" && event.item?.type === "agent_message") {
      finalMessage = event.item.text;
    }
    if (event.type === "turn.completed" && event.usage) {
      usage = event.usage;
      turnUsages.push(event.usage);
      if (event.model || event.usage.model) {
        stdoutModel = event.model || event.usage.model;
      }
    }
    if (event.type === "event_msg" && event.payload?.type === "token_count") {
      if (event.payload.info) stdoutTokenCounts.push(event.payload.info);
      if (event.payload.rate_limits && typeof event.payload.rate_limits === "object") {
        stdoutRateLimits = event.payload.rate_limits;
        stdoutRateLimitsTs = parseTimestampIso(event.timestamp) || stdoutRateLimitsTs;
      }
    }
    if (event.type === "token_usage_record" && event.payload?.usage) {
      tokenUsageRecords.push(event.payload.usage);
      if (event.payload.model) stdoutModel = event.payload.model;
    }
    if (event.rate_limits && typeof event.rate_limits === "object") {
      stdoutRateLimits = event.rate_limits;
      stdoutRateLimitsTs = parseTimestampIso(event.timestamp) || stdoutRateLimitsTs;
    }
    if (event.quota_start && typeof event.quota_start === "object") {
      explicitQuotaStart = event.quota_start;
    }
    if (event.quota_end && typeof event.quota_end === "object") {
      explicitQuotaEnd = event.quota_end;
    }
  };

  try {
    const args = [...request.arguments];
    const child = spawnCodexProcess(
      executable,
      args,
      childEnv,
      request.workingDirectory,
    );

    child.stdin.on("error", () => {});
    child.stdin.end(request.task, "utf8");
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk) => {
      stdout = appendTail(stdout, chunk);
      writeLogChunk(chunk);
      stdoutLineBuf += chunk;
      let nlIdx;
      while ((nlIdx = stdoutLineBuf.indexOf("\n")) !== -1) {
        const line = stdoutLineBuf.slice(0, nlIdx).replace(/\r$/, "");
        stdoutLineBuf = stdoutLineBuf.slice(nlIdx + 1);
        processCodexStdoutLine(line);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr = appendTail(stderr, chunk);
      writeLogChunk(chunk);
    });

    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      try {
        execFileSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {
        child.kill();
      }
    }, request.timeoutSeconds * 1000);

    try {
      exitCode = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code) => resolve(code));
      });
    } finally {
      clearTimeout(timeout);
    }

    if (stdoutLineBuf.trim()) {
      processCodexStdoutLine(stdoutLineBuf.replace(/\r$/, ""));
      stdoutLineBuf = "";
    }

    if (timedOut) {
      throw new Error(`Codex timed out after ${request.timeoutSeconds} seconds`);
    }
  } finally {
    if (logFd !== null) {
      try {
        fs.closeSync(logFd);
      } catch {
        // Ignore close error.
      }
      logFd = null;
    }
  }

  const sessionPath = sessionId
    ? findSessionRollout(codexHomeForUsage, sessionId, {
        allowRecursive: allowAccountUsageFiles,
        fallbackTimestampMs: runStartMs,
      })
    : null;
  const turnCtx = readLatestTurnContext(sessionPath);
  const verifiedModel = turnCtx?.model || null;
  const verifiedEffort = turnCtx?.effort || null;

  // Fail-open capture of <task_dir>/usage.json & <state_dir>/usage/codex_quota.json
  try {
    const postTail = sessionPath ? readRolloutTailQuotaAndUsage(sessionPath) : null;
    const effectiveRateLimits = stdoutRateLimits || postTail?.rateLimits || null;
    const effectiveRateLimitsTs = stdoutRateLimitsTs || postTail?.rateLimitsTs || new Date().toISOString();

    let aggTokens = null;
    let baselineUncertain = false;
    const isResumedOrForked = Boolean(
      (typeof request.resumeSessionId === "string" && request.resumeSessionId.trim()) ||
      (typeof request.forkSessionId === "string" && request.forkSessionId.trim()) ||
      request.mode === "resume" ||
      request.mode === "fork"
    );
    const addTokensInto = (dst, src) => {
      dst.input += src.input;
      dst.cached += src.cached;
      dst.cached_input += src.cached_input;
      dst.cache_write += src.cache_write;
      dst.output += src.output;
      dst.reasoning += src.reasoning;
      dst.total = dst.input + dst.cached + dst.cache_write + dst.output;
    };

    // A resumed or forked `codex exec` may report turn usage as the whole session's running total
    // instead of this run's own usage; it then equals the rollout's final total.
    const runTotals = isResumedOrForked && sessionPath ? readRunTotalsFromRollout(sessionPath, runStartMs) : null;
    const lastTurnUsage = turnUsages.length > 0 ? turnUsages[turnUsages.length - 1] : null;
    if (runTotals && lastTurnUsage && sameRawUsage(lastTurnUsage, runTotals.post)) {
      aggTokens = splitCodexTokens(subtractRawUsage(runTotals.post, runTotals.base));
    } else if (turnUsages.length > 0) {
      if (isResumedOrForked && !runTotals) baselineUncertain = true;
      aggTokens = { input: 0, cached: 0, cached_input: 0, cache_write: 0, output: 0, reasoning: 0, total: 0 };
      for (const tu of turnUsages) {
        if (tu.cumulative && isResumedOrForked && !preRunTokenBaseline) {
          baselineUncertain = true;
        }
        const effRaw = tu.cumulative && preRunTokenBaseline ? subtractRawUsage(tu, preRunTokenBaseline) : tu;
        const sp = splitCodexTokens(effRaw);
        if (sp) addTokensInto(aggTokens, sp);
      }
    } else if (stdoutTokenCounts.length > 0) {
      const lastInfo = stdoutTokenCounts[stdoutTokenCounts.length - 1];
      if (lastInfo.total_token_usage) {
        if (isResumedOrForked && !preRunTokenBaseline) {
          baselineUncertain = true;
        }
        const effRaw = preRunTokenBaseline
          ? subtractRawUsage(lastInfo.total_token_usage, preRunTokenBaseline)
          : lastInfo.total_token_usage;
        aggTokens = splitCodexTokens(effRaw);
      } else if (lastInfo.last_token_usage) {
        aggTokens = splitCodexTokens(lastInfo.last_token_usage);
      }
    } else if (tokenUsageRecords.length > 0) {
      aggTokens = { input: 0, cached: 0, cached_input: 0, cache_write: 0, output: 0, reasoning: 0, total: 0 };
      for (const tr of tokenUsageRecords) {
        const sp = splitCodexTokens(tr);
        if (sp) addTokensInto(aggTokens, sp);
      }
    } else if (postTail?.totalTokenUsage) {
      if (isResumedOrForked && !preRunTokenBaseline) {
        baselineUncertain = true;
      }
      const effRaw = preRunTokenBaseline
        ? subtractRawUsage(postTail.totalTokenUsage, preRunTokenBaseline)
        : postTail.totalTokenUsage;
      aggTokens = splitCodexTokens(effRaw);
    }

    const quotaEnd = explicitQuotaEnd || extractQuotaReadingFromRateLimits(effectiveRateLimits, effectiveRateLimitsTs);
    const effQuotaStart = explicitQuotaStart || quotaStart;
    const effModelForUsage = verifiedModel || stdoutModel || request.model || null;
    const nowIso = new Date().toISOString();
    const observationQuality = aggTokens !== null ? "observed" : "unavailable";

    if (request.usageJsonPath && (aggTokens !== null || quotaEnd !== null || exitCode === 0)) {
      atomicWriteJsonFailOpen(request.usageJsonPath, {
        schemaVersion: 1,
        task_id: request.taskId || null,
        cli: "codex",
        model: effModelForUsage,
        tokens: aggTokens,
        observation_quality: observationQuality,
        baseline_uncertain: baselineUncertain,
        frozen: true,
        captured_at: nowIso,
        quota_start: effQuotaStart || null,
        quota_end: quotaEnd || null,
      });
    }

    if (allowAccountUsageFiles && effectiveRateLimits && request.codexQuotaPath) {
      const primary = normalizeCodexWindow(effectiveRateLimits.primary);
      const secondary = normalizeCodexWindow(effectiveRateLimits.secondary);
      let fiveHour = null;
      let weekly = null;
      for (const w of [primary, secondary]) {
        if (!w) continue;
        if (w.window_minutes === 300 && !fiveHour) fiveHour = w;
        else if (w.window_minutes === 10080 && !weekly) weekly = w;
      }
      const credits = normalizeCodexCredits(effectiveRateLimits.credits);
      const limitId =
        typeof effectiveRateLimits.limit_id === "string" && effectiveRateLimits.limit_id.trim()
          ? effectiveRateLimits.limit_id.trim()
          : "codex";
      const limitName =
        typeof effectiveRateLimits.limit_name === "string" && effectiveRateLimits.limit_name.trim()
          ? effectiveRateLimits.limit_name.trim()
          : null;
      const planType =
        typeof effectiveRateLimits.plan_type === "string" && effectiveRateLimits.plan_type.trim()
          ? effectiveRateLimits.plan_type.trim()
          : null;

      let shouldWriteQuota = true;
      const incomingHomeKey =
        typeof request.codexHomeKey === "string" && request.codexHomeKey.trim()
          ? request.codexHomeKey.trim()
          : null;
      try {
        if (fs.existsSync(request.codexQuotaPath)) {
          const prevQuota = JSON.parse(fs.readFileSync(request.codexQuotaPath, "utf8").replace(/^\uFEFF/, ""));
          const prevHomeKey =
            typeof prevQuota?.home_key === "string" && prevQuota.home_key.trim()
              ? prevQuota.home_key.trim()
              : null;
          const sameHome = !incomingHomeKey || !prevHomeKey || prevHomeKey === incomingHomeKey;
          const prevMs = Date.parse(prevQuota?.snapshot_at || prevQuota?.captured_at || "");
          const curMs = Date.parse(effectiveRateLimitsTs);
          if (sameHome && Number.isFinite(prevMs) && Number.isFinite(curMs) && prevMs > curMs) {
            shouldWriteQuota = false;
          }
        }
      } catch {
        // Ignore previous corrupt file.
      }
      if (shouldWriteQuota) {
        atomicWriteJsonFailOpen(request.codexQuotaPath, {
          schemaVersion: 1,
          cli: "codex",
          cli_home: request.cliHome || null,
          home_key: incomingHomeKey,
          snapshot_at: effectiveRateLimitsTs,
          captured_at: effectiveRateLimitsTs,
          source_file: sessionPath || null,
          source: "task_output",
          task_id: request.taskId || null,
          limit_id: limitId,
          limit_name: limitName,
          plan_type: planType,
          primary,
          secondary,
          five_hour: fiveHour,
          weekly,
          credits,
        });
      }
    }
  } catch {
    // Fail-open: never fail task due to usage capture error.
  }

  if (exitCode !== 0) {
    const detail = (stderr || stdout).trim();
    const err = new Error(`Codex exited with code ${exitCode}. ${detail}`.trim());
    err.exitCode = typeof exitCode === "number" && exitCode > 0 ? exitCode : 1;
    throw err;
  }

  if (!sessionId) throw new Error("Codex completed without reporting a session ID");
  if (finalMessage === null) {
    throw new Error("Codex completed without a final agent message");
  }

  assertNotForbiddenModel(verifiedModel, forbiddenPatterns, "Codex rollout");

  process.stdout.write(
    `${JSON.stringify({
      engine: "codex",
      codexVersion,
      mode: request.mode,
      sessionId,
      sessionPath,
      model: request.model || null,
      verifiedModel,
      reasoningEffort: request.reasoningEffort || null,
      verifiedEffort,
      sandbox: request.sandbox,
      usage,
      finalMessage,
      exitCode,
    })}\n`,
  );
}

main().catch((error) => {
  process.stderr.write(`${error.message || String(error)}\n`);
  process.exitCode =
    typeof error?.exitCode === "number" && error.exitCode > 0 ? error.exitCode : 1;
});
