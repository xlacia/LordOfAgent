import * as crypto from "crypto";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { HubClient } from "./hubClient";
import {
  CoreCompatibilityStatus,
  HotUpdateResult,
  HubVersionResult,
  SUPPORTED_PROTOCOL_VERSION_MAX,
  SUPPORTED_SCHEMA_VERSION_MAX,
} from "./types";

export { SUPPORTED_PROTOCOL_VERSION_MAX, SUPPORTED_SCHEMA_VERSION_MAX };

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const VSIX_FILE_RE = /^lordofagent-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.vsix$/i;
const NUMERIC_IDENT_RE = /^\d+$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const CORE_VERSION_RE = /^CORE_VERSION(?:\s*:\s*[^=]+)?\s*=\s*["']([^"']+)["']/m;
const BOOT_SHIM_NAME_RE = /^_boot_[0-9a-f]{16}\.py$/;
const RUNTIME_EXECUTOR_FILES = [
  "invoke_codex.ps1",
  "invoke_codex.js",
  "invoke_agy.ps1",
] as const;
const RUNTIME_EXCLUDE_DIRS = new Set(["__pycache__", "tests", "fixtures"]);
const HOT_UPDATE_CONFIRM_LABEL = "确认热更新";

function normalizeFsPathForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync.native(resolved);
  } catch {
    try {
      canonical = fs.realpathSync(resolved);
    } catch {
      canonical = resolved;
    }
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

export function parseSemver(version: string): ParsedSemver | null {
  if (typeof version !== "string") {
    return null;
  }
  const trimmed = version.trim();
  if (!trimmed) {
    return null;
  }
  const match = SEMVER_RE.exec(trimmed);
  if (!match) {
    return null;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  let prerelease: string[] = [];
  if (match[4] !== undefined) {
    const parts = match[4].split(".");
    if (parts.some((p) => p.length === 0)) {
      return null;
    }
    prerelease = parts;
  }
  return { major, minor, patch, prerelease };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) {
    return 0;
  }
  if (pa && !pb) {
    return 1;
  }
  if (!pa && pb) {
    return -1;
  }
  const va = pa!;
  const vb = pb!;
  if (va.major !== vb.major) {
    return va.major > vb.major ? 1 : -1;
  }
  if (va.minor !== vb.minor) {
    return va.minor > vb.minor ? 1 : -1;
  }
  if (va.patch !== vb.patch) {
    return va.patch > vb.patch ? 1 : -1;
  }
  const aPre = va.prerelease;
  const bPre = vb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) {
    return 0;
  }
  if (aPre.length === 0) {
    return 1;
  }
  if (bPre.length === 0) {
    return -1;
  }
  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const ia = aPre[i];
    const ib = bPre[i];
    if (ia === ib) {
      continue;
    }
    const na = NUMERIC_IDENT_RE.test(ia);
    const nb = NUMERIC_IDENT_RE.test(ib);
    if (na && nb) {
      const diff = Number(ia) - Number(ib);
      if (diff !== 0) {
        return diff > 0 ? 1 : -1;
      }
      continue;
    }
    if (na !== nb) {
      return na ? -1 : 1;
    }
    return ia < ib ? -1 : 1;
  }
  if (aPre.length === bPre.length) {
    return 0;
  }
  return aPre.length > bPre.length ? 1 : -1;
}

export function findNewerVsixInSource(
  sourcePath: string,
  currentExtVersion: string
): { filePath: string; version: string } | null {
  if (!parseSemver(currentExtVersion)) {
    return null;
  }
  const extDir = path.join(path.resolve(sourcePath), "extension");
  let entries: fs.Dirent[];
  try {
    if (!fs.existsSync(extDir) || !fs.statSync(extDir).isDirectory()) {
      return null;
    }
    entries = fs.readdirSync(extDir, { withFileTypes: true });
  } catch {
    return null;
  }

  let best: { filePath: string; version: string } | null = null;
  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    const match = VSIX_FILE_RE.exec(entry.name);
    if (!match) {
      continue;
    }
    const ver = match[1];
    if (!parseSemver(ver)) {
      continue;
    }
    if (compareSemver(ver, currentExtVersion) <= 0) {
      continue;
    }
    if (!best || compareSemver(ver, best.version) > 0) {
      best = {
        filePath: path.join(extDir, entry.name),
        version: ver,
      };
    }
  }
  return best;
}

