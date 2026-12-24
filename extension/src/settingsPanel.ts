import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import {
  checkRequiredConfigForTargetVersion,
  readSourceVersions,
  validateSourceCheckout,
  verifyAcceptedBuild,
} from "./hotUpdate";
import {
  HooksAdoptResult,
  HubClient,
  PolicyExplainDetailResult,
  UsagePricingGetResult,
  UsageStatuslineResult,
} from "./hubClient";
import {
  CliAccountInfo,
  CliKind,
  ConfigApplyPayload,
  ConfigApplyResult,
  ConfigSnapshotSuccessResult,
  ConfigVersionsInfo,
  DoctorResult,
  HooksApplyResult,
  HooksDoctorResult,
  HooksPlanResult,
  HooksRemoveResult,
  PolicyActionKind,
  PolicyCallerKind,
  PolicyEffectKind,
  PolicyResumeScopeKind,
  PolicyRuleRecord,
  PolicyTargetCliKind,
  PricingModelRates,
  SettingsDeepLink,
  SettingsSectionId,
  TaskCleanupResult,
  TerminalBackendKind,
  UnpricedModelRecord,
  UsageSnapshotResult,
} from "./types";
import { normalizeUiStyle, persistUiStyle, readStoredUiStyle, UiStyle } from "./uiStyle";

export const SETTINGS_PANEL_VIEW_TYPE = "lordOfAgent.settings";
export const SETTINGS_PANEL_TITLE = "LordOfAgent 设置";
export const FIRST_RUN_DISMISSED_MEMENTO_KEY =
  "lordOfAgent.settings.firstRunDismissedV81";

export const POLICY_CALLERS: readonly PolicyCallerKind[] = [
  "human",
  "claude",
  "codex",
  "agy",
  "unknown",
];
export const POLICY_TARGETS: readonly PolicyTargetCliKind[] = [
  "codex",
  "agy",
  "claude",
];
export const POLICY_ACTIONS: readonly PolicyActionKind[] = [
  "launch_new",
  "resume",
  "stage_into_interactive",
  "read",
];
export const POLICY_EFFECTS: readonly PolicyEffectKind[] = [
  "allow",
  "note_only",
  "deny",
];
export const VALID_EFFORTS: readonly string[] = ["xhigh", "high", "medium", "low"];
export const ROSTER_DEFAULT_ROLES = [
  "worker",
  "reviewer",
  "commander",
  "subordinate",
] as const;
export const PRICING_PROVIDERS: readonly PolicyTargetCliKind[] = [
  "claude",
  "codex",
  "agy",
];

export type NativeSettingKey =
  | "uiStyle"
  | "terminalHost"
  | "terminalPrelude"
  | "flashTaskbar"
  | "taskNotifications"
  | "enableSound"
  | "enableWindowsToast"
  | "skipShellOnboarding"
  | "stateDir"
  | "pythonPath";

export interface NativeSettingInspected<T = unknown> {
  key: NativeSettingKey;
  defaultValue: T;
  globalValue: T | undefined;
  workspaceValue: T | undefined;
  workspaceFolderValue: T | undefined;
}

export interface NativeSettingsSnapshot {
  uiStyle?: NativeSettingInspected<string>;
  terminalHost: NativeSettingInspected<TerminalBackendKind>;
  terminalPrelude: NativeSettingInspected<string>;
  flashTaskbar: NativeSettingInspected<boolean>;
  taskNotifications: NativeSettingInspected<boolean>;
  enableSound: NativeSettingInspected<boolean>;
  enableWindowsToast: NativeSettingInspected<boolean>;
  skipShellOnboarding: NativeSettingInspected<boolean>;
  stateDir: NativeSettingInspected<string>;
  pythonPath: NativeSettingInspected<string>;
  commandsToSkipShell?: {
    globalValue?: string[];
    workspaceValue?: string[];
    workspaceFolderValue?: string[];
  };
  coreHubPathOverride?: string;
  sourcePathSetting?: string;
  platform?: NodeJS.Platform;
}

export interface PolicyDraftObject {
  schemaVersion: number;
  default: PolicyEffectKind;
  rules: PolicyRuleRecord[];
}

export interface RosterTargetConfig {
  cli: PolicyTargetCliKind;
  aliases: string[];
  kind: "launch" | "note_only";
  model: string | null;
  effort: string | null;
  allowedEfforts: string[];
  neverLaunch: boolean;
  label: string;
  description: string;
  legacyCli?: string;
  modelsByEffort?: Record<string, string>;
  modelResolver?: Record<string, unknown>;
  [extraKey: string]: unknown;
}

export interface RosterDraftObject {
  schemaVersion: number;
  targets: Record<string, RosterTargetConfig>;
  defaults: Record<string, unknown>;
  [extraKey: string]: unknown;
}

export type UserPricingProviders = Record<
  PolicyTargetCliKind,
  Record<string, PricingModelRates>
>;

export interface UserPricingDraftEntry {
  provider: PolicyTargetCliKind;
  model: string;
  input: string;
  cached_input: string;
  cache_write: string;
  output: string;
}

export interface MatrixCellView {
  caller: PolicyCallerKind;
  target: PolicyTargetCliKind;
  action: PolicyActionKind;
  effect: PolicyEffectKind;
  resumeScope: PolicyResumeScopeKind | null;
  autoHandover: boolean | null;
  source:
    | "hard_denied"
    | "default"
    | "user_file"
    | "file_fallback"
    | "pending";
  sourceLabel: string;
  overrideCount: number;
  dirty: boolean;
  locked: boolean;
}

export interface TargetEntryOverrideView {
  canonical: string;
  label: string;
  cli: PolicyTargetCliKind;
  kind: "launch" | "note_only";
  neverLaunch: boolean;
  explicitEffect: PolicyEffectKind | null;
  effectiveEffect: PolicyEffectKind;
  provenanceLabel: string;
  capabilityWarning: string | null;
  dirty: boolean;
}

export interface SimulatorComparisonView {
  loading: boolean;
  caller: PolicyCallerKind;
  target: PolicyTargetCliKind;
  targetEntry: string | null;
  action: PolicyActionKind;
  savedEffect: string | null;
  savedSource: string | null;
  savedReason: string | null;
  savedRuleSummary: string | null;
  draftEffect: string | null;
  draftSource: string | null;
  draftReason: string | null;
  draftRuleSummary: string | null;
  capabilityBlock: string | null;
  error: string | null;
}

export interface ReviewCategoryItem {
  category:
    | "newly_allowed"
    | "tightened"
    | "remaining_block"
    | "high_risk"
    | "roster"
    | "pricing"
    | "profile"
    | "native";
  label: string;
  detail: string;
}

export interface AcceptedBuildDiagStatus {
  configured: boolean;
  sourcePath: string;
  ok: boolean;
  stage: string;
  message: string;
  coreVersion?: string;
  extVersion?: string;
}

export interface SettingsSaveOutcome {
  ok: boolean;
  coreApplied: boolean;
  nativeApplied: boolean;
  coreError?: string;
  nativeErrors?: string[];
  appliedSections?: string[];
  appliedNativeKeys?: string[];
}

export interface SettingsWebviewStatePayload {
  version: number;
  extensionVersion: string;
  licenseName: string;
  platform: NodeJS.Platform;
  activeSection: SettingsSectionId;
  activeAction: PolicyActionKind;
  selectedCaller: PolicyCallerKind;
  selectedTarget: PolicyTargetCliKind;
  selectedTargetEntry: string | null;
  rosterSearch: string;
  highlightedPrice: { provider: string; model: string } | null;
  deepLinkBanner: {
    reason?: string;
    historicalRuleSummary?: string;
  } | null;
  checklistDismissed: boolean;
  checklistExpanded: boolean;
  allowedLaunchersByCli: Record<PolicyTargetCliKind, PolicyCallerKind[]>;
  configDir: string;
  configValid: boolean;
  configErrors: Array<Record<string, unknown>>;
  configWarnings: Array<Record<string, unknown>>;
  firstRunSummary: {
    foundClis: Array<{ cli: string; found: boolean; path: string | null }>;
    captureScope: string;
    isDefaultPolicy: boolean;
    policySummaryText: string;
  };
  matrix: Record<string, Record<string, MatrixCellView>>;
  selectedEntryOverrides: TargetEntryOverrideView[];
  selectedDetail: {
    cell: MatrixCellView;
    autoHandoverChoice: "inherit" | "true" | "false";
    profileAutoYield: boolean;
    capabilityNotice: string | null;
    affectedInheritedCount: number;
    preservedExceptionCount: number;
  };
  simulator: SimulatorComparisonView;
  savedProfile: Record<string, unknown>;
  draftProfile: Record<string, unknown>;
  savedRoster: RosterDraftObject;
  draftRoster: RosterDraftObject;
  savedPolicy: PolicyDraftObject;
  draftPolicy: PolicyDraftObject;
  pricingDefaultProviders: UserPricingProviders;
  pricingDraftInputs: Record<string, UserPricingDraftEntry>;
  unpricedModels: UnpricedModelRecord[];
  usageSnapshot: UsageSnapshotResult | null;
  doctor: DoctorResult | null;
  accounts: Partial<Record<CliKind, CliAccountInfo>> | null;
  hooksDoctor: HooksDoctorResult | null;
  hooksSelectedClis: CliKind[];
  hooksPlanPreview: HooksPlanResult | null;
  hooksRemovePreview: HooksRemoveResult | null;
  statuslineStatus: UsageStatuslineResult | null;
  statuslinePreview: UsageStatuslineResult | null;
  taskCleanupPreview: TaskCleanupResult | null;
  standaloneCleanupCommand: string;
  acceptedBuildDiag: AcceptedBuildDiagStatus;
  nativeSettings: {
    inspected: NativeSettingsSnapshot;
    draftValues: Record<NativeSettingKey, unknown>;
    effectiveSources: Record<NativeSettingKey, string>;
    workspaceShadows: Partial<Record<NativeSettingKey, string>>;
  };
  dirtyCount: number;
  dirtyCoreCount: number;
  dirtyNativeCount: number;
  validationErrors: string[];
  reviewItems: ReviewCategoryItem[];
  resetAllPreview: {
    changes: string[];
    removedOverrides: string[];
    humanClaudeStageTightens: boolean;
  };
  bannerMessage: {
    tone: "info" | "success" | "error" | "warn";
    text: string;
  } | null;
  busy: boolean;
}

export interface SettingsPanelManagerOptions {
  memento?: vscode.Memento;
  getExtensionVersion?: () => string;
  configDir?: string;
  onConfigApplied?: () => Promise<void> | void;
  onAfterHooksAction?: () => Promise<void> | void;
  onUiStyleChanged?: (style: UiStyle) => void;
  inspectNativeConfig?: () => NativeSettingsSnapshot;
  updateNativeSetting?: (key: NativeSettingKey, value: unknown) => Promise<void>;
  confirmDirtyClose?: (dirtyCount: number) => Promise<"save" | "discard" | "cancel">;
  platformOverride?: NodeJS.Platform;
}

const DEFAULT_PROFILE: Record<string, unknown> = {
  schemaVersion: 1,
  paths: {
    python: null,
    node: null,
    codex: null,
    codexRuntimeModule: null,
    agy: null,
    agyIsolatedHome: null,
    claude: null,
    claudeHome: null,
    codexHome: null,
    agyHome: null,
  },
  agyIsolation: {
    enabled: false,
    syncJunctions: [],
    syncLoginFiles: false,
    pruneTopLevelFiles: false,
  },
  codex: {
    useProxyCheck: false,
    forbiddenModelPatterns: [],
  },
  terminal: {
    prelude: "",
    host: "vscode",
  },
  taskDirMode: "state",
  handover: {
    autoYieldIdleTerminal: false,
  },
  capture: {
    scope: "managed",
    storePromptBodies: false,
    storeToolOutput: false,
    telemetry: false,
  },
  privacy: {
    readAccountUsageFiles: false,
    autoAgyUsageProbes: false,
  },
  retention: {
    taskLogDays: 30,
  },
  pricing: {
    autoFetchLiteLLM: true,
  },
  execution: {
    codex: {
      reviewer: { sandbox: "read-only", approval: "never" },
      worker: { sandbox: "workspace-write", approval: "never" },
      commander: { sandbox: "workspace-write", approval: "never" },
    },
    agy: {
      reviewer: {
        mode: "plan",
        skipPermissions: false,
        modeLabel: "CLI planning mode (no OS sandbox)",
      },
      worker: { mode: "normal", skipPermissions: false },
      commander: { mode: "normal", skipPermissions: false },
      commanderDirective: null,
      hardRulePreamble: null,
    },
  },
};

const DEFAULT_ROSTER: RosterDraftObject = {
  schemaVersion: 1,
  targets: {
    codex: {
      cli: "codex",
      aliases: ["codex"],
      kind: "launch",
      model: null,
      effort: null,
      allowedEfforts: ["high", "medium", "low"],
      neverLaunch: false,
      label: "codex",
      description: "OpenAI Codex CLI (CLI default model)",
    },
    agy: {
      cli: "agy",
      aliases: ["agy"],
      kind: "launch",
      model: null,
      effort: null,
      allowedEfforts: [],
      neverLaunch: false,
      label: "agy",
      description: "Antigravity CLI (CLI default model)",
    },
    claude: {
      cli: "claude",
      aliases: ["claude", "cc"],
      kind: "note_only",
      model: null,
      effort: null,
      allowedEfforts: [],
      neverLaunch: true,
      label: "claude",
      description: "Leave a note in the card for the user to copy manually",
    },
  },
  defaults: {
    codex: {
      commander: "codex",
      worker: "codex",
      subordinate: "codex",
      reviewer: "codex",
    },
    agy: {
      commander: "agy",
      worker: "agy",
      subordinate: "agy",
      reviewer: "agy",
    },
    claude: {
      commander: "note_only",
      worker: "note_only",
      subordinate: "note_only",
      reviewer: "note_only",
    },
  },
};

export const DEFAULT_RELEASE_POLICY: PolicyDraftObject = {
  schemaVersion: 1,
  default: "deny",
  rules: [
    {
      caller: ["human"],
      target: ["claude", "codex", "agy"],
      actions: {
        launch_new: "allow",
        resume: "allow",
        stage_into_interactive: "allow",
        read: "allow",
      },
    },
    {
      caller: ["claude", "codex", "agy"],
      target: ["claude", "codex", "agy"],
      actions: {
        launch_new: "allow",
        resume: "allow",
        stage_into_interactive: "deny",
        read: "allow",
      },
      constraints: { resumeScope: "owned_task_tree" },
    },
  ],
};

function deepClone<T>(val: T): T {
  return JSON.parse(JSON.stringify(val)) as T;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((v, idx) => deepEqual(v, b[idx]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined);
    const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined);
    if (keysA.length !== keysB.length) {
      return false;
    }
    return keysA.every(
      (k) =>
        Object.prototype.hasOwnProperty.call(recB, k) &&
        deepEqual(recA[k], recB[k])
    );
  }
  return false;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function serializeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function setNestedField(
  root: Record<string, unknown>,
  pathParts: string[],
  value: unknown
): void {
  let cur = root;
  for (let i = 0; i < pathParts.length - 1; i++) {
    const key = pathParts[i];
    if (!isPlainRecord(cur[key])) {
      cur[key] = {};
    }
    cur = cur[key] as Record<string, unknown>;
  }
  cur[pathParts[pathParts.length - 1]] = value;
}

function getNestedField(
  root: Record<string, unknown>,
  pathParts: readonly string[]
): unknown {
  let cur: unknown = root;
  for (const part of pathParts) {
    if (!isPlainRecord(cur)) {
      return undefined;
    }
    cur = cur[part];
  }
  return cur;
}

