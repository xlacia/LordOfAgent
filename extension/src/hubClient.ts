import { ChildProcess, execFile, execFileSync } from "child_process";
import * as crypto from "crypto";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { sharedLatestPromptService } from "./latestPromptService";
import { recordHubLaunch, recordPerfCounter } from "./perfCounters";
import { getExtensionPlatform } from "./platform";
import { StateDerivedIndexes, StateSnapshotService } from "./stateSnapshotService";
import {
  AccountsResolveResult,
  CliAccountInfo,
  BatchCopyResult,
  BatchEditItemResult,
  BatchReconcileResult,
  BatchReconfirmResult,
  BatchShowResult,
  BindSessionResult,
  CardAssignResult,
  CardCreateResult,
  CardDeleteResult,
  CardListResult,
  CardOrderResult,
  CardRecord,
  CardRemoveResult,
  CardSingleResult,
  CleanupApplyResult,
  CleanupCategory,
  CleanupInventoryResult,
  CliKind,
  CloseTerminalResult,
  ConfigApplyPayload,
  ConfigApplyResult,
  ConfigSnapshotResult,
  DelegateResult,
  DeployRuntimeApplyResult,
  DeployRuntimeDryRunResult,
  DismissReceiptResult,
  DoctorResult,
  ExpectedStagedBatchSnapshot,
  FlashWindowOptions,
  FlashWindowResult,
  FocusTerminalResult,
  HooksApplyResult,
  HooksDoctorResult,
  HooksPlanResult,
  HooksRemoveResult,
  HubErrorResult,
  HubState,
  HubVersionResult,
  InstallHooksDryRunResult,
  LatestCompleteRoundResult,
  LatestUserPromptInfo,
  MarkReopenFailedResult,
  OwnerEventRecord,
  PackingMode,
  ParsedVisibleTurn,
  PauseResumeResult,
  PolicyActionKind,
  PolicyCallerKind,
  PolicyCheckResult,
  PolicyEffectKind,
  PolicyExplainResult,
  PolicyResumeScopeKind,
  PolicySetResult,
  PolicyTargetCliKind,
  PreviewResult,
  PreviewSnapshot,
  PricingModelRates,
  ReadResult,
  ReadStructuredResult,
  ReapDeadResult,
  RefreshSessionTitlesResult,
  RegisterTerminalResult,
  RetargetResult,
  RosterDefaults,
  RosterEntry,
  RosterResult,
  RoundtableExportResult,
  RoundtableInspectResult,
  RoundtableIssuesResult,
  RoundtableListResult,
  RoundtableMutationResult,
  RoundtableReadResult,
  SessionImportResult,
  SessionNoteResult,
  SessionRenameResult,
  SessionsResult,
  SkillsInstallResult,
  StageResult,
  StagedPolicy,
  StatusResult,
  TargetsForSourceResult,
  TaskCancelResult,
  TaskCleanupResult,
  TaskDismissResult,
  TaskFollowUpResult,
  TaskInboxResult,
  TaskListResult,
  TaskMessageResult,
  TaskRecord,
  TaskRole,
  TaskResultOutput,
  TaskTakeOverResult,
  TaskUnreadMutationResult,
  TaskWorksResult,
  TaskWriterCheckResult,
  TerminalBackendKind,
  TerminalCheckWtResult,
  TerminalFocusOptions,
  TerminalFocusResult,
  TerminalLaunchOptions,
  TerminalLaunchResult,
  TerminalLivenessOptions,
  TerminalLivenessResult,
  UnbindResult,
  UnstageResult,
  UsageSnapshotResult,
  VerifyResult,
} from "./types";
import {
  UI_AUTH_TOKEN_ENV,
  UI_AUTH_URL_ENV,
  UiAuthServer,
  buildBatchEditDigests,
  buildCleanupApplyDigests,
  buildHooksAdoptDigests,
  buildHooksApplyDigests,
  buildHooksRemoveDigests,
  buildRoundtableCommentDigests,
  buildRoundtableCreateDigests,
  buildRoundtableDetachDigests,
  buildRoundtableExportDigests,
  buildRoundtableExtendDigests,
  buildRoundtableInspectDigests,
  buildRoundtableIssuesDigests,
  buildRoundtableReadDigests,
  buildRoundtableStopDigests,
  buildSkillsInstallDigests,
  buildStageDigests,
  buildStatuslineInstallDigests,
  buildStatuslineRemoveDigests,
  buildTaskCancelDigests,
  buildTaskExtendDeadlineDigests,
  buildTaskReleaseHeldDigests,
  buildTasksCleanupDigests,
  buildTerminalLaunchDigests,
  computeContentDigest,
} from "./uiAuthServer";

const DEFAULT_TIMEOUT_MS = 15000;

export interface HubClientOptions {
  stateDir: string;
  configDir?: string;
  pythonPath?: string;
  pythonResolution?: ResolvedPythonCandidate;
  coreHubPath?: string;
  extensionPath?: string;
  deployedRuntimeDir?: string;
  cwd?: string;
  timeoutMs?: number;
  uiAuthServer?: UiAuthServer | null;
}

export interface PolicyExplainDetailResult extends PolicyExplainResult {
  draft?: boolean;
  entry_overrides?: Array<Record<string, unknown>>;
  override_count?: number;
  decision?: Record<string, unknown> & {
    allowed?: boolean;
    effect?: PolicyEffectKind;
    caller?: PolicyCallerKind;
    target?: PolicyTargetCliKind;
    action?: string;
    resumeScope?: PolicyResumeScopeKind | null;
    autoHandover?: boolean | null;
    reason?: string;
    rule_index?: number | null;
    matched_rule_index?: number | null;
    source?: string;
    target_entry?: string | null;
    matched_target_entry?: string | null;
    inherited_from?: string | null;
  };
  matching_rule?: Record<string, unknown> | null;
  inherited_rule?: Record<string, unknown> | null;
}

export interface HooksAdoptSuccessResult {
  ok: true;
  dry_run: boolean;
  applied: boolean;
  caller_identity?: Record<string, unknown> | null;
  files_written: number;
  cli_files_modified: number;
  written_paths: string[];
  manifest_written: boolean;
  manifest_path: string;
  expected_sha256?: Record<string, string | null>;
  adopted: Array<Record<string, unknown>>;
  adopted_count: number;
  already_owned_count: number;
  targets: Array<Record<string, unknown>>;
  summary_lines: string[];
}

export type HooksAdoptResult = HooksAdoptSuccessResult | HubErrorResult;

export interface UsageStatuslineSuccessResult {
  ok: true;
  status: "not_installed" | "installed" | "foreign" | "modified" | "invalid" | string;
  owned?: boolean;
  matches_desired?: boolean;
  settings_path?: string;
  resolved_settings_path?: string;
  exists?: boolean;
  valid_json?: boolean;
  original_sha256?: string | null;
  expected_sha256?: string | null;
  desired_sha256?: string | null;
  desired_status_line?: Record<string, unknown>;
  current_status_line?: unknown;
  ownership_path?: string;
  dry_run?: boolean;
  applied?: boolean;
  files_written?: number;
  needs_modify?: boolean;
  already_absent?: boolean;
  blocked?: boolean;
  backup_file?: string | null;
  diff_text?: string;
  message?: string;
}

export type UsageStatuslineResult = UsageStatuslineSuccessResult | HubErrorResult;

export interface UsagePricingGetSuccessResult {
  ok: true;
  schemaVersion?: number;
  pricing_path?: string;
  user_file_exists?: boolean;
  source?: string | null;
  updatedAt?: string | null;
  provider?: string;
  model?: string;
  found?: boolean;
  matched_key?: string | null;
  rates?: PricingModelRates | null;
  models?: Record<string, PricingModelRates>;
  providers?: Record<string, Record<string, PricingModelRates>>;
  provenance?: Record<string, unknown>;
  entries?: Array<Record<string, unknown>>;
}

export type UsagePricingGetResult = UsagePricingGetSuccessResult | HubErrorResult;

function canonicalJsonStringify(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return "null";
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return (
      "[" +
      value
        .map((item) => (item === undefined ? "null" : canonicalJsonStringify(item)))
        .join(",") +
      "]"
    );
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return (
      "{" +
      keys
        .map((k) => JSON.stringify(k) + ":" + canonicalJsonStringify(obj[k]))
        .join(",") +
      "}"
    );
  }
  return "null";
}

function normalizeJsonWireObject<T>(value: T): T {
  const raw = JSON.stringify(value);
  return (raw === undefined ? {} : JSON.parse(raw)) as T;
}

/**
 * Compute canonical (target, contentDigest) matching core/lordofagent/config.py compute_config_apply_auth_binding.
 */
export function computeConfigApplyAuthBinding(payload: ConfigApplyPayload): {
  target: string;
  contentDigest: string;
  wireJson: string;
} {
  const normalized = normalizeJsonWireObject(payload) as unknown as Record<string, unknown>;
  const sections: string[] = [];
  if (normalized.profile_patch !== undefined && normalized.profile_patch !== null) {
    sections.push("profile");
  }
  if (normalized.roster !== undefined && normalized.roster !== null) {
    sections.push("roster");
  }
  if (normalized.policy !== undefined && normalized.policy !== null) {
    sections.push("policy");
  }
  if (normalized.pricing !== undefined && normalized.pricing !== null) {
    sections.push("pricing");
  }
  sections.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const targetIds = new Set<string>();
  const rosterObj = normalized.roster;
  if (rosterObj && typeof rosterObj === "object" && !Array.isArray(rosterObj)) {
    const rMap = rosterObj as Record<string, unknown>;
    const rawTargets = rMap.targets;
    if (rawTargets && typeof rawTargets === "object" && !Array.isArray(rawTargets)) {
      for (const k of Object.keys(rawTargets)) {
        const clean = k.trim();
        if (clean) {
          targetIds.add(clean);
        }
      }
    }
    const rawDefaults = rMap.defaults;
    if (rawDefaults && typeof rawDefaults === "object" && !Array.isArray(rawDefaults)) {
      const collectDefaultStrings = (val: unknown): void => {
        if (typeof val === "string" && val.trim()) {
          targetIds.add(val.trim());
        } else if (val && typeof val === "object" && !Array.isArray(val)) {
          for (const nested of Object.values(val as Record<string, unknown>)) {
            collectDefaultStrings(nested);
          }
        }
      };
      collectDefaultStrings(rawDefaults);
    }
  }

  const policyObj = normalized.policy;
  if (policyObj && typeof policyObj === "object" && !Array.isArray(policyObj)) {
    const pMap = policyObj as Record<string, unknown>;
    const rawRules = pMap.rules;
    if (Array.isArray(rawRules)) {
      for (const rule of rawRules) {
        if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
          continue;
        }
        const rRec = rule as Record<string, unknown>;
        if (typeof rRec.targetEntry === "string" && rRec.targetEntry.trim()) {
          targetIds.add(rRec.targetEntry.trim());
        }
        if (Array.isArray(rRec.target)) {
          for (const t of rRec.target) {
            if (typeof t === "string" && t.trim()) {
              targetIds.add(t.trim());
            }
          }
        }
      }
    }
  }

  const pricingObj = normalized.pricing;
  if (pricingObj && typeof pricingObj === "object" && !Array.isArray(pricingObj)) {
    const prMap = pricingObj as Record<string, unknown>;
    const rawProvs = prMap.providers;
    if (rawProvs && typeof rawProvs === "object" && !Array.isArray(rawProvs)) {
      for (const prov of Object.keys(rawProvs)) {
        const clean = prov.trim();
        if (clean) {
          targetIds.add(clean);
        }
      }
    }
  }

  const sortedTargets = Array.from(targetIds).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  const target = `sections=${sections.join(",")};targets=${sortedTargets.join(",")}`;
  const canonicalPayload = canonicalJsonStringify({
    expected_versions:
      normalized.expected_versions === undefined ? null : normalized.expected_versions,
    policy: normalized.policy === undefined ? null : normalized.policy,
    pricing: normalized.pricing === undefined ? null : normalized.pricing,
    profile_patch:
      normalized.profile_patch === undefined ? null : normalized.profile_patch,
    roster: normalized.roster === undefined ? null : normalized.roster,
  });
  return {
    target,
    contentDigest: computeContentDigest(canonicalPayload),
    wireJson: JSON.stringify(normalized),
  };
}

export interface HubTargetConfigSnapshot {
  targetConfigGen: number;
  coreHubConfigGen: number;
  stateDir: string;
  coreHubPath: string;
  pythonPath: string;
  cwd?: string;
}

export interface RegisterTerminalParams {
  termId: string;
  cli?: CliKind;
  label?: string;
  createdByHub?: boolean;
  shellPid?: number;
  shellPidStartedAtMs?: number;
  cliPid?: number;
  expectedSessionKey?: string;
  onlyIfAbsent?: boolean;
  requireExistingOpen?: boolean;
  expectedCurrentShellPid?: number;
  allowEmptyCurrentShellPid?: boolean;
  expectEmptyCurrentShellPidStartedAt?: boolean;
  expectedCurrentShellPidStartedAtMs?: number;
  expectedTargetConfig?: HubTargetConfigSnapshot;
  backend?: TerminalBackendKind;
  launchId?: string;
  wrapperPid?: number;
  wrapperStartedAtMs?: number;
  cliPidStartedAtMs?: number;
  wtWindowName?: string;
  wtTabTitle?: string;
}

export interface RegisterTerminalInCardParams extends RegisterTerminalParams {
  assignCardId: string;
}

export type RegisterTerminalInCardResult = RegisterTerminalResult & {
  card_assign?: CardAssignResult;
};

export interface CloseTerminalOptions {
  expectedShellPid?: number;
  expectedShellPidStartedAtMs?: number;
  expectNoShellPid?: boolean;
  expectEmptyShellPidStartedAt?: boolean;
}

export interface EvidenceInput {
  path: string;
  include_content?: boolean;
}

export interface StateSnapshot {
  exists: boolean;
  corrupt: boolean;
  state: HubState;
  error?: string;
}

export function createDefaultState(): HubState {
  return {
    schema_version: 2,
    paused: false,
    updated_at: "",
    terminals: {},
    sessions: {},
    cards: [],
    batches: {},
    pending_receipts: {},
    ledger: {},
    history: [],
    last_source_by_target: {},
    tasks: {},
    works: {},
    roundtables: {},
    owner_events: [],
    unread_task_ids: [],
    flash_events: {},
  };
}

export function resolveStateDir(explicit?: string): string {
  const cleanExplicit = (explicit ?? "").trim();
  if (cleanExplicit) {
    return path.resolve(cleanExplicit);
  }
  const fromEnv = (process.env.LORDOFAGENT_STATE_DIR ?? "").trim();
  if (fromEnv) {
    return path.resolve(fromEnv);
  }
  return getExtensionPlatform().defaultStateDir();
}

export function resolveConfigDir(explicit?: string): string {
  const cleanExplicit = (explicit ?? "").trim();
  if (cleanExplicit) {
    return path.resolve(cleanExplicit);
  }
  const fromEnv = (process.env.LORDOFAGENT_CONFIG_DIR ?? "").trim();
  if (fromEnv) {
    return path.resolve(fromEnv);
  }
  return getExtensionPlatform().defaultConfigDir();
}

export const MIN_PYTHON_VERSION: readonly [number, number] = [3, 11];
const PY_VERSIONED_LAUNCHER_FLAGS: readonly string[] = [
  "-3.14",
  "-3.13",
  "-3.12",
  "-3.11",
];
const PY_0P_LINE_RE =
  /^\s*-(?:V:)?(\d+)\.(\d+)(?:-[^\s*]+)?(?:\s+\*)?\s+(.+?)\s*$/;

export type PythonResolutionSource =
  | "setting"
  | "env"
  | "profile"
  | "py_launcher"
  | "path"
  | "fallback";

export interface ResolvedPythonCandidate {
  path: string;
  source: PythonResolutionSource;
  explicit: boolean;
  sourceDetail: string;
}

export interface PythonCompatibilityInfo {
  ok: boolean;
  path: string;
  resolvedPath: string | null;
  version: string | null;
  versionTuple: [number, number, number] | null;
  meetsMinimum: boolean;
  error: string | null;
  helpMessage: string | null;
  source?: PythonResolutionSource;
  explicit?: boolean;
  sourceDetail?: string;
}

export interface ResolvePythonPathOptions {
  configDir?: string;
  platform?: NodeJS.Platform;
  envPath?: string;
  probePython?: (cmd: string, args: string[]) => string | null;
}

const PYTHON_VERSION_AND_EXE_SNIPPET =
  "import sys; print(f'{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}'); print(sys.executable)";