export function evaluateCoreCompatibility(
  ver: HubVersionResult,
  currentExtVersion: string
): CoreCompatibilityStatus {
  if (!ver.ok) {
    const errReason =
      typeof ver.message === "string" && ver.message.trim()
        ? ver.message.trim()
        : typeof ver.error === "string" && ver.error.trim()
        ? ver.error.trim()
        : "无法获取核心运行时版本信息";
    return {
      status: "unknown",
      compatible: false,
      restartRequired: false,
      reason: errReason,
      coreVersion: null,
      schemaVersion: null,
      protocolVersion: null,
      minExtensionVersion: null,
      runtimeVersionId: null,
    };
  }

  const reasons: string[] = [];
  if (
    typeof ver.schema_version === "number" &&
    ver.schema_version > SUPPORTED_SCHEMA_VERSION_MAX
  ) {
    reasons.push(
      `状态格式版本 ${ver.schema_version} 高于当前插件上限 ${SUPPORTED_SCHEMA_VERSION_MAX}`
    );
  }
  if (
    typeof ver.protocol_version === "number" &&
    ver.protocol_version > SUPPORTED_PROTOCOL_VERSION_MAX
  ) {
    reasons.push(
      `通信协议版本 ${ver.protocol_version} 高于当前插件上限 ${SUPPORTED_PROTOCOL_VERSION_MAX}`
    );
  }
  const minExt =
    typeof ver.min_extension_version === "string"
      ? ver.min_extension_version.trim()
      : "";
  if (
    minExt &&
    parseSemver(minExt) &&
    parseSemver(currentExtVersion) &&
    compareSemver(minExt, currentExtVersion) > 0
  ) {
    reasons.push(`要求插件版本 ≥ ${minExt}（当前 ${currentExtVersion}）`);
  }

  const restartRequired = reasons.length > 0;
  const extVerLabel = (currentExtVersion ?? "").trim() || "未知";
  const coreVerLabel =
    typeof ver.core_version === "string" && ver.core_version.trim()
      ? ver.core_version.trim()
      : "未知";
  return {
    status: restartRequired ? "incompatible" : "compatible",
    compatible: !restartRequired,
    restartRequired,
    reason: restartRequired
      ? `插件 ${extVerLabel} · 核心 ${coreVerLabel}（${reasons.join("；")}），需重启插件。`
      : null,
    coreVersion: ver.core_version,
    schemaVersion: ver.schema_version,
    protocolVersion: ver.protocol_version,
    minExtensionVersion: minExt || null,
    runtimeVersionId: ver.runtime_version_id ?? null,
  };
}