function computeSparsePatch(
  savedObj: Record<string, unknown>,
  draftObj: Record<string, unknown>
): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {};
  const allKeys = new Set([
    ...Object.keys(savedObj),
    ...Object.keys(draftObj),
  ]);
  for (const key of allKeys) {
    const sv = savedObj[key];
    const dv = draftObj[key];
    if (deepEqual(sv, dv)) {
      continue;
    }
    if (isPlainRecord(sv) && isPlainRecord(dv)) {
      const sub = computeSparsePatch(sv, dv);
      if (sub && Object.keys(sub).length > 0) {
        patch[key] = sub;
      }
    } else if (dv !== undefined) {
      patch[key] = deepClone(dv);
    }
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

interface ExpandedCellRecord {
  effect: PolicyEffectKind;
  resumeScope: PolicyResumeScopeKind | null;
  autoHandover: boolean | null;
  ruleIndex: number | null;
  source: "hard_denied" | "rule" | "default";
}

interface ExpandedPolicyView {
  matrix: Record<string, Record<string, Record<string, ExpandedCellRecord>>>;
  overrides: Map<string, ExpandedCellRecord>;
}

function overrideMapKey(
  caller: PolicyCallerKind,
  target: PolicyTargetCliKind,
  targetEntry: string,
  action: PolicyActionKind
): string {
  return `${caller}|${target}|${targetEntry}|${action}`;
}

export function expandPolicyForUi(policy: PolicyDraftObject): ExpandedPolicyView {
  const matrix: Record<
    string,
    Record<string, Record<string, ExpandedCellRecord>>
  > = {};
  const explicit: Record<string, ExpandedCellRecord> = {};
  const overrides = new Map<string, ExpandedCellRecord>();

  const rules = Array.isArray(policy.rules) ? policy.rules : [];
  for (let idx = 0; idx < rules.length; idx++) {
    const rule = rules[idx];
    if (!rule || !Array.isArray(rule.caller) || !Array.isArray(rule.target)) {
      continue;
    }
    const te =
      typeof rule.targetEntry === "string" && rule.targetEntry.trim()
        ? rule.targetEntry.trim()
        : null;
    const cons = isPlainRecord(rule.constraints) ? rule.constraints : {};
    const rScope =
      cons.resumeScope === "owned_task_tree" || cons.resumeScope === "any"
        ? cons.resumeScope
        : null;
    const aHand =
      typeof cons.autoHandover === "boolean" ? cons.autoHandover : null;
    const actionsObj = isPlainRecord(rule.actions) ? rule.actions : {};

    for (const caller of rule.caller) {
      for (const target of rule.target) {
        for (const act of POLICY_ACTIONS) {
          const eff = actionsObj[act];
          if (eff !== "allow" && eff !== "note_only" && eff !== "deny") {
            continue;
          }
          if (te) {
            overrides.set(overrideMapKey(caller, target, te, act), {
              effect: eff,
              resumeScope: rScope,
              autoHandover: aHand,
              ruleIndex: idx,
              source: "rule",
            });
          } else {
            explicit[`${caller}|${target}|${act}`] = {
              effect: eff,
              resumeScope: rScope,
              autoHandover: aHand,
              ruleIndex: idx,
              source: "rule",
            };
          }
        }
      }
    }
  }

  const defaultEff: PolicyEffectKind =
    policy.default === "allow" ||
    policy.default === "note_only" ||
    policy.default === "deny"
      ? policy.default
      : "deny";

  const hasAnyReadRule = rules.some(
    (r) => r && isPlainRecord(r.actions) && "read" in r.actions
  );
  const migratePreRead = rules.length > 0 && !hasAnyReadRule;

  for (const caller of POLICY_CALLERS) {
    matrix[caller] = {};
    for (const target of POLICY_TARGETS) {
      matrix[caller][target] = {};
      for (const action of POLICY_ACTIONS) {
        if (caller === "unknown") {
          matrix[caller][target][action] = {
            effect: "deny",
            resumeScope: null,
            autoHandover: null,
            ruleIndex: null,
            source: "hard_denied",
          };
          continue;
        }
        const hit = explicit[`${caller}|${target}|${action}`];
        if (hit) {
          matrix[caller][target][action] = hit;
        } else if (action === "read" && migratePreRead) {
          matrix[caller][target][action] = {
            effect: "allow",
            resumeScope: null,
            autoHandover: null,
            ruleIndex: null,
            source: "default",
          };
        } else {
          matrix[caller][target][action] = {
            effect: defaultEff,
            resumeScope: null,
            autoHandover: null,
            ruleIndex: null,
            source: "default",
          };
        }
      }
    }
  }

  return { matrix, overrides };
}

function splitRuleExcludingTuple(
  rule: PolicyRuleRecord,
  caller: PolicyCallerKind,
  target: PolicyTargetCliKind,
  action: PolicyActionKind,
  targetEntry: string | null
): PolicyRuleRecord[] {
  const ruleTe =
    typeof rule.targetEntry === "string" && rule.targetEntry.trim()
      ? rule.targetEntry.trim()
      : null;
  if (ruleTe !== targetEntry) {
    return [deepClone(rule)];
  }
  const callers = Array.isArray(rule.caller) ? rule.caller : [];
  const targets = Array.isArray(rule.target) ? rule.target : [];
  const actions = isPlainRecord(rule.actions) ? rule.actions : {};
  if (
    !callers.includes(caller) ||
    !targets.includes(target) ||
    !(action in actions)
  ) {
    return [deepClone(rule)];
  }

  const cloneSubset = (
    subCallers: PolicyCallerKind[],
    subTargets: PolicyTargetCliKind[],
    subActions: Partial<Record<PolicyActionKind, PolicyEffectKind>>
  ): PolicyRuleRecord => {
    const out: PolicyRuleRecord & Record<string, unknown> = {
      caller: subCallers,
      target: subTargets,
      actions: deepClone(subActions),
    };
    if (ruleTe !== null) {
      out.targetEntry = ruleTe;
    }
    if (isPlainRecord(rule.constraints) && Object.keys(rule.constraints).length > 0) {
      out.constraints = deepClone(rule.constraints);
    }
    const rawAny = rule as unknown as Record<string, unknown>;
    if (typeof rawAny.note === "string" && rawAny.note) {
      out.note = rawAny.note;
    }
    if (typeof rawAny.id === "string" && rawAny.id) {
      out.id = rawAny.id;
    }
    return out;
  };

  const out: PolicyRuleRecord[] = [];
  const otherCallers = callers.filter((c) => c !== caller);
  if (otherCallers.length > 0) {
    out.push(cloneSubset(otherCallers, [...targets], actions));
  }
  const otherTargets = targets.filter((t) => t !== target);
  if (otherTargets.length > 0) {
    out.push(cloneSubset([caller], otherTargets, actions));
  }
  const otherActions: Partial<Record<PolicyActionKind, PolicyEffectKind>> = {};
  for (const [k, v] of Object.entries(actions)) {
    if (k !== action && (v === "allow" || v === "note_only" || v === "deny")) {
      otherActions[k as PolicyActionKind] = v;
    }
  }
  if (Object.keys(otherActions).length > 0) {
    out.push(cloneSubset([caller], [target], otherActions));
  }
  return out;
}

export function applyPolicyEditToDraft(
  policy: PolicyDraftObject,
  params: {
    caller: PolicyCallerKind;
    target: PolicyTargetCliKind;
    action: PolicyActionKind;
    effect: PolicyEffectKind | "inherit";
    targetEntry?: string | null;
    resumeScope?: PolicyResumeScopeKind | null;
    autoHandover?: boolean | null; // null explicitly clears / inherits profile
  }
): PolicyDraftObject {
  if (params.caller === "unknown") {
    return policy;
  }
  const targetEntry = params.targetEntry?.trim() || null;
  const nextRules: PolicyRuleRecord[] = [];
  for (const rule of policy.rules ?? []) {
    nextRules.push(
      ...splitRuleExcludingTuple(
        rule,
        params.caller,
        params.target,
        params.action,
        targetEntry
      )
    );
  }

  if (!(targetEntry && params.effect === "inherit")) {
    const eff: PolicyEffectKind =
      params.effect === "inherit" ? "deny" : params.effect;
    const ruleObj: PolicyRuleRecord = {
      caller: [params.caller],
      target: [params.target],
      ...(targetEntry ? { targetEntry } : {}),
      actions: { [params.action]: eff },
    };
    const cons: PolicyRuleRecord["constraints"] = {};
    if (params.action === "resume") {
      if (params.resumeScope) {
        cons.resumeScope = params.resumeScope;
      } else if (eff === "allow" && params.caller !== "human") {
        cons.resumeScope = "owned_task_tree";
      }
    }
    if (typeof params.autoHandover === "boolean") {
      cons.autoHandover = params.autoHandover;
    }
    if (Object.keys(cons).length > 0) {
      ruleObj.constraints = cons;
    }
    nextRules.push(ruleObj);
  }

  const hasTe = nextRules.some(
    (r) => typeof r.targetEntry === "string" && r.targetEntry.trim().length > 0
  );
  return {
    schemaVersion: hasTe ? 2 : 1,
    default: policy.default ?? "deny",
    rules: nextRules,
  };
}

function defaultInspectNativeConfig(
  platformOverride?: NodeJS.Platform
): NativeSettingsSnapshot {
  const cfg = vscode.workspace.getConfiguration("lordOfAgent");
  const termCfg = vscode.workspace.getConfiguration("terminal.integrated");
  const skipInsp = termCfg.inspect<string[]>("commandsToSkipShell");

  const readKey = <T>(
    key: NativeSettingKey,
    defVal: T
  ): NativeSettingInspected<T> => {
    const insp = cfg.inspect<T>(key);
    return {
      key,
      defaultValue: insp?.defaultValue ?? defVal,
      globalValue: insp?.globalValue,
      workspaceValue: insp?.workspaceValue,
      workspaceFolderValue: insp?.workspaceFolderValue,
    };
  };

  const uiStyle = readKey<string>("uiStyle", "score");
  uiStyle.globalValue ??= readStoredUiStyle();
  if (uiStyle.defaultValue === "tiles") uiStyle.defaultValue = "score";
  if (uiStyle.globalValue === "tiles") uiStyle.globalValue = "score";
  if (uiStyle.workspaceValue === "tiles") uiStyle.workspaceValue = "score";
  if (uiStyle.workspaceFolderValue === "tiles") uiStyle.workspaceFolderValue = "score";

  const coreHubInsp = cfg.inspect<string>("coreHubPath");
  const srcPathInsp = cfg.inspect<string>("sourcePath");
  const coreOverride =
    (typeof coreHubInsp?.globalValue === "string" &&
      coreHubInsp.globalValue.trim()) ||
    (process.env.LORDOFAGENT_CORE_HUB_PATH ?? "").trim() ||
    "";
  const srcSetting =
    typeof srcPathInsp?.globalValue === "string"
      ? srcPathInsp.globalValue.trim()
      : "";

  return {
    uiStyle,
    terminalHost: readKey<TerminalBackendKind>("terminalHost", "vscode"),
    terminalPrelude: readKey<string>("terminalPrelude", ""),
    flashTaskbar: readKey<boolean>("flashTaskbar", true),
    taskNotifications: readKey<boolean>("taskNotifications", false),
    enableSound: readKey<boolean>("enableSound", false),
    enableWindowsToast: readKey<boolean>("enableWindowsToast", false),
    skipShellOnboarding: readKey<boolean>("skipShellOnboarding", true),
    stateDir: readKey<string>("stateDir", ""),
    pythonPath: readKey<string>("pythonPath", ""),
    commandsToSkipShell: {
      globalValue: skipInsp?.globalValue,
      workspaceValue: skipInsp?.workspaceValue,
      workspaceFolderValue: skipInsp?.workspaceFolderValue,
    },
    coreHubPathOverride: coreOverride,
    sourcePathSetting: srcSetting,
    platform: platformOverride ?? process.platform,
  };
}

function pricingKey(provider: string, model: string): string {
  return `${provider}::${model}`;
}

export function effectLabelForAction(
  effect: PolicyEffectKind,
  action: PolicyActionKind
): string {
  if (effect === "allow") {
    return "允许";
  }
  if (effect === "deny") {
    return "禁止";
  }
  return action === "launch_new" ? "只留便条" : "仅可手动复制";
}

export function formatCliLabel(cli: PolicyTargetCliKind | PolicyCallerKind): string {
  if (cli === "human") return "我本人";
  if (cli === "claude") return "Claude";
  if (cli === "codex") return "Codex";
  if (cli === "agy") return "agy";
  return "身份未知";
}

export function formatActionLabel(action: PolicyActionKind): string {
  if (action === "launch_new") return "新建任务";
  if (action === "resume") return "恢复会话";
  if (action === "read") return "读取对话";
  return "暂存附件";
}

function parseFiniteNonNegPrice(raw: string): number | null {
  const clean = raw.trim();
  if (!clean) {
    return null;
  }
  const num = Number(clean);
  if (!Number.isFinite(num) || num < 0) {
    return NaN;
  }
  return num;
}

export class SettingsPanelManager
  implements vscode.WebviewPanelSerializer, vscode.Disposable
{
  public static readonly viewType = SETTINGS_PANEL_VIEW_TYPE;
  public static readonly panelTitle = SETTINGS_PANEL_TITLE;

  private panel: vscode.WebviewPanel | null = null;
  private panelDisposables: vscode.Disposable[] = [];
  private htmlInitialized = false;
  private webviewReady = false;
  private disposed = false;
  private stateVersion = 0;

  private activeSection: SettingsSectionId = "permissions";
  private activeAction: PolicyActionKind = "launch_new";
  private selectedCaller: PolicyCallerKind = "codex";
  private selectedTarget: PolicyTargetCliKind = "agy";
  private selectedTargetEntry: string | null = null;
  private rosterSearch = "";
  private highlightedPrice: { provider: string; model: string } | null = null;
  private deepLinkBanner: {
    reason?: string;
    historicalRuleSummary?: string;
  } | null = null;

  private checklistDismissed = false;
  private checklistExpanded = true;

  private savedVersions: Partial<ConfigVersionsInfo> = {};
  private savedProfile: Record<string, unknown> = deepClone(DEFAULT_PROFILE);
  private draftProfile: Record<string, unknown> = deepClone(DEFAULT_PROFILE);
  private savedRoster: RosterDraftObject = deepClone(DEFAULT_ROSTER);
  private draftRoster: RosterDraftObject = deepClone(DEFAULT_ROSTER);
  private savedPolicy: PolicyDraftObject = deepClone(DEFAULT_RELEASE_POLICY);
  private draftPolicy: PolicyDraftObject = deepClone(DEFAULT_RELEASE_POLICY);
  private policyFromUserFile = false;
  private readonly loadedSections = new Set<string>();
  private readonly policyExplainCache = new Map<string, PolicyExplainDetailResult>();

  private pricingDefaultProviders: UserPricingProviders = {
    claude: {},
    codex: {},
    agy: {},
  };
  private savedPricingUserProviders: UserPricingProviders = {
    claude: {},
    codex: {},
    agy: {},
  };
  private pricingDraftInputs: Record<string, UserPricingDraftEntry> = {};
  private unpricedModels: UnpricedModelRecord[] = [];

  private nativeInspected: NativeSettingsSnapshot;
  private savedNativeGlobal: Record<NativeSettingKey, unknown> = {
    uiStyle: undefined,
    terminalHost: undefined,
    terminalPrelude: undefined,
    flashTaskbar: undefined,
    taskNotifications: undefined,
    enableSound: undefined,
    enableWindowsToast: undefined,
    skipShellOnboarding: undefined,
    stateDir: undefined,
    pythonPath: undefined,
  };
  private draftNativeGlobal: Record<NativeSettingKey, unknown> = {
    uiStyle: undefined,
    terminalHost: undefined,
    terminalPrelude: undefined,
    flashTaskbar: undefined,
    taskNotifications: undefined,
    enableSound: undefined,
    enableWindowsToast: undefined,
    skipShellOnboarding: undefined,
    stateDir: undefined,
    pythonPath: undefined,
  };

  private usageSnapshot: UsageSnapshotResult | null = null;
  private doctor: DoctorResult | null = null;
  private accounts: Partial<Record<CliKind, CliAccountInfo>> | null = null;
  private hooksDoctor: HooksDoctorResult | null = null;
  private hooksSelectedClis: CliKind[] = ["claude", "codex", "agy"];
  private hooksSelectedClisUserSet = false;
  private hooksPlanPreview: HooksPlanResult | null = null;
  private hooksRemovePreview: HooksRemoveResult | null = null;
  private statuslineStatus: UsageStatuslineResult | null = null;
  private statuslinePreview: UsageStatuslineResult | null = null;
  private taskCleanupPreview: TaskCleanupResult | null = null;
  private acceptedBuildDiag: AcceptedBuildDiagStatus = {
    configured: false,
    sourcePath: "",
    ok: false,
    stage: "unconfigured",
    message: "未配置开发源码目录（公开用户走 VSIX 安装，无需配置）",
  };
  private simulator: SimulatorComparisonView = {
    loading: false,
    caller: "codex",
    target: "agy",
    targetEntry: null,
    action: "launch_new",
    savedEffect: null,
    savedSource: null,
    savedReason: null,
    savedRuleSummary: null,
    draftEffect: null,
    draftSource: null,
    draftReason: null,
    draftRuleSummary: null,
    capabilityBlock: null,
    error: null,
  };
  private simSequence = 0;

  private configDir = "";
  private configValid = true;
  private configErrors: Array<Record<string, unknown>> = [];
  private configWarnings: Array<Record<string, unknown>> = [];

  private bannerMessage: {
    tone: "info" | "success" | "error" | "warn";
    text: string;
  } | null = null;
  private busy = false;
  private lastStatePayload: SettingsWebviewStatePayload | null = null;
  private lastRenderedHtml = "";

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly hubClient: HubClient,
    private readonly options?: SettingsPanelManagerOptions
  ) {
    const dismissed = options?.memento?.get<boolean>(
      FIRST_RUN_DISMISSED_MEMENTO_KEY
    );
    this.checklistDismissed = Boolean(dismissed);
    this.checklistExpanded = !this.checklistDismissed;
    this.nativeInspected = this.readNativeConfig();
  }

  private getEffectiveConfigDir(): string | undefined {
    return this.options?.configDir ?? this.hubClient.getConfigDir();
  }

  private getExtensionVersion(): string {
    return this.options?.getExtensionVersion?.() ?? "0.9.0";
  }

  private getPlatform(): NodeJS.Platform {
    return (
      this.options?.platformOverride ??
      this.nativeInspected.platform ??
      process.platform
    );
  }

  private readNativeConfig(): NativeSettingsSnapshot {
    return this.options?.inspectNativeConfig
      ? this.options.inspectNativeConfig()
      : defaultInspectNativeConfig(this.options?.platformOverride);
  }

  public isOpen(): boolean {
    return this.panel !== null;
  }

  public getStateSnapshot(): SettingsWebviewStatePayload | null {
    return this.lastStatePayload;
  }

  public getRenderedHtml(): string {
    return this.lastRenderedHtml;
  }

  public isDirty(): boolean {
    return this.computeDirtyCounts().total > 0;
  }

  public async open(deepLink?: SettingsDeepLink): Promise<void> {
    if (this.disposed) {
      return;
    }
    const alreadyOpen = this.panel !== null;

    if (!alreadyOpen) {
      await this.loadReadOnlySnapshots(false);
    }

    if (deepLink) {
      this.applyDeepLink(deepLink);
    }

    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Active);
      await this.refreshSimulator();
      this.pushState();
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      SettingsPanelManager.viewType,
      SettingsPanelManager.panelTitle,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")],
      }
    );
    this.attachPanel(panel);
    await this.refreshSimulator();
    this.pushState();
  }

  public async deserializeWebviewPanel(
    webviewPanel: vscode.WebviewPanel,
    _state: unknown
  ): Promise<void> {
    if (this.disposed) {
      webviewPanel.dispose();
      return;
    }
    if (!this.panel) {
      await this.loadReadOnlySnapshots(false);
    }
    this.attachPanel(webviewPanel);
    await this.refreshSimulator();
    this.pushState();
  }

  private attachPanel(panel: vscode.WebviewPanel): void {
    this.disposePanelWatchers();
    this.panel = panel;
    this.htmlInitialized = false;
    this.webviewReady = false;
    panel.title = SettingsPanelManager.panelTitle;

    this.panelDisposables.push(
      panel.webview.onDidReceiveMessage((msg: unknown) => {
        void this.handleMessage(msg);
      }),
      panel.onDidDispose(() => {
        this.panel = null;
        this.htmlInitialized = false;
        this.webviewReady = false;
        this.disposePanelWatchers();
      })
    );

    this.renderWebviewShell();
  }

  private disposePanelWatchers(): void {
    for (const d of this.panelDisposables) {
      try {
        d.dispose();
      } catch {
        // Ignore disposal errors.
      }
    }
    this.panelDisposables = [];
  }

  public async requestClose(): Promise<boolean> {
    if (!this.isDirty()) {
      this.panel?.dispose();
      return true;
    }
    const dirtyCount = this.computeDirtyCounts().total;
    if (this.options?.confirmDirtyClose) {
      const choice = await this.options.confirmDirtyClose(dirtyCount);
      if (choice === "save") {
        const res = await this.saveChanges();
        if (res.ok) {
          this.panel?.dispose();
          return true;
        }
        return false;
      }
      if (choice === "discard") {
        this.discardDraft();
        this.panel?.dispose();
        return true;
      }
      return false;
    }
    const picked = await vscode.window.showWarningMessage(
      `LordOfAgent 设置中有 ${dirtyCount} 项未保存更改。`,
      { modal: true },
      "保存并关闭",
      "放弃更改并关闭"
    );
    if (picked === "保存并关闭") {
      const res = await this.saveChanges();
      if (res.ok) {
        this.panel?.dispose();
        return true;
      }
      return false;
    }
    if (picked === "放弃更改并关闭") {
      this.discardDraft();
      this.panel?.dispose();
      return true;
    }
    return false;
  }

  public applyDeepLink(deepLink: SettingsDeepLink): void {
    if (deepLink.section) {
      this.activeSection = deepLink.section;
    } else if (deepLink.provider || deepLink.model) {
      this.activeSection = "usage";
    } else if (
      deepLink.caller ||
      deepLink.target ||
      deepLink.action ||
      deepLink.targetEntry
    ) {
      this.activeSection = "permissions";
    }

    if (
      deepLink.action &&
      POLICY_ACTIONS.includes(deepLink.action as PolicyActionKind)
    ) {
      this.activeAction = deepLink.action;
    }
    if (
      deepLink.caller &&
      POLICY_CALLERS.includes(deepLink.caller) &&
      deepLink.caller !== "unknown"
    ) {
      this.selectedCaller = deepLink.caller;
    }
    if (deepLink.target && POLICY_TARGETS.includes(deepLink.target)) {
      this.selectedTarget = deepLink.target;
    }
    if (deepLink.targetEntry !== undefined) {
      const cleanTe = deepLink.targetEntry?.trim() || null;
      this.selectedTargetEntry = cleanTe;
      if (cleanTe && this.draftRoster.targets[cleanTe]) {
        this.selectedTarget = this.draftRoster.targets[cleanTe].cli;
      }
    } else if (deepLink.target) {
      this.selectedTargetEntry = null;
    }

    if (deepLink.provider && deepLink.model) {
      this.highlightedPrice = {
        provider: deepLink.provider.trim().toLowerCase(),
        model: deepLink.model.trim(),
      };
      this.ensurePricingDraftSlot(
        this.highlightedPrice.provider as PolicyTargetCliKind,
        this.highlightedPrice.model
      );
    }

    if (deepLink.reason || deepLink.historicalRuleSummary) {
      this.deepLinkBanner = {
        reason: deepLink.reason,
        historicalRuleSummary: deepLink.historicalRuleSummary,
      };
    } else {
      this.deepLinkBanner = null;
    }
  }

  private ensurePricingDraftSlot(
    provider: PolicyTargetCliKind,
    model: string
  ): void {
    if (!PRICING_PROVIDERS.includes(provider) || !model.trim()) {
      return;
    }
    const cleanModel = model.trim();
    const k = pricingKey(provider, cleanModel);
    if (!this.pricingDraftInputs[k]) {
      const userRate = this.savedPricingUserProviders[provider]?.[cleanModel];
      this.pricingDraftInputs[k] = {
        provider,
        model: cleanModel,
        input: userRate ? String(userRate.input) : "",
        cached_input: userRate ? String(userRate.cached_input) : "",
        cache_write: userRate ? String(userRate.cache_write) : "",
        output: userRate ? String(userRate.output) : "",
      };
    }
  }

  private async loadSectionDiagnostics(section: SettingsSectionId): Promise<void> {
    if (this.loadedSections.has(section)) {
      return;
    }
    const cfgDir = this.getEffectiveConfigDir();
    const extVer = this.getExtensionVersion();
    if (section === "diagnostics" || section === "execution") {
      this.loadedSections.add("diagnostics");
      this.loadedSections.add("execution");
      const [docRes, hDocRes, slRes, acctRes] = await Promise.all([
        this.hubClient
          .doctor({ extensionVersion: extVer, configDir: cfgDir })
          .catch(() => null),
        this.hubClient.hooksDoctor({ configDir: cfgDir }).catch(() => null),
        this.hubClient.usageStatusline("status", { configDir: cfgDir }).catch(() => null),
        typeof this.hubClient.accountsResolve === "function"
          ? this.hubClient.accountsResolve({ configDir: cfgDir }).catch(() => null)
          : Promise.resolve(null),
      ]);
      this.doctor = docRes;
      this.hooksDoctor = hDocRes;
      this.statuslineStatus = slRes;
      const docAccounts =
        docRes && "accounts" in docRes && docRes.accounts
          ? docRes.accounts
          : null;
      this.accounts =
        acctRes && acctRes.ok && acctRes.accounts
          ? acctRes.accounts
          : docAccounts;
      if (!this.hooksSelectedClisUserSet && this.accounts) {
        const installed = (["claude", "codex", "agy"] as CliKind[]).filter(
          (c) => this.accounts?.[c]?.executable_found !== false
        );
        if (installed.length > 0) {
          this.hooksSelectedClis = installed;
        }
      }
      if (docRes && "config" in docRes) {
        this.configValid = Boolean(docRes.config?.valid ?? docRes.ok);
        this.configErrors = deepClone(docRes.config?.errors ?? []);
        this.configWarnings = deepClone(docRes.config?.warnings ?? []);
        if (!this.configDir && docRes.config?.config_dir) {
          this.configDir = docRes.config.config_dir;
        }
      } else if (docRes && !docRes.ok) {
        this.configValid = false;
        this.configErrors = [
          {
            file: "doctor",
            message:
              "message" in docRes && typeof docRes.message === "string"
                ? docRes.message
                : "诊断检查失败",
          },
        ];
      }
      return;
    }
    if (section === "usage") {
      this.loadedSections.add("usage");
      const usageRes = await this.hubClient
        .usageSnapshot({ configDir: cfgDir })
        .catch(() => null);
      this.usageSnapshot = usageRes;
      if (usageRes && usageRes.ok) {
        this.unpricedModels = deepClone(usageRes.unpriced_models ?? []);
        for (const um of this.unpricedModels) {
          const prov = String(um.provider || "").toLowerCase() as PolicyTargetCliKind;
          if (PRICING_PROVIDERS.includes(prov) && um.model) {
            this.ensurePricingDraftSlot(prov, um.model);
          }
        }
      }
    }
  }

  private async loadReadOnlySnapshots(preserveDraft: boolean): Promise<void> {
    const cfgDir = this.getEffectiveConfigDir();
    this.loadedSections.clear();
    this.policyExplainCache.clear();
    const snapRes = await this.hubClient
      .configSnapshot({ configDir: cfgDir })
      .catch(
        (err): ConfigSnapshotSuccessResult =>
          ({
            ok: false,
            error: "snapshot_failed",
            message: String(err),
          }) as unknown as ConfigSnapshotSuccessResult
      );
    await this.loadSectionDiagnostics(this.activeSection);

    this.nativeInspected = this.readNativeConfig();
    if (!preserveDraft) {
      const nativeKeys: NativeSettingKey[] = [
        "uiStyle",
        "terminalHost",
        "terminalPrelude",
        "flashTaskbar",
        "taskNotifications",
        "enableSound",
        "enableWindowsToast",
        "skipShellOnboarding",
        "stateDir",
        "pythonPath",
      ];
      for (const k of nativeKeys) {
        const gVal = this.nativeInspected[k]?.globalValue;
        this.savedNativeGlobal[k] = gVal;
        this.draftNativeGlobal[k] = gVal;
      }
    }

    this.acceptedBuildDiag = this.evaluateAcceptedBuildDiag(
      this.nativeInspected.sourcePathSetting ?? "",
      cfgDir
    );

    if (snapRes && snapRes.ok) {
      const snap = snapRes as ConfigSnapshotSuccessResult;
      this.configDir = snap.config_dir ?? cfgDir ?? "";
      this.savedVersions = deepClone(snap.versions ?? {});
      this.savedProfile = deepClone(snap.profile ?? DEFAULT_PROFILE);
      if (
        !isPlainRecord(this.savedProfile.pricing) ||
        typeof (this.savedProfile.pricing as Record<string, unknown>).autoFetchLiteLLM !== "boolean"
      ) {
        const prevPricing = isPlainRecord(this.savedProfile.pricing)
          ? { ...(this.savedProfile.pricing as Record<string, unknown>) }
          : {};
        prevPricing.autoFetchLiteLLM = true;
        this.savedProfile.pricing = prevPricing;
      }
      this.savedRoster = deepClone(
        (snap.roster as unknown as RosterDraftObject) ?? DEFAULT_ROSTER
      );
      this.savedPolicy = deepClone(
        (snap.policy as unknown as PolicyDraftObject) ?? DEFAULT_RELEASE_POLICY
      );

      const filesMeta = isPlainRecord(snap.files) ? snap.files : {};
      const polMeta = isPlainRecord(filesMeta["policy.json"])
        ? filesMeta["policy.json"]
        : {};
      this.policyFromUserFile = Boolean(polMeta.exists);

      // Separate default seed pricing vs user-defined pricing overrides
      const defaultProvs: UserPricingProviders = {
        claude: {},
        codex: {},
        agy: {},
      };
      const userProvs: UserPricingProviders = {
        claude: {},
        codex: {},
        agy: {},
      };
      const snapPricingProvs = snap.pricing?.providers ?? {};
      const snapPricingProvSrc = snap.pricing?.provenance ?? {};
      for (const prov of PRICING_PROVIDERS) {
        const models = snapPricingProvs[prov] ?? {};
        const srcs = snapPricingProvSrc[prov] ?? {};
        for (const [mName, rates] of Object.entries(models)) {
          if (srcs[mName] === "user") {
            userProvs[prov][mName] = deepClone(rates);
          } else {
            defaultProvs[prov][mName] = deepClone(rates);
          }
        }
      }
      this.pricingDefaultProviders = defaultProvs;
      this.savedPricingUserProviders = userProvs;

      if (!preserveDraft) {
        this.draftProfile = deepClone(this.savedProfile);
        this.draftRoster = deepClone(this.savedRoster);
        this.draftPolicy = deepClone(this.savedPolicy);
        this.rebuildPricingDraftInputsFromSaved();
      }
    } else {
      const errMsg =
        snapRes && !snapRes.ok
          ? snapRes.message
          : "无法读取配置文件快照";
      this.configErrors = [{ file: "config", message: errMsg }];
    }
  }

  private rebuildPricingDraftInputsFromSaved(): void {
    const next: Record<string, UserPricingDraftEntry> = {};
    for (const prov of PRICING_PROVIDERS) {
      const models = this.savedPricingUserProviders[prov] ?? {};
      for (const [model, rates] of Object.entries(models)) {
        next[pricingKey(prov, model)] = {
          provider: prov,
          model,
          input: String(rates.input),
          cached_input: String(rates.cached_input),
          cache_write: String(rates.cache_write),
          output: String(rates.output),
        };
      }
    }
    this.pricingDraftInputs = next;
    for (const um of this.unpricedModels) {
      const prov = String(um.provider || "").toLowerCase() as PolicyTargetCliKind;
      if (PRICING_PROVIDERS.includes(prov) && um.model) {
        this.ensurePricingDraftSlot(prov, um.model);
      }
    }
    if (this.highlightedPrice) {
      this.ensurePricingDraftSlot(
        this.highlightedPrice.provider as PolicyTargetCliKind,
        this.highlightedPrice.model
      );
    }
  }

  private evaluateAcceptedBuildDiag(
    sourcePath: string,
    cfgDir?: string
  ): AcceptedBuildDiagStatus {
    const trimmed = sourcePath.trim();
    if (!trimmed) {
      return {
        configured: false,
        sourcePath: "",
        ok: true,
        stage: "unconfigured",
        message: "未配置开发源码目录（公开用户通过 VSIX 安装）",
      };
    }
    const val = validateSourceCheckout(trimmed);
    if (!val.ok) {
      return {
        configured: true,
        sourcePath: trimmed,
        ok: false,
        stage: "invalid_source",
        message: val.message,
      };
    }
    const vers = readSourceVersions(val.resolvedPath);
    if (!vers.ok) {
      return {
        configured: true,
        sourcePath: val.resolvedPath,
        ok: false,
        stage: vers.stage,
        message: vers.message,
      };
    }
    const cfgCheck = checkRequiredConfigForTargetVersion(
      vers.coreVersion,
      cfgDir
    );
    if (!cfgCheck.ok) {
      return {
        configured: true,
        sourcePath: val.resolvedPath,
        ok: false,
        stage: cfgCheck.stage,
        message: cfgCheck.message,
        coreVersion: vers.coreVersion,
        extVersion: vers.extVersion,
      };
    }
    const acc = verifyAcceptedBuild(
      val.resolvedPath,
      vers.coreVersion,
      vers.extVersion
    );
    if (!acc.ok) {
      return {
        configured: true,
        sourcePath: val.resolvedPath,
        ok: false,
        stage: acc.stage,
        message: acc.message,
        coreVersion: vers.coreVersion,
        extVersion: vers.extVersion,
      };
    }
    return {
      configured: true,
      sourcePath: val.resolvedPath,
      ok: true,
      stage: "accepted",
      message: `已通过验收校验（${vers.coreVersion} · tree=${acc.computedTreeSha256.slice(0, 10)}）`,
      coreVersion: vers.coreVersion,
      extVersion: vers.extVersion,
    };
  }

  private evaluatePolicyCellLocally(
    policy: PolicyDraftObject,
    caller: PolicyCallerKind,
    target: PolicyTargetCliKind,
    targetEntry: string | null,
    action: PolicyActionKind
  ): {
    effect: PolicyEffectKind;
    source: string;
    reason: string;
    matchingRule: Record<string, unknown> | null;
  } | null {
    if (caller === "unknown") {
      return {
        effect: "deny",
        source: "hard_denied",
        reason: "unknown callers are always denied",
        matchingRule: null,
      };
    }
    const expanded = expandPolicyForUi(policy);
    const rules = Array.isArray(policy.rules) ? policy.rules : [];
    const ov = targetEntry
      ? expanded.overrides.get(overrideMapKey(caller, target, targetEntry, action))
      : undefined;
    if (ov) {
      const rule = ov.ruleIndex !== null ? rules[ov.ruleIndex] ?? null : null;
      return {
        effect: ov.effect,
        source: "target_entry_rule",
        reason: `matched targetEntry rule for ${targetEntry} (${caller} -> ${target}, ${action})`,
        matchingRule: rule as unknown as Record<string, unknown> | null,
      };
    }
    const cell = expanded.matrix[caller]?.[target]?.[action];
    if (cell) {
      const rule = cell.ruleIndex !== null ? rules[cell.ruleIndex] ?? null : null;
      return {
        effect: cell.effect,
        source: cell.source,
        reason:
          cell.source === "rule"
            ? `matched policy rule (${caller} -> ${target}, ${action})`
            : `policy default = ${cell.effect}`,
        matchingRule: rule as unknown as Record<string, unknown> | null,
      };
    }
    const defEff: PolicyEffectKind =
      policy.default === "allow" ||
      policy.default === "note_only" ||
      policy.default === "deny"
        ? policy.default
        : "deny";
    return {
      effect: defEff,
      source: "default",
      reason: `policy default = ${defEff}`,
      matchingRule: null,
    };
  }

  private async refreshSimulator(): Promise<void> {
    const seq = ++this.simSequence;
    const caller = this.selectedCaller;
    const target = this.selectedTarget;
    const targetEntry = this.selectedTargetEntry;
    const action = this.activeAction;
    const cfgDir = this.getEffectiveConfigDir();

    // Audit §16 & §20.2: Evaluate standard matrix/exception cells locally -> ZERO Python processes on cell navigation!
    const localSaved = this.evaluatePolicyCellLocally(
      this.savedPolicy,
      caller,
      target,
      targetEntry,
      action
    );
    const localDraft = this.evaluatePolicyCellLocally(
      this.draftPolicy,
      caller,
      target,
      targetEntry,
      action
    );
    if (localSaved && localDraft) {
      let capBlock: string | null = null;
      const entryCfg = targetEntry
        ? this.draftRoster.targets[targetEntry]
        : undefined;
      const entryNeverLaunch = entryCfg
        ? entryCfg.neverLaunch || entryCfg.kind === "note_only"
        : target === "claude";
      if (
        entryNeverLaunch &&
        (action === "launch_new" || action === "resume") &&
        localDraft.effect === "allow"
      ) {
        capBlock = "规则允许 · 名单仅便条（实际不能启动后台任务）";
      }
      this.simulator = {
        loading: false,
        caller,
        target,
        targetEntry,
        action,
        savedEffect: localSaved.effect,
        savedSource: localSaved.source,
        savedReason: localSaved.reason,
        savedRuleSummary: localSaved.matchingRule
          ? JSON.stringify(localSaved.matchingRule)
          : null,
        draftEffect: localDraft.effect,
        draftSource: localDraft.source,
        draftReason: localDraft.reason,
        draftRuleSummary: localDraft.matchingRule
          ? JSON.stringify(localDraft.matchingRule)
          : null,
        capabilityBlock: capBlock,
        error: null,
      };
      return;
    }

    this.simulator = {
      ...this.simulator,
      loading: true,
      caller,
      target,
      targetEntry,
      action,
      error: null,
    };

    try {
      const savedKey = `saved|${cfgDir ?? ""}|${caller}|${target}|${targetEntry ?? ""}|${action}`;
      let savedExp = this.policyExplainCache.get(savedKey);
      const draftSameAsSaved =
        JSON.stringify(this.draftPolicy) === JSON.stringify(this.savedPolicy) &&
        JSON.stringify(this.draftRoster) === JSON.stringify(this.savedRoster);
      const [fetchedSaved, draftExp] = await Promise.all([
        savedExp
          ? Promise.resolve(savedExp)
          : this.hubClient.policyExplain({
              caller,
              target,
              targetEntry: targetEntry ?? undefined,
              action,
              configDir: cfgDir,
            }),
        draftSameAsSaved && savedExp
          ? Promise.resolve(savedExp)
          : this.hubClient.policyExplain({
              caller,
              target,
              targetEntry: targetEntry ?? undefined,
              action,
              draftStdinJson: {
                roster: this.draftRoster,
                policy: this.draftPolicy,
              },
              configDir: cfgDir,
            }),
      ]);
      savedExp = fetchedSaved;
      if (savedExp.ok) {
        this.policyExplainCache.set(savedKey, savedExp);
      }

      if (seq !== this.simSequence) {
        return;
      }

      const savedDec = savedExp.ok ? savedExp.decision : undefined;
      const draftDec = draftExp.ok ? draftExp.decision : undefined;

      let capBlock: string | null = null;
      const entryCfg = targetEntry
        ? this.draftRoster.targets[targetEntry]
        : undefined;
      const entryNeverLaunch = entryCfg
        ? entryCfg.neverLaunch || entryCfg.kind === "note_only"
        : target === "claude";
      if (
        entryNeverLaunch &&
        (action === "launch_new" || action === "resume") &&
        draftDec?.effect === "allow"
      ) {
        capBlock = "规则允许 · 名单仅便条（实际不能启动后台任务）";
      }

      this.simulator = {
        loading: false,
        caller,
        target,
        targetEntry,
        action,
        savedEffect: savedDec?.effect ?? null,
        savedSource: savedDec?.source ?? null,
        savedReason: savedDec?.reason ?? null,
        savedRuleSummary: savedExp.matching_rule
          ? JSON.stringify(savedExp.matching_rule)
          : null,
        draftEffect: draftDec?.effect ?? null,
        draftSource: draftDec?.source ?? null,
        draftReason: draftDec?.reason ?? null,
        draftRuleSummary: draftExp.matching_rule
          ? JSON.stringify(draftExp.matching_rule)
          : null,
        capabilityBlock: capBlock,
        error:
          !draftExp.ok
            ? draftExp.errors?.join("; ") || draftExp.error || "模拟校验失败"
            : null,
      };
    } catch (err) {
      if (seq !== this.simSequence) {
        return;
      }
      this.simulator = {
        ...this.simulator,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private buildPricingResultFromDraft(): {
    valid: boolean;
    errors: string[];
    userProviders: UserPricingProviders;
  } {
    const errors: string[] = [];
    const userProviders: UserPricingProviders = {
      claude: {},
      codex: {},
      agy: {},
    };
    for (const item of Object.values(this.pricingDraftInputs)) {
      const fields = [
        item.input.trim(),
        item.cached_input.trim(),
        item.cache_write.trim(),
        item.output.trim(),
      ];
      const allBlank = fields.every((f) => f === "");
      if (allBlank) {
        continue;
      }
      const anyBlank = fields.some((f) => f === "");
      if (anyBlank) {
        errors.push(
          `单价不完整：${item.provider}/${item.model} 需同时填写 4 项单价，或全部留空保持未知。`
        );
        continue;
      }
      const inNum = parseFiniteNonNegPrice(item.input);
      const cachedNum = parseFiniteNonNegPrice(item.cached_input);
      const writeNum = parseFiniteNonNegPrice(item.cache_write);
      const outNum = parseFiniteNonNegPrice(item.output);
      if (
        inNum === null ||
        cachedNum === null ||
        writeNum === null ||
        outNum === null ||
        Number.isNaN(inNum) ||
        Number.isNaN(cachedNum) ||
        Number.isNaN(writeNum) ||
        Number.isNaN(outNum)
      ) {
        errors.push(
          `单价无效：${item.provider}/${item.model} 必须为非负有限数字。`
        );
        continue;
      }
      userProviders[item.provider][item.model] = {
        input: inNum,
        cached_input: cachedNum,
        cache_write: writeNum,
        output: outNum,
      };
    }
    return {
      valid: errors.length === 0,
      errors,
      userProviders,
    };
  }

  private validateDraft(): string[] {
    const errors: string[] = [];

    // 1. Validate roster
    const targets = this.draftRoster.targets ?? {};
    const targetKeys = Object.keys(targets);
    if (targetKeys.length === 0) {
      errors.push("名单不能为空，至少保留一个目标条目。");
    }
    const seenAliases = new Map<string, string>();
    for (const [canon, entry] of Object.entries(targets)) {
      const cleanCanon = canon.trim().toLowerCase();
      if (!cleanCanon) {
        errors.push("名单存在空标识条目。");
        continue;
      }
      if (!["codex", "agy", "claude"].includes(entry.cli)) {
        errors.push(`名单 ${canon} 的 CLI 无效：${String(entry.cli)}`);
      }
      const prevOwner = seenAliases.get(cleanCanon);
      if (prevOwner && prevOwner !== canon) {
        errors.push(`名单标识 ${canon} 与 ${prevOwner} 的别名冲突。`);
      } else {
        seenAliases.set(cleanCanon, canon);
      }
      const localSeen = new Set<string>();
      for (const alias of entry.aliases ?? []) {
        const aNorm = alias.trim().toLowerCase();
        if (!aNorm) {
          errors.push(`名单 ${canon} 包含空别名。`);
          continue;
        }
        if (localSeen.has(aNorm)) {
          errors.push(`名单 ${canon} 内存在重复别名：${alias}`);
          continue;
        }
        localSeen.add(aNorm);
        const owner = seenAliases.get(aNorm);
        if (owner && owner !== canon) {
          errors.push(`别名 ${alias} 在 ${owner} 与 ${canon} 之间冲突。`);
        } else {
          seenAliases.set(aNorm, canon);
        }
      }
      if (entry.effort !== null && entry.effort !== undefined) {
        if (!VALID_EFFORTS.includes(entry.effort)) {
          errors.push(`名单 ${canon} 的强度 ${entry.effort} 无效。`);
        } else if (
          Array.isArray(entry.allowedEfforts) &&
          entry.allowedEfforts.length > 0 &&
          !entry.allowedEfforts.includes(entry.effort)
        ) {
          errors.push(
            `名单 ${canon} 的默认强度 ${entry.effort} 不在 allowedEfforts 列表中。`
          );
        }
      }
    }
    const rawDefaults = this.draftRoster.defaults ?? {};
    const isNestedDefaults = POLICY_TARGETS.some((c) =>
      isPlainRecord(rawDefaults[c])
    );
    if (isNestedDefaults) {
      for (const cliName of POLICY_TARGETS) {
        const cliMap = rawDefaults[cliName];
        if (cliMap === undefined) continue;
        if (!isPlainRecord(cliMap)) {
          errors.push(`默认角色配置 defaults.${cliName} 必须为对象。`);
          continue;
        }
        for (const role of ROSTER_DEFAULT_ROLES) {
          const ref = cliMap[role];
          if (ref === undefined || ref === null) continue;
          if (typeof ref === "string") {
            const cleanRef = ref.trim();
            if (!cleanRef) {
              errors.push(`defaults.${cliName}.${role} 不能为空。`);
            }
          } else if (!isPlainRecord(ref)) {
            errors.push(`defaults.${cliName}.${role} 格式无效。`);
          }
        }
      }
    } else {
      for (const role of ROSTER_DEFAULT_ROLES) {
        const ref = rawDefaults[role];
        if (typeof ref !== "string" || !ref || !targets[ref]) {
          errors.push(`默认角色 ${role} 引用了不存在的名单项：${String(ref)}`);
        }
      }
    }

    // 2. Validate policy rules
    for (let i = 0; i < (this.draftPolicy.rules ?? []).length; i++) {
      const rule = this.draftPolicy.rules[i];
      if (
        Array.isArray(rule.caller) &&
        rule.caller.includes("unknown") &&
        Object.values(rule.actions ?? {}).some((eff) => eff !== "deny")
      ) {
        errors.push("身份未知（unknown）固定禁止，不允许放行或只留便条。");
      }
      if (typeof rule.targetEntry === "string" && rule.targetEntry.trim()) {
        const te = rule.targetEntry.trim();
        const teObj = targets[te];
        if (!teObj) {
          errors.push(`权限规则引用了不存在的名单例外：${te}`);
        } else if (
          Array.isArray(rule.target) &&
          (rule.target.length !== 1 || rule.target[0] !== teObj.cli)
        ) {
          errors.push(`名单例外 ${te} 与规则目标 CLI 不匹配。`);
        }
      }
    }

    // 3. Validate agy isolation directory collision
    const agyIso = isPlainRecord(this.draftProfile.agyIsolation)
      ? this.draftProfile.agyIsolation
      : {};
    const pathsCfg = isPlainRecord(this.draftProfile.paths)
      ? this.draftProfile.paths
      : {};
    if (agyIso.enabled === true) {
      const isoHome =
        typeof pathsCfg.agyIsolatedHome === "string"
          ? pathsCfg.agyIsolatedHome.trim()
          : "";
      const agyHome =
        typeof pathsCfg.agyHome === "string" ? pathsCfg.agyHome.trim() : "";
      if (!isoHome) {
        errors.push("启用 agy 隔离前必须配置 paths.agyIsolatedHome 目录。");
      } else if (
        agyHome &&
        path.resolve(isoHome).toLowerCase() === path.resolve(agyHome).toLowerCase()
      ) {
        errors.push("agy 隔离目录不能与 agyHome 指向同一目录。");
      }
    }

    // 4. Validate pricing
    const priceRes = this.buildPricingResultFromDraft();
    errors.push(...priceRes.errors);

    return errors;
  }

  private computeDirtyCounts(): {
    core: number;
    native: number;
    total: number;
    profileDirty: boolean;
    rosterDirty: boolean;
    policyDirty: boolean;
    pricingDirty: boolean;
  } {
    const profileDirty = !deepEqual(this.savedProfile, this.draftProfile);
    const rosterDirty = !deepEqual(this.savedRoster, this.draftRoster);
    const policyDirty = !deepEqual(this.savedPolicy, this.draftPolicy);

    const priceRes = this.buildPricingResultFromDraft();
    const pricingDirty =
      !priceRes.valid ||
      !deepEqual(this.savedPricingUserProviders, priceRes.userProviders);

    let coreCount = 0;
    if (profileDirty) {
      const patch = computeSparsePatch(this.savedProfile, this.draftProfile);
      coreCount += patch ? Object.keys(patch).length : 1;
    }
    if (rosterDirty) {
      coreCount += 1;
    }
    if (policyDirty) {
      const savedExp = expandPolicyForUi(this.savedPolicy);
      const draftExp = expandPolicyForUi(this.draftPolicy);
      let polChanges = 0;
      for (const c of POLICY_CALLERS) {
        for (const t of POLICY_TARGETS) {
          for (const a of POLICY_ACTIONS) {
            if (!deepEqual(savedExp.matrix[c][t][a], draftExp.matrix[c][t][a])) {
              polChanges += 1;
            }
          }
        }
      }
      const allOvKeys = new Set([
        ...savedExp.overrides.keys(),
        ...draftExp.overrides.keys(),
      ]);
      for (const k of allOvKeys) {
        if (!deepEqual(savedExp.overrides.get(k), draftExp.overrides.get(k))) {
          polChanges += 1;
        }
      }
      coreCount += Math.max(1, polChanges);
    }
    if (pricingDirty) {
      coreCount += 1;
    }

    let nativeCount = 0;
    for (const k of Object.keys(this.savedNativeGlobal) as NativeSettingKey[]) {
      if (!deepEqual(this.savedNativeGlobal[k], this.draftNativeGlobal[k])) {
        nativeCount += 1;
      }
    }

    return {
      core: coreCount,
      native: nativeCount,
      total: coreCount + nativeCount,
      profileDirty,
      rosterDirty,
      policyDirty,
      pricingDirty,
    };
  }

  private computeReviewSummary(): ReviewCategoryItem[] {
    const items: ReviewCategoryItem[] = [];
    const savedExp = expandPolicyForUi(this.savedPolicy);
    const draftExp = expandPolicyForUi(this.draftPolicy);

    for (const caller of POLICY_CALLERS) {
      if (caller === "unknown") continue;
      for (const target of POLICY_TARGETS) {
        for (const action of POLICY_ACTIONS) {
          const sc = savedExp.matrix[caller][target][action];
          const dc = draftExp.matrix[caller][target][action];
          const route = `${formatCliLabel(caller)} → ${formatCliLabel(target)} · ${formatActionLabel(action)}`;
          if (sc.effect !== dc.effect) {
            if (dc.effect === "allow") {
              items.push({
                category: "newly_allowed",
                label: route,
                detail: `${effectLabelForAction(sc.effect, action)} → ${effectLabelForAction(dc.effect, action)}`,
              });
            } else {
              items.push({
                category: "tightened",
                label: route,
                detail: `${effectLabelForAction(sc.effect, action)} → ${effectLabelForAction(dc.effect, action)}`,
              });
            }
          }
          if (action === "resume" && sc.resumeScope !== dc.resumeScope) {
            if (dc.resumeScope === "any") {
              items.push({
                category: "high_risk",
                label: `${route} · 恢复范围扩大`,
                detail: `${sc.resumeScope ?? "仅自己的任务树"} → 任意会话`,
              });
            } else {
              items.push({
                category: "tightened",
                label: `${route} · 恢复范围收紧`,
                detail: `${sc.resumeScope ?? "默认"} → ${dc.resumeScope ?? "默认"}`,
              });
            }
          }
          if (action === "resume" && sc.autoHandover !== dc.autoHandover) {
            if (dc.autoHandover === true) {
              items.push({
                category: "high_risk",
                label: `${route} · 自动让出空闲终端`,
                detail: "关闭/继承 → 允许空闲让出",
              });
            } else {
              items.push({
                category: "profile",
                label: `${route} · 自动让出设定`,
                detail: `${String(sc.autoHandover)} → ${dc.autoHandover === null ? "继承 profile" : String(dc.autoHandover)}`,
              });
            }
          }

          // Remaining capability block check
          if (
            target === "claude" &&
            (action === "launch_new" || action === "resume") &&
            dc.effect === "allow"
          ) {
            items.push({
              category: "remaining_block",
              label: route,
              detail: "规则允许 · 名单仅便条（仍无法直接启动 Claude 后台任务）",
            });
          }
        }
      }
    }

    // TargetEntry overrides
    const allOv = new Set([
      ...savedExp.overrides.keys(),
      ...draftExp.overrides.keys(),
    ]);
    for (const k of allOv) {
      const sv = savedExp.overrides.get(k);
      const dv = draftExp.overrides.get(k);
      if (deepEqual(sv, dv)) continue;
      const [c, t, te, a] = k.split("|") as [
        PolicyCallerKind,
        PolicyTargetCliKind,
        string,
        PolicyActionKind,
      ];
      const route = `${formatCliLabel(c)} → ${formatCliLabel(t)} / ${te} · ${formatActionLabel(a)}`;
      const oldLbl = sv ? effectLabelForAction(sv.effect, a) : `跟随 ${formatCliLabel(t)}`;
      const newLbl = dv ? effectLabelForAction(dv.effect, a) : `跟随 ${formatCliLabel(t)}`;
      if (dv && dv.effect === "allow") {
        items.push({ category: "newly_allowed", label: route, detail: `${oldLbl} → ${newLbl}` });
      } else if (!dv || dv.effect === "deny" || dv.effect === "note_only") {
        items.push({ category: "tightened", label: route, detail: `${oldLbl} → ${newLbl}` });
      }
    }

    // Profile high-risk and general diffs
    const checkProfileHighRisk = (
      pathParts: string[],
      dangerVal: unknown,
      label: string,
      detail: string
    ) => {
      const sv = getNestedField(this.savedProfile, pathParts);
      const dv = getNestedField(this.draftProfile, pathParts);
      if (!deepEqual(sv, dv) && deepEqual(dv, dangerVal)) {
        items.push({ category: "high_risk", label, detail });
      }
    };
    checkProfileHighRisk(
      ["execution", "codex", "worker", "sandbox"],
      "danger-full-access",
      "Codex Worker 完全访问",
      "sandbox 变更为 danger-full-access（可写工作区外文件）"
    );
    checkProfileHighRisk(
      ["execution", "codex", "commander", "sandbox"],
      "danger-full-access",
      "Codex Commander 完全访问",
      "sandbox 变更为 danger-full-access"
    );
    checkProfileHighRisk(
      ["execution", "agy", "worker", "skipPermissions"],
      true,
      "agy Worker 跳过权限检查",
      "skipPermissions 开启"
    );
    checkProfileHighRisk(
      ["execution", "agy", "commander", "skipPermissions"],
      true,
      "agy Commander 跳过权限检查",
      "skipPermissions 开启"
    );
    checkProfileHighRisk(
      ["capture", "scope"],
      "all",
      "记录范围扩大为全部会话",
      "将包含非 Hub 启动的外部 CLI 会话"
    );
    checkProfileHighRisk(
      ["handover", "autoYieldIdleTerminal"],
      true,
      "全局自动让出空闲终端",
      "autoYieldIdleTerminal 开启"
    );
    checkProfileHighRisk(
      ["taskDirMode"],
      "cwd_tmp",
      "任务目录改为工作区临时目录",
      "任务文件将写入工作区 .tmp/loa_tasks"
    );
    checkProfileHighRisk(
      ["agyIsolation", "enabled"],
      true,
      "开启 agy 目录隔离",
      "agyIsolation.enabled 开启"
    );

    const profilePatch = computeSparsePatch(this.savedProfile, this.draftProfile);
    if (profilePatch && items.every((i) => i.category !== "high_risk")) {
      items.push({
        category: "profile",
        label: "profile.json 配置更新",
        detail: Object.keys(profilePatch).join(", "),
      });
    } else if (profilePatch) {
      const nonRiskTop = Object.keys(profilePatch);
      if (nonRiskTop.length > 0) {
        items.push({
          category: "profile",
          label: "profile.json 更新字段",
          detail: nonRiskTop.join(", "),
        });
      }
    }

    if (!deepEqual(this.savedRoster, this.draftRoster)) {
      const savedKeys = Object.keys(this.savedRoster.targets ?? {});
      const draftKeys = Object.keys(this.draftRoster.targets ?? {});
      const added = draftKeys.filter((k) => !savedKeys.includes(k));
      const removed = savedKeys.filter((k) => !draftKeys.includes(k));
      items.push({
        category: "roster",
        label: "名单与模型配置",
        detail: [
          added.length ? `新增 ${added.join(", ")}` : "",
          removed.length ? `删除 ${removed.join(", ")}` : "",
          "更新目标或默认角色",
        ]
          .filter(Boolean)
          .join(" · "),
      });
    }

    const priceRes = this.buildPricingResultFromDraft();
    if (!deepEqual(this.savedPricingUserProviders, priceRes.userProviders)) {
      items.push({
        category: "pricing",
        label: "模型单价 (pricing.json)",
        detail: "更新用户自定义模型单价",
      });
    }

    for (const k of Object.keys(this.savedNativeGlobal) as NativeSettingKey[]) {
      if (!deepEqual(this.savedNativeGlobal[k], this.draftNativeGlobal[k])) {
        const dv = this.draftNativeGlobal[k];
        items.push({
          category: "native",
          label: `原生设置 lordOfAgent.${k}`,
          detail:
            dv === undefined
              ? "移除原生覆盖（回退 profile / 默认）"
              : `${JSON.stringify(this.savedNativeGlobal[k] ?? "(未覆盖)")} → ${JSON.stringify(dv)}`,
        });
      }
    }

    return items;
  }

  private computeResetAllPreview(): {
    changes: string[];
    removedOverrides: string[];
    humanClaudeStageTightens: boolean;
  } {
    const curExp = expandPolicyForUi(this.draftPolicy);
    const defExp = expandPolicyForUi(DEFAULT_RELEASE_POLICY);
    const changes: string[] = [];
    const removedOverrides: string[] = [];
    let humanClaudeStageTightens = false;

    for (const c of POLICY_CALLERS) {
      if (c === "unknown") continue;
      for (const t of POLICY_TARGETS) {
        for (const a of POLICY_ACTIONS) {
          const cur = curExp.matrix[c][t][a];
          const def = defExp.matrix[c][t][a];
          if (cur.effect !== def.effect || cur.resumeScope !== def.resumeScope || cur.autoHandover !== def.autoHandover) {
            changes.push(
              `${formatCliLabel(c)} → ${formatCliLabel(t)} · ${formatActionLabel(a)}: ${effectLabelForAction(cur.effect, a)} → ${effectLabelForAction(def.effect, a)}`
            );
          }
          if (
            c === "human" &&
            t === "claude" &&
            a === "stage_into_interactive" &&
            cur.effect === "allow" &&
            def.effect !== "allow"
          ) {
            humanClaudeStageTightens = true;
          }
        }
      }
    }

    for (const k of curExp.overrides.keys()) {
      const [c, t, te, a] = k.split("|") as [
        PolicyCallerKind,
        PolicyTargetCliKind,
        string,
        PolicyActionKind,
      ];
      removedOverrides.push(
        `${formatCliLabel(c)} → ${formatCliLabel(t)} / ${te} · ${formatActionLabel(a)}`
      );
    }

    return { changes, removedOverrides, humanClaudeStageTightens };
  }

  private buildStatePayload(): SettingsWebviewStatePayload {
    const exp = expandPolicyForUi(this.draftPolicy);
    const savedExp = expandPolicyForUi(this.savedPolicy);
    const matrix: Record<string, Record<string, MatrixCellView>> = {};

    const rosterEntries = Object.entries(this.draftRoster.targets ?? {});
    for (const caller of POLICY_CALLERS) {
      matrix[caller] = {};
      for (const target of POLICY_TARGETS) {
        const cur = exp.matrix[caller][target][this.activeAction];
        const sav = savedExp.matrix[caller][target][this.activeAction];
        const def = expandPolicyForUi(DEFAULT_RELEASE_POLICY).matrix[caller][
          target
        ][this.activeAction];

        let ovCount = 0;
        let anyOvDirty = false;
        for (const [canon, entry] of rosterEntries) {
          if (entry.cli !== target) continue;
          const ok = overrideMapKey(caller, target, canon, this.activeAction);
          if (exp.overrides.has(ok)) {
            ovCount += 1;
          }
          if (!deepEqual(exp.overrides.get(ok), savedExp.overrides.get(ok))) {
            anyOvDirty = true;
          }
        }

        const cellDirty = !deepEqual(cur, sav) || anyOvDirty;
        let src: MatrixCellView["source"];
        let srcLabel: string;
        if (caller === "unknown") {
          src = "hard_denied";
          srcLabel = "固定限制";
        } else if (!deepEqual(cur, sav)) {
          src = "pending";
          srcLabel = "待保存";
        } else if (cur.source === "default") {
          src = this.policyFromUserFile ? "file_fallback" : "default";
          srcLabel = this.policyFromUserFile ? "文件兜底" : "发行默认";
        } else if (deepEqual(cur, def) && !this.policyFromUserFile) {
          src = "default";
          srcLabel = "发行默认";
        } else {
          src = "user_file";
          srcLabel = "用户文件";
        }

        matrix[caller][target] = {
          caller,
          target,
          action: this.activeAction,
          effect: cur.effect,
          resumeScope: cur.resumeScope,
          autoHandover: cur.autoHandover,
          source: src,
          sourceLabel: srcLabel,
          overrideCount: ovCount,
          dirty: cellDirty,
          locked: caller === "unknown",
        };
      }
    }

    // Selected cell entries (exceptions first)
    const selectedEntriesRaw = rosterEntries
      .filter(([, entry]) => entry.cli === this.selectedTarget)
      .map(([canonical, entry]): TargetEntryOverrideView => {
        const key = overrideMapKey(
          this.selectedCaller,
          this.selectedTarget,
          canonical,
          this.activeAction
        );
        const ov = exp.overrides.get(key);
        const savedOv = savedExp.overrides.get(key);
        const baseCell = exp.matrix[this.selectedCaller][this.selectedTarget][
          this.activeAction
        ];
        const effEffect = ov ? ov.effect : baseCell.effect;
        const isNeverLaunch = entry.neverLaunch || entry.kind === "note_only";
        let capWarn: string | null = null;
        if (
          isNeverLaunch &&
          (this.activeAction === "launch_new" || this.activeAction === "resume") &&
          effEffect === "allow"
        ) {
          capWarn = "规则允许 · 名单仅便条（不能直接启动后台任务）";
        }
        return {
          canonical,
          label: entry.label || canonical,
          cli: entry.cli,
          kind: entry.kind,
          neverLaunch: Boolean(entry.neverLaunch),
          explicitEffect: ov ? ov.effect : null,
          effectiveEffect: effEffect,
          provenanceLabel: ov
            ? "名单例外"
            : `继承自 ${formatCliLabel(this.selectedTarget)}`,
          capabilityWarning: capWarn,
          dirty: !deepEqual(ov, savedOv),
        };
      })
      .sort((a, b) => {
        const aHas = a.explicitEffect !== null ? 0 : 1;
        const bHas = b.explicitEffect !== null ? 0 : 1;
        if (aHas !== bHas) return aHas - bHas;
        return a.canonical.localeCompare(b.canonical);
      });

    const curCell = matrix[this.selectedCaller][this.selectedTarget];
    const profHandover = isPlainRecord(this.draftProfile.handover)
      ? this.draftProfile.handover
      : {};
    const profileAutoYield = Boolean(profHandover.autoYieldIdleTerminal);
    const autoHandoverChoice: "inherit" | "true" | "false" =
      curCell.autoHandover === true
        ? "true"
        : curCell.autoHandover === false
        ? "false"
        : "inherit";

    let capabilityNotice: string | null = null;
    if (this.selectedTarget === "claude") {
      if (this.activeAction === "stage_into_interactive") {
        capabilityNotice =
          "仅便条名单的启动限制不会阻断我本人向已有 Claude 会话手动暂存。";
      } else {
        capabilityNotice =
          "当前名单仅支持给 Claude 留便条。即使选择允许，也不能启动后台任务。";
      }
    }

    const inheritedCnt = selectedEntriesRaw.filter(
      (e) => e.explicitEffect === null
    ).length;
    const exceptionCnt = selectedEntriesRaw.length - inheritedCnt;

    // First-run summary
    const deps =
      this.doctor && this.doctor.ok ? this.doctor.dependencies : undefined;
    const foundClis = (["codex", "agy", "claude", "python", "node"] as const).map(
      (name) => ({
        cli: name,
        found: Boolean(deps?.[name]?.found),
        path: deps?.[name]?.path ?? null,
      })
    );
    const capCfg = isPlainRecord(this.draftProfile.capture)
      ? this.draftProfile.capture
      : {};
    const captureScope =
      capCfg.scope === "all" ? "all" : "managed";
    const isDefaultPol = deepEqual(this.draftPolicy, DEFAULT_RELEASE_POLICY);
    const humanClaudeStage =
      exp.matrix.human.claude.stage_into_interactive.effect;
    const modelResumeScope =
      exp.matrix.codex.agy.resume.resumeScope ?? "owned_task_tree";
    const policySummaryText = isDefaultPol
      ? "当前使用发行默认权限：模型可给 Codex、agy 新建任务，仅可恢复自己的任务树，禁止向交互会话暂存，给 Claude 仅留便条。"
      : `已加载当前配置：模型恢复范围 ${
          modelResumeScope === "any" ? "任意会话" : "仅自己的任务树"
        }；我本人向 Claude 暂存为「${effectLabelForAction(
          humanClaudeStage,
          "stage_into_interactive"
        )}」；全局空闲让出为「${profileAutoYield ? "开" : "关"}」。`;

    // Native settings effective sources
    const effectiveSources = {} as Record<NativeSettingKey, string>;
    const workspaceShadows: Partial<Record<NativeSettingKey, string>> = {};
    const profTerminal = isPlainRecord(this.draftProfile.terminal)
      ? this.draftProfile.terminal
      : {};
    const profPaths = isPlainRecord(this.draftProfile.paths)
      ? this.draftProfile.paths
      : {};

    for (const k of Object.keys(this.nativeInspected) as NativeSettingKey[]) {
      const insp = this.nativeInspected[k];
      if (!insp || typeof insp !== "object" || !("key" in insp)) continue;
      const gVal = this.draftNativeGlobal[k];
      const wsVal = insp.workspaceFolderValue ?? insp.workspaceValue;
      if (wsVal !== undefined) {
        effectiveSources[k] = "工作区覆盖";
        workspaceShadows[k] = JSON.stringify(wsVal);
      } else if (gVal !== undefined) {
        effectiveSources[k] = "显式原生值";
      } else if (
        (k === "terminalHost" &&
          typeof profTerminal.host === "string" &&
          profTerminal.host !== "vscode") ||
        (k === "terminalPrelude" &&
          typeof profTerminal.prelude === "string" &&
          profTerminal.prelude !== "") ||
        (k === "pythonPath" &&
          typeof profPaths.python === "string" &&
          profPaths.python.trim() !== "")
      ) {
        effectiveSources[k] = "profile";
      } else {
        effectiveSources[k] = "内置默认";
      }
    }

    const dirty = this.computeDirtyCounts();
    const validationErrors = this.validateDraft();
    const allowedLaunchersByCli: Record<PolicyTargetCliKind, PolicyCallerKind[]> = {
      codex: [],
      agy: [],
      claude: [],
    };
    for (const t of POLICY_TARGETS) {
      for (const c of POLICY_CALLERS) {
        if (c === "unknown") continue;
        if (
          exp.matrix[c][t].launch_new.effect === "allow" ||
          exp.matrix[c][t].resume.effect === "allow"
        ) {
          allowedLaunchersByCli[t].push(c);
        }
      }
    }

    return {
      version: ++this.stateVersion,
      extensionVersion: this.getExtensionVersion(),
      licenseName: "MIT License",
      platform: this.getPlatform(),
      activeSection: this.activeSection,
      activeAction: this.activeAction,
      selectedCaller: this.selectedCaller,
      selectedTarget: this.selectedTarget,
      selectedTargetEntry: this.selectedTargetEntry,
      rosterSearch: this.rosterSearch,
      highlightedPrice: this.highlightedPrice,
      deepLinkBanner: this.deepLinkBanner,
      checklistDismissed: this.checklistDismissed,
      checklistExpanded: this.checklistExpanded,
      allowedLaunchersByCli,
      configDir: this.configDir,
      configValid: this.configValid,
      configErrors: this.configErrors,
      configWarnings: this.configWarnings,
      firstRunSummary: {
        foundClis,
        captureScope,
        isDefaultPolicy: isDefaultPol,
        policySummaryText,
      },
      matrix,
      selectedEntryOverrides: selectedEntriesRaw,
      selectedDetail: {
        cell: curCell,
        autoHandoverChoice,
        profileAutoYield,
        capabilityNotice,
        affectedInheritedCount: inheritedCnt,
        preservedExceptionCount: exceptionCnt,
      },
      simulator: this.simulator,
      savedProfile: this.savedProfile,
      draftProfile: this.draftProfile,
      savedRoster: this.savedRoster,
      draftRoster: this.draftRoster,
      savedPolicy: this.savedPolicy,
      draftPolicy: this.draftPolicy,
      pricingDefaultProviders: this.pricingDefaultProviders,
      pricingDraftInputs: this.pricingDraftInputs,
      unpricedModels: this.unpricedModels,
      usageSnapshot: this.usageSnapshot,
      doctor: this.doctor,
      accounts: this.accounts,
      hooksDoctor: this.hooksDoctor,
      hooksSelectedClis: [...this.hooksSelectedClis],
      hooksPlanPreview: this.hooksPlanPreview,
      hooksRemovePreview: this.hooksRemovePreview,
      statuslineStatus: this.statuslineStatus,
      statuslinePreview: this.statuslinePreview,
      taskCleanupPreview: this.taskCleanupPreview,
      standaloneCleanupCommand:
        typeof this.hubClient.buildPowerShellHubCommand === "function"
          ? this.hubClient.buildPowerShellHubCommand(
              "cleanup apply --items hooks,statusline,skills,runtime"
            )
          : "",
      acceptedBuildDiag: this.acceptedBuildDiag,
      nativeSettings: {
        inspected: this.nativeInspected,
        draftValues: { ...this.draftNativeGlobal },
        effectiveSources,
        workspaceShadows,
      },
      dirtyCount: dirty.total,
      dirtyCoreCount: dirty.core,
      dirtyNativeCount: dirty.native,
      validationErrors,
      reviewItems: this.computeReviewSummary(),
      resetAllPreview: this.computeResetAllPreview(),
      bannerMessage: this.bannerMessage,
      busy: this.busy,
    };
  }

  private pushState(): void {
    const payload = this.buildStatePayload();
    this.lastStatePayload = payload;
    if (this.panel && this.htmlInitialized) {
      if (this.webviewReady) {
        void this.panel.webview.postMessage({ type: "state", payload });
      }
    }
    this.lastRenderedHtml = this.buildHtml(payload);
  }

  public discardDraft(): void {
    this.draftProfile = deepClone(this.savedProfile);
    this.draftRoster = deepClone(this.savedRoster);
    this.draftPolicy = deepClone(this.savedPolicy);
    this.draftNativeGlobal = { ...this.savedNativeGlobal };
    this.rebuildPricingDraftInputsFromSaved();
    this.bannerMessage = { tone: "info", text: "已撤销所有未保存更改" };
  }

  public async saveChanges(): Promise<SettingsSaveOutcome> {
    const errors = this.validateDraft();
    if (errors.length > 0) {
      this.bannerMessage = {
        tone: "error",
        text: `校验失败，未写入磁盘：${errors[0]}`,
      };
      this.pushState();
      return {
        ok: false,
        coreApplied: false,
        nativeApplied: false,
        coreError: errors.join("；"),
      };
    }

    const dirty = this.computeDirtyCounts();
    if (dirty.total === 0) {
      return {
        ok: true,
        coreApplied: true,
        nativeApplied: true,
        appliedSections: [],
        appliedNativeKeys: [],
      };
    }

    const cfgDir = this.getEffectiveConfigDir();
    let coreApplied = true;
    let coreError: string | undefined;
    const appliedSections: string[] = [];

    if (dirty.core > 0) {
      const payload: ConfigApplyPayload = {
        expected_versions: this.savedVersions,
      };
      if (dirty.profileDirty) {
        payload.profile_patch =
          computeSparsePatch(this.savedProfile, this.draftProfile) ?? {};
        appliedSections.push("profile");
      }
      if (dirty.rosterDirty) {
        payload.roster = deepClone(this.draftRoster) as unknown as Record<
          string,
          unknown
        >;
        appliedSections.push("roster");
      }
      if (dirty.policyDirty) {
        payload.policy = deepClone(this.draftPolicy) as unknown as Record<
          string,
          unknown
        >;
        appliedSections.push("policy");
      }
      if (dirty.pricingDirty) {
        const priceRes = this.buildPricingResultFromDraft();
        payload.pricing = {
          schemaVersion: 1,
          source: "user",
          providers: priceRes.userProviders,
        };
        appliedSections.push("pricing");
      }

      const applyRes: ConfigApplyResult = await this.hubClient.configApply(
        payload,
        { configDir: cfgDir }
      );
      if (!applyRes.ok) {
        coreApplied = false;
        coreError = applyRes.message ?? applyRes.error ?? "配置保存失败";
      } else {
        await this.loadReadOnlySnapshots(false);
        await this.options?.onConfigApplied?.();
      }
    }

    let nativeApplied = true;
    const nativeErrors: string[] = [];
    const appliedNativeKeys: string[] = [];
    if (dirty.native > 0) {
      const cfg = vscode.workspace.getConfiguration("lordOfAgent");
      for (const k of Object.keys(this.savedNativeGlobal) as NativeSettingKey[]) {
        if (deepEqual(this.savedNativeGlobal[k], this.draftNativeGlobal[k])) {
          continue;
        }
        const nextVal = this.draftNativeGlobal[k];
        try {
          if (this.options?.updateNativeSetting) {
            await this.options.updateNativeSetting(k, nextVal);
          } else {
            await cfg.update(k, nextVal, vscode.ConfigurationTarget.Global);
          }
          this.savedNativeGlobal[k] = nextVal;
          appliedNativeKeys.push(k);
        } catch (err) {
          nativeApplied = false;
          nativeErrors.push(
            `lordOfAgent.${k}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
      this.nativeInspected = this.readNativeConfig();
      if (nativeErrors.length === 0) {
        this.acceptedBuildDiag = this.evaluateAcceptedBuildDiag(
          this.nativeInspected.sourcePathSetting ?? "",
          cfgDir
        );
      }
    }

    const ok = coreApplied && nativeApplied;
    if (ok) {
      this.bannerMessage = {
        tone: "success",
        text: "设置已验证并保存到本机配置。",
      };
    } else {
      const parts: string[] = [];
      if (!coreApplied && coreError) {
        parts.push(`Hub 配置保存失败（草稿已保留）：${coreError}`);
      } else if (appliedSections.length > 0) {
        parts.push(`Hub 配置已保存（${appliedSections.join(", ")}）`);
      }
      if (!nativeApplied && nativeErrors.length > 0) {
        parts.push(`原生设置保存失败（草稿已保留）：${nativeErrors.join("; ")}`);
      } else if (appliedNativeKeys.length > 0) {
        parts.push(`原生设置已保存（${appliedNativeKeys.join(", ")}）`);
      }
      this.bannerMessage = {
        tone: "error",
        text: parts.join("；"),
      };
    }

    await this.refreshSimulator();
    this.pushState();
    return {
      ok,
      coreApplied,
      nativeApplied,
      coreError,
      nativeErrors: nativeErrors.length > 0 ? nativeErrors : undefined,
      appliedSections,
      appliedNativeKeys,
    };
  }

  public async handleMessage(rawMsg: unknown): Promise<void> {
    if (this.disposed || !isPlainRecord(rawMsg)) {
      return;
    }
    const type = String(rawMsg.type ?? "");
    const cfgDir = this.getEffectiveConfigDir();

    switch (type) {
      case "ready": {
        this.webviewReady = true;
        this.pushState();
        return;
      }

      case "setSection": {
        const sec = String(rawMsg.section ?? "") as SettingsSectionId;
        if (
          [
            "permissions",
            "roster",
            "execution",
            "usage",
            "terminal",
            "diagnostics",
          ].includes(sec)
        ) {
          this.activeSection = sec;
          this.bannerMessage = null;
          this.pushState();
          if (!this.loadedSections.has(sec)) {
            await this.loadSectionDiagnostics(sec);
            if (!this.disposed) {
              this.pushState();
            }
          }
        }
        return;
      }

      case "setAction": {
        const act = String(rawMsg.action ?? "") as PolicyActionKind;
        if (POLICY_ACTIONS.includes(act)) {
          this.activeAction = act;
          await this.refreshSimulator();
          this.pushState();
        }
        return;
      }

      case "selectCell": {
        const caller = String(rawMsg.caller ?? "") as PolicyCallerKind;
        const target = String(rawMsg.target ?? "") as PolicyTargetCliKind;
        if (
          POLICY_CALLERS.includes(caller) &&
          caller !== "unknown" &&
          POLICY_TARGETS.includes(target)
        ) {
          this.selectedCaller = caller;
          this.selectedTarget = target;
          this.selectedTargetEntry = null;
          await this.refreshSimulator();
          this.pushState();
        }
        return;
      }

      case "selectTargetEntry": {
        const te =
          typeof rawMsg.targetEntry === "string" && rawMsg.targetEntry.trim()
            ? rawMsg.targetEntry.trim()
            : null;
        this.selectedTargetEntry = te;
        await this.refreshSimulator();
        this.pushState();
        return;
      }

      case "setRosterSearch": {
        this.rosterSearch = String(rawMsg.query ?? "");
        this.pushState();
        return;
      }

      case "setBaseCellEffect": {
        const caller =
          (rawMsg.caller as PolicyCallerKind) ?? this.selectedCaller;
        const target =
          (rawMsg.target as PolicyTargetCliKind) ?? this.selectedTarget;
        const action =
          (rawMsg.action as PolicyActionKind) ?? this.activeAction;
        const effect = String(rawMsg.effect ?? "") as PolicyEffectKind;
        if (
          caller === "unknown" ||
          !POLICY_CALLERS.includes(caller) ||
          !POLICY_TARGETS.includes(target) ||
          !POLICY_ACTIONS.includes(action) ||
          !POLICY_EFFECTS.includes(effect)
        ) {
          return;
        }
        const cur = expandPolicyForUi(this.draftPolicy).matrix[caller][target][
          action
        ];
        this.draftPolicy = applyPolicyEditToDraft(this.draftPolicy, {
          caller,
          target,
          action,
          effect,
          resumeScope: cur.resumeScope,
          autoHandover: cur.autoHandover,
        });
        this.bannerMessage = null;
        await this.refreshSimulator();
        this.pushState();
        return;
      }

      case "setCellConstraints": {
        const caller =
          (rawMsg.caller as PolicyCallerKind) ?? this.selectedCaller;
        const target =
          (rawMsg.target as PolicyTargetCliKind) ?? this.selectedTarget;
        if (caller === "unknown") return;
        const cur = expandPolicyForUi(this.draftPolicy).matrix[caller][target]
          .resume;
        const nextScope =
          rawMsg.resumeScope === "owned_task_tree" ||
          rawMsg.resumeScope === "any"
            ? rawMsg.resumeScope
            : cur.resumeScope;
        let nextHandover: boolean | null = cur.autoHandover;
        if ("autoHandover" in rawMsg) {
          if (rawMsg.autoHandover === "inherit" || rawMsg.autoHandover === null) {
            nextHandover = null;
          } else if (
            rawMsg.autoHandover === true ||
            rawMsg.autoHandover === "true"
          ) {
            nextHandover = true;
          } else if (
            rawMsg.autoHandover === false ||
            rawMsg.autoHandover === "false"
          ) {
            nextHandover = false;
          }
        }
        this.draftPolicy = applyPolicyEditToDraft(this.draftPolicy, {
          caller,
          target,
          action: "resume",
          effect: cur.effect,
          resumeScope: nextScope,
          autoHandover: nextHandover,
        });
        this.bannerMessage = null;
        await this.refreshSimulator();
        this.pushState();
        return;
      }

      case "setTargetEntryEffect": {
        const caller =
          (rawMsg.caller as PolicyCallerKind) ?? this.selectedCaller;
        const target =
          (rawMsg.target as PolicyTargetCliKind) ?? this.selectedTarget;
        const action =
          (rawMsg.action as PolicyActionKind) ?? this.activeAction;
        const targetEntry = String(rawMsg.targetEntry ?? "").trim();
        const effect = String(rawMsg.effect ?? "") as
          | PolicyEffectKind
          | "inherit";
        if (
          caller === "unknown" ||
          !targetEntry ||
          !this.draftRoster.targets[targetEntry] ||
          this.draftRoster.targets[targetEntry].cli !== target ||
          (effect !== "inherit" && !POLICY_EFFECTS.includes(effect))
        ) {
          return;
        }
        this.draftPolicy = applyPolicyEditToDraft(this.draftPolicy, {
          caller,
          target,
          action,
          effect,
          targetEntry,
        });
        this.selectedTargetEntry = targetEntry;
        this.bannerMessage = null;
        await this.refreshSimulator();
        this.pushState();
        return;
      }

      case "resetCell": {
        const caller =
          (rawMsg.caller as PolicyCallerKind) ?? this.selectedCaller;
        const target =
          (rawMsg.target as PolicyTargetCliKind) ?? this.selectedTarget;
        const action =
          (rawMsg.action as PolicyActionKind) ?? this.activeAction;
        if (caller === "unknown") return;
        const defCell = expandPolicyForUi(DEFAULT_RELEASE_POLICY).matrix[caller][
          target
        ][action];
        // Restores base cell ONLY — all targetEntry exceptions remain untouched
        this.draftPolicy = applyPolicyEditToDraft(this.draftPolicy, {
          caller,
          target,
          action,
          effect: defCell.effect,
          resumeScope: defCell.resumeScope,
          autoHandover: defCell.autoHandover,
        });
        this.bannerMessage = {
          tone: "info",
          text: `已将 ${formatCliLabel(caller)} → ${formatCliLabel(target)} (${formatActionLabel(action)}) 基础规则恢复到草稿（名单例外保留）。`,
        };
        await this.refreshSimulator();
        this.pushState();
        return;
      }

      case "resetAllPolicy": {
        this.draftPolicy = deepClone(DEFAULT_RELEASE_POLICY);
        this.selectedTargetEntry = null;
        this.bannerMessage = {
          tone: "info",
          text: "已将交接权限恢复为发行版默认值（仅进入草稿，保存前不会写盘）。",
        };
        await this.refreshSimulator();
        this.pushState();
        return;
      }

      case "updateRosterEntry": {
        const canonical = String(rawMsg.canonical ?? "").trim();
        const existing = this.draftRoster.targets[canonical];
        if (!existing) return;
        const patch = isPlainRecord(rawMsg.patch) ? rawMsg.patch : {};
        const nextEntry: RosterTargetConfig = { ...deepClone(existing) };

        if (typeof patch.label === "string") {
          nextEntry.label = patch.label;
        }
        if (typeof patch.description === "string") {
          nextEntry.description = patch.description;
        }
        if (
          patch.cli === "codex" ||
          patch.cli === "agy" ||
          patch.cli === "claude"
        ) {
          if (patch.cli !== existing.cli) {
            // Remove referencing targetEntry rules when user confirmed CLI change
            this.draftPolicy = {
              ...this.draftPolicy,
              rules: (this.draftPolicy.rules ?? []).filter(
                (r) => r.targetEntry !== canonical
              ),
            };
          }
          nextEntry.cli = patch.cli;
        }
        if (Array.isArray(patch.aliases)) {
          nextEntry.aliases = patch.aliases
            .map((a) => String(a).trim())
            .filter(Boolean);
        } else if (typeof patch.aliasesText === "string") {
          nextEntry.aliases = patch.aliasesText
            .split(/[,，\s]+/)
            .map((a) => a.trim())
            .filter(Boolean);
        }
        if (patch.model !== undefined) {
          const mStr =
            patch.model === null ? "" : String(patch.model).trim();
          nextEntry.model = mStr || null;
        }
        if (Array.isArray(patch.allowedEfforts)) {
          nextEntry.allowedEfforts = patch.allowedEfforts
            .map((e) => String(e).trim())
            .filter((e) => VALID_EFFORTS.includes(e));
        }
        if (patch.effort !== undefined) {
          const eStr =
            patch.effort === null ? "" : String(patch.effort).trim();
          nextEntry.effort = eStr && VALID_EFFORTS.includes(eStr) ? eStr : null;
        }
        if (patch.capability === "launch" || patch.capability === "note_only") {
          nextEntry.kind = patch.capability;
          nextEntry.neverLaunch = patch.capability === "note_only";
        }

        this.draftRoster.targets[canonical] = nextEntry;
        this.bannerMessage = null;
        await this.refreshSimulator();
        this.pushState();
        return;
      }

      case "addRosterEntry": {
        const canonical = String(rawMsg.canonical ?? "")
          .trim()
          .toLowerCase();
        const cli = String(rawMsg.cli ?? "") as PolicyTargetCliKind;
        if (
          !canonical ||
          this.draftRoster.targets[canonical] ||
          !POLICY_TARGETS.includes(cli)
        ) {
          this.bannerMessage = {
            tone: "error",
            text: "新增名单失败：标识无效或已存在。",
          };
          this.pushState();
          return;
        }
        const label = String(rawMsg.label ?? canonical).trim() || canonical;
        const isNote = cli === "claude";
        this.draftRoster.targets[canonical] = {
          cli,
          aliases: [canonical],
          kind: isNote ? "note_only" : "launch",
          model:
            typeof rawMsg.model === "string" && rawMsg.model.trim()
              ? rawMsg.model.trim()
              : null,
          effort: null,
          allowedEfforts: cli === "codex" ? ["high", "medium", "low"] : [],
          neverLaunch: isNote,
          label,
          description: "",
        };
        this.bannerMessage = null;
        this.pushState();
        return;
      }

      case "deleteRosterEntry": {
        const canonical = String(rawMsg.canonical ?? "").trim();
        if (!this.draftRoster.targets[canonical]) return;
        if (Object.keys(this.draftRoster.targets).length <= 1) {
          this.bannerMessage = {
            tone: "error",
            text: "至少保留一个名单条目。",
          };
          this.pushState();
          return;
        }
        delete this.draftRoster.targets[canonical];
        const fallbackId = Object.keys(this.draftRoster.targets)[0];
        for (const role of ROSTER_DEFAULT_ROLES) {
          if (this.draftRoster.defaults[role] === canonical) {
            this.draftRoster.defaults[role] = fallbackId;
          }
        }
        for (const cliName of POLICY_TARGETS) {
          const cliMap = this.draftRoster.defaults[cliName];
          if (isPlainRecord(cliMap)) {
            for (const role of ROSTER_DEFAULT_ROLES) {
              if (cliMap[role] === canonical) {
                cliMap[role] = cliName === "claude" ? "note_only" : fallbackId;
              }
            }
          }
        }
        this.draftPolicy = {
          ...this.draftPolicy,
          rules: (this.draftPolicy.rules ?? []).filter(
            (r) => r.targetEntry !== canonical
          ),
        };
        const hasTe = (this.draftPolicy.rules ?? []).some(
          (r) => typeof r.targetEntry === "string" && r.targetEntry.trim()
        );
        this.draftPolicy.schemaVersion = hasTe ? 2 : 1;
        if (this.selectedTargetEntry === canonical) {
          this.selectedTargetEntry = null;
        }
        await this.refreshSimulator();
        this.pushState();
        return;
      }

      case "setRosterDefault": {
        const role = String(rawMsg.role ?? "");
        const cliKey = String(rawMsg.cli ?? "").trim();
        const targetId = String(rawMsg.targetId ?? "").trim();
        if (
          cliKey &&
          POLICY_TARGETS.includes(cliKey as PolicyTargetCliKind) &&
          ROSTER_DEFAULT_ROLES.includes(
            role as (typeof ROSTER_DEFAULT_ROLES)[number]
          ) &&
          targetId
        ) {
          const curMap = isPlainRecord(this.draftRoster.defaults[cliKey])
            ? { ...(this.draftRoster.defaults[cliKey] as Record<string, unknown>) }
            : {};
          curMap[role] = targetId;
          this.draftRoster.defaults[cliKey] = curMap;
          this.bannerMessage = null;
          this.pushState();
          return;
        }
        if (
          ROSTER_DEFAULT_ROLES.includes(
            role as (typeof ROSTER_DEFAULT_ROLES)[number]
          ) &&
          this.draftRoster.targets[targetId]
        ) {
          this.draftRoster.defaults[role] = targetId;
          this.bannerMessage = null;
          this.pushState();
        }
        return;
      }

      case "setProfileField": {
        const fieldPath = Array.isArray(rawMsg.path)
          ? rawMsg.path.map((p) => String(p))
          : String(rawMsg.field ?? "")
              .split(".")
              .filter(Boolean);
        if (fieldPath.length === 0) return;
        // Enforce reviewer non-escalation guardrails
        if (
          fieldPath.join(".") === "execution.codex.reviewer.sandbox" &&
          rawMsg.value !== "read-only"
        ) {
          return;
        }
        if (
          (fieldPath.join(".") === "execution.agy.reviewer.mode" &&
            rawMsg.value !== "plan") ||
          (fieldPath.join(".") === "execution.agy.reviewer.skipPermissions" &&
            rawMsg.value !== false)
        ) {
          return;
        }
        setNestedField(this.draftProfile, fieldPath, rawMsg.value);
        if (fieldPath.join(".") === "retention.taskLogDays") {
          this.taskCleanupPreview = null;
        }
        this.bannerMessage = null;
        this.pushState();
        return;
      }

      case "setPricingInput": {
        const provider = String(rawMsg.provider ?? "").toLowerCase() as PolicyTargetCliKind;
        const model = String(rawMsg.model ?? "").trim();
        if (!PRICING_PROVIDERS.includes(provider) || !model) return;
        this.ensurePricingDraftSlot(provider, model);
        const k = pricingKey(provider, model);
        const cur = this.pricingDraftInputs[k];
        if (typeof rawMsg.input === "string") cur.input = rawMsg.input;
        if (typeof rawMsg.cached_input === "string")
          cur.cached_input = rawMsg.cached_input;
        if (typeof rawMsg.cache_write === "string")
          cur.cache_write = rawMsg.cache_write;
        if (typeof rawMsg.output === "string") cur.output = rawMsg.output;
        this.bannerMessage = null;
        this.pushState();
        return;
      }

      case "clearPricingModel": {
        const provider = String(rawMsg.provider ?? "").toLowerCase() as PolicyTargetCliKind;
        const model = String(rawMsg.model ?? "").trim();
        const k = pricingKey(provider, model);
        if (this.pricingDraftInputs[k]) {
          this.pricingDraftInputs[k] = {
            provider,
            model,
            input: "",
            cached_input: "",
            cache_write: "",
            output: "",
          };
          this.bannerMessage = null;
          this.pushState();
        }
        return;
      }

      case "setNativeSetting": {
        const key = String(rawMsg.key ?? "") as NativeSettingKey;
        if (key in this.draftNativeGlobal) {
          if (key === "uiStyle") {
            const migrated = normalizeUiStyle(rawMsg.value, "score");
            if (migrated === "score" || migrated === "merged") {
              this.draftNativeGlobal[key] = migrated;
              this.bannerMessage = null;
              try {
                if (this.options?.updateNativeSetting) {
                  await this.options.updateNativeSetting("uiStyle", migrated);
                } else {
                  await persistUiStyle(migrated);
                }
                this.savedNativeGlobal.uiStyle = migrated;
                this.nativeInspected = this.readNativeConfig();
                this.options?.onUiStyleChanged?.(migrated);
              } catch {
                // Keep draft if update fails.
              }
            }
            this.pushState();
            return;
          }
          this.draftNativeGlobal[key] = rawMsg.value;
          this.bannerMessage = null;
          this.pushState();
        }
        return;
      }

      case "removeNativeOverride": {
        const key = String(rawMsg.key ?? "") as NativeSettingKey;
        if (key in this.draftNativeGlobal) {
          this.draftNativeGlobal[key] = undefined;
          this.bannerMessage = null;
          this.pushState();
        }
        return;
      }

      case "checklistDismiss": {
        this.checklistDismissed = true;
        this.checklistExpanded = false;
        void this.options?.memento?.update(
          FIRST_RUN_DISMISSED_MEMENTO_KEY,
          true
        );
        this.pushState();
        return;
      }

      case "checklistReopen": {
        this.checklistDismissed = false;
        this.checklistExpanded = true;
        void this.options?.memento?.update(
          FIRST_RUN_DISMISSED_MEMENTO_KEY,
          false
        );
        this.pushState();
        return;
      }

      case "checklistToggle": {
        this.checklistExpanded = !this.checklistExpanded;
        this.pushState();
        return;
      }

      case "refreshUsage": {
        this.busy = true;
        this.pushState();
        try {
          this.usageSnapshot = await this.hubClient.usageSnapshot({
            refreshAgy: Boolean(rawMsg.refreshAgy),
            configDir: cfgDir,
          });
          if (this.usageSnapshot.ok) {
            this.unpricedModels = deepClone(
              this.usageSnapshot.unpriced_models ?? []
            );
            for (const um of this.unpricedModels) {
              const prov = String(um.provider || "").toLowerCase() as PolicyTargetCliKind;
              if (PRICING_PROVIDERS.includes(prov) && um.model) {
                this.ensurePricingDraftSlot(prov, um.model);
              }
            }
          }
          this.bannerMessage = { tone: "info", text: "额度快照已刷新。" };
        } finally {
          this.busy = false;
          this.pushState();
        }
        return;
      }

      case "refreshDiagnostics": {
        this.busy = true;
        this.pushState();
        try {
          const [docRes, hDocRes, slRes, acctRes] = await Promise.all([
            this.hubClient.doctor({
              extensionVersion: this.getExtensionVersion(),
              configDir: cfgDir,
            }),
            this.hubClient.hooksDoctor({ configDir: cfgDir }),
            this.hubClient.usageStatusline("status", { configDir: cfgDir }),
            typeof this.hubClient.accountsResolve === "function"
              ? this.hubClient.accountsResolve({ configDir: cfgDir }).catch(() => null)
              : Promise.resolve(null),
          ]);
          this.doctor = docRes;
          this.hooksDoctor = hDocRes;
          this.statuslineStatus = slRes;
          const refreshedDocAccounts =
            docRes && "accounts" in docRes && docRes.accounts
              ? docRes.accounts
              : null;
          this.accounts =
            acctRes && acctRes.ok && acctRes.accounts
              ? acctRes.accounts
              : refreshedDocAccounts ?? this.accounts;
          this.acceptedBuildDiag = this.evaluateAcceptedBuildDiag(
            this.nativeInspected.sourcePathSetting ?? "",
            cfgDir
          );
          this.bannerMessage = { tone: "info", text: "诊断状态已刷新。" };
        } finally {
          this.busy = false;
          this.pushState();
        }
        return;
      }

      case "setHooksSelectedClis": {
        const rawClis = Array.isArray(rawMsg.clis) ? rawMsg.clis : [];
        const valid = Array.from(
          new Set(
            rawClis
              .map((c) => String(c).trim().toLowerCase())
              .filter(
                (c): c is CliKind =>
                  c === "claude" || c === "codex" || c === "agy"
              )
          )
        );
        this.hooksSelectedClis = valid;
        this.hooksSelectedClisUserSet = true;
        // R5: changing selected CLIs invalidates the previous preview hash.
        this.hooksPlanPreview = null;
        this.bannerMessage = null;
        this.pushState();
        return;
      }

      case "hooksPlan": {
        this.busy = true;
        this.pushState();
        try {
          const explicitCli = rawMsg.cli as CliKind | undefined;
          const explicitClis = Array.isArray(rawMsg.clis)
            ? (rawMsg.clis as CliKind[])
            : undefined;
          const effClis = explicitCli
            ? [explicitCli]
            : explicitClis && explicitClis.length > 0
            ? explicitClis
            : this.hooksSelectedClis;
          if (!explicitCli && effClis.length === 0) {
            this.hooksPlanPreview = null;
            this.bannerMessage = {
              tone: "warn",
              text: "请至少勾选一个要配置的 CLI 后再预览 Hooks 计划。",
            };
            return;
          }
          this.hooksPlanPreview = await this.hubClient.hooksPlan({
            ...(explicitCli ? { cli: explicitCli } : { clis: effClis }),
            configDir: cfgDir,
          });
          if (
            this.hooksPlanPreview &&
            this.hooksPlanPreview.ok &&
            this.hooksPlanPreview.runtime_ready === false
          ) {
            const errs = (this.hooksPlanPreview.runtime_errors ?? []).join("；");
            this.bannerMessage = {
              tone: "error",
              text: `运行时或 Python >= 3.11 检查未通过，禁止写入 Hooks：${errs}`,
            };
          }
        } finally {
          this.busy = false;
          this.pushState();
        }
        return;
      }

      case "hooksAdopt": {
        this.busy = true;
        this.pushState();
        try {
          const cliArg = rawMsg.cli as CliKind | undefined;
          const res: HooksAdoptResult = await this.hubClient.hooksAdopt({
            cli: cliArg,
            apply: Boolean(rawMsg.apply ?? true),
            expectedSha256: rawMsg.expectedSha256 as
              | string
              | Record<string, string | null>
              | undefined,
            runtimeDir: rawMsg.runtimeDir as string | undefined,
            claudeSettings: rawMsg.claudeSettings as string | undefined,
            codexHooks: rawMsg.codexHooks as string | undefined,
            agyHooks: rawMsg.agyHooks as string | undefined,
            configDir: cfgDir,
          });
          if (res.ok) {
            this.bannerMessage = {
              tone: "success",
              text: `已登记 ${res.adopted_count} 条已有 Hooks 归属到 hooks-install.json（未改动 CLI 配置文件）。`,
            };
          } else {
            this.bannerMessage = {
              tone: "error",
              text: `Hooks 归属登记失败：${res.message ?? res.error}`,
            };
          }
          this.hooksDoctor = await this.hubClient
            .hooksDoctor({
              runtimeDir: rawMsg.runtimeDir as string | undefined,
              claudeSettings: rawMsg.claudeSettings as string | undefined,
              codexHooks: rawMsg.codexHooks as string | undefined,
              agyHooks: rawMsg.agyHooks as string | undefined,
              configDir: cfgDir,
            })
            .catch(() => null);
          this.doctor = await this.hubClient
            .doctor({
              extensionVersion: this.getExtensionVersion(),
              configDir: cfgDir,
            })
            .catch(() => null);
          await this.options?.onAfterHooksAction?.();
        } finally {
          this.busy = false;
          this.pushState();
        }
        return;
      }

      case "hooksApply": {
        const preview = this.hooksPlanPreview;
        if (!preview || !preview.ok) {
          this.bannerMessage = {
            tone: "warn",
            text: "请先点击「预览计划 (Plan)」查看差异后再应用 Hooks（未写入任何文件）。",
          };
          this.pushState();
          return;
        }
        if (preview.runtime_ready === false) {
          this.bannerMessage = {
            tone: "error",
            text: `运行时或 Python >= 3.11 未就绪，已拒绝写入 Hooks：${(
              preview.runtime_errors ?? []
            ).join("；")}`,
          };
          this.pushState();
          return;
        }
        const selectedForApply =
          preview.selected_clis && preview.selected_clis.length > 0
            ? preview.selected_clis
            : this.hooksSelectedClis;
        this.busy = true;
        this.pushState();
        try {
          const explicitCli = rawMsg.cli as CliKind | undefined;
          const res: HooksApplyResult = await this.hubClient.hooksApply({
            ...(explicitCli ? { cli: explicitCli } : { clis: selectedForApply }),
            expectedSha256: preview.expected_sha256,
            previewHash: preview.preview_hash,
            configDir: cfgDir,
          });
          if (res.ok) {
            this.hooksPlanPreview = null;
            this.bannerMessage = {
              tone: "success",
              text: `已应用 Hooks（写入 ${res.files_written} 个文件）。`,
            };
          } else {
            this.bannerMessage = {
              tone: "error",
              text: `Hooks 应用失败：${res.message ?? res.error}`,
            };
          }
          this.hooksDoctor = await this.hubClient
            .hooksDoctor({ configDir: cfgDir })
            .catch(() => null);
          this.doctor = await this.hubClient
            .doctor({
              extensionVersion: this.getExtensionVersion(),
              configDir: cfgDir,
            })
            .catch(() => null);
          await this.options?.onAfterHooksAction?.();
        } finally {
          this.busy = false;
          this.pushState();
        }
        return;
      }

      case "taskCleanupPreview": {
        this.busy = true;
        this.pushState();
        try {
          const retCfg = isPlainRecord(this.draftProfile.retention)
            ? this.draftProfile.retention
            : {};
          const rawDays = Number(retCfg.taskLogDays ?? 30);
          const retentionDays =
            Number.isFinite(rawDays) && rawDays >= 1 ? Math.floor(rawDays) : 30;
          this.taskCleanupPreview = await this.hubClient.taskCleanup({
            dryRun: true,
            olderThanDays: retentionDays,
            configDir: cfgDir,
          });
        } finally {
          this.busy = false;
          this.pushState();
        }
        return;
      }

      case "taskCleanupApply": {
        this.busy = true;
        this.pushState();
        try {
          const retCfg = isPlainRecord(this.draftProfile.retention)
            ? this.draftProfile.retention
            : {};
          const rawDays = Number(retCfg.taskLogDays ?? 30);
          const retentionDays =
            Number.isFinite(rawDays) && rawDays >= 1 ? Math.floor(rawDays) : 30;
          const expectedDigest =
            this.taskCleanupPreview && this.taskCleanupPreview.ok
              ? this.taskCleanupPreview.plan_digest
              : undefined;
          const res = await this.hubClient.taskCleanup({
            dryRun: false,
            olderThanDays: retentionDays,
            expectedPlanDigest: expectedDigest,
            configDir: cfgDir,
          });
          this.taskCleanupPreview = null;
          if (res.ok && !res.partial && !(res.fs_errors && res.fs_errors.length > 0)) {
            this.bannerMessage = {
              tone: "success",
              text: `已清理 ${res.deleted_tasks} 条过期任务记录、${res.deleted_dirs.length} 个任务日志目录（保留最近 ${res.older_than_days} 天；交互式交付历史保持不变）。`,
            };
          } else {
            const fsErrs =
              "fs_errors" in res && Array.isArray(res.fs_errors) && res.fs_errors.length > 0
                ? `；失败项：${res.fs_errors.slice(0, 3).join("；")}`
                : "";
            const errTxt = !res.ok
              ? res.message ?? res.error
              : "部分任务文件被占用未能删除，已写入清理日志供重试";
            this.bannerMessage = {
              tone: "error",
              text: `清理任务记录未完全成功：${errTxt}${fsErrs}。可释放占用后点击「清理任务记录」重试。`,
            };
          }
          await this.options?.onAfterHooksAction?.();
        } finally {
          this.busy = false;
          this.pushState();
        }
        return;
      }

      case "openCleanupIntegrations": {
        await vscode.commands.executeCommand("lordOfAgent.cleanupIntegrations");
        return;
      }

      case "openCleanupRoundtables": {
        await vscode.commands.executeCommand("lordOfAgent.cleanupIntegrations", {
          items: ["roundtables"],
        });
        return;
      }

      case "copyStandaloneCleanupCmd": {
        const cmd = this.hubClient.buildPowerShellHubCommand(
          "cleanup apply --items hooks,statusline,skills,runtime"
        );
        await vscode.env.clipboard.writeText(cmd);
        this.bannerMessage = { tone: "info", text: "已复制独立清理 PowerShell 命令" };
        this.pushState();
        return;
      }

      case "hooksRemovePreview": {
        this.busy = true;
        this.pushState();
        try {
          this.hooksRemovePreview = await this.hubClient.hooksRemove({
            cli: rawMsg.cli as CliKind | undefined,
            dryRun: true,
          });
        } finally {
          this.busy = false;
          this.pushState();
        }
        return;
      }

      case "hooksRemoveApply": {
        this.busy = true;
        this.pushState();
        try {
          const res: HooksRemoveResult = await this.hubClient.hooksRemove({
            cli: rawMsg.cli as CliKind | undefined,
            dryRun: false,
            expectedSha256: this.hooksRemovePreview?.ok
              ? this.hooksRemovePreview.expected_sha256
              : undefined,
          });
          if (res.ok) {
            this.hooksRemovePreview = null;
            this.bannerMessage = {
              tone: "success",
              text: `已安全移除 ${res.removed.length} 条托管 Hooks。`,
            };
          } else {
            this.bannerMessage = {
              tone: "error",
              text: `Hooks 移除失败：${res.message ?? res.error}`,
            };
          }
          this.hooksDoctor = await this.hubClient
            .hooksDoctor({ configDir: cfgDir })
            .catch(() => null);
          this.doctor = await this.hubClient
            .doctor({
              extensionVersion: this.getExtensionVersion(),
              configDir: cfgDir,
            })
            .catch(() => null);
          await this.options?.onAfterHooksAction?.();
        } finally {
          this.busy = false;
          this.pushState();
        }
        return;
      }

      case "statuslinePreview": {
        const cmd = rawMsg.cmd === "remove" ? "remove" : "install";
        this.statuslinePreview = await this.hubClient.usageStatusline(cmd, {
          apply: false,
          configDir: cfgDir,
        });
        this.pushState();
        return;
      }

      case "statuslineApply": {
        const cmd = rawMsg.cmd === "remove" ? "remove" : "install";
        this.busy = true;
        this.pushState();
        try {
          const res = await this.hubClient.usageStatusline(cmd, {
            apply: true,
            expectedSha256:
              this.statuslinePreview?.ok
                ? this.statuslinePreview.expected_sha256 ?? undefined
                : undefined,
            configDir: cfgDir,
          });
          if (res.ok) {
            this.statuslinePreview = null;
            this.bannerMessage = {
              tone: "success",
              text:
                cmd === "install"
                  ? "Claude 状态行 (statusLine) 已安装。"
                  : "Claude 状态行已移除。",
            };
          } else {
            this.bannerMessage = {
              tone: "error",
              text: `Claude 状态行操作失败：${res.message ?? res.error}`,
            };
          }
          this.statuslineStatus = await this.hubClient
            .usageStatusline("status", { configDir: cfgDir })
            .catch(() => null);
        } finally {
          this.busy = false;
          this.pushState();
        }
        return;
      }

      case "discardChanges": {
        this.discardDraft();
        await this.refreshSimulator();
        this.pushState();
        return;
      }

      case "saveChanges": {
        await this.saveChanges();
        return;
      }

      default:
        return;
    }
  }

  private renderWebviewShell(): void {
    if (!this.panel) return;
    const payload = this.lastStatePayload ?? this.buildStatePayload();
    this.lastStatePayload = payload;
    const html = this.buildHtml(payload);
    this.lastRenderedHtml = html;
    this.panel.webview.html = html;
    this.htmlInitialized = true;
  }

  public buildHtml(initialState?: SettingsWebviewStatePayload): string {
    const state = initialState ?? this.lastStatePayload ?? this.buildStatePayload();
    const nonce = crypto.randomBytes(16).toString("hex");
    const cspSource = this.panel?.webview.cspSource ?? "'self'";
    const initialJson = serializeInlineJson(state);

    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${cspSource} data:;">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(SETTINGS_PANEL_TITLE)}</title>
<style>
*{box-sizing:border-box}
:root{
  color-scheme:dark;
  --base:var(--vscode-editor-background,#101419);
  --side:var(--vscode-sideBar-background,#14191f);
  --sheet:var(--vscode-editorWidget-background,var(--vscode-panel-background,#171d24));
  --hover:var(--vscode-list-hoverBackground,#202a34);
  --line:var(--vscode-contrastBorder,var(--vscode-panel-border,var(--vscode-widget-border,#2b343e)));
  --fg:var(--vscode-foreground,#eaf0f7);
  --muted:var(--vscode-descriptionForeground,#a3b0bf);
  --dim:var(--vscode-disabledForeground,#8e9daf);
  --mint:var(--vscode-textLink-foreground,#58d7bc);
  --tint:color-mix(in srgb,var(--mint) 16%,transparent);
  --soft:color-mix(in srgb,var(--mint) 9%,transparent);
  --gold:var(--vscode-editorWarning-foreground,#efc17a);
  --red:var(--vscode-errorForeground,#ff9298);
  --warn:var(--vscode-inputValidation-warningBackground,#2b241d);
  --warnline:var(--vscode-inputValidation-warningBorder,#584331);
  --shadow:#0006;
  --key:var(--vscode-focusBorder,#85bfff);
  --mark:var(--vscode-button-foreground,#061d18);
  --rail:195px;
  --gap:30px;
}
:root.light,body.vscode-light{
  color-scheme:light;
  --base:var(--vscode-editor-background,#fbfcfe);
  --side:var(--vscode-sideBar-background,#f1f4f8);
  --sheet:var(--vscode-editorWidget-background,#ffffff);
  --hover:var(--vscode-list-hoverBackground,#edf2f8);
  --line:var(--vscode-contrastBorder,var(--vscode-panel-border,#dce3eb));
  --fg:var(--vscode-foreground,#172534);
  --muted:var(--vscode-descriptionForeground,#4d6075);
  --dim:var(--vscode-disabledForeground,#607389);
  --mint:var(--vscode-textLink-foreground,#047766);
  --tint:color-mix(in srgb,var(--mint) 14%,#daf2ec);
  --soft:color-mix(in srgb,var(--mint) 8%,#effaf6);
  --gold:var(--vscode-editorWarning-foreground,#925815);
  --red:var(--vscode-errorForeground,#b43749);
  --warn:var(--vscode-inputValidation-warningBackground,#fff9ef);
  --warnline:var(--vscode-inputValidation-warningBorder,#ecd7b6);
  --shadow:#23385222;
  --key:var(--vscode-focusBorder,#2668b5);
  --mark:#ffffff;
}
body.vscode-high-contrast,body.vscode-high-contrast-light{
  --tint:color-mix(in srgb,var(--mint) 24%,transparent);
}
html,body{max-width:100%;overflow-x:hidden}
body{
  margin:0;
  background:var(--base);
  color:var(--fg);
  font:13px/1.55 var(--vscode-font-family,"Segoe UI","Microsoft YaHei UI",sans-serif);
  -webkit-font-smoothing:antialiased;
}
button,input,select,textarea{font:inherit;color:inherit}
button,select{cursor:pointer}
button{
  display:inline-flex;align-items:center;justify-content:center;gap:7px;
  padding:0;border:0;background:none;border-radius:6px;white-space:nowrap;
}
button:hover:not(:disabled){background:var(--hover)}
button:disabled{opacity:.46;cursor:default}
:focus-visible{outline:2px solid var(--key);outline-offset:-2px}
svg{display:inline-block;width:17px;height:17px;stroke:currentColor;fill:none;stroke-linecap:round;stroke-linejoin:round;stroke-width:1.7;flex:none;vertical-align:middle}
h1,h2,h3,p{margin:0}
h1{font-size:24px;font-weight:650;letter-spacing:.02em}
h2{font-size:15px;font-weight:600}
h3{font-size:13px;font-weight:600}
p,small,.muted{color:var(--muted)}
small{font-size:12px}
[hidden]{display:none!important}
.flex,.spread,.brand,.tag,.route,.grouphead,footer,.buttons,.headline,.status,.navfoot{display:flex;align-items:center;gap:9px;min-width:0}
.spread,.headline,footer,.grouphead{justify-content:space-between;flex-wrap:wrap}
aside{
  position:fixed;inset:0 auto 0 0;width:var(--rail);
  background:var(--side);border-right:1px solid var(--line);
  padding:26px 13px 17px;display:flex;flex-direction:column;overflow:auto;z-index:2;
}
.brand{padding:0 9px 26px;font-weight:650;font-size:17px;letter-spacing:-.025em}
.brand svg{color:var(--mint);height:26px;width:26px;stroke-width:1.8}
.navgroup{font-weight:500;font-size:11.5px;color:var(--dim);letter-spacing:.09em;padding:8px 13px}
nav button{color:var(--muted);width:100%;height:39px;justify-content:flex-start;padding-left:13px;gap:12px;margin-bottom:3px;font-size:13.5px}
nav button.on,nav button.on:hover{color:var(--mint);background:var(--tint);font-weight:600}
nav button.on:after{content:"";background:var(--mint);height:5px;width:5px;border-radius:50%;margin-left:auto;margin-right:13px}
.navfoot{margin-top:auto;border-top:1px solid var(--line);padding:14px 7px 0;justify-content:space-between;color:var(--muted);font-size:12px}
main{margin-left:var(--rail);padding:27px var(--gap) 92px;min-width:0}
#topChrome,#screen,.footbody{max-width:936px;margin:0 auto;min-width:0}
.headline{margin-bottom:4px}
.ghost,.primary,.outline,.dangerBtn{min-height:32px;padding:0 12px;font-size:12.5px}
.ghost{color:var(--muted)}
.ghost svg{width:15px;height:15px}
.outline{border:1px solid var(--line);background:var(--sheet)}
.primary{background:var(--mint);color:var(--mark);font-weight:600;min-width:94px}
.primary:hover:not(:disabled){background:var(--mint);filter:brightness(1.07)}
.dangerBtn{border:1px solid var(--red);color:var(--red);background:transparent}
.tabbar{margin:17px 0 14px;display:flex;align-items:stretch;gap:26px;border-bottom:1px solid var(--line);flex-wrap:wrap}
.tabbar button{font-size:13.5px;padding:8px 3px 12px;position:relative;color:var(--muted);border-radius:0}
.tabbar button[aria-pressed=true]{color:var(--mint);font-weight:600}
.tabbar button[aria-pressed=true]:after{content:"";height:2px;position:absolute;bottom:-1px;inset-inline:0;background:var(--mint)}
.tabbar button:hover:not(:disabled){background:none;color:var(--fg)}
.tabbar svg{width:16px;height:16px}
.panel{border:1px solid var(--line);background:var(--sheet);border-radius:10px;overflow:hidden;min-width:0}
.panel.panelOverflow{overflow:visible}
table{border-spacing:0;table-layout:fixed;width:100%}
th{text-align:left;font-weight:500}
.matrix thead th{height:40px;background:color-mix(in srgb,var(--side) 82%,var(--sheet));color:var(--muted);font-size:12px}
.matrix th:first-child{width:23%;padding-left:18px}
.matrix th:not(:first-child){text-align:center;font-size:13px;color:var(--fg)}
.matrix td,.matrix tbody th{border-top:1px solid var(--line);height:48px}
.matrix td{padding:4px 7px;border-left:1px solid var(--line);text-align:center}
.matrix tr:last-child>*{height:39px;color:var(--dim);font-size:12px}
.matrix td button{width:100%;height:36px;position:relative;font-weight:500;border:1px solid transparent}
.matrix .selected{background:var(--tint);border-color:var(--mint)}
.matrix .rowHead{display:flex;align-items:center;gap:10px;min-width:0}
.rowHead>svg,.locked svg{width:15px;height:15px;color:var(--dim)}
.mark{font:600 12px "Segoe UI",sans-serif;display:inline-grid;place-items:center;width:22px;height:22px;border-radius:6px;flex:none}
.claude{background:color-mix(in srgb,#df865e 17%,transparent);color:#dc8c62}
.codex{background:color-mix(in srgb,#669ef0 17%,transparent);color:#81adf1}
.agy{background:color-mix(in srgb,#a587ff 17%,transparent);color:#b799fb}
.light .claude,body.vscode-light .claude{color:#a24c21}
.light .codex,body.vscode-light .codex{color:#245eb7}
.light .agy,body.vscode-light .agy{color:#7150b8}
.human{background:var(--hover);color:var(--muted)}
.up{color:var(--mint)}.note{color:var(--gold)}.stop{color:var(--red)}
.effect{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.effect svg{width:15px;height:15px;stroke-width:2}
.locked{color:var(--dim);display:inline-flex;align-items:center;gap:6px}
.badge{font:600 11px/17px "Segoe UI",sans-serif;background:var(--mint);color:var(--mark);min-width:17px;padding:0 4px;border-radius:5px}
.pill{display:inline-flex;align-items:center;gap:4px;font-size:11px;padding:2px 7px;border-radius:999px;border:1px solid var(--line);color:var(--muted);background:var(--base);white-space:nowrap}
.pill.up{border-color:color-mix(in srgb,var(--mint) 45%,var(--line));color:var(--mint)}
.pill.note{border-color:color-mix(in srgb,var(--gold) 45%,var(--line));color:var(--gold)}
.pill.stop{border-color:color-mix(in srgb,var(--red) 45%,var(--line));color:var(--red)}
.changed:after{content:"";position:absolute;top:4px;right:4px;width:5px;height:5px;border-radius:50%;background:var(--key)}
.explain{margin:11px 1px 16px}
.hint{display:flex;align-items:flex-start;gap:8px;font-size:12px;color:var(--muted);line-height:1.6}
.hint svg{width:15px;height:15px;margin-top:2px}
.detail{padding:15px 18px 14px}
.route{font-size:15px;font-weight:600;flex-wrap:wrap}
.route svg{color:var(--dim);width:15px}
.minilabel{font-size:11.5px;color:var(--muted);font-weight:400;border-left:1px solid var(--line);padding-left:10px;margin-left:2px}
.label{font-size:12px;color:var(--muted)}
select,input[type=number],input[type=text],input[type=search],textarea{
  border:1px solid var(--line);border-radius:6px;background:var(--base);padding:6px 10px;max-width:100%;min-width:0;
}
.fieldCol input,.fieldCol select{width:100%}
code{font-family:Consolas,monospace;overflow-wrap:anywhere;word-break:break-word}
textarea{width:100%;min-height:76px;resize:vertical;font-family:Consolas,monospace;font-size:12px}
select{font-size:12.5px;padding:5px 8px;min-width:108px}
option{color:var(--fg);background:var(--sheet)}
.baseRule{padding:12px 0 13px;gap:12px}
.grouphead{border-top:1px solid var(--line);padding:12px 0 6px;font-weight:600;font-size:12.5px}
.targetRow{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(0,1fr) auto;align-items:center;gap:8px;min-height:42px;padding:4px 0}
.targetRow .efftext{color:var(--muted);font-size:12px;min-width:0;overflow-wrap:anywhere}
.targetRow .efftext svg{width:14px;height:14px}
.targetRow .alias{color:var(--dim);font:12px Consolas,monospace;margin-left:7px}
.targetRow select{width:138px}
.parentLine{display:inline-block;width:11px;height:11px;border-left:1px solid var(--dim);border-bottom:1px solid var(--dim);border-radius:0 0 0 3px;margin:0 10px 3px 4px}
.scope{display:flex;align-items:center;gap:11px;flex-wrap:wrap;padding:10px 0;border-top:1px solid var(--line)}
.simBox{margin-top:12px;border-top:1px solid var(--line);padding-top:12px}
.simGrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:8px}
.simCard{border:1px solid var(--line);border-radius:8px;padding:10px 12px;background:var(--base);min-width:0}
.simCard code,.mono{font-family:Consolas,monospace;font-size:11.5px;word-break:break-word;overflow-wrap:anywhere}
.warning{background:var(--warn);border:1px solid var(--warnline);border-radius:9px;padding:14px 16px;margin-top:15px;display:flex;align-items:center;gap:11px;flex-wrap:wrap}
.warning>svg{color:var(--gold);width:20px;height:20px}
.warning>div{flex:1;min-width:200px}
.warning p{font-size:12px;margin-top:3px}
.warning .outline{margin-left:auto;color:var(--gold);border-color:var(--warnline);background:transparent}
.warning .outline:hover{background:var(--hover)}
.warning h3{display:flex;gap:9px;align-items:center;flex-wrap:wrap}
.warning h3 span{font-size:11.5px;color:var(--gold);font-weight:500}
.banner{border-radius:9px;padding:11px 14px;margin-bottom:14px;border:1px solid var(--line);background:var(--sheet);display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.banner.error{border-color:var(--red);color:var(--red);background:color-mix(in srgb,var(--red) 10%,var(--sheet))}
.banner.warn{border-color:var(--warnline);background:var(--warn)}
.banner.success{border-color:var(--mint);background:var(--soft)}
.checklist{margin-bottom:18px;padding:14px 16px}
.checklistItem{border-top:1px solid var(--line);padding:10px 0;display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap}
.checklistItem:first-of-type{border-top:0;padding-top:6px}
footer{background:var(--base);border-top:1px solid var(--line);position:fixed;left:var(--rail);right:0;bottom:0;z-index:3;padding:13px var(--gap)}
.footbody{width:100%}
.status{font-size:12px;color:var(--muted)}
.status svg{color:var(--mint)}
.group{margin-top:18px;padding:16px 18px}
.setting{display:flex;gap:16px;align-items:center;justify-content:space-between;padding:13px 0;border-top:1px solid var(--line);flex-wrap:wrap}
.setting>div:first-child{flex:1;min-width:220px}
.setting:last-child{padding-bottom:2px}
.setting p{margin-top:3px;font-size:12px;overflow-wrap:anywhere}
.group h2{margin-bottom:10px}
.group .setting:first-of-type{border-top:0}
.rosterCard{border-top:1px solid var(--line);padding:13px 0}
.rosterCard:first-of-type{border-top:0}
.grid2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:10px}
.grid4{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin-top:8px}
.fieldCol{display:flex;flex-direction:column;gap:4px;min-width:0}
.fieldCol label{font-size:11.5px;color:var(--muted)}
.priceHighlight{outline:2px solid var(--mint);border-radius:8px;padding:10px;background:var(--soft)}
.diffBox{background:var(--base);border:1px solid var(--line);border-radius:6px;padding:10px;font:11.5px/1.5 Consolas,monospace;white-space:pre-wrap;word-break:break-word;max-height:220px;overflow:auto;margin-top:8px}
input[type=checkbox]{width:16px;height:16px;accent-color:var(--mint);flex:none;cursor:pointer}
dialog{width:min(520px,92vw);border-radius:13px;padding:22px;border:1px solid var(--line);color:var(--fg);background:var(--sheet);box-shadow:0 20px 70px var(--shadow)}
dialog::backdrop{background:#080e17a1}
dialog h2{font-size:18px;margin-bottom:11px}
dialog p{line-height:1.7;white-space:pre-line}
dialog label{display:flex;gap:8px;align-items:center;margin-top:14px}
dialog .buttons{justify-content:flex-end;margin-top:20px}
.danger{background:var(--red);color:var(--base);font-weight:600}
.danger:hover:not(:disabled){background:var(--red)}
.reviewLines{max-height:46vh;overflow:auto;margin-top:10px;line-height:1.8}
.reviewCat{font-weight:600;margin-top:8px;font-size:12px}
.styleDropdownWrap{position:relative;min-width:236px}
.styleDropdownBtn{
  width:100%;display:flex;align-items:center;gap:10px;justify-content:space-between;
  padding:6px 10px;border:1px solid var(--line);border-radius:8px;background:var(--base);
  text-align:left;min-height:48px;
}
.styleDropdownBtn:hover{background:var(--hover)}
.styleDropdownBtn[aria-expanded="true"]{border-color:var(--mint);box-shadow:0 0 0 1px var(--mint)}
.styleDropdownMain{display:flex;align-items:center;gap:10px;min-width:0}
.styleDropdownMeta{display:flex;flex-direction:column;gap:1px;min-width:0}
.styleDropdownName{font-size:13px;font-weight:600;color:var(--fg)}
.styleDropdownDesc{font-size:11px;color:var(--muted);white-space:nowrap}
.styleDropdownCaret{width:15px;height:15px;color:var(--muted);flex:none}
.styleDropdownMenu{
  position:absolute;right:0;top:calc(100% + 5px);min-width:292px;z-index:20;
  border:1px solid var(--line);border-radius:10px;background:var(--sheet);
  box-shadow:0 12px 32px var(--shadow);padding:5px;display:flex;flex-direction:column;gap:4px;
}
.styleOption{
  width:100%;display:flex;align-items:center;gap:10px;justify-content:space-between;
  padding:7px 9px;border-radius:7px;border:1px solid transparent;text-align:left;
}
.styleOption:hover{background:var(--hover)}
.styleOption.is-selected{background:var(--tint);border-color:color-mix(in srgb,var(--mint) 55%,var(--line))}
.styleOptionCheck{width:15px;height:15px;color:var(--mint);opacity:0;flex:none}
.styleOption.is-selected .styleOptionCheck{opacity:1}
.stylePreviewSvg{
  width:56px;height:36px;border-radius:5px;border:1px solid var(--line);
  background:var(--side);flex:none;stroke:none;display:block;
}
@media(min-width:1080px){
  :root{--rail:219px;--gap:46px}
  aside{padding:31px 18px 19px}main{padding-top:32px}
  .matrix th:first-child{width:22%}.matrix td,.matrix tbody th{height:51px}
  .matrix td button{height:39px}
  .detail{padding:17px 21px 14px}.targetRow{min-height:44px}
  .tabbar{gap:32px}.tabbar button{font-size:14px}
}
@media(max-width:820px){
  :root{--rail:59px;--gap:19px}
  aside{padding:20px 8px}
  aside span,.navgroup{display:none}
  .brand,nav button{justify-content:center;padding-left:0;padding-right:0}
  nav button.on:after{display:none}.navfoot{justify-content:center}
  .grid4{grid-template-columns:repeat(2,minmax(0,1fr))}
  .simGrid{grid-template-columns:1fr}
}
@media(max-width:660px){
  :root{--rail:0px;--gap:12px}
  aside{position:static;width:100%;flex-direction:row;align-items:center;padding:6px 12px;border-bottom:1px solid var(--line);border-right:0}
  nav{display:flex;flex:1;overflow-x:auto}nav button{margin:0;min-width:40px}.brand{display:none}.navfoot{margin:0;padding:0;border:0}
  main{margin-left:0}
  .matrix th:first-child{padding-left:6px}.matrix td{padding:2px}
  .matrix .effect svg,.rowHead .mark,.alias,.minilabel,.targetRow .efftext svg{display:none}
  .tabbar{gap:12px}.tabbar svg{display:none}.matrix td button{font-size:12px}
  .detail{padding:10px}.targetRow{grid-template-columns:1fr;gap:6px}.targetRow select{width:100%}
  .grid2,.grid4{grid-template-columns:1fr}
  footer{left:0;padding:10px}.status{max-width:44%}
}
</style>
</head>
<body>
<aside>
  <div class="brand">
    <svg viewBox="0 0 26 26" aria-hidden="true"><path d="M13 2 24 8 13 14 2 8Z" fill="currentColor" fill-opacity=".2"/><path d="m2 13 11 6 11-6M2 18l11 6 11-6"/></svg>
    <span>LordOfAgent</span>
  </div>
  <nav id="nav" aria-label="设置分区"></nav>
  <div class="navfoot"><span>本机设置</span></div>
</aside>
<main>
  <div id="topChrome"></div>
  <div id="screen"></div>
</main>
<footer>
  <div class="footbody spread">
    <div class="status" id="status" aria-live="polite"></div>
    <div class="buttons">
      <button class="ghost" id="cancel">撤销更改</button>
      <button class="primary" id="save">检查并保存</button>
    </div>
  </div>
</footer>
<dialog id="dialog" aria-labelledby="dlgTitle"></dialog>
<script nonce="${nonce}">
(function(){
  const vscode = typeof acquireVsCodeApi === "function"
    ? acquireVsCodeApi()
    : { postMessage: function(){}, setState: function(){} };
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v ?? "")
    .replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")
    .replace(/"/g,"&quot;").replace(/'/g,"&#39;");

  const icons = {
    matrix:'<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
    users:'<circle cx="9" cy="8" r="3.5"/><path d="M2 20v-1a7 5 0 0 1 14 0v1M16 5a3.5 3.5 0 0 1 0 6.5M18 15q4 1 4 5"/>',
    shield:'<path d="m12 2 9 4v5q0 7-9 11-9-4-9-11V6Z"/><path d="m8 12 3 3 5-6"/>',
    chart:'<path d="M3 3v18h18M8 16v-4m5 4V6m5 10V9"/>',
    term:'<rect x="2" y="4" width="20" height="16" rx="3"/><path d="m6 9 3 3-3 3m7 0h4"/>',
    pulse:'<path d="M2 12h5l3-9 4 18 3-9h5"/>',
    plus:'<rect x="3" y="3" width="18" height="18" rx="4"/><path d="M12 8v8m-4-4h8"/>',
    reset:'<path d="M4 4v6h6M4 10a8.5 8.5 0 1 1 1 7"/>',
    clip:'<path d="m19 11-8 8a5 5 0 0 1-7-7l9-9a3.6 3.6 0 0 1 5 5l-9 9a2 2 0 0 1-2.8-2.8L15 5.5"/>',
    eye:'<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
    user:'<circle cx="12" cy="8" r="4"/><path d="M4 21v-1a8 6 0 0 1 16 0v1"/>',
    note:'<path d="M4 3h16v12l-5 6H4ZM14 21v-7h6M8 8h8m-8 4h3"/>',
    stop:'<circle cx="12" cy="12" r="9"/><path d="m6 6 12 12"/>',
    up:'<path d="m4 12 5 5L20 6" stroke-width="2.4"/>',
    info:'<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9h.01"/>',
    lock:'<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/>',
    arrow:'<path d="M4 12h16m-6-6 6 6-6 6"/>',
    warn:'<path d="M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3Zm1.7 5v5m0 3h.01"/>',
    check:'<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>'
  };
  const icon = (k) => '<svg aria-hidden="true" viewBox="0 0 24 24">' + (icons[k] || icons.info) + '</svg>';

  const SECTIONS = [
    { id:"permissions", label:"交接权限", icon:"matrix", group:"协作" },
    { id:"roster", label:"名单与模型", icon:"users" },
    { id:"execution", label:"执行权限", icon:"shield" },
    { id:"usage", label:"额度与单价", icon:"chart", group:"环境" },
    { id:"terminal", label:"终端与提醒", icon:"term" },
    { id:"diagnostics", label:"Hooks 与诊断", icon:"pulse" }
  ];
  const CALLERS = ["human","claude","codex","agy","unknown"];
  const TARGETS = ["codex","agy","claude"];
  const CALLER_LABELS = { human:"我本人", claude:"claude", codex:"codex", agy:"agy", unknown:"身份未知" };
  const TARGET_LABELS = { codex:"codex", agy:"agy", claude:"claude" };
  const ACTION_META = [
    { id:"launch_new", label:"新建任务", icon:"plus", sub:"允许在后台启动新任务，会使用目标的额度。", note:"只留便条会把内容放在卡片里，等你手动复制。目标不会启动。" },
    { id:"resume", label:"恢复会话", icon:"reset", sub:"允许继续已有会话，仍需通过会话归属和单写者检查。", note:"仅可手动复制 · 本操作已拦截，未生成便条。需要转交时，请单独创建便条。" },
    { id:"stage_into_interactive", label:"暂存附件", icon:"clip", sub:"只在用户的下一次提问时附加，不会自动发送或唤醒模型。", note:"仅可手动复制 · 本操作已拦截，未生成便条。需要转交时，请单独创建便条。" },
    { id:"read", label:"读取对话", icon:"eye", sub:"允许只读查看目标会话的最近或指定轮次，不会唤醒或发消息给目标 CLI。", note:"读取操作不支持只留便条，请选择允许或禁止。" }
  ];
  const EFFECTS = ["allow","note_only","deny"];

  let state = ${initialJson};
  let lastTriggerSelector = null;

  function effectText(eff, act){
    if (eff === "allow") return "允许";
    if (eff === "deny") return "禁止";
    return act === "launch_new" ? "只留便条" : "仅可手动复制";
  }
  function effectTone(eff){ return eff === "allow" ? "up" : eff === "deny" ? "stop" : "note"; }
  function renderEffect(eff, act){
    return '<span class="effect ' + effectTone(eff) + '">' + icon(effectTone(eff)) + esc(effectText(eff, act)) + '</span>';
  }
  function post(msg){ vscode.postMessage(msg); }

  function openDialog(opts){
    const d = $("dialog");
    const guard = Boolean(opts.guard);
    d.innerHTML =
      '<h2 id="dlgTitle">' + esc(opts.title) + '</h2>' +
      (opts.html || '<p>' + esc(opts.message || '') + '</p>') +
      (guard ? '<label><input type="checkbox" id="dlgAck">' + esc(opts.guardLabel || '我了解影响，仍要修改此项') + '</label>' : '') +
      '<div class="buttons"><button class="ghost" id="dlgCancel">取消</button><button id="dlgConfirm" class="primary ' + (guard ? 'danger' : '') + '" ' + (guard ? 'disabled' : '') + '>' + esc(opts.confirmLabel || '确认') + '</button></div>';
    $("dlgCancel").onclick = () => { d.close(); restoreFocus(); };
    if (guard) {
      $("dlgAck").onchange = () => { $("dlgConfirm").disabled = !$("dlgAck").checked; };
    }
    $("dlgConfirm").onclick = () => { d.close(); opts.onConfirm(); restoreFocus(); };
    d.oncancel = () => { restoreFocus(); };
    d.showModal();
    $("dlgCancel").focus();
  }
  function restoreFocus(){
    if (!lastTriggerSelector) return;
    const el = document.querySelector(lastTriggerSelector);
    if (el && typeof el.focus === "function") el.focus({ preventScroll: true });
    lastTriggerSelector = null;
  }

  function renderTopChrome(){
    const parts = [];
    if (state.bannerMessage) {
      const b = state.bannerMessage;
      parts.push('<div class="banner ' + esc(b.tone) + '" role="status"><span>' + esc(b.text) + '</span><button class="ghost" data-cmd="dismissBanner">关闭</button></div>');
    }
    if (state.deepLinkBanner && (state.deepLinkBanner.reason || state.deepLinkBanner.historicalRuleSummary)) {
      parts.push('<div class="banner warn"><div><strong>定位原因：</strong>' + esc(state.deepLinkBanner.reason || '权限或配置提示') +
        (state.deepLinkBanner.historicalRuleSummary ? '<div class="muted" style="margin-top:4px">发生时命中规则：<code>' + esc(state.deepLinkBanner.historicalRuleSummary) + '</code>（与当前生效结果分开显示）</div>' : '') +
        '</div></div>');
    }
    if (!state.configValid && state.configErrors && state.configErrors.length) {
      parts.push('<div class="banner error"><div><strong>配置文件存在错误（已禁用保存写入）：</strong>' +
        state.configErrors.map(e => '<div>' + esc(e.file || '') + (e.field ? '.' + esc(e.field) : '') + ': ' + esc(e.message || '') + '</div>').join('') +
        '</div></div>');
    }
    if (!state.checklistDismissed) {
      const sum = state.firstRunSummary;
      const clisHtml = sum.foundClis.map(c => '<span class="pill ' + (c.found ? 'up' : 'stop') + '">' + esc(c.cli) + ': ' + (c.found ? '已发现' : '未发现') + '</span>').join(' ');
      parts.push(
        '<section class="panel checklist" aria-label="首次使用检查清单">' +
        '<div class="spread"><div><strong>首次使用检查清单</strong> <span class="label">· 只读检查，确认后才写入</span></div>' +
        '<div class="flex"><button class="ghost" data-cmd="checklistToggle">' + (state.checklistExpanded ? '收起' : '展开') + '</button>' +
        '<button class="ghost" data-cmd="checklistDismiss">暂且跳过</button></div></div>' +
        (state.checklistExpanded ? (
          '<div class="checklistItem"><div><h3>1. 已发现的 CLI 与配置有效性</h3><p>' + clisHtml + '</p><p style="margin-top:4px">配置状态：' + (state.configValid ? '有效' : '存在错误（请先修复）') + '</p></div><button class="outline" data-go-sec="diagnostics">查看诊断</button></div>' +
          '<div class="checklistItem"><div><h3>2. 决定接入哪些会话</h3><p>当前记录范围：<strong>' + (sum.captureScope === 'all' ? '全部会话' : '仅受管会话（默认）') + '</strong>。Codex 需在终端内执行一次 <code>/hooks</code> 信任；Claude 状态行可选启用。</p></div><button class="outline" data-go-sec="diagnostics">Hooks 与状态行</button></div>' +
          '<div class="checklistItem"><div><h3>3. 当前交接权限摘要</h3><p>' + esc(sum.policySummaryText) + '</p></div><div class="flex"><button class="outline" data-go-sec="permissions">查看权限</button><button class="outline" data-go-sec="execution">查看执行范围</button></div></div>'
        ) : '') +
        '</section>'
      );
    }
    $("topChrome").innerHTML = parts.join("");
  }

  function renderPermissions(){
    const actMeta = ACTION_META.find(a => a.id === state.activeAction) || ACTION_META[0];
    const selCaller = state.selectedCaller;
    const selTarget = state.selectedTarget;
    const det = state.selectedDetail;
    const cell = det.cell;
    const isResume = state.activeAction === "resume";
    const isNoteBlockedAction = state.activeAction !== "launch_new";

    let html = '<div class="headline"><h1>谁能发给谁</h1>' +
      '<button class="ghost" id="resetAllBtn">' + icon('reset') + '恢复发行版交接权限</button></div>' +
      '<p>' + esc(actMeta.sub) + '</p>';

    html += '<div class="tabbar" role="tablist" aria-label="操作类型">' +
      ACTION_META.map(a => '<button role="tab" data-act="' + a.id + '" aria-pressed="' + (a.id === state.activeAction) + '" aria-selected="' + (a.id === state.activeAction) + '">' + icon(a.icon) + esc(a.label) + '</button>').join('') +
      '</div>';

    html += '<div class="panel"><table class="matrix" aria-label="' + esc(actMeta.label) + '权限表"><thead><tr><th>发起方 ↓　目标 →</th>' +
      TARGETS.map(t => '<th scope="col">' + esc(TARGET_LABELS[t]) + '</th>').join('') + '</tr></thead><tbody>';

    for (const c of CALLERS) {
      const mono = c === "claude" ? "C" : c === "codex" ? "X" : c === "agy" ? "A" : "";
      const rowBadge = c === "unknown"
        ? icon('lock')
        : c === "human"
          ? '<span class="mark human">' + icon('user') + '</span>'
          : '<span class="mark ' + c + '">' + mono + '</span>';
      html += '<tr><th scope="row"><span class="rowHead">' + rowBadge + esc(CALLER_LABELS[c]) + '</span></th>';
      for (const t of TARGETS) {
        if (c === "unknown") {
          html += '<td title="无法确认发起者，固定限制禁止"><span class="locked" aria-disabled="true">' + icon('lock') + '禁止</span></td>';
          continue;
        }
        const mCell = state.matrix[c][t];
        const isSel = c === selCaller && t === selTarget;
        html += '<td><button data-cell-caller="' + c + '" data-cell-target="' + t + '" aria-pressed="' + isSel + '" aria-label="' + esc(CALLER_LABELS[c] + ' 到 ' + TARGET_LABELS[t] + ' ' + effectText(mCell.effect, state.activeAction)) + '" class="' + (isSel ? 'selected ' : '') + (mCell.dirty ? 'changed' : '') + '">' +
          renderEffect(mCell.effect, state.activeAction) +
          (mCell.overrideCount ? '<span class="badge" title="' + mCell.overrideCount + ' 项名单例外">' + mCell.overrideCount + '</span>' : '') +
          '</button></td>';
      }
      html += '</tr>';
    }
    html += '</tbody></table></div>';

    html += '<div class="hint explain">' + icon('info') + '<span>' +
      (isNoteBlockedAction && cell.effect === "note_only"
        ? '仅可手动复制 · 本操作已拦截，未生成便条。'
        : esc(actMeta.note)) +
      '</span></div>';

    // Selected cell detail
    const effOptions = EFFECTS.map(e => '<option value="' + e + '" ' + (e === cell.effect ? 'selected' : '') + '>' + esc(effectText(e, state.activeAction)) + '</option>').join('');
    html += '<section class="panel detail" aria-label="选中格详情">' +
      '<div class="spread"><div class="route">' + esc(CALLER_LABELS[selCaller]) + icon('arrow') + esc(TARGET_LABELS[selTarget]) + '<span class="minilabel">' + esc(actMeta.label) + '</span></div>' +
      '<button class="ghost" id="resetCellBtn" title="仅恢复基础规则，保留名单例外">' + icon('reset') + '恢复此格</button></div>';

    html += '<div class="spread baseRule"><div class="flex">基础规则 <span class="pill">' + esc(cell.sourceLabel) + '</span>' +
      '<span class="label">影响 ' + det.affectedInheritedCount + ' 个继承项 · 保留 ' + det.preservedExceptionCount + ' 项例外</span></div>' +
      '<select aria-label="基础规则" data-action="baseEffect">' + effOptions + '</select></div>';

    if (isResume) {
      const curScope = cell.resumeScope || (selCaller === "human" ? "any" : "owned_task_tree");
      html += '<div class="scope">' +
        '<label class="flex">恢复范围 <select aria-label="恢复范围" data-action="resumeScope">' +
        '<option value="owned_task_tree" ' + (curScope === "owned_task_tree" ? 'selected' : '') + '>仅自己的任务树</option>' +
        '<option value="any" ' + (curScope === "any" ? 'selected' : '') + '>任意会话</option></select></label>' +
        '<label class="flex">空闲让出 <select aria-label="空闲让出" data-action="autoHandover">' +
        '<option value="inherit" ' + (det.autoHandoverChoice === "inherit" ? 'selected' : '') + '>继承 profile（当前：' + (det.profileAutoYield ? '开' : '关') + '）</option>' +
        '<option value="true" ' + (det.autoHandoverChoice === "true" ? 'selected' : '') + '>允许空闲让出</option>' +
        '<option value="false" ' + (det.autoHandoverChoice === "false" ? 'selected' : '') + '>禁止让出</option></select></label>' +
        '</div>';
    }

    if (det.capabilityNotice) {
      html += '<div class="hint explain">' + icon('info') + '<span>' + esc(det.capabilityNotice) + '</span></div>';
    }

    // Per-roster-entry exceptions
    const allEntries = state.selectedEntryOverrides || [];
    const q = (state.rosterSearch || "").trim().toLowerCase();
    const filteredEntries = q
      ? allEntries.filter(e => (e.label + " " + e.canonical).toLowerCase().includes(q))
      : allEntries;

    html += '<div class="grouphead"><span>名单例外 <span class="label">· ' + allEntries.filter(e => e.explicitEffect !== null).length + ' 项</span></span>' +
      (allEntries.length >= 4
        ? '<input type="search" aria-label="搜索名单例外" placeholder="搜索名单..." value="' + esc(state.rosterSearch) + '" data-action="rosterSearch">'
        : '<span class="label">单独设置优先于基础规则</span>') +
      '</div>';

    for (const ent of allEntries) {
      const selVal = ent.explicitEffect ?? "inherit";
      const opts = [
        '<option value="inherit" ' + (selVal === "inherit" ? 'selected' : '') + '>跟随 ' + esc(TARGET_LABELS[selTarget]) + '</option>',
        ...EFFECTS.map(e => '<option value="' + e + '" ' + (selVal === e ? 'selected' : '') + '>' + esc(effectText(e, state.activeAction)) + '</option>')
      ].join("");
      const filterText = (ent.label + " " + ent.canonical).toLowerCase();
      const hiddenStyle = q && !filterText.includes(q) ? ' style="display:none"' : '';
      html += '<div class="targetRow" data-roster-filter="' + esc(filterText) + '"' + hiddenStyle + '>' +
        '<div><span class="parentLine"></span><button class="ghost" style="padding:2px 6px" data-sim-entry="' + esc(ent.canonical) + '" title="点击在模拟器中查看此名单项">' + esc(ent.label) + '</button><span class="alias">' + esc(ent.canonical) + '</span>' +
        (ent.neverLaunch ? ' <span class="pill note">仅便条</span>' : '') +
        (ent.capabilityWarning ? ' <span class="pill stop">' + esc(ent.capabilityWarning) + '</span>' : '') +
        '</div>' +
        '<div class="efftext">' + esc(ent.provenanceLabel) + ' → ' + renderEffect(ent.effectiveEffect, state.activeAction) + '</div>' +
        '<select aria-label="' + esc(ent.label) + ' 的规则" data-entry-effect="' + esc(ent.canonical) + '">' + opts + '</select>' +
        '</div>';
    }

    // Policy Simulator side-by-side
    const sim = state.simulator;
    const simTargetLabel = CALLER_LABELS[sim.caller] + ' → ' + TARGET_LABELS[sim.target] + (sim.targetEntry ? ' / ' + sim.targetEntry : '');
    html += '<div class="simBox"><div class="spread"><h3>实时策略模拟器（只读）</h3><span class="label">' + esc(simTargetLabel) + ' · ' + esc(actMeta.label) + '</span></div>' +
      (sim.error ? '<p class="stop" style="margin-top:6px">' + esc(sim.error) + '</p>' : '') +
      (sim.capabilityBlock ? '<p class="note" style="margin-top:6px">' + esc(sim.capabilityBlock) + '</p>' : '') +
      '<div class="simGrid">' +
      '<div class="simCard"><div class="label">当前已保存判定</div><div style="margin:4px 0">' + (sim.savedEffect ? renderEffect(sim.savedEffect, sim.action) : '—') + ' <span class="pill">' + esc(sim.savedSource || '') + '</span></div><div class="muted">' + esc(sim.savedReason || '') + '</div>' + (sim.savedRuleSummary ? '<code>' + esc(sim.savedRuleSummary) + '</code>' : '') + '</div>' +
      '<div class="simCard"><div class="label">草稿预览判定</div><div style="margin:4px 0">' + (sim.draftEffect ? renderEffect(sim.draftEffect, sim.action) : '—') + ' <span class="pill">' + esc(sim.draftSource || '') + '</span></div><div class="muted">' + esc(sim.draftReason || '') + '</div>' + (sim.draftRuleSummary ? '<code>' + esc(sim.draftRuleSummary) + '</code>' : '') + '</div>' +
      '</div></div>';

    html += '</section>';

    // Role dangerous quick card when codex or agy selected
    if (selTarget === "codex") {
      html += renderRiskCard("codexWorkerSandbox");
    } else if (selTarget === "agy") {
      html += renderRiskCard("agyWorkerSkip");
    }
    return html;
  }

  function renderRiskCard(kind){
    const execCfg = (state.draftProfile.execution || {});
    const savedExec = (state.savedProfile.execution || {});
    if (kind === "codexWorkerSandbox") {
      const val = execCfg.codex?.worker?.sandbox === "danger-full-access";
      const wasSaved = savedExec.codex?.worker?.sandbox === "danger-full-access";
      const badge = val ? (wasSaved ? "已开启 · 当前配置" : "已解锁 · 待保存") : "已关闭";
      return '<div class="warning">' + icon('warn') + '<div><h3>Codex Worker · 完全访问 <span>' + badge + '</span></h3><p>开启后该角色可写入工作区外文件，影响所有发起方。</p></div>' +
        '<button class="outline" data-risk="codexWorkerSandbox">' + icon('lock') + (val ? '恢复限制' : '解锁更改') + '</button></div>';
    }
    if (kind === "agyWorkerSkip") {
      const val = Boolean(execCfg.agy?.worker?.skipPermissions);
      const wasSaved = Boolean(savedExec.agy?.worker?.skipPermissions);
      const badge = val ? (wasSaved ? "已开启 · 当前配置" : "已解锁 · 待保存") : "已关闭";
      return '<div class="warning">' + icon('warn') + '<div><h3>agy Worker · 跳过权限检查 <span>' + badge + '</span></h3><p>开启后工具调用可能无需确认即执行，影响所有发起方。</p></div>' +
        '<button class="outline" data-risk="agyWorkerSkip">' + icon('lock') + (val ? '恢复限制' : '解锁更改') + '</button></div>';
    }
    if (kind === "codexCmdSandbox") {
      const val = execCfg.codex?.commander?.sandbox === "danger-full-access";
      const wasSaved = savedExec.codex?.commander?.sandbox === "danger-full-access";
      const badge = val ? (wasSaved ? "已开启 · 当前配置" : "已解锁 · 待保存") : "已关闭";
      return '<div class="warning">' + icon('warn') + '<div><h3>Codex Commander · 完全访问 <span>' + badge + '</span></h3><p>授予统筹角色完全访问权限。</p></div>' +
        '<button class="outline" data-risk="codexCmdSandbox">' + icon('lock') + (val ? '恢复限制' : '解锁更改') + '</button></div>';
    }
    const val = Boolean(execCfg.agy?.commander?.skipPermissions);
    const wasSaved = Boolean(savedExec.agy?.commander?.skipPermissions);
    const badge = val ? (wasSaved ? "已开启 · 当前配置" : "已解锁 · 待保存") : "已关闭";
    return '<div class="warning">' + icon('warn') + '<div><h3>agy Commander · 跳过权限检查 <span>' + badge + '</span></h3><p>允许统筹角色跳过审批。</p></div>' +
      '<button class="outline" data-risk="agyCmdSkip">' + icon('lock') + (val ? '恢复限制' : '解锁更改') + '</button></div>';
  }

  function renderRoster(){
    const targets = state.draftRoster.targets || {};
    const defaults = state.draftRoster.defaults || {};
    const entries = Object.entries(targets);
    let html = '<div class="headline"><h1>名单与模型</h1></div>' +
      '<p>每个目标有固定标识；交接权限中的例外绑定到此标识。模型强度与解析器保留无损。</p>';

    html += '<section class="panel group"><div class="spread"><h2>目标名单</h2>' +
      '<button class="outline" id="addRosterBtn">' + icon('plus') + '新增目标</button></div>';

    for (const [canon, ent] of entries) {
      const capVal = (ent.neverLaunch || ent.kind === "note_only") ? "note_only" : "launch";
      const effChoices = (ent.allowedEfforts && ent.allowedEfforts.length ? ent.allowedEfforts : ["xhigh","high","medium","low"]);
      html += '<div class="rosterCard" data-roster-id="' + esc(canon) + '">' +
        '<div class="spread"><div><strong>' + esc(ent.label || canon) + '</strong> <span class="mono muted">' + esc(canon) + '</span> ' +
        '<span class="pill">' + esc(ent.cli) + '</span> ' +
        (capVal === "note_only" ? '<span class="pill note">仅便条</span>' : '<span class="pill up">可启动</span>') +
        (ent.legacyCli ? ' <span class="pill">legacyCli: ' + esc(ent.legacyCli) + '</span>' : '') +
        '</div><div class="flex"><button class="outline" data-jump-policy-entry="' + esc(canon) + '">查看权限</button>' +
        '<button class="dangerBtn" data-del-roster="' + esc(canon) + '">删除</button></div></div>' +
        '<div class="grid2">' +
        '<div class="fieldCol"><label>显示名称</label><input type="text" value="' + esc(ent.label || '') + '" data-roster-field="' + esc(canon) + '.label"></div>' +
        '<div class="fieldCol"><label>所属 CLI</label><select data-roster-cli="' + esc(canon) + '">' +
        TARGETS.map(c => '<option value="' + c + '" ' + (c === ent.cli ? 'selected' : '') + '>' + esc(TARGET_LABELS[c]) + '</option>').join('') +
        '</select></div>' +
        '<div class="fieldCol"><label>别名（逗号分隔）</label><input type="text" value="' + esc((ent.aliases || []).join(', ')) + '" data-roster-field="' + esc(canon) + '.aliasesText"></div>' +
        '<div class="fieldCol"><label>启动能力</label><select data-roster-cap="' + esc(canon) + '">' +
        '<option value="launch" ' + (capVal === "launch" ? 'selected' : '') + '>可启动</option>' +
        '<option value="note_only" ' + (capVal === "note_only" ? 'selected' : '') + '>仅便条</option></select></div>' +
        '<div class="fieldCol"><label>模型（留空沿用 CLI 默认）</label><input type="text" placeholder="CLI 默认" value="' + esc(ent.model || '') + '" data-roster-field="' + esc(canon) + '.model"></div>' +
        '<div class="fieldCol"><label>默认强度</label><select data-roster-field="' + esc(canon) + '.effort"><option value="" ' + (!ent.effort ? 'selected' : '') + '>默认（空）</option>' +
        effChoices.map(ef => '<option value="' + ef + '" ' + (ent.effort === ef ? 'selected' : '') + '>' + ef + '</option>').join('') +
        '</select></div></div>' +
        (ent.modelsByEffort ? '<div class="muted" style="margin-top:8px">modelsByEffort（只读保留）：<code>' + esc(JSON.stringify(ent.modelsByEffort)) + '</code></div>' : '') +
        (ent.modelResolver ? '<div class="muted" style="margin-top:4px">modelResolver（只读保留）：<code>' + esc(JSON.stringify(ent.modelResolver)) + '</code></div>' : '') +
        '</div>';
    }
    html += '</section>';

    const roleLabels = { worker:"执行任务 (worker)", reviewer:"独立审查 (reviewer)", commander:"统筹任务 (commander)", subordinate:"下级任务 (subordinate)" };
    const isNestedDefaults = TARGETS.some(c => defaults[c] && typeof defaults[c] === "object");
    if (isNestedDefaults) {
      html += '<section class="panel group"><h2>按 CLI 的角色默认配置</h2>';
      for (const cliName of TARGETS) {
        const cliDef = (defaults[cliName] && typeof defaults[cliName] === "object") ? defaults[cliName] : {};
        html += '<div class="rosterCard"><div class="spread"><strong>' + esc(cliName) + '</strong><span class="mono muted">defaults.' + esc(cliName) + '</span></div>' +
          '<div class="grid2">' +
          Object.entries(roleLabels).map(([role, lbl]) => {
            const rawVal = cliDef[role];
            const dispVal = typeof rawVal === "string" ? rawVal : (rawVal && typeof rawVal === "object" ? (rawVal.model || JSON.stringify(rawVal)) : "");
            return '<div class="fieldCol"><label>' + esc(lbl) + '</label><input type="text" value="' + esc(dispVal) + '" data-roster-cli-default="' + esc(cliName) + '.' + esc(role) + '"></div>';
          }).join('') + '</div></div>';
      }
      html += '</section>';
    } else {
      html += '<section class="panel group"><h2>默认目标</h2>' +
        Object.entries(roleLabels).map(([role, lbl]) => {
          const curId = defaults[role] || "";
          const curEnt = targets[curId];
          const warnNote = curEnt && (curEnt.neverLaunch || curEnt.kind === "note_only") ? ' <span class="pill note">此项仅便条</span>' : '';
          return '<div class="setting"><div><h3>' + esc(lbl) + warnNote + '</h3><p>defaults.' + role + '</p></div>' +
            '<select aria-label="' + esc(lbl) + '" data-roster-default="' + role + '">' +
            entries.map(([id, e]) => '<option value="' + esc(id) + '" ' + (id === curId ? 'selected' : '') + '>' + esc((e.cli || id) + (e.model ? ' (' + e.model + ')' : '')) + '</option>').join('') +
            '</select></div>';
        }).join('') + '</section>';
    }
    return html;
  }

  function renderExecution(){
    const execCfg = state.draftProfile.execution || {};
    const cx = execCfg.codex || {};
    const ag = execCfg.agy || {};
    const ho = state.draftProfile.handover || {};
    const paths = state.draftProfile.paths || {};
    const iso = state.draftProfile.agyIsolation || {};
    const revCxSb = cx.reviewer?.sandbox || "read-only";
    const revWarn = revCxSb !== "read-only" ? '<span class="pill note">旧配置为 ' + esc(revCxSb) + '，建议只读</span>' : '';

    let html = '<div class="headline"><h1>执行权限</h1></div>' +
      '<p>控制各角色启动后的沙箱与审批策略。高风险项需两步解锁；已开启的导入项保持原状态。</p>';

    html += '<section class="panel group"><h2>Codex 执行策略</h2>' +
      '<div class="setting"><div><h3>reviewer（独立审查） ' + revWarn + '</h3><p>固定只读（read-only）以防止审阅越权。</p></div>' +
      '<div class="flex"><span class="pill">read-only</span>' +
      '<select aria-label="Codex reviewer approval" data-profile="execution.codex.reviewer.approval">' +
      ["never","on-request","on-failure","untrusted"].map(a => '<option value="' + a + '" ' + ((cx.reviewer?.approval || "never") === a ? 'selected' : '') + '>' + a + '</option>').join('') +
      '</select></div></div>' +
      ['worker','commander'].map(role => {
        const cfg = cx[role] || {};
        const sb = cfg.sandbox || "workspace-write";
        return '<div class="setting"><div><h3>' + role + '</h3><p>后台无法交互的审批策略可能阻塞或失败。</p></div>' +
          '<div class="flex"><span class="pill ' + (sb === 'danger-full-access' ? 'note' : '') + '">' + esc(sb) + '</span>' +
          (sb !== 'danger-full-access'
            ? '<select aria-label="Codex ' + role + ' sandbox" data-profile="execution.codex.' + role + '.sandbox">' +
              '<option value="read-only" ' + (sb === "read-only" ? 'selected' : '') + '>read-only</option>' +
              '<option value="workspace-write" ' + (sb === "workspace-write" ? 'selected' : '') + '>workspace-write</option></select>'
            : '') +
          '<select aria-label="Codex ' + role + ' approval" data-profile="execution.codex.' + role + '.approval">' +
          ["never","on-request","on-failure","untrusted"].map(a => '<option value="' + a + '" ' + ((cfg.approval || "never") === a ? 'selected' : '') + '>' + a + '</option>').join('') +
          '</select></div></div>';
      }).join('') +
      '</section>' +
      renderRiskCard("codexWorkerSandbox") +
      renderRiskCard("codexCmdSandbox");

    html += '<section class="panel group"><h2>agy 执行策略</h2>' +
      '<div class="setting"><div><h3>reviewer（独立审查）</h3><p>' + esc(ag.reviewer?.modeLabel || '规划模式无操作系统级隔离') + '</p></div><span class="pill">plan · 不跳过审批</span></div>' +
      ['worker','commander'].map(role => {
        const cfg = ag[role] || {};
        const mode = cfg.mode || "normal";
        return '<div class="setting"><div><h3>' + role + '</h3><p>skipPermissions 状态：' + (cfg.skipPermissions ? '已开启' : '已关闭') + '</p></div>' +
          '<select aria-label="agy ' + role + ' mode" data-profile="execution.agy.' + role + '.mode">' +
          '<option value="normal" ' + (mode === "normal" ? 'selected' : '') + '>normal</option>' +
          '<option value="plan" ' + (mode === "plan" ? 'selected' : '') + '>plan</option></select></div>';
      }).join('') +
      (ag.commanderDirective ? '<div class="setting"><div><h3>commanderDirective（只读保留）</h3><p><code>' + esc(ag.commanderDirective) + '</code></p></div></div>' : '') +
      (ag.hardRulePreamble ? '<div class="setting"><div><h3>hardRulePreamble（只读保留）</h3><p><code>' + esc(ag.hardRulePreamble) + '</code></p></div></div>' : '') +
      '</section>' +
      renderRiskCard("agyWorkerSkip") +
      renderRiskCard("agyCmdSkip");

    html += '<section class="panel group"><h2>任务目录、让出与路径</h2>' +
      '<div class="setting"><div><h3>全局空闲终端让出 (handover.autoYieldIdleTerminal)</h3><p>仅作用于空闲交互终端，忙碌写者始终受保护。</p></div>' +
      '<input type="checkbox" aria-label="全局空闲终端让出" data-profile-bool="handover.autoYieldIdleTerminal" ' + (ho.autoYieldIdleTerminal ? 'checked' : '') + '></div>' +
      '<div class="setting"><div><h3>任务目录 (taskDirMode)</h3><p>cwd_tmp 会在工作区写入 .tmp/loa_tasks（注意勿提交到仓库）。</p></div>' +
      '<select aria-label="任务目录" data-profile="taskDirMode">' +
      '<option value="state" ' + ((state.draftProfile.taskDirMode || "state") === "state" ? 'selected' : '') + '>Hub 状态目录 (state)</option>' +
      '<option value="cwd_tmp" ' + (state.draftProfile.taskDirMode === "cwd_tmp" ? 'selected' : '') + '>工作区临时目录 (cwd_tmp)</option></select></div>' +
      '<div class="setting"><div><h3>agy 目录隔离 (agyIsolation.enabled)</h3><p>将后台 agy 对话与个人 agy 历史隔离（仅作用于后台 agy 轮次；按白名单同步更新的登录/配置文件，绝不删除任何文件或修改既有 junction）。</p></div>' +
      '<input type="checkbox" aria-label="启用 agy 目录隔离" data-profile-bool="agyIsolation.enabled" ' + (iso.enabled ? 'checked' : '') + '></div>' +
      ['python','node','codex','agy','claude','codexHome','agyHome','agyIsolatedHome','claudeHome'].map(pk => {
        const curV = paths[pk] ?? "";
        return '<div class="setting"><div><h3>paths.' + pk + '</h3><p>留空使用自动发现（打开设置不会执行外部程序）。</p></div>' +
          '<input type="text" aria-label="paths.' + pk + '" placeholder="自动发现" value="' + esc(curV || '') + '" data-profile-path="paths.' + pk + '"></div>';
      }).join('') +
      '</section>';

    // R7: Effective resolved account / home / executable per CLI
    const accts = state.accounts || (state.doctor && state.doctor.accounts) || null;
    if (accts) {
      html += '<section class="panel group"><h2>当前生效的 CLI 账户与主目录（只读）</h2>' +
        '<p style="margin-bottom:8px">交互终端、后台委派、Hooks 与用量缓存统一按「显式覆盖 → profile → 环境变量 → 系统默认」解析。</p>' +
        ['claude','codex','agy'].map(cliKey => {
          const info = accts[cliKey];
          if (!info) return '';
          const homeBadge = info.home_source ? ' (' + esc(info.home_source) + ')' : '';
          const acctTag = info.account_id ? ' · 账户 ' + esc(info.account_id) : '';
          return '<div class="setting"><div><h3>' + esc(cliKey) + ' <span class="pill ' + (info.executable_found ? 'up' : 'note') + '">' + (info.executable_found ? '已安装' : '未安装') + '</span></h3>' +
            '<p class="mono">可执行文件：' + esc(info.executable || '未检测到') + (info.executable_source ? ' (' + esc(info.executable_source) + ')' : '') + '</p>' +
            '<p class="mono">主目录：' + esc(info.home || '—') + homeBadge + acctTag + '</p></div>' +
            '<span class="pill">' + esc(info.home_key || cliKey) + '</span></div>';
        }).join('') +
        '</section>';
    }

    return html;
  }

  function renderUsage(){
    const snap = state.usageSnapshot;
    const provs = snap && snap.ok ? snap.providers : null;
    const scope = snap && snap.ok ? snap.capture_scope : state.firstRunSummary.captureScope;
    const hl = state.highlightedPrice;

    let html = '<div class="headline"><h1>额度与单价</h1>' +
      '<div class="flex"><button class="outline" id="refreshUsageBtn">刷新快照</button><button class="outline" id="refreshAgyUsageBtn">刷新 agy 额度</button></div></div>' +
      '<p>费用按 USD / 百万 tokens 估算。当前记录范围：<strong>' + (scope === 'all' ? '全部会话' : '仅受管会话') + '</strong>（账户额度元数据与非托管会话扫描隔离统计）。</p>';

    if (provs) {
      const cl = provs.claude || {};
      const cx = provs.codex || {};
      const ag = provs.agy || {};
      html += '<section class="panel group"><h2>W4 套餐额度概览（只读）</h2>' +
        '<div class="setting"><div><h3>Claude ' + (cl.stale ? '<span class="pill note">已陈旧</span>' : '') + '</h3><p>' +
        (cl.available ? '5h ' + (cl.five_hour?.used_percent ?? '—') + '% · 7d ' + (cl.seven_day?.used_percent ?? '—') + '% · 状态行 ' + esc(cl.statusline_state || '未知') : '暂无快照（可通过诊断页安装状态行采集）') +
        '</p></div><span class="pill">' + (cl.available ? '可用' : '未采集') + '</span></div>' +
        '<div class="setting"><div><h3>Codex ' + (cx.stale ? '<span class="pill note">已陈旧</span>' : '') + '</h3><p>' +
        (cx.available ? '5h ' + (cx.five_hour?.used_percent ?? '—') + '% · 周窗(10080 分钟) ' + (cx.weekly?.used_percent ?? '—') + '% · 余额 ' + esc(String(cx.credits_balance ?? '—')) : '未采集到 Codex 额度') +
        '</p></div><span class="pill">' + (cx.available ? esc(cx.plan_type || '可用') : '未采集') + '</span></div>' +
        '<div class="setting"><div><h3>agy ' + (ag.stale ? '<span class="pill note">已陈旧</span>' : '') + '</h3><p>' +
        (ag.available && Array.isArray(ag.groups) && ag.groups.length
          ? ag.groups.map(g => esc(g.name || g.id) + ': 5h ' + (g.five_hour?.used_percent ?? '—') + '% / 周 ' + (g.weekly?.used_percent ?? '—') + '%').join(' · ')
          : esc(ag.last_error || '未采集到 agy 额度')) +
        '</p></div><span class="pill">' + (ag.available ? '可用' : '未采集') + '</span></div>' +
        '</section>';
    }

    // Unpriced / Deep-linked models
    const draftMap = state.pricingDraftInputs || {};
    const unpricedKeys = new Set();
    for (const um of state.unpricedModels || []) {
      unpricedKeys.add(String(um.provider).toLowerCase() + '::' + String(um.model));
    }
    if (hl && hl.provider && hl.model) {
      unpricedKeys.add(hl.provider.toLowerCase() + '::' + hl.model);
    }
    const unpricedEntries = Array.from(unpricedKeys).map(k => {
      const [prov, ...rest] = k.split('::');
      const model = rest.join('::');
      return draftMap[k] || { provider:prov, model, input:'', cached_input:'', cache_write:'', output:'' };
    });

    html += '<section class="panel group"><h2>待补单价模型 · USD / 1M tokens</h2>' +
      '<p style="margin-bottom:10px">全部留空保持「未知」；显式填 0 才计为 $0。非负有限数字。</p>' +
      (unpricedEntries.length === 0 ? '<p class="muted">当前没有检测到缺价模型。</p>' : unpricedEntries.map(item => renderPricingRow(item, true)).join('')) +
      '</section>';

    // Configured / Seed pricing entries
    const allPricingItems = Object.values(draftMap).filter(d => !unpricedKeys.has(d.provider + '::' + d.model));
    const seedRows = [];
    for (const prov of PRICING_PROVIDERS_JS) {
      const seeds = (state.pricingDefaultProviders && state.pricingDefaultProviders[prov]) || {};
      for (const [mName, rates] of Object.entries(seeds)) {
        const k = prov + '::' + mName;
        if (!draftMap[k]) {
          seedRows.push({ provider:prov, model:mName, rates, source:'离线默认' });
        }
      }
    }

    html += '<section class="panel group"><div class="spread"><h2>pricing.json 价格表</h2><button class="outline" id="addPriceBtn">' + icon('plus') + '添加模型单价</button></div>' +
      allPricingItems.map(item => renderPricingRow(item, false)).join('') +
      seedRows.map(s =>
        '<div class="setting"><div><h3>' + esc(s.provider + ' / ' + s.model) + ' <span class="pill">' + esc(s.source) + '</span></h3>' +
        '<p class="mono">input=' + s.rates.input + ' · cached=' + s.rates.cached_input + ' · write=' + s.rates.cache_write + ' · output=' + s.rates.output + '</p></div>' +
        '<button class="outline" data-override-seed="' + esc(s.provider + '::' + s.model) + '">自定义覆盖</button></div>'
      ).join('') +
      '</section>';
    return html;
  }

  const PRICING_PROVIDERS_JS = ["claude","codex","agy"];
  function renderPricingRow(item, isUnpricedList){
    const hl = state.highlightedPrice;
    const isHl = hl && hl.provider === item.provider && hl.model === item.model;
    const isSeed = state.pricingDefaultProviders?.[item.provider]?.[item.model];
    const hasValues = [item.input, item.cached_input, item.cache_write, item.output].some(v => String(v).trim() !== "");
    const statusBadge = hasValues
      ? '<span class="pill up">用户设置</span>'
      : isSeed
        ? '<span class="pill">使用离线默认</span>'
        : '<span class="pill note">' + (isUnpricedList ? '待补单价 · 未知' : '未知') + '</span>';
    return '<div class="rosterCard ' + (isHl ? 'priceHighlight' : '') + '" data-price-key="' + esc(item.provider + '::' + item.model) + '">' +
      '<div class="spread"><div><strong>' + esc(item.provider + ' / ' + item.model) + '</strong> ' + statusBadge + '</div>' +
      '<button class="ghost" data-clear-price="' + esc(item.provider + '::' + item.model) + '">清空为未知</button></div>' +
      '<div class="grid4">' +
      [['input','输入'],['cached_input','缓存读'],['cache_write','缓存写'],['output','输出']].map(([fk, fl]) =>
        '<div class="fieldCol"><label>' + fl + '</label><input type="number" min="0" step="any" placeholder="未知" aria-label="' + esc(item.model + ' ' + fl) + '" value="' + esc(item[fk] ?? '') + '" data-price-prov="' + esc(item.provider) + '" data-price-model="' + esc(item.model) + '" data-price-field="' + fk + '"></div>'
      ).join('') +
      '</div></div>';
  }

  function renderStylePreviewSvg(styleId){
    if (styleId === "merged") {
      return '<svg class="stylePreviewSvg" viewBox="0 0 56 36" width="56" height="36" aria-hidden="true">' +
        '<rect x="3" y="3" width="23" height="9" rx="2" fill="var(--sheet)" stroke="var(--line)" stroke-width="0.9"/>' +
        '<rect x="3" y="3" width="2.8" height="9" rx="1" fill="#df865e"/>' +
        '<rect x="8" y="5.5" width="12" height="1.8" rx="0.9" fill="var(--fg)" opacity="0.72"/>' +
        '<rect x="8" y="8.8" width="8" height="1.4" rx="0.7" fill="var(--muted)" opacity="0.65"/>' +
        '<rect x="29" y="3" width="24" height="9" rx="2" fill="var(--sheet)" stroke="var(--line)" stroke-width="0.9"/>' +
        '<rect x="29" y="3" width="2.8" height="9" rx="1" fill="#669ef0"/>' +
        '<rect x="34" y="5.5" width="14" height="1.8" rx="0.9" fill="var(--fg)" opacity="0.72"/>' +
        '<rect x="34" y="8.8" width="10" height="1.4" rx="0.7" fill="var(--muted)" opacity="0.65"/>' +
        '<rect x="3" y="14.5" width="50" height="7" rx="2" fill="var(--sheet)" stroke="var(--line)" stroke-width="0.9"/>' +
        '<rect x="3" y="14.5" width="2.8" height="7" rx="1" fill="var(--mint)"/>' +
        '<rect x="8" y="17.2" width="26" height="1.8" rx="0.9" fill="var(--fg)" opacity="0.7"/>' +
        '<line x1="3" y1="25" x2="53" y2="25" stroke="var(--line)" stroke-width="0.8"/>' +
        '<rect x="5" y="27.5" width="18" height="2.4" rx="1.2" fill="#df865e" opacity="0.82"/>' +
        '<rect x="11" y="31.3" width="28" height="2.4" rx="1.2" fill="#669ef0" opacity="0.82"/>' +
        '<line x1="45" y1="25.5" x2="45" y2="34.5" stroke="var(--mint)" stroke-width="1" stroke-dasharray="1.5 1.5"/>' +
      '</svg>';
    }
    return '<svg class="stylePreviewSvg" viewBox="0 0 56 36" width="56" height="36" aria-hidden="true">' +
      '<rect x="3" y="6" width="12" height="2.2" rx="1" fill="var(--fg)" opacity="0.78"/>' +
      '<rect x="3" y="11" width="9" height="1.8" rx="0.9" fill="var(--muted)" opacity="0.65"/>' +
      '<rect x="5" y="19" width="10" height="2" rx="1" fill="var(--fg)" opacity="0.7"/>' +
      '<rect x="5" y="25" width="8" height="1.8" rx="0.9" fill="var(--muted)" opacity="0.6"/>' +
      '<line x1="18" y1="3" x2="18" y2="34" stroke="var(--line)" stroke-width="0.8"/>' +
      '<line x1="18" y1="4.5" x2="53" y2="4.5" stroke="var(--line)" stroke-width="0.8"/>' +
      '<path d="M19 15 L19 12.5 C23 12.5 24 8.5 28 8 C32 7.5 34 11.8 38 11.5 L44 10 L44 15 Z" fill="#df865e" opacity="0.34"/>' +
      '<path d="M19 12.5 C23 12.5 24 8.5 28 8 C32 7.5 34 11.8 38 11.5 L44 10" fill="none" stroke="#df865e" stroke-width="1.3"/>' +
      '<rect x="21" y="18.5" width="16" height="3.2" rx="1.4" fill="#669ef0" opacity="0.82"/>' +
      '<rect x="26" y="24.5" width="18" height="3.2" rx="1.4" fill="var(--mint)" opacity="0.82"/>' +
      '<rect x="20" y="30" width="14" height="2.4" rx="1.2" fill="var(--muted)" opacity="0.45"/>' +
      '<line x1="44" y1="3" x2="44" y2="34" stroke="var(--mint)" stroke-width="1.1"/>' +
      '<circle cx="44" cy="10" r="1.6" fill="#df865e"/>' +
      '<circle cx="44" cy="26.1" r="1.6" fill="var(--mint)"/>' +
      '<circle cx="50.5" cy="11.5" r="3.2" fill="none" stroke="var(--line)" stroke-width="1.1"/>' +
      '<path d="M50.5 8.3 A3.2 3.2 0 0 1 53.6 12" fill="none" stroke="var(--mint)" stroke-width="1.3"/>' +
    '</svg>';
  }

  function renderTerminal(){
    const nat = state.nativeSettings;
    const dv = nat.draftValues;
    const insp = nat.inspected;
    const src = nat.effectiveSources;
    const sh = nat.workspaceShadows || {};
    const isDarwin = state.platform === "darwin";
    const isWin = state.platform === "win32";
    const curHost = dv.terminalHost !== undefined ? dv.terminalHost : (insp.terminalHost.defaultValue || "vscode");
    const showIterm = isDarwin || curHost === "iterm2";
    const curPrelude = dv.terminalPrelude !== undefined ? dv.terminalPrelude : "";
    const savedPrelude = insp.terminalPrelude.globalValue ?? "";
    const rawUiStyle = dv.uiStyle ?? insp.uiStyle?.defaultValue ?? "score";
    const curUiStyle = rawUiStyle === "merged" ? "merged" : "score";
    const styleSpecs = [
      { id: "score", name: "总谱", desc: "共用时间轴、山形曲线、平级对话" },
      { id: "merged", name: "紧凑", desc: "单列紧凑布局、时间线与状态树" }
    ];
    const activeStyleSpec = styleSpecs.find((s) => s.id === curUiStyle) || styleSpecs[0];

    const sourcePill = (k) => '<span class="pill">' + esc(src[k] || '内置默认') + '</span>' +
      (sh[k] ? ' <span class="pill note">工作区覆盖: ' + esc(sh[k]) + '</span>' : '') +
      (dv[k] !== undefined ? ' <button class="ghost" data-rm-native="' + k + '">移除原生覆盖</button>' : '');

    let html = '<div class="headline"><h1>终端与提醒</h1></div>' +
      '<p>直接读写 VS Code 用户设置（lordOfAgent.*），不双写 profile.json。已有终端保持原宿主。</p>';

    html += '<section class="panel group panelOverflow"><h2>界面风格</h2>' +
      '<div class="setting"><div><h3>监视窗与侧栏风格 (uiStyle) ' + sourcePill("uiStyle") +
      ((dv.uiStyle === "classic" || (!dv.uiStyle && insp.uiStyle && insp.uiStyle.globalValue === "classic")) ? ' <span class="pill note">settings.json: fallback</span>' : '') +
      '</h3><p>立即应用于所有已打开的监视窗与侧栏，不重载窗口，保留折叠、草稿与滚动位置。</p></div>' +
      '<div class="styleDropdownWrap">' +
      '<button type="button" class="styleDropdownBtn" id="uiStyleDropdownBtn" data-native="uiStyle" data-value="' + esc(curUiStyle) + '" aria-label="界面风格" aria-haspopup="listbox" aria-expanded="false" aria-controls="uiStyleDropdownMenu">' +
      '<span class="styleDropdownMain">' + renderStylePreviewSvg(activeStyleSpec.id) +
      '<span class="styleDropdownMeta"><span class="styleDropdownName">' + esc(activeStyleSpec.name) + '</span><span class="styleDropdownDesc">' + esc(activeStyleSpec.desc) + '</span></span></span>' +
      '<svg class="styleDropdownCaret" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>' +
      '</button>' +
      '<div class="styleDropdownMenu" id="uiStyleDropdownMenu" role="listbox" aria-label="界面风格" hidden>' +
      styleSpecs.map((spec) => {
        const selected = spec.id === curUiStyle;
        return '<button type="button" role="option" class="styleOption' + (selected ? ' is-selected' : '') + '" data-style-option="' + esc(spec.id) + '" aria-selected="' + (selected ? 'true' : 'false') + '">' +
          '<span class="styleDropdownMain">' + renderStylePreviewSvg(spec.id) +
          '<span class="styleDropdownMeta"><span class="styleDropdownName">' + esc(spec.name) + '</span><span class="styleDropdownDesc">' + esc(spec.desc) + '</span></span></span>' +
          '<svg class="styleOptionCheck" viewBox="0 0 24 24" aria-hidden="true"><path d="m4 12 5 5L20 6"/></svg>' +
          '</button>';
      }).join('') +
      '</div></div></div></section>';

    html += '<section class="panel group"><h2>终端宿主与启动片段</h2>' +
      '<div class="setting"><div><h3>终端宿主</h3><p>公开版仅创建 VS Code 集成终端；历史外部终端记录仍正常展示直至自然结束。</p></div><span class="pill">VS Code 集成终端</span></div>' +
      '<div class="setting"><div><h3>启动前置命令 (terminalPrelude) ' + sourcePill("terminalPrelude") + '</h3><p>按脚本片段处理，打开页面不试运行。保存前可核对全文差异。</p></div>' +
      '<textarea aria-label="terminalPrelude" data-native-text="terminalPrelude" placeholder="例如 conda activate ...">' + esc(curPrelude) + '</textarea>' +
      (curPrelude !== savedPrelude ? '<div class="diffBox" style="width:100%">原值:\\n' + esc(savedPrelude || '(空)') + '\\n\\n新值:\\n' + esc(curPrelude || '(空)') + '</div>' : '') +
      '</div>' +
      '<div class="setting"><div><h3>快捷键引导 (skipShellOnboarding) ' + sourcePill("skipShellOnboarding") + '</h3><p>提示把 Ctrl+Alt+H / Ctrl+Alt+J 加入 terminal.integrated.commandsToSkipShell（保留原有命令）。</p></div>' +
      '<input type="checkbox" aria-label="快捷键引导" data-native-bool="skipShellOnboarding" ' + ((dv.skipShellOnboarding ?? insp.skipShellOnboarding.defaultValue) ? 'checked' : '') + '></div>' +
      '<div class="setting"><div><h3>状态目录 (stateDir) ' + sourcePill("stateDir") + '</h3><p>留空使用默认状态目录；切换不会搬迁已有历史数据。</p></div>' +
      '<input type="text" aria-label="stateDir" value="' + esc(dv.stateDir ?? '') + '" data-native-text="stateDir" placeholder="默认路径"></div>' +
      '<div class="setting"><div><h3>Python 路径 (pythonPath) ' + sourcePill("pythonPath") + '</h3><p>留空按 env → profile → 自动发现解析。</p></div>' +
      '<input type="text" aria-label="pythonPath" value="' + esc(dv.pythonPath ?? '') + '" data-native-text="pythonPath" placeholder="自动发现"></div>' +
      '</section>';

    html += '<section class="panel group"><h2>提醒设置</h2>' +
      '<div class="setting"><div><h3>任务栏闪烁 (flashTaskbar) ' + sourcePill("flashTaskbar") + '</h3><p>完成、失败、待审批或待用户时闪烁提醒。</p></div>' +
      '<input type="checkbox" aria-label="任务栏闪烁" data-native-bool="flashTaskbar" ' + ((dv.flashTaskbar ?? insp.flashTaskbar.defaultValue) ? 'checked' : '') + '></div>' +
      '<div class="setting"><div><h3>任务结束弹窗 (taskNotifications) ' + sourcePill("taskNotifications") + '</h3><p>任务完成或失败时在 VS Code 弹窗提示。</p></div>' +
      '<input type="checkbox" aria-label="任务结束弹窗" data-native-bool="taskNotifications" ' + ((dv.taskNotifications ?? insp.taskNotifications.defaultValue) ? 'checked' : '') + '></div>' +
      '<div class="setting"><div><h3>审批声音 (enableSound) ' + sourcePill("enableSound") + '</h3><p>仅在待审批提示时触发声音。</p></div>' +
      '<input type="checkbox" aria-label="审批声音" data-native-bool="enableSound" ' + ((dv.enableSound ?? insp.enableSound.defaultValue) ? 'checked' : '') + '></div>' +
      '<div class="setting"><div><h3>审批 Windows 系统通知 (enableWindowsToast) ' + sourcePill("enableWindowsToast") + '</h3><p>' + (isWin ? '仅在待审批提示时触发系统通知。' : '当前平台不支持 Windows Toast。') + '</p></div>' +
      '<input type="checkbox" aria-label="审批系统通知" data-native-bool="enableWindowsToast" ' + (!isWin ? 'disabled ' : '') + ((dv.enableWindowsToast ?? insp.enableWindowsToast.defaultValue) ? 'checked' : '') + '></div>' +
      '</section>';
    return html;
  }

  function renderDiagnostics(){
    const doc = state.doctor;
    const hDoc = state.hooksDoctor;
    const sl = state.statuslineStatus;
    const capCfg = state.draftProfile.capture || {};
    const privCfg = state.draftProfile.privacy || {};
    const retCfg = state.draftProfile.retention || {};
    const pricingCfg = state.draftProfile.pricing || {};
    const autoFetchLiteLLM = pricingCfg.autoFetchLiteLLM !== false;
    const curScope = capCfg.scope === "all" ? "all" : "managed";
    const abd = state.acceptedBuildDiag;
    const selClis = Array.isArray(state.hooksSelectedClis) ? state.hooksSelectedClis : ["claude","codex","agy"];

    let html = '<div class="headline"><h1>Hooks 与诊断</h1>' +
      '<div class="flex"><button class="outline" id="reopenChecklistBtn">重新打开首次使用检查清单</button><button class="outline" id="refreshDiagBtn">刷新诊断</button></div></div>' +
      '<p>只读健康检查、Hooks 归属管理、隐私与保留策略、Claude 状态行安装以及完整清理工具。</p>';

    // Doctor summary (R6: show even when !doc.ok, including Python >= 3.11 & per-area readiness)
    html += '<section class="panel group"><h2>环境与配置健康摘要</h2>';
    if (doc) {
      const pyDep = doc.dependencies?.python;
      const pyOk = Boolean(pyDep && pyDep.found && pyDep.compatible !== false);
      html += '<div class="setting"><div><h3>核心与扩展版本</h3><p>扩展 ' + esc(state.extensionVersion) + ' · 核心 ' + esc(doc.active_core?.version || '—') + ' (' + esc(doc.active_core?.layout || '—') + ')</p></div>' +
        '<span class="pill ' + (doc.version_mismatch ? 'note' : 'up') + '">' + (doc.version_mismatch ? '版本不一致' : '匹配') + '</span></div>' +
        '<div class="setting"><div><h3>Python 运行环境 (需 &gt;= 3.11)</h3><p class="mono">' + esc(pyDep?.path || '未检测到 Python') + (pyDep?.version ? ' · ' + esc(pyDep.version) : '') + '</p></div>' +
        '<span class="pill ' + (pyOk ? 'up' : 'stop') + '">' + (pyOk ? '就绪' : '不兼容/缺失') + '</span></div>' +
        '<div class="setting"><div><h3>配置校验</h3><p>' + esc(doc.config?.config_dir || state.configDir) + '</p></div>' +
        '<span class="pill ' + (doc.config?.valid ? 'up' : 'stop') + '">' + (doc.config?.valid ? '有效' : '存在错误') + '</span></div>';
      const readiness = doc.readiness;
      if (readiness) {
        const areas = [
          ['interactive', '交互终端'],
          ['hooks', 'Hooks 桥接'],
          ['delegation', '后台委派'],
          ['usage', '用量统计'],
        ];
        const statusLabels = {
          ready: '就绪',
          needs_attention: '需处理',
          not_installed: '未安装',
          opt_in_off: '默认关闭',
          unsupported: '不支持',
          blocked: '已阻塞',
          partial: '部分就绪',
        };
        html += areas.map(([ak, alabel]) => {
          const area = readiness[ak];
          if (!area) return '';
          const reasonsList = Array.isArray(area.reasons) && area.reasons.length > 0
            ? area.reasons
            : (Array.isArray(area.issues) && area.issues.length > 0 ? area.issues : []);
          const tone = area.ready && reasonsList.length === 0
            ? 'up'
            : (area.status === 'blocked' || area.status === 'unsupported' ? 'stop' : 'note');
          const statusTxt = statusLabels[area.status] || (area.ready ? '就绪' : '未就绪');
          const detailTxt = reasonsList.length > 0
            ? reasonsList.join('；')
            : (area.summary || (area.ready ? '检查通过' : statusTxt));
          return '<div class="setting"><div><h3>' + alabel + '</h3><p>' + esc(detailTxt) + '</p></div><span class="pill ' + tone + '">' + esc(statusTxt) + '</span></div>';
        }).join('');
      }
    } else {
      html += '<p class="muted">暂无 doctor 报告，点击「刷新诊断」获取。</p>';
    }
    html += '</section>';

    // Hooks section with R5 CLI selection + preview-required hash-bound Apply + W0.3 Adopt
    const targets = hDoc && hDoc.ok ? (hDoc.targets || []) : [];
    const anyAdoptable = Boolean(hDoc && hDoc.ok && (hDoc.adoptable || targets.some(t => t.status === "installed_unadopted")));
    const canApplyHooks = Boolean(
      state.hooksPlanPreview &&
      state.hooksPlanPreview.ok &&
      state.hooksPlanPreview.runtime_ready !== false &&
      state.hooksPlanPreview.preview_hash
    );
    html += '<section class="panel group"><div class="spread"><h2>CLI Hooks 状态</h2><div class="flex">' +
      (anyAdoptable ? '<button class="primary" id="hooksAdoptBtn">登记归属 (Adopt)</button>' : '') +
      '<button class="outline" id="hooksPlanBtn">预览计划 (Plan)</button>' +
      '<button class="outline" id="hooksApplyBtn" ' + (canApplyHooks ? '' : 'disabled title="请先点击「预览计划 (Plan)」确认差异且环境就绪后再应用"') + '>应用 Hooks</button>' +
      '<button class="outline" id="hooksRemovePreviewBtn">移除预览</button>' +
      '</div></div>' +
      '<div class="setting"><div><h3>选择要安装/更新 Hooks 的 CLI</h3><p>勾选后先点击「预览计划 (Plan)」检查差异，再应用；更改勾选需重新预览。</p></div><div class="flex">' +
      ['claude','codex','agy'].map(c =>
        '<label style="display:inline-flex;align-items:center;gap:4px;margin-right:8px"><input type="checkbox" data-hooks-cli="' + c + '" ' + (selClis.includes(c) ? 'checked' : '') + '>' + esc(c) + '</label>'
      ).join('') +
      '</div></div>';

    for (const t of targets) {
      const st = String(t.status || "missing");
      const badgeTone = st === "installed" ? "up" : st === "installed_unadopted" ? "note" : st === "error" || st === "modified" ? "stop" : "note";
      const label = st === "installed_unadopted" ? "已安装 · 未登记归属" : (t.status_label || st);
      html += '<div class="setting"><div><h3>' + esc(t.cli) + ' <span class="pill ' + badgeTone + '">' + esc(label) + '</span></h3>' +
        '<p class="mono">' + esc(t.resolved_path || t.target_path) + ' (匹配 ' + (t.matched_count ?? 0) + '/' + (t.desired_count ?? 0) + ')</p>' +
        (t.cli === 'codex' && t.trust_status === 'untrusted' ? '<p class="note">Codex Hooks 待信任：请在原生 Codex 终端执行 /hooks 完成一次确认。</p>' : '') +
        '</div>' +
        (st === "installed_unadopted" ? '<button class="outline" data-adopt-cli="' + esc(t.cli) + '">登记此项</button>' : '') +
        '</div>';
    }
    if (state.hooksPlanPreview && state.hooksPlanPreview.ok) {
      const p = state.hooksPlanPreview;
      if (p.runtime_ready === false) {
        html += '<p class="stop">运行时或 Python &gt;= 3.11 检查未通过（禁止写入任何 CLI 配置）：' + esc((p.runtime_errors || []).join('；')) + '</p>';
      }
      const diffs = (p.targets || []).filter(t => t.diff_text).map(t => t.diff_text).join('\\n');
      html += '<div class="diffBox">' + esc((p.summary_lines || []).join('\\n') + (diffs ? '\\n\\n' + diffs : '')) + '</div>';
    }
    if (state.hooksRemovePreview && state.hooksRemovePreview.ok) {
      const r = state.hooksRemovePreview;
      const diffs = (r.targets || []).filter(t => t.diff_text).map(t => t.diff_text).join('\\n');
      html += '<div class="diffBox">' + esc((r.summary_lines || []).join('\\n') + (diffs ? '\\n\\n' + diffs : '')) + '</div>' +
        '<div style="margin-top:8px"><button class="dangerBtn" id="hooksRemoveConfirmBtn">确认安全移除托管 Hooks</button></div>';
    }
    html += '</section>';

    // Claude statusLine (separate from Hooks)
    const slStat = sl && sl.ok ? sl.status : "invalid";
    const slBlocked = slStat === "foreign" || slStat === "modified" || slStat === "invalid";
    const slLabel = slStat === "installed" ? "已安装" : slStat === "foreign" ? "第三方自定义（拒绝覆盖）" : slStat === "modified" ? "已修改（拒绝覆盖）" : slStat === "not_installed" ? "未安装" : "配置无效";
    html += '<section class="panel group"><h2>Claude 状态行 (statusLine)</h2>' +
      '<div class="setting"><div><h3>当前状态 <span class="pill ' + (slStat === 'installed' ? 'up' : slBlocked ? 'stop' : '') + '">' + esc(slLabel) + '</span></h3>' +
      '<p class="mono">' + esc(sl?.resolved_settings_path || '') + '</p>' +
      (slBlocked ? '<p class="stop">检测到非受管或已修改的 statusLine，保护现有配置不被覆盖。</p>' : '') +
      '</div><div class="flex">' +
      (!slBlocked && slStat !== "installed" ? '<button class="outline" id="slInstallPreviewBtn">安装状态行</button>' : '') +
      (!slBlocked && slStat === "installed" ? '<button class="outline" id="slRemovePreviewBtn">移除状态行</button>' : '') +
      '</div></div>' +
      (state.statuslinePreview ? '<div class="diffBox">' + esc(state.statuslinePreview.diff_text || state.statuslinePreview.message || JSON.stringify(state.statuslinePreview, null, 2)) + '</div>' : '') +
      '</section>';

    // R8: Capture scope, privacy opt-ins, task log retention & cleanup
    const retentionDays = Number(retCfg.taskLogDays ?? 30);
    html += '<section class="panel group"><h2>记录范围、隐私与日志保留</h2>' +
      '<div class="setting"><div><h3>捕获范围 (capture.scope)</h3><p>managed 仅覆盖 Hub 启动或导入的会话；all 会扫描本机外部会话记录（缩小范围不会删除既有历史）。</p></div>' +
      '<select aria-label="记录范围" data-profile-scope="capture.scope">' +
      '<option value="managed" ' + (curScope === "managed" ? 'selected' : '') + '>仅受管会话 (managed)</option>' +
      '<option value="all" ' + (curScope === "all" ? 'selected' : '') + '>全部会话 (all)</option></select></div>' +
      '<div class="setting"><div><h3>允许读取账户级用量记录 (privacy.readAccountUsageFiles)</h3><p>新安装默认关闭。开启后将读取本机 Codex rollout 与账户级额度元数据以展示套餐余量。</p></div>' +
      '<input type="checkbox" aria-label="允许读取账户级用量记录" data-profile-bool="privacy.readAccountUsageFiles" ' + (privCfg.readAccountUsageFiles ? 'checked' : '') + '></div>' +
      '<div class="setting"><div><h3>允许自动执行 agy usage 探针 (privacy.autoAgyUsageProbes)</h3><p>新安装默认关闭。关闭时仅在你手动点击「刷新 agy 额度」时才执行探针。</p></div>' +
      '<input type="checkbox" aria-label="允许自动执行 agy usage 探针" data-profile-bool="privacy.autoAgyUsageProbes" ' + (privCfg.autoAgyUsageProbes ? 'checked' : '') + '></div>' +
      '<div class="setting"><div><h3>自动拉取社区模型单价表 (pricing.autoFetchLiteLLM)</h3><p>默认开启，也是 LordOfAgent 唯一的非 CLI 外部网络请求。仅在出现本地未定价且有实际用量的模型（单模型每日至多一次负缓存）或本地单价表超 30 天时异步拉取 LiteLLM 单价并原子合并；你手改的 pricing.json 始终优先。关闭后未定价模型按默认相对权重展示速率。</p></div>' +
      '<input type="checkbox" aria-label="自动拉取社区模型单价表" data-profile-bool="pricing.autoFetchLiteLLM" ' + (autoFetchLiteLLM ? 'checked' : '') + '></div>' +
      '<div class="setting"><div><h3>任务日志保留天数 (retention.taskLogDays)</h3><p>默认保留 30 天，超期已结束任务与目录可通过下方按钮按需清理（运行中任务始终受保护）。</p></div>' +
      '<div class="flex"><input type="number" min="1" max="3650" step="1" style="width:84px" aria-label="任务日志保留天数" value="' + esc(String(Number.isFinite(retentionDays) && retentionDays >= 1 ? Math.floor(retentionDays) : 30)) + '" data-profile-int="retention.taskLogDays">' +
      '<button class="outline" id="taskCleanupBtn">清理任务记录</button></div></div>' +
      (state.taskCleanupPreview && state.taskCleanupPreview.ok
        ? '<div class="diffBox">预览清理（保留最近 ' + esc(String(state.taskCleanupPreview.older_than_days)) + ' 天）：将清理 ' + esc(String(state.taskCleanupPreview.deleted_tasks ?? 0)) + ' 条任务记录、' + esc(String((state.taskCleanupPreview.deleted_dirs || []).length)) + ' 个目录（保护运行中任务 ' + esc(String(state.taskCleanupPreview.skipped_active ?? 0)) + ' 条）。</div>' +
          '<div style="margin-top:6px"><button class="dangerBtn" id="taskCleanupConfirmBtn">确认清理过期任务记录</button></div>'
        : '') +
      '<div class="setting"><div><h3>storePromptBodies / storeToolOutput / telemetry</h3><p>只读显示（默认均关闭，未接通字段不做虚假承诺）。</p></div>' +
      '<span class="pill">' + [capCfg.storePromptBodies ? 'body:开' : 'body:关', capCfg.storeToolOutput ? 'tool:开' : 'tool:关', capCfg.telemetry ? 'tel:开' : 'tel:关'].join(' · ') + '</span></div>' +
      '</section>';

    // R9 + P1-C + F8: Complete integration cleanup + separate roundtable purge + copyable PowerShell command
    html += '<section class="panel group"><div class="spread"><h2>卸载与清理所有集成</h2><div class="flex"><button class="outline" id="cleanupRoundtablesBtn">清理 Roundtable 存档…</button><button class="outline" id="cleanupIntegrationsBtn">清理所有集成…</button></div></div>' +
      '<p>盘点并按逐文件归属校验清理当前及历史 CLI Home 下的 Hooks、statusLine、技能模板、运行时版本与自有数据（常规数据清理不包含 <code>state/roundtables/</code> 与 <code>tasks/</code>；Roundtable 议程存档需单独预览确认清理）。</p>' +
      '<div class="setting"><div><h3>卸载后独立清理命令 (PowerShell)</h3><p><code>' + esc(state.standaloneCleanupCommand || '') + '</code></p></div><button class="outline" id="copyStandaloneCleanupBtn">复制命令</button></div></section>';

    // W5 Dev hotUpdate accepted build read-only status + W7 About
    html += '<section class="panel group"><h2>开发验收状态与关于</h2>' +
      '<div class="setting"><div><h3>开发热更新验收状态 (W5 只读检查)</h3><p>' + esc(abd.message) + (abd.sourcePath ? ' · <code>' + esc(abd.sourcePath) + '</code>' : '') + '</p>' +
      (state.nativeSettings.inspected.coreHubPathOverride ? '<p class="note">coreHubPath 覆盖生效：<code>' + esc(state.nativeSettings.inspected.coreHubPathOverride) + '</code></p>' : '') +
      '</div><span class="pill ' + (abd.ok ? 'up' : 'note') + '">' + esc(abd.stage) + '</span></div>' +
      '<div class="setting"><div><h3>关于 LordOfAgent</h3><p>版本 ' + esc(state.extensionVersion) + ' · ' + esc(state.licenseName) + '</p></div><span class="pill">MIT License</span></div>' +
      '</section>';

    return html;
  }

  function captureFocusState(){
    const el = document.activeElement;
    if (!el || el === document.body || $("dialog").open) return null;
    const ds = el.dataset || {};
    let sel = null;
    if (el.id) sel = "#" + el.id;
    else if (ds.cellCaller && ds.cellTarget) sel = '[data-cell-caller="' + ds.cellCaller + '"][data-cell-target="' + ds.cellTarget + '"]';
    else if (ds.act) sel = '[data-act="' + ds.act + '"]';
    else if (ds.goSec) sel = '#nav [data-go-sec="' + ds.goSec + '"]';
    else if (ds.action) sel = '[data-action="' + ds.action + '"]';
    else if (ds.entryEffect) sel = '[data-entry-effect="' + ds.entryEffect + '"]';
    else if (ds.rosterField) sel = '[data-roster-field="' + ds.rosterField + '"]';
    else if (ds.rosterCli) sel = '[data-roster-cli="' + ds.rosterCli + '"]';
    else if (ds.rosterCap) sel = '[data-roster-cap="' + ds.rosterCap + '"]';
    else if (ds.rosterDefault) sel = '[data-roster-default="' + ds.rosterDefault + '"]';
    else if (ds.rosterCliDefault) sel = '[data-roster-cli-default="' + ds.rosterCliDefault + '"]';
    else if (ds.profile) sel = '[data-profile="' + ds.profile + '"]';
    else if (ds.profilePath) sel = '[data-profile-path="' + ds.profilePath + '"]';
    else if (ds.profileBool) sel = '[data-profile-bool="' + ds.profileBool + '"]';
    else if (ds.profileScope) sel = '[data-profile-scope="' + ds.profileScope + '"]';
    else if (ds.priceField && ds.priceProv && ds.priceModel) sel = '[data-price-prov="' + ds.priceProv + '"][data-price-model="' + ds.priceModel + '"][data-price-field="' + ds.priceField + '"]';
    else if (ds.native) sel = '[data-native="' + ds.native + '"]';
    else if (ds.nativeText) sel = '[data-native-text="' + ds.nativeText + '"]';
    else if (ds.nativeBool) sel = '[data-native-bool="' + ds.nativeBool + '"]';
    if (!sel) return null;
    const caret = typeof el.selectionStart === "number" ? { start: el.selectionStart, end: el.selectionEnd } : null;
    return { sel, caret };
  }

  function render(){
    if (!state) return;
    const prevFocus = captureFocusState();
    $("nav").innerHTML = SECTIONS.map(s =>
      (s.group ? '<div class="navgroup">' + esc(s.group) + '</div>' : '') +
      '<button data-go-sec="' + s.id + '" class="' + (state.activeSection === s.id ? 'on' : '') + '" aria-label="' + esc(s.label) + '" title="' + esc(s.label) + '">' + icon(s.icon) + '<span>' + esc(s.label) + '</span></button>'
    ).join('');

    renderTopChrome();

    let body = "";
    if (state.activeSection === "permissions") body = renderPermissions();
    else if (state.activeSection === "roster") body = renderRoster();
    else if (state.activeSection === "execution") body = renderExecution();
    else if (state.activeSection === "usage") body = renderUsage();
    else if (state.activeSection === "terminal") body = renderTerminal();
    else body = renderDiagnostics();
    $("screen").innerHTML = body;

    const dirtyN = state.dirtyCount || 0;
    const valErrN = (state.validationErrors || []).length;
    $("status").innerHTML = icon(valErrN ? 'warn' : dirtyN ? 'info' : 'check') +
      '<span>' + (valErrN ? valErrN + ' 项校验错误' : dirtyN ? '有 ' + dirtyN + ' 项未保存更改' : '已保存 · 仅当前用户') + '</span>';
    $("cancel").disabled = state.busy || dirtyN === 0;
    $("save").disabled = state.busy || dirtyN === 0 || !state.configValid || valErrN > 0;

    if (prevFocus && !$("dialog").open) {
      const target = document.querySelector(prevFocus.sel);
      if (target && typeof target.focus === "function") {
        target.focus({ preventScroll: true });
        if (prevFocus.caret && typeof target.setSelectionRange === "function") {
          try { target.setSelectionRange(prevFocus.caret.start, prevFocus.caret.end); } catch (_) {}
        }
      }
    }
  }

  function closeStyleDropdown(returnFocus){
    const btn = $("uiStyleDropdownBtn");
    const menu = $("uiStyleDropdownMenu");
    if (!btn || !menu) return;
    if (!menu.hidden) {
      menu.hidden = true;
      btn.setAttribute("aria-expanded", "false");
      if (returnFocus) btn.focus();
    }
  }

  document.addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!e.target.closest(".styleDropdownWrap")) {
      closeStyleDropdown(false);
    }
    if (!btn || btn.disabled) return;
    if (btn.id === "uiStyleDropdownBtn") {
      const menu = $("uiStyleDropdownMenu");
      if (!menu) return;
      const opening = menu.hidden;
      menu.hidden = !opening;
      btn.setAttribute("aria-expanded", opening ? "true" : "false");
      if (opening) {
        const selOpt = menu.querySelector('.styleOption.is-selected') || menu.querySelector('.styleOption');
        if (selOpt) selOpt.focus();
      }
      return;
    }
    if (btn.dataset && btn.dataset.styleOption) {
      const picked = btn.dataset.styleOption === "merged" ? "merged" : "score";
      closeStyleDropdown(true);
      post({ type:"setNativeSetting", key:"uiStyle", value: picked });
      return;
    }
    const { goSec, act, cellCaller, cellTarget, simEntry, risk, jumpPolicyEntry, delRoster, clearPrice, overrideSeed, rmNative, adoptCli, cmd } = btn.dataset;

    if (goSec) { post({ type:"setSection", section: goSec }); window.scrollTo(0, 0); return; }
    if (act) { post({ type:"setAction", action: act }); return; }
    if (cellCaller && cellTarget) { post({ type:"selectCell", caller: cellCaller, target: cellTarget }); return; }
    if (simEntry) { post({ type:"selectTargetEntry", targetEntry: simEntry }); return; }
    if (cmd === "dismissBanner") { state.bannerMessage = null; render(); return; }
    if (cmd === "checklistDismiss") { post({ type:"checklistDismiss" }); return; }
    if (cmd === "checklistToggle") { post({ type:"checklistToggle" }); return; }
    if (btn.id === "reopenChecklistBtn") { post({ type:"checklistReopen" }); window.scrollTo(0,0); return; }
    if (btn.id === "refreshUsageBtn") { post({ type:"refreshUsage", refreshAgy: false }); return; }
    if (btn.id === "refreshAgyUsageBtn") { post({ type:"refreshUsage", refreshAgy: true }); return; }
    if (btn.id === "refreshDiagBtn") { post({ type:"refreshDiagnostics" }); return; }
    if (btn.id === "hooksPlanBtn") { post({ type:"hooksPlan" }); return; }
    if (btn.id === "hooksRemovePreviewBtn") { post({ type:"hooksRemovePreview" }); return; }
    if (btn.id === "hooksRemoveConfirmBtn") {
      openDialog({ title:"确认移除托管 Hooks？", message:"仅移除未修改的托管条目，写入前会自动备份并保留第三方条目。", confirmLabel:"确认移除", guard:true, onConfirm: () => post({ type:"hooksRemoveApply" }) });
      return;
    }
    if (btn.id === "hooksApplyBtn") {
      if (btn.disabled) return;
      openDialog({ title:"确认应用托管 Hooks？", message:"将按当前预览差异写入所选 CLI 的 Hooks 配置（自动备份且保留第三方条目）。", confirmLabel:"确认应用", onConfirm: () => post({ type:"hooksApply" }) });
      return;
    }
    if (btn.id === "taskCleanupBtn") { post({ type:"taskCleanupPreview" }); return; }
    if (btn.id === "taskCleanupConfirmBtn") {
      openDialog({ title:"确认清理过期任务记录？", message:"将删除超过保留天数的已结束任务与日志目录，运行中任务始终受保护。", confirmLabel:"确认清理", guard:true, onConfirm: () => post({ type:"taskCleanupApply" }) });
      return;
    }
    if (btn.id === "cleanupIntegrationsBtn") { post({ type:"openCleanupIntegrations" }); return; }
    if (btn.id === "cleanupRoundtablesBtn") { post({ type:"openCleanupRoundtables" }); return; }
    if (btn.id === "copyStandaloneCleanupBtn") { post({ type:"copyStandaloneCleanupCmd" }); return; }
    if (btn.id === "hooksAdoptBtn" || adoptCli) {
      openDialog({
        title:"登记已有 Hooks 归属 (Adopt)？",
        message:"仅在本地配置目录写入 hooks-install.json 归属清单，不会修改任何 CLI 钩子文件。",
        confirmLabel:"确认登记",
        onConfirm: () => post({ type:"hooksAdopt", cli: adoptCli || undefined, apply: true })
      });
      return;
    }
    if (btn.id === "slInstallPreviewBtn") {
      post({ type:"statuslinePreview", cmd:"install" });
      openDialog({ title:"安装 Claude 状态行？", message:"将在 Claude settings.json 写入 statusLine relay（自动备份，不覆盖第三方状态行）。", confirmLabel:"确认安装", onConfirm: () => post({ type:"statuslineApply", cmd:"install" }) });
      return;
    }
    if (btn.id === "slRemovePreviewBtn") {
      post({ type:"statuslinePreview", cmd:"remove" });
      openDialog({ title:"移除 Claude 状态行？", message:"将移除由 LordOfAgent 安装的 statusLine 并备份原配置。", confirmLabel:"确认移除", onConfirm: () => post({ type:"statuslineApply", cmd:"remove" }) });
      return;
    }
    if (btn.id === "resetCellBtn") { post({ type:"resetCell" }); return; }
    if (btn.id === "resetAllBtn") {
      lastTriggerSelector = "#resetAllBtn";
      const p = state.resetAllPreview || { changes:[], removedOverrides:[], humanClaudeStageTightens:false };
      const body = '<p>将三个操作页恢复为发行默认值，并移除所有名单例外。只进入草稿，其他设置保持不变。</p>' +
        (p.humanClaudeStageTightens ? '<p class="stop" style="margin-top:8px">注意：当前配置允许「我本人 → Claude 暂存附件」，恢复默认后将收紧为仅可手动复制。</p>' : '') +
        '<div class="reviewLines">' +
        (p.changes.map(l => '<div>' + esc(l) + '</div>').join('') || '<div class="muted">基础矩阵已是默认值</div>') +
        (p.removedOverrides.length ? '<div class="reviewCat">将移除的名单例外</div>' + p.removedOverrides.map(l => '<div>' + esc(l) + '</div>').join('') : '') +
        '</div>';
      openDialog({ title:"恢复发行版交接权限？", html: body, confirmLabel:"恢复到草稿", onConfirm: () => post({ type:"resetAllPolicy" }) });
      return;
    }
    if (risk) {
      lastTriggerSelector = '[data-risk="' + risk + '"]';
      const execCfg = state.draftProfile.execution || {};
      const map = {
        codexWorkerSandbox: { path:["execution","codex","worker","sandbox"], cur: execCfg.codex?.worker?.sandbox, safe:"workspace-write", danger:"danger-full-access", title:"允许 Codex Worker 完全访问？", cli:"codex" },
        codexCmdSandbox: { path:["execution","codex","commander","sandbox"], cur: execCfg.codex?.commander?.sandbox, safe:"workspace-write", danger:"danger-full-access", title:"允许 Codex Commander 完全访问？", cli:"codex" },
        agyWorkerSkip: { path:["execution","agy","worker","skipPermissions"], cur: Boolean(execCfg.agy?.worker?.skipPermissions), safe:false, danger:true, title:"允许 agy Worker 跳过权限检查？", cli:"agy" },
        agyCmdSkip: { path:["execution","agy","commander","skipPermissions"], cur: Boolean(execCfg.agy?.commander?.skipPermissions), safe:false, danger:true, title:"允许 agy Commander 跳过权限检查？", cli:"agy" }
      };
      const spec = map[risk];
      if (!spec) return;
      if (spec.cur === spec.danger) {
        post({ type:"setProfileField", path: spec.path, value: spec.safe });
        return;
      }
      const rawAllowed = (state.allowedLaunchersByCli && state.allowedLaunchersByCli[spec.cli]) || [];
      const allowedCallers = rawAllowed.map(c => CALLER_LABELS[c] || c);
      openDialog({
        title: spec.title,
        html: '<p>旧值：<code>' + esc(String(spec.cur)) + '</code> → 新值：<code>' + esc(String(spec.danger)) + '</code>\\n受影响发起方：' + esc(allowedCallers.join('、') || '无') + '\\n确认后仅进入草稿，仍需底部保存时再次核对。</p>',
        confirmLabel:"加入草稿",
        guard:true,
        onConfirm: () => post({ type:"setProfileField", path: spec.path, value: spec.danger })
      });
      return;
    }
    if (jumpPolicyEntry) { post({ type:"selectTargetEntry", targetEntry: jumpPolicyEntry }); post({ type:"setSection", section:"permissions" }); return; }
    if (delRoster) {
      const refs = (state.draftPolicy.rules || []).filter(r => r.targetEntry === delRoster).length;
      const defRefs = Object.entries(state.draftRoster.defaults || {}).filter(([,v]) => v === delRoster).map(([k]) => k);
      openDialog({
        title: "删除名单条目 " + delRoster + "？",
        message: "将一并移除 " + refs + " 条关联的名单例外规则" + (defRefs.length ? "，并将默认角色 " + defRefs.join("、") + " 改回其余条目" : "") + "。确认后仅修改草稿。",
        confirmLabel: "删除到草稿",
        guard: refs > 0 || defRefs.length > 0,
        onConfirm: () => post({ type:"deleteRosterEntry", canonical: delRoster })
      });
      return;
    }
    if (btn.id === "addRosterBtn") {
      openDialog({
        title:"新增名单目标",
        html:'<div class="fieldCol"><label>固定标识 (小写字母/数字/下划线)</label><input type="text" id="newRosterId" placeholder="custom_codex"></div>' +
             '<div class="fieldCol" style="margin-top:8px"><label>显示名称</label><input type="text" id="newRosterLabel" placeholder="代码助手"></div>' +
             '<div class="fieldCol" style="margin-top:8px"><label>所属 CLI</label><select id="newRosterCli"><option value="codex">Codex</option><option value="agy">agy</option><option value="claude">Claude</option></select></div>',
        confirmLabel:"添加到草稿",
        onConfirm: () => post({ type:"addRosterEntry", canonical:$("newRosterId").value, label:$("newRosterLabel").value, cli:$("newRosterCli").value })
      });
      return;
    }
    if (btn.id === "addPriceBtn") {
      openDialog({
        title:"添加模型单价",
        html:'<div class="fieldCol"><label>提供方</label><select id="newPriceProv"><option value="codex">codex</option><option value="agy">agy</option><option value="claude">claude</option></select></div>' +
             '<div class="fieldCol" style="margin-top:8px"><label>模型名</label><input type="text" id="newPriceModel" placeholder="model-name"></div>',
        confirmLabel:"添加行",
        onConfirm: () => post({ type:"setPricingInput", provider:$("newPriceProv").value, model:$("newPriceModel").value, input:"0", cached_input:"0", cache_write:"0", output:"0" })
      });
      return;
    }
    if (clearPrice) {
      const [prov, ...rest] = clearPrice.split("::");
      post({ type:"clearPricingModel", provider: prov, model: rest.join("::") });
      return;
    }
    if (overrideSeed) {
      const [prov, ...rest] = overrideSeed.split("::");
      const mName = rest.join("::");
      const r = state.pricingDefaultProviders?.[prov]?.[mName];
      if (r) post({ type:"setPricingInput", provider: prov, model: mName, input:String(r.input), cached_input:String(r.cached_input), cache_write:String(r.cache_write), output:String(r.output) });
      return;
    }
    if (rmNative) { post({ type:"removeNativeOverride", key: rmNative }); return; }
    if (btn.id === "cancel") { post({ type:"discardChanges" }); return; }
    if (btn.id === "save") {
      lastTriggerSelector = "#save";
      const catNames = { newly_allowed:"新增允许", tightened:"收紧 / 移除访问", remaining_block:"仍受能力限制", high_risk:"高风险变更", roster:"名单变更", pricing:"单价变更", profile:"配置变更", native:"原生 VS Code 设置" };
      const groups = {};
      for (const it of state.reviewItems || []) { (groups[it.category] ||= []).push(it); }
      const reviewHtml = '<p>请核对以下变更后确认保存（不会自动启动任何模型会话）：</p><div class="reviewLines">' +
        Object.entries(groups).map(([cat, arr]) =>
          '<div class="reviewCat">' + esc(catNames[cat] || cat) + '</div>' +
          arr.map(x => '<div>' + esc(x.label) + ' · <span class="muted">' + esc(x.detail) + '</span></div>').join('')
        ).join('') + '</div>';
      openDialog({ title:"检查并保存更改", html: reviewHtml, confirmLabel:"确认保存", onConfirm: () => post({ type:"saveChanges" }) });
      return;
    }
  });

  document.addEventListener("change", (e) => {
    const el = e.target;
    const ds = el.dataset || {};
    if (ds.action === "baseEffect") { post({ type:"setBaseCellEffect", effect: el.value }); return; }
    if (ds.action === "resumeScope") {
      if (el.value === "any") {
        openDialog({ title:"扩大恢复范围？", message:"恢复范围将扩大到当前任务树之外的历史对话，单写者检查仍然保留。", confirmLabel:"加入草稿", guard:true, onConfirm: () => post({ type:"setCellConstraints", resumeScope:"any" }) });
        render();
        return;
      }
      post({ type:"setCellConstraints", resumeScope: el.value });
      return;
    }
    if (ds.action === "autoHandover") {
      if (el.value === "true") {
        openDialog({ title:"允许空闲终端让出？", message:"后台续用可能关闭空闲交互终端，忙碌与归属不明终端仍受保护。", confirmLabel:"加入草稿", guard:true, onConfirm: () => post({ type:"setCellConstraints", autoHandover:"true" }) });
        render();
        return;
      }
      post({ type:"setCellConstraints", autoHandover: el.value });
      return;
    }
    if (ds.entryEffect) { post({ type:"setTargetEntryEffect", targetEntry: ds.entryEffect, effect: el.value }); return; }
    if (ds.rosterField) {
      const idx = ds.rosterField.indexOf(".");
      const canon = ds.rosterField.slice(0, idx);
      const fld = ds.rosterField.slice(idx + 1);
      post({ type:"updateRosterEntry", canonical: canon, patch: { [fld]: el.value } });
      return;
    }
    if (ds.rosterCli) {
      const canon = ds.rosterCli;
      const newCli = el.value;
      const refs = (state.draftPolicy.rules || []).filter(r => r.targetEntry === canon).length;
      if (refs > 0) {
        openDialog({ title:"更改所属 CLI？", message:"更改所属 CLI 将清理 " + refs + " 条绑定到此名单的权限例外。", confirmLabel:"确认更改", guard:true, onConfirm: () => post({ type:"updateRosterEntry", canonical: canon, patch: { cli: newCli } }) });
        render();
        return;
      }
      post({ type:"updateRosterEntry", canonical: canon, patch: { cli: newCli } });
      return;
    }
    if (ds.rosterCap) {
      const canon = ds.rosterCap;
      const ent = state.draftRoster.targets?.[canon];
      if (ent && ent.cli === "claude" && el.value === "launch") {
        openDialog({ title:"Claude 不支持后台直接启动", message:"当前执行器仅支持给 Claude 留便条，解除限制仍无法后台启动 Claude 任务。", confirmLabel:"仍加入草稿", guard:true, onConfirm: () => post({ type:"updateRosterEntry", canonical: canon, patch: { capability: "launch" } }) });
        render();
        return;
      }
      post({ type:"updateRosterEntry", canonical: canon, patch: { capability: el.value } });
      return;
    }
    if (ds.rosterDefault) { post({ type:"setRosterDefault", role: ds.rosterDefault, targetId: el.value }); return; }
    if (ds.rosterCliDefault) {
      const [cliName, role] = ds.rosterCliDefault.split(".");
      if (cliName && role) {
        post({ type:"setRosterDefault", cli: cliName, role, targetId: el.value });
      }
      return;
    }
    if (ds.profile) {
      if (ds.profile === "taskDirMode" && el.value === "cwd_tmp") {
        openDialog({ title:"使用工作区临时目录？", message:"任务产物将写入工作区内的 .tmp/loa_tasks，请注意勿提交到 git。", confirmLabel:"加入草稿", guard:true, onConfirm: () => post({ type:"setProfileField", path:["taskDirMode"], value:"cwd_tmp" }) });
        render();
        return;
      }
      post({ type:"setProfileField", field: ds.profile, value: el.value });
      return;
    }
    if (ds.profilePath) {
      const pathParts = ds.profilePath.split(".");
      const val = el.value.trim() || null;
      if (val && ["python","node","codex","agy","claude"].includes(pathParts[1])) {
        openDialog({ title:"设置自定义可执行路径？", message:"路径：" + val + "\\n打开设置不会执行该文件；确认后将在后台调用时使用。", confirmLabel:"加入草稿", guard:true, onConfirm: () => post({ type:"setProfileField", path: pathParts, value: val }) });
        render();
        return;
      }
      post({ type:"setProfileField", path: pathParts, value: val });
      return;
    }
    if (ds.hooksCli) {
      const checked = Array.from(document.querySelectorAll('input[data-hooks-cli]:checked')).map(n => n.dataset.hooksCli);
      post({ type:"setHooksSelectedClis", clis: checked });
      return;
    }
    if (ds.profileInt) {
      const parsed = Math.max(1, Math.min(3650, Math.floor(Number(el.value) || 30)));
      post({ type:"setProfileField", field: ds.profileInt, value: parsed });
      return;
    }
    if (ds.profileBool) {
      const fld = ds.profileBool;
      if (el.checked && fld === "handover.autoYieldIdleTerminal") {
        openDialog({ title:"开启全局空闲让出？", message:"后台续用未覆盖时将允许请求空闲交互终端让出（忙碌写者仍受保护）。", confirmLabel:"加入草稿", guard:true, onConfirm: () => post({ type:"setProfileField", field: fld, value: true }) });
        render();
        return;
      }
      post({ type:"setProfileField", field: fld, value: Boolean(el.checked) });
      return;
    }
    if (ds.profileScope) {
      if (el.value === "all") {
        openDialog({ title:"扩大记录范围到全部会话？", message:"后续统计与发现将包含非 Hub 启动的外部 CLI 会话；再切回 managed 不会删除已存在的历史记录。", confirmLabel:"加入草稿", guard:true, onConfirm: () => post({ type:"setProfileField", field:"capture.scope", value:"all" }) });
        render();
        return;
      }
      post({ type:"setProfileField", field:"capture.scope", value:"managed" });
      return;
    }
    if (ds.priceField) {
      post({ type:"setPricingInput", provider: ds.priceProv, model: ds.priceModel, [ds.priceField]: el.value });
      return;
    }
    if (ds.native) { post({ type:"setNativeSetting", key: ds.native, value: el.value }); return; }
    if (ds.nativeText) { post({ type:"setNativeSetting", key: ds.nativeText, value: el.value }); return; }
    if (ds.nativeBool) { post({ type:"setNativeSetting", key: ds.nativeBool, value: Boolean(el.checked) }); return; }
  });

  document.addEventListener("input", (e) => {
    const el = e.target;
    if (el.dataset?.action === "rosterSearch") {
      // Audit §16: Filter roster rows locally in DOM to preserve input focus & IME composition.
      const q = String(el.value || "").trim().toLowerCase();
      state.rosterSearch = el.value;
      document.querySelectorAll('.targetRow[data-roster-filter]').forEach((row) => {
        const hay = row.getAttribute('data-roster-filter') || '';
        row.style.display = (!q || hay.includes(q)) ? '' : 'none';
      });
    }
  });

  document.addEventListener("keydown", (e) => {
    const active = document.activeElement;
    if (!active || !active.dataset) return;
    if (active.id === "uiStyleDropdownBtn") {
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
        const menu = $("uiStyleDropdownMenu");
        if (menu && menu.hidden) {
          e.preventDefault();
          menu.hidden = false;
          active.setAttribute("aria-expanded", "true");
          const opts = Array.from(menu.querySelectorAll(".styleOption"));
          const target = e.key === "ArrowUp" ? opts[opts.length - 1] : (menu.querySelector(".styleOption.is-selected") || opts[0]);
          if (target) target.focus();
          return;
        }
      } else if (e.key === "Escape") {
        closeStyleDropdown(false);
        return;
      }
    }
    if (active.dataset.styleOption) {
      const menu = $("uiStyleDropdownMenu");
      const opts = menu ? Array.from(menu.querySelectorAll(".styleOption")) : [];
      const idx = opts.indexOf(active);
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (opts.length) opts[(idx + 1) % opts.length].focus();
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        if (opts.length) opts[(idx - 1 + opts.length) % opts.length].focus();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeStyleDropdown(true);
        return;
      }
    }
    if (active.dataset.cellCaller && active.dataset.cellTarget) {
      const ci = CALLERS.indexOf(active.dataset.cellCaller);
      const ti = TARGETS.indexOf(active.dataset.cellTarget);
      let nextCi = ci, nextTi = ti;
      if (e.key === "ArrowRight") nextTi = Math.min(TARGETS.length - 1, ti + 1);
      else if (e.key === "ArrowLeft") nextTi = Math.max(0, ti - 1);
      else if (e.key === "ArrowDown") nextCi = Math.min(3, ci + 1);
      else if (e.key === "ArrowUp") nextCi = Math.max(0, ci - 1);
      else return;
      e.preventDefault();
      const targetBtn = document.querySelector('[data-cell-caller="' + CALLERS[nextCi] + '"][data-cell-target="' + TARGETS[nextTi] + '"]');
      if (targetBtn) {
        targetBtn.focus();
        post({ type:"selectCell", caller: CALLERS[nextCi], target: TARGETS[nextTi] });
      }
    }
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "state" && msg.payload) {
      state = msg.payload;
      render();
    }
  });

  render();
  post({ type:"ready" });
})();
</script>
</body>
</html>`;
  }

  public dispose(): void {
    this.disposed = true;
    this.disposePanelWatchers();
    if (this.panel) {
      try {
        this.panel.dispose();
      } catch {
        // Ignore.
      }
      this.panel = null;
    }
  }
}