function isWindowsStorePythonStub(candidate: string): boolean {
  const norm = candidate.replace(/\//g, "\\").toLowerCase();
  return norm.includes("\\microsoft\\windowsapps\\");
}

function parsePythonProbeOutput(raw: string): {
  version: string | null;
  versionTuple: [number, number, number] | null;
  executable: string | null;
} {
  const lines = (raw ?? "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (lines.length === 0) {
    return { version: null, versionTuple: null, executable: null };
  }
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(lines[0]);
  if (m && lines.length >= 2) {
    const tuple: [number, number, number] = [
      Number(m[1]),
      Number(m[2]),
      Number(m[3] ?? "0"),
    ];
    return {
      version: `${tuple[0]}.${tuple[1]}.${tuple[2]}`,
      versionTuple: tuple,
      executable: lines[1],
    };
  }
  if (m) {
    const tuple: [number, number, number] = [
      Number(m[1]),
      Number(m[2]),
      Number(m[3] ?? "0"),
    ];
    return {
      version: `${tuple[0]}.${tuple[1]}.${tuple[2]}`,
      versionTuple: tuple,
      executable: null,
    };
  }
  return { version: null, versionTuple: null, executable: lines[0] };
}

function meetsMinPythonTuple(tuple: [number, number, number] | null): boolean {
  if (!tuple) {
    return false;
  }
  if (tuple[0] !== MIN_PYTHON_VERSION[0]) {
    return tuple[0] > MIN_PYTHON_VERSION[0];
  }
  return tuple[1] >= MIN_PYTHON_VERSION[1];
}

export function parsePy0pCandidates(
  rawOutput: string
): Array<{ major: number; minor: number; executable: string }> {
  const results: Array<{ major: number; minor: number; executable: string }> = [];
  const seen = new Set<string>();
  for (const rawLine of (rawOutput ?? "").split(/\r?\n/)) {
    const m = PY_0P_LINE_RE.exec(rawLine);
    if (!m) {
      continue;
    }
    const major = Number(m[1]);
    const minor = Number(m[2]);
    if (
      major < MIN_PYTHON_VERSION[0] ||
      (major === MIN_PYTHON_VERSION[0] && minor < MIN_PYTHON_VERSION[1])
    ) {
      continue;
    }
    const exe = m[3].trim().replace(/^["']|["']$/g, "");
    if (!exe || exe.toLowerCase().endsWith("(store)") || isWindowsStorePythonStub(exe)) {
      continue;
    }
    const key = exe.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    results.push({ major, minor, executable: exe });
  }
  results.sort((a, b) => (a.major !== b.major ? b.major - a.major : b.minor - a.minor));
  return results;
}

function iterPathPythonCandidates(
  plat: NodeJS.Platform,
  envPath?: string
): string[] {
  const rawPath = envPath ?? process.env.PATH ?? "";
  if (!rawPath) {
    return [];
  }
  const names =
    plat === "win32"
      ? ["python3.exe", "python.exe"]
      : [
          "python3.14",
          "python3.13",
          "python3.12",
          "python3.11",
          "python3",
          "python",
        ];
  const sep = plat === "win32" ? ";" : ":";
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawDir of rawPath.split(sep)) {
    const d = rawDir.trim().replace(/^"|"$/g, "");
    if (!d) {
      continue;
    }
    for (const name of names) {
      const cand = path.join(d, name);
      if (isWindowsStorePythonStub(cand)) {
        continue;
      }
      const norm = plat === "win32" ? cand.toLowerCase() : cand;
      if (seen.has(norm)) {
        continue;
      }
      try {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          seen.add(norm);
          out.push(cand);
        }
      } catch {
        // Skip unreadable PATH directories.
      }
    }
  }
  return out;
}

export function formatPythonRequirementHelp(
  candidate: string,
  version: string | null,
  reason: string,
  resolution?: Pick<ResolvedPythonCandidate, "source" | "explicit" | "sourceDetail">
): string {
  const foundText = version
    ? `当前检测到 Python ${version}（${candidate}）`
    : `${candidate}（${reason}）`;
  if (resolution?.explicit) {
    const srcLabel = resolution.sourceDetail || resolution.source;
    let fixHint =
      "请安装 Python 3.11+ 并在 VS Code 设置中修改 lordOfAgent.pythonPath（或清空该设置以启用自动发现）。";
    if (resolution.source === "env") {
      fixHint =
        "请将环境变量 LORDOFAGENT_PYTHON 更新为 Python 3.11+ 可执行文件（或取消该变量以启用自动发现），或在 VS Code 设置中配置 lordOfAgent.pythonPath。";
    } else if (resolution.source === "profile") {
      fixHint = `请修改 ${srcLabel} 指向 Python 3.11+ 可执行文件（或清空该项以启用自动发现），或在 VS Code 设置中配置 lordOfAgent.pythonPath。`;
    }
    return (
      `已配置的 Python 解释器不可用（来源：${srcLabel}）：${foundText}。` +
      `LordOfAgent 需要 Python 3.11 或更高版本，不会自动替换你显式指定的解释器。${fixHint}`
    );
  }
  return (
    `LordOfAgent 需要 Python 3.11 或更高版本，${foundText}。` +
    `请安装 Python 3.11+，并在 VS Code 设置中配置 lordOfAgent.pythonPath，或设置环境变量 LORDOFAGENT_PYTHON，` +
    `或在 profile.json 中填写 paths.python 指向 Python 3.11+ 可执行文件。`
  );
}

/**
 * Probe a Python interpreter candidate before loading core to verify >= 3.11.
 */
export function checkPythonCompatibility(
  pythonCandidate: string,
  probeFn?: (cmd: string, args: string[]) => string | null,
  resolution?: Pick<ResolvedPythonCandidate, "source" | "explicit" | "sourceDetail">
): PythonCompatibilityInfo {
  const cand = (pythonCandidate ?? "").trim() || "python";
  const resMeta = resolution
    ? {
        source: resolution.source,
        explicit: resolution.explicit,
        sourceDetail: resolution.sourceDetail,
      }
    : {};
  if (
    (path.isAbsolute(cand) || cand.includes("\\") || cand.includes("/")) &&
    !fs.existsSync(cand)
  ) {
    const err = `Interpreter not found: ${cand}`;
    return {
      ok: false,
      path: cand,
      resolvedPath: null,
      version: null,
      versionTuple: null,
      meetsMinimum: false,
      error: err,
      helpMessage: formatPythonRequirementHelp(cand, null, "文件不存在", resolution),
      ...resMeta,
    };
  }
  if (isWindowsStorePythonStub(cand)) {
    const err = `Windows Store Python alias stub is not usable: ${cand}`;
    return {
      ok: false,
      path: cand,
      resolvedPath: null,
      version: null,
      versionTuple: null,
      meetsMinimum: false,
      error: err,
      helpMessage: formatPythonRequirementHelp(cand, null, "Windows Store 占位符不可用", resolution),
      ...resMeta,
    };
  }
  let rawOut: string | null = null;
  if (probeFn) {
    rawOut = probeFn(cand, ["-S", "-c", PYTHON_VERSION_AND_EXE_SNIPPET]);
  } else {
    try {
      rawOut = execFileSync(cand, ["-S", "-c", PYTHON_VERSION_AND_EXE_SNIPPET], {
        encoding: "utf8",
        timeout: 3000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          PYTHONUTF8: "1",
          PYTHONIOENCODING: "utf-8",
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        path: cand,
        resolvedPath: null,
        version: null,
        versionTuple: null,
        meetsMinimum: false,
        error: msg,
        helpMessage: formatPythonRequirementHelp(cand, null, "无法执行", resolution),
        ...resMeta,
      };
    }
  }
  if (!rawOut) {
    return {
      ok: false,
      path: cand,
      resolvedPath: null,
      version: null,
      versionTuple: null,
      meetsMinimum: false,
      error: "Python version probe returned empty output",
      helpMessage: formatPythonRequirementHelp(cand, null, "无法获取版本号", resolution),
      ...resMeta,
    };
  }
  const parsed = parsePythonProbeOutput(rawOut);
  if (!parsed.versionTuple) {
    return {
      ok: false,
      path: cand,
      resolvedPath: parsed.executable,
      version: parsed.version,
      versionTuple: null,
      meetsMinimum: false,
      error: `Unable to parse Python version from ${cand}`,
      helpMessage: formatPythonRequirementHelp(cand, null, "版本号解析失败", resolution),
      ...resMeta,
    };
  }
  const ok = meetsMinPythonTuple(parsed.versionTuple);
  return {
    ok,
    path: cand,
    resolvedPath: parsed.executable ?? cand,
    version: parsed.version,
    versionTuple: parsed.versionTuple,
    meetsMinimum: ok,
    error: ok
      ? null
      : `Python ${parsed.version} is below minimum required 3.11`,
    helpMessage: ok
      ? null
      : formatPythonRequirementHelp(
          parsed.executable ?? cand,
          parsed.version,
          "版本过低",
          resolution
        ),
    ...resMeta,
  };
}

function defaultExecPythonProbeRaw(
  cmd: string,
  args: string[]
): { out: string | null; enoent: boolean } {
  try {
    const out = execFileSync(cmd, args, {
      encoding: "utf8",
      timeout: 2500,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
      },
    });
    return { out, enoent: false };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return { out: null, enoent: code === "ENOENT" };
  }
}

function extractValidPythonExecutable(
  rawOut: string | null,
  requireExistingAbs = true
): string | null {
  if (!rawOut) {
    return null;
  }
  const parsed = parsePythonProbeOutput(rawOut);
  if (parsed.versionTuple && !meetsMinPythonTuple(parsed.versionTuple)) {
    return null;
  }
  const exe = parsed.executable;
  if (!exe || isWindowsStorePythonStub(exe)) {
    return null;
  }
  if (requireExistingAbs && path.isAbsolute(exe) && !fs.existsSync(exe)) {
    return null;
  }
  return exe;
}

export function resolvePythonPathDetailed(
  explicit?: string,
  options?: ResolvePythonPathOptions
): ResolvedPythonCandidate {
  const cleanExplicit = (explicit ?? "").trim();
  if (cleanExplicit) {
    return {
      path: cleanExplicit,
      source: "setting",
      explicit: true,
      sourceDetail: "VS Code 设置 lordOfAgent.pythonPath",
    };
  }
  const fromEnv = (process.env.LORDOFAGENT_PYTHON ?? "").trim();
  if (fromEnv) {
    return {
      path: fromEnv,
      source: "env",
      explicit: true,
      sourceDetail: "环境变量 LORDOFAGENT_PYTHON",
    };
  }

  const customProbe = options?.probePython;
  const probeArgs = customProbe
    ? ["-c", "import sys; print(sys.executable)"]
    : ["-S", "-c", PYTHON_VERSION_AND_EXE_SNIPPET];
  const probeCandidate = (cmd: string, args: string[]): { exe: string | null; enoent: boolean } => {
    if (customProbe) {
      const raw = customProbe(cmd, args);
      return { exe: extractValidPythonExecutable(raw, false), enoent: false };
    }
    const res = defaultExecPythonProbeRaw(cmd, args);
    return { exe: extractValidPythonExecutable(res.out, true), enoent: res.enoent };
  };

  const cfgDir = resolveConfigDir(options?.configDir);
  const profilePath = path.join(cfgDir, "profile.json");
  if (fs.existsSync(profilePath)) {
    try {
      const raw = fs.readFileSync(profilePath, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw) as { paths?: { python?: unknown } } | null;
      const profPy =
        typeof parsed?.paths?.python === "string"
          ? parsed.paths.python.trim()
          : "";
      if (profPy) {
        // Explicit profile.json paths.python is NEVER silently replaced when missing or < 3.11.
        let resolvedProfPy = profPy;
        if (
          !path.isAbsolute(profPy) &&
          !profPy.includes("\\") &&
          !profPy.includes("/")
        ) {
          const probed = probeCandidate(profPy, probeArgs).exe;
          if (probed) {
            resolvedProfPy = probed;
          }
        }
        return {
          path: resolvedProfPy,
          source: "profile",
          explicit: true,
          sourceDetail: `${profilePath} 中的 paths.python`,
        };
      }
    } catch {
      // Ignore unreadable or malformed profile.json and continue auto-discovery.
    }
  }

  const plat = options?.platform ?? process.platform;
  if (plat === "win32") {
    const py3 = probeCandidate("py", ["-3", ...probeArgs]);
    if (py3.exe) {
      return {
        path: py3.exe,
        source: "py_launcher",
        explicit: false,
        sourceDetail: "Windows py -3 启动器",
      };
    }

    // Default `py -3` missing or < 3.11: probe `py -0p` and versioned `py -3.x` launchers
    if (!py3.enoent) {
      const raw0p = customProbe
        ? customProbe("py", ["-0p"])
        : defaultExecPythonProbeRaw("py", ["-0p"]).out;
      if (raw0p) {
        for (const cand of parsePy0pCandidates(raw0p)) {
          const checked = probeCandidate(cand.executable, probeArgs).exe;
          if (checked) {
            return {
              path: checked,
              source: "py_launcher",
              explicit: false,
              sourceDetail: `Windows py -0p (${cand.major}.${cand.minor})`,
            };
          }
        }
      }
      for (const flag of PY_VERSIONED_LAUNCHER_FLAGS) {
        const res = probeCandidate("py", [flag, ...probeArgs]);
        if (res.exe) {
          return {
            path: res.exe,
            source: "py_launcher",
            explicit: false,
            sourceDetail: `Windows py ${flag} 启动器`,
          };
        }
      }
    }
  }

  const pathNames =
    plat === "win32"
      ? ["python", "python3"]
      : ["python3", "python", "python3.14", "python3.13", "python3.12", "python3.11"];
  for (const cand of pathNames) {
    const found = probeCandidate(cand, probeArgs).exe;
    if (found) {
      return {
        path: found,
        source: "path",
        explicit: false,
        sourceDetail: `PATH (${cand})`,
      };
    }
  }

  if (!customProbe) {
    for (const fullCand of iterPathPythonCandidates(plat, options?.envPath)) {
      const found = probeCandidate(fullCand, probeArgs).exe;
      if (found) {
        return {
          path: found,
          source: "path",
          explicit: false,
          sourceDetail: "PATH 自动发现",
        };
      }
    }
  }

  return {
    path: "python",
    source: "fallback",
    explicit: false,
    sourceDetail: "自动发现（未找到 Python 3.11+）",
  };
}

export function resolvePythonPath(
  explicit?: string,
  options?: ResolvePythonPathOptions
): string {
  return resolvePythonPathDetailed(explicit, options).path;
}

export function psSingleQuote(value: string): string {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

/**
 * Build a copyable PowerShell command from the validated Python executable and resolved hub.py path.
 * Uses `& '<python>' -S '<hub>' ...` so paths with spaces, parentheses, or non-ASCII characters work directly.
 */
export function formatPowerShellHubCommand(
  pythonExe: string,
  hubPath: string,
  subcommand?: string
): string {
  const py = String(pythonExe ?? "").trim();
  const hub = String(hubPath ?? "").trim();
  const base = `& ${psSingleQuote(py)} -S ${psSingleQuote(hub)}`;
  const sub = String(subcommand ?? "").trim();
  return sub ? `${base} ${sub}` : base;
}

function isInstalledExtensionPath(extensionPath: string): boolean {
  const norm = path.resolve(extensionPath).replace(/\\/g, "/").toLowerCase();
  if (
    norm.includes("/.vscode/extensions/") ||
    norm.includes("/.vscode-insiders/extensions/") ||
    /\/extensions\/lordofagent\.[^/]+$/i.test(norm)
  ) {
    return true;
  }
  return false;
}

/**
 * Resolve the deployed atomic runtime directory from explicit path, env var, or OS default.
 */
export function resolveDeployedRuntimeDir(explicit?: string): string {
  const cleanExplicit = (explicit ?? "").trim();
  if (cleanExplicit) {
    return path.resolve(cleanExplicit);
  }
  const fromEnv = (process.env.LORDOFAGENT_RUNTIME_DIR ?? "").trim();
  if (fromEnv) {
    return path.resolve(fromEnv);
  }
  return getExtensionPlatform().defaultRuntimeDir();
}

/**
 * Resolve core/hub.py safely without ever executing Python code from workspace folders.
 * Precedence:
 *   1. Explicit user setting (`lordOfAgent.coreHubPath`) if non-empty and exists
 *   2. Explicit env var (`LORDOFAGENT_CORE_HUB_PATH`) if non-empty and exists
 *   3. Deployed versioned runtime shim (`<runtimeDir>/core/hub.py`) iff `<runtimeDir>/core/hub.py` exists
 *      AND (`<runtimeDir>/current.json` exists OR `<runtimeDir>/versions` exists as a directory)
 *   4. Extension-owned bundled runtime (`<extensionPath>/runtime/core/hub.py`)
 *   5. Development sibling (`<extensionPath>/../core/hub.py`) only outside installed extensions
 */
export function resolveCoreHubPath(
  explicit?: string,
  extensionPath?: string,
  deployedRuntimeDir?: string
): string {
  const cleanExplicit = (explicit ?? "").trim();
  if (cleanExplicit) {
    const resolvedExplicit = path.resolve(cleanExplicit);
    if (fs.existsSync(resolvedExplicit)) {
      return resolvedExplicit;
    }
  }
  const fromEnv = (process.env.LORDOFAGENT_CORE_HUB_PATH ?? "").trim();
  if (fromEnv) {
    const resolvedEnv = path.resolve(fromEnv);
    if (fs.existsSync(resolvedEnv)) {
      return resolvedEnv;
    }
  }
  const runtimeDir = resolveDeployedRuntimeDir(deployedRuntimeDir);
  const pointerPath = path.join(runtimeDir, "current.json");
  const versionsDir = path.join(runtimeDir, "versions");
  const deployedShimHub = path.join(runtimeDir, "core", "hub.py");
  let hasVersionsDir = false;
  try {
    hasVersionsDir =
      fs.existsSync(versionsDir) && fs.statSync(versionsDir).isDirectory();
  } catch {
    hasVersionsDir = false;
  }
  if (
    fs.existsSync(deployedShimHub) &&
    (fs.existsSync(pointerPath) || hasVersionsDir)
  ) {
    return path.resolve(deployedShimHub);
  }
  if (extensionPath) {
    const bundled = path.resolve(extensionPath, "runtime", "core", "hub.py");
    if (fs.existsSync(bundled)) {
      return bundled;
    }
    if (!isInstalledExtensionPath(extensionPath)) {
      const devSibling = path.resolve(extensionPath, "..", "core", "hub.py");
      if (fs.existsSync(devSibling)) {
        return devSibling;
      }
    }
    return bundled;
  }
  return path.resolve(process.cwd(), "runtime", "core", "hub.py");
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function validateCardsArray(rawCards: unknown): CardRecord[] {
  if (!Array.isArray(rawCards)) {
    throw new Error("Field 'cards' must be a list");
  }
  const seenCardIds = new Set<string>();
  const seenMembers = new Set<string>();
  const validated: CardRecord[] = [];
  for (let idx = 0; idx < rawCards.length; idx++) {
    const raw = rawCards[idx];
    if (!isPlainObject(raw)) {
      throw new Error(`Field 'cards[${idx}]' must be an object`);
    }
    const cardId = raw.card_id;
    if (typeof cardId !== "string" || !cardId.trim()) {
      throw new Error(`Field 'cards[${idx}].card_id' must be a non-empty string`);
    }
    if (seenCardIds.has(cardId)) {
      throw new Error(`Duplicate card_id in 'cards': ${cardId}`);
    }
    seenCardIds.add(cardId);

    if (typeof raw.name !== "string") {
      throw new Error(`Field 'cards[${idx}].name' must be a string`);
    }
    if (typeof raw.note !== "string") {
      throw new Error(`Field 'cards[${idx}].note' must be a string`);
    }
    if (typeof raw.order !== "number" || !Number.isInteger(raw.order)) {
      throw new Error(`Field 'cards[${idx}].order' must be an integer`);
    }
    if (!Array.isArray(raw.members)) {
      throw new Error(`Field 'cards[${idx}].members' must be a list`);
    }
    const members: string[] = [];
    for (let mIdx = 0; mIdx < raw.members.length; mIdx++) {
      const m = raw.members[mIdx];
      if (typeof m !== "string" || !m.trim()) {
        throw new Error(`Field 'cards[${idx}].members[${mIdx}]' must be a non-empty string`);
      }
      if (seenMembers.has(m)) {
        throw new Error(`Member '${m}' appears in multiple card entries`);
      }
      seenMembers.add(m);
      members.push(m);
    }
    if (typeof raw.collapsed !== "boolean") {
      throw new Error(`Field 'cards[${idx}].collapsed' must be a boolean`);
    }
    if (raw.created_at !== undefined && typeof raw.created_at !== "string") {
      throw new Error(`Field 'cards[${idx}].created_at' must be a string`);
    }
    if (raw.updated_at !== undefined && typeof raw.updated_at !== "string") {
      throw new Error(`Field 'cards[${idx}].updated_at' must be a string`);
    }
    validated.push({
      card_id: cardId,
      name: raw.name,
      note: raw.note,
      order: raw.order,
      members,
      collapsed: raw.collapsed,
      created_at: typeof raw.created_at === "string" ? raw.created_at : "",
      updated_at: typeof raw.updated_at === "string" ? raw.updated_at : "",
    });
  }
  return validated;
}

function hasNonIntegerTopLevelSchemaVersion(raw: string): boolean {
  let i = 0;
  if (raw.charCodeAt(0) === 0xfeff) {
    i = 1;
  }
  const n = raw.length;
  while (i < n && /\s/.test(raw[i])) {
    i++;
  }
  if (raw[i] !== "{") {
    return false;
  }
  let depth = 0;
  let expectingKey = false;
  let lastWasFloat = false;
  while (i < n) {
    const ch = raw[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "{") {
      depth++;
      expectingKey = depth === 1;
      i++;
      continue;
    }
    if (ch === "}") {
      depth--;
      expectingKey = false;
      i++;
      if (depth <= 0) {
        break;
      }
      continue;
    }
    if (ch === "[") {
      depth++;
      expectingKey = false;
      i++;
      continue;
    }
    if (ch === "]") {
      depth--;
      expectingKey = false;
      i++;
      continue;
    }
    if (ch === ",") {
      if (depth === 1) {
        expectingKey = true;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      const strStart = i;
      i++;
      while (i < n) {
        if (raw[i] === "\\") {
          i += 2;
        } else if (raw[i] === '"') {
          i++;
          break;
        } else {
          i++;
        }
      }
      if (depth === 1 && expectingKey) {
        expectingKey = false;
        let keyStr = "";
        try {
          keyStr = JSON.parse(raw.slice(strStart, i)) as string;
        } catch {
          keyStr = "";
        }
        if (keyStr === "schema_version") {
          let j = i;
          while (j < n && /\s/.test(raw[j])) {
            j++;
          }
          if (raw[j] === ":") {
            j++;
            while (j < n && /\s/.test(raw[j])) {
              j++;
            }
            if (j < n && (raw[j] === "-" || (raw[j] >= "0" && raw[j] <= "9"))) {
              const numStart = j;
              while (j < n && !/[\s,}\]]/.test(raw[j])) {
                j++;
              }
              const token = raw.slice(numStart, j);
              lastWasFloat = /[.eE]/.test(token);
              i = j;
              continue;
            }
            lastWasFloat = false;
          }
        }
      }
      continue;
    }
    expectingKey = false;
    i++;
  }
  return lastWasFloat;
}

export function readStateSnapshot(stateDir: string): StateSnapshot {
  const statePath = path.join(stateDir, "state.json");
  if (!fs.existsSync(statePath)) {
    return { exists: false, corrupt: false, state: createDefaultState() };
  }
  const corrupt = (error: string): StateSnapshot => ({
    exists: true,
    corrupt: true,
    state: createDefaultState(),
    error,
  });
  try {
    const rawBuf = fs.readFileSync(statePath);
    recordPerfCounter("stateSnapshotReads", 1);
    recordPerfCounter("stateSnapshotBytes", rawBuf.byteLength);
    const raw = rawBuf.toString("utf8");
    if (hasNonIntegerTopLevelSchemaVersion(raw)) {
      return corrupt("Invalid state schema_version: float is not allowed");
    }
    const parsed = JSON.parse(raw) as Partial<HubState> | null;
    if (
      !isPlainObject(parsed) ||
      typeof parsed.schema_version !== "number" ||
      !Number.isInteger(parsed.schema_version) ||
      (parsed.schema_version !== 1 && parsed.schema_version !== 2)
    ) {
      return corrupt("Invalid state schema_version or root object");
    }

    const dictFields: Array<keyof HubState> = [
      "terminals",
      "sessions",
      "batches",
      "pending_receipts",
      "ledger",
      "last_source_by_target",
      "tasks",
      "works",
    ];
    for (const df of dictFields) {
      const val = (parsed as Record<string, unknown>)[df];
      if (val !== undefined && !isPlainObject(val)) {
        return corrupt(`Field '${df}' must be an object`);
      }
    }
    if (parsed.paused !== undefined && typeof parsed.paused !== "boolean") {
      return corrupt("Field 'paused' must be a boolean");
    }
    if (parsed.history !== undefined && !Array.isArray(parsed.history)) {
      return corrupt("Field 'history' must be a list");
    }
    if (
      parsed.owner_events !== undefined &&
      !Array.isArray(parsed.owner_events)
    ) {
      return corrupt("Field 'owner_events' must be a list");
    }

    const cards =
      parsed.cards !== undefined ? validateCardsArray(parsed.cards) : [];

    const unreadTaskIds: string[] = [];
    if (parsed.unread_task_ids !== undefined) {
      if (!Array.isArray(parsed.unread_task_ids)) {
        return corrupt("Field 'unread_task_ids' must be a list");
      }
      const seenUnread = new Set<string>();
      for (let idx = 0; idx < parsed.unread_task_ids.length; idx++) {
        const tid = parsed.unread_task_ids[idx];
        if (typeof tid !== "string" || !tid.trim()) {
          return corrupt(
            `Field 'unread_task_ids[${idx}]' must be a non-empty string`
          );
        }
        if (!seenUnread.has(tid)) {
          seenUnread.add(tid);
          unreadTaskIds.push(tid);
        }
      }
    }

    const flashEvents: NonNullable<HubState["flash_events"]> = {};
    if (parsed.flash_events !== undefined) {
      if (!isPlainObject(parsed.flash_events)) {
        return corrupt("Field 'flash_events' must be an object");
      }
      for (const [ek, ev] of Object.entries(parsed.flash_events)) {
        if (typeof ek !== "string" || !ek.trim()) {
          return corrupt("Field 'flash_events' keys must be non-empty strings");
        }
        if (typeof ev === "string") {
          flashEvents[ek] = { claimed_at: ev, monitor_flashed: false };
        } else if (isPlainObject(ev)) {
          flashEvents[ek] = {
            ...(typeof ev.claimed_at === "string"
              ? { claimed_at: ev.claimed_at }
              : {}),
            ...(typeof ev.monitor_flashed === "boolean"
              ? { monitor_flashed: ev.monitor_flashed }
              : {}),
          };
        } else {
          return corrupt(
            `Field 'flash_events[${ek}]' must be an object or string`
          );
        }
      }
    }

    for (const containerField of ["batches", "pending_receipts"] as const) {
      const container = (parsed as Record<string, unknown>)[containerField];
      if (!isPlainObject(container)) {
        continue;
      }
      for (const [key, batch] of Object.entries(container)) {
        if (!isPlainObject(batch)) {
          return corrupt(`Field '${containerField}[${key}]' must be an object`);
        }
        if (typeof batch.batch_id !== "string" || !batch.batch_id.trim()) {
          return corrupt(
            `Field '${containerField}[${key}].batch_id' must be a non-empty string`
          );
        }
        if (typeof batch.target_key !== "string" || !batch.target_key.trim()) {
          return corrupt(
            `Field '${containerField}[${key}].target_key' must be a non-empty string`
          );
        }
        if (typeof batch.status !== "string" || !batch.status.trim()) {
          return corrupt(
            `Field '${containerField}[${key}].status' must be a non-empty string`
          );
        }
        if (!Array.isArray(batch.items)) {
          return corrupt(`Field '${containerField}[${key}].items' must be a list`);
        }
        if (batch.items.length > 0 && !isPlainObject(batch.combined_budget)) {
          return corrupt(
            `Field '${containerField}[${key}].combined_budget' must be an object`
          );
        }
        for (let idx = 0; idx < batch.items.length; idx++) {
          const it = batch.items[idx];
          if (!isPlainObject(it)) {
            return corrupt(
              `Field '${containerField}[${key}].items[${idx}]' must be an object`
            );
          }
          if (typeof it.item_id !== "string" || !it.item_id.trim()) {
            return corrupt(
              `Field '${containerField}[${key}].items[${idx}].item_id' must be a non-empty string`
            );
          }
          if (typeof it.source_key !== "string" || !it.source_key.trim()) {
            return corrupt(
              `Field '${containerField}[${key}].items[${idx}].source_key' must be a non-empty string`
            );
          }
          if (typeof it.mode !== "string" || !it.mode.trim()) {
            return corrupt(
              `Field '${containerField}[${key}].items[${idx}].mode' must be a non-empty string`
            );
          }
          if (
            !Array.isArray(it.turns) ||
            it.turns.length === 0 ||
            !it.turns.every(
              (t) => typeof t === "number" && Number.isInteger(t) && t >= 1
            )
          ) {
            return corrupt(
              `Field '${containerField}[${key}].items[${idx}].turns' must be a non-empty array of positive integers`
            );
          }
          if (
            it.rendered_text !== undefined &&
            typeof it.rendered_text !== "string"
          ) {
            return corrupt(
              `Field '${containerField}[${key}].items[${idx}].rendered_text' must be a string`
            );
          }
        }
      }
    }

    return {
      exists: true,
      corrupt: false,
      state: {
        schema_version: 2,
        paused: Boolean(parsed.paused),
        updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : "",
        terminals: isPlainObject(parsed.terminals)
          ? (parsed.terminals as HubState["terminals"])
          : {},
        sessions: isPlainObject(parsed.sessions)
          ? (parsed.sessions as HubState["sessions"])
          : {},
        cards,
        batches: isPlainObject(parsed.batches)
          ? (parsed.batches as HubState["batches"])
          : {},
        pending_receipts: isPlainObject(parsed.pending_receipts)
          ? (parsed.pending_receipts as HubState["pending_receipts"])
          : {},
        ledger: isPlainObject(parsed.ledger)
          ? (parsed.ledger as HubState["ledger"])
          : {},
        history: Array.isArray(parsed.history) ? parsed.history : [],
        last_source_by_target: isPlainObject(parsed.last_source_by_target)
          ? (parsed.last_source_by_target as HubState["last_source_by_target"])
          : {},
        tasks: isPlainObject(parsed.tasks)
          ? (parsed.tasks as HubState["tasks"])
          : {},
        works: isPlainObject(parsed.works)
          ? (parsed.works as HubState["works"])
          : {},
        roundtables: isPlainObject(parsed.roundtables)
          ? (parsed.roundtables as HubState["roundtables"])
          : {},
        owner_events: Array.isArray(parsed.owner_events)
          ? (parsed.owner_events as OwnerEventRecord[])
          : [],
        unread_task_ids: unreadTaskIds,
        flash_events: flashEvents,
      },
    };
  } catch (err) {
    return {
      exists: true,
      corrupt: true,
      state: createDefaultState(),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

interface CodexHookTrustBlock {
  normalizedHeaderKey: string;
  eventNorm?: string;
  posKey?: string;
  fields: Record<string, string | boolean>;
}

function unescapeTomlBasicString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "\\" || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[++i];
    if (next === "\\") {
      out += "\\";
    } else if (next === '"') {
      out += '"';
    } else if (next === "n") {
      out += "\n";
    } else if (next === "r") {
      out += "\r";
    } else if (next === "t") {
      out += "\t";
    } else {
      out += next;
    }
  }
  return out;
}

function stripTomlComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
    } else if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
    } else {
      if (ch === '"') {
        inDouble = true;
      } else if (ch === "'") {
        inSingle = true;
      } else if (ch === "#") {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function parseTomlScalar(rawVal: string): string | boolean | null {
  const s = rawVal.trim();
  if (!s) {
    return null;
  }
  if (s === "true") {
    return true;
  }
  if (s === "false") {
    return false;
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return unescapeTomlBasicString(s.slice(1, -1));
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  return s;
}

function normalizeFsPath(p: string): string {
  return path.resolve(p).replace(/\\/g, "/").toLowerCase();
}

function normalizeTrustTargetKey(rawKey: string): string {
  const cleaned = rawKey
    .trim()
    .replace(/(?:#hooks\[\d+\])?:[a-z0-9_]+:\d+:\d+$/i, "");
  if (/^(?:[a-zA-Z]:[\\/]|\\\\|\/)/.test(cleaned)) {
    return normalizeFsPath(cleaned);
  }
  return cleaned.replace(/\\/g, "/").toLowerCase();
}

function parseTomlHooksStateHeaderKey(trimmedLine: string): string | null {
  if (!trimmedLine.startsWith("[") || !trimmedLine.endsWith("]") || trimmedLine.startsWith("[[")) {
    return null;
  }
  const inner = trimmedLine.slice(1, -1).trim();
  if (!/^hooks\.state\./i.test(inner)) {
    return null;
  }
  const rawSub = inner.slice("hooks.state.".length).trim();
  if (!rawSub) {
    return null;
  }
  if (rawSub.startsWith('"') && rawSub.endsWith('"') && rawSub.length >= 2) {
    return unescapeTomlBasicString(rawSub.slice(1, -1));
  }
  if (rawSub.startsWith("'") && rawSub.endsWith("'") && rawSub.length >= 2) {
    return rawSub.slice(1, -1);
  }
  return rawSub;
}

function parseTrustHeaderTarget(rawKey: string): {
  normalizedHeaderKey: string;
  eventNorm?: string;
  posKey?: string;
} {
  const trimmed = rawKey.trim();
  const suffixMatch = trimmed.match(
    /^(.*?)(?:#hooks\[\d+\])?:([a-z0-9_]+):(\d+):(\d+)$/i
  );
  if (suffixMatch) {
    return {
      normalizedHeaderKey: normalizeTrustTargetKey(suffixMatch[1]),
      eventNorm: suffixMatch[2].toLowerCase().replace(/_/g, ""),
      posKey: `${suffixMatch[3]}:${suffixMatch[4]}`,
    };
  }
  return {
    normalizedHeaderKey: normalizeTrustTargetKey(trimmed),
  };
}

function parseHookTrustBlocks(configText: string): CodexHookTrustBlock[] {
  const blocks: CodexHookTrustBlock[] = [];
  const lines = configText.split(/\r?\n/);
  let current: CodexHookTrustBlock | null = null;
  for (const rawLine of lines) {
    const trimmed = stripTomlComment(rawLine).trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      if (current !== null) {
        blocks.push(current);
        current = null;
      }
      const subKey = parseTomlHooksStateHeaderKey(trimmed);
      if (subKey !== null) {
        const parsedHeader = parseTrustHeaderTarget(subKey);
        current = {
          normalizedHeaderKey: parsedHeader.normalizedHeaderKey,
          eventNorm: parsedHeader.eventNorm,
          posKey: parsedHeader.posKey,
          fields: {},
        };
      }
    } else if (current !== null) {
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx > 0) {
        const key = trimmed
          .slice(0, eqIdx)
          .trim()
          .replace(/^['"]|['"]$/g, "")
          .toLowerCase();
        const val = parseTomlScalar(trimmed.slice(eqIdx + 1));
        if (key && val !== null) {
          current.fields[key] = val;
        }
      }
    }
  }
  if (current !== null) {
    blocks.push(current);
  }
  return blocks;
}

function extractCodexScriptPathsFromCommand(cmd: string): string[] {
  const found: string[] = [];
  const singleQuoteRe = /'((?:[^']|'')*codex_hook\.py)'/gi;
  let m: RegExpExecArray | null;
  while ((m = singleQuoteRe.exec(cmd)) !== null) {
    found.push(m[1].replace(/''/g, "'"));
  }
  const doubleQuoteRe = /"([^"]*codex_hook\.py)"/gi;
  while ((m = doubleQuoteRe.exec(cmd)) !== null) {
    found.push(m[1]);
  }
  const bareRe = /(?:^|\s)([^\s'"]*codex_hook\.py)(?=\s|$)/gi;
  while ((m = bareRe.exec(cmd)) !== null) {
    found.push(m[1]);
  }
  return found;
}

function inspectCodexHooksJson(
  hooksJsonPath: string,
  normExpectedScript: string | null
): {
  hubCommands: Set<string>;
  hubScriptPaths: Set<string>;
  indexedHubPositions: Set<string>;
  hasAnyCommand: boolean;
} {
  const hubCommands = new Set<string>();
  const hubScriptPaths = new Set<string>();
  const indexedHubPositions = new Set<string>();
  let hasAnyCommand = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(hooksJsonPath, "utf8")) as {
      hooks?: Record<string, unknown>;
    } | null;
    const hooksObj = parsed && typeof parsed === "object" ? parsed.hooks : undefined;
    if (hooksObj && typeof hooksObj === "object") {
      for (const entries of Object.values(hooksObj)) {
        if (!Array.isArray(entries)) {
          continue;
        }
        for (const group of entries) {
          if (!group || typeof group !== "object") {
            continue;
          }
          const grpObj = group as { command?: unknown; hooks?: unknown };
          if (typeof grpObj.command === "string" && grpObj.command.trim()) {
            hasAnyCommand = true;
          }
          if (Array.isArray(grpObj.hooks)) {
            for (const h of grpObj.hooks) {
              if (
                h &&
                typeof h === "object" &&
                typeof (h as { command?: unknown }).command === "string" &&
                ((h as { command?: string }).command ?? "").trim()
              ) {
                hasAnyCommand = true;
              }
            }
          }
        }
      }

      const upsEntries = hooksObj.UserPromptSubmit;
      if (Array.isArray(upsEntries)) {
        const recordIfMatching = (cmd: string, groupIdx: number, hookIdx: number) => {
          const scriptPaths = extractCodexScriptPathsFromCommand(cmd).map(
            normalizeFsPath
          );
          const matchesExpected = normExpectedScript
            ? scriptPaths.includes(normExpectedScript)
            : scriptPaths.length > 0;
          if (!matchesExpected) {
            return;
          }
          hubCommands.add(cmd);
          indexedHubPositions.add(`${groupIdx}:${hookIdx}`);
          for (const sp of scriptPaths) {
            hubScriptPaths.add(sp);
          }
        };

        for (let groupIdx = 0; groupIdx < upsEntries.length; groupIdx++) {
          const group = upsEntries[groupIdx];
          if (!group || typeof group !== "object") {
            continue;
          }
          const grpObj = group as { command?: unknown; hooks?: unknown };
          if (typeof grpObj.command === "string" && grpObj.command.trim()) {
            recordIfMatching(grpObj.command.trim(), groupIdx, 0);
          }
          if (Array.isArray(grpObj.hooks)) {
            for (let hookIdx = 0; hookIdx < grpObj.hooks.length; hookIdx++) {
              const h = grpObj.hooks[hookIdx];
              if (h && typeof h === "object") {
                const cmdVal = (h as { command?: unknown }).command;
                if (typeof cmdVal === "string" && cmdVal.trim()) {
                  recordIfMatching(cmdVal.trim(), groupIdx, hookIdx);
                }
              }
            }
          }
        }
      }
    }
  } catch {
    // Unparseable hooks.json leaves commands empty so strict matching fails safe to untrusted.
  }
  return { hubCommands, hubScriptPaths, indexedHubPositions, hasAnyCommand };
}

function isTrustBlockPositive(fields: Record<string, string | boolean>): boolean {
  if (fields.enabled === false || fields.trusted === false) {
    return false;
  }
  if (typeof fields.status === "string") {
    return fields.status.trim().toLowerCase() === "trusted";
  }
  // Codex 0.179 records an approved hook as `trusted_hash = "sha256:<hex>"` at the hook's exact
  // position (the hub command points at a stable runtime shim, so deploys do not stale it).
  if (
    typeof fields.trusted_hash === "string" &&
    /^(sha256:)?[0-9a-f]{64}$/i.test(fields.trusted_hash.trim())
  ) {
    return true;
  }
  return fields.trusted === true;
}

function isHooksFileTrusted(
  trustBlocks: ReadonlyArray<CodexHookTrustBlock>,
  hooksJsonPath: string,
  expectedCodexHookPath?: string
): boolean {
  if (!hooksJsonPath || !fs.existsSync(hooksJsonPath) || trustBlocks.length === 0) {
    return false;
  }
  const normHooks = normalizeFsPath(hooksJsonPath);
  const normExpectedScript = expectedCodexHookPath
    ? normalizeFsPath(expectedCodexHookPath)
    : null;
  const { hubCommands, hubScriptPaths, indexedHubPositions, hasAnyCommand } =
    inspectCodexHooksJson(hooksJsonPath, normExpectedScript);

  // Require a matching UserPromptSubmit codex_hook.py entry whenever expected script is set or hooks.json is non-empty.
  if (hubCommands.size === 0) {
    if (normExpectedScript || hasAnyCommand) {
      return false;
    }
  }

  const allowedScriptPaths = new Set<string>();
  if (normExpectedScript) {
    allowedScriptPaths.add(normExpectedScript);
  } else {
    for (const sp of hubScriptPaths) {
      allowedScriptPaths.add(sp);
    }
  }

  for (const blk of trustBlocks) {
    if (!isTrustBlockPositive(blk.fields)) {
      continue;
    }

    // If the trust block explicitly names a command, it MUST match our Hub UserPromptSubmit command/script.
    const cmdField = blk.fields.command;
    if (typeof cmdField === "string") {
      const trimmedCmd = cmdField.trim();
      const cmdMatchesHub =
        hubCommands.has(trimmedCmd) ||
        extractCodexScriptPathsFromCommand(trimmedCmd).some((sp) =>
          allowedScriptPaths.has(normalizeFsPath(sp))
        );
      if (!cmdMatchesHub) {
        continue;
      }
      if (
        blk.eventNorm !== undefined &&
        (blk.eventNorm !== "userpromptsubmit" ||
          !blk.posKey ||
          !indexedHubPositions.has(blk.posKey))
      ) {
        continue;
      }
      return true;
    }

    // Explicit script_path / hook_path must identify our codex_hook.py script specifically.
    let explicitScriptMismatch = false;
    for (const scriptKey of ["script_path", "hook_path"]) {
      const val = blk.fields[scriptKey];
      if (typeof val === "string") {
        if (allowedScriptPaths.has(normalizeTrustTargetKey(val))) {
          return true;
        }
        explicitScriptMismatch = true;
      }
    }
    if (explicitScriptMismatch) {
      continue;
    }

    if (allowedScriptPaths.has(blk.normalizedHeaderKey)) {
      return true;
    }

    let matchesFilePath = blk.normalizedHeaderKey === normHooks;
    for (const fieldKey of ["path", "hooks_path", "file"]) {
      const val = blk.fields[fieldKey];
      if (typeof val === "string") {
        const normVal = normalizeTrustTargetKey(val);
        if (allowedScriptPaths.has(normVal)) {
          return true;
        }
        if (normVal === normHooks) {
          matchesFilePath = true;
        }
      }
    }

    if (matchesFilePath) {
      if (blk.eventNorm !== undefined) {
        if (
          blk.eventNorm === "userpromptsubmit" &&
          blk.posKey !== undefined &&
          indexedHubPositions.has(blk.posKey)
        ) {
          return true;
        }
        continue;
      }
      if (hubCommands.size > 0 || (!normExpectedScript && !hasAnyCommand)) {
        return true;
      }
    }
  }
  return false;
}

function resolveCodexHomeDir(userHomeDir?: string): string {
  if (userHomeDir) {
    return path.join(userHomeDir, ".codex");
  }
  const fromEnv = (process.env.CODEX_HOME ?? "").trim();
  if (fromEnv) {
    if (fromEnv === "~") {
      return os.homedir();
    }
    if (fromEnv.startsWith("~/") || fromEnv.startsWith("~\\")) {
      return path.resolve(os.homedir(), fromEnv.slice(2));
    }
    return path.resolve(fromEnv);
  }
  return path.join(os.homedir(), ".codex");
}

/**
 * Read-only strict check for untrusted Codex hooks. Never modifies ~/.codex/config.toml.
 */
export function checkCodexHookTrust(
  state: HubState,
  options?: {
    userHomeDir?: string;
    workspaceRoots?: readonly string[];
    expectedCodexHookPath?: string;
  }
): Record<string, boolean> {
  const result: Record<string, boolean> = {};
  const userCodexDir = resolveCodexHomeDir(options?.userHomeDir);
  const userHooksPath = path.join(userCodexDir, "hooks.json");
  const userHooksExists = fs.existsSync(userHooksPath);
  const configTomlPath = path.join(userCodexDir, "config.toml");

  let configText = "";
  if (fs.existsSync(configTomlPath)) {
    try {
      configText = fs.readFileSync(configTomlPath, "utf8");
    } catch {
      configText = "";
    }
  }
  const trustBlocks = parseHookTrustBlocks(configText);
  const userHooksTrusted = userHooksExists
    ? isHooksFileTrusted(trustBlocks, userHooksPath, options?.expectedCodexHookPath)
    : false;

  for (const [skey, sess] of Object.entries(state.sessions)) {
    if (!sess || sess.cli !== "codex" || sess.closed) {
      continue;
    }
    if (sess.status === "hook_untrusted") {
      result[skey] = true;
      continue;
    }
    if (!sess.last_event_at) {
      const projectHooksPath = sess.cwd
        ? path.join(sess.cwd, ".codex", "hooks.json")
        : "";
      const projectHooksExists = Boolean(
        projectHooksPath && fs.existsSync(projectHooksPath)
      );
      if (
        projectHooksExists &&
        !isHooksFileTrusted(
          trustBlocks,
          projectHooksPath,
          options?.expectedCodexHookPath
        )
      ) {
        result[skey] = true;
        continue;
      }
      if (userHooksExists && !userHooksTrusted) {
        result[skey] = true;
      }
    }
  }

  const wsRoots = options?.workspaceRoots ?? [];
  for (const [tid, term] of Object.entries(state.terminals)) {
    if (!term || term.closed || term.cli !== "codex" || term.session_key) {
      continue;
    }
    const targetForm = `term:${tid}`;
    let hasUntrustedProjectHooks = false;
    for (const root of wsRoots) {
      const projHooks = path.join(root, ".codex", "hooks.json");
      if (
        fs.existsSync(projHooks) &&
        !isHooksFileTrusted(trustBlocks, projHooks, options?.expectedCodexHookPath)
      ) {
        hasUntrustedProjectHooks = true;
        break;
      }
    }
    if (hasUntrustedProjectHooks || (userHooksExists && !userHooksTrusted)) {
      result[targetForm] = true;
    }
  }

  return result;
}

/**
 * Parse `hub read` plain text (`第 N 轮\n用户：...\n助手：...`) into turn entries.
 */
export function parseReadOutputTurns(text: string): ParsedVisibleTurn[] {
  if (!text.trim()) {
    return [];
  }
  const turns: ParsedVisibleTurn[] = [];
  const blockRe = /^第\s+(\d+)\s+轮\r?\n([\s\S]*?)(?=(?:\r?\n\r?\n第\s+\d+\s+轮\r?\n)|$)/gm;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(text)) !== null) {
    const turnNum = Number(match[1]);
    const body = match[2] ?? "";
    const assistantIdx = body.search(/\r?\n助手：/);
    let userText = "";
    let assistantText = "";
    if (assistantIdx >= 0) {
      userText = body.slice(0, assistantIdx).replace(/^用户：/, "").trim();
      assistantText = body.slice(assistantIdx).replace(/^\r?\n助手：/, "").trim();
    } else {
      userText = body.replace(/^用户：/, "").trim();
    }
    turns.push({
      turn: turnNum,
      userText,
      assistantText,
    });
  }
  return turns;
}