export function validateSourceCheckout(
  sourcePath: string
): { ok: true; resolvedPath: string } | { ok: false; message: string } {
  const trimmed = (sourcePath ?? "").trim();
  if (!trimmed) {
    return { ok: false, message: "未配置 lordOfAgent.sourcePath。" };
  }
  const resolvedPath = path.resolve(trimmed);
  try {
    if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isDirectory()) {
      return {
        ok: false,
        message: `源码目录不存在或不是文件夹：${resolvedPath}`,
      };
    }
    const hubPy = path.join(resolvedPath, "core", "hub.py");
    const pkgDir = path.join(resolvedPath, "core", "lordofagent");
    const hooksDir = path.join(resolvedPath, "hooks");
    if (
      !fs.existsSync(hubPy) ||
      !fs.statSync(hubPy).isFile() ||
      !fs.existsSync(pkgDir) ||
      !fs.statSync(pkgDir).isDirectory() ||
      !fs.existsSync(hooksDir) ||
      !fs.statSync(hooksDir).isDirectory()
    ) {
      return {
        ok: false,
        message: `源码目录结构不完整（需包含 core/hub.py、core/lordofagent 与 hooks）：${resolvedPath}`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      message: `无法访问源码目录 ${resolvedPath}：${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
  return { ok: true, resolvedPath };
}

export interface SourceVersionsInfo {
  coreVersion: string;
  extVersion: string;
  schemaPath: string;
  packageJsonPath: string;
}

export type ReadSourceVersionsResult =
  | ({ ok: true } & SourceVersionsInfo)
  | { ok: false; stage: "invalid_source"; message: string };

export type RequiredConfigCheckResult =
  | {
      ok: true;
      required: boolean;
      configDir: string;
      profilePath: string;
    }
  | {
      ok: false;
      stage: "missing_config";
      configDir: string;
      profilePath: string;
      message: string;
    };

export interface AcceptedBuildManifest {
  version: string;
  vsix_sha256: string;
  tree_sha256: string;
  runtime_version_id?: string;
  accepted_by?: string;
  accepted_at?: string;
}

export type VerifyAcceptedBuildResult =
  | {
      ok: true;
      acceptedPath: string;
      vsixPath: string;
      manifestPath: string | null;
      accepted: AcceptedBuildManifest;
      computedTreeSha256: string;
      computedVsixSha256: string;
    }
  | {
      ok: false;
      stage: "unaccepted_build";
      message: string;
    };

function isManagedBootShimName(name: string): boolean {
  return name === "_shim_boot.py" || BOOT_SHIM_NAME_RE.test(name);
}

/**
 * Resolve the effective user config directory from explicit path, LORDOFAGENT_CONFIG_DIR, or OS default.
 */
export function resolveEffectiveConfigDir(
  explicitConfigDir?: string,
  platformOverride: NodeJS.Platform = process.platform
): string {
  const cleanExplicit = (explicitConfigDir ?? "").trim();
  if (cleanExplicit) {
    return path.resolve(cleanExplicit);
  }
  const fromEnv = (process.env.LORDOFAGENT_CONFIG_DIR ?? "").trim();
  if (fromEnv) {
    return path.resolve(fromEnv);
  }
  if (platformOverride === "win32") {
    const localAppData = (process.env.LOCALAPPDATA ?? "").trim();
    if (localAppData) {
      return path.join(localAppData, "LordOfAgent", "config");
    }
    return path.join(os.homedir(), "AppData", "Local", "LordOfAgent", "config");
  }
  if (platformOverride === "darwin") {
    return path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "LordOfAgent",
      "config"
    );
  }
  return path.join(os.homedir(), ".config", "lordofagent");
}

/**
 * Read target CORE_VERSION from schema.py and extension version from extension/package.json.
 */
export function readSourceVersions(sourcePath: string): ReadSourceVersionsResult {
  const resolvedSource = path.resolve(sourcePath);
  const schemaPath = path.join(
    resolvedSource,
    "core",
    "lordofagent",
    "schema.py"
  );
  let schemaRaw: string;
  try {
    if (!fs.existsSync(schemaPath) || !fs.statSync(schemaPath).isFile()) {
      return {
        ok: false,
        stage: "invalid_source",
        message: `缺少核心版本定义文件：${schemaPath}`,
      };
    }
    schemaRaw = fs.readFileSync(schemaPath, "utf8");
  } catch (err) {
    return {
      ok: false,
      stage: "invalid_source",
      message: `无法读取核心版本文件 ${schemaPath}：${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  const verMatch = CORE_VERSION_RE.exec(schemaRaw);
  const coreVersion = verMatch ? verMatch[1].trim() : "";
  if (!coreVersion || !parseSemver(coreVersion)) {
    return {
      ok: false,
      stage: "invalid_source",
      message: `无法从 ${schemaPath} 解析有效的 CORE_VERSION（当前值：${
        coreVersion || "<缺失>"
      }）。`,
    };
  }

  const packageJsonPath = path.join(resolvedSource, "extension", "package.json");
  let pkgRaw: string;
  try {
    if (
      !fs.existsSync(packageJsonPath) ||
      !fs.statSync(packageJsonPath).isFile()
    ) {
      return {
        ok: false,
        stage: "invalid_source",
        message: `缺少插件版本文件：${packageJsonPath}`,
      };
    }
    pkgRaw = fs.readFileSync(packageJsonPath, "utf8").replace(/^\uFEFF/, "");
  } catch (err) {
    return {
      ok: false,
      stage: "invalid_source",
      message: `无法读取插件版本文件 ${packageJsonPath}：${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  let pkgParsed: unknown;
  try {
    pkgParsed = JSON.parse(pkgRaw);
  } catch (err) {
    return {
      ok: false,
      stage: "invalid_source",
      message: `${packageJsonPath} 不是有效的 JSON：${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  if (
    !pkgParsed ||
    typeof pkgParsed !== "object" ||
    Array.isArray(pkgParsed)
  ) {
    return {
      ok: false,
      stage: "invalid_source",
      message: `${packageJsonPath} 根对象无效。`,
    };
  }

  const rawExtVer = (pkgParsed as { version?: unknown }).version;
  const extVersion = typeof rawExtVer === "string" ? rawExtVer.trim() : "";
  if (!extVersion || !parseSemver(extVersion)) {
    return {
      ok: false,
      stage: "invalid_source",
      message: `无法从 ${packageJsonPath} 解析有效的 version（当前值：${
        extVersion || "<缺失>"
      }）。`,
    };
  }

  return {
    ok: true,
    coreVersion,
    extVersion,
    schemaPath,
    packageJsonPath,
  };
}

/**
 * Verify that v0.8+ target core versions have a readable profile.json in the effective config dir.
 */
export function checkRequiredConfigForTargetVersion(
  targetCoreVersion: string,
  configDir?: string
): RequiredConfigCheckResult {
  const effectiveDir = resolveEffectiveConfigDir(configDir);
  const profilePath = path.join(effectiveDir, "profile.json");
  if (!parseSemver(targetCoreVersion) || compareSemver(targetCoreVersion, "0.8.0") < 0) {
    return {
      ok: true,
      required: false,
      configDir: effectiveDir,
      profilePath,
    };
  }

  try {
    const stat = fs.lstatSync(profilePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error("profile.json is not a regular file");
    }
    const raw = fs.readFileSync(profilePath, "utf8");
    if (!raw.trim()) {
      throw new Error("profile.json is empty");
    }
    return {
      ok: true,
      required: true,
      configDir: effectiveDir,
      profilePath,
    };
  } catch {
    return {
      ok: false,
      stage: "missing_config",
      configDir: effectiveDir,
      profilePath,
      message: `目标核心版本 ${targetCoreVersion} 需要 v0.8+ 配置文件，但未找到或无法读取 ${profilePath}。新用户可先初始化配置，已有旧版配置的用户请先运行 \`hub profile import-legacy --apply\` 完成迁移后再热更新。`,
    };
  }
}

function collectRuntimePyFiles(
  baseDir: string,
  relPrefix: string,
  isHooksDir: boolean,
  out: Array<{ rel: string; fullPath: string }>
): void {
  const entries = fs.readdirSync(baseDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    if (RUNTIME_EXCLUDE_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = path.join(baseDir, entry.name);
    const rel = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      collectRuntimePyFiles(fullPath, rel, isHooksDir, out);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".py")) {
      continue;
    }
    if (isHooksDir && isManagedBootShimName(entry.name)) {
      continue;
    }
    out.push({ rel, fullPath });
  }
}

/**
 * Compute deterministic SHA-256 digest of source runtime files matching runtime_deploy.py and stageRuntime.js.
 */
export function computeSourceRuntimeTreeSha256(sourcePath: string): string {
  const resolvedSource = path.resolve(sourcePath);
  const files: Array<{ rel: string; fullPath: string }> = [];

  const hubPyPath = path.join(resolvedSource, "core", "hub.py");
  let hubStat: fs.Stats;
  try {
    hubStat = fs.lstatSync(hubPyPath);
  } catch {
    throw new Error(`Missing core entrypoint: ${hubPyPath}`);
  }
  if (hubStat.isSymbolicLink() || !hubStat.isFile()) {
    throw new Error(`Invalid core entrypoint (not a regular file): ${hubPyPath}`);
  }
  files.push({ rel: "core/hub.py", fullPath: hubPyPath });

  const relayPyPath = path.join(resolvedSource, "core", "_statusline_relay.py");
  try {
    const relayStat = fs.lstatSync(relayPyPath);
    if (!relayStat.isSymbolicLink() && relayStat.isFile()) {
      files.push({ rel: "core/_statusline_relay.py", fullPath: relayPyPath });
    }
  } catch {
    // Optional on pre-0.8.3 source trees.
  }

  const pkgDir = path.join(resolvedSource, "core", "lordofagent");
  let pkgStat: fs.Stats;
  try {
    pkgStat = fs.lstatSync(pkgDir);
  } catch {
    throw new Error(`Missing runtime package directory: ${pkgDir}`);
  }
  if (pkgStat.isSymbolicLink() || !pkgStat.isDirectory()) {
    throw new Error(`Invalid runtime package directory: ${pkgDir}`);
  }
  collectRuntimePyFiles(pkgDir, "core/lordofagent", false, files);

  const hooksDir = path.join(resolvedSource, "hooks");
  let hooksStat: fs.Stats;
  try {
    hooksStat = fs.lstatSync(hooksDir);
  } catch {
    throw new Error(`Missing runtime hooks directory: ${hooksDir}`);
  }
  if (hooksStat.isSymbolicLink() || !hooksStat.isDirectory()) {
    throw new Error(`Invalid runtime hooks directory: ${hooksDir}`);
  }
  collectRuntimePyFiles(hooksDir, "hooks", true, files);

  const executorsDir = path.join(resolvedSource, "executors");
  let execDirStat: fs.Stats;
  try {
    execDirStat = fs.lstatSync(executorsDir);
  } catch {
    throw new Error(`Missing runtime executors directory: ${executorsDir}`);
  }
  if (execDirStat.isSymbolicLink() || !execDirStat.isDirectory()) {
    throw new Error(`Invalid runtime executors directory: ${executorsDir}`);
  }
  for (const exeName of RUNTIME_EXECUTOR_FILES) {
    const exePath = path.join(executorsDir, exeName);
    let exeStat: fs.Stats;
    try {
      exeStat = fs.lstatSync(exePath);
    } catch {
      throw new Error(`Missing runtime executor file: ${exePath}`);
    }
    if (exeStat.isSymbolicLink() || !exeStat.isFile()) {
      throw new Error(`Invalid runtime executor file: ${exePath}`);
    }
    files.push({ rel: `executors/${exeName}`, fullPath: exePath });
  }

  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  const treeLines: string[] = [];
  for (const item of files) {
    const raw = fs.readFileSync(item.fullPath);
    const fileSha256 = crypto.createHash("sha256").update(raw).digest("hex");
    treeLines.push(`${item.rel}:${fileSha256}\n`);
  }
  return crypto
    .createHash("sha256")
    .update(treeLines.join(""), "utf8")
    .digest("hex");
}

/**
 * Verify .work/accepted_build.json, live runtime tree_sha256, optional staged manifest, and VSIX sha256.
 */
export function verifyAcceptedBuild(
  sourcePath: string,
  targetCoreVersion: string,
  targetExtVersion: string
): VerifyAcceptedBuildResult {
  const resolvedSource = path.resolve(sourcePath);
  const acceptedPath = path.join(resolvedSource, ".work", "accepted_build.json");

  let rawText: string;
  try {
    const st = fs.lstatSync(acceptedPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        ok: false,
        stage: "unaccepted_build",
        message: `未验收的构建：${acceptedPath} 不是有效文件。`,
      };
    }
    rawText = fs.readFileSync(acceptedPath, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return {
      ok: false,
      stage: "unaccepted_build",
      message: `未找到验收清单 ${acceptedPath}，拒绝从未验收源码目录热更新。`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      stage: "unaccepted_build",
      message: `验收清单 ${acceptedPath} 不是有效的 JSON：${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      stage: "unaccepted_build",
      message: `验收清单 ${acceptedPath} 根对象必须是 JSON 对象。`,
    };
  }

  const obj = parsed as Record<string, unknown>;
  const version = typeof obj.version === "string" ? obj.version.trim() : "";
  const vsixSha256 =
    typeof obj.vsix_sha256 === "string" ? obj.vsix_sha256.trim() : "";
  const treeSha256 =
    typeof obj.tree_sha256 === "string" ? obj.tree_sha256.trim() : "";

  if (!version || !parseSemver(version)) {
    return {
      ok: false,
      stage: "unaccepted_build",
      message: `验收清单 ${acceptedPath} 缺少或包含无效的 version 字段。`,
    };
  }
  if (!SHA256_HEX_RE.test(vsixSha256)) {
    return {
      ok: false,
      stage: "unaccepted_build",
      message: `验收清单 ${acceptedPath} 缺少或包含无效的 vsix_sha256（需 64 位十六进制 SHA-256）。`,
    };
  }
  if (!SHA256_HEX_RE.test(treeSha256)) {
    return {
      ok: false,
      stage: "unaccepted_build",
      message: `验收清单 ${acceptedPath} 缺少或包含无效的 tree_sha256（需 64 位十六进制 SHA-256）。`,
    };
  }

  if (
    version !== targetCoreVersion.trim() ||
    version !== targetExtVersion.trim()
  ) {
    return {
      ok: false,
      stage: "unaccepted_build",
      message: `验收版本不匹配：accepted_build.version=${version}，schema.py CORE_VERSION=${targetCoreVersion}，extension/package.json version=${targetExtVersion}。`,
    };
  }

  let computedTreeSha256: string;
  try {
    computedTreeSha256 = computeSourceRuntimeTreeSha256(resolvedSource);
  } catch (err) {
    return {
      ok: false,
      stage: "unaccepted_build",
      message: `无法计算源码运行时摘要 tree_sha256：${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  if (computedTreeSha256.toLowerCase() !== treeSha256.toLowerCase()) {
    return {
      ok: false,
      stage: "unaccepted_build",
      message: `源码运行时 tree_sha256 与验收清单不匹配：期望 ${treeSha256}，实际 ${computedTreeSha256}（源码可能包含未验收修改）。`,
    };
  }

  const manifestPath = path.join(
    resolvedSource,
    "extension",
    "runtime",
    "manifest.json"
  );
  let resolvedManifestPath: string | null = null;
  if (fs.existsSync(manifestPath)) {
    let manifestParsed: unknown;
    try {
      const st = fs.lstatSync(manifestPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return {
          ok: false,
          stage: "unaccepted_build",
          message: `已打包运行时清单 ${manifestPath} 不是有效文件。`,
        };
      }
      manifestParsed = JSON.parse(
        fs.readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, "")
      );
    } catch (err) {
      return {
        ok: false,
        stage: "unaccepted_build",
        message: `无法读取或解析 ${manifestPath}：${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
    const manifestTree =
      manifestParsed &&
      typeof manifestParsed === "object" &&
      !Array.isArray(manifestParsed) &&
      typeof (manifestParsed as { tree_sha256?: unknown }).tree_sha256 ===
        "string"
        ? String((manifestParsed as { tree_sha256: string }).tree_sha256).trim()
        : "";
    if (!SHA256_HEX_RE.test(manifestTree)) {
      return {
        ok: false,
        stage: "unaccepted_build",
        message: `${manifestPath} 缺少或包含无效的 tree_sha256。`,
      };
    }
    if (manifestTree.toLowerCase() !== treeSha256.toLowerCase()) {
      return {
        ok: false,
        stage: "unaccepted_build",
        message: `extension/runtime/manifest.json 的 tree_sha256（${manifestTree}）与验收清单（${treeSha256}）不匹配。`,
      };
    }
    resolvedManifestPath = manifestPath;
  }

  const vsixPath = path.join(
    resolvedSource,
    "extension",
    `lordofagent-${version}.vsix`
  );
  let vsixBytes: Buffer;
  try {
    const st = fs.lstatSync(vsixPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        ok: false,
        stage: "unaccepted_build",
        message: `已验收 VSIX 文件无效（不是常规文件）：${vsixPath}`,
      };
    }
    vsixBytes = fs.readFileSync(vsixPath);
  } catch {
    return {
      ok: false,
      stage: "unaccepted_build",
      message: `缺少已验收的 VSIX 安装包：${vsixPath}`,
    };
  }

  const computedVsixSha256 = crypto
    .createHash("sha256")
    .update(vsixBytes)
    .digest("hex");
  if (computedVsixSha256.toLowerCase() !== vsixSha256.toLowerCase()) {
    return {
      ok: false,
      stage: "unaccepted_build",
      message: `VSIX 摘要 vsix_sha256 不匹配（${vsixPath}）：期望 ${vsixSha256}，实际 ${computedVsixSha256}。`,
    };
  }

  const accepted: AcceptedBuildManifest = {
    version,
    vsix_sha256: vsixSha256.toLowerCase(),
    tree_sha256: treeSha256.toLowerCase(),
    ...(typeof obj.runtime_version_id === "string"
      ? { runtime_version_id: obj.runtime_version_id }
      : {}),
    ...(typeof obj.accepted_by === "string"
      ? { accepted_by: obj.accepted_by }
      : {}),
    ...(typeof obj.accepted_at === "string"
      ? { accepted_at: obj.accepted_at }
      : {}),
  };

  return {
    ok: true,
    acceptedPath,
    vsixPath,
    manifestPath: resolvedManifestPath,
    accepted,
    computedTreeSha256,
    computedVsixSha256,
  };
}

/**
 * Pure read-only lookup for a verified accepted VSIX upgrade when extension < deployed core.
 */
export function findAcceptedUpgradableBuild(
  sourcePath: string,
  currentExtVersion: string,
  deployedCoreVersion: string | null
): { version: string; vsixPath: string } | null {
  try {
    const trimmedSource =
      typeof sourcePath === "string" ? sourcePath.trim() : "";
    if (!trimmedSource) {
      return null;
    }
    const cleanExtVer =
      typeof currentExtVersion === "string" ? currentExtVersion.trim() : "";
    const cleanCoreVer =
      typeof deployedCoreVersion === "string" ? deployedCoreVersion.trim() : "";
    if (
      !cleanExtVer ||
      !cleanCoreVer ||
      !parseSemver(cleanExtVer) ||
      !parseSemver(cleanCoreVer)
    ) {
      return null;
    }
    if (compareSemver(cleanCoreVer, cleanExtVer) <= 0) {
      return null;
    }
    const validation = validateSourceCheckout(trimmedSource);
    if (!validation.ok) {
      return null;
    }
    const sv = readSourceVersions(validation.resolvedPath);
    if (!sv.ok) {
      return null;
    }
    const acceptedCheck = verifyAcceptedBuild(
      validation.resolvedPath,
      sv.coreVersion,
      sv.extVersion
    );
    if (!acceptedCheck.ok) {
      return null;
    }
    if (
      !parseSemver(acceptedCheck.accepted.version) ||
      compareSemver(acceptedCheck.accepted.version, cleanExtVer) <= 0
    ) {
      return null;
    }
    return {
      version: acceptedCheck.accepted.version,
      vsixPath: acceptedCheck.vsixPath,
    };
  } catch {
    return null;
  }
}

export class RuntimePointerWatcher extends EventEmitter {
  private runtimeDir: string;
  private watcher: fs.FSWatcher | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(runtimeDir: string, private readonly debounceMs = 120) {
    super();
    this.runtimeDir = runtimeDir;
    this.tryAttach(false);
  }

  updateRuntimeDir(nextRuntimeDir: string): void {
    if (path.resolve(nextRuntimeDir) === path.resolve(this.runtimeDir)) {
      this.ensureAttached();
      return;
    }
    this.runtimeDir = nextRuntimeDir;
    this.closeWatcher();
    this.ensureAttached();
  }

  ensureAttached(): void {
    this.tryAttach(true);
  }

  private tryAttach(emitOnAttach: boolean): void {
    if (this.disposed || this.watcher) {
      return;
    }
    try {
      if (!fs.existsSync(this.runtimeDir) || !fs.statSync(this.runtimeDir).isDirectory()) {
        return;
      }
      this.watcher = fs.watch(
        this.runtimeDir,
        { persistent: false },
        (_eventType, filename) => {
          const name = filename ? filename.toString() : "";
          if (name && name !== "current.json") {
            return;
          }
          this.scheduleEmit();
        }
      );
      this.watcher.on("error", () => {
        this.closeWatcher();
      });
      if (emitOnAttach) {
        queueMicrotask(() => {
          if (!this.disposed) {
            this.emit("change");
          }
        });
      }
    } catch {
      this.closeWatcher();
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
      this.debounceTimer = null;
      if (!this.disposed) {
        this.emit("change");
      }
    }, this.debounceMs);
  }

  private closeWatcher(): void {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.closeWatcher();
    this.removeAllListeners();
  }
}

export interface HotUpdateControllerDeps {
  hubClient: HubClient;
  getExtensionVersion: () => string;
  refreshHubClientConfig: () => void;
  onAfterRuntimeDeploy: () => Promise<CoreCompatibilityStatus | null>;
  getConfigDir?: () => string;
  getCoreVersion?: () => Promise<string | null | undefined>;
}

async function resolveCurrentCoreVersion(
  deps: HotUpdateControllerDeps
): Promise<string> {
  try {
    if (typeof deps.getCoreVersion === "function") {
      const ver = await deps.getCoreVersion();
      return typeof ver === "string" && ver.trim() ? ver.trim() : "未知";
    }
    const clientAny = deps.hubClient as unknown as {
      version?: () => Promise<HubVersionResult>;
      getVersion?: () => Promise<HubVersionResult | string | null | undefined>;
    };
    if (typeof clientAny.version === "function") {
      const res = await clientAny.version();
      if (
        res &&
        res.ok &&
        typeof res.core_version === "string" &&
        res.core_version.trim()
      ) {
        return res.core_version.trim();
      }
      return "未知";
    }
    if (typeof clientAny.getVersion === "function") {
      const res = await clientAny.getVersion();
      if (typeof res === "string" && res.trim()) {
        return res.trim();
      }
      if (
        res &&
        typeof res === "object" &&
        "ok" in res &&
        res.ok &&
        typeof res.core_version === "string" &&
        res.core_version.trim()
      ) {
        return res.core_version.trim();
      }
      return "未知";
    }
  } catch {
    return "未知";
  }
  return "未知";
}

export class HotUpdateController {
  private inFlight = false;

  constructor(private readonly deps: HotUpdateControllerDeps) {}

  async runHotUpdate(): Promise<HotUpdateResult> {
    if (this.inFlight) {
      const msg = "热更新正在进行中，请稍候。";
      void vscode.window.showInformationMessage(msg);
      return {
        ok: false,
        stage: "in_flight",
        message: msg,
      };
    }

    this.inFlight = true;
    try {
      const cfg = vscode.workspace.getConfiguration("lordOfAgent");
      const rawSource = cfg.inspect<string>("sourcePath")?.globalValue;
      const sourcePath = typeof rawSource === "string" ? rawSource.trim() : "";

      if (!sourcePath) {
        const msg =
          "请先在用户设置中配置 lordOfAgent.sourcePath（本地 LordOfAgent 源码目录，例如 C:\\path\\to\\LordOfAgent），再执行热更新。";
        void (async () => {
          const choice = await vscode.window.showInformationMessage(msg, "打开设置");
          if (choice === "打开设置") {
            await vscode.commands.executeCommand(
              "workbench.action.openSettings",
              "lordOfAgent.sourcePath"
            );
          }
        })();
        return {
          ok: false,
          stage: "source_not_configured",
          message: msg,
        };
      }

      const validation = validateSourceCheckout(sourcePath);
      if (!validation.ok) {
        void vscode.window.showErrorMessage(`热更新失败：${validation.message}`);
        return {
          ok: false,
          stage: "invalid_source",
          message: validation.message,
        };
      }

      const sourceVersions = readSourceVersions(validation.resolvedPath);
      if (!sourceVersions.ok) {
        void vscode.window.showErrorMessage(
          `热更新失败：${sourceVersions.message}`
        );
        return {
          ok: false,
          stage: "invalid_source",
          message: sourceVersions.message,
        };
      }

      const envConfigDir = (process.env.LORDOFAGENT_CONFIG_DIR ?? "").trim();
      const injectedConfigDir = this.deps.getConfigDir
        ? (this.deps.getConfigDir() ?? "").trim()
        : "";
      const effectiveConfigDir = envConfigDir
        ? path.resolve(envConfigDir)
        : injectedConfigDir
        ? path.resolve(injectedConfigDir)
        : resolveEffectiveConfigDir();

      const configCheck = checkRequiredConfigForTargetVersion(
        sourceVersions.coreVersion,
        effectiveConfigDir
      );
      if (!configCheck.ok) {
        void vscode.window.showErrorMessage(`热更新已阻止：${configCheck.message}`);
        return {
          ok: false,
          stage: "missing_config",
          message: configCheck.message,
        };
      }

      const acceptedCheck = verifyAcceptedBuild(
        validation.resolvedPath,
        sourceVersions.coreVersion,
        sourceVersions.extVersion
      );
      if (!acceptedCheck.ok) {
        void vscode.window.showErrorMessage(
          `热更新已阻止：${acceptedCheck.message}`
        );
        return {
          ok: false,
          stage: "unaccepted_build",
          message: acceptedCheck.message,
        };
      }

      const currentExtVersion =
        (this.deps.getExtensionVersion() ?? "").trim() || "未知";
      const currentCoreVersion = await resolveCurrentCoreVersion(this.deps);
      const confirmMsg = `确认执行热更新至 v${sourceVersions.extVersion}（核心 ${sourceVersions.coreVersion}）？`;
      const confirmDetail = [
        `当前插件 ${currentExtVersion} -> ${sourceVersions.extVersion}`,
        `当前核心 ${currentCoreVersion} -> ${sourceVersions.coreVersion}`,
        `源码目录：${validation.resolvedPath}`,
        `已验收构建：version=${acceptedCheck.accepted.version}，tree_sha256=${acceptedCheck.accepted.tree_sha256.slice(0, 12)}…，vsix_sha256=${acceptedCheck.accepted.vsix_sha256.slice(0, 12)}…`,
      ].join("\n");
      const modalChoice = await vscode.window.showWarningMessage(
        confirmMsg,
        { modal: true, detail: confirmDetail },
        HOT_UPDATE_CONFIRM_LABEL
      );
      if (modalChoice !== HOT_UPDATE_CONFIRM_LABEL) {
        return {
          ok: false,
          stage: "cancelled",
          message: "用户取消了热更新。",
        };
      }

      let deployRes;
      try {
        deployRes = await this.deps.hubClient.deployRuntimeApplyFromSource(
          validation.resolvedPath
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`运行时部署失败：${msg}`);
        return {
          ok: false,
          stage: "deploy_failed",
          message: msg,
        };
      }

      if (!deployRes.ok) {
        const msg = deployRes.message || deployRes.error || "未知部署错误";
        void vscode.window.showErrorMessage(`运行时部署失败：${msg}`);
        return {
          ok: false,
          stage: "deploy_failed",
          message: msg,
        };
      }

      this.deps.refreshHubClientConfig();
      const compat = await this.deps.onAfterRuntimeDeploy();
      const activeCoreHubPath = path.resolve(this.deps.hubClient.getCoreHubPath());
      const deployedShimPath = path.resolve(deployRes.dest_dir, "core", "hub.py");
      const activeRuntimeVersionId = compat?.runtimeVersionId ?? null;
      const pathsMatch =
        normalizeFsPathForCompare(activeCoreHubPath) ===
        normalizeFsPathForCompare(deployedShimPath);
      const versionMismatch =
        compat !== null &&
        compat.status !== "unknown" &&
        activeRuntimeVersionId !== deployRes.version_id;
      const activeCoreOverridden = !pathsMatch || versionMismatch;
      const activeCoreVerified = Boolean(
        compat && compat.status !== "unknown" && !activeCoreOverridden
      );
      const rawCoreHubGlobal = cfg.inspect<string>("coreHubPath")?.globalValue;
      const cleanCoreHubGlobal =
        typeof rawCoreHubGlobal === "string" ? rawCoreHubGlobal.trim() : "";
      const envCoreHub = (process.env.LORDOFAGENT_CORE_HUB_PATH ?? "").trim();
      const overrideHint = cleanCoreHubGlobal
        ? `请清空用户设置 lordOfAgent.coreHubPath（或将其改指 ${deployedShimPath}）`
        : envCoreHub
        ? `请取消环境变量 LORDOFAGENT_CORE_HUB_PATH（当前为 ${envCoreHub}）`
        : `请检查 lordOfAgent.coreHubPath 或环境变量 LORDOFAGENT_CORE_HUB_PATH（应指向 ${deployedShimPath}）`;
      const overrideWarning = activeCoreOverridden
        ? `已部署新运行时 ${deployRes.version_id} 到 ${deployedShimPath}，但当前扩展仍在使用覆盖路径 ${activeCoreHubPath}（runtime_version_id=${activeRuntimeVersionId ?? "null"}）。${overrideHint}，以便新运行时实际生效。`
        : null;
      const showOverrideWarning = (msg: string): void => {
        void (async () => {
          const choice = await vscode.window.showWarningMessage(msg, "打开设置");
          if (choice === "打开设置") {
            await vscode.commands.executeCommand(
              "workbench.action.openSettings",
              "lordOfAgent.coreHubPath"
            );
          }
        })();
      };

      const newerVsix =
        parseSemver(currentExtVersion) &&
        compareSemver(acceptedCheck.accepted.version, currentExtVersion) > 0
          ? {
              filePath: acceptedCheck.vsixPath,
              version: acceptedCheck.accepted.version,
            }
          : null;

      if (newerVsix) {
        try {
          await vscode.commands.executeCommand(
            "workbench.extensions.command.installFromVSIX",
            vscode.Uri.file(newerVsix.filePath)
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          void vscode.window.showErrorMessage(
            `运行时已更新至 ${deployRes.version_id}，但安装插件 ${newerVsix.version} 失败（未重启插件）：${msg}`
          );
          return {
            ok: false,
            stage: "vsix_install_failed",
            message: msg,
          };
        }

        if (activeCoreOverridden) {
          showOverrideWarning(
            `运行时已部署至 ${deployRes.version_id}（到 ${deployedShimPath}），新版插件 ${newerVsix.version} 已安装；请点击 VS Code 右下角通知中的「Restart Extensions」按钮（或在扩展面板中点击重启扩展）以完成插件切换。但注意：当前扩展仍在使用覆盖路径 ${activeCoreHubPath}（runtime_version_id=${activeRuntimeVersionId ?? "null"}），${overrideHint}，以便新运行时实际生效。`
          );
        } else if (!compat || compat.status === "unknown") {
          void vscode.window.showWarningMessage(
            `运行时已部署至 ${deployRes.version_id}，新版插件 ${newerVsix.version} 已安装。请点击 VS Code 右下角通知中的「Restart Extensions」按钮（或在扩展面板中点击重启扩展）完成切换；但当前未能校验实际加载的核心运行时版本，重启后请检查核心路径或重试。`
          );
        } else {
          void vscode.window.showInformationMessage(
            `运行时已更新至 ${deployRes.version_id}，新版插件 ${newerVsix.version} 已安装。请点击 VS Code 右下角通知中的「Restart Extensions」按钮（或在扩展面板中点击重启扩展）以在不关闭终端的情况下完成切换。`
          );
        }
        return {
          ok: true,
          runtimeChanged: deployRes.changed,
          runtimeVersionId: deployRes.version_id,
          vsixInstalled: newerVsix.version,
          extensionRestarted: false,
          restartPromptShown: true,
          activeCoreHubPath,
          activeRuntimeVersionId,
          activeCoreOverridden,
          activeCoreVerified,
          overrideWarning,
        };
      }

      if (overrideWarning) {
        showOverrideWarning(overrideWarning);
      }
      if (compat?.restartRequired) {
        const warnMsg =
          compat.reason ?? "核心运行时版本高于当前插件支持范围，需重启插件。";
        void (async () => {
          const choice = await vscode.window.showWarningMessage(
            warnMsg,
            "打开扩展面板"
          );
          if (choice === "打开扩展面板") {
            await vscode.commands.executeCommand(
              "workbench.extensions.search",
              "@id:lordofagent.lordofagent"
            );
          }
        })();
      } else if (!activeCoreOverridden) {
        if (!compat || compat.status === "unknown") {
          void vscode.window.showWarningMessage(
            `运行时已部署至 ${deployRes.version_id}，但未能校验当前插件实际加载的核心版本，请检查核心路径或重试。`
          );
        } else if (deployRes.changed) {
          void vscode.window.showInformationMessage(
            `运行时已热更新至 ${deployRes.version_id}（仅 Python 变更，无需重启插件）。`
          );
        } else {
          void vscode.window.showInformationMessage(
            `已是最新版本（运行时 ${deployRes.version_id} 与插件 ${currentExtVersion} 均无变更）。`
          );
        }
      }

      return {
        ok: true,
        runtimeChanged: deployRes.changed,
        runtimeVersionId: deployRes.version_id,
        vsixInstalled: null,
        extensionRestarted: false,
        restartRequired: Boolean(compat?.restartRequired),
        activeCoreHubPath,
        activeRuntimeVersionId,
        activeCoreOverridden,
        activeCoreVerified,
        overrideWarning,
      };
    } finally {
      this.inFlight = false;
    }
  }
}
