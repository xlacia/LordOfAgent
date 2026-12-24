import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { AttachFlowController } from "./attachFlow";
import {
  evaluateCoreCompatibility,
  findAcceptedUpgradableBuild,
  HotUpdateController,
  RuntimePointerWatcher,
} from "./hotUpdate";
import {
  HubClient,
  resolveCoreHubPath,
  resolvePythonPathDetailed,
  resolveStateDir,
  StateWatcher,
} from "./hubClient";
import { NotificationManager } from "./notifications";
import {
  MonitorLayoutMetrics,
  MonitorPanelManager,
  readTaskLastWriteMs,
} from "./monitorPanel";
import { OpenPreviewOptions, PreviewPanelManager } from "./previewPanel";
import { clearCodexNoDaemonProbeCache } from "./platform/base";
import {
  LOA_READONLY_SCHEME,
  LoaReadOnlyContentProvider,
} from "./readonlyViewer";
import { SettingsPanelManager } from "./settingsPanel";
import { SidebarLayoutMetrics, SidebarProvider } from "./sidebarProvider";
import { evaluateSkipShellConfig } from "./skipShell";
import {
  TerminalManager,
  tryAcquireMaintenanceLease,
} from "./terminalManager";
import {
  BatchRecord,
  CleanupCategory,
  CliKind,
  CoreCompatibilityStatus,
  FlashWindowResult,
  HubState,
  SettingsDeepLink,
} from "./types";
import { UiAuthServer } from "./uiAuthServer";
import {
  initUiStyleStore,
  resolveConfiguredUiStyle,
  ScoreWindowHours,
  UiStyle,
} from "./uiStyle";
import { TaskUnreadStore } from "./unreadStore";
import {
  buildEffectiveWorksView,
  findCardForMember,
  formatCoreRestartWarningMessage,
  isTaskOrphanSession,
  reconcileTargetKey,
  resolveSessionDisplayLabel,
} from "./viewModel";

export async function confirmNewRoundFollowUpModal(
  confirmFn?: () => Promise<boolean>
): Promise<boolean> {
  if (confirmFn) {
    return Boolean(await confirmFn());
  }
  const picked = await vscode.window.showInformationMessage(
    "当前没有执行中的轮次，要作为新一轮追问吗？（会启动执行并消耗额度）",
    { modal: true },
    "作为新一轮追问"
  );
  return picked === "作为新一轮追问";
}

export interface UnifiedSendResult {
  ok: boolean;
  mode?: "task_message" | "follow_up";
  cancelled?: boolean;
  message?: string;
  result?: unknown;
}