function formatTurnsArg(turns: readonly number[]): string {
  const unique = Array.from(new Set(turns.map((n) => Math.trunc(n)))).sort(
    (a, b) => a - b
  );
  return unique.join(",");
}

function buildEvidenceArgs(evidenceFiles?: readonly EvidenceInput[]): string[] {
  const args: string[] = [];
  for (const ev of evidenceFiles ?? []) {
    const clean = ev.path.trim();
    if (!clean) {
      continue;
    }
    args.push("--evidence-path", clean);
    if (ev.include_content) {
      args.push("--evidence-full", clean);
    }
  }
  return args;
}

function missingExpectedDestError(
  replace?: boolean,
  expectedDestBatchId?: string,
  expectedDestRevision?: number
): HubErrorResult | null {
  if (
    replace === true &&
    (!expectedDestBatchId ||
      !expectedDestBatchId.trim() ||
      expectedDestRevision === undefined)
  ) {
    return {
      ok: false,
      error: "missing_expected_dest",
      message: "替换操作缺少目标批次版本标识，请重新确认",
    };
  }
  return null;
}

const HUB_ATTACHMENT_LINE2_PREFIXES = [
  "[引用资料 · 来自会话 ",
  "[独立审查题目 · 来自会话 ",
];
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;
const AGY_USER_REQUEST_RE = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/;
const CODEX_SYSTEM_PREFIXES = [
  "# AGENTS.md instructions",
  "<environment_context>",
  "<permissions instructions>",
  "<user_instructions>",
  "<collaboration_mode>",
];

interface PromptCacheEntry {
  mtimeMs: number;
  size: number;
  result: LatestUserPromptInfo | null;
}

const LATEST_PROMPT_CACHE = new Map<string, PromptCacheEntry>();
const LATEST_PROMPT_CACHE_MAX = 512;

export function clearLatestUserPromptCache(): void {
  LATEST_PROMPT_CACHE.clear();
  sharedLatestPromptService.clear();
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
  return HUB_ATTACHMENT_LINE2_PREFIXES.some((prefix) => line2.startsWith(prefix));
}

