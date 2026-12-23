import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

export const UI_AUTH_URL_ENV = "LORDOFAGENT_UI_AUTH_URL";
export const UI_AUTH_TOKEN_ENV = "LORDOFAGENT_UI_AUTH_TOKEN";

export interface UiAuthTokenMintInput {
  action: string;
  target: string;
  contentDigest: string;
  destination?: string;
  resources?: unknown;
  operationDigest?: string;
  ttlMs?: number;
}

export interface UiAuthTokenGrant {
  url: string;
  token: string;
  expiresAtMs: number;
  operationDigest: string;
}

interface StoredTokenEntry {
  action: string;
  target: string;
  contentDigest: string;
  operationDigest: string;
  requireOperationDigest: boolean;
  expiresAtMs: number;
}

export function normalizeDigestPath(pathValue?: string | null): string {
  if (pathValue === null || pathValue === undefined) {
    return "";
  }
  let raw = String(pathValue).trim();
  if (!raw) {
    return "";
  }
  if (raw === "~") {
    raw = os.homedir();
  } else if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    raw = path.join(os.homedir(), raw.slice(2));
  }
  let resolved = path.resolve(raw);
  if (process.platform === "win32") {
    // Expand Windows 8.3 short path components (e.g. ADMINI~1.DES from os.tmpdir())
    // so digests match Python's Path.resolve() identically.
    if (resolved.includes("~")) {
      let probe = resolved;
      const tail: string[] = [];
      while (probe) {
        try {
          const realBase = fs.realpathSync.native(probe);
          resolved = tail.length > 0 ? path.join(realBase, ...tail.reverse()) : realBase;
          break;
        } catch {
          const parent = path.dirname(probe);
          if (parent === probe) {
            break;
          }
          tail.push(path.basename(probe));
          probe = parent;
        }
      }
    }
    resolved = resolved.toLowerCase();
    const stripped = resolved.replace(/[\\/]+$/, "");
    if (stripped.length === 2 && stripped[1] === ":") {
      return `${stripped}\\`;
    }
    return stripped;
  }
  if (resolved === "/") {
    return "/";
  }
  return resolved.replace(/\/+$/, "");
}

function canonicalizeOperationResource(value: unknown): unknown {
  if (value === null || value === undefined || typeof value === "boolean" || typeof value === "string") {
    return value === undefined ? null : value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return null;
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeOperationResource(item));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0
    )) {
      out[key] = canonicalizeOperationResource(
        (value as Record<string, unknown>)[key]
      );
    }
    return out;
  }
  return String(value);
}

/**
 * Deterministic canonical JSON matching Python json.dumps(..., sort_keys=True, separators=(",", ":"), ensure_ascii=False),
 * including lexicographical ordering for numeric-looking object keys ("0", "10", "2").
 */