export async function sendToTaskUnified(
  hubClient: Pick<HubClient, "readSnapshot" | "taskMessage" | "taskFollowUp"> & {
    followUpTask?: HubClient["followUpTask"];
  },
  taskOrWorkId: string,
  text: string,
  opts?: {
    confirmNewRound?: () => Promise<boolean>;
    onAfterSend?: () => Promise<void> | void;
  }
): Promise<UnifiedSendResult> {
  const cleanId = String(taskOrWorkId ?? "").trim();
  const trimmed = String(text ?? "").trim();
  if (!cleanId) {
    return { ok: false, message: "缺少目标工作或任务 ID" };
  }
  if (!trimmed) {
    return { ok: false, message: "消息不能为空" };
  }
  if (text.length > 4000) {
    return {
      ok: false,
      message: `消息长度不能超过 4000 字（当前 ${text.length} 字）`,
    };
  }

  let snap: HubState;
  try {
    snap = hubClient.readSnapshot().state;
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }

  const eff = buildEffectiveWorksView(snap);
  const work =
    eff.worksById.get(cleanId) ??
    (eff.roundToWorkId.has(cleanId)
      ? eff.worksById.get(eff.roundToWorkId.get(cleanId)!)
      : undefined);

  const rawTask = snap.tasks?.[cleanId];
  const execRoundId = work
    ? work.hasExecutingRound
      ? work.executingRoundId
      : null
    : rawTask &&
      (rawTask.status === "running" ||
        rawTask.status === "waiting_approval" ||
        rawTask.status === "waiting_user")
    ? rawTask.task_id
    : null;

  if (execRoundId) {
    try {
      const res = await hubClient.taskMessage(execRoundId, { text });
      if (res && res.ok) {
        await opts?.onAfterSend?.();
        return { ok: true, mode: "task_message", result: res };
      }
      const errCode =
        res && "error" in res && typeof res.error === "string" ? res.error : "";
      if (
        errCode !== "no_executing_round" &&
        errCode !== "round_not_executing" &&
        errCode !== "task_not_active"
      ) {
        return {
          ok: false,
          message:
            (res &&
              "message" in res &&
              typeof res.message === "string" &&
              res.message) ||
            errCode ||
            "发送消息失败",
          result: res,
        };
      }
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const confirmed = await confirmNewRoundFollowUpModal(opts?.confirmNewRound);
  if (!confirmed) {
    return {
      ok: false,
      cancelled: true,
      message: "已取消作为新一轮追问",
    };
  }

  try {
    const fuTarget = work ? work.workId : cleanId;
    const fuFn =
      typeof hubClient.followUpTask === "function"
        ? hubClient.followUpTask.bind(hubClient)
        : hubClient.taskFollowUp.bind(hubClient);
    const fuRes = await fuFn(fuTarget, {
      briefText: text,
      requestedBy: "user",
    });
    if (fuRes && fuRes.ok) {
      await opts?.onAfterSend?.();
      return { ok: true, mode: "follow_up", result: fuRes };
    }
    return {
      ok: false,
      message:
        (fuRes &&
          "message" in fuRes &&
          typeof fuRes.message === "string" &&
          fuRes.message) ||
        (fuRes && "error" in fuRes && typeof fuRes.error === "string" && fuRes.error) ||
        "启动新一轮追问失败",
      result: fuRes,
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export function parseSemverTuple(raw: string | null | undefined): [number, number, number] | null {
  const s = String(raw ?? "").trim();
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(s);
  if (!m) {
    return null;
  }
  return [
    Number.parseInt(m[1], 10),
    Number.parseInt(m[2], 10),
    Number.parseInt(m[3], 10),
  ];
}

export function compareSemverStrings(
  a: string | null | undefined,
  b: string | null | undefined
): number {
  const ta = parseSemverTuple(a);
  const tb = parseSemverTuple(b);
  if (!ta || !tb) {
    return 0;
  }
  for (let i = 0; i < 3; i += 1) {
    if (ta[i] !== tb[i]) {
      return ta[i] - tb[i];
    }
  }
  return 0;
}

export interface AutoDeployRuntimeOutcome {
  action:
    | "skipped_override"
    | "skipped_no_bundle"
    | "skipped_newer"
    | "up_to_date"
    | "deployed"
    | "deferred"
    | "skipped_downgrade"
    | "error";
  message?: string;
  activeTaskIds?: string[];
  deployedVersion?: string | null;
  bundledVersion?: string | null;
}

export async function maybeAutoDeployBundledRuntime(opts: {
  extensionPath: string;
  hubClient: Pick<
    HubClient,
    "getDeployedRuntimeDir" | "deployRuntimeApplyFromSource"
  >;
  hasExplicitCoreHubOverride?: boolean;
  onDeployed?: () => void;
  onDeferred?: (activeTaskIds: string[]) => void;
}): Promise<AutoDeployRuntimeOutcome> {
  if (opts.hasExplicitCoreHubOverride) {
    return { action: "skipped_override" };
  }
  if (process.env.LORDOFAGENT_SKIP_AUTO_DEPLOY_RUNTIME === "1") {
    return { action: "skipped_override" };
  }
  if (
    process.env.LORDOFAGENT_TEST_MODE === "1" &&
    !(process.env.LORDOFAGENT_RUNTIME_DIR ?? "").trim()
  ) {
    // Never auto-deploy into the live OS runtime directory during isolated unit tests.
    return { action: "skipped_override" };
  }
  const bundledRuntimeDir = path.join(opts.extensionPath, "runtime");
  const bundledManifestPath = path.join(bundledRuntimeDir, "manifest.json");
  if (!fs.existsSync(bundledManifestPath)) {
    return { action: "skipped_no_bundle" };
  }

  let bundledVer = "";
  let bundledTreeSha = "";
  try {
    const manifest = JSON.parse(
      fs.readFileSync(bundledManifestPath, "utf8")
    ) as { core_version?: unknown; tree_sha256?: unknown };
    bundledVer =
      typeof manifest.core_version === "string"
        ? manifest.core_version.trim()
        : "";
    bundledTreeSha =
      typeof manifest.tree_sha256 === "string"
        ? manifest.tree_sha256.trim()
        : "";
  } catch (err) {
    return {
      action: "error",
      message: err instanceof Error ? err.message : String(err),
    };
  }

  const deployedDir = opts.hubClient.getDeployedRuntimeDir();
  const pointerPath = path.join(deployedDir, "current.json");
  const hubShimPath = path.join(deployedDir, "core", "hub.py");
  if (fs.existsSync(pointerPath) && fs.existsSync(hubShimPath)) {
    try {
      const pointer = JSON.parse(fs.readFileSync(pointerPath, "utf8")) as {
        version_id?: unknown;
        core_version?: unknown;
        tree_sha256?: unknown;
      };
      const vid =
        typeof pointer.version_id === "string" ? pointer.version_id.trim() : "";
      const deployedVer =
        typeof pointer.core_version === "string"
          ? pointer.core_version.trim()
          : "";
      const deployedTreeSha =
        typeof pointer.tree_sha256 === "string"
          ? pointer.tree_sha256.trim()
          : "";
      const committedMarker = vid
        ? path.join(deployedDir, "versions", vid, ".committed")
        : "";
      const isCommitted = Boolean(
        committedMarker && fs.existsSync(committedMarker)
      );
      if (isCommitted && deployedVer && bundledVer) {
        const cmp = compareSemverStrings(bundledVer, deployedVer);
        if (cmp < 0) {
          return {
            action: "skipped_newer",
            bundledVersion: bundledVer,
            deployedVersion: deployedVer,
          };
        }
        if (cmp === 0 && bundledTreeSha && deployedTreeSha === bundledTreeSha) {
          return {
            action: "up_to_date",
            bundledVersion: bundledVer,
            deployedVersion: deployedVer,
          };
        }
      }
    } catch {
      // Corrupt pointer: proceed with safe deploy.
    }
  }

  try {
    const res = await opts.hubClient.deployRuntimeApplyFromSource(
      bundledRuntimeDir,
      {
        destDir: deployedDir,
        noDowngrade: true,
        deferIfRunning: true,
      }
    );
    if (!res.ok) {
      return {
        action: "error",
        message: res.message || "auto-deploy bundled runtime failed",
        bundledVersion: bundledVer,
      };
    }
    if (res.deferred) {
      const activeIds = Array.isArray(res.active_task_ids)
        ? res.active_task_ids
        : [];
      opts.onDeferred?.(activeIds);
      return {
        action: "deferred",
        activeTaskIds: activeIds,
        bundledVersion: bundledVer,
      };
    }
    if (res.skipped_downgrade) {
      return {
        action: "skipped_downgrade",
        bundledVersion: bundledVer,
      };
    }
    opts.onDeployed?.();
    return {
      action: "deployed",
      bundledVersion: bundledVer,
      deployedVersion: res.core_version ?? bundledVer,
    };
  } catch (err) {
    return {
      action: "error",
      message: err instanceof Error ? err.message : String(err),
      bundledVersion: bundledVer,
    };
  }
}

export interface LordOfAgentExtensionApi {
  getHubClient(): HubClient;
  getExtensionVersion(): string;
  getCoreCompatibility(): CoreCompatibilityStatus | null;
  checkCoreCompatibility(): Promise<CoreCompatibilityStatus | null>;
  awaitInitialRuntimeDeploy(): Promise<AutoDeployRuntimeOutcome | null>;
  runPeriodicCheck(): Promise<void>;
  refreshNow(options?: {
    allowPopups?: boolean;
    activeTargetKey?: string | null;
  }): Promise<void>;
  setPopupsEnabled(enabled: boolean): void;
  getSidebarViewModel(): ReturnType<SidebarProvider["getLastViewModel"]>;
  measureSidebarLayout(timeoutMs?: number): Promise<SidebarLayoutMetrics | null>;
  isSidebarVisible(): boolean;
  openSidebar(): Promise<void>;
  sidebarProvider: SidebarProvider;
  monitorPanel: MonitorPanelManager;
  settingsPanel: SettingsPanelManager;
  attachFlow: AttachFlowController;
  previewManager: PreviewPanelManager;
  notificationManager: NotificationManager;
  terminalManager: TerminalManager;
  openMonitor(): Promise<{
    opened: boolean;
    reused: boolean;
    movedToNewWindow: boolean;
  }>;
  openSettings(deepLink?: SettingsDeepLink): Promise<void>;
  getMonitorViewModel(): ReturnType<MonitorPanelManager["getLastViewModel"]>;
  measureMonitorLayout(timeoutMs?: number): Promise<MonitorLayoutMetrics | null>;
  getLastFlashResults(): FlashWindowResult[];
  openPreview(opts: OpenPreviewOptions): Promise<void>;
}

export function readConfig(
  context: Pick<vscode.ExtensionContext, "extensionPath">
) {
  const cfg = vscode.workspace.getConfiguration("lordOfAgent");
  const wsRoots = (vscode.workspace.workspaceFolders ?? []).map(
    (f) => f.uri.fsPath
  );
  const stateDirGlobal = cfg.inspect<string>("stateDir")?.globalValue;
  const pythonPathGlobal = cfg.inspect<string>("pythonPath")?.globalValue;
  const coreHubPathGlobal = cfg.inspect<string>("coreHubPath")?.globalValue;
  const stateDir = resolveStateDir(
    typeof stateDirGlobal === "string" ? stateDirGlobal : ""
  );
  const pythonResolution = resolvePythonPathDetailed(
    typeof pythonPathGlobal === "string" ? pythonPathGlobal : ""
  );
  const pythonPath = pythonResolution.path;
  const coreHubPath = resolveCoreHubPath(
    typeof coreHubPathGlobal === "string" ? coreHubPathGlobal : "",
    context.extensionPath
  );
  return {
    stateDir,
    pythonPath,
    pythonResolution,
    coreHubPath,
    extensionPath: context.extensionPath,
    cwd: wsRoots[0],
  };
}

function buildHubClient(
  context: vscode.ExtensionContext,
  uiAuthServer: UiAuthServer
): HubClient {
  return new HubClient({
    ...readConfig(context),
    uiAuthServer,
  });
}

function hasStaleVerifyingBatches(
  state: HubState,
  graceSeconds = 300,
  nowMs: number = Date.now()
): boolean {
  const allBatches: BatchRecord[] = [
    ...Object.values(state.batches),
    ...Object.values(state.pending_receipts),
  ];
  for (const b of allBatches) {
    if (!b || !b.items?.some((it) => it && it.item_status === "verifying")) {
      continue;
    }
    const refIso = b.claimed_at || b.updated_at;
    const refMs = refIso ? Date.parse(refIso) : NaN;
    if (!Number.isNaN(refMs) && nowMs - refMs >= graceSeconds * 1000) {
      return true;
    }
  }
  return false;
}

async function checkSkipShellOnboarding(interactive: boolean): Promise<void> {
  const hubCfg = vscode.workspace.getConfiguration("lordOfAgent");
  if (!interactive && !hubCfg.get<boolean>("skipShellOnboarding", true)) {
    return;
  }

  const activeResource =
    vscode.window.activeTextEditor?.document.uri ??
    vscode.workspace.workspaceFolders?.[0]?.uri;
  const scopedTermCfg = vscode.workspace.getConfiguration(
    "terminal.integrated",
    activeResource
  );
  const globalTermCfg = vscode.workspace.getConfiguration("terminal.integrated");
  const inspected = scopedTermCfg.inspect<string[]>("commandsToSkipShell");
  const evaluation = evaluateSkipShellConfig({
    globalValue: inspected?.globalValue,
    workspaceValue: inspected?.workspaceValue,
    workspaceFolderValue: inspected?.workspaceFolderValue,
  });

  if (evaluation.needsGlobalUpdate) {
    const choice = await vscode.window.showInformationMessage(
      `建议将 ${evaluation.missingInGlobal.join(
        "、"
      )} 加入 terminal.integrated.commandsToSkipShell，避免 Ctrl+Alt+H / Ctrl+Alt+J 在终端里误删文字。`,
      "添加到用户设置",
      "不再提示"
    );
    if (choice === "添加到用户设置") {
      await globalTermCfg.update(
        "commandsToSkipShell",
        evaluation.nextGlobalValue,
        vscode.ConfigurationTarget.Global
      );
      void vscode.window.showInformationMessage(
        "已添加到用户级 terminal.integrated.commandsToSkipShell。"
      );
    } else if (choice === "不再提示") {
      await hubCfg.update(
        "skipShellOnboarding",
        false,
        vscode.ConfigurationTarget.Global
      );
    }
  } else if (interactive && !evaluation.workspaceShadowed) {
    void vscode.window.showInformationMessage(
      "终端快捷键配置正常（commandsToSkipShell 已包含 Hub 快捷键）。"
    );
  }

  if (evaluation.workspaceShadowed) {
    void vscode.window.showWarningMessage(
      `检测到工作区配置（${evaluation.shadowingScope}）中的 terminal.integrated.commandsToSkipShell 遮蔽了全局设置，缺少：${evaluation.shadowingCommands.join(
        "、"
      )}。请在工作区设置中补齐，否则终端内快捷键可能失效。`
    );
  }
}

export function activate(
  context: vscode.ExtensionContext
): LordOfAgentExtensionApi {
  const uiAuthServer = new UiAuthServer({ unref: true });
  context.subscriptions.push(uiAuthServer);
  const hubClient = buildHubClient(context, uiAuthServer);
  context.subscriptions.push(hubClient);
  const extVersion =
    typeof context.extension?.packageJSON?.version === "string"
      ? context.extension.packageJSON.version
      : "0.9.0";
  const readonlyProvider = new LoaReadOnlyContentProvider();
  const unreadStore = new TaskUnreadStore(hubClient);
  let stateWatcher = new StateWatcher(hubClient.getStateDir(), 80, 500);
  const runtimeWatcher = new RuntimePointerWatcher(
    hubClient.getDeployedRuntimeDir(),
    120
  );

  let disposed = false;
  let cachedProfileTerminalHost: string | null = null;
  let profileHostRefreshGen = 0;
  let lastConfigFileSig: string | null = null;
  let lastCompatInputSig: string | null = null;
  const extensionLeaseOwnerId = `ext_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;

  const statSig = (p: string): string => {
    try {
      const st = fs.statSync(p);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return "missing";
    }
  };
  const computeConfigInputSig = (): string => {
    const cfgDir = hubClient.getConfigDir() ?? "";
    if (!cfgDir) {
      return "default";
    }
    return `${cfgDir}|${statSig(path.join(cfgDir, "profile.json"))}|${statSig(path.join(cfgDir, "policy.json"))}`;
  };
  const computeCompatInputSig = (): string => {
    const rtDir = hubClient.getDeployedRuntimeDir();
    return `${hubClient.getCoreHubPath()}|${rtDir}|${statSig(path.join(rtDir, "current.json"))}`;
  };

  const refreshProfileTerminalHostCache = (opts?: { force?: boolean }): void => {
    if (disposed || typeof hubClient.configSnapshot !== "function") {
      return;
    }
    const sig = computeConfigInputSig();
    if (!opts?.force && lastConfigFileSig === sig) {
      return;
    }
    lastConfigFileSig = sig;
    const gen = ++profileHostRefreshGen;
    void hubClient
      .configSnapshot()
      .then((res) => {
        if (disposed || gen !== profileHostRefreshGen) {
          return;
        }
        if (res && res.ok) {
          const termCfg =
            res.profile &&
            typeof res.profile === "object" &&
            !Array.isArray(res.profile)
              ? (res.profile as Record<string, unknown>).terminal
              : null;
          const rawHost =
            termCfg &&
            typeof termCfg === "object" &&
            !Array.isArray(termCfg)
              ? (termCfg as Record<string, unknown>).host
              : null;
          cachedProfileTerminalHost =
            typeof rawHost === "string" && rawHost.trim()
              ? rawHost.trim()
              : null;
        }
      })
      .catch(() => {
        // Best-effort non-blocking profile terminal.host read.
      });
  };

  let initialCompatReady: Promise<void> | null = null;
  const terminalManager = new TerminalManager(context.extensionUri, hubClient, {
    readonlyProvider,
    memento: context.workspaceState,
    getProfileTerminalHost: () => cachedProfileTerminalHost,
    awaitInitialCompatibility: async () => {
      if (!initialCompatReady) {
        await Promise.resolve();
      }
      if (initialCompatReady) {
        await initialCompatReady;
      }
    },
  });
  const previewManager = new PreviewPanelManager(
    context.extensionUri,
    hubClient,
    terminalManager
  );
  const notificationManager = new NotificationManager(
    context.extensionUri,
    hubClient,
    terminalManager,
    {
      previewManager,
      readonlyProvider,
    }
  );

  let explicitTargetOverride: string | null | undefined = undefined;
  let popupsEnabled = true;
  let lastCoreCompatibility: CoreCompatibilityStatus | null = null;
  let compatCheckGen = 0;
  let latestCompatPromise: Promise<CoreCompatibilityStatus | null> | null = null;

  const refreshAll = async (options?: {
    allowPopups?: boolean;
    activeTargetKey?: string | null;
  }): Promise<void> => {
    if (options && "activeTargetKey" in options) {
      explicitTargetOverride = options.activeTargetKey;
    }
    const snap = hubClient.readSnapshot();
    if (explicitTargetOverride !== undefined) {
      explicitTargetOverride = reconcileTargetKey(
        snap.state,
        explicitTargetOverride
      );
    }
    const activeTargetKey =
      explicitTargetOverride !== undefined
        ? explicitTargetOverride
        : terminalManager.getActiveTargetKey(snap.state);

    const windowCardIds = terminalManager.getWindowCardIds(snap.state);
    for (const cid of sidebarProvider.getDispatchedCardIds()) {
      windowCardIds.add(cid);
    }
    const allowPopups = popupsEnabled && options?.allowPopups !== false;
    const transitions = notificationManager.processTaskTransitions(
      snap.state,
      windowCardIds,
      { allowPopups }
    );
    if (transitions.newlyUnreadIds.length > 0) {
      void sidebarProvider.markTasksUnread(transitions.newlyUnreadIds, {
        state: snap.state,
        silent: true,
      });
    }

    sidebarProvider.refresh(activeTargetKey);
    // Coalesce ordinary state/task/unread/roster invalidations through scheduleRefresh()
    monitorPanel.scheduleRefresh();
    notificationManager.updateFromState(snap.state, activeTargetKey, {
      allowPopups,
    });
    await attachFlow.refreshIfOpen();
  };

  notificationManager.setOnStateChanged(async () => {
    await refreshAll({ allowPopups: false });
  });
  notificationManager.setOnClearTaskUnread((taskId) => {
    void unreadStore.markRead(taskId);
  });

  const sendTaskMessageFromUi = async (
    taskId: string,
    text: string
  ): Promise<{
    ok: boolean;
    mode?: "task_message" | "follow_up";
    cancelled?: boolean;
    message?: string;
  }> => {
    return sendToTaskUnified(hubClient, taskId, text, {
      onAfterSend: async () => {
        await refreshAll({ allowPopups: false });
      },
    });
  };

  const attachFlow = new AttachFlowController(
    context.extensionUri,
    hubClient,
    terminalManager,
    previewManager,
    async () => {
      await refreshAll({ allowPopups: false });
    }
  );

  let monitorPanel!: MonitorPanelManager;
  let sidebarProvider!: SidebarProvider;
  initUiStyleStore(context.globalState);
  const syncUiStyleAcrossViews = (nextStyle: UiStyle): void => {
    sidebarProvider?.setUiStyle(nextStyle);
    monitorPanel?.setUiStyle(nextStyle);
  };
  const syncScoreWindowAcrossViews = (nextHours: ScoreWindowHours): void => {
    sidebarProvider?.setScoreWindowHours(nextHours);
    monitorPanel?.setScoreWindowHours(nextHours);
  };
  const settingsPanel = new SettingsPanelManager(
    context.extensionUri,
    hubClient,
    {
      memento: context.globalState,
      getExtensionVersion: () => extVersion,
      configDir: hubClient.getConfigDir(),
      onUiStyleChanged: syncUiStyleAcrossViews,
      onConfigApplied: async () => {
        clearCodexNoDaemonProbeCache();
        refreshHubClientConfig({ forceProfile: true });
        await ensureRuntimeDeployed();
        await checkCoreCompatibility();
        await sidebarProvider.refreshInstalledClis();
        await sidebarProvider.refreshRoster();
        await refreshAll({ allowPopups: false });
        if (monitorPanel.isOpen()) {
          void monitorPanel.refreshUsage({ refreshAgy: false });
        }
      },
      onAfterHooksAction: async () => {
        clearCodexNoDaemonProbeCache();
        await sidebarProvider.refreshInstalledClis();
        await refreshAll({ allowPopups: false });
      },
    }
  );

  sidebarProvider = new SidebarProvider(
    hubClient,
    terminalManager,
    previewManager,
    async () => {
      await refreshAll({ allowPopups: false });
    },
    {
      extensionUri: context.extensionUri,
      memento: context.globalState,
      readonlyProvider,
      unreadStore,
      onUiStyleChanged: syncUiStyleAcrossViews,
      onScoreWindowChanged: syncScoreWindowAcrossViews,
      onAfterTaskOpen: () => {
        monitorPanel.refresh();
      },
      onSendFromSource: async (sourceKey: string, explicitTargetKey?: string) => {
        await attachFlow.sendFromSource(sourceKey, { explicitTargetKey });
      },
      onOpenSettings: (deepLink) => settingsPanel.open(deepLink),
      onSendTaskMessage: sendTaskMessageFromUi,
      onSendToTask: sendTaskMessageFromUi,
    }
  );

  monitorPanel = new MonitorPanelManager(context.extensionUri, hubClient, {
    unreadStore,
    memento: context.globalState,
    onUiStyleChanged: syncUiStyleAcrossViews,
    onScoreWindowChanged: syncScoreWindowAcrossViews,
    onUsageSnapshotUpdated: (snap) => {
      sidebarProvider.setUsageSnapshot(snap);
    },
    onStateMutated: async () => {
      await refreshAll({ allowPopups: false });
    },
    onForwardSidebarAction: async (msg) => {
      await sidebarProvider.handleMessage(msg);
    },
    onOpenTask: async (taskId: string) => {
      await sidebarProvider.openTask(taskId);
    },
    onOpenSession: async (sessionKey: string) => {
      await sidebarProvider.openMember(sessionKey);
    },
    getBusyTermIds: () => terminalManager.getBusyTermIds(),
    getUsageSnapshot: (opts) =>
      typeof hubClient.usageSnapshot === "function"
        ? hubClient.usageSnapshot(opts)
        : Promise.resolve(null),
    getTaskLastWriteMs: (task, state, pathStatCache) =>
      readTaskLastWriteMs(task, state, pathStatCache),
    onOpenSettings: (deepLink) => settingsPanel.open(deepLink),
    onSendTaskMessage: sendTaskMessageFromUi,
    onSendToTask: sendTaskMessageFromUi,
  });
  notificationManager.setMonitorPanel(monitorPanel);
  context.subscriptions.push(
    terminalManager.onDidChangeTitleActivity(() => {
      sidebarProvider.refreshActivity();
      monitorPanel.scheduleRefresh();
    })
  );

  const bindWatcher = (watcher: StateWatcher) => {
    watcher.on("change", () => {
      hubClient.invalidateSnapshotCache();
      void refreshAll({ allowPopups: true });
      void terminalManager.processHandovers();
    });
  };
  bindWatcher(stateWatcher);

  const refreshHubClientConfig = (opts?: { forceProfile?: boolean }): void => {
    const prevStateDir = hubClient.getStateDir();
    hubClient.updateConfig(readConfig(context));
    if (hubClient.getStateDir() !== prevStateDir) {
      stateWatcher.dispose();
      stateWatcher = new StateWatcher(hubClient.getStateDir(), 80, 500);
      bindWatcher(stateWatcher);
    }
    runtimeWatcher.updateRuntimeDir(hubClient.getDeployedRuntimeDir());
    refreshProfileTerminalHostCache({ force: opts?.forceProfile });
  };

  const checkCoreCompatibility = (opts?: {
    skipRefresh?: boolean;
  }): Promise<CoreCompatibilityStatus | null> => {
    lastCompatInputSig = computeCompatInputSig();
    const myGen = ++compatCheckGen;
      runtimeWatcher.ensureAttached();
      let task!: Promise<CoreCompatibilityStatus | null>;
      task = (async (): Promise<CoreCompatibilityStatus | null> => {
        try {
          const ver = await hubClient.version();
          if (myGen !== compatCheckGen) {
            if (latestCompatPromise && latestCompatPromise !== task) {
              return latestCompatPromise;
            }
            return lastCoreCompatibility;
          }
          const compat = evaluateCoreCompatibility(ver, extVersion);
          if (compat.status === "unknown") {
            if (lastCoreCompatibility?.restartRequired) {
              terminalManager.setCoreCompatibilityState("incompatible");
              return lastCoreCompatibility;
            }
            lastCoreCompatibility = compat;
            terminalManager.setCoreCompatibilityState("unknown");
            sidebarProvider.setReadinessStatus({
              coreStatus: "unknown",
              coreVersion: null,
              coreError: compat.reason,
            });
            return compat;
          }
          lastCoreCompatibility = compat;
          terminalManager.setCoreCompatibilityState(
            compat.restartRequired ? "incompatible" : "compatible"
          );
          sidebarProvider.setReadinessStatus({
            coreStatus: compat.restartRequired ? "incompatible" : "compatible",
            coreVersion: compat.coreVersion,
            coreError: compat.reason,
          });
          let warning: string | null = null;
          let accepted: { version: string; vsixPath: string } | null = null;
          if (compat.restartRequired) {
            const baseWarning =
              compat.reason ?? "核心运行时版本高于当前插件支持范围，需重启插件。";
            warning = formatCoreRestartWarningMessage(
              baseWarning,
              extVersion,
              compat.coreVersion
            );
            try {
              const cfg = vscode.workspace.getConfiguration("lordOfAgent");
              const rawSource = cfg.inspect<string>("sourcePath")?.globalValue;
              const sourcePath =
                typeof rawSource === "string" ? rawSource.trim() : "";
              accepted = findAcceptedUpgradableBuild(
                sourcePath,
                extVersion,
                compat.coreVersion
              );
            } catch {
              accepted = null;
            }
          }
          sidebarProvider.setCoreRestartWarning(warning);
          notificationManager.setCoreRestartWarning(warning, {
            allowPopups: popupsEnabled,
            extensionVersion: extVersion,
            coreVersion: compat.coreVersion,
            acceptedInstallVersion: accepted?.version ?? null,
          });
          if (!opts?.skipRefresh) {
            await refreshAll({ allowPopups: false });
          }
          return compat;
        } catch (err) {
          if (myGen !== compatCheckGen) {
            if (latestCompatPromise && latestCompatPromise !== task) {
              return latestCompatPromise;
            }
            return lastCoreCompatibility;
          }
          if (lastCoreCompatibility?.restartRequired) {
            terminalManager.setCoreCompatibilityState("incompatible");
            return lastCoreCompatibility;
          }
          const unknownCompat: CoreCompatibilityStatus = {
            status: "unknown",
            compatible: false,
            restartRequired: false,
            reason: err instanceof Error ? err.message : String(err),
            coreVersion: null,
            schemaVersion: null,
            protocolVersion: null,
            minExtensionVersion: null,
            runtimeVersionId: null,
          };
          lastCoreCompatibility = unknownCompat;
          terminalManager.setCoreCompatibilityState("unknown");
          sidebarProvider.setReadinessStatus({
            coreStatus: "unknown",
            coreVersion: null,
            coreError: unknownCompat.reason,
          });
          return unknownCompat;
        }
      })();
      latestCompatPromise = task;
      return task;
    };

  let ensureRuntimeInFlight: Promise<AutoDeployRuntimeOutcome | null> | null =
    null;

  const ensureRuntimeDeployed = (
    opts?: { showErrors?: boolean }
  ): Promise<AutoDeployRuntimeOutcome | null> => {
    if (ensureRuntimeInFlight) {
      return ensureRuntimeInFlight;
    }
    const run = (async (): Promise<AutoDeployRuntimeOutcome | null> => {
      const cfg = vscode.workspace.getConfiguration("lordOfAgent");
      const coreHubGlobal = cfg.inspect<string>("coreHubPath")?.globalValue;
      const hasExplicitOverride = Boolean(
        (typeof coreHubGlobal === "string" && coreHubGlobal.trim()) ||
          (process.env.LORDOFAGENT_CORE_HUB_PATH ?? "").trim()
      );
      const pyCheck = await hubClient.checkPythonCompatibility();
      sidebarProvider.setReadinessStatus({
        pythonOk: pyCheck.ok,
        pythonVersion: pyCheck.version,
        pythonError: pyCheck.error,
        pythonHelp: pyCheck.helpMessage,
      });
      if (!pyCheck.ok) {
        const pyErrMsg =
          pyCheck.helpMessage ||
          pyCheck.error ||
          "LordOfAgent 需要 Python 3.11 或更高版本，请在设置中配置 lordOfAgent.pythonPath。";
        terminalManager.setCoreCompatibilityState("unknown");
        sidebarProvider.setReadinessStatus({
          coreStatus: "unknown",
          coreVersion: null,
          coreError: pyErrMsg,
        });
        if (popupsEnabled && opts?.showErrors !== false) {
          void vscode.window
            .showErrorMessage(pyErrMsg, "打开 Python 路径设置", "重试部署")
            .then((choice) => {
              if (choice === "打开 Python 路径设置") {
                void vscode.commands.executeCommand(
                  "workbench.action.openSettings",
                  "lordOfAgent.pythonPath"
                );
              } else if (choice === "重试部署") {
                void ensureRuntimeDeployed({ showErrors: true });
              }
            });
        }
        return {
          action: "error" as const,
          message: pyErrMsg,
        };
      }
      const outcome = await maybeAutoDeployBundledRuntime({
        extensionPath: context.extensionPath,
        hubClient,
        hasExplicitCoreHubOverride: hasExplicitOverride,
        onDeployed: () => {
          refreshHubClientConfig();
        },
        onDeferred: (activeTaskIds) => {
          if (popupsEnabled) {
            const suffix =
              activeTaskIds.length > 0 ? `（${activeTaskIds.length} 个运行中）` : "";
            void vscode.window.showInformationMessage(
              `检测到后台任务正在运行${suffix}，已延后更新内置运行时；任务结束后重新打开即可自动部署。`
            );
          }
        },
      });
      if (outcome.action === "error" && popupsEnabled && opts?.showErrors !== false) {
        void vscode.window
          .showErrorMessage(
            `内置运行时部署失败：${outcome.message ?? "未知错误"}`,
            "重试部署"
          )
          .then((choice) => {
            if (choice === "重试部署") {
              void ensureRuntimeDeployed({ showErrors: true });
            }
          });
      }
      return outcome;
    })().finally(() => {
      ensureRuntimeInFlight = null;
    });
    ensureRuntimeInFlight = run;
    return run;
  };

  const hotUpdateController = new HotUpdateController({
    hubClient,
    getExtensionVersion: () => extVersion,
    refreshHubClientConfig,
    onAfterRuntimeDeploy: checkCoreCompatibility,
  });

  runtimeWatcher.on("change", () => {
    refreshHubClientConfig();
    void checkCoreCompatibility();
  });

  const runPeriodicCheck = async (): Promise<void> => {
    refreshHubClientConfig();
    const curCompatSig = computeCompatInputSig();
    const compatChanged =
      curCompatSig !== lastCompatInputSig ||
      !lastCoreCompatibility ||
      lastCoreCompatibility.status === "unknown";
    if (compatChanged) {
      await checkCoreCompatibility({ skipRefresh: true });
    }
    let reconciled = false;
    try {
      const snap = hubClient.readSnapshot();
      if (!snap.corrupt && lastCoreCompatibility?.status === "compatible") {
        if (
          hasStaleVerifyingBatches(snap.state, 300) &&
          tryAcquireMaintenanceLease(
            hubClient.getStateDir(),
            extensionLeaseOwnerId,
            25_000
          )
        ) {
          await hubClient.batchReconcile(300, true);
          reconciled = true;
        }
      }
    } catch {
      // Conservative reconciliation is best-effort.
    }
    if (compatChanged || reconciled) {
      await refreshAll({ allowPopups: false });
    }
  };

  const periodicTimer = setInterval(() => {
    void runPeriodicCheck();
  }, 60_000);
  (periodicTimer as { unref?: () => void }).unref?.();

  if (typeof vscode.workspace.registerTextDocumentContentProvider === "function") {
    context.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider(
        LOA_READONLY_SCHEME,
        readonlyProvider
      )
    );
  }

  if (typeof vscode.window.registerWebviewPanelSerializer === "function") {
    context.subscriptions.push(
      vscode.window.registerWebviewPanelSerializer(
        MonitorPanelManager.viewType,
        monitorPanel
      ),
      vscode.window.registerWebviewPanelSerializer(
        SettingsPanelManager.viewType,
        settingsPanel
      )
    );
  }

  if (typeof vscode.window.onDidChangeWindowState === "function") {
    context.subscriptions.push(
      vscode.window.onDidChangeWindowState((e) => {
        notificationManager.setWindowFocused(Boolean(e.focused));
      })
    );
  }

  context.subscriptions.push(
    readonlyProvider,
    unreadStore,
    terminalManager,
    previewManager,
    notificationManager,
    sidebarProvider,
    monitorPanel,
    settingsPanel,
    attachFlow,
    {
      dispose: () => {
        disposed = true;
        profileHostRefreshGen += 1;
      },
    },
    { dispose: () => stateWatcher.dispose() },
    { dispose: () => runtimeWatcher.dispose() },
    { dispose: () => clearInterval(periodicTimer) },
    vscode.window.registerWebviewViewProvider(
      SidebarProvider.viewId,
      sidebarProvider,
      { webviewOptions: { retainContextWhenHidden: true } }
    ),
    terminalManager.onDidChangeActiveTarget((newTarget) => {
      explicitTargetOverride = newTarget;
      void refreshAll({ allowPopups: false });
    }),
    terminalManager.onDidChangeTerminalState(() => {
      void refreshAll({ allowPopups: false });
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("lordOfAgent.uiStyle")) {
        syncUiStyleAcrossViews(resolveConfiguredUiStyle());
      }
      const hubConfigChanged =
        e.affectsConfiguration("lordOfAgent.stateDir") ||
        e.affectsConfiguration("lordOfAgent.pythonPath") ||
        e.affectsConfiguration("lordOfAgent.coreHubPath") ||
        e.affectsConfiguration("lordOfAgent.sourcePath");
      const nativeHubSettingChanged =
        hubConfigChanged ||
        e.affectsConfiguration("lordOfAgent.terminalHost") ||
        e.affectsConfiguration("lordOfAgent.terminalPrelude") ||
        e.affectsConfiguration("lordOfAgent.flashTaskbar") ||
        e.affectsConfiguration("lordOfAgent.taskNotifications") ||
        e.affectsConfiguration("lordOfAgent.enableSound") ||
        e.affectsConfiguration("lordOfAgent.enableWindowsToast") ||
        e.affectsConfiguration("lordOfAgent.skipShellOnboarding");
      if (hubConfigChanged) {
        const pyChanged = e.affectsConfiguration("lordOfAgent.pythonPath");
        clearCodexNoDaemonProbeCache();
        refreshHubClientConfig({ forceProfile: true });
        void (async () => {
          if (pyChanged) {
            await ensureRuntimeDeployed({ showErrors: true });
          }
          await checkCoreCompatibility();
          await sidebarProvider.refreshInstalledClis();
          await sidebarProvider.refreshRoster();
          await refreshAll({ allowPopups: false });
        })();
      } else if (nativeHubSettingChanged) {
        refreshProfileTerminalHostCache();
        void refreshAll({ allowPopups: false });
      }
    }),
    vscode.commands.registerCommand(
      "lordOfAgent.attach",
      async (targetKeyArg?: string) => {
        await attachFlow.start(targetKeyArg);
      }
    ),
    vscode.commands.registerCommand("lordOfAgent.nextPending", async () => {
      await notificationManager.openNextPending();
    }),
    vscode.commands.registerCommand("lordOfAgent.newTerminal", async () => {
      await terminalManager.createHubTerminalPrompt();
      await refreshAll({ allowPopups: false });
    }),
    vscode.commands.registerCommand(
      "lordOfAgent.bindTerminal",
      async (arg?: { sessionKey?: string; termId?: string }) => {
        await terminalManager.bindPrompt(arg);
        await refreshAll({ allowPopups: false });
      }
    ),
    vscode.commands.registerCommand(
      "lordOfAgent.openPreview",
      async (opts?: Partial<OpenPreviewOptions>) => {
        const snap = hubClient.readSnapshot().state;
        if (opts?.sourceKey && opts?.targetKey) {
          await previewManager.open({
            sourceKey: opts.sourceKey,
            targetKey: opts.targetKey,
            mode: opts.mode ?? "full_qa",
            turns: opts.turns ?? [1],
            neutralPrompt: opts.neutralPrompt,
            evidenceFiles: opts.evidenceFiles,
            editingBatchId: opts.editingBatchId,
            editingItemId: opts.editingItemId,
            sourceTurnCountAtStage: opts.sourceTurnCountAtStage,
            onStateChanged: async () => {
              await refreshAll({ allowPopups: false });
            },
          });
          return;
        }
        const targetKey =
          terminalManager.getActiveTargetKey(snap) ??
          Object.keys(snap.batches)[0] ??
          Object.keys(snap.sessions)[0];
        const batch = targetKey ? snap.batches[targetKey] : undefined;
        if (batch && batch.status === "staged" && batch.items.length > 0) {
          const item = batch.items[0];
          await previewManager.open({
            sourceKey: item.source_key,
            targetKey: batch.target_key,
            mode: item.mode,
            turns: item.turns,
            neutralPrompt: item.neutral_prompt,
            evidenceFiles: item.evidence_files,
            editingBatchId: batch.batch_id,
            editingItemId: item.item_id,
            sourceTurnCountAtStage: item.source_turn_count_at_stage,
            onStateChanged: async () => {
              await refreshAll({ allowPopups: false });
            },
          });
          return;
        }
        await attachFlow.start(targetKey);
      }
    ),
    vscode.commands.registerCommand("lordOfAgent.togglePause", async () => {
      const snap = hubClient.readSnapshot().state;
      if (snap.paused) {
        await hubClient.resume();
      } else {
        await hubClient.pause();
      }
      await refreshAll({ allowPopups: false });
    }),
    vscode.commands.registerCommand(
      "lordOfAgent.installHooksDryRun",
      async () => {
        const payload = await hubClient.installHooksDryRun();
        const doc = await vscode.workspace.openTextDocument({
          language: "json",
          content: JSON.stringify(payload, null, 2),
        });
        await vscode.window.showTextDocument(doc, { preview: true });
      }
    ),
    vscode.commands.registerCommand(
      "lordOfAgent.hooksPlan",
      async (opts?: {
        cli?: CliKind;
        clis?: CliKind[];
        runtimeDir?: string;
        claudeSettings?: string;
        codexHooks?: string;
        agyHooks?: string;
      }) => {
        const plan = await hubClient.hooksPlan(opts);
        const sections: string[] = [];
        if (plan.ok) {
          if (plan.runtime_ready === false && Array.isArray(plan.runtime_errors)) {
            sections.push(
              "⚠️ 运行时或 Python 环境未就绪（以下检查失败，无法写入 Hooks）：",
              ...plan.runtime_errors.map((e) => `  - ${e}`),
              ""
            );
          }
          sections.push(...plan.summary_lines);
          for (const tgt of plan.targets) {
            sections.push(
              "",
              `=== ${tgt.cli}: ${tgt.resolved_path} ===`,
              tgt.diff_text || "(no diff)"
            );
          }
          if (plan.notes.length > 0) {
            sections.push("", ...plan.notes);
          }
        } else {
          sections.push(JSON.stringify(plan, null, 2));
        }
        const doc = await vscode.workspace.openTextDocument({
          language: "diff",
          content: sections.join("\n"),
        });
        await vscode.window.showTextDocument(doc, { preview: true });
        return plan;
      }
    ),
    vscode.commands.registerCommand(
      "lordOfAgent.hooksApply",
      async (opts?: {
        cli?: CliKind;
        clis?: CliKind[];
        adoptExisting?: boolean;
        runtimeDir?: string;
        claudeSettings?: string;
        codexHooks?: string;
        agyHooks?: string;
      }) => {
        let selectedClis: CliKind[] | undefined = opts?.clis;
        if (opts === undefined) {
          let accounts: Partial<Record<CliKind, { executable_found?: boolean; home?: string }>> = {};
          try {
            const accRes = await hubClient.accountsResolve();
            if (accRes && accRes.ok && accRes.accounts) {
              accounts = accRes.accounts;
            }
          } catch {
            accounts = {};
          }
          const allClis: Array<{ cli: CliKind; label: string; desc: string }> = [
            { cli: "claude", label: "Claude", desc: "Claude Code CLI" },
            { cli: "codex", label: "Codex", desc: "Codex CLI" },
            { cli: "agy", label: "agy", desc: "Antigravity CLI" },
          ];
          const cliItems = allClis.map((entry) => {
            const acc = accounts[entry.cli];
            const installed = acc ? Boolean(acc.executable_found) : true;
            return {
              label: entry.label,
              description: installed
                ? acc?.home
                  ? `${entry.desc} · ${acc.home}`
                  : entry.desc
                : `${entry.desc} · 未检测到（仍可选择）`,
              cli: entry.cli,
              picked: installed,
            };
          });
          const picked = await vscode.window.showQuickPick(cliItems, {
            canPickMany: true,
            title: "应用 Hooks · 选择要配置的 CLI",
            placeHolder: "勾选要预览并写入托管 Hooks 的 CLI（下一步先预览 diff，确认后才写入）",
          });
          if (!picked || picked.length === 0) {
            return { ok: false, cancelled: true, dry_run: true, files_written: 0 };
          }
          selectedClis = picked.map((p) => p.cli);
        }

        const plan = await hubClient.hooksPlan({
          cli: opts?.cli,
          clis: selectedClis,
          runtimeDir: opts?.runtimeDir,
          claudeSettings: opts?.claudeSettings,
          codexHooks: opts?.codexHooks,
          agyHooks: opts?.agyHooks,
        });
        if (!plan.ok) {
          void vscode.window.showErrorMessage(
            plan.message ?? "Hooks 计划生成失败，未写入任何文件。"
          );
          return plan;
        }
        if (plan.runtime_ready === false) {
          const errList = (plan.runtime_errors ?? []).join("；") || "运行时或 Python >= 3.11 未就绪";
          void vscode.window.showErrorMessage(
            `无法写入 Hooks（未修改任何 CLI 配置）：${errList}`
          );
          return {
            ok: false,
            error: "runtime_or_interpreter_missing",
            message: errList,
            runtime_errors: plan.runtime_errors ?? [],
            files_written: 0,
          };
        }
        const previewLines = [
          ...plan.summary_lines,
          ...plan.targets
            .filter((t) => t.diff_text)
            .map((t) => `\n=== ${t.cli}: ${t.resolved_path} ===\n${t.diff_text}`),
        ];
        const doc = await vscode.workspace.openTextDocument({
          language: "diff",
          content: previewLines.join("\n"),
        });
        await vscode.window.showTextDocument(doc, { preview: true });

        const targetList = plan.targets
          .filter((t) => t.needs_modify)
          .map((t) => `${t.cli}: ${t.resolved_path}`)
          .join("\n");
        const detail = [
          `即将更新目标数: ${plan.files_to_modify}`,
          targetList || "(所有目标 Hook 已就绪，仅更新清单)",
          ...plan.notes,
        ].join("\n");
        const choice = await vscode.window.showWarningMessage(
          "确认应用托管 CLI Hooks？（写入前会自动备份并保留第三方条目）",
          { modal: true, detail },
          "确认写入"
        );
        if (choice !== "确认写入") {
          return { ok: false, cancelled: true, dry_run: true, files_written: 0 };
        }
        const applied = await hubClient.hooksApply({
          ...opts,
          clis: selectedClis ?? opts?.clis,
          expectedSha256: plan.expected_sha256,
          previewHash: plan.preview_hash,
        });
        if (applied.ok) {
          void vscode.window.showInformationMessage(
            `已应用 Hooks（写入 ${applied.files_written} 个文件）`
          );
        } else {
          void vscode.window.showErrorMessage(
            applied.message ?? "Hooks 写入失败"
          );
        }
        return applied;
      }
    ),
    vscode.commands.registerCommand(
      "lordOfAgent.hooksRemove",
      async (opts?: {
        cli?: CliKind;
        claudeSettings?: string;
        codexHooks?: string;
        agyHooks?: string;
      }) => {
        const preview = await hubClient.hooksRemove({
          ...opts,
          dryRun: true,
        });
        if (!preview.ok) {
          void vscode.window.showErrorMessage(
            preview.message ?? "Hooks 移除预览失败。"
          );
          return preview;
        }
        const previewLines = [
          ...preview.summary_lines,
          ...preview.targets
            .filter((t) => t.diff_text)
            .map((t) => `\n=== ${t.cli}: ${t.resolved_path} ===\n${t.diff_text}`),
        ];
        const doc = await vscode.workspace.openTextDocument({
          language: "diff",
          content: previewLines.join("\n"),
        });
        await vscode.window.showTextDocument(doc, { preview: true });

        const detail = [
          `预计修改文件数: ${preview.files_to_modify ?? 0}`,
          `可移除托管条目: ${preview.removed.length}`,
          `跳过用户修改条目: ${preview.skipped_modified.length}`,
          `跳过原有(preexisting)条目: ${preview.skipped_preexisting.length}`,
        ].join("\n");
        const choice = await vscode.window.showWarningMessage(
          "确认安全移除托管 Hooks？（仅移除未修改的托管条目，写入前会自动备份）",
          { modal: true, detail },
          "确认移除"
        );
        if (choice !== "确认移除") {
          return { ok: false, cancelled: true, dry_run: true, files_written: 0 };
        }
        const removed = await hubClient.hooksRemove({
          ...opts,
          dryRun: false,
          expectedSha256: preview.expected_sha256,
        });
        if (removed.ok) {
          void vscode.window.showInformationMessage(
            `已移除 ${removed.removed.length} 条托管 Hooks（写入 ${removed.files_written} 个文件）`
          );
        } else {
          void vscode.window.showErrorMessage(
            removed.message ?? "Hooks 移除失败"
          );
        }
        return removed;
      }
    ),
    vscode.commands.registerCommand(
      "lordOfAgent.importSession",
      async (opts?: {
        cli?: CliKind;
        sessionId?: string;
        transcriptPath?: string;
        cwd?: string;
        label?: string;
        cardId?: string;
        cliHome?: string;
        metadataOnly?: boolean;
        replaceExisting?: boolean;
      }) => {
        let cli = opts?.cli;
        if (!cli) {
          const pickedCli = await vscode.window.showQuickPick(
            [
              { label: "claude", description: "Claude Code 会话" },
              { label: "codex", description: "Codex CLI 会话" },
              { label: "agy", description: "Antigravity 会话" },
            ],
            {
              title: "手动导入对话：选择 CLI",
              placeHolder: "选择要导入为受管会话的 CLI 类型",
            }
          );
          if (!pickedCli) {
            return undefined;
          }
          cli = pickedCli.label as CliKind;
        }
        let sessionId = opts?.sessionId?.trim();
        if (!sessionId) {
          const rawId = await vscode.window.showInputBox({
            title: "手动导入对话：Session / Conversation ID",
            prompt: "输入原生 session_id 或 conversationId",
            ignoreFocusOut: true,
          });
          if (!rawId || !rawId.trim()) {
            return undefined;
          }
          sessionId = rawId.trim();
        }
        let transcriptPath = opts?.transcriptPath;
        let label = opts?.label;
        let metadataOnly = Boolean(opts?.metadataOnly);
        if (opts === undefined) {
          const modePick = await vscode.window.showQuickPick(
            [
              {
                label: "验证并导入原生 Transcript（支持传递）",
                description: "核验 transcript 原生会话 ID 与格式完整性",
                mode: "verified" as const,
              },
              {
                label: "仅查看条目（不作为一键传递来源）",
                description: "登记元数据以便查看，无法用于一键传递",
                mode: "view_only" as const,
              },
            ],
            {
              title: "手动导入对话：选择导入方式",
              placeHolder: "选择可验证的原生 transcript 或仅供查看的条目",
            }
          );
          if (!modePick) {
            return undefined;
          }
          if (modePick.mode === "verified") {
            const rawTranscript = await vscode.window.showInputBox({
              title: "手动导入对话：原生 Transcript 路径（将核验会话 ID）",
              prompt: "输入与该 session_id 匹配的原生 transcript 文件绝对路径",
              ignoreFocusOut: true,
            });
            if (rawTranscript === undefined || !rawTranscript.trim()) {
              return undefined;
            }
            transcriptPath = rawTranscript.trim();
          } else {
            metadataOnly = true;
            transcriptPath = undefined;
          }
          const rawLabel = await vscode.window.showInputBox({
            title: "手动导入对话：名称（可选）",
            prompt: "输入显示名称，留空将尝试从 transcript 提取",
            ignoreFocusOut: true,
          });
          if (rawLabel === undefined) {
            return undefined;
          }
          label = rawLabel.trim() || undefined;
        }
        let imported = await hubClient.sessionImport({
          cli,
          sessionId,
          transcriptPath,
          cwd: opts?.cwd,
          label,
          cardId: opts?.cardId,
          cliHome: opts?.cliHome,
          metadataOnly,
          replaceExisting: false,
        });
        if (
          !imported.ok &&
          (imported as { error?: string }).error === "session_already_exists"
        ) {
          const existingTp =
            (imported as { existing_transcript_path?: string | null })
              .existing_transcript_path ?? "(无)";
          const replaceConfirm = await vscode.window.showWarningMessage(
            `会话 ${cli}:${sessionId} 已绑定到其他 transcript，是否确认替换绑定？`,
            {
              modal: true,
              detail: `原路径：${existingTp}\n新路径：${transcriptPath ?? "(无)"}`,
            },
            "确认替换"
          );
          if (replaceConfirm !== "确认替换") {
            return { ok: false, cancelled: true, error: "replace_cancelled" };
          }
          imported = await hubClient.sessionImport({
            cli,
            sessionId,
            transcriptPath,
            cwd: opts?.cwd,
            label,
            cardId: opts?.cardId,
            cliHome: opts?.cliHome,
            metadataOnly,
            replaceExisting: true,
          });
        }
        if (imported.ok) {
          await refreshAll({ allowPopups: false });
          void vscode.window.showInformationMessage(
            `已导入受管会话：${imported.session_key}`
          );
        } else {
          void vscode.window.showErrorMessage(
            imported.message ?? "导入会话失败"
          );
        }
        return imported;
      }
    ),
    vscode.commands.registerCommand(
      "lordOfAgent.doctor",
      async (opts?: {
        configDir?: string;
        runtimeDir?: string;
        openDocument?: boolean;
      }) => {
        const res = await hubClient.doctor({
          extensionVersion: extVersion,
          configDir: opts?.configDir,
          runtimeDir: opts?.runtimeDir,
        });
        const content =
          res.ok && typeof res.formatted_text === "string" && res.formatted_text
            ? `${res.formatted_text}\n\n---\n${JSON.stringify(res, null, 2)}\n`
            : JSON.stringify(res, null, 2);
        if (opts?.openDocument !== false) {
          const doc = await vscode.workspace.openTextDocument({
            language: "plaintext",
            content,
          });
          await vscode.window.showTextDocument(doc, { preview: true });
        }
        if (res.ok && res.version_mismatch) {
          void vscode.window.showWarningMessage(
            `扩展版本 (${extVersion}) 与当前核心版本 (${res.active_core.version}) 不一致，请检查 doctor 报告。`
          );
        } else if (!res.ok) {
          void vscode.window.showWarningMessage(
            "环境或配置诊断发现问题，请查看 doctor 报告。"
          );
        }
        return res;
      }
    ),
    vscode.commands.registerCommand(
      "lordOfAgent.installSkills",
      async (opts?: {
        dest?: string;
        source?: string;
        force?: boolean;
        configDir?: string;
      }) => {
        const bundledSkillsDir = path.join(context.extensionPath, "skills");
        const sourceDir = opts?.source?.trim() || bundledSkillsDir;
        // Always preview exact resolved destination & inventory before confirming;
        // install missing templates only (never auto-overwrite existing user files).
        const plan = (await hubClient.skillsInstall({
          dest: opts?.dest,
          source: sourceDir,
          force: false,
          dryRun: true,
          configDir: opts?.configDir,
        })) as unknown as Record<string, unknown>;
        if (!plan || plan.ok !== true) {
          const errMsg =
            typeof plan?.message === "string"
              ? plan.message
              : "无法预览技能模板安装计划";
          void vscode.window.showErrorMessage(errMsg);
          return plan;
        }
        const destDir = String(plan.dest_dir ?? opts?.dest ?? "");
        const resolvedPlanSource = String(plan.source_dir ?? sourceDir);
        const resolvedPlanCfg =
          typeof plan.config_dir === "string" && plan.config_dir.trim()
            ? plan.config_dir.trim()
            : opts?.configDir;
        const invDigest = String(plan.inventory_digest ?? "");
        const missingFiles = Array.isArray(plan.to_create)
          ? (plan.to_create as Array<string | { rel_path?: string; path?: string }>).map(
              (f) => (typeof f === "string" ? f : f?.rel_path ?? f?.path ?? "SKILL.md")
            )
          : [];
        const modifiedDiffs = Array.isArray(plan.diffs)
          ? (plan.diffs as Array<{ rel_path?: string; diff?: string }>)
          : [];
        const unchangedFiles = Array.isArray(plan.unchanged)
          ? (plan.unchanged as unknown[])
          : [];

        if (missingFiles.length === 0) {
          if (modifiedDiffs.length > 0) {
            void offerSkillDiffs(
              `技能模板无需安装；保留了你本地已有的 ${modifiedDiffs.length} 个同名技能（未覆盖）。`,
              modifiedDiffs
            );
          } else {
            void vscode.window.showInformationMessage(
              `技能模板已是最新（${unchangedFiles.length} 个文件位于 ${destDir}）。`
            );
          }
          return {
            ok: true,
            dry_run: false,
            applied: false,
            files_written: 0,
            dest_dir: destDir,
            unchanged: unchangedFiles,
            diffs: modifiedDiffs,
          };
        }

        const detailLines = [
          `目标目录：${destDir}`,
          `将新建缺失模板（${missingFiles.length} 个）：`,
          ...missingFiles.map((f) => `  + ${f}`),
          ...(modifiedDiffs.length > 0
            ? [
                `以下本地已修改文件将被保留（不覆盖，安装后展示差异）：`,
                ...modifiedDiffs.map((d) => `  ~ ${d.rel_path ?? "SKILL.md"}`),
              ]
            : []),
        ];
        const confirmChoice = await vscode.window.showInformationMessage(
          `确认安装 ${missingFiles.length} 个缺失的技能模板？`,
          { modal: true, detail: detailLines.join("\n") },
          "确认安装"
        );
        if (confirmChoice !== "确认安装") {
          return { ok: false, cancelled: true, files_written: 0 };
        }

        const installRes = (await hubClient.skillsInstall({
          dest: destDir,
          source: resolvedPlanSource,
          force: false,
          expectedInventoryDigest: invDigest,
          configDir: resolvedPlanCfg,
        })) as unknown as Record<string, unknown>;
        if (installRes && installRes.ok === true) {
          const written = Number(installRes.files_written ?? 0);
          if (modifiedDiffs.length > 0) {
            void offerSkillDiffs(
              `已安装 ${written} 个通用技能模板文件到 ${destDir}；保留了你本地已有的 ${modifiedDiffs.length} 个同名技能（未覆盖）。`,
              modifiedDiffs
            );
          } else {
            void vscode.window.showInformationMessage(
              `已安装 ${written} 个通用技能模板文件到 ${destDir}`
            );
          }
        } else {
          void vscode.window.showErrorMessage(
            String(installRes?.message ?? "技能安装失败")
          );
        }
        return installRes;
      }
    ),
    vscode.commands.registerCommand(
      "lordOfAgent.attachSwitchMode",
      async () => {
        await attachFlow.switchMode();
      }
    ),
    vscode.commands.registerCommand(
      "lordOfAgent.attachOpenPreview",
      async () => {
        await attachFlow.openPreviewFromStep2();
      }
    ),
    vscode.commands.registerCommand("lordOfAgent.checkSkipShell", async () => {
      await checkSkipShellOnboarding(true);
    }),
    vscode.commands.registerCommand(
      "lordOfAgent.handleUnconfirmed",
      async () => {
        await notificationManager.handleUnconfirmed();
        await refreshAll({ allowPopups: false });
      }
    ),
    vscode.commands.registerCommand(
      "lordOfAgent.focusSession",
      async (sessionKey?: string) => {
        if (sessionKey) {
          await terminalManager.focusSession(sessionKey);
          await refreshAll({ allowPopups: false });
        }
      }
    ),
    vscode.commands.registerCommand("lordOfAgent.openSidebar", async () => {
      await vscode.commands.executeCommand("lordOfAgent.sidebar.focus");
    }),
    vscode.commands.registerCommand("lordOfAgent.openMonitor", async () => {
      return monitorPanel.open();
    }),
    vscode.commands.registerCommand(
      "lordOfAgent.openSettings",
      async (deepLink?: SettingsDeepLink) => {
        await settingsPanel.open(deepLink);
      }
    ),
    vscode.commands.registerCommand("lordOfAgent.createCard", async () => {
      await sidebarProvider.createCardPrompt();
    }),
    vscode.commands.registerCommand(
      "lordOfAgent.showPendingBatches",
      async () => {
        await notificationManager.showPendingBatches();
      }
    ),
    vscode.commands.registerCommand(
      "lordOfAgent.sendFromSource",
      async (sourceKeyArg?: string, explicitTargetKeyArg?: string) => {
        if (typeof sourceKeyArg === "string" && sourceKeyArg.trim()) {
          await attachFlow.sendFromSource(sourceKeyArg.trim(), {
            explicitTargetKey:
              typeof explicitTargetKeyArg === "string" &&
              explicitTargetKeyArg.trim()
                ? explicitTargetKeyArg.trim()
                : undefined,
          });
          return;
        }
        const snap = hubClient.readSnapshot().state;
        const sessions = Object.values(snap.sessions).filter(
          (s) =>
            Boolean(
              s &&
                s.session_key &&
                !(isTaskOrphanSession(snap, s) && !findCardForMember(snap, s.session_key))
            )
        );
        if (sessions.length === 0) {
          void vscode.window.showInformationMessage("当前没有可发送内容的来源会话。");
          return;
        }
        const picked = await vscode.window.showQuickPick(
          sessions.map((s) => ({
            label: resolveSessionDisplayLabel(s),
            description: s.closed || s.status === "closed" ? "已关（只读）" : s.cli,
            detail: `${s.turn_count} 轮`,
            sessionKey: s.session_key,
          })),
          {
            title: "把对话内容发给… · 选择来源",
            placeHolder: "选择要读取并转发的来源对话（已关会话也可只读选择）",
          }
        );
        if (picked) {
          await attachFlow.sendFromSource(picked.sessionKey);
        }
      }
    ),
    vscode.commands.registerCommand(
      "lordOfAgent.sendLatestToPinned",
      async (cardIdArg?: string, sourceKeyArg?: string) => {
        const snap = hubClient.readSnapshot().state;
        let sourceKey =
          typeof sourceKeyArg === "string" && sourceKeyArg.trim()
            ? sourceKeyArg.trim()
            : null;
        if (!sourceKey) {
          sourceKey = terminalManager.getActiveTargetKey();
        }
        if (!sourceKey) {
          void vscode.window.showInformationMessage(
            "请先聚焦一个已绑定的对话终端，或在侧栏使用行内发送按钮。"
          );
          return;
        }
        const card =
          (typeof cardIdArg === "string" && cardIdArg.trim()
            ? snap.cards.find((c) => c.card_id === cardIdArg.trim())
            : undefined) ?? findCardForMember(snap, sourceKey);
        if (!card) {
          void vscode.window.showInformationMessage(
            "当前对话尚未加入任何卡片，请先加入卡片或使用“挑内容…”。"
          );
          return;
        }
        await sidebarProvider.quickSendLatestRound(card.card_id, sourceKey);
      }
    ),
    vscode.commands.registerCommand(
      "lordOfAgent.reopenSession",
      async (sessionKeyArg?: string) => {
        if (typeof sessionKeyArg === "string" && sessionKeyArg.trim()) {
          await terminalManager.reopenSession(sessionKeyArg.trim());
          await refreshAll({ allowPopups: false });
          return;
        }
        const snap = hubClient.readSnapshot().state;
        const closedSessions = Object.values(snap.sessions).filter(
          (s) =>
            Boolean(
              s &&
                !isTaskOrphanSession(snap, s) &&
                (s.closed ||
                  s.status === "closed" ||
                  s.binding_state === "unbound" ||
                  s.reopen_status === "unconfirmed")
            )
        );
        if (closedSessions.length === 0) {
          void vscode.window.showInformationMessage("当前没有需要重新打开的历史终端会话。");
          return;
        }
        const picked = await vscode.window.showQuickPick(
          closedSessions.map((s) => ({
            label: resolveSessionDisplayLabel(s),
            description: s.cli,
            detail: s.cwd || s.session_key,
            sessionKey: s.session_key,
          })),
          {
            title: "重新打开历史对话",
            placeHolder: "选择要按原生会话 ID 重新打开的对话",
          }
        );
        if (picked) {
          await terminalManager.reopenSession(picked.sessionKey);
          await refreshAll({ allowPopups: false });
        }
      }
    ),
    vscode.commands.registerCommand(
      "lordOfAgent.locateTerminal",
      async (sessionKeyArg?: string) => {
        if (typeof sessionKeyArg === "string" && sessionKeyArg.trim()) {
          await terminalManager.locateTerminalPrompt(sessionKeyArg.trim());
          await refreshAll({ allowPopups: false });
          return;
        }
        await terminalManager.bindPrompt();
        await refreshAll({ allowPopups: false });
      }
    ),
    vscode.commands.registerCommand(
      "lordOfAgent.cleanupIntegrations",
      async (opts?: {
        items?: Array<CleanupCategory>;
        configDir?: string;
        runtimeDir?: string;
        stateDir?: string;
        dryRun?: boolean;
        allowLeftovers?: boolean;
      }) => {
        const inv = await hubClient.cleanupInventory({
          configDir: opts?.configDir,
          runtimeDir: opts?.runtimeDir,
          stateDir: opts?.stateDir,
        });
        if (!inv.ok) {
          void vscode.window.showErrorMessage(
            inv.message ?? "无法盘点 LordOfAgent 集成项。"
          );
          return inv;
        }
        const catLabels: Record<
          CleanupCategory,
          { label: string; desc: string; defaultPick: boolean }
        > = {
          hooks: {
            label: "托管 CLI Hooks",
            desc: "仅移除 LoA 写入的条目，保留第三方 Hook 与原配置",
            defaultPick: true,
          },
          statusline: {
            label: "Claude Statusline 桥接",
            desc: "按路径独立恢复原 statusLine 配置（支持多历史 Home）",
            defaultPick: true,
          },
          skills: {
            label: "已安装的技能模板",
            desc: "移除未改动的 LoA 通用技能，保留用户自行修改的版本",
            defaultPick: true,
          },
          runtime: {
            label: "部署的运行时版本",
            desc: "按已验证清单与垫片逐文件移除，保留未知或改动文件，仅删除空目录",
            defaultPick: true,
          },
          data: {
            label: "LoA 状态与缓存数据（保留个人设置、roundtables/、tasks/ 与未知文件）",
            desc: "逐文件校验归属后移除状态、收件箱与用量缓存；保留个人设置、state/roundtables/、tasks/ 及第三方文件",
            defaultPick: false,
          },
          config: {
            label: "个人设置",
            desc: "移除 profile、roster、policy、pricing 及其备份文件（默认保留，按归属校验移除）",
            defaultPick: false,
          },
          roundtables: {
            label: "Roundtable 存档 (state/roundtables，独立清理)",
            desc: "逐文件校验归属后移除已结束议程的 charter、packet、回答与实验结果；保留进行中议程及未知/改动文件",
            defaultPick: false,
          },
        };

        let selectedItems = opts?.items;
        if (!selectedItems || selectedItems.length === 0) {
          const allCats: Array<CleanupCategory> = [
            "hooks",
            "statusline",
            "skills",
            "runtime",
            "data",
            "config",
            "roundtables",
          ];
          const qpItems = allCats.map((cat) => {
            const meta = catLabels[cat];
            const info = inv.categories[cat];
            const present = Boolean(info && info.present);
            const pathList = Array.isArray(info?.paths) ? info!.paths : [];
            const pathCount = pathList.length;
            const detailPaths = pathList.slice(0, 3).join(" | ");
            return {
              label: meta.label,
              description: info?.unsafe_root
                ? "路径含符号链接/联接点（已拒绝）"
                : present
                ? `已验证 ${pathCount} 个归属文件/目标`
                : "未检测到残留",
              detail: detailPaths ? `${meta.desc} (${detailPaths})` : meta.desc,
              category: cat,
              picked: present && meta.defaultPick,
            };
          });
          const picked = await vscode.window.showQuickPick(qpItems, {
            canPickMany: true,
            title: "LordOfAgent: 清理所有集成",
            placeHolder: "勾选要清理的集成项（支持跨当前与历史记录的 CLI Home）",
          });
          if (!picked || picked.length === 0) {
            return { ok: false, cancelled: true };
          }
          selectedItems = picked.map((p) => p.category);
        }

        // Always display every resolved target and require explicit human confirmation,
        // even when opts.items is supplied programmatically (except pure dryRun).
        if (!opts?.dryRun) {
          const resolvedLines: string[] = [];
          for (const cat of selectedItems) {
            const info = inv.categories[cat];
            const catPaths = Array.isArray(info?.paths) ? info!.paths : [];
            const unownedList = Array.isArray(info?.unowned_entries)
              ? info!.unowned_entries
              : [];
            resolvedLines.push(
              `[${catLabels[cat].label}] (${catPaths.length} 个已验证目标):`
            );
            const maxShow = 12;
            for (const p of catPaths.slice(0, maxShow)) {
              resolvedLines.push(`  - ${p}`);
            }
            if (catPaths.length > maxShow) {
              resolvedLines.push(
                `  … 其余 ${catPaths.length - maxShow} 个已验证文件（完整清单受 inventory_digest 锁定）`
              );
            }
            if (unownedList.length > 0) {
              resolvedLines.push(
                `  （将保留 ${unownedList.length} 项未知/已改动/排除路径，例如：${unownedList.slice(0, 2).join(" | ")}）`
              );
            }
          }
          const standaloneCmd =
            (typeof inv.standalone_command === "string" && inv.standalone_command.trim()) ||
            hubClient.buildPowerShellHubCommand(
              "cleanup apply --items hooks,statusline,skills,runtime"
            );
          const detailLines = [
            `将清理项目：${selectedItems.map((c) => catLabels[c].label).join("、")}`,
            ...resolvedLines,
            ...(inv.active_tasks_running
              ? ["⚠️ 检测到当前仍有后台任务运行中，请确认不会中断正在运行的任务。"]
              : []),
            ...(selectedItems.includes("data")
              ? ["⚠️ 已勾选「LoA 状态与缓存数据」：仅删除通过归属校验的状态与缓存文件，个人设置、state/roundtables/、tasks/ 及未知文件保持原样。"]
              : []),
            ...(selectedItems.includes("config")
              ? ["⚠️ 已勾选「个人设置」：将删除 profile、roster、policy、pricing 及其备份文件，未知文件保持原样。"]
              : []),
            ...(selectedItems.includes("roundtables")
              ? ["⚠️ 已勾选「Roundtable 存档」：将删除已结束议程的 charter/packet/回答等已验证文件，进行中议程与未知/改动文件将保留。"]
              : []),
            `如已卸载扩展，可在 PowerShell 执行：${standaloneCmd}`,
          ];
          const confirm = await vscode.window.showWarningMessage(
            "确认清理所选 LordOfAgent 集成项？",
            { modal: true, detail: detailLines.join("\n") },
            "确认清理"
          );
          if (confirm !== "确认清理") {
            return { ok: false, cancelled: true };
          }
        }

        const applied = await hubClient.cleanupApply(selectedItems, {
          configDir: opts?.configDir,
          runtimeDir: opts?.runtimeDir,
          stateDir: opts?.stateDir,
          dryRun: opts?.dryRun,
          expectedInventoryDigest: inv.inventory_digest,
          allowLeftovers: Boolean(opts?.allowLeftovers),
        });
        if (applied.ok) {
          await refreshAll({ allowPopups: false });
          const preserved = Array.isArray(applied.preserved_unowned_paths)
            ? applied.preserved_unowned_paths
            : [];
          const preservedNote =
            preserved.length > 0
              ? `（已保留 ${preserved.length} 项未知/改动/排除路径）`
              : "";
          if (applied.partial) {
            void vscode.window.showWarningMessage(
              `部分清理完成${preservedNote}：${(applied.errors ?? []).join("；") || "存在保留项，请查看详情。"}`
            );
          } else {
            void vscode.window.showInformationMessage(
              `已完成清理：${selectedItems.map((c) => catLabels[c].label).join("、")}${preservedNote}。`
            );
          }
        } else {
          void vscode.window.showErrorMessage(
            applied.message ?? "清理集成项失败"
          );
        }
        return applied;
      }
    ),
    vscode.commands.registerCommand("lordOfAgent.hotUpdate", async () => {
      return hotUpdateController.runHotUpdate();
    })
  );

  void refreshAll({ allowPopups: false });
  refreshProfileTerminalHostCache();

  const initialRuntimeDeployPromise: Promise<AutoDeployRuntimeOutcome | null> =
    ensureRuntimeDeployed({ showErrors: true });

  initialCompatReady = initialRuntimeDeployPromise
    .catch(() => null)
    .then(() => checkCoreCompatibility())
    .then(
      () => undefined,
      () => undefined
    );
  void checkSkipShellOnboarding(false);

  return {
    getHubClient: () => hubClient,
    getExtensionVersion: () => extVersion,
    getCoreCompatibility: () => lastCoreCompatibility,
    checkCoreCompatibility,
    awaitInitialRuntimeDeploy: () => initialRuntimeDeployPromise,
    runPeriodicCheck,
    refreshNow: refreshAll,
    setPopupsEnabled: (enabled: boolean) => {
      popupsEnabled = enabled;
    },
    getSidebarViewModel: () => sidebarProvider.getLastViewModel(),
    measureSidebarLayout: (timeoutMs?: number) =>
      sidebarProvider.measureLayout(timeoutMs),
    isSidebarVisible: () => sidebarProvider.isViewVisible(),
    openSidebar: async () => {
      await vscode.commands.executeCommand("lordOfAgent.sidebar.focus");
    },
    sidebarProvider,
    monitorPanel,
    settingsPanel,
    attachFlow,
    previewManager,
    notificationManager,
    terminalManager,
    openMonitor: () => monitorPanel.open(),
    openSettings: (deepLink?: SettingsDeepLink) => settingsPanel.open(deepLink),
    getMonitorViewModel: () => monitorPanel.getLastViewModel(),
    measureMonitorLayout: (timeoutMs?: number) =>
      monitorPanel.measureLayout(timeoutMs),
    getLastFlashResults: () => notificationManager.getLastFlashResults(),
    openPreview: async (opts: OpenPreviewOptions) => {
      await previewManager.open({
        ...opts,
        onStateChanged: async () => {
          await refreshAll({ allowPopups: false });
        },
      });
    },
  };
}

export function deactivate(): void {
  // Disposables are cleaned up via context.subscriptions.
}

const SKILL_DIFF_SCHEME = "loa-skill-diff";
let skillDiffText = "";
let skillDiffProviderRegistered = false;

/** Mention kept local skills; open the diff only on request, as a read-only document. */
async function offerSkillDiffs(
  message: string,
  diffs: Array<{ rel_path?: string; diff?: string }>
): Promise<void> {
  const choice = await vscode.window.showInformationMessage(message, "查看差异");
  if (choice !== "查看差异") {
    return;
  }
  skillDiffText = diffs
    .map((d) => `=== ${d.rel_path ?? "SKILL.md"}（本地版本已保留） ===\n${d.diff ?? ""}`)
    .join("\n\n");
  if (!skillDiffProviderRegistered) {
    vscode.workspace.registerTextDocumentContentProvider(SKILL_DIFF_SCHEME, {
      provideTextDocumentContent: () => skillDiffText,
    });
    skillDiffProviderRegistered = true;
  }
  const uri = vscode.Uri.parse(`${SKILL_DIFF_SCHEME}:skills.diff?${Date.now()}`);
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.languages.setTextDocumentLanguage(doc, "diff");
  await vscode.window.showTextDocument(doc, { preview: true });
}