function stripClaudeUserTextBlock(text: string): string {
  const cleaned = text.replace(SYSTEM_REMINDER_RE, "").trim();
  if (!cleaned || isHubAttachmentBlock(cleaned)) {
    return "";
  }
  if (cleaned.toLowerCase().startsWith("<system-reminder>")) {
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

function extractPromptFromRecord(
  cli: CliKind,
  rec: Record<string, unknown>
): { text: string; timestamp: string | null } | null {
  if (cli === "claude") {
    if (rec.type !== "user" || rec.isMeta || rec.isCompactSummary || rec.isSidechain) {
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
              !CODEX_SYSTEM_PREFIXES.some((p) => cleaned.trimStart().startsWith(p))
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
 * Cheaply stat a session's transcript file and return its mtime in ms (or null if missing/unreadable).
 * For agy, prefers sibling transcript_full.jsonl when transcriptPath points to transcript.jsonl.
 */
export function readTranscriptMtimeMs(
  cli: CliKind,
  transcriptPath: string | null | undefined
): number | null {
  if (!transcriptPath || !transcriptPath.trim()) {
    return null;
  }
  const resolvedPath = transcriptPath.trim();
  if (cli === "agy" && path.basename(resolvedPath) === "transcript.jsonl") {
    const fullSibling = path.join(path.dirname(resolvedPath), "transcript_full.jsonl");
    try {
      const fullStat = fs.statSync(fullSibling);
      if (fullStat.isFile()) {
        return Number.isFinite(fullStat.mtimeMs) ? fullStat.mtimeMs : null;
      }
    } catch {
      // Fall back to transcript.jsonl when transcript_full.jsonl is absent or unreadable.
    }
  }
  try {
    const stat = fs.statSync(resolvedPath);
    if (!stat.isFile()) {
      return null;
    }
    return Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : null;
  } catch {
    return null;
  }
}

/**
 * Read-only, mtime/size-cached latest visible user prompt reader for Claude, Codex, and agy.
 * Skips [LOA-REF v1 ...] Hub attachments and system wrappers. Never writes to state.json.
 */
export function readLatestUserPrompt(
  cli: CliKind,
  transcriptPath: string | null | undefined
): LatestUserPromptInfo | null {
  return sharedLatestPromptService.readBoundedSync(cli, transcriptPath);
}

export function validateAccountsResolveResponse(
  raw: unknown,
  expectedCli?: CliKind
): AccountsResolveResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      error: "malformed_accounts_response",
      message: "Account resolver returned a non-object payload.",
    };
  }
  const rec = raw as Record<string, unknown>;
  if (rec.ok !== true) {
    return {
      ok: false,
      error:
        typeof rec.error === "string" && rec.error.trim()
          ? rec.error.trim()
          : "accounts_resolve_failed",
      message:
        typeof rec.message === "string" && rec.message.trim()
          ? rec.message.trim()
          : "Account resolution failed.",
    };
  }
  const accountsRaw = rec.accounts;
  if (!accountsRaw || typeof accountsRaw !== "object" || Array.isArray(accountsRaw)) {
    return {
      ok: false,
      error: "malformed_accounts_response",
      message:
        "Account resolver response is missing a valid 'accounts' map.",
    };
  }
  const validated: Record<string, CliAccountInfo> = {};
  for (const [k, v] of Object.entries(accountsRaw as Record<string, unknown>)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) {
      return {
        ok: false,
        error: "malformed_accounts_response",
        message: `Account entry for '${k}' is not an object.`,
      };
    }
    const entry = v as Record<string, unknown>;
    if (typeof entry.executable_found !== "boolean") {
      return {
        ok: false,
        error: "malformed_accounts_response",
        message: `Account entry for '${k}' is missing boolean 'executable_found'.`,
      };
    }
    if (typeof entry.home !== "string" || !entry.home.trim()) {
      return {
        ok: false,
        error: "malformed_accounts_response",
        message: `Account entry for '${k}' is missing a valid 'home' path.`,
      };
    }
    if (
      entry.executable !== null &&
      entry.executable !== undefined &&
      typeof entry.executable !== "string"
    ) {
      return {
        ok: false,
        error: "malformed_accounts_response",
        message: `Account entry for '${k}' has invalid 'executable' type.`,
      };
    }
    if (
      !entry.env_overrides ||
      typeof entry.env_overrides !== "object" ||
      Array.isArray(entry.env_overrides)
    ) {
      return {
        ok: false,
        error: "malformed_accounts_response",
        message: `Account entry for '${k}' is missing 'env_overrides' object.`,
      };
    }
    validated[k] = entry as unknown as CliAccountInfo;
  }
  if (expectedCli && !Object.prototype.hasOwnProperty.call(validated, expectedCli)) {
    return {
      ok: false,
      error: "malformed_accounts_response",
      message: `Account resolver response did not contain requested CLI '${expectedCli}'.`,
    };
  }
  return {
    ok: true,
    contract_version:
      typeof rec.contract_version === "number" ? rec.contract_version : 1,
    ...(typeof rec.cli === "string" ? { cli: rec.cli as CliKind } : {}),
    accounts: validated,
  };
}

export class HubClient {
  private stateDir: string;
  private configDir?: string;
  private pythonPath: string;
  private pythonResolution: ResolvedPythonCandidate;
  private coreHubPath: string;
  private extensionPath?: string;
  private deployedRuntimeDir?: string;
  private cwd?: string;
  private readonly timeoutMs: number;
  private externalUiAuthServer?: UiAuthServer | null;
  private ownedUiAuthServer: UiAuthServer | null = null;
  private supportsShellPidStartedAt = true;
  private supportsCloseTerminalExpectedIdentity = true;
  private supportsConditionalRegisterTerminal = true;
  private supportsRegisterTerminalInCard = true;
  private coreCapabilitiesNegotiated = false;
  private targetConfigGen = 0;
  private coreHubConfigGen = 0;
  private versionRequestGen = 0;
  private capabilityUpdateGen = 0;
  private latestVersionCall: {
    cfgGen: number;
    reqGen: number;
    promise: Promise<HubVersionResult>;
  } | null = null;
  private inflightCapabilitiesNegotiation: {
    cfgGen: number;
    promise: Promise<boolean>;
  } | null = null;
  private readonly snapshotService: StateSnapshotService;
  private disposed = false;
  private readonly activeChildren = new Set<ChildProcess>();

  constructor(options: HubClientOptions) {
    this.extensionPath = options.extensionPath;
    this.deployedRuntimeDir = options.deployedRuntimeDir;
    this.stateDir = resolveStateDir(options.stateDir);
    this.configDir = options.configDir?.trim()
      ? path.resolve(options.configDir.trim())
      : undefined;
    this.pythonResolution =
      options.pythonResolution ??
      resolvePythonPathDetailed(options.pythonPath, { configDir: this.configDir });
    this.pythonPath = this.pythonResolution.path;
    this.coreHubPath = resolveCoreHubPath(
      options.coreHubPath,
      this.extensionPath,
      this.deployedRuntimeDir
    );
    this.cwd = options.cwd;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.externalUiAuthServer = options.uiAuthServer;
    this.snapshotService = new StateSnapshotService(
      () => this.stateDir,
      () => readStateSnapshot(this.stateDir)
    );
  }

  dispose(): void {
    this.disposed = true;
    for (const child of Array.from(this.activeChildren)) {
      try {
        if (!child.killed) {
          child.kill();
        }
      } catch {
        // Ignore already-exited child process errors.
      }
    }
    this.activeChildren.clear();
    if (this.ownedUiAuthServer) {
      this.ownedUiAuthServer.dispose();
      this.ownedUiAuthServer = null;
    }
  }

  private async mintUiAuthEnv(spec: {
    action: string;
    target: string;
    contentDigest: string;
    destination?: string;
    resources?: unknown;
    operationDigest?: string;
  }): Promise<Record<string, string> | undefined> {
    if (this.externalUiAuthServer === null) {
      return undefined;
    }
    const srv =
      this.externalUiAuthServer ??
      (this.ownedUiAuthServer ??= new UiAuthServer({ unref: true }));
    const grant = await srv.mintToken(spec);
    return {
      [UI_AUTH_URL_ENV]: grant.url,
      [UI_AUTH_TOKEN_ENV]: grant.token,
    };
  }

  getPythonResolution(): ResolvedPythonCandidate {
    return { ...this.pythonResolution };
  }

  checkPythonCompatibility(): PythonCompatibilityInfo {
    return checkPythonCompatibility(
      this.pythonPath,
      undefined,
      this.pythonResolution
    );
  }

  updateConfig(options: Partial<HubClientOptions>): void {
    const prevCoreHubPath = this.coreHubPath;
    const prevStateDir = this.stateDir;
    const prevConfigDir = this.configDir;
    const prevPythonPath = this.pythonPath;
    const prevDeployedRuntimeDir = this.deployedRuntimeDir;
    if (options.extensionPath !== undefined) {
      this.extensionPath = options.extensionPath;
    }
    if (options.deployedRuntimeDir !== undefined) {
      this.deployedRuntimeDir = options.deployedRuntimeDir;
    }
    if (options.stateDir !== undefined) {
      this.stateDir = resolveStateDir(options.stateDir);
    }
    if (options.configDir !== undefined) {
      this.configDir = options.configDir?.trim()
        ? path.resolve(options.configDir.trim())
        : undefined;
    }
    if (options.pythonResolution !== undefined) {
      this.pythonResolution = { ...options.pythonResolution };
      this.pythonPath = this.pythonResolution.path;
    } else if (options.pythonPath !== undefined) {
      this.pythonResolution = resolvePythonPathDetailed(options.pythonPath, {
        configDir: this.configDir,
      });
      this.pythonPath = this.pythonResolution.path;
    }
    if (
      options.coreHubPath !== undefined ||
      options.extensionPath !== undefined ||
      options.deployedRuntimeDir !== undefined
    ) {
      this.coreHubPath = resolveCoreHubPath(
        options.coreHubPath,
        this.extensionPath,
        this.deployedRuntimeDir
      );
      if (this.coreHubPath !== prevCoreHubPath) {
        this.coreHubConfigGen += 1;
        this.versionRequestGen += 1;
        this.capabilityUpdateGen += 1;
        this.coreCapabilitiesNegotiated = false;
        this.latestVersionCall = null;
        this.inflightCapabilitiesNegotiation = null;
        this.supportsShellPidStartedAt = true;
        this.supportsCloseTerminalExpectedIdentity = true;
        this.supportsConditionalRegisterTerminal = true;
        this.supportsRegisterTerminalInCard = true;
      }
    }
    if (options.cwd !== undefined) {
      this.cwd = options.cwd;
    }
    if (options.uiAuthServer !== undefined) {
      this.externalUiAuthServer = options.uiAuthServer;
    }
    if (
      this.coreHubPath !== prevCoreHubPath ||
      this.stateDir !== prevStateDir ||
      this.configDir !== prevConfigDir ||
      this.pythonPath !== prevPythonPath ||
      this.deployedRuntimeDir !== prevDeployedRuntimeDir
    ) {
      this.targetConfigGen += 1;
      this.snapshotService.invalidate();
    }
  }

  getSupportsShellPidStartedAt(): boolean {
    return this.supportsShellPidStartedAt;
  }

  getSupportsCloseTerminalExpectedIdentity(): boolean {
    return this.supportsCloseTerminalExpectedIdentity;
  }

  getSupportsConditionalRegisterTerminal(): boolean {
    return this.supportsConditionalRegisterTerminal;
  }

  getSupportsRegisterTerminalInCard(): boolean {
    return this.supportsRegisterTerminalInCard;
  }

  isCoreCapabilitiesNegotiated(): boolean {
    return this.coreCapabilitiesNegotiated;
  }

  async ensureCapabilitiesNegotiated(): Promise<boolean> {
    if (this.coreCapabilitiesNegotiated) {
      return true;
    }
    if (
      this.inflightCapabilitiesNegotiation &&
      this.inflightCapabilitiesNegotiation.cfgGen === this.coreHubConfigGen
    ) {
      return this.inflightCapabilitiesNegotiation.promise;
    }
    const myCfgGen = this.coreHubConfigGen;
    const promise = (async (): Promise<boolean> => {
      try {
        while (
          !this.coreCapabilitiesNegotiated &&
          myCfgGen === this.coreHubConfigGen
        ) {
          const inflight = this.latestVersionCall;
          if (inflight && inflight.cfgGen === myCfgGen) {
            const seenReqGen = inflight.reqGen;
            await inflight.promise;
            if (
              !this.coreCapabilitiesNegotiated &&
              myCfgGen === this.coreHubConfigGen &&
              this.latestVersionCall &&
              this.latestVersionCall.cfgGen === myCfgGen &&
              this.latestVersionCall.reqGen !== seenReqGen
            ) {
              continue;
            }
            break;
          }
          const reqGenBefore = this.versionRequestGen;
          await this.version();
          if (
            !this.coreCapabilitiesNegotiated &&
            myCfgGen === this.coreHubConfigGen &&
            this.latestVersionCall &&
            this.latestVersionCall.cfgGen === myCfgGen &&
            this.latestVersionCall.reqGen !== reqGenBefore + 1
          ) {
            continue;
          }
          break;
        }
      } catch {
        // Handle version() errors cleanly without throwing.
      }
      return (
        myCfgGen === this.coreHubConfigGen && this.coreCapabilitiesNegotiated
      );
    })().finally(() => {
      if (this.inflightCapabilitiesNegotiation?.promise === promise) {
        this.inflightCapabilitiesNegotiation = null;
      }
    });
    this.inflightCapabilitiesNegotiation = { cfgGen: myCfgGen, promise };
    return promise;
  }

  snapshotTargetConfig(): HubTargetConfigSnapshot {
    return {
      targetConfigGen: this.targetConfigGen,
      coreHubConfigGen: this.coreHubConfigGen,
      stateDir: this.stateDir,
      coreHubPath: this.coreHubPath,
      pythonPath: this.pythonPath,
      cwd: this.cwd,
    };
  }

  matchesTargetConfig(snap: HubTargetConfigSnapshot): boolean {
    return (
      snap.targetConfigGen === this.targetConfigGen &&
      snap.coreHubConfigGen === this.coreHubConfigGen &&
      snap.stateDir === this.stateDir &&
      snap.coreHubPath === this.coreHubPath &&
      snap.pythonPath === this.pythonPath
    );
  }

  getStateDir(): string {
    return this.stateDir;
  }

  getConfigDir(): string | undefined {
    return this.configDir;
  }

  getPythonPath(): string {
    return this.pythonPath;
  }

  getCoreHubPath(): string {
    return this.coreHubPath;
  }

  getDeployedRuntimeDir(): string {
    return resolveDeployedRuntimeDir(this.deployedRuntimeDir);
  }

  resolveExpectedCodexHookPath(): string {
    const hubSibling = path.resolve(
      path.dirname(path.dirname(this.coreHubPath)),
      "hooks",
      "codex_hook.py"
    );
    if (fs.existsSync(hubSibling)) {
      return hubSibling;
    }
    if (this.extensionPath) {
      const bundled = path.resolve(
        this.extensionPath,
        "runtime",
        "hooks",
        "codex_hook.py"
      );
      if (fs.existsSync(bundled)) {
        return bundled;
      }
      if (!isInstalledExtensionPath(this.extensionPath)) {
        const devSibling = path.resolve(
          this.extensionPath,
          "..",
          "hooks",
          "codex_hook.py"
        );
        if (fs.existsSync(devSibling)) {
          return devSibling;
        }
      }
    }
    return hubSibling;
  }

  readSnapshot(): StateSnapshot {
    return this.snapshotService.getSharedSnapshot();
  }

  readFreshSnapshot(): StateSnapshot {
    return this.snapshotService.readFreshSnapshot();
  }

  invalidateSnapshotCache(): void {
    this.snapshotService.invalidate();
  }

  getDerivedIndexes(state?: HubState): StateDerivedIndexes {
    return this.snapshotService.getDerivedIndexes(state);
  }

  getLatestUserPromptCachedOrSchedule(
    cli: CliKind,
    transcriptPath: string | null | undefined,
    onUpdated?: () => void
  ): LatestUserPromptInfo | null {
    return sharedLatestPromptService.getCachedOrSchedule(
      cli,
      transcriptPath,
      onUpdated
    );
  }

  readLatestUserPromptAsync(
    cli: CliKind,
    transcriptPath: string | null | undefined,
    opts?: { capFullText?: number }
  ): Promise<LatestUserPromptInfo | null> {
    return sharedLatestPromptService.readAsync(cli, transcriptPath, opts);
  }

  awaitPendingLatestPromptReads(): Promise<void> {
    return sharedLatestPromptService.awaitInflight();
  }

  private execPythonJson<T>(
    fullArgs: string[],
    opts?: {
      cwd?: string;
      timeoutMs?: number;
      stdinText?: string;
      pythonPath?: string;
      stateDir?: string;
      extraEnv?: Record<string, string>;
    }
  ): Promise<T> {
    const pythonExe = opts?.pythonPath ?? this.pythonPath;
    const targetStateDir = opts?.stateDir ?? this.stateDir;
    const sanitizedEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(sanitizedEnv)) {
      const upper = key.toUpperCase();
      if (
        upper === UI_AUTH_URL_ENV ||
        upper === UI_AUTH_TOKEN_ENV ||
        upper.startsWith("LORDOFAGENT_UI_AUTH_")
      ) {
        delete sanitizedEnv[key];
      }
    }
    if (this.disposed) {
      return Promise.reject(new Error("HubClient has been disposed"));
    }
    return new Promise<T>((resolve, reject) => {
      const child = execFile(
        pythonExe,
        fullArgs,
        {
          cwd: opts?.cwd,
          timeout: opts?.timeoutMs ?? this.timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
          env: {
            ...sanitizedEnv,
            PYTHONUTF8: "1",
            PYTHONIOENCODING: "utf-8",
            LORDOFAGENT_PYTHON: pythonExe,
            LORDOFAGENT_STATE_DIR: targetStateDir,
            ...(this.configDir ? { LORDOFAGENT_CONFIG_DIR: this.configDir } : {}),
            ...(opts?.extraEnv ?? {}),
          },
        },
        (error, stdout, stderr) => {
          this.activeChildren.delete(child);
          const trimmed = (stdout ?? "").trim();
          if (trimmed) {
            try {
              const parsed = JSON.parse(trimmed) as T;
              resolve(parsed);
              return;
            } catch (parseErr) {
              if (!error) {
                reject(
                  new Error(
                    `Failed to parse hub JSON output: ${String(parseErr)} (${trimmed.slice(0, 200)})`
                  )
                );
                return;
              }
            }
          }
          if (error) {
            const msg = stderr?.trim() || error.message;
            reject(new Error(`hub command failed (${fullArgs.join(" ")}): ${msg}`));
            return;
          }
          reject(new Error("hub command returned empty stdout"));
        }
      );
      this.activeChildren.add(child);
      child.once("close", () => {
        this.activeChildren.delete(child);
      });
      child.once("exit", () => {
        this.activeChildren.delete(child);
      });
      if (opts?.stdinText !== undefined && child.stdin) {
        child.stdin.on("error", () => undefined);
        child.stdin.end(opts.stdinText, "utf8");
      }
    });
  }

  private execJsonPinned<T>(
    args: string[],
    pinned: {
      pythonPath: string;
      coreHubPath: string;
      stateDir: string;
      cwd?: string;
    },
    stdinText?: string,
    timeoutMs?: number,
    extraEnv?: Record<string, string>
  ): Promise<T> {
    const fullArgs = [
      "-S",
      pinned.coreHubPath,
      "--state-dir",
      pinned.stateDir,
      "--json",
      ...args,
    ];
    return this.execPythonJson<T>(fullArgs, {
      cwd: pinned.cwd,
      timeoutMs: timeoutMs ?? this.timeoutMs,
      stdinText,
      pythonPath: pinned.pythonPath,
      stateDir: pinned.stateDir,
      extraEnv,
    });
  }

  private execJson<T>(
    args: string[],
    stdinText?: string,
    pinned?: {
      pythonPath: string;
      coreHubPath: string;
      stateDir: string;
      cwd?: string;
    },
    timeoutMs?: number,
    extraEnv?: Record<string, string>,
    stateDirOverride?: string
  ): Promise<T> {
    const basePinned = pinned ?? {
      pythonPath: this.pythonPath,
      coreHubPath: this.coreHubPath,
      stateDir: stateDirOverride ?? this.stateDir,
      cwd: this.cwd,
    };
    recordHubLaunch(args);
    const p = this.execJsonPinned<T>(
      args,
      stateDirOverride
        ? { ...basePinned, stateDir: stateDirOverride }
        : basePinned,
      stdinText,
      timeoutMs,
      extraEnv
    );
    // Invalidate shared snapshot cache after potentially state-mutating commands
    const head = args[0] ?? "";
    if (
      head !== "version" &&
      head !== "status" &&
      head !== "sessions" &&
      head !== "read" &&
      head !== "preview" &&
      head !== "attach-options" &&
      head !== "latest-round" &&
      head !== "proc-info" &&
      head !== "roster" &&
      head !== "doctor"
    ) {
      return p.finally(() => {
        this.snapshotService.invalidate();
      });
    }
    return p;
  }

  /** Advance (`released`) or clear (null) a session's handover marker. */
  handoverState(
    sessionKey: string,
    state: "released" | null
  ): Promise<{ ok: boolean; changed?: boolean }> {
    const args = ["task", "handover-state", "--session-key", sessionKey];
    if (state) {
      args.push("--state", state);
    }
    return this.execJson(args);
  }

  /** Close open terminal records whose shell process is gone (VS Code restart, crash). */
  reapDeadTerminals(): Promise<ReapDeadResult> {
    return this.execJson<ReapDeadResult>(["bind", "reap-dead"]);
  }

  status(): Promise<StatusResult> {
    return this.execJson<StatusResult>(["status"]);
  }

  sessions(opts?: { search?: string; all?: boolean }): Promise<SessionsResult> {
    const args = ["sessions"];
    if (opts?.search?.trim()) {
      args.push(`--search=${opts.search.trim()}`);
    }
    if (opts?.all) {
      args.push("--all");
    }
    return this.execJson<SessionsResult>(args);
  }

  read(
    source: string,
    opts?: {
      turns?: readonly number[];
      full?: boolean;
      maxChars?: number;
      offset?: number;
    }
  ): Promise<ReadResult> {
    const args = ["read", source];
    if (opts?.turns && opts.turns.length > 0) {
      args.push("--turns", formatTurnsArg(opts.turns));
    }
    if (opts?.full) {
      args.push("--full");
    }
    if (opts?.maxChars !== undefined) {
      args.push("--max-chars", String(opts.maxChars));
    }
    if (opts?.offset !== undefined) {
      args.push("--offset", String(opts.offset));
    }
    return this.execJson<ReadResult>(args);
  }

  readStructured(
    source: string,
    opts?: {
      turns?: readonly number[];
      full?: boolean;
      maxChars?: number;
      offset?: number;
    }
  ): Promise<ReadStructuredResult> {
    const args = ["read", source, "--structured"];
    if (opts?.turns && opts.turns.length > 0) {
      args.push("--turns", formatTurnsArg(opts.turns));
    }
    if (opts?.full) {
      args.push("--full");
    }
    if (opts?.maxChars !== undefined) {
      args.push("--max-chars", String(opts.maxChars));
    }
    if (opts?.offset !== undefined) {
      args.push("--offset", String(opts.offset));
    }
    return this.execJson<ReadStructuredResult>(args);
  }

  async procInfo(pids: readonly number[]): Promise<{
    ok: boolean;
    processes?: Record<
      string,
      { pid: number; state: string; alive: boolean; started_at_ms: number | null }
    >;
  }> {
    const clean = Array.from(
      new Set(pids.filter((p) => Number.isInteger(p) && p > 0))
    );
    if (clean.length === 0) {
      return { ok: true, processes: {} };
    }
    try {
      return await this.execJson([
        "proc-info",
        "--pids",
        clean.join(","),
      ]);
    } catch {
      return { ok: false };
    }
  }

  attachOptions(params: {
    source: string;
    target: string;
    mode?: PackingMode;
    modes?: readonly PackingMode[];
    turns?: readonly number[];
    neutralPrompt?: string;
    evidenceFiles?: readonly EvidenceInput[];
  }): Promise<Record<string, unknown>> {
    const args = [
      "attach-options",
      "--source",
      params.source,
      "--target",
      params.target,
      "--mode",
      params.mode ?? "full_qa",
    ];
    if (params.modes && params.modes.length > 0) {
      args.push("--modes", params.modes.join(","));
    }
    if (params.turns && params.turns.length > 0) {
      args.push("--turns", formatTurnsArg(params.turns));
    }
    if (params.neutralPrompt?.trim()) {
      args.push(`--neutral-prompt=${params.neutralPrompt}`);
    }
    args.push(...buildEvidenceArgs(params.evidenceFiles));
    return this.execJson<Record<string, unknown>>(args);
  }

  async preview(params: {
    source: string;
    target: string;
    mode: PackingMode;
    turns: readonly number[];
    neutralPrompt?: string;
    evidenceFiles?: readonly EvidenceInput[];
  }): Promise<PreviewResult> {
    const args = [
      "preview",
      "--source",
      params.source,
      "--target",
      params.target,
      "--mode",
      params.mode,
      "--turns",
      formatTurnsArg(params.turns),
      "--compact",
    ];
    if (params.neutralPrompt?.trim()) {
      args.push(`--neutral-prompt=${params.neutralPrompt}`);
    }
    args.push(...buildEvidenceArgs(params.evidenceFiles));
    const res = await this.execJson<PreviewResult>(args);
    // Hydrate local rendered_text references from the single wire copy inside snapshot
    if (res && res.ok && res.snapshot && typeof res.snapshot.rendered_text === "string") {
      if (typeof res.rendered_text !== "string") {
        (res as { rendered_text: string }).rendered_text = res.snapshot.rendered_text;
      }
      if (res.item && typeof res.item.rendered_text !== "string") {
        (res.item as { rendered_text: string }).rendered_text = res.snapshot.rendered_text;
      }
    }
    return res;
  }

  async latestRound(
    source: string,
    target?: string | null,
    opts?: { includeSnapshot?: boolean }
  ): Promise<LatestCompleteRoundResult> {
    const args = ["latest-round", "--source", source];
    if (target && target.trim()) {
      args.push("--target", target.trim());
    }
    if (opts?.includeSnapshot) {
      args.push("--include-snapshot");
    }
    return this.execJson<LatestCompleteRoundResult>(args);
  }

  async stage(params: {
    source: string;
    target: string;
    mode: PackingMode;
    turns: readonly number[];
    neutralPrompt?: string;
    evidenceFiles?: readonly EvidenceInput[];
    replace?: boolean;
    expectedDestBatchId?: string;
    expectedDestRevision?: number;
    expectedDestEmpty?: boolean;
    expectedSourceTurnFp?: string;
    requireComplete?: boolean;
  }): Promise<StageResult> {
    const guardErr = missingExpectedDestError(
      params.replace,
      params.expectedDestBatchId,
      params.expectedDestRevision
    );
    if (guardErr) {
      return guardErr;
    }
    const normTurns = formatTurnsArg(params.turns);
    const args = [
      "stage",
      "--source",
      params.source,
      "--target",
      params.target,
      "--mode",
      params.mode,
      "--turns",
      normTurns,
    ];
    const effPrompt = params.neutralPrompt?.trim() ? params.neutralPrompt : "";
    if (effPrompt) {
      args.push(`--neutral-prompt=${effPrompt}`);
    }
    args.push(...buildEvidenceArgs(params.evidenceFiles));
    if (params.replace) {
      args.push("--replace");
    }
    if (params.expectedDestBatchId !== undefined && params.expectedDestBatchId !== "") {
      args.push("--expected-dest-batch-id", params.expectedDestBatchId);
    }
    if (params.expectedDestRevision !== undefined) {
      args.push("--expected-dest-revision", String(params.expectedDestRevision));
    }
    if (params.expectedDestEmpty) {
      args.push("--expected-dest-empty");
    }
    if (params.expectedSourceTurnFp && params.expectedSourceTurnFp.trim()) {
      args.push("--expected-source-turn-fp", params.expectedSourceTurnFp.trim());
    }
    if (params.requireComplete) {
      args.push("--require-complete");
    }
    const stageDig = buildStageDigests({
      sourceKey: params.source,
      targetKey: params.target,
      mode: params.mode,
      turns: params.turns,
      neutralPrompt: effPrompt,
      replace: Boolean(params.replace),
      expectedDestBatchId:
        params.expectedDestBatchId !== undefined &&
        params.expectedDestBatchId !== ""
          ? params.expectedDestBatchId
          : null,
      expectedDestRevision: params.expectedDestRevision ?? null,
      expectedDestEmpty: Boolean(params.expectedDestEmpty),
      snapshot: null,
      evidenceFiles: params.evidenceFiles ?? [],
      expectedSourceTurnFp: params.expectedSourceTurnFp ?? null,
      requireCompleteTurns: Boolean(params.requireComplete),
    });
    const authEnv = await this.mintUiAuthEnv({
      action: stageDig.action,
      target: stageDig.target,
      destination: stageDig.destination,
      contentDigest: stageDig.contentDigest,
      resources: stageDig.resources,
    });
    return this.execJson<StageResult>(args, undefined, undefined, undefined, authEnv);
  }

  async stageWithSnapshot(
    params: {
      source: string;
      target: string;
      mode: PackingMode;
      turns: readonly number[];
      neutralPrompt?: string;
      evidenceFiles?: readonly EvidenceInput[];
      replace?: boolean;
      expectedDestBatchId?: string;
      expectedDestRevision?: number;
      expectedDestEmpty?: boolean;
      expectedSourceTurnFp?: string;
      requireComplete?: boolean;
      sourceTranscriptSig?: readonly [number, number] | readonly number[];
    },
    snapshot: PreviewSnapshot
  ): Promise<StageResult> {
    const guardErr = missingExpectedDestError(
      params.replace,
      params.expectedDestBatchId,
      params.expectedDestRevision
    );
    if (guardErr) {
      return guardErr;
    }
    const normTurns = formatTurnsArg(params.turns);
    const args = [
      "stage",
      "--source",
      params.source,
      "--target",
      params.target,
      "--mode",
      params.mode,
      "--turns",
      normTurns,
    ];
    const effPrompt = params.neutralPrompt?.trim() ? params.neutralPrompt : "";
    if (effPrompt) {
      args.push(`--neutral-prompt=${effPrompt}`);
    }
    args.push(...buildEvidenceArgs(params.evidenceFiles));
    if (params.replace) {
      args.push("--replace");
    }
    if (params.expectedDestBatchId) {
      args.push("--expected-dest-batch-id", params.expectedDestBatchId);
    }
    if (params.expectedDestRevision !== undefined) {
      args.push("--expected-dest-revision", String(params.expectedDestRevision));
    }
    if (params.expectedDestEmpty) {
      args.push("--expected-dest-empty");
    }
    if (params.expectedSourceTurnFp && params.expectedSourceTurnFp.trim()) {
      args.push("--expected-source-turn-fp", params.expectedSourceTurnFp.trim());
    }
    if (params.requireComplete) {
      args.push("--require-complete");
    }
    if (
      Array.isArray(params.sourceTranscriptSig) &&
      params.sourceTranscriptSig.length === 2
    ) {
      args.push(
        "--source-transcript-sig",
        `${params.sourceTranscriptSig[0]}:${params.sourceTranscriptSig[1]}`
      );
    }
    args.push("--snapshot-stdin");
    const stageSnapDig = buildStageDigests({
      sourceKey: params.source,
      targetKey: params.target,
      mode: params.mode,
      turns: params.turns,
      neutralPrompt: effPrompt,
      replace: Boolean(params.replace),
      expectedDestBatchId: params.expectedDestBatchId || null,
      expectedDestRevision: params.expectedDestRevision ?? null,
      expectedDestEmpty: Boolean(params.expectedDestEmpty),
      snapshot: snapshot as unknown as Record<string, unknown>,
      evidenceFiles: params.evidenceFiles ?? [],
      expectedSourceTurnFp: params.expectedSourceTurnFp ?? null,
      requireCompleteTurns: Boolean(params.requireComplete),
    });
    const authEnv = await this.mintUiAuthEnv({
      action: stageSnapDig.action,
      target: stageSnapDig.target,
      destination: stageSnapDig.destination,
      contentDigest: stageSnapDig.contentDigest,
      resources: stageSnapDig.resources,
    });
    return this.execJson<StageResult>(
      args,
      JSON.stringify(snapshot),
      undefined,
      undefined,
      authEnv
    );
  }

  unstage(opts: {
    target?: string;
    itemId?: string;
    all?: boolean;
    expectedBatchId?: string;
    expectedRevision?: number;
  }): Promise<UnstageResult> {
    const args = ["unstage"];
    if (opts.target) {
      args.push("--target", opts.target);
    }
    if (opts.itemId) {
      args.push("--item-id", opts.itemId);
    }
    if (opts.all) {
      args.push("--all");
    }
    if (opts.expectedBatchId) {
      args.push("--expected-batch-id", opts.expectedBatchId);
    }
    if (opts.expectedRevision !== undefined) {
      args.push("--expected-revision", String(opts.expectedRevision));
    }
    return this.execJson<UnstageResult>(args);
  }

  batchShow(target?: string): Promise<BatchShowResult> {
    const args = ["batch", "show"];
    if (target) {
      args.push("--target", target);
    }
    return this.execJson<BatchShowResult>(args);
  }

  batchShowById(batchId: string): Promise<BatchShowResult> {
    return this.execJson<BatchShowResult>([
      "batch",
      "show",
      "--batch-id",
      batchId,
    ]);
  }

  async batchRetarget(
    fromTarget: string,
    toTarget: string,
    replaceOrOpts:
      | boolean
      | {
          replace?: boolean;
          expectedDestBatchId?: string;
          expectedDestRevision?: number;
        } = false,
    extraOpts?: {
      expectedDestBatchId?: string;
      expectedDestRevision?: number;
    }
  ): Promise<RetargetResult> {
    const replace =
      typeof replaceOrOpts === "boolean"
        ? replaceOrOpts
        : Boolean(replaceOrOpts?.replace);
    const destBatchId =
      typeof replaceOrOpts === "object"
        ? replaceOrOpts?.expectedDestBatchId
        : extraOpts?.expectedDestBatchId;
    const destRevision =
      typeof replaceOrOpts === "object"
        ? replaceOrOpts?.expectedDestRevision
        : extraOpts?.expectedDestRevision;
    const guardErr = missingExpectedDestError(
      replace,
      destBatchId,
      destRevision
    );
    if (guardErr) {
      return guardErr;
    }
    const args = ["batch", "retarget", "--from", fromTarget, "--to", toTarget];
    if (replace) {
      args.push("--replace");
    }
    if (destBatchId) {
      args.push("--expected-dest-batch-id", destBatchId);
    }
    if (destRevision !== undefined) {
      args.push("--expected-dest-revision", String(destRevision));
    }
    const authEnv = await this.mintUiAuthEnv({
      action: "batch_retarget",
      target: toTarget,
      destination: toTarget,
      contentDigest: computeContentDigest(
        `${fromTarget}->${toTarget}|${replace ? "true" : "false"}`
      ),
      resources: {
        old_target_key: fromTarget,
        new_target_key: toTarget,
        replace,
        expected_dest_batch_id: destBatchId ?? null,
        expected_dest_revision: destRevision ?? null,
      },
    });
    return this.execJson<RetargetResult>(args, undefined, undefined, undefined, authEnv);
  }

  async batchReconfirm(
    targetKey: string,
    opts?: {
      expectedBatchId?: string;
      expectedRevision?: number;
    }
  ): Promise<BatchReconfirmResult> {
    const args = ["batch", "reconfirm", "--target", targetKey];
    if (opts?.expectedBatchId) {
      args.push("--expected-batch-id", opts.expectedBatchId);
    }
    if (opts?.expectedRevision !== undefined) {
      args.push("--expected-revision", String(opts.expectedRevision));
    }
    const authEnv = await this.mintUiAuthEnv({
      action: "batch_reconfirm",
      target: targetKey,
      destination: targetKey,
      contentDigest: computeContentDigest(
        `reconfirm|${targetKey}|${opts?.expectedBatchId ?? ""}|${
          opts?.expectedRevision !== undefined ? String(opts.expectedRevision) : ""
        }`
      ),
      resources: {
        target_key: targetKey,
        expected_batch_id: opts?.expectedBatchId ?? null,
        expected_revision: opts?.expectedRevision ?? null,
      },
    });
    return this.execJson<BatchReconfirmResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  batchVerify(
    target: string,
    markMissingUnconfirmed = false
  ): Promise<VerifyResult> {
    const args = ["batch", "verify", "--target", target];
    if (markMissingUnconfirmed) {
      args.push("--mark-missing-unconfirmed");
    }
    return this.execJson<VerifyResult>(args);
  }

  batchVerifyById(
    batchId: string,
    markMissingUnconfirmed = false
  ): Promise<VerifyResult> {
    const args = ["batch", "verify", "--batch-id", batchId];
    if (markMissingUnconfirmed) {
      args.push("--mark-missing-unconfirmed");
    }
    return this.execJson<VerifyResult>(args);
  }

  batchCopy(target: string): Promise<BatchCopyResult> {
    return this.execJson<BatchCopyResult>(["batch", "copy", "--target", target]);
  }

  batchCopyById(batchId: string): Promise<BatchCopyResult> {
    return this.execJson<BatchCopyResult>([
      "batch",
      "copy",
      "--batch-id",
      batchId,
    ]);
  }

  batchDismissReceipt(batchId: string): Promise<DismissReceiptResult> {
    return this.execJson<DismissReceiptResult>([
      "batch",
      "dismiss-receipt",
      "--batch-id",
      batchId,
    ]);
  }

  async batchEditItem(
    params: {
      expectedBatchId: string;
      itemId: string;
      oldTarget: string;
      newTarget?: string;
      source: string;
      mode: PackingMode;
      turns: readonly number[];
      neutralPrompt?: string;
      evidenceFiles?: readonly EvidenceInput[];
      replace?: boolean;
      expectedDestBatchId?: string;
      expectedDestRevision?: number;
    },
    snapshot?: PreviewSnapshot
  ): Promise<BatchEditItemResult> {
    const guardErr = missingExpectedDestError(
      params.replace,
      params.expectedDestBatchId,
      params.expectedDestRevision
    );
    if (guardErr) {
      return guardErr;
    }
    const args = [
      "batch",
      "edit-item",
      "--expected-batch-id",
      params.expectedBatchId,
      "--item-id",
      params.itemId,
      "--from",
      params.oldTarget,
    ];
    if (params.newTarget) {
      args.push("--to", params.newTarget);
    }
    const normTurns = formatTurnsArg(params.turns);
    args.push(
      "--source",
      params.source,
      "--mode",
      params.mode,
      "--turns",
      normTurns
    );
    const effPrompt = params.neutralPrompt?.trim() ? params.neutralPrompt : "";
    if (effPrompt) {
      args.push(`--neutral-prompt=${effPrompt}`);
    }
    args.push(...buildEvidenceArgs(params.evidenceFiles));
    if (params.replace) {
      args.push("--replace");
    }
    if (params.expectedDestBatchId) {
      args.push("--expected-dest-batch-id", params.expectedDestBatchId);
    }
    if (params.expectedDestRevision !== undefined) {
      args.push("--expected-dest-revision", String(params.expectedDestRevision));
    }
    const editDig = buildBatchEditDigests({
      expectedBatchId: params.expectedBatchId,
      itemId: params.itemId,
      oldTargetKey: params.oldTarget,
      newTargetKey: params.newTarget ?? null,
      sourceKey: params.source,
      mode: params.mode,
      turns: params.turns,
      neutralPrompt: effPrompt,
      replace: Boolean(params.replace),
      expectedDestBatchId:
        params.expectedDestBatchId !== undefined &&
        params.expectedDestBatchId !== ""
          ? params.expectedDestBatchId
          : null,
      expectedDestRevision: params.expectedDestRevision ?? null,
      expectedDestEmpty: false,
      snapshot: snapshot ? (snapshot as unknown as Record<string, unknown>) : null,
      evidenceFiles: params.evidenceFiles ?? [],
    });
    const authEnv = await this.mintUiAuthEnv({
      action: editDig.action,
      target: editDig.target,
      destination: editDig.destination,
      contentDigest: editDig.contentDigest,
      resources: editDig.resources,
    });
    if (snapshot) {
      args.push("--snapshot-stdin");
      return this.execJson<BatchEditItemResult>(
        args,
        JSON.stringify(snapshot),
        undefined,
        undefined,
        authEnv
      );
    }
    return this.execJson<BatchEditItemResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  batchReconcile(
    graceSeconds = 300,
    markMissingUnconfirmed = true
  ): Promise<BatchReconcileResult> {
    const args = [
      "batch",
      "reconcile",
      "--grace-seconds",
      String(graceSeconds),
    ];
    if (!markMissingUnconfirmed) {
      args.push("--no-mark-unconfirmed");
    }
    return this.execJson<BatchReconcileResult>(args);
  }

  readLatestUserPrompt(
    cli: CliKind,
    transcriptPath: string | null | undefined
  ): LatestUserPromptInfo | null {
    return readLatestUserPrompt(cli, transcriptPath);
  }

  readTranscriptMtimeMs(
    cli: CliKind,
    transcriptPath: string | null | undefined
  ): number | null {
    return readTranscriptMtimeMs(cli, transcriptPath);
  }

  private buildLegacyUnsafeSyncSkip(
    termId: string,
    reason = "legacy_core_lacks_conditional_register"
  ): RegisterTerminalResult {
    return {
      ok: true,
      term_id: termId,
      updated: false,
      skipped_legacy_unsafe_sync: true,
      reason,
    };
  }

  async registerTerminal(
    params: RegisterTerminalParams
  ): Promise<RegisterTerminalResult> {
    const canIncludeStartedAt =
      typeof params.shellPidStartedAtMs === "number" &&
      Number.isFinite(params.shellPidStartedAtMs) &&
      params.shellPidStartedAtMs >= 0 &&
      Number.isSafeInteger(Math.trunc(params.shellPidStartedAtMs));
    const hasExpectedCurrentShellPid =
      typeof params.expectedCurrentShellPid === "number" &&
      Number.isInteger(params.expectedCurrentShellPid);
    if (
      params.expectedCurrentShellPid !== undefined &&
      !hasExpectedCurrentShellPid
    ) {
      throw new Error("Invalid expectedCurrentShellPid in registerTerminal");
    }
    const hasExpectedCurrentStartedAt =
      typeof params.expectedCurrentShellPidStartedAtMs === "number" &&
      Number.isFinite(params.expectedCurrentShellPidStartedAtMs) &&
      params.expectedCurrentShellPidStartedAtMs >= 0 &&
      Number.isSafeInteger(
        Math.trunc(params.expectedCurrentShellPidStartedAtMs)
      );
    if (
      params.expectedCurrentShellPidStartedAtMs !== undefined &&
      !hasExpectedCurrentStartedAt
    ) {
      throw new Error(
        "Invalid expectedCurrentShellPidStartedAtMs in registerTerminal"
      );
    }
    const hasCasGuard = Boolean(
      params.onlyIfAbsent ||
        params.requireExistingOpen ||
        params.expectedCurrentShellPid !== undefined ||
        params.allowEmptyCurrentShellPid ||
        params.expectEmptyCurrentShellPidStartedAt ||
        hasExpectedCurrentStartedAt
    );
    const buildArgs = (includeStartedAt: boolean): string[] => {
      const args = ["bind", "register-terminal", "--term-id", params.termId];
      if (params.cli) {
        args.push("--cli", params.cli);
      }
      if (params.label) {
        args.push(`--label=${params.label}`);
      }
      args.push(
        params.createdByHub === false ? "--self-opened" : "--created-by-hub"
      );
      if (params.shellPid !== undefined) {
        args.push("--shell-pid", String(params.shellPid));
      }
      if (includeStartedAt && canIncludeStartedAt) {
        args.push(
          "--shell-pid-started-at-ms",
          String(Math.trunc(params.shellPidStartedAtMs!))
        );
      }
      if (params.cliPid !== undefined) {
        args.push("--cli-pid", String(params.cliPid));
      }
      if (params.expectedSessionKey) {
        args.push("--expected-session-key", params.expectedSessionKey);
      }
      if (params.onlyIfAbsent) {
        args.push("--only-if-absent");
      }
      if (params.requireExistingOpen) {
        args.push("--require-existing-open");
      }
      if (hasExpectedCurrentShellPid) {
        args.push(
          "--expected-current-shell-pid",
          String(params.expectedCurrentShellPid)
        );
      }
      if (params.allowEmptyCurrentShellPid) {
        args.push("--allow-empty-current-shell-pid");
      }
      if (params.expectEmptyCurrentShellPidStartedAt) {
        args.push("--expect-empty-current-shell-pid-started-at");
      }
      if (hasExpectedCurrentStartedAt) {
        args.push(
          "--expected-current-shell-pid-started-at-ms",
          String(Math.trunc(params.expectedCurrentShellPidStartedAtMs!))
        );
      }
      if (params.backend) {
        args.push("--backend", params.backend);
      }
      if (params.launchId) {
        args.push(`--launch-id=${params.launchId}`);
      }
      if (
        typeof params.wrapperPid === "number" &&
        Number.isInteger(params.wrapperPid) &&
        params.wrapperPid > 0
      ) {
        args.push("--wrapper-pid", String(params.wrapperPid));
      }
      if (
        typeof params.wrapperStartedAtMs === "number" &&
        Number.isFinite(params.wrapperStartedAtMs) &&
        params.wrapperStartedAtMs >= 0
      ) {
        args.push(
          "--wrapper-started-at-ms",
          String(Math.trunc(params.wrapperStartedAtMs))
        );
      }
      if (
        typeof params.cliPidStartedAtMs === "number" &&
        Number.isFinite(params.cliPidStartedAtMs) &&
        params.cliPidStartedAtMs >= 0
      ) {
        args.push(
          "--cli-pid-started-at-ms",
          String(Math.trunc(params.cliPidStartedAtMs))
        );
      }
      if (params.wtWindowName) {
        args.push(`--wt-window-name=${params.wtWindowName}`);
      }
      if (params.wtTabTitle) {
        args.push(`--wt-tab-title=${params.wtTabTitle}`);
      }
      return args;
    };

    if (
      params.expectedTargetConfig &&
      !this.matchesTargetConfig(params.expectedTargetConfig)
    ) {
      throw new Error(
        "Aborted register-terminal because HubClient target configuration changed"
      );
    }

    const myTargetGen = params.expectedTargetConfig
      ? params.expectedTargetConfig.targetConfigGen
      : this.targetConfigGen;
    const myCoreGen = params.expectedTargetConfig
      ? params.expectedTargetConfig.coreHubConfigGen
      : this.coreHubConfigGen;
    const myCapGen = this.capabilityUpdateGen;
    const pinned = params.expectedTargetConfig
      ? {
          pythonPath: params.expectedTargetConfig.pythonPath,
          coreHubPath: params.expectedTargetConfig.coreHubPath,
          stateDir: params.expectedTargetConfig.stateDir,
          cwd: params.expectedTargetConfig.cwd,
        }
      : {
          pythonPath: this.pythonPath,
          coreHubPath: this.coreHubPath,
          stateDir: this.stateDir,
          cwd: this.cwd,
        };

    if (hasCasGuard && !this.supportsConditionalRegisterTerminal) {
      return this.buildLegacyUnsafeSyncSkip(params.termId);
    }

    const sendStartedAt = canIncludeStartedAt && this.supportsShellPidStartedAt;
    try {
      return await this.execJson<RegisterTerminalResult>(
        buildArgs(sendStartedAt),
        undefined,
        pinned
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isUnrecognized = msg.includes("unrecognized arguments");
      const isStartedAtErr =
        sendStartedAt &&
        isUnrecognized &&
        /(?:^|[\s:])--shell-pid-started-at-ms(?:\s|$|,)/.test(msg);
      const isCasErr =
        hasCasGuard &&
        isUnrecognized &&
        (msg.includes("--only-if-absent") ||
          msg.includes("--require-existing-open") ||
          msg.includes("--expected-current-shell-pid") ||
          msg.includes("--allow-empty-current-shell-pid") ||
          msg.includes("--expect-empty-current-shell-pid-started-at") ||
          msg.includes("--expected-current-shell-pid-started-at-ms"));
      if (!isStartedAtErr && !isCasErr) {
        throw err;
      }
      if (
        myCoreGen === this.coreHubConfigGen &&
        myCapGen === this.capabilityUpdateGen &&
        pinned.coreHubPath === this.coreHubPath
      ) {
        if (isStartedAtErr) {
          this.supportsShellPidStartedAt = false;
        }
        if (isCasErr) {
          this.supportsConditionalRegisterTerminal = false;
        }
      }
      if (
        myTargetGen !== this.targetConfigGen ||
        pinned.stateDir !== this.stateDir ||
        pinned.coreHubPath !== this.coreHubPath ||
        pinned.pythonPath !== this.pythonPath
      ) {
        throw new Error(
          "Aborted legacy register-terminal fallback retry after HubClient configuration changed"
        );
      }
      if (isCasErr) {
        return this.buildLegacyUnsafeSyncSkip(params.termId);
      }
      return this.execJson<RegisterTerminalResult>(
        buildArgs(false),
        undefined,
        pinned
      );
    }
  }

  async registerTerminalInCard(
    params: RegisterTerminalInCardParams
  ): Promise<RegisterTerminalInCardResult> {
    const cleanCardId = params.assignCardId.trim();
    if (!cleanCardId) {
      throw new Error("Invalid assignCardId in registerTerminalInCard");
    }
    const canIncludeStartedAt =
      typeof params.shellPidStartedAtMs === "number" &&
      Number.isFinite(params.shellPidStartedAtMs) &&
      params.shellPidStartedAtMs >= 0 &&
      Number.isSafeInteger(Math.trunc(params.shellPidStartedAtMs));
    const hasExpectedCurrentShellPid =
      typeof params.expectedCurrentShellPid === "number" &&
      Number.isInteger(params.expectedCurrentShellPid);
    if (
      params.expectedCurrentShellPid !== undefined &&
      !hasExpectedCurrentShellPid
    ) {
      throw new Error(
        "Invalid expectedCurrentShellPid in registerTerminalInCard"
      );
    }
    const hasExpectedCurrentStartedAt =
      typeof params.expectedCurrentShellPidStartedAtMs === "number" &&
      Number.isFinite(params.expectedCurrentShellPidStartedAtMs) &&
      params.expectedCurrentShellPidStartedAtMs >= 0 &&
      Number.isSafeInteger(
        Math.trunc(params.expectedCurrentShellPidStartedAtMs)
      );
    if (
      params.expectedCurrentShellPidStartedAtMs !== undefined &&
      !hasExpectedCurrentStartedAt
    ) {
      throw new Error(
        "Invalid expectedCurrentShellPidStartedAtMs in registerTerminalInCard"
      );
    }
    const hasCasGuard = Boolean(
      params.onlyIfAbsent ||
        params.requireExistingOpen ||
        params.expectedCurrentShellPid !== undefined ||
        params.allowEmptyCurrentShellPid ||
        params.expectEmptyCurrentShellPidStartedAt ||
        hasExpectedCurrentStartedAt
    );

    if (
      params.expectedTargetConfig &&
      !this.matchesTargetConfig(params.expectedTargetConfig)
    ) {
      throw new Error(
        "Aborted register-terminal because HubClient target configuration changed"
      );
    }

    const myTargetGen = params.expectedTargetConfig
      ? params.expectedTargetConfig.targetConfigGen
      : this.targetConfigGen;
    const myCoreGen = params.expectedTargetConfig
      ? params.expectedTargetConfig.coreHubConfigGen
      : this.coreHubConfigGen;
    const myCapGen = this.capabilityUpdateGen;
    const pinned = params.expectedTargetConfig
      ? {
          pythonPath: params.expectedTargetConfig.pythonPath,
          coreHubPath: params.expectedTargetConfig.coreHubPath,
          stateDir: params.expectedTargetConfig.stateDir,
          cwd: params.expectedTargetConfig.cwd,
        }
      : {
          pythonPath: this.pythonPath,
          coreHubPath: this.coreHubPath,
          stateDir: this.stateDir,
          cwd: this.cwd,
        };

    const configStillMatches = (): boolean =>
      myTargetGen === this.targetConfigGen &&
      pinned.stateDir === this.stateDir &&
      pinned.coreHubPath === this.coreHubPath &&
      pinned.pythonPath === this.pythonPath;

    const fallbackTwoCalls = async (): Promise<RegisterTerminalInCardResult> => {
      if (!configStillMatches()) {
        throw new Error(
          "Aborted legacy register-terminal-in-card fallback retry after HubClient configuration changed"
        );
      }
      const { assignCardId: _ignored, ...regOnly } = params;
      const regRes = await this.registerTerminal(regOnly);
      if (
        !regRes.ok ||
        regRes.skipped_ownership_mismatch ||
        regRes.skipped_legacy_unsafe_sync
      ) {
        return regRes;
      }
      if (!configStillMatches()) {
        throw new Error(
          "Aborted legacy card-add after HubClient configuration changed"
        );
      }
      try {
        const cardAssign = await this.execJson<CardAssignResult>(
          ["card", "add", "--card", cleanCardId, "--member", `term:${params.termId}`],
          undefined,
          pinned
        );
        return { ...regRes, card_assign: cardAssign };
      } catch (cardErr) {
        const msg =
          cardErr instanceof Error ? cardErr.message : String(cardErr);
        return {
          ...regRes,
          card_assign: {
            ok: false,
            error: "card_add_failed",
            message: msg,
          },
        };
      }
    };

    if (hasCasGuard && !this.supportsConditionalRegisterTerminal) {
      return this.buildLegacyUnsafeSyncSkip(params.termId);
    }

    if (!this.supportsRegisterTerminalInCard) {
      return fallbackTwoCalls();
    }

    const buildArgs = (includeStartedAt: boolean): string[] => {
      const args = [
        "bind",
        "register-terminal-in-card",
        "--term-id",
        params.termId,
        "--card",
        cleanCardId,
      ];
      if (params.cli) {
        args.push("--cli", params.cli);
      }
      if (params.label) {
        args.push(`--label=${params.label}`);
      }
      args.push(
        params.createdByHub === false ? "--self-opened" : "--created-by-hub"
      );
      if (params.shellPid !== undefined) {
        args.push("--shell-pid", String(params.shellPid));
      }
      if (includeStartedAt && canIncludeStartedAt) {
        args.push(
          "--shell-pid-started-at-ms",
          String(Math.trunc(params.shellPidStartedAtMs!))
        );
      }
      if (params.cliPid !== undefined) {
        args.push("--cli-pid", String(params.cliPid));
      }
      if (params.expectedSessionKey) {
        args.push("--expected-session-key", params.expectedSessionKey);
      }
      if (params.onlyIfAbsent) {
        args.push("--only-if-absent");
      }
      if (params.requireExistingOpen) {
        args.push("--require-existing-open");
      }
      if (hasExpectedCurrentShellPid) {
        args.push(
          "--expected-current-shell-pid",
          String(params.expectedCurrentShellPid)
        );
      }
      if (params.allowEmptyCurrentShellPid) {
        args.push("--allow-empty-current-shell-pid");
      }
      if (params.expectEmptyCurrentShellPidStartedAt) {
        args.push("--expect-empty-current-shell-pid-started-at");
      }
      if (hasExpectedCurrentStartedAt) {
        args.push(
          "--expected-current-shell-pid-started-at-ms",
          String(Math.trunc(params.expectedCurrentShellPidStartedAtMs!))
        );
      }
      if (params.backend) {
        args.push("--backend", params.backend);
      }
      if (params.launchId) {
        args.push(`--launch-id=${params.launchId}`);
      }
      if (
        typeof params.wrapperPid === "number" &&
        Number.isInteger(params.wrapperPid) &&
        params.wrapperPid > 0
      ) {
        args.push("--wrapper-pid", String(params.wrapperPid));
      }
      if (
        typeof params.wrapperStartedAtMs === "number" &&
        Number.isFinite(params.wrapperStartedAtMs) &&
        params.wrapperStartedAtMs >= 0
      ) {
        args.push(
          "--wrapper-started-at-ms",
          String(Math.trunc(params.wrapperStartedAtMs))
        );
      }
      if (
        typeof params.cliPidStartedAtMs === "number" &&
        Number.isFinite(params.cliPidStartedAtMs) &&
        params.cliPidStartedAtMs >= 0
      ) {
        args.push(
          "--cli-pid-started-at-ms",
          String(Math.trunc(params.cliPidStartedAtMs))
        );
      }
      if (params.wtWindowName) {
        args.push(`--wt-window-name=${params.wtWindowName}`);
      }
      if (params.wtTabTitle) {
        args.push(`--wt-tab-title=${params.wtTabTitle}`);
      }
      return args;
    };

    const sendStartedAt = canIncludeStartedAt && this.supportsShellPidStartedAt;
    try {
      return await this.execJson<RegisterTerminalInCardResult>(
        buildArgs(sendStartedAt),
        undefined,
        pinned
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isUnknownSubcmd =
        msg.includes("invalid choice") &&
        msg.includes("register-terminal-in-card");
      const isUnrecognized = msg.includes("unrecognized arguments");
      const isStartedAtErr =
        sendStartedAt &&
        isUnrecognized &&
        /(?:^|[\s:])--shell-pid-started-at-ms(?:\s|$|,)/.test(msg);
      if (!isUnknownSubcmd && !isStartedAtErr) {
        throw err;
      }
      if (
        myCoreGen === this.coreHubConfigGen &&
        myCapGen === this.capabilityUpdateGen &&
        pinned.coreHubPath === this.coreHubPath
      ) {
        if (isUnknownSubcmd) {
          this.supportsRegisterTerminalInCard = false;
        }
        if (isStartedAtErr) {
          this.supportsShellPidStartedAt = false;
        }
      }
      if (!configStillMatches()) {
        throw new Error(
          "Aborted legacy register-terminal-in-card fallback retry after HubClient configuration changed"
        );
      }
      if (isUnknownSubcmd) {
        return fallbackTwoCalls();
      }
      return this.execJson<RegisterTerminalInCardResult>(
        buildArgs(false),
        undefined,
        pinned
      );
    }
  }

  markReopenFailed(
    sessionKey: string,
    termId?: string,
    reason?: string
  ): Promise<MarkReopenFailedResult> {
    const args = ["bind", "mark-reopen-failed", "--session-key", sessionKey];
    if (termId) {
      args.push("--term-id", termId);
    }
    if (reason) {
      args.push("--reason", reason);
    }
    return this.execJson<MarkReopenFailedResult>(args);
  }

  bindSession(
    termId: string,
    sessionKey: string,
    opts?: { migratePreStaged?: boolean }
  ): Promise<BindSessionResult> {
    const args = [
      "bind",
      "bind-session",
      "--term-id",
      termId,
      "--session-key",
      sessionKey,
    ];
    if (opts?.migratePreStaged) {
      args.push("--migrate-pre-staged");
    }
    return this.execJson<BindSessionResult>(args);
  }

  unbind(opts: {
    termId?: string;
    sessionKey?: string;
  }): Promise<UnbindResult> {
    const args = ["bind", "unbind"];
    if (opts.termId) {
      args.push("--term-id", opts.termId);
    }
    if (opts.sessionKey) {
      args.push("--session-key", opts.sessionKey);
    }
    return this.execJson<UnbindResult>(args);
  }

  focusTerminal(termId: string): Promise<FocusTerminalResult> {
    return this.execJson<FocusTerminalResult>([
      "bind",
      "focus-terminal",
      "--term-id",
      termId,
    ]);
  }

  private buildLegacyUnsafeCloseSkip(termId: string): CloseTerminalResult {
    return {
      ok: true,
      term_id: termId,
      session_key: null,
      closed: false,
      skipped_ownership_mismatch: false,
      skipped_legacy_unsafe_close: true,
      reason: "legacy_core_lacks_conditional_close",
    };
  }

  async closeTerminal(
    termId: string,
    opts?: CloseTerminalOptions
  ): Promise<CloseTerminalResult> {
    const hasExpectNoShellPid = opts?.expectNoShellPid === true;
    const hasExpectEmptyStartedAt = opts?.expectEmptyShellPidStartedAt === true;
    const hasExpectedPid =
      typeof opts?.expectedShellPid === "number" &&
      Number.isInteger(opts.expectedShellPid);
    if (opts?.expectedShellPid !== undefined && !hasExpectedPid) {
      throw new Error("Invalid expectedShellPid in closeTerminal");
    }
    const hasExpectedStartedAt =
      typeof opts?.expectedShellPidStartedAtMs === "number" &&
      Number.isFinite(opts.expectedShellPidStartedAtMs) &&
      opts.expectedShellPidStartedAtMs >= 0 &&
      Number.isSafeInteger(Math.trunc(opts.expectedShellPidStartedAtMs));
    if (
      opts?.expectedShellPidStartedAtMs !== undefined &&
      !hasExpectedStartedAt
    ) {
      throw new Error("Invalid expectedShellPidStartedAtMs in closeTerminal");
    }
    const hasCondition =
      opts !== undefined &&
      (opts.expectedShellPid !== undefined ||
        opts.expectedShellPidStartedAtMs !== undefined ||
        opts.expectNoShellPid === true ||
        opts.expectEmptyShellPidStartedAt === true);

    if (hasCondition && !this.supportsCloseTerminalExpectedIdentity) {
      return this.buildLegacyUnsafeCloseSkip(termId);
    }

    const sendCondition =
      hasCondition && this.supportsCloseTerminalExpectedIdentity;
    const buildArgs = (): string[] => {
      const args = ["bind", "close-terminal", "--term-id", termId];
      if (sendCondition) {
        if (hasExpectNoShellPid) {
          args.push("--expect-no-shell-pid");
        }
        if (hasExpectedPid) {
          args.push("--expected-shell-pid", String(opts!.expectedShellPid));
        }
        if (hasExpectEmptyStartedAt) {
          args.push("--expect-empty-shell-pid-started-at");
        }
        if (hasExpectedStartedAt) {
          args.push(
            "--expected-shell-pid-started-at-ms",
            String(Math.trunc(opts!.expectedShellPidStartedAtMs!))
          );
        }
      }
      return args;
    };

    const myTargetGen = this.targetConfigGen;
    const myCoreGen = this.coreHubConfigGen;
    const myCapGen = this.capabilityUpdateGen;
    const pinned = {
      pythonPath: this.pythonPath,
      coreHubPath: this.coreHubPath,
      stateDir: this.stateDir,
      cwd: this.cwd,
    };
    try {
      return await this.execJson<CloseTerminalResult>(
        buildArgs(),
        undefined,
        pinned
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        sendCondition &&
        msg.includes("unrecognized arguments") &&
        (msg.includes("--expected-shell-pid") ||
          msg.includes("--expected-shell-pid-started-at-ms") ||
          msg.includes("--expect-no-shell-pid") ||
          msg.includes("--expect-empty-shell-pid-started-at"))
      ) {
        if (
          myCoreGen === this.coreHubConfigGen &&
          myCapGen === this.capabilityUpdateGen &&
          pinned.coreHubPath === this.coreHubPath
        ) {
          this.supportsCloseTerminalExpectedIdentity = false;
        }
        if (
          myTargetGen !== this.targetConfigGen ||
          pinned.stateDir !== this.stateDir ||
          pinned.coreHubPath !== this.coreHubPath ||
          pinned.pythonPath !== this.pythonPath
        ) {
          throw new Error(
            "Aborted legacy close-terminal fallback retry after HubClient configuration changed"
          );
        }
        return this.buildLegacyUnsafeCloseSkip(termId);
      }
      throw err;
    }
  }

  pause(): Promise<PauseResumeResult> {
    return this.execJson<PauseResumeResult>(["pause"]);
  }

  resume(): Promise<PauseResumeResult> {
    return this.execJson<PauseResumeResult>(["resume"]);
  }

  installHooksDryRun(): Promise<InstallHooksDryRunResult> {
    return this.execJson<InstallHooksDryRunResult>(["install-hooks", "--dry-run"]);
  }

  hooksPlan(opts?: {
    cli?: CliKind;
    clis?: readonly CliKind[];
    runtimeDir?: string;
    claudeSettings?: string;
    codexHooks?: string;
    agyHooks?: string;
    configDir?: string;
  }): Promise<HooksPlanResult> {
    const args = ["hooks", "plan"];
    if (opts?.clis && opts.clis.length > 0) {
      args.push("--clis", opts.clis.join(","));
    } else if (opts?.cli) {
      args.push("--cli", opts.cli);
    }
    if (opts?.runtimeDir?.trim()) {
      args.push("--runtime-dir", opts.runtimeDir.trim());
    }
    if (opts?.claudeSettings?.trim()) {
      args.push("--claude-settings", opts.claudeSettings.trim());
    }
    if (opts?.codexHooks?.trim()) {
      args.push("--codex-hooks", opts.codexHooks.trim());
    }
    if (opts?.agyHooks?.trim()) {
      args.push("--agy-hooks", opts.agyHooks.trim());
    }
    if (opts?.configDir?.trim()) {
      args.push("--config-dir", opts.configDir.trim());
    }
    return this.execJson<HooksPlanResult>(args);
  }

  async hooksApply(opts?: {
    cli?: CliKind;
    clis?: readonly CliKind[];
    runtimeDir?: string;
    adoptExisting?: boolean;
    expectedSha256?: string | Record<string, string | null>;
    previewHash?: string;
    claudeSettings?: string;
    codexHooks?: string;
    agyHooks?: string;
    configDir?: string;
  }): Promise<HooksApplyResult> {
    const args = ["hooks", "apply"];
    const allClis: readonly CliKind[] = ["claude", "codex", "agy"];
    let selectedClis: CliKind[];
    if (opts?.clis && opts.clis.length > 0) {
      const selSet = new Set(opts.clis.map((c) => c.trim().toLowerCase()));
      selectedClis = allClis.filter((c) => selSet.has(c));
      if (selectedClis.length === 0) {
        selectedClis = [...allClis];
      }
      args.push("--clis", selectedClis.join(","));
    } else if (opts?.cli) {
      selectedClis = [opts.cli];
      args.push("--cli", opts.cli);
    } else {
      selectedClis = [...allClis];
    }
    const targetCli =
      selectedClis.length === 1
        ? selectedClis[0]
        : selectedClis.length === allClis.length
        ? "all"
        : selectedClis.join(",");
    if (opts?.runtimeDir?.trim()) {
      args.push("--runtime-dir", opts.runtimeDir.trim());
    }
    if (opts?.adoptExisting) {
      args.push("--adopt-existing");
    }
    let rawExpectedStr = "";
    if (opts?.expectedSha256 !== undefined) {
      rawExpectedStr =
        typeof opts.expectedSha256 === "string"
          ? opts.expectedSha256
          : JSON.stringify(opts.expectedSha256);
      args.push("--expected-sha256", rawExpectedStr);
    }
    const cleanPreviewHash = opts?.previewHash?.trim() || null;
    if (cleanPreviewHash) {
      args.push("--preview-hash", cleanPreviewHash);
    }
    if (opts?.claudeSettings?.trim()) {
      args.push("--claude-settings", opts.claudeSettings.trim());
    }
    if (opts?.codexHooks?.trim()) {
      args.push("--codex-hooks", opts.codexHooks.trim());
    }
    if (opts?.agyHooks?.trim()) {
      args.push("--agy-hooks", opts.agyHooks.trim());
    }
    const effConfigDir = opts?.configDir?.trim() || this.configDir?.trim() || undefined;
    if (effConfigDir) {
      args.push("--config-dir", effConfigDir);
    }
    const hooksApplyDig = buildHooksApplyDigests({
      clis: selectedClis,
      adoptExisting: Boolean(opts?.adoptExisting),
      expectedSha256: rawExpectedStr,
      previewHash: cleanPreviewHash ?? "",
      claudeSettings: opts?.claudeSettings,
      codexHooks: opts?.codexHooks,
      agyHooks: opts?.agyHooks,
      runtimeDir: opts?.runtimeDir,
      configDir: effConfigDir,
    });
    const authEnv = await this.mintUiAuthEnv({
      action: hooksApplyDig.action,
      target: hooksApplyDig.target,
      destination: hooksApplyDig.destination,
      contentDigest: hooksApplyDig.contentDigest,
      resources: hooksApplyDig.resources,
    });
    return this.execJson<HooksApplyResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  hooksDoctor(opts?: {
    cli?: CliKind;
    runtimeDir?: string;
    claudeSettings?: string;
    codexHooks?: string;
    agyHooks?: string;
    configDir?: string;
  }): Promise<HooksDoctorResult> {
    const args = ["hooks", "doctor"];
    if (opts?.cli) {
      args.push("--cli", opts.cli);
    }
    if (opts?.runtimeDir?.trim()) {
      args.push("--runtime-dir", opts.runtimeDir.trim());
    }
    if (opts?.claudeSettings?.trim()) {
      args.push("--claude-settings", opts.claudeSettings.trim());
    }
    if (opts?.codexHooks?.trim()) {
      args.push("--codex-hooks", opts.codexHooks.trim());
    }
    if (opts?.agyHooks?.trim()) {
      args.push("--agy-hooks", opts.agyHooks.trim());
    }
    if (opts?.configDir?.trim()) {
      args.push("--config-dir", opts.configDir.trim());
    }
    return this.execJson<HooksDoctorResult>(args);
  }

  async hooksRemove(opts?: {
    cli?: CliKind;
    clis?: readonly CliKind[];
    dryRun?: boolean;
    expectedSha256?: string | Record<string, string | null>;
    claudeSettings?: string;
    codexHooks?: string;
    agyHooks?: string;
    configDir?: string;
  }): Promise<HooksRemoveResult> {
    const args = ["hooks", "remove"];
    const allClis: readonly CliKind[] = ["claude", "codex", "agy"];
    let selectedClis: CliKind[];
    if (opts?.clis && opts.clis.length > 0) {
      const selSet = new Set(opts.clis.map((c) => c.trim().toLowerCase()));
      selectedClis = allClis.filter((c) => selSet.has(c));
      if (selectedClis.length === 0) {
        selectedClis = [...allClis];
      }
      args.push("--clis", selectedClis.join(","));
    } else if (opts?.cli) {
      selectedClis = [opts.cli];
      args.push("--cli", opts.cli);
    } else {
      selectedClis = [...allClis];
    }
    const targetCli =
      selectedClis.length === 1
        ? selectedClis[0]
        : selectedClis.length === allClis.length
        ? "all"
        : selectedClis.join(",");
    if (opts?.dryRun) {
      args.push("--dry-run");
    }
    let rawExpectedStr = "";
    if (opts?.expectedSha256 !== undefined) {
      rawExpectedStr =
        typeof opts.expectedSha256 === "string"
          ? opts.expectedSha256
          : JSON.stringify(opts.expectedSha256);
      args.push("--expected-sha256", rawExpectedStr);
    }
    if (opts?.claudeSettings?.trim()) {
      args.push("--claude-settings", opts.claudeSettings.trim());
    }
    if (opts?.codexHooks?.trim()) {
      args.push("--codex-hooks", opts.codexHooks.trim());
    }
    if (opts?.agyHooks?.trim()) {
      args.push("--agy-hooks", opts.agyHooks.trim());
    }
    const effConfigDir = opts?.configDir?.trim() || this.configDir?.trim() || undefined;
    if (effConfigDir) {
      args.push("--config-dir", effConfigDir);
    }
    if (opts?.dryRun) {
      return this.execJson<HooksRemoveResult>(args);
    }
    const hooksRemDig = buildHooksRemoveDigests({
      clis: selectedClis,
      expectedSha256: rawExpectedStr,
      claudeSettings: opts?.claudeSettings,
      codexHooks: opts?.codexHooks,
      agyHooks: opts?.agyHooks,
      configDir: effConfigDir,
      includeManifestTargets: true,
    });
    const authEnv = await this.mintUiAuthEnv({
      action: hooksRemDig.action,
      target: hooksRemDig.target,
      destination: hooksRemDig.destination,
      contentDigest: hooksRemDig.contentDigest,
      resources: hooksRemDig.resources,
    });
    return this.execJson<HooksRemoveResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  deployRuntimeDryRun(sourcePath?: string): Promise<DeployRuntimeDryRunResult> {
    const args = ["deploy-runtime", "--dry-run"];
    if (sourcePath && sourcePath.trim()) {
      args.push("--source", path.resolve(sourcePath));
    }
    return this.execJson<DeployRuntimeDryRunResult>(args);
  }

  async version(): Promise<HubVersionResult> {
    const myCfgGen = this.coreHubConfigGen;
    const myReqGen = ++this.versionRequestGen;
    const myCoreHubPath = this.coreHubPath;
    const execPromise = this.execJson<HubVersionResult>(["version"]);
    const tracked = {
      cfgGen: myCfgGen,
      reqGen: myReqGen,
      promise: execPromise,
    };
    this.latestVersionCall = tracked;
    try {
      const res = await execPromise;
      if (
        res.ok &&
        myCfgGen === this.coreHubConfigGen &&
        myReqGen === this.versionRequestGen &&
        myCoreHubPath === this.coreHubPath
      ) {
        const supportsV2Identity =
          typeof res.protocol_version === "number" &&
          res.protocol_version >= 2 &&
          !res.legacy_shim_metadata;
        this.supportsShellPidStartedAt = supportsV2Identity;
        this.supportsCloseTerminalExpectedIdentity = supportsV2Identity;
        this.supportsConditionalRegisterTerminal = supportsV2Identity;
        this.supportsRegisterTerminalInCard = supportsV2Identity;
        this.coreCapabilitiesNegotiated = true;
        this.capabilityUpdateGen += 1;
      }
      return res;
    } finally {
      if (this.latestVersionCall === tracked) {
        this.latestVersionCall = null;
      }
    }
  }

  deployRuntimeApplyFromSource(
    sourcePath: string,
    opts?: {
      destDir?: string;
      noDowngrade?: boolean;
      deferIfRunning?: boolean;
    }
  ): Promise<DeployRuntimeApplyResult> {
    const resolvedSource = path.resolve(sourcePath);
    const sourceHub = path.join(resolvedSource, "core", "hub.py");
    const args = [
      "-S",
      sourceHub,
      "--json",
      "--state-dir",
      this.stateDir,
      "deploy-runtime",
      "--apply",
      "--source",
      resolvedSource,
      ...(opts?.destDir ? ["--dest", path.resolve(opts.destDir)] : []),
      ...(opts?.noDowngrade ? ["--no-downgrade"] : []),
      ...(opts?.deferIfRunning ? ["--defer-if-running"] : []),
    ];
    return this.execPythonJson<DeployRuntimeApplyResult>(args, {
      cwd: resolvedSource,
      timeoutMs: 30000,
    });
  }

  targetsForSource(sourceKey: string): Promise<TargetsForSourceResult> {
    return this.execJson<TargetsForSourceResult>([
      "targets",
      "--source",
      sourceKey,
    ]);
  }

  cardList(): Promise<CardListResult> {
    return this.execJson<CardListResult>(["card", "list"]);
  }

  cardCreate(
    name: string,
    note?: string,
    collapsed?: boolean
  ): Promise<CardCreateResult> {
    const args = ["card", "create", `--name=${name}`];
    if (note !== undefined && note !== "") {
      args.push(`--note=${note}`);
    }
    if (collapsed) {
      args.push("--collapsed");
    }
    return this.execJson<CardCreateResult>(args);
  }

  cardRename(cardId: string, name: string): Promise<CardSingleResult> {
    return this.execJson<CardSingleResult>([
      "card",
      "rename",
      "--card",
      cardId,
      `--name=${name}`,
    ]);
  }

  cardNote(cardId: string, note: string): Promise<CardSingleResult> {
    return this.execJson<CardSingleResult>(
      ["card", "note", "--card", cardId, "--note-stdin"],
      note
    );
  }

  cardCollapsed(cardId: string, collapsed: boolean): Promise<CardSingleResult> {
    return this.execJson<CardSingleResult>([
      "card",
      "collapsed",
      "--card",
      cardId,
      collapsed ? "--collapse" : "--expand",
    ]);
  }

  cardOrder(
    cardId: string,
    opts: { direction?: "up" | "down"; order?: number }
  ): Promise<CardOrderResult> {
    const args = ["card", "order", "--card", cardId];
    if (opts.direction !== undefined) {
      args.push("--direction", opts.direction);
    } else if (opts.order !== undefined) {
      args.push("--order", String(opts.order));
    }
    return this.execJson<CardOrderResult>(args);
  }

  cardAdd(cardId: string, memberKey: string): Promise<CardAssignResult> {
    return this.execJson<CardAssignResult>([
      "card",
      "add",
      "--card",
      cardId,
      "--member",
      memberKey,
    ]);
  }

  cardMove(memberKey: string, toCardId: string): Promise<CardAssignResult> {
    return this.execJson<CardAssignResult>([
      "card",
      "move",
      "--member",
      memberKey,
      "--to",
      toCardId,
    ]);
  }

  cardRemove(
    cardId: string,
    memberKey: string,
    stagedPolicy: StagedPolicy = "refuse",
    opts?: { expectedStagedBatches?: ExpectedStagedBatchSnapshot[] }
  ): Promise<CardRemoveResult> {
    const args = [
      "card",
      "remove",
      "--card",
      cardId,
      "--member",
      memberKey,
      "--staged-policy",
      stagedPolicy,
    ];
    if (opts?.expectedStagedBatches !== undefined) {
      args.push(
        "--expected-staged-json",
        JSON.stringify(opts.expectedStagedBatches)
      );
    }
    return this.execJson<CardRemoveResult>(args);
  }

  cardDelete(
    cardId: string,
    stagedPolicy: StagedPolicy = "refuse",
    opts?: {
      expectedStagedBatches?: ExpectedStagedBatchSnapshot[];
      expectedMembers?: string[] | null;
    }
  ): Promise<CardDeleteResult> {
    const args = [
      "card",
      "delete",
      "--card",
      cardId,
      "--staged-policy",
      stagedPolicy,
    ];
    if (opts?.expectedStagedBatches !== undefined) {
      args.push(
        "--expected-staged-json",
        JSON.stringify(opts.expectedStagedBatches)
      );
    }
    if (opts?.expectedMembers !== undefined) {
      args.push(
        "--expected-members-json",
        JSON.stringify(opts.expectedMembers)
      );
    }
    return this.execJson<CardDeleteResult>(args);
  }

  async taskList(options?: {
    cardId?: string;
    status?: string;
    noReconcile?: boolean;
  }): Promise<TaskListResult> {
    const args = ["task", "list"];
    const cleanCard = options?.cardId?.trim() || "";
    if (cleanCard) {
      args.push("--card", cleanCard);
    }
    if (options?.status) {
      args.push("--status", options.status);
    }
    if (options?.noReconcile) {
      args.push("--no-reconcile");
    }
    const authEnv = await this.mintUiAuthEnv({
      action: "task_list",
      target: "tasks",
      destination: "tasks",
      contentDigest: "",
      resources: { card_id: cleanCard },
    });
    return this.execJson<TaskListResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  taskDismiss(taskId: string): Promise<TaskDismissResult> {
    return this.execJson<TaskDismissResult>([
      "task",
      "dismiss",
      "--task-id",
      taskId,
    ]);
  }

  taskTakeOver(
    taskId: string,
    termId?: string | null
  ): Promise<TaskTakeOverResult> {
    const args = ["task", "take-over", "--task-id", taskId];
    if (termId) {
      args.push("--term-id", termId);
    }
    return this.execJson<TaskTakeOverResult>(args);
  }

  taskWriterCheck(params: {
    cli: CliKind;
    nativeSessionId: string;
    cliHome?: string | null;
    excludeTaskId?: string | null;
  }): Promise<TaskWriterCheckResult> {
    const args = [
      "task",
      "writer-check",
      "--cli",
      params.cli,
      "--native-session-id",
      params.nativeSessionId,
    ];
    if (params.cliHome) {
      args.push("--cli-home", params.cliHome);
    }
    if (params.excludeTaskId) {
      args.push("--exclude-task-id", params.excludeTaskId);
    }
    return this.execJson<TaskWriterCheckResult>(args);
  }

  roster(): Promise<RosterResult> {
    return this.execJson<RosterResult>(["roster"]);
  }

  async getRosterData(): Promise<{
    ok: boolean;
    entries: RosterEntry[];
    defaults: RosterDefaults;
    error?: string;
    message?: string;
  }> {
    const res = await this.roster();
    if (!res.ok) {
      return {
        ok: false,
        entries: [],
        defaults: {},
        error: res.error,
        message: res.message,
      };
    }
    const entries =
      Array.isArray(res.entries) && res.entries.length > 0
        ? res.entries
        : Array.isArray(res.roster)
          ? res.roster
          : [];
    return {
      ok: true,
      entries,
      defaults: res.defaults ?? {},
    };
  }

  async listRoster(): Promise<RosterEntry[]> {
    const data = await this.getRosterData();
    return data.ok ? data.entries : [];
  }

  async delegate(opts: {
    to: string;
    model?: string;
    briefText?: string;
    briefFile?: string;
    role?: TaskRole;
    cwd?: string;
    cardId?: string;
    resume?: string;
    fork?: string;
    threadOf?: string;
    title?: string;
    requestedBy?: "user" | "model";
  }): Promise<DelegateResult> {
    const args = ["delegate", `--to=${opts.to}`];
    if (opts.model !== undefined && opts.model.trim()) {
      args.push(`--model=${opts.model.trim()}`);
    }
    let briefForDigest = "";
    if (opts.briefFile !== undefined && opts.briefFile !== "") {
      args.push("--brief-file", opts.briefFile);
      try {
        briefForDigest = (await fs.promises.readFile(opts.briefFile, "utf8"))
          .replace(/^\uFEFF/, "")
          .replace(/\r\n?/g, "\n");
      } catch {
        briefForDigest = "";
      }
    }
    if (opts.briefText !== undefined) {
      args.push(`--brief-text=${opts.briefText}`);
      briefForDigest = opts.briefText;
    }
    if (opts.role) {
      args.push("--role", opts.role);
    }
    if (opts.cwd) {
      args.push("--cwd", opts.cwd);
    }
    if (opts.cardId) {
      args.push("--card", opts.cardId);
    }
    if (opts.resume) {
      args.push("--resume", opts.resume);
    }
    if (opts.fork) {
      args.push("--fork", opts.fork);
    }
    if (opts.threadOf) {
      args.push("--thread-of", opts.threadOf);
    }
    if (opts.title !== undefined && opts.title.trim()) {
      args.push(`--title=${opts.title}`);
    }
    if (opts.requestedBy) {
      args.push("--requested-by", opts.requestedBy);
    }
    const briefDigest = computeContentDigest(briefForDigest);
    const authEnv = await this.mintUiAuthEnv({
      action: "delegate",
      target: opts.to.trim(),
      destination: opts.to.trim(),
      contentDigest: briefDigest,
      resources: {
        brief_digest: briefDigest,
        role: (opts.role ?? "worker").trim().toLowerCase(),
        cwd: (opts.cwd ?? "").trim(),
        resume_sid: opts.resume?.trim() || null,
        fork_sid: opts.fork?.trim() || null,
        thread_of: opts.threadOf?.trim() || null,
        model: opts.model?.trim() || null,
        card_id: opts.cardId?.trim() || null,
      },
    });
    return this.execJson<DelegateResult>(
      args,
      undefined,
      undefined,
      Math.max(this.timeoutMs, 45000),
      authEnv
    );
  }

  async taskResult(taskId: string): Promise<TaskResultOutput> {
    const cleanTid = String(taskId ?? "").trim();
    const authEnv = await this.mintUiAuthEnv({
      action: "task_result",
      target: cleanTid,
      destination: cleanTid,
      contentDigest: "",
      resources: { task_id: cleanTid },
    });
    return this.execJson<TaskResultOutput>(
      ["task", "result", cleanTid],
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  async taskCancel(
    taskId: string,
    opts?: { reason?: string; forceAbandon?: boolean }
  ): Promise<TaskCancelResult> {
    const cleanTid = String(taskId ?? "").trim();
    const args = ["task", "cancel", cleanTid];
    if (opts?.reason?.trim()) {
      args.push("--reason", opts.reason.trim());
    }
    if (opts?.forceAbandon) {
      args.push("--force-abandon");
    }
    const cancelDig = buildTaskCancelDigests({
      taskId: cleanTid,
      reason: opts?.reason ?? "",
      forceAbandon: Boolean(opts?.forceAbandon),
    });
    const authEnv = await this.mintUiAuthEnv({
      action: cancelDig.action,
      target: cancelDig.target,
      destination: cancelDig.destination,
      contentDigest: cancelDig.contentDigest,
      resources: cancelDig.resources,
    });
    return this.execJson<TaskCancelResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  async taskReleaseHeld(
    taskId: string,
    opts?: { workId?: string; reason?: string }
  ): Promise<Record<string, unknown>> {
    const cleanTid = String(taskId ?? "").trim();
    const args = ["task", "release-held", cleanTid];
    if (opts?.workId?.trim()) {
      args.push("--work-id", opts.workId.trim());
    }
    if (opts?.reason?.trim()) {
      args.push("--reason", opts.reason.trim());
    }
    const relDig = buildTaskReleaseHeldDigests({
      taskId: cleanTid,
      workId: opts?.workId ?? "",
      reason: opts?.reason ?? "",
    });
    const authEnv = await this.mintUiAuthEnv({
      action: relDig.action,
      target: relDig.target,
      destination: relDig.destination,
      contentDigest: relDig.contentDigest,
      resources: relDig.resources,
    });
    return this.execJson<Record<string, unknown>>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  private resolveTaskOrWorkTargetId(
    taskIdOrWorkId: string,
    preferExecuting: boolean
  ): string {
    const cleanId = String(taskIdOrWorkId ?? "").trim();
    if (!cleanId) {
      return cleanId;
    }
    if (!cleanId.startsWith("work_inferred_")) {
      return cleanId;
    }
    const snap = this.readSnapshot();
    const state = snap.state;
    if (state.works && state.works[cleanId]) {
      return cleanId;
    }
    const baseId = cleanId.slice("work_inferred_".length);
    const tasks = (state.tasks ?? {}) as Record<string, TaskRecord>;
    const allTasks = Object.values(tasks).filter(
      (t): t is TaskRecord => Boolean(t && t.task_id)
    );
    const related = allTasks.filter((t) => t.work_id === cleanId);
    if (related.length > 0) {
      if (preferExecuting) {
        const exec = related.find(
          (t) =>
            t.status === "running" ||
            t.status === "waiting_approval" ||
            t.status === "waiting_user"
        );
        if (exec) {
          return exec.task_id;
        }
      }
      related.sort((a, b) =>
        String(a.created_at || "").localeCompare(String(b.created_at || ""))
      );
      return related[related.length - 1].task_id;
    }
    if (tasks[baseId]) {
      return baseId;
    }
    return cleanId;
  }

  async taskFollowUp(
    taskId: string,
    opts: {
      briefText?: string;
      briefFile?: string;
      title?: string;
      requestedBy?: "user" | "model";
    }
  ): Promise<TaskFollowUpResult> {
    const resolvedId = this.resolveTaskOrWorkTargetId(taskId, false);
    const args = ["task", "follow-up", resolvedId];
    let briefForDigest = "";
    if (opts.briefFile !== undefined && opts.briefFile !== "") {
      args.push("--brief-file", opts.briefFile);
      try {
        briefForDigest = (await fs.promises.readFile(opts.briefFile, "utf8"))
          .replace(/^\uFEFF/, "")
          .replace(/\r\n?/g, "\n");
      } catch {
        briefForDigest = "";
      }
    }
    if (opts.briefText !== undefined) {
      args.push(`--brief-text=${opts.briefText}`);
      briefForDigest = opts.briefText;
    }
    if (opts.title !== undefined && opts.title.trim()) {
      args.push(`--title=${opts.title}`);
    }
    if (opts.requestedBy) {
      args.push("--requested-by", opts.requestedBy);
    }
    const fuDigest = computeContentDigest(briefForDigest);
    const authEnv = await this.mintUiAuthEnv({
      action: "task_follow_up",
      target: resolvedId,
      destination: resolvedId,
      contentDigest: fuDigest,
      resources: {
        text_digest: fuDigest,
        target: resolvedId,
      },
    });
    return this.execJson<TaskFollowUpResult>(
      args,
      undefined,
      undefined,
      Math.max(this.timeoutMs, 45000),
      authEnv
    );
  }

  followUpTask(
    taskIdOrWorkId: string,
    optsOrText:
      | string
      | {
          briefText?: string;
          briefFile?: string;
          title?: string;
          requestedBy?: "user" | "model";
        }
  ): Promise<TaskFollowUpResult> {
    const normalized =
      typeof optsOrText === "string"
        ? { briefText: optsOrText }
        : optsOrText ?? {};
    return this.taskFollowUp(taskIdOrWorkId, normalized);
  }

  taskMessage(
    taskId: string,
    opts: {
      text?: string;
      file?: string;
    }
  ): Promise<TaskMessageResult>;
  taskMessage(taskId: string, text: string): Promise<TaskMessageResult>;
  async taskMessage(
    taskId: string,
    optsOrText:
      | string
      | {
          text?: string;
          file?: string;
        }
  ): Promise<TaskMessageResult> {
    const opts =
      typeof optsOrText === "string"
        ? { text: optsOrText }
        : optsOrText ?? {};
    const cleanTaskId = this.resolveTaskOrWorkTargetId(taskId, true);
    const args = ["task", "message", cleanTaskId];
    let textForDigest: string | null = null;
    if (opts.file !== undefined && opts.file !== "") {
      args.push("--file", opts.file);
      try {
        textForDigest = (await fs.promises.readFile(opts.file, "utf8"))
          .replace(/^\uFEFF/, "")
          .replace(/\r\n?/g, "\n");
      } catch {
        textForDigest = null;
      }
    }
    if (opts.text !== undefined) {
      args.push(`--text=${opts.text}`);
      textForDigest = opts.text;
    }
    const msgDigest =
      textForDigest !== null
        ? computeContentDigest(`task_message:${cleanTaskId}:${textForDigest}`)
        : null;
    const authEnv =
      msgDigest !== null
        ? await this.mintUiAuthEnv({
            action: "task_message",
            target: cleanTaskId,
            destination: cleanTaskId,
            contentDigest: msgDigest,
            resources: {
              text_digest: msgDigest,
              target: cleanTaskId,
            },
          })
        : undefined;
    return this.execJson<TaskMessageResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  taskWorks(opts?: { cardId?: string }): Promise<TaskWorksResult> {
    const args = ["task", "works"];
    if (opts?.cardId) {
      args.push("--card", opts.cardId);
    }
    return this.execJson<TaskWorksResult>(args);
  }

  taskInbox(opts?: { ack?: boolean }): Promise<TaskInboxResult> {
    const args = ["task", "inbox"];
    if (opts?.ack) {
      args.push("--ack");
    }
    return this.execJson<TaskInboxResult>(args);
  }

  taskMarkRead(taskId: string): Promise<TaskUnreadMutationResult> {
    return this.execJson<TaskUnreadMutationResult>([
      "task",
      "mark-read",
      "--task-id",
      taskId,
    ]);
  }

  taskMarkAllRead(): Promise<TaskUnreadMutationResult> {
    return this.execJson<TaskUnreadMutationResult>([
      "task",
      "mark-read",
      "--all",
    ]);
  }

  taskMarkUnread(taskId: string): Promise<TaskUnreadMutationResult> {
    return this.execJson<TaskUnreadMutationResult>([
      "task",
      "mark-unread",
      "--task-id",
      taskId,
    ]);
  }

  flashWindow(opts: FlashWindowOptions = {}): Promise<FlashWindowResult> {
    const args = ["flash-window"];
    if (
      typeof opts.pid === "number" &&
      Number.isInteger(opts.pid) &&
      opts.pid > 0
    ) {
      args.push("--pid", String(opts.pid));
    }
    if (opts.workspaceName !== undefined && opts.workspaceName.trim()) {
      args.push(`--workspace-name=${opts.workspaceName.trim()}`);
    }
    if (Array.isArray(opts.cardTabTitles)) {
      for (const rawTitle of opts.cardTabTitles) {
        const title = typeof rawTitle === "string" ? rawTitle.trim() : "";
        if (title) {
          args.push(`--card-tab-title=${title}`);
        }
      }
    }
    if (Array.isArray(opts.wtTabTitles)) {
      for (const rawTitle of opts.wtTabTitles) {
        const title = typeof rawTitle === "string" ? rawTitle.trim() : "";
        if (title) {
          args.push(`--wt-tab-title=${title}`);
        }
      }
    }
    if (opts.wtWindowName !== undefined && opts.wtWindowName.trim()) {
      args.push(`--wt-window-name=${opts.wtWindowName.trim()}`);
    }
    if (opts.cardId !== undefined && opts.cardId.trim()) {
      args.push(`--card-id=${opts.cardId.trim()}`);
    }
    if (opts.monitorTitle !== undefined && opts.monitorTitle.trim()) {
      args.push(`--monitor-title=${opts.monitorTitle.trim()}`);
    }
    if (opts.eventKey !== undefined && opts.eventKey.trim()) {
      args.push(`--event-key=${opts.eventKey.trim()}`);
    }
    if (opts.monitorOnly) {
      args.push("--monitor-only");
    }
    if (opts.dryRun) {
      args.push("--dry-run");
    }
    return this.execJson<FlashWindowResult>(args);
  }

  sessionNote(sessionKey: string, note: string): Promise<SessionNoteResult> {
    return this.execJson<SessionNoteResult>(
      ["session", "note", sessionKey, "--note-stdin"],
      note
    );
  }

  sessionRename(
    sessionKey: string,
    label: string | null
  ): Promise<SessionRenameResult> {
    const cleanLabel = label === null ? "" : label.trim();
    if (!cleanLabel) {
      return this.execJson<SessionRenameResult>([
        "session",
        "rename",
        sessionKey,
        "--clear",
      ]);
    }
    return this.execJson<SessionRenameResult>([
      "session",
      "rename",
      sessionKey,
      `--label=${cleanLabel}`,
    ]);
  }

  refreshSessionTitles(opts?: {
    probeOnly?: boolean;
  }): Promise<RefreshSessionTitlesResult> {
    const args = ["sessions", "refresh-titles"];
    if (opts?.probeOnly) {
      args.push("--probe-only");
    }
    return this.execJson<RefreshSessionTitlesResult>(args);
  }

  sessionImport(opts: {
    cli: CliKind;
    sessionId: string;
    transcriptPath?: string;
    cwd?: string;
    label?: string;
    cardId?: string;
    cliHome?: string;
    metadataOnly?: boolean;
    replaceExisting?: boolean;
  }): Promise<SessionImportResult> {
    const args = [
      "session",
      "import",
      "--cli",
      opts.cli,
      `--session-id=${opts.sessionId.trim()}`,
    ];
    if (opts.transcriptPath?.trim()) {
      args.push(`--transcript-path=${opts.transcriptPath.trim()}`);
    }
    if (opts.cwd?.trim()) {
      args.push(`--cwd=${opts.cwd.trim()}`);
    }
    if (opts.label?.trim()) {
      args.push(`--label=${opts.label.trim()}`);
    }
    if (opts.cardId?.trim()) {
      args.push(`--card=${opts.cardId.trim()}`);
    }
    if (opts.cliHome?.trim()) {
      args.push(`--cli-home=${opts.cliHome.trim()}`);
    }
    if (opts.metadataOnly) {
      args.push("--metadata-only");
    }
    if (opts.replaceExisting) {
      args.push("--replace-existing");
    }
    return this.execJson<SessionImportResult>(args);
  }

  terminalCheckWt(): Promise<TerminalCheckWtResult> {
    return this.execJson<TerminalCheckWtResult>(["terminal", "check-wt"]);
  }

  async terminalLaunch(opts: TerminalLaunchOptions): Promise<TerminalLaunchResult> {
    const args = [
      "terminal",
      "launch",
      "--backend",
      opts.backend ?? "windowsTerminal",
      `--cmd=${opts.cmd}`,
    ];
    if (opts.cardId !== undefined && opts.cardId !== null && opts.cardId.trim()) {
      args.push(`--card-id=${opts.cardId.trim()}`);
    }
    if (opts.cwd !== undefined && opts.cwd.trim()) {
      args.push(`--cwd=${opts.cwd}`);
    }
    if (opts.title !== undefined && opts.title.trim()) {
      args.push(`--title=${opts.title}`);
    }
    if (opts.cli) {
      args.push("--cli", opts.cli);
    }
    if (opts.termId !== undefined && opts.termId.trim()) {
      args.push(`--term-id=${opts.termId.trim()}`);
    }
    if (opts.prelude !== undefined && opts.prelude !== "") {
      args.push(`--prelude=${opts.prelude}`);
    }
    if (opts.expectedSessionKey !== undefined && opts.expectedSessionKey.trim()) {
      args.push(`--expected-session-key=${opts.expectedSessionKey.trim()}`);
    }
    if (opts.envOverrides && Object.keys(opts.envOverrides).length > 0) {
      args.push(`--env-json=${JSON.stringify(opts.envOverrides)}`);
    }
    if (opts.dryRun) {
      args.push("--dry-run");
    }
    const wtDig = buildTerminalLaunchDigests({
      cli: opts.cli,
      cmd: opts.cmd,
      backend: opts.backend ?? "windowsTerminal",
      cwd: opts.cwd ?? this.cwd ?? process.cwd(),
      prelude: opts.prelude ?? "",
      envOverrides: opts.envOverrides ?? {},
      cardId: opts.cardId ?? "",
      expectedSessionKey: opts.expectedSessionKey ?? "",
    });
    const authEnv = await this.mintUiAuthEnv({
      action: wtDig.action,
      target: wtDig.target,
      destination: wtDig.destination,
      contentDigest: wtDig.contentDigest,
      resources: wtDig.resources,
    });
    return this.execJson<TerminalLaunchResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  configSnapshot(opts?: { configDir?: string }): Promise<ConfigSnapshotResult> {
    const args = ["config", "snapshot"];
    if (opts?.configDir?.trim()) {
      args.push("--config-dir", opts.configDir.trim());
    }
    return this.execJson<ConfigSnapshotResult>(args);
  }

  async configApply(
    payload: ConfigApplyPayload,
    opts?: { configDir?: string }
  ): Promise<ConfigApplyResult> {
    const binding = computeConfigApplyAuthBinding(payload);
    let authEnv: Record<string, string> | undefined;
    try {
      authEnv = await this.mintUiAuthEnv({
        action: "config_apply",
        target: binding.target,
        destination: binding.target,
        contentDigest: binding.contentDigest,
        resources: {
          content_digest: binding.contentDigest,
          target: binding.target,
        },
      });
    } catch (err) {
      return {
        ok: false,
        error: "policy_mutation_forbidden",
        message: `UI authorization failed; refusing unauthenticated config apply: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
    if (!authEnv) {
      return {
        ok: false,
        error: "policy_mutation_forbidden",
        message:
          "UI authorization server is unavailable; refusing unauthenticated config apply.",
      };
    }
    const args = ["config", "apply", "--stdin"];
    if (opts?.configDir?.trim()) {
      args.push("--config-dir", opts.configDir.trim());
    }
    return this.execJson<ConfigApplyResult>(
      args,
      binding.wireJson,
      undefined,
      undefined,
      authEnv
    );
  }

  policyExplain(opts?: {
    caller?: PolicyCallerKind;
    target?: PolicyTargetCliKind | string;
    to?: string;
    action?: PolicyActionKind | "fork";
    targetEntry?: string;
    draftStdinJson?: unknown;
    configDir?: string;
  }): Promise<PolicyExplainDetailResult> {
    const args = ["policy", "explain"];
    if (opts?.caller) {
      args.push("--caller", opts.caller);
    }
    if (opts?.target) {
      args.push("--target", opts.target);
    }
    if (opts?.to?.trim()) {
      args.push("--to", opts.to.trim());
    }
    if (opts?.action) {
      args.push("--action", opts.action);
    }
    if (opts?.targetEntry?.trim()) {
      args.push("--target-entry", opts.targetEntry.trim());
    }
    if (opts?.configDir?.trim()) {
      args.push("--config-dir", opts.configDir.trim());
    }
    let stdinText: string | undefined;
    if (opts?.draftStdinJson !== undefined) {
      args.push("--draft-stdin");
      stdinText =
        typeof opts.draftStdinJson === "string"
          ? opts.draftStdinJson
          : JSON.stringify(opts.draftStdinJson);
    }
    return this.execJson<PolicyExplainDetailResult>(args, stdinText);
  }

  policyCheck(opts: {
    caller?: PolicyCallerKind;
    target: PolicyTargetCliKind;
    action: PolicyActionKind | "fork";
    callerTaskId?: string;
    targetTaskId?: string;
    targetSession?: string;
    targetEntry?: string;
    fork?: boolean;
    configDir?: string;
  }): Promise<PolicyCheckResult> {
    const args = [
      "policy",
      "check",
      "--target",
      opts.target,
      "--action",
      opts.action,
    ];
    if (opts.caller) {
      args.push("--caller", opts.caller);
    }
    if (opts.targetEntry?.trim()) {
      args.push("--target-entry", opts.targetEntry.trim());
    }
    if (opts.callerTaskId) {
      args.push("--caller-task-id", opts.callerTaskId);
    }
    if (opts.targetTaskId) {
      args.push("--target-task-id", opts.targetTaskId);
    }
    if (opts.targetSession) {
      args.push("--target-session", opts.targetSession);
    }
    if (opts.fork) {
      args.push("--fork");
    }
    if (opts.configDir?.trim()) {
      args.push("--config-dir", opts.configDir.trim());
    }
    return this.execJson<PolicyCheckResult>(args);
  }

  async policySet(opts: {
    caller: PolicyCallerKind;
    target: PolicyTargetCliKind;
    action: PolicyActionKind;
    effect: PolicyEffectKind | "inherit";
    targetEntry?: string;
    resumeScope?: PolicyResumeScopeKind;
    autoHandover?: boolean;
    note?: string;
    configDir?: string;
  }): Promise<PolicySetResult> {
    const args = [
      "policy",
      "set",
      "--caller",
      opts.caller,
      "--target",
      opts.target,
      "--action",
      opts.action,
      "--effect",
      opts.effect,
    ];
    const teClean = opts.targetEntry?.trim() ?? "";
    if (teClean) {
      args.push("--target-entry", teClean);
    }
    if (opts.resumeScope) {
      args.push("--resume-scope", opts.resumeScope);
    }
    if (opts.autoHandover !== undefined) {
      args.push("--auto-handover", opts.autoHandover ? "true" : "false");
    }
    if (opts.note?.trim()) {
      args.push(`--note=${opts.note.trim()}`);
    }
    if (opts.configDir?.trim()) {
      args.push("--config-dir", opts.configDir.trim());
    }
    const autoHoStr =
      opts.autoHandover === undefined
        ? ""
        : opts.autoHandover
        ? "true"
        : "false";
    const authTarget = teClean
      ? `${opts.caller}:${opts.target}:${teClean}:${opts.action}`
      : `${opts.caller}:${opts.target}:${opts.action}`;
    const authDigestRaw = teClean
      ? `${opts.caller}:${opts.target}:${teClean}:${opts.action}:${opts.effect}:${
          opts.resumeScope ?? ""
        }:${autoHoStr}`
      : `${opts.caller}:${opts.target}:${opts.action}:${opts.effect}:${
          opts.resumeScope ?? ""
        }:${autoHoStr}`;
    const authEnv = await this.mintUiAuthEnv({
      action: "policy_set",
      target: authTarget,
      destination: authTarget,
      contentDigest: computeContentDigest(authDigestRaw),
      resources: {
        caller: opts.caller.trim().toLowerCase(),
        target: opts.target.trim().toLowerCase(),
        target_entry: teClean || null,
        action: opts.action.trim().toLowerCase(),
        effect: opts.effect.trim().toLowerCase(),
        resume_scope: opts.resumeScope ?? "",
        auto_handover: autoHoStr,
      },
    });
    return this.execJson<PolicySetResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  async hooksAdopt(opts?: {
    cli?: CliKind;
    apply?: boolean;
    expectedSha256?: string | Record<string, string | null>;
    runtimeDir?: string;
    claudeSettings?: string;
    codexHooks?: string;
    agyHooks?: string;
    configDir?: string;
  }): Promise<HooksAdoptResult> {
    const args = ["hooks", "adopt"];
    const targetCli = opts?.cli?.trim().toLowerCase() || "all";
    if (opts?.cli) {
      args.push("--cli", opts.cli);
    }
    if (opts?.apply) {
      args.push("--apply");
    }
    let rawExpectedStr = "";
    if (opts?.expectedSha256 !== undefined) {
      rawExpectedStr =
        typeof opts.expectedSha256 === "string"
          ? opts.expectedSha256
          : JSON.stringify(opts.expectedSha256);
      args.push("--expected-sha256", rawExpectedStr);
    }
    if (opts?.runtimeDir?.trim()) {
      args.push("--runtime-dir", opts.runtimeDir.trim());
    }
    if (opts?.claudeSettings?.trim()) {
      args.push("--claude-settings", opts.claudeSettings.trim());
    }
    if (opts?.codexHooks?.trim()) {
      args.push("--codex-hooks", opts.codexHooks.trim());
    }
    if (opts?.agyHooks?.trim()) {
      args.push("--agy-hooks", opts.agyHooks.trim());
    }
    const effConfigDir = opts?.configDir?.trim() || this.configDir?.trim() || undefined;
    if (effConfigDir) {
      args.push("--config-dir", effConfigDir);
    }
    if (!opts?.apply) {
      return this.execJson<HooksAdoptResult>(args);
    }
    const adoptClis = opts?.cli ? [opts.cli] : ["claude", "codex", "agy"];
    const adoptDig = buildHooksAdoptDigests({
      clis: adoptClis,
      expectedSha256: rawExpectedStr,
      claudeSettings: opts?.claudeSettings,
      codexHooks: opts?.codexHooks,
      agyHooks: opts?.agyHooks,
      runtimeDir: opts?.runtimeDir,
      configDir: effConfigDir,
    });
    let authEnv: Record<string, string> | undefined;
    try {
      authEnv = await this.mintUiAuthEnv({
        action: adoptDig.action,
        target: adoptDig.target,
        destination: adoptDig.destination,
        contentDigest: adoptDig.contentDigest,
        resources: adoptDig.resources,
      });
    } catch (err) {
      return {
        ok: false,
        error: "policy_mutation_forbidden",
        message: `UI authorization failed; refusing hooks adopt: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
    if (!authEnv) {
      return {
        ok: false,
        error: "policy_mutation_forbidden",
        message:
          "UI authorization server is unavailable; refusing unauthenticated hooks adopt.",
      };
    }
    return this.execJson<HooksAdoptResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  usageSnapshot(opts?: {
    refreshAgy?: boolean;
    nonBlocking?: boolean;
    codexSessionsDir?: string;
    claudeSettings?: string;
    configDir?: string;
  }): Promise<UsageSnapshotResult> {
    const args = ["usage", "snapshot"];
    if (opts?.refreshAgy) {
      args.push("--refresh-agy");
    }
    if (opts?.nonBlocking) {
      args.push("--non-blocking");
    }
    if (opts?.codexSessionsDir?.trim()) {
      args.push("--codex-sessions-dir", opts.codexSessionsDir.trim());
    }
    if (opts?.claudeSettings?.trim()) {
      args.push("--claude-settings", opts.claudeSettings.trim());
    }
    if (opts?.configDir?.trim()) {
      args.push("--config-dir", opts.configDir.trim());
    }
    const timeout = opts?.refreshAgy
      ? Math.max(this.timeoutMs, 40_000)
      : this.timeoutMs;
    return this.execJson<UsageSnapshotResult>(
      args,
      undefined,
      undefined,
      timeout
    );
  }

  async usageStatusline(
    cmd: "status" | "install" | "remove",
    opts?: {
      apply?: boolean;
      expectedSha256?: string;
      claudeSettings?: string;
      runtimeDir?: string;
      configDir?: string;
    }
  ): Promise<UsageStatuslineResult> {
    const args = ["usage", "statusline", cmd];
    if (opts?.claudeSettings?.trim()) {
      args.push("--claude-settings", opts.claudeSettings.trim());
    }
    if (opts?.runtimeDir?.trim()) {
      args.push("--runtime-dir", opts.runtimeDir.trim());
    }
    if (opts?.configDir?.trim()) {
      args.push("--config-dir", opts.configDir.trim());
    }
    if (cmd !== "status" && opts?.apply) {
      args.push("--apply");
    }
    if (cmd !== "status" && opts?.expectedSha256 !== undefined) {
      args.push("--expected-sha256", opts.expectedSha256);
    }

    if (cmd === "status" || !opts?.apply) {
      return this.execJson<UsageStatuslineResult>(args);
    }

    const statusRes = await this.usageStatusline("status", {
      claudeSettings: opts?.claudeSettings,
      runtimeDir: opts?.runtimeDir,
      configDir: opts?.configDir,
    });
    if (!statusRes.ok || !statusRes.resolved_settings_path) {
      return statusRes.ok
        ? {
            ok: false,
            error: "statusline_target_unresolved",
            message: "Unable to resolve Claude settings path for statusline authorization.",
          }
        : statusRes;
    }

    const resolvedTarget = statusRes.resolved_settings_path;
    const statusRec = statusRes as unknown as Record<string, unknown>;
    const effRuntimeDir =
      typeof statusRec.runtime_dir === "string" && statusRec.runtime_dir.trim()
        ? statusRec.runtime_dir.trim()
        : opts?.runtimeDir;
    const effConfigDir =
      typeof statusRec.config_dir === "string" && statusRec.config_dir.trim()
        ? statusRec.config_dir.trim()
        : opts?.configDir ?? this.configDir;
    const expectedSha = opts?.expectedSha256 ?? "";
    const slDig =
      cmd === "install"
        ? buildStatuslineInstallDigests({
            resolvedSettingsPath: resolvedTarget,
            desiredSha256: statusRes.desired_sha256 ?? "",
            expectedSha256: expectedSha,
            runtimeDir: effRuntimeDir,
            configDir: effConfigDir,
          })
        : buildStatuslineRemoveDigests({
            resolvedSettingsPath: resolvedTarget,
            expectedSha256: expectedSha,
            runtimeDir: effRuntimeDir,
            configDir: effConfigDir,
          });

    let authEnv: Record<string, string> | undefined;
    try {
      authEnv = await this.mintUiAuthEnv({
        action: slDig.action,
        target: slDig.target,
        destination: slDig.destination,
        contentDigest: slDig.contentDigest,
        resources: slDig.resources,
      });
    } catch (err) {
      return {
        ok: false,
        error: "policy_mutation_forbidden",
        message: `UI authorization failed; refusing statusline write: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
    if (!authEnv) {
      return {
        ok: false,
        error: "policy_mutation_forbidden",
        message:
          "UI authorization server is unavailable; refusing unauthenticated statusline write.",
      };
    }

    return this.execJson<UsageStatuslineResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  usagePricingGet(opts?: {
    provider?: PolicyTargetCliKind;
    model?: string;
    configDir?: string;
  }): Promise<UsagePricingGetResult> {
    const args = ["usage", "pricing", "get"];
    if (opts?.provider) {
      args.push("--provider", opts.provider);
    }
    if (opts?.model?.trim()) {
      args.push("--model", opts.model.trim());
    }
    if (opts?.configDir?.trim()) {
      args.push("--config-dir", opts.configDir.trim());
    }
    return this.execJson<UsagePricingGetResult>(args);
  }

  terminalFocus(opts: TerminalFocusOptions = {}): Promise<TerminalFocusResult> {
    const args = ["terminal", "focus"];
    if (opts.termId !== undefined && opts.termId.trim()) {
      args.push(`--term-id=${opts.termId.trim()}`);
    }
    if (opts.backend) {
      args.push("--backend", opts.backend);
    }
    if (opts.wtWindowName !== undefined && opts.wtWindowName.trim()) {
      args.push(`--wt-window-name=${opts.wtWindowName.trim()}`);
    }
    if (opts.wtTabTitle !== undefined && opts.wtTabTitle.trim()) {
      args.push(`--wt-tab-title=${opts.wtTabTitle.trim()}`);
    }
    if (opts.windowIdHint !== undefined && opts.windowIdHint.trim()) {
      args.push(`--window-id-hint=${opts.windowIdHint.trim()}`);
    }
    if (opts.itermSessionId !== undefined && opts.itermSessionId.trim()) {
      args.push(`--iterm-session-id=${opts.itermSessionId.trim()}`);
    }
    if (opts.title !== undefined && opts.title.trim()) {
      args.push(`--title=${opts.title.trim()}`);
    }
    if (Array.isArray(opts.cardTabTitles)) {
      for (const rawTitle of opts.cardTabTitles) {
        const title = typeof rawTitle === "string" ? rawTitle.trim() : "";
        if (title) {
          args.push(`--card-tab-title=${title}`);
        }
      }
    }
    if (
      typeof opts.tabIndex === "number" &&
      Number.isInteger(opts.tabIndex) &&
      opts.tabIndex >= 0
    ) {
      args.push("--tab-index", String(opts.tabIndex));
    }
    return this.execJson<TerminalFocusResult>(args);
  }

  terminalLiveness(
    opts: TerminalLivenessOptions = {}
  ): Promise<TerminalLivenessResult> {
    const args = ["terminal", "liveness"];
    if (opts.termId !== undefined && opts.termId.trim()) {
      args.push(`--term-id=${opts.termId.trim()}`);
    }
    if (opts.backend) {
      args.push("--backend", opts.backend);
    }
    if (
      typeof opts.pid === "number" &&
      Number.isInteger(opts.pid) &&
      opts.pid > 0
    ) {
      args.push("--pid", String(opts.pid));
    }
    if (
      typeof opts.startedAtMs === "number" &&
      Number.isFinite(opts.startedAtMs) &&
      opts.startedAtMs >= 0
    ) {
      args.push("--started-at-ms", String(Math.trunc(opts.startedAtMs)));
    }
    return this.execJson<TerminalLivenessResult>(args);
  }

  doctor(opts?: {
    extensionVersion?: string;
    configDir?: string;
    runtimeDir?: string;
  }): Promise<DoctorResult> {
    const args = ["doctor"];
    if (opts?.extensionVersion?.trim()) {
      args.push("--extension-version", opts.extensionVersion.trim());
    }
    if (opts?.configDir?.trim()) {
      args.push("--config-dir", opts.configDir.trim());
    }
    if (opts?.runtimeDir?.trim()) {
      args.push("--runtime-dir", opts.runtimeDir.trim());
    }
    return this.execJson<DoctorResult>(args);
  }

  async skillsInstall(opts?: {
    dest?: string;
    source?: string;
    force?: boolean;
    dryRun?: boolean;
    expectedInventoryDigest?: string;
    configDir?: string;
  }): Promise<SkillsInstallResult> {
    const args = ["skills", "install"];
    const targetStr = opts?.dest?.trim() || "default";
    const sourceStr = opts?.source?.trim() || "default";
    if (opts?.dest?.trim()) {
      args.push("--dest", opts.dest.trim());
    }
    if (opts?.source?.trim()) {
      args.push("--source", opts.source.trim());
    }
    if (opts?.force) {
      args.push("--force");
    }
    if (opts?.dryRun) {
      args.push("--dry-run");
    }
    if (opts?.expectedInventoryDigest?.trim()) {
      args.push("--expected-inventory-digest", opts.expectedInventoryDigest.trim());
    }
    if (opts?.configDir?.trim()) {
      args.push("--config-dir", opts.configDir.trim());
    }
    if (opts?.dryRun) {
      return this.execJson<SkillsInstallResult>(args);
    }
    let resolvedDest = opts?.dest?.trim() || "";
    let resolvedSrc = opts?.source?.trim() || "";
    let resolvedCfg = opts?.configDir?.trim() || this.configDir || "";
    let invDigest = opts?.expectedInventoryDigest?.trim() || "";
    if (!resolvedDest || !resolvedSrc || !invDigest || !resolvedCfg) {
      const planRes = await this.skillsInstall({
        dest: opts?.dest,
        source: opts?.source,
        force: opts?.force,
        dryRun: true,
        configDir: opts?.configDir,
      });
      if (!planRes.ok) {
        return planRes;
      }
      const pRec = planRes as unknown as Record<string, unknown>;
      if (!resolvedDest && typeof pRec.dest_dir === "string") {
        resolvedDest = pRec.dest_dir;
      }
      if (!resolvedSrc && typeof pRec.source_dir === "string") {
        resolvedSrc = pRec.source_dir;
      }
      if (typeof pRec.config_dir === "string" && pRec.config_dir.trim()) {
        resolvedCfg = pRec.config_dir.trim();
      }
      if (!invDigest && typeof pRec.inventory_digest === "string") {
        invDigest = pRec.inventory_digest;
        args.push("--expected-inventory-digest", invDigest);
      }
    }
    const skDig = buildSkillsInstallDigests({
      destDir: resolvedDest || targetStr,
      sourceDir: resolvedSrc || sourceStr,
      force: Boolean(opts?.force),
      inventoryDigest: invDigest,
      configDir: resolvedCfg || opts?.configDir,
      rawDestArg: targetStr,
      rawSourceArg: sourceStr,
    });
    const authEnv = await this.mintUiAuthEnv({
      action: skDig.action,
      target: skDig.target,
      destination: skDig.destination,
      contentDigest: skDig.contentDigest,
      resources: skDig.resources,
    });
    return this.execJson<SkillsInstallResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  async accountsResolve(opts?: {
    cli?: CliKind;
    homeOverride?: string;
    forDelegation?: boolean;
    configDir?: string;
  }): Promise<AccountsResolveResult> {
    const args = ["accounts", "resolve"];
    if (opts?.cli) {
      args.push("--cli", opts.cli);
    }
    if (opts?.homeOverride?.trim()) {
      args.push("--home", opts.homeOverride.trim());
    }
    if (opts?.forDelegation) {
      args.push("--for-delegation");
    }
    if (opts?.configDir?.trim()) {
      args.push("--config-dir", opts.configDir.trim());
    }
    const raw = await this.execJson<unknown>(args);
    return validateAccountsResolveResponse(raw, opts?.cli);
  }

  async taskCleanup(opts?: {
    olderThanDays?: number;
    dryRun?: boolean;
    expectedPlanDigest?: string;
    includeInteractiveHistory?: boolean;
    configDir?: string;
  }): Promise<TaskCleanupResult> {
    const args = ["task", "cleanup"];
    const effDays =
      typeof opts?.olderThanDays === "number" &&
      Number.isInteger(opts.olderThanDays) &&
      opts.olderThanDays >= 0
        ? opts.olderThanDays
        : undefined;
    if (effDays !== undefined) {
      args.push("--older-than-days", String(effDays));
    }
    if (opts?.dryRun) {
      args.push("--dry-run");
    }
    if (opts?.includeInteractiveHistory) {
      args.push("--include-interactive-history");
    }
    if (opts?.expectedPlanDigest?.trim()) {
      args.push("--expected-plan-digest", opts.expectedPlanDigest.trim());
    }
    if (opts?.configDir?.trim()) {
      args.push("--config-dir", opts.configDir.trim());
    }
    if (opts?.dryRun) {
      return this.execJson<TaskCleanupResult>(args);
    }
    let resolvedDays = effDays;
    let planDigest = opts?.expectedPlanDigest?.trim() || "";
    if (resolvedDays === undefined || !planDigest) {
      const dry = await this.taskCleanup({
        olderThanDays: resolvedDays,
        dryRun: true,
        includeInteractiveHistory: opts?.includeInteractiveHistory,
        configDir: opts?.configDir,
      });
      if (!dry.ok) {
        return dry;
      }
      if (resolvedDays === undefined) {
        resolvedDays = dry.older_than_days;
        args.push("--older-than-days", String(resolvedDays));
      }
      if (!planDigest) {
        planDigest = String(dry.plan_digest ?? "");
        if (planDigest) {
          args.push("--expected-plan-digest", planDigest);
        }
      }
    }
    const tcDig = buildTasksCleanupDigests({
      olderThanDays: resolvedDays,
      stateDir: this.stateDir,
      planDigest,
      includeInteractiveHistory: Boolean(opts?.includeInteractiveHistory),
    });
    const authEnv = await this.mintUiAuthEnv({
      action: tcDig.action,
      target: tcDig.target,
      destination: tcDig.destination,
      contentDigest: tcDig.contentDigest,
      resources: tcDig.resources,
    });
    return this.execJson<TaskCleanupResult>(
      args,
      undefined,
      undefined,
      Math.max(this.timeoutMs, 30000),
      authEnv
    );
  }

  buildPowerShellHubCommand(subcommand?: string): string {
    return formatPowerShellHubCommand(this.pythonPath, this.coreHubPath, subcommand);
  }

  cleanupInventory(opts?: {
    configDir?: string;
    runtimeDir?: string;
    stateDir?: string;
  }): Promise<CleanupInventoryResult> {
    const args = ["cleanup", "inventory"];
    if (opts?.configDir?.trim()) {
      args.push("--config-dir", opts.configDir.trim());
    }
    if (opts?.runtimeDir?.trim()) {
      args.push("--runtime-dir", opts.runtimeDir.trim());
    }
    return this.execJson<CleanupInventoryResult>(
      args,
      undefined,
      undefined,
      undefined,
      undefined,
      opts?.stateDir?.trim() || undefined
    );
  }

  async cleanupApply(
    items: readonly CleanupCategory[],
    opts?: {
      dryRun?: boolean;
      configDir?: string;
      runtimeDir?: string;
      stateDir?: string;
      expectedInventoryDigest?: string;
      allowLeftovers?: boolean;
    }
  ): Promise<CleanupApplyResult> {
    const order: readonly CleanupCategory[] = [
      "hooks",
      "statusline",
      "skills",
      "runtime",
      "data",
      "roundtables",
      "config",
    ];
    const reqSet = new Set(items);
    const ordered = order.filter((c) => reqSet.has(c));
    if (ordered.length === 0) {
      return {
        ok: false,
        error: "empty_cleanup_items",
        message: "No cleanup categories selected.",
      };
    }
    const targetLabel = ordered.join(",");
    const args = ["cleanup", "apply", "--items", targetLabel];
    if (opts?.dryRun) {
      args.push("--dry-run");
    }
    if (opts?.configDir?.trim()) {
      args.push("--config-dir", opts.configDir.trim());
    }
    if (opts?.runtimeDir?.trim()) {
      args.push("--runtime-dir", opts.runtimeDir.trim());
    }
    if (opts?.allowLeftovers) {
      args.push("--allow-leftovers");
    }
    if (opts?.expectedInventoryDigest?.trim()) {
      args.push(
        "--expected-inventory-digest",
        opts.expectedInventoryDigest.trim()
      );
    }
    if (opts?.dryRun) {
      return this.execJson<CleanupApplyResult>(
        args,
        undefined,
        undefined,
        undefined,
        undefined,
        opts?.stateDir?.trim() || undefined
      );
    }
    let invDigest = opts?.expectedInventoryDigest?.trim() || "";
    let effCfgDir = opts?.configDir?.trim() || this.configDir || "";
    let effStateDir = opts?.stateDir?.trim() || this.stateDir;
    let effRtDir = opts?.runtimeDir?.trim() || this.getDeployedRuntimeDir() || "";
    if (!invDigest || !effCfgDir || !effRtDir) {
      const invRes = await this.cleanupInventory({
        configDir: opts?.configDir,
        runtimeDir: opts?.runtimeDir,
        stateDir: opts?.stateDir,
      });
      if (!invRes.ok) {
        return invRes;
      }
      if (!invDigest && invRes.inventory_digest) {
        invDigest = invRes.inventory_digest;
        args.push("--expected-inventory-digest", invDigest);
      }
      effCfgDir = invRes.config_dir || effCfgDir;
      effStateDir = invRes.state_dir || effStateDir;
      effRtDir = invRes.runtime_dir || effRtDir;
    }
    const clDig = buildCleanupApplyDigests({
      ordered,
      inventoryDigest: invDigest,
      configDir: effCfgDir,
      stateDir: effStateDir,
      runtimeDir: effRtDir,
      allowLeftovers: Boolean(opts?.allowLeftovers),
    });
    const authEnv = await this.mintUiAuthEnv({
      action: clDig.action,
      target: clDig.target,
      destination: clDig.destination,
      contentDigest: clDig.contentDigest,
      resources: clDig.resources,
    });
    return this.execJson<CleanupApplyResult>(
      args,
      undefined,
      undefined,
      Math.max(this.timeoutMs, 45000),
      authEnv,
      opts?.stateDir?.trim() || undefined
    );
  }

  // ---- Roundtable ----

  async roundtableList(opts?: {
    status?: string;
    cardId?: string;
  }): Promise<RoundtableListResult> {
    const args = ["roundtable", "list"];
    if (opts?.status?.trim()) {
      args.push("--status", opts.status.trim());
    }
    if (opts?.cardId?.trim()) {
      args.push("--card", opts.cardId.trim());
    }
    return this.execJson<RoundtableListResult>(args);
  }

  async roundtableInspect(
    rtId: string,
    opts?: { noSync?: boolean }
  ): Promise<RoundtableInspectResult> {
    const cleanId = rtId.trim();
    const noSync = Boolean(opts?.noSync);
    const args = ["roundtable", "inspect", cleanId];
    if (noSync) {
      args.push("--no-sync");
    }
    const dig = buildRoundtableInspectDigests({
      roundtableId: cleanId,
      noSync,
    });
    const authEnv = await this.mintUiAuthEnv({
      action: dig.action,
      target: dig.target,
      destination: dig.destination,
      contentDigest: dig.contentDigest,
      resources: dig.resources,
    });
    return this.execJson<RoundtableInspectResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  async roundtableRead(
    rtId: string,
    round?: number
  ): Promise<RoundtableReadResult> {
    const cleanId = rtId.trim();
    const args = ["roundtable", "read", cleanId];
    if (typeof round === "number" && Number.isFinite(round) && round >= 1) {
      args.push("--round", String(Math.trunc(round)));
    }
    const dig = buildRoundtableReadDigests({ roundtableId: cleanId });
    const authEnv = await this.mintUiAuthEnv({
      action: dig.action,
      target: dig.target,
      destination: dig.destination,
      contentDigest: dig.contentDigest,
      resources: dig.resources,
    });
    return this.execJson<RoundtableReadResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  async roundtableIssues(
    rtId: string,
    status?: string
  ): Promise<RoundtableIssuesResult> {
    const cleanId = rtId.trim();
    const args = ["roundtable", "issues", cleanId];
    if (status?.trim()) {
      args.push("--status", status.trim());
    }
    const dig = buildRoundtableIssuesDigests({ roundtableId: cleanId });
    const authEnv = await this.mintUiAuthEnv({
      action: dig.action,
      target: dig.target,
      destination: dig.destination,
      contentDigest: dig.contentDigest,
      resources: dig.resources,
    });
    return this.execJson<RoundtableIssuesResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  async roundtableExport(
    rtId: string,
    fmt: "markdown" | "json" = "markdown",
    output?: string
  ): Promise<RoundtableExportResult> {
    const cleanId = rtId.trim();
    const args = ["roundtable", "export", cleanId, "--format", fmt];
    if (output?.trim()) {
      args.push("--output", output.trim());
    }
    const dig = buildRoundtableExportDigests({
      roundtableId: cleanId,
      fmt,
    });
    const authEnv = await this.mintUiAuthEnv({
      action: dig.action,
      target: dig.target,
      destination: dig.destination,
      contentDigest: dig.contentDigest,
      resources: dig.resources,
    });
    return this.execJson<RoundtableExportResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  async roundtableStop(
    rtId: string,
    opts?: { cancelRunning?: boolean; reason?: string }
  ): Promise<RoundtableMutationResult> {
    const cleanId = rtId.trim();
    const cancelRunning = Boolean(opts?.cancelRunning);
    const args = ["roundtable", "stop", cleanId];
    if (cancelRunning) {
      args.push("--cancel-running");
    }
    if (opts?.reason?.trim()) {
      args.push("--reason", opts.reason.trim());
    }
    const dig = buildRoundtableStopDigests({
      roundtableId: cleanId,
      cancelRunning,
    });
    const authEnv = await this.mintUiAuthEnv({
      action: dig.action,
      target: dig.target,
      destination: dig.destination,
      contentDigest: dig.contentDigest,
      resources: dig.resources,
    });
    return this.execJson<RoundtableMutationResult>(
      args,
      undefined,
      undefined,
      Math.max(this.timeoutMs, 30000),
      authEnv
    );
  }

  async roundtableExtend(
    rtId: string,
    opts: {
      addRounds?: number;
      addAttempts?: number;
      addExperiments?: number;
      maxPacketBytes?: number;
      reason: string;
    }
  ): Promise<RoundtableMutationResult> {
    const cleanId = rtId.trim();
    const addRounds = Math.trunc(Number(opts.addRounds ?? 0));
    const addAttempts = Math.trunc(Number(opts.addAttempts ?? 0));
    const addExperiments = Math.trunc(Number(opts.addExperiments ?? 0));
    const maxPacketBytes =
      typeof opts.maxPacketBytes === "number" && Number.isFinite(opts.maxPacketBytes)
        ? Math.trunc(opts.maxPacketBytes)
        : null;
    const reason = String(opts.reason ?? "");
    const args = ["roundtable", "extend", cleanId, "--reason", reason];
    if (addRounds > 0) args.push("--add-rounds", String(addRounds));
    if (addAttempts > 0) args.push("--add-attempts", String(addAttempts));
    if (addExperiments > 0) args.push("--add-experiments", String(addExperiments));
    if (maxPacketBytes !== null) {
      args.push("--max-packet-bytes", String(maxPacketBytes));
    }
    const dig = buildRoundtableExtendDigests({
      roundtableId: cleanId,
      addRounds,
      addAttempts,
      addExperiments,
      maxPacketBytes,
      reason,
    });
    const authEnv = await this.mintUiAuthEnv({
      action: dig.action,
      target: dig.target,
      destination: dig.destination,
      contentDigest: dig.contentDigest,
      resources: dig.resources,
    });
    return this.execJson<RoundtableMutationResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  async roundtableComment(
    rtId: string,
    text: string
  ): Promise<RoundtableMutationResult> {
    const cleanId = rtId.trim();
    const rawText = String(text ?? "");
    const args = ["roundtable", "comment", cleanId, "--text", rawText];
    const dig = buildRoundtableCommentDigests({
      roundtableId: cleanId,
      text: rawText,
    });
    const authEnv = await this.mintUiAuthEnv({
      action: dig.action,
      target: dig.target,
      destination: dig.destination,
      contentDigest: dig.contentDigest,
      resources: dig.resources,
    });
    return this.execJson<RoundtableMutationResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  async roundtableDetach(
    rtId: string,
    opts: {
      participant?: string;
      taskId?: string;
      round?: number;
      reason?: string;
    }
  ): Promise<RoundtableMutationResult> {
    const cleanId = rtId.trim();
    const participant = opts.participant?.trim() || null;
    const taskId = opts.taskId?.trim() || null;
    const args = ["roundtable", "detach", cleanId];
    if (participant) args.push("--participant", participant);
    if (taskId) args.push("--task-id", taskId);
    if (typeof opts.round === "number" && Number.isFinite(opts.round)) {
      args.push("--round", String(Math.trunc(opts.round)));
    }
    if (opts.reason?.trim()) args.push("--reason", opts.reason.trim());
    const dig = buildRoundtableDetachDigests({
      roundtableId: cleanId,
      participant,
      taskId,
    });
    const authEnv = await this.mintUiAuthEnv({
      action: dig.action,
      target: dig.target,
      destination: dig.destination,
      contentDigest: dig.contentDigest,
      resources: dig.resources,
    });
    return this.execJson<RoundtableMutationResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }

  async roundtableCreate(opts: {
    title: string;
    charterText: string;
    participants: readonly string[];
    cardId?: string | null;
    cwd?: string | null;
    hostCli?: string | null;
    hostSession?: string | null;
    maxRounds?: number;
  }): Promise<RoundtableMutationResult> {
    const cleanTitle = String(opts.title ?? "").trim();
    const charterText = String(opts.charterText ?? "");
    const cleanParts = opts.participants
      .map((p) => String(p ?? "").trim())
      .filter((p) => p.length > 0);
    const args = [
      "roundtable",
      "create",
      "--title",
      cleanTitle,
      "--charter-text",
      charterText,
      "--participants",
      cleanParts.join(","),
    ];
    if (opts.cardId && opts.cardId.trim()) {
      args.push("--card", opts.cardId.trim());
    }
    if (opts.cwd && opts.cwd.trim()) {
      args.push("--cwd", opts.cwd.trim());
    }
    if (opts.hostCli && opts.hostCli.trim()) {
      args.push("--host-cli", opts.hostCli.trim());
    }
    if (opts.hostSession && opts.hostSession.trim()) {
      args.push("--host-session", opts.hostSession.trim());
    }
    if (
      typeof opts.maxRounds === "number" &&
      Number.isFinite(opts.maxRounds) &&
      opts.maxRounds >= 1
    ) {
      args.push("--max-rounds", String(Math.trunc(opts.maxRounds)));
    }
    const dig = buildRoundtableCreateDigests({
      title: cleanTitle,
      charterText,
      reviewerCount: cleanParts.length,
    });
    const authEnv = await this.mintUiAuthEnv({
      action: dig.action,
      target: dig.target,
      destination: dig.destination,
      contentDigest: dig.contentDigest,
      resources: dig.resources,
    });
    return this.execJson<RoundtableMutationResult>(
      args,
      undefined,
      undefined,
      undefined,
      authEnv
    );
  }
}

export class StateWatcher extends EventEmitter {
  private readonly stateDir: string;
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private watcher: fs.FSWatcher | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private maxWaitTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(stateDir: string, debounceMs = 80, maxWaitMs = 500) {
    super();
    this.stateDir = stateDir;
    this.debounceMs = debounceMs;
    this.maxWaitMs = Math.max(debounceMs, maxWaitMs);
    this.tryAttach(false);
  }

  private scheduleRetry(): void {
    if (this.disposed || this.retryTimer) {
      return;
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.tryAttach(true);
    }, 1000);
  }

  private tryAttach(isRecovery: boolean): void {
    if (this.disposed || this.watcher) {
      return;
    }
    if (!fs.existsSync(this.stateDir)) {
      this.scheduleRetry();
      return;
    }
    try {
      this.watcher = fs.watch(
        this.stateDir,
        { persistent: false },
        (_eventType, filename) => {
          const name = filename ? filename.toString() : "";
          if (
            name &&
            name !== "state.json" &&
            name !== "paused.flag" &&
            name !== "staged_active.json"
          ) {
            return;
          }
          this.scheduleEmit();
        }
      );
      this.watcher.on("error", () => {
        this.watcher?.close();
        this.watcher = null;
        this.scheduleRetry();
      });

      if (isRecovery) {
        this.emit("change");
      } else if (fs.existsSync(path.join(this.stateDir, "state.json"))) {
        queueMicrotask(() => {
          if (!this.disposed) {
            this.emit("change");
          }
        });
      }
    } catch {
      this.scheduleRetry();
    }
  }

  private flushEmit(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.maxWaitTimer) {
      clearTimeout(this.maxWaitTimer);
      this.maxWaitTimer = null;
    }
    if (!this.disposed) {
      this.emit("change");
    }
  }

  private scheduleEmit(): void {
    if (this.disposed) {
      return;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.flushEmit();
    }, this.debounceMs);

    if (!this.maxWaitTimer) {
      this.maxWaitTimer = setTimeout(() => {
        this.flushEmit();
      }, this.maxWaitMs);
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.maxWaitTimer) {
      clearTimeout(this.maxWaitTimer);
      this.maxWaitTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    this.removeAllListeners();
  }
}