export function canonicalJsonStringify(value: unknown): string {
  const canon = canonicalizeOperationResource(value);
  if (canon === null) {
    return "null";
  }
  if (typeof canon === "boolean" || typeof canon === "string") {
    return JSON.stringify(canon);
  }
  if (typeof canon === "number") {
    return JSON.stringify(canon);
  }
  if (Array.isArray(canon)) {
    return `[${canon.map((item) => canonicalJsonStringify(item)).join(",")}]`;
  }
  if (typeof canon === "object") {
    const obj = canon as Record<string, unknown>;
    const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`);
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(String(canon));
}

export function computeOperationDigest(input: {
  action: string;
  destination: string;
  resources?: unknown;
}): string {
  const payload = {
    action: String(input.action ?? ""),
    destination: String(input.destination ?? ""),
    resources: canonicalizeOperationResource(
      input.resources === undefined ? null : input.resources
    ),
    v: 1,
  };
  const raw = canonicalJsonStringify(payload);
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

export function computeSnapshotDigest(
  snapshot: Record<string, unknown> | null | undefined
): string | null {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return null;
  }
  const rawTurns = Array.isArray(snapshot.turns) ? snapshot.turns : [];
  const normTurns = Array.from(
    new Set(rawTurns.map((x) => Math.trunc(Number(x))).filter((n) => Number.isFinite(n)))
  ).sort((a, b) => a - b);
  const payload = {
    item_id: String(snapshot.item_id ?? ""),
    mode: String(snapshot.mode ?? ""),
    rendered_text: String(snapshot.rendered_text ?? ""),
    source_key: String(snapshot.source_key ?? ""),
    source_turn_fp:
      snapshot.source_turn_fp !== undefined && snapshot.source_turn_fp !== null
        ? String(snapshot.source_turn_fp)
        : null,
    target_key: String(snapshot.target_key ?? ""),
    turns: normTurns,
  };
  return crypto
    .createHash("sha256")
    .update(canonicalJsonStringify(payload), "utf8")
    .digest("hex");
}

export function canonicalizeEvidenceIdentities(
  evidenceFiles?: ReadonlyArray<{ path?: string; full?: boolean } | string> | null
): Array<{ full: boolean; path: string }> {
  const out: Array<{ full: boolean; path: string }> = [];
  if (!evidenceFiles || evidenceFiles.length === 0) {
    return out;
  }
  for (const item of evidenceFiles) {
    let rawPath: string | undefined;
    let fullFlag = false;
    if (typeof item === "string") {
      rawPath = item;
    } else if (item && typeof item === "object") {
      rawPath = item.path;
      fullFlag = Boolean(item.full);
    }
    const normP = normalizeDigestPath(rawPath);
    if (normP) {
      out.push({ full: fullFlag, path: normP });
    }
  }
  out.sort((a, b) => {
    if (a.path !== b.path) {
      return a.path < b.path ? -1 : 1;
    }
    return Number(a.full) - Number(b.full);
  });
  return out;
}

export function computeEnvOverridesDigest(
  envOverrides?: Record<string, string | null | undefined> | null
): string {
  const clean: Record<string, string | null> = {};
  if (envOverrides && typeof envOverrides === "object") {
    for (const [k, v] of Object.entries(envOverrides)) {
      const keyS = String(k).trim();
      if (!keyS) continue;
      clean[keyS] = v === null || v === undefined ? null : String(v);
    }
  }
  return crypto
    .createHash("sha256")
    .update(canonicalJsonStringify(clean), "utf8")
    .digest("hex");
}

export interface CanonicalOperationDigests {
  action: string;
  target: string;
  destination: string;
  contentDigest: string;
  operationDigest: string;
  resources: Record<string, unknown>;
}

export function buildCleanupApplyDigests(input: {
  ordered: readonly string[];
  inventoryDigest: string;
  configDir?: string | null;
  stateDir?: string | null;
  runtimeDir?: string | null;
  allowLeftovers?: boolean;
}): CanonicalOperationDigests {
  const items = input.ordered.map((c) => String(c).trim().toLowerCase()).filter(Boolean);
  const target = items.join(",");
  const invD = String(input.inventoryDigest ?? "").trim();
  const contentDigest = computeContentDigest(["cleanup_apply", target, invD]);
  const resources: Record<string, unknown> = {
    allow_leftovers: Boolean(input.allowLeftovers),
    config_dir: normalizeDigestPath(input.configDir),
    inventory_digest: invD,
    items,
    runtime_dir: normalizeDigestPath(input.runtimeDir),
    state_dir: normalizeDigestPath(input.stateDir),
  };
  const operationDigest = computeOperationDigest({
    action: "cleanup_apply",
    destination: target,
    resources,
  });
  return {
    action: "cleanup_apply",
    target,
    destination: target,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildTasksCleanupDigests(input: {
  olderThanDays: number;
  stateDir: string;
  planDigest: string;
  includeInteractiveHistory?: boolean;
}): CanonicalOperationDigests {
  const daysI = Math.trunc(Number(input.olderThanDays));
  const normSd = normalizeDigestPath(input.stateDir);
  const pdig = String(input.planDigest ?? "").trim();
  const incHist = Boolean(input.includeInteractiveHistory);
  const contentDigest = computeContentDigest([
    "tasks_cleanup",
    String(daysI),
    normSd,
    pdig,
    incHist ? "1" : "0",
  ]);
  const resources: Record<string, unknown> = {
    include_interactive_history: incHist,
    older_than_days: daysI,
    plan_digest: pdig,
    state_dir: normSd,
  };
  const operationDigest = computeOperationDigest({
    action: "tasks_cleanup",
    destination: "tasks",
    resources,
  });
  return {
    action: "tasks_cleanup",
    target: "tasks",
    destination: "tasks",
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildRoundtableCreateDigests(input: {
  title: string;
  charterText: string;
  reviewerCount: number;
}): CanonicalOperationDigests {
  const cleanTitle = String(input.title ?? "").trim();
  const contentDigest = computeContentDigest(String(input.charterText ?? ""));
  const resources: Record<string, unknown> = {
    reviewer_count: Math.trunc(Number(input.reviewerCount ?? 0)),
    title: cleanTitle,
  };
  const operationDigest = computeOperationDigest({
    action: "roundtable_create",
    destination: cleanTitle,
    resources,
  });
  return {
    action: "roundtable_create",
    target: cleanTitle,
    destination: cleanTitle,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildRoundtableInspectDigests(input: {
  roundtableId: string;
  noSync?: boolean;
}): CanonicalOperationDigests {
  const rtId = String(input.roundtableId ?? "").trim();
  const contentDigest = "";
  const resources: Record<string, unknown> = {
    no_sync: Boolean(input.noSync),
    roundtable_id: rtId,
  };
  const operationDigest = computeOperationDigest({
    action: "roundtable_inspect",
    destination: rtId,
    resources,
  });
  return {
    action: "roundtable_inspect",
    target: rtId,
    destination: rtId,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildRoundtableReadDigests(input: {
  roundtableId: string;
}): CanonicalOperationDigests {
  const rtId = String(input.roundtableId ?? "").trim();
  const contentDigest = "";
  const resources: Record<string, unknown> = {
    roundtable_id: rtId,
  };
  const operationDigest = computeOperationDigest({
    action: "roundtable_read",
    destination: rtId,
    resources,
  });
  return {
    action: "roundtable_read",
    target: rtId,
    destination: rtId,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildRoundtableIssuesDigests(input: {
  roundtableId: string;
}): CanonicalOperationDigests {
  const rtId = String(input.roundtableId ?? "").trim();
  const contentDigest = "";
  const resources: Record<string, unknown> = {
    roundtable_id: rtId,
  };
  const operationDigest = computeOperationDigest({
    action: "roundtable_issues",
    destination: rtId,
    resources,
  });
  return {
    action: "roundtable_issues",
    target: rtId,
    destination: rtId,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildRoundtableExportDigests(input: {
  roundtableId: string;
  fmt?: "markdown" | "md" | "json";
}): CanonicalOperationDigests {
  const rtId = String(input.roundtableId ?? "").trim();
  const normFmt = String(input.fmt ?? "markdown").trim().toLowerCase();
  const canonFmt = normFmt === "json" ? "json" : "markdown";
  const contentDigest = "";
  const resources: Record<string, unknown> = {
    format: canonFmt,
    roundtable_id: rtId,
  };
  const operationDigest = computeOperationDigest({
    action: "roundtable_export",
    destination: rtId,
    resources,
  });
  return {
    action: "roundtable_export",
    target: rtId,
    destination: rtId,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildRoundtableStopDigests(input: {
  roundtableId: string;
  cancelRunning?: boolean;
}): CanonicalOperationDigests {
  const rtId = String(input.roundtableId ?? "").trim();
  const contentDigest = "";
  const resources: Record<string, unknown> = {
    cancel_running: Boolean(input.cancelRunning),
    roundtable_id: rtId,
  };
  const operationDigest = computeOperationDigest({
    action: "roundtable_stop",
    destination: rtId,
    resources,
  });
  return {
    action: "roundtable_stop",
    target: rtId,
    destination: rtId,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildRoundtableExtendDigests(input: {
  roundtableId: string;
  addRounds?: number;
  addAttempts?: number;
  addExperiments?: number;
  maxPacketBytes?: number | null;
  reason: string;
}): CanonicalOperationDigests {
  const rtId = String(input.roundtableId ?? "").trim();
  const addRounds = Math.trunc(Number(input.addRounds ?? 0));
  const addAttempts = Math.trunc(Number(input.addAttempts ?? 0));
  const addExperiments = Math.trunc(Number(input.addExperiments ?? 0));
  const maxPacketBytes =
    input.maxPacketBytes !== undefined && input.maxPacketBytes !== null
      ? Math.trunc(Number(input.maxPacketBytes))
      : null;
  const reason = String(input.reason ?? "");
  const contentDigest = computeContentDigest([
    rtId,
    String(addRounds),
    String(addAttempts),
    String(addExperiments),
    maxPacketBytes !== null ? String(maxPacketBytes) : "",
    reason,
  ]);
  const resources: Record<string, unknown> = {
    add_attempts: addAttempts,
    add_experiments: addExperiments,
    add_rounds: addRounds,
    max_packet_bytes: maxPacketBytes,
    reason,
    roundtable_id: rtId,
  };
  const operationDigest = computeOperationDigest({
    action: "roundtable_extend",
    destination: rtId,
    resources,
  });
  return {
    action: "roundtable_extend",
    target: rtId,
    destination: rtId,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildRoundtableCommentDigests(input: {
  roundtableId: string;
  text: string;
}): CanonicalOperationDigests {
  const rtId = String(input.roundtableId ?? "").trim();
  const contentDigest = computeContentDigest(String(input.text ?? ""));
  const resources: Record<string, unknown> = {
    content_digest: contentDigest,
  };
  const operationDigest = computeOperationDigest({
    action: "roundtable_comment",
    destination: rtId,
    resources,
  });
  return {
    action: "roundtable_comment",
    target: rtId,
    destination: rtId,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildRoundtableDetachDigests(input: {
  roundtableId: string;
  participant?: string | null;
  taskId?: string | null;
}): CanonicalOperationDigests {
  const rtId = String(input.roundtableId ?? "").trim();
  const contentDigest = "";
  const resources: Record<string, unknown> = {
    participant: input.participant ?? null,
    roundtable_id: rtId,
    task_id: input.taskId ?? null,
  };
  const operationDigest = computeOperationDigest({
    action: "roundtable_detach",
    destination: rtId,
    resources,
  });
  return {
    action: "roundtable_detach",
    target: rtId,
    destination: rtId,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildStageDigests(input: {
  sourceKey: string;
  targetKey: string;
  mode: string;
  turns: readonly number[];
  neutralPrompt?: string;
  replace?: boolean;
  expectedDestBatchId?: string | null;
  expectedDestRevision?: number | null;
  expectedDestEmpty?: boolean;
  snapshot?: Record<string, unknown> | null;
  snapshotDigest?: string | null;
  evidenceFiles?: ReadonlyArray<{ path?: string; full?: boolean } | string> | null;
  expectedSourceTurnFp?: string | null;
  requireCompleteTurns?: boolean;
}): CanonicalOperationDigests {
  const normTurns = Array.from(
    new Set(input.turns.map((x) => Math.trunc(Number(x))))
  )
    .sort((a, b) => a - b)
    .join(",");
  const neutralPrompt = input.neutralPrompt ?? "";
  const cleanBatchId =
    typeof input.expectedDestBatchId === "string" && input.expectedDestBatchId.trim()
      ? input.expectedDestBatchId.trim()
      : null;
  const cleanFp =
    typeof input.expectedSourceTurnFp === "string" && input.expectedSourceTurnFp.trim()
      ? input.expectedSourceTurnFp.trim()
      : null;
  const effSnapDigest =
    typeof input.snapshotDigest === "string" && input.snapshotDigest.trim()
      ? input.snapshotDigest.trim()
      : computeSnapshotDigest(input.snapshot);
  const evIdents = canonicalizeEvidenceIdentities(input.evidenceFiles);
  const contentDigest = computeContentDigest(
    `${input.sourceKey}|${input.targetKey}|${input.mode}|${normTurns}|${neutralPrompt}`
  );
  const resources: Record<string, unknown> = {
    evidence_count: evIdents.length,
    evidence_identities: evIdents,
    expected_dest_batch_id: cleanBatchId,
    expected_dest_empty: Boolean(input.expectedDestEmpty),
    expected_dest_revision: input.expectedDestRevision ?? null,
    expected_source_turn_fp: cleanFp,
    has_snapshot: effSnapDigest !== null,
    mode: input.mode,
    neutral_prompt: neutralPrompt,
    replace: Boolean(input.replace),
    require_complete_turns: Boolean(input.requireCompleteTurns),
    snapshot_digest: effSnapDigest,
    source_key: input.sourceKey,
    turns: normTurns,
  };
  const operationDigest = computeOperationDigest({
    action: "stage",
    destination: input.targetKey,
    resources,
  });
  return {
    action: "stage",
    target: input.targetKey,
    destination: input.targetKey,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildBatchEditDigests(input: {
  expectedBatchId: string;
  itemId: string;
  oldTargetKey: string;
  newTargetKey?: string | null;
  sourceKey: string;
  mode: string;
  turns: readonly number[];
  neutralPrompt?: string;
  replace?: boolean;
  expectedDestBatchId?: string | null;
  expectedDestRevision?: number | null;
  expectedDestEmpty?: boolean;
  snapshot?: Record<string, unknown> | null;
  snapshotDigest?: string | null;
  evidenceFiles?: ReadonlyArray<{ path?: string; full?: boolean } | string> | null;
}): CanonicalOperationDigests {
  const newTargetKey =
    input.newTargetKey !== undefined ? input.newTargetKey : null;
  const destKey = newTargetKey !== null ? newTargetKey : input.oldTargetKey;
  const normTurns = Array.from(
    new Set(input.turns.map((x) => Math.trunc(Number(x))))
  )
    .sort((a, b) => a - b)
    .join(",");
  const neutralPrompt = input.neutralPrompt ?? "";
  const cleanDestBid =
    typeof input.expectedDestBatchId === "string" && input.expectedDestBatchId.trim()
      ? input.expectedDestBatchId.trim()
      : null;
  const effSnapDigest =
    typeof input.snapshotDigest === "string" && input.snapshotDigest.trim()
      ? input.snapshotDigest.trim()
      : computeSnapshotDigest(input.snapshot);
  const evIdents = canonicalizeEvidenceIdentities(input.evidenceFiles);
  const contentDigest = computeContentDigest(
    `${input.expectedBatchId}|${input.itemId}|${input.oldTargetKey}|${newTargetKey ?? ""}|${input.sourceKey}|${input.mode}|${normTurns}|${neutralPrompt}`
  );
  const resources: Record<string, unknown> = {
    evidence_count: evIdents.length,
    evidence_identities: evIdents,
    expected_batch_id: input.expectedBatchId,
    expected_dest_batch_id: cleanDestBid,
    expected_dest_empty: Boolean(input.expectedDestEmpty),
    expected_dest_revision: input.expectedDestRevision ?? null,
    has_snapshot: effSnapDigest !== null,
    item_id: input.itemId,
    mode: input.mode,
    neutral_prompt: neutralPrompt,
    new_target_key: newTargetKey,
    old_target_key: input.oldTargetKey,
    replace: Boolean(input.replace),
    snapshot_digest: effSnapDigest,
    source_key: input.sourceKey,
    turns: normTurns,
  };
  const operationDigest = computeOperationDigest({
    action: "batch_edit_item",
    destination: destKey,
    resources,
  });
  return {
    action: "batch_edit_item",
    target: destKey,
    destination: destKey,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildTerminalLaunchDigests(input: {
  cli?: string | null;
  cmd: string;
  backend?: string | null;
  cwd?: string | null;
  prelude?: string | null;
  envOverrides?: Record<string, string | null | undefined> | null;
  cardId?: string | null;
  expectedSessionKey?: string | null;
}): CanonicalOperationDigests {
  const target = String(input.cli ?? "").trim();
  const cleanCmd = String(input.cmd ?? "").trim();
  const cmdDigest = computeContentDigest(cleanCmd);
  const preludeDigest = computeContentDigest(String(input.prelude ?? ""));
  const envDigest = computeEnvOverridesDigest(input.envOverrides);
  const backend = String(input.backend ?? "windowsTerminal").trim() || "windowsTerminal";
  const resources: Record<string, unknown> = {
    backend,
    card_id: String(input.cardId ?? "").trim(),
    cmd_digest: cmdDigest,
    cwd: normalizeDigestPath(input.cwd),
    env_overrides_digest: envDigest,
    expected_session_key: String(input.expectedSessionKey ?? "").trim(),
    prelude_digest: preludeDigest,
  };
  const operationDigest = computeOperationDigest({
    action: "wt_launch",
    destination: target,
    resources,
  });
  return {
    action: "wt_launch",
    target,
    destination: target,
    contentDigest: cmdDigest,
    operationDigest,
    resources,
  };
}

function canonicalHooksTarget(clis: readonly string[]): {
  cleanClis: string[];
  target: string;
} {
  const cleanClis = clis.map((c) => String(c).trim().toLowerCase()).filter(Boolean);
  let target: string;
  if (cleanClis.length === 1) {
    target = cleanClis[0];
  } else if (
    cleanClis.length === 0 ||
    (cleanClis.length === 3 &&
      cleanClis[0] === "claude" &&
      cleanClis[1] === "codex" &&
      cleanClis[2] === "agy")
  ) {
    target = "all";
  } else {
    target = cleanClis.join(",");
  }
  return { cleanClis, target };
}

export function buildHooksApplyDigests(input: {
  clis: readonly string[];
  adoptExisting?: boolean;
  expectedSha256?: string;
  previewHash?: string;
  claudeSettings?: string | null;
  codexHooks?: string | null;
  agyHooks?: string | null;
  runtimeDir?: string | null;
  configDir?: string | null;
}): CanonicalOperationDigests {
  const { cleanClis, target } = canonicalHooksTarget(input.clis);
  const expS = String(input.expectedSha256 ?? "");
  const prevS = String(input.previewHash ?? "");
  const contentDigest = computeContentDigest([
    target,
    input.adoptExisting ? "adopt" : "",
    expS,
  ]);
  const resources: Record<string, unknown> = {
    adopt_existing: Boolean(input.adoptExisting),
    agy_hooks: normalizeDigestPath(input.agyHooks),
    claude_settings: normalizeDigestPath(input.claudeSettings),
    clis: cleanClis,
    codex_hooks: normalizeDigestPath(input.codexHooks),
    config_dir: normalizeDigestPath(input.configDir),
    expected_sha256: expS,
    preview_hash: prevS,
    runtime_dir: normalizeDigestPath(input.runtimeDir),
  };
  const operationDigest = computeOperationDigest({
    action: "hooks_apply",
    destination: target,
    resources,
  });
  return {
    action: "hooks_apply",
    target,
    destination: target,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildHooksRemoveDigests(input: {
  clis: readonly string[];
  expectedSha256?: string;
  claudeSettings?: string | null;
  codexHooks?: string | null;
  agyHooks?: string | null;
  configDir?: string | null;
  includeManifestTargets?: boolean;
}): CanonicalOperationDigests {
  const { cleanClis, target } = canonicalHooksTarget(input.clis);
  const expS = String(input.expectedSha256 ?? "");
  const contentDigest = computeContentDigest([target, expS]);
  const resources: Record<string, unknown> = {
    agy_hooks: normalizeDigestPath(input.agyHooks),
    claude_settings: normalizeDigestPath(input.claudeSettings),
    clis: cleanClis,
    codex_hooks: normalizeDigestPath(input.codexHooks),
    config_dir: normalizeDigestPath(input.configDir),
    expected_sha256: expS,
    include_manifest_targets: Boolean(input.includeManifestTargets),
  };
  const operationDigest = computeOperationDigest({
    action: "hooks_remove",
    destination: target,
    resources,
  });
  return {
    action: "hooks_remove",
    target,
    destination: target,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildHooksAdoptDigests(input: {
  clis: readonly string[];
  expectedSha256?: string;
  claudeSettings?: string | null;
  codexHooks?: string | null;
  agyHooks?: string | null;
  runtimeDir?: string | null;
  configDir?: string | null;
}): CanonicalOperationDigests {
  const { cleanClis, target } = canonicalHooksTarget(input.clis);
  const expS = String(input.expectedSha256 ?? "");
  const contentDigest = computeContentDigest([target, "adopt", expS]);
  const resources: Record<string, unknown> = {
    agy_hooks: normalizeDigestPath(input.agyHooks),
    claude_settings: normalizeDigestPath(input.claudeSettings),
    clis: cleanClis,
    codex_hooks: normalizeDigestPath(input.codexHooks),
    config_dir: normalizeDigestPath(input.configDir),
    expected_sha256: expS,
    runtime_dir: normalizeDigestPath(input.runtimeDir),
  };
  const operationDigest = computeOperationDigest({
    action: "hooks_adopt",
    destination: target,
    resources,
  });
  return {
    action: "hooks_adopt",
    target,
    destination: target,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildStatuslineInstallDigests(input: {
  resolvedSettingsPath: string;
  desiredSha256: string;
  expectedSha256?: string;
  runtimeDir?: string | null;
  configDir?: string | null;
}): CanonicalOperationDigests {
  const rawSettings = String(input.resolvedSettingsPath);
  const normSettings = normalizeDigestPath(input.resolvedSettingsPath);
  const desS = String(input.desiredSha256 ?? "");
  const expS = String(input.expectedSha256 ?? "");
  const contentDigest = computeContentDigest([rawSettings, desS, expS]);
  const resources: Record<string, unknown> = {
    config_dir: normalizeDigestPath(input.configDir),
    desired_sha256: desS,
    expected_sha256: expS,
    resolved_settings_path: normSettings,
    runtime_dir: normalizeDigestPath(input.runtimeDir),
  };
  const operationDigest = computeOperationDigest({
    action: "statusline_install",
    destination: normSettings,
    resources,
  });
  return {
    action: "statusline_install",
    target: rawSettings,
    destination: normSettings,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildStatuslineRemoveDigests(input: {
  resolvedSettingsPath: string;
  expectedSha256?: string;
  runtimeDir?: string | null;
  configDir?: string | null;
}): CanonicalOperationDigests {
  const rawSettings = String(input.resolvedSettingsPath);
  const normSettings = normalizeDigestPath(input.resolvedSettingsPath);
  const expS = String(input.expectedSha256 ?? "");
  const contentDigest = computeContentDigest([rawSettings, expS]);
  const resources: Record<string, unknown> = {
    config_dir: normalizeDigestPath(input.configDir),
    expected_sha256: expS,
    resolved_settings_path: normSettings,
    runtime_dir: normalizeDigestPath(input.runtimeDir),
  };
  const operationDigest = computeOperationDigest({
    action: "statusline_remove",
    destination: normSettings,
    resources,
  });
  return {
    action: "statusline_remove",
    target: rawSettings,
    destination: normSettings,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildSkillsInstallDigests(input: {
  destDir: string;
  sourceDir: string;
  force?: boolean;
  inventoryDigest?: string;
  configDir?: string | null;
  rawDestArg?: string | null;
  rawSourceArg?: string | null;
}): CanonicalOperationDigests {
  const normDest = normalizeDigestPath(input.destDir);
  const normSrc = normalizeDigestPath(input.sourceDir);
  const target =
    typeof input.rawDestArg === "string" && input.rawDestArg.trim()
      ? input.rawDestArg.trim()
      : normDest;
  const srcLbl =
    typeof input.rawSourceArg === "string" && input.rawSourceArg.trim()
      ? input.rawSourceArg.trim()
      : normSrc;
  const invD = String(input.inventoryDigest ?? "").trim();
  const contentDigest = computeContentDigest([
    target,
    srcLbl,
    input.force ? "force" : "safe",
  ]);
  const resources: Record<string, unknown> = {
    config_dir: normalizeDigestPath(input.configDir),
    dest: normDest,
    force: Boolean(input.force),
    inventory_digest: invD,
    source: normSrc,
  };
  const operationDigest = computeOperationDigest({
    action: "skills_install",
    destination: normDest,
    resources,
  });
  return {
    action: "skills_install",
    target,
    destination: normDest,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildTaskCancelDigests(input: {
  taskId: string;
  reason?: string;
  forceAbandon?: boolean;
}): CanonicalOperationDigests {
  const cleanTid = String(input.taskId ?? "").trim();
  const cleanReason = String(input.reason ?? "").trim();
  const forceAbandon = Boolean(input.forceAbandon);
  const contentDigest = computeContentDigest([
    "task_cancel",
    cleanTid,
    cleanReason,
    forceAbandon ? "1" : "0",
  ]);
  const resources: Record<string, unknown> = {
    force_abandon: forceAbandon,
    reason: cleanReason,
    task_id: cleanTid,
  };
  const operationDigest = computeOperationDigest({
    action: "task_cancel",
    destination: cleanTid,
    resources,
  });
  return {
    action: "task_cancel",
    target: cleanTid,
    destination: cleanTid,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildTaskExtendDeadlineDigests(input: {
  taskId: string;
  addSeconds?: number | null;
  newDeadlineAt?: string | null;
  reason?: string;
}): CanonicalOperationDigests {
  const cleanTid = String(input.taskId ?? "").trim();
  const cleanReason = String(input.reason ?? "").trim();
  const cleanDl = String(input.newDeadlineAt ?? "").trim();
  const addSec =
    input.addSeconds !== undefined && input.addSeconds !== null
      ? Math.trunc(Number(input.addSeconds))
      : null;
  const contentDigest = computeContentDigest([
    "task_extend_deadline",
    cleanTid,
    addSec === null ? "" : String(addSec),
    cleanDl,
    cleanReason,
  ]);
  const resources: Record<string, unknown> = {
    add_seconds: addSec,
    new_deadline_at: cleanDl,
    reason: cleanReason,
    task_id: cleanTid,
  };
  const operationDigest = computeOperationDigest({
    action: "task_extend_deadline",
    destination: cleanTid,
    resources,
  });
  return {
    action: "task_extend_deadline",
    target: cleanTid,
    destination: cleanTid,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function buildTaskReleaseHeldDigests(input: {
  taskId?: string;
  workId?: string;
  reason?: string;
}): CanonicalOperationDigests {
  const cleanTid = String(input.taskId ?? "").trim();
  const cleanWid = String(input.workId ?? "").trim();
  const cleanReason = String(input.reason ?? "").trim();
  const target = cleanTid || cleanWid;
  const contentDigest = computeContentDigest([
    "task_release_held",
    cleanTid,
    cleanWid,
    cleanReason,
  ]);
  const resources: Record<string, unknown> = {
    reason: cleanReason,
    task_id: cleanTid,
    work_id: cleanWid,
  };
  const operationDigest = computeOperationDigest({
    action: "task_release_held",
    destination: target,
    resources,
  });
  return {
    action: "task_release_held",
    target,
    destination: target,
    contentDigest,
    operationDigest,
    resources,
  };
}

export function computeContentDigest(
  value: string | Buffer | Array<string | null | undefined> | null | undefined = ""
): string {
  let buf: Buffer;
  if (value === null || value === undefined) {
    buf = Buffer.alloc(0);
  } else if (Buffer.isBuffer(value)) {
    buf = value;
  } else if (Array.isArray(value)) {
    buf = Buffer.from(
      value.map((item) => (item === null || item === undefined ? "" : String(item))).join("\n"),
      "utf8"
    );
  } else {
    buf = Buffer.from(String(value), "utf8");
  }
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Memory-only loopback HTTP verification server issuing one-time, scope-bound,
 * short-TTL tokens so HubClient UI actions authenticate cleanly to Python `hub`.
 */
export class UiAuthServer {
  private readonly tokens = new Map<string, StoredTokenEntry>();
  private readonly defaultTtlMs: number;
  private readonly nowFn: () => number;
  private readonly unrefServer: boolean;
  private server: http.Server | null = null;
  private verifyUrl: string | null = null;
  private startPromise: Promise<string> | null = null;
  private disposed = false;

  constructor(options?: { defaultTtlMs?: number; nowFn?: () => number; unref?: boolean }) {
    this.defaultTtlMs = Math.max(50, Math.floor(options?.defaultTtlMs ?? 30_000));
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.unrefServer = options?.unref ?? true;
  }

  public get url(): string | null {
    return this.verifyUrl;
  }

  public get activeTokenCount(): number {
    this.pruneExpired();
    return this.tokens.size;
  }

  public async ensureStarted(): Promise<string> {
    if (this.disposed) {
      throw new Error("UiAuthServer has been disposed");
    }
    if (this.verifyUrl) {
      return this.verifyUrl;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = new Promise<string>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        this.handleRequest(req, res);
      });
      srv.on("error", (err) => {
        if (!this.verifyUrl) {
          this.startPromise = null;
          reject(err);
        }
      });
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        if (!addr || typeof addr === "string") {
          srv.close();
          this.startPromise = null;
          reject(new Error("UiAuthServer failed to bind an IPv4 loopback port"));
          return;
        }
        if (this.disposed) {
          srv.close();
          this.startPromise = null;
          reject(new Error("UiAuthServer disposed during startup"));
          return;
        }
        this.server = srv;
        if (this.unrefServer && typeof srv.unref === "function") {
          srv.unref();
        }
        this.verifyUrl = `http://127.0.0.1:${addr.port}/verify`;
        this.startPromise = null;
        resolve(this.verifyUrl);
      });
    });

    return this.startPromise;
  }

  public async mintToken(input: UiAuthTokenMintInput): Promise<UiAuthTokenGrant> {
    const url = await this.ensureStarted();
    this.pruneExpired();
    const token = crypto.randomBytes(32).toString("hex");
    const ttlMs =
      input.ttlMs !== undefined ? Math.max(10, Math.floor(input.ttlMs)) : this.defaultTtlMs;
    const expiresAtMs = this.nowFn() + ttlMs;
    const action = String(input.action ?? "");
    const target = String(input.target ?? "");
    const contentDigest = String(input.contentDigest ?? "");
    const hasExplicitOp =
      (typeof input.operationDigest === "string" && input.operationDigest.length > 0) ||
      input.resources !== undefined;
    const operationDigest =
      typeof input.operationDigest === "string" && input.operationDigest.length > 0
        ? input.operationDigest
        : input.resources !== undefined
          ? computeOperationDigest({
              action,
              destination: String(input.destination ?? target),
              resources: input.resources,
            })
          : computeOperationDigest({
              action,
              destination: String(input.destination ?? target),
              resources: { content_digest: contentDigest },
            });
    this.tokens.set(token, {
      action,
      target,
      contentDigest,
      operationDigest,
      requireOperationDigest: hasExplicitOp,
      expiresAtMs,
    });
    return { url, token, expiresAtMs, operationDigest };
  }

  public dispose(): void {
    this.disposed = true;
    this.tokens.clear();
    this.verifyUrl = null;
    this.startPromise = null;
    const srv = this.server;
    this.server = null;
    if (srv) {
      try {
        if (typeof (srv as unknown as { closeAllConnections?: () => void }).closeAllConnections === "function") {
          (srv as unknown as { closeAllConnections: () => void }).closeAllConnections();
        }
        srv.close();
      } catch {
        // Ignore shutdown errors on dispose.
      }
    }
  }

  private pruneExpired(): void {
    const now = this.nowFn();
    for (const [token, entry] of this.tokens.entries()) {
      if (now > entry.expiresAtMs) {
        this.tokens.delete(token);
      }
    }
  }

  private sendJson(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
    const raw = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(raw, "utf8"),
      "Cache-Control": "no-store",
    });
    res.end(raw);
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (this.disposed) {
      this.sendJson(res, 503, { ok: false, error: "server_disposed" });
      return;
    }
    const reqUrl = (req.url || "").split("?")[0];
    if (req.method !== "POST" || reqUrl !== "/verify") {
      this.sendJson(res, 404, { ok: false, error: "not_found" });
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let aborted = false;

    req.on("data", (chunk: Buffer) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > 65536) {
        aborted = true;
        this.sendJson(res, 413, { ok: false, error: "payload_too_large" });
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (aborted) return;
      let parsed: Record<string, unknown>;
      try {
        const rawText = Buffer.concat(chunks).toString("utf8");
        const obj = JSON.parse(rawText);
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
          this.sendJson(res, 400, { ok: false, error: "invalid_json_object" });
          return;
        }
        parsed = obj as Record<string, unknown>;
      } catch {
        this.sendJson(res, 400, { ok: false, error: "invalid_json" });
        return;
      }

      const token = typeof parsed.token === "string" ? parsed.token : "";
      const action = typeof parsed.action === "string" ? parsed.action : "";
      const target = typeof parsed.target === "string" ? parsed.target : "";
      const contentDigest = typeof parsed.content_digest === "string" ? parsed.content_digest : "";
      const operationDigest =
        typeof parsed.operation_digest === "string" ? parsed.operation_digest : "";

      if (!token) {
        this.sendJson(res, 401, { ok: false, error: "missing_token" });
        return;
      }

      const entry = this.tokens.get(token);
      // One-time consumption: delete immediately even if scope or TTL check fails.
      this.tokens.delete(token);

      if (!entry) {
        this.sendJson(res, 401, { ok: false, error: "invalid_or_replayed_token" });
        return;
      }

      if (this.nowFn() > entry.expiresAtMs) {
        this.sendJson(res, 401, { ok: false, error: "token_expired" });
        return;
      }

      if (
        !constantTimeStringEqual(action, entry.action) ||
        !constantTimeStringEqual(target, entry.target) ||
        !constantTimeStringEqual(contentDigest, entry.contentDigest)
      ) {
        this.sendJson(res, 403, {
          ok: false,
          error: "scope_mismatch",
        });
        return;
      }

      if (operationDigest.length > 0) {
        if (!constantTimeStringEqual(operationDigest, entry.operationDigest)) {
          this.sendJson(res, 403, {
            ok: false,
            error: "operation_digest_mismatch",
          });
          return;
        }
      } else if (entry.requireOperationDigest) {
        this.sendJson(res, 403, {
          ok: false,
          error: "missing_operation_digest",
        });
        return;
      }

      this.sendJson(res, 200, {
        ok: true,
        caller: "human",
        action: entry.action,
        target: entry.target,
        operation_digest: entry.operationDigest,
      });
    });
  }
}
