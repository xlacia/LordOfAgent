import { execFile } from "child_process";
import * as vscode from "vscode";
import { HubClient } from "./hubClient";
import { MonitorPanelManager } from "./monitorPanel";
import { recordPerfCounter } from "./perfCounters";
import { getExtensionPlatform, WINDOWS_TOAST_PS_SCRIPT } from "./platform";
import { PreviewPanelManager } from "./previewPanel";
import {
  LoaReadOnlyContentProvider,
  openTaskOutputReadOnly,
} from "./readonlyViewer";
import { TerminalManager, getCliIconUri } from "./terminalManager";
import {
  BatchRecord,
  FlashWindowResult,
  HubState,
  SessionRecord,
  TaskRecord,
  TaskStatus,
} from "./types";
import {
  buildPendingBatchesList,
  buildStatusBarViewModel,
  computePendingSummary,
  computeTaskCompletionTransitions,
  findBatchById,
  findUnconfirmedBatches,
  formatCoreRestartWarningMessage,
  formatReceiptChipText,
  formatTurnRangeLabel,
  getCanonicalCliLabel,
  getEffectiveTaskStatus,
  getStatusBadgeSpec,
  isTaskOrphanSession,
  isTaskUserOwned,
  resolveLivePendingReopenTerminal,
  resolveSessionDisplayLabel,
  resolveTargetTerminalBackend,
  shouldMarkMissingUnconfirmedOnReverify,
  StatusBarItemModel,
  TaskCompletionTransitions,
} from "./viewModel";

export { WINDOWS_TOAST_PS_SCRIPT };

export function buildWindowsToastInvocation(
  title: string,
  body: string
): {
  command: string;
  args: string[];
  envOverrides: Record<string, string>;
} {
  return getExtensionPlatform().buildToastInvocation(title, body);
}

export function formatReceiptDocument(batch: BatchRecord): string {
  const lines: string[] = [
    `# 交接回执 · ${batch.target_label}`,
    "",
    `- 批次 ID：\`${batch.batch_id}\``,
    `- 目标会话：\`${batch.target_key}\``,
    `- 状态：${formatReceiptChipText(batch.status, null)}`,
    "",
  ];
  for (const item of batch.items ?? []) {
    lines.push(
      `## ${item.source_label} · ${formatTurnRangeLabel(item.turns)}（\`${item.item_id}\`）`
    );
    lines.push(
      `- 条目状态：${formatReceiptChipText(item.item_status, item.attached_turn)}`
    );
    lines.push("");
    lines.push("```text");
    lines.push(item.rendered_text ?? "");
    lines.push("```");
    lines.push("");
  }
  return lines.join("\n");
}

export class NotificationManager implements vscode.Disposable {
  private readonly primaryBar: vscode.StatusBarItem;
  private readonly pendingBatchesBar: vscode.StatusBarItem;
  private readonly yourTurnBar: vscode.StatusBarItem;
  private readonly approvalsBar: vscode.StatusBarItem;
  private readonly nextShortcutBar: vscode.StatusBarItem;
  private readonly openApprovalPopups = new Set<string>();
  private readonly notifiedApprovals = new Set<string>();
  private prevTaskStatuses: Map<string, TaskStatus> | null = null;
  private prevAttentionEventIds: Map<string, string | null> | null = null;
  private readonly notifiedTaskIds = new Set<string>();
  private readonly flashedEventKeys = new Set<string>();
  private readonly lastFlashResults: FlashWindowResult[] = [];
  private readonly pendingFlashCancelers = new Set<() => void>();
  private readonly pendingFlashPromises = new Set<Promise<void>>();
  private isWindowFocused = false;
  private disposed = false;
  private coreRestartWarning: string | null = null;
  private coreRestartExtensionVersion: string | null = null;
  private coreRestartCoreVersion: string | null = null;
  private coreRestartAcceptedInstallVersion: string | null = null;
  private coreRestartWarningNotified = false;
  private lastOpenedPendingQuickPick: vscode.QuickPick<vscode.QuickPickItem> | null =
    null;
  private previewManager?: PreviewPanelManager;
  private monitorPanel?: MonitorPanelManager;
  private readonlyProvider?: LoaReadOnlyContentProvider | null;
  private onStateChanged?: () => Promise<void>;
  private onClearTaskUnread?: (taskId: string) => void;
  private readonly flashTieBreakDelaysMs: {
    cardOwner: number;
    focused: number;
    fallback: number;
  };

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly hubClient: HubClient,
    private readonly terminalManager: TerminalManager,
    options?: {
      previewManager?: PreviewPanelManager;
      monitorPanel?: MonitorPanelManager;
      readonlyProvider?: LoaReadOnlyContentProvider | null;
      onStateChanged?: () => Promise<void>;
      onClearTaskUnread?: (taskId: string) => void;
      flashTieBreakDelaysMs?: {
        cardOwner: number;
        focused: number;
        fallback: number;
      };
    }
  ) {
    this.previewManager = options?.previewManager;
    this.monitorPanel = options?.monitorPanel;
    this.readonlyProvider = options?.readonlyProvider;
    this.onStateChanged = options?.onStateChanged;
    this.onClearTaskUnread = options?.onClearTaskUnread;
    this.flashTieBreakDelaysMs = options?.flashTieBreakDelaysMs ?? {
      cardOwner: 0,
      focused: 150,
      fallback: 300,
    };
    this.isWindowFocused = Boolean(
      (vscode.window as { state?: { focused?: boolean } }).state?.focused
    );
    this.primaryBar = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Left,
      100
    );
    this.pendingBatchesBar = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Left,
      99
    );
    this.yourTurnBar = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      103
    );
    this.approvalsBar = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      102
    );
    this.nextShortcutBar = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      101
    );
  }

  setPreviewManager(previewManager: PreviewPanelManager): void {
    this.previewManager = previewManager;
  }

  setMonitorPanel(monitorPanel: MonitorPanelManager): void {
    this.monitorPanel = monitorPanel;
  }

  setWindowFocused(focused: boolean): void {
    this.isWindowFocused = Boolean(focused);
  }

  setOnStateChanged(cb: () => Promise<void>): void {
    this.onStateChanged = cb;
  }

  setOnClearTaskUnread(cb: (taskId: string) => void): void {
    this.onClearTaskUnread = cb;
  }

  setReadOnlyProvider(provider: LoaReadOnlyContentProvider | null): void {
    this.readonlyProvider = provider;
  }

  getLastFlashResults(): FlashWindowResult[] {
    return [...this.lastFlashResults];
  }

  async awaitPendingFlashes(): Promise<void> {
    while (this.pendingFlashPromises.size > 0) {
      await Promise.all(Array.from(this.pendingFlashPromises));
    }
  }

  private recordFlashResult(res: FlashWindowResult): void {
    this.lastFlashResults.push(res);
    while (this.lastFlashResults.length > 50) {
      this.lastFlashResults.shift();
    }
  }

  private scheduleTaskbarFlash(
    task: TaskRecord,
    state: HubState,
    ownsCard: boolean,
    eventKey: string,
    delayMs: number
  ): void {
    const flashFn = (this.hubClient as Partial<HubClient>).flashWindow;
    if (typeof flashFn !== "function" || this.disposed) {
      return;
    }

    const p = (async () => {
      if (delayMs > 0) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (!settled) {
              settled = true;
              this.pendingFlashCancelers.delete(cancel);
              resolve();
            }
          };
          const timer = setTimeout(finish, delayMs);
          const cancel = () => {
            clearTimeout(timer);
            finish();
          };
          this.pendingFlashCancelers.add(cancel);
        });
      }
      if (this.disposed) {
        return;
      }

      // Audit §15: Snapshot-first flash claim check so already-claimed events skip hub writes.
      try {
        const preLatest = this.hubClient.readSnapshot();
        const existingFlash = !preLatest.corrupt
          ? preLatest.state.flash_events?.[eventKey]
          : undefined;
        if (existingFlash) {
          const monOpen = Boolean(this.monitorPanel?.isOpen());
          const monDone = existingFlash.monitor_flashed === true;
          if (!monOpen || monDone) {
            recordPerfCounter("flashClaimsSkipped", 1);
            return;
          }
        }
      } catch {
        // Fall through to hub flashWindow on read error
      }

      const cardTabTitles =
        ownsCard &&
        task.card_id &&
        typeof this.terminalManager.getCardWindowTabTitles === "function"
          ? this.terminalManager.getCardWindowTabTitles(task.card_id)
          : [];
      const wtCriteria =
        ownsCard &&
        task.card_id &&
        typeof this.terminalManager.getCardWtTabTitles === "function"
          ? this.terminalManager.getCardWtTabTitles(task.card_id, state)
          : { wtTabTitles: [] };
      const workspaceName = vscode.workspace?.name ?? "";

      const res = await flashFn.call(this.hubClient, {
        pid: process.pid,
        workspaceName,
        cardTabTitles,
        wtTabTitles: wtCriteria.wtTabTitles,
        wtWindowName: wtCriteria.wtWindowName,
        cardId: task.card_id ?? undefined,
        monitorTitle: MonitorPanelManager.panelTitle,
        eventKey,
      });
      this.recordFlashResult(res);

      if (this.disposed) {
        return;
      }
      if (res.ok && res.deduped && this.monitorPanel?.isOpen()) {
        let alreadyMonitorFlashed =
          state.flash_events?.[eventKey]?.monitor_flashed === true;
        if (!alreadyMonitorFlashed) {
          try {
            const latest = this.hubClient.readSnapshot();
            if (
              !latest.corrupt &&
              latest.state.flash_events?.[eventKey]?.monitor_flashed === true
            ) {
              alreadyMonitorFlashed = true;
            }
          } catch {
            // Fall back to passed state snapshot.
          }
        }
        if (!alreadyMonitorFlashed) {
          const monitorRes = await flashFn.call(this.hubClient, {
            pid: process.pid,
            monitorTitle: MonitorPanelManager.panelTitle,
            eventKey,
            monitorOnly: true,
          });
          this.recordFlashResult(monitorRes);
        }
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        this.pendingFlashPromises.delete(p);
      });

    this.pendingFlashPromises.add(p);
  }

  processTaskTransitions(
    state: HubState,
    windowCardIds: ReadonlySet<string>,
    options?: { allowPopups?: boolean }
  ): TaskCompletionTransitions {
    const transitions = computeTaskCompletionTransitions(
      this.prevTaskStatuses,
      state,
      windowCardIds,
      this.notifiedTaskIds,
      this.prevAttentionEventIds
    );
    this.prevTaskStatuses = transitions.nextStatuses;
    this.prevAttentionEventIds = transitions.nextAttentionEventIds;

    for (const [tid, st] of transitions.nextStatuses.entries()) {
      if (st === "queued" || st === "running") {
        this.notifiedTaskIds.delete(tid);
      }
    }

    if (options?.allowPopups !== false) {
      const cfg = vscode.workspace?.getConfiguration?.("lordOfAgent");
      const flashTaskbar = cfg ? cfg.get<boolean>("flashTaskbar", true) : true;
      const taskNotifications = cfg
        ? cfg.get<boolean>("taskNotifications", false)
        : false;

      if (flashTaskbar) {
        for (const task of transitions.attentionEvents) {
          const effStatus = getEffectiveTaskStatus(task);
          const isWaitAttention =
            effStatus === "waiting_approval" || effStatus === "waiting_user";
          if (!isWaitAttention && !isTaskUserOwned(state, task)) {
            continue;
          }
          const cleanAttentionId =
            typeof task.attention_event_id === "string" &&
            task.attention_event_id.trim()
              ? task.attention_event_id.trim()
              : "";
          const eventKey =
            cleanAttentionId ||
            `${task.task_id}:${effStatus}:${
              task.ended_at || task.updated_at || "0"
            }`;
          if (this.flashedEventKeys.has(eventKey)) {
            continue;
          }
          this.flashedEventKeys.add(eventKey);
          if (this.flashedEventKeys.size > 512) {
            const oldest = this.flashedEventKeys.values().next().value;
            if (oldest !== undefined) {
              this.flashedEventKeys.delete(oldest);
            }
          }

          const ownsCard = Boolean(
            task.card_id && windowCardIds.has(task.card_id)
          );
          const delayMs = ownsCard
            ? this.flashTieBreakDelaysMs.cardOwner
            : this.isWindowFocused
            ? this.flashTieBreakDelaysMs.focused
            : this.flashTieBreakDelaysMs.fallback;
          this.scheduleTaskbarFlash(task, state, ownsCard, eventKey, delayMs);
        }
      }

      if (taskNotifications) {
        for (const task of transitions.notificationsToFire) {
          if (!isTaskUserOwned(state, task)) {
            continue;
          }
          this.notifiedTaskIds.add(task.task_id);
          if (task.status === "completed" || task.status === "failed") {
            this.openTaskCompletionPopup(task);
          }
        }
      }
    }
    return transitions;
  }

  private openTaskCompletionPopup(task: TaskRecord): void {
    const title = (task.title || "").trim() || task.task_id;
    const cliName = getCanonicalCliLabel(task.cli);
    const prefix = `后台任务（${cliName}）`;
    const isFailed = task.status === "failed";
    const statusIcon = isFailed
      ? getStatusBadgeSpec("failed").symbol
      : getStatusBadgeSpec("completed").symbol;
    const message = isFailed
      ? `${statusIcon} ${prefix}失败：${title}${
          task.error_reason ? `（${task.error_reason}）` : ""
        }`
      : `${statusIcon} ${prefix}完成：${title}`;

    void (async () => {
      try {
        const choice = isFailed
          ? await vscode.window.showWarningMessage(message, "查看结果")
          : await vscode.window.showInformationMessage(message, "查看结果");
        if (choice === "查看结果") {
          this.onClearTaskUnread?.(task.task_id);
          const snap = this.hubClient.readSnapshot().state;
          const latestTask = snap.tasks?.[task.task_id] ?? task;
          await openTaskOutputReadOnly(latestTask, snap, {
            provider: this.readonlyProvider,
            preferResult: true,
          });
          await this.onStateChanged?.();
        }
      } catch {
        // Ignore popup/viewer errors.
      }
    })();
  }

  setCoreRestartWarning(
    reason: string | null,
    options?: {
      allowPopups?: boolean;
      extensionVersion?: string | null;
      coreVersion?: string | null;
      acceptedInstallVersion?: string | null;
    }
  ): void {
    const normalized = reason && reason.trim() ? reason.trim() : null;
    const wasNull = this.coreRestartWarning === null;
    this.coreRestartWarning = normalized;
    if (!normalized) {
      this.coreRestartExtensionVersion = null;
      this.coreRestartCoreVersion = null;
      this.coreRestartAcceptedInstallVersion = null;
      this.coreRestartWarningNotified = false;
      return;
    }
    const normOpt = (v: string | null | undefined): string | null =>
      typeof v === "string" && v.trim() ? v.trim() : null;
    this.coreRestartExtensionVersion = normOpt(options?.extensionVersion);
    this.coreRestartCoreVersion = normOpt(options?.coreVersion);
    this.coreRestartAcceptedInstallVersion = normOpt(
      options?.acceptedInstallVersion
    );
    if (
      wasNull &&
      !this.coreRestartWarningNotified &&
      options?.allowPopups !== false
    ) {
      this.coreRestartWarningNotified = true;
      this.openCoreRestartPopup();
    }
  }

  private openCoreRestartPopup(): void {
    const baseReason =
      this.coreRestartWarning ?? "核心运行时版本与当前插件不兼容，需重启插件。";
    const message = formatCoreRestartWarningMessage(
      baseReason,
      this.coreRestartExtensionVersion,
      this.coreRestartCoreVersion
    );
    const acceptedVer = this.coreRestartAcceptedInstallVersion;
    const installButton = acceptedVer
      ? `安装已验收版本 ${acceptedVer}`
      : null;
    const buttons = installButton ? ["重启插件", installButton] : ["重启插件"];

    void (async () => {
      try {
        const choice = await vscode.window.showWarningMessage(
          message,
          ...buttons
        );
        if (choice === "重启插件") {
          await vscode.commands.executeCommand(
            "workbench.action.restartExtensionHost"
          );
        } else if (installButton && choice === installButton) {
          await vscode.commands.executeCommand("lordOfAgent.hotUpdate");
        }
      } catch {
        // Ignore popup/command errors.
      }
    })();
  }

  private applyStatusItem(
    bar: vscode.StatusBarItem,
    model: StatusBarItemModel
  ): void {
    if (!model.visible) {
      bar.hide();
      return;
    }
    bar.text = model.text;
    bar.tooltip = model.tooltip;
    bar.command = model.command;
    if (model.backgroundKind === "warning") {
      bar.backgroundColor = new vscode.ThemeColor(
        "statusBarItem.warningBackground"
      );
      bar.color = undefined;
    } else {
      bar.backgroundColor = undefined;
      bar.color = model.color;
    }
    bar.show();
  }

  updateFromState(
    state: HubState,
    activeTargetKey: string | null,
    options?: { allowPopups?: boolean }
  ): void {
    const vm = buildStatusBarViewModel(
      state,
      activeTargetKey,
      Date.now(),
      this.coreRestartWarning,
      {
        extensionVersion: this.coreRestartExtensionVersion,
        coreVersion: this.coreRestartCoreVersion,
      }
    );
    this.applyStatusItem(this.primaryBar, vm.primary);
    this.applyStatusItem(this.pendingBatchesBar, vm.pendingBatches);
    this.applyStatusItem(this.yourTurnBar, vm.yourTurn);
    this.applyStatusItem(this.approvalsBar, vm.approvals);
    this.applyStatusItem(this.nextShortcutBar, vm.nextShortcut);

    if (options?.allowPopups !== false) {
      this.syncApprovalPopups(state);
    }
  }

  private syncApprovalPopups(state: HubState): void {
    for (const [skey, sess] of Object.entries(state.sessions)) {
      if (!sess) {
        continue;
      }
      if (isTaskOrphanSession(state, sess)) {
        this.notifiedApprovals.delete(skey);
        continue;
      }
      const isPendingApproval =
        !sess.closed &&
        sess.status !== "closed" &&
        sess.cli !== "agy" &&
        (sess.approval_pending || sess.status === "waiting_for_approval");

      if (!isPendingApproval) {
        this.notifiedApprovals.delete(skey);
        continue;
      }
      if (
        this.openApprovalPopups.has(skey) ||
        this.notifiedApprovals.has(skey)
      ) {
        continue;
      }
      this.notifiedApprovals.add(skey);
      this.openApprovalPopup(sess);
    }
  }

  hasOpenApprovalPopup(sessionKey: string): boolean {
    return this.openApprovalPopups.has(sessionKey);
  }

  private openApprovalPopup(sess: SessionRecord): void {
    this.openApprovalPopups.add(sess.session_key);
    const snap = this.hubClient.readSnapshot().state;
    const livePendingReopen = resolveLivePendingReopenTerminal(snap, sess);
    const isUnbound =
      !livePendingReopen && (sess.binding_state === "unbound" || !sess.term_id);
    const displayLabel = resolveSessionDisplayLabel(sess);
    const badgeText = getStatusBadgeSpec("waiting_approval", {
      shortWordOverride: "待审批",
    }).text;
    const message = isUnbound
      ? `${badgeText} · ${displayLabel} · 未绑定${
          sess.approval_summary ? `（${sess.approval_summary}）` : ""
        }`
      : `${badgeText} · ${displayLabel}${
          sess.approval_summary ? `：${sess.approval_summary}` : ""
        }`;
    const actionLabel = isUnbound ? "绑定终端…" : "查看终端";

    const cfg = vscode.workspace.getConfiguration("lordOfAgent");
    if (cfg.get<boolean>("enableSound", false)) {
      this.playSystemSound();
    }
    if (cfg.get<boolean>("enableWindowsToast", false)) {
      this.showWindowsToast("LoA · 等待审批", message);
    }

    void (async () => {
      try {
        const choice = await vscode.window.showWarningMessage(message, actionLabel);
        if (choice === actionLabel) {
          await this.terminalManager.focusSession(sess.session_key);
        }
      } catch {
        // Ignore popup/focus errors; finally always clears tracking state.
      } finally {
        this.openApprovalPopups.delete(sess.session_key);
      }
    })();
  }

  private playSystemSound(): void {
    if (process.platform !== "win32") {
      return;
    }
    getExtensionPlatform().playApprovalSound();
  }

  private showWindowsToast(title: string, body: string): void {
    if (process.platform !== "win32") {
      return;
    }
    const inv = getExtensionPlatform().buildToastInvocation(title, body);
    if (!inv.command) {
      return;
    }
    execFile(
      inv.command,
      inv.args,
      {
        windowsHide: true,
        env: {
          ...process.env,
          ...inv.envOverrides,
        },
      },
      () => undefined
    );
  }

  async openNextPending(options?: { ignoreFocusOut?: boolean }): Promise<void> {
    const state = this.hubClient.readSnapshot().state;
    const summary = computePendingSummary(state);

    if (summary.totalCount === 0) {
      void vscode.window.showInformationMessage("当前没有待处理的审批或回复。");
      return;
    }

    if (summary.totalCount === 1) {
      const only = summary.items[0];
      await this.terminalManager.focusSession(only.sessionKey);
      return;
    }

    const qp = vscode.window.createQuickPick<
      vscode.QuickPickItem & { sessionKey: string }
    >();
    this.lastOpenedPendingQuickPick = qp;
    qp.ignoreFocusOut = Boolean(options?.ignoreFocusOut);
    qp.title = `待处理 · ${summary.totalCount}`;
    qp.placeholder = "选择一项跳转到对应终端（未绑定会话先选终端绑定）";
    qp.items = summary.items.map((item) => ({
      label: item.quickPickLabel,
      description: item.quickPickDescription,
      detail: item.detail,
      iconPath: getCliIconUri(this.extensionUri, item.cli),
      sessionKey: item.sessionKey,
    }));
    if (qp.items.length > 0) {
      qp.activeItems = [qp.items[0]];
    }

    const acceptDisposable = qp.onDidAccept(async () => {
      const chosen = qp.selectedItems[0];
      qp.hide();
      if (chosen) {
        await this.terminalManager.focusSession(chosen.sessionKey);
      }
    });
    const hideDisposable = qp.onDidHide(() => {
      acceptDisposable.dispose();
      hideDisposable.dispose();
      qp.dispose();
      if (this.lastOpenedPendingQuickPick === qp) {
        this.lastOpenedPendingQuickPick = null;
      }
    });
    qp.show();
  }

  hidePendingQuickPick(): void {
    this.lastOpenedPendingQuickPick?.hide();
  }

  async executeReceiptAction(
    batchId: string,
    targetLabel: string,
    action: "view" | "reverify" | "copy" | "dismiss"
  ): Promise<void> {
    if (action === "view") {
      const shown = await this.hubClient.batchShowById(batchId);
      if (!shown.ok || !shown.batch) {
        void vscode.window.showWarningMessage(
          `未找到批次 ${batchId}：${shown.ok ? "无记录" : shown.message}`
        );
        return;
      }
      const doc = await vscode.workspace.openTextDocument({
        language: "markdown",
        content: formatReceiptDocument(shown.batch),
      });
      await vscode.window.showTextDocument(doc, { preview: true });
      return;
    }
    if (action === "reverify") {
      const batch = findBatchById(this.hubClient.readSnapshot().state, batchId);
      const markMissingUnconfirmed = shouldMarkMissingUnconfirmedOnReverify(batch);
      const res = await this.hubClient.batchVerifyById(
        batchId,
        markMissingUnconfirmed
      );
      if (res.ok && res.all_attached) {
        void vscode.window.showInformationMessage(
          `已确认 ${targetLabel}（${batchId}）的交接记录。`
        );
      } else if (res.ok) {
        if (!markMissingUnconfirmed) {
          void vscode.window.showInformationMessage(
            "暂未在记录中看到全部标记，批次将继续保持核对中等待本轮结束。"
          );
        } else {
          void vscode.window.showWarningMessage(
            `仍未在 ${targetLabel}（${batchId}）记录中找到全部标记，可手动复制或不再等待。`
          );
        }
      } else {
        void vscode.window.showErrorMessage(`核对失败：${res.message}`);
      }
      return;
    }
    if (action === "copy") {
      const copied = await this.hubClient.batchCopyById(batchId);
      if (copied.ok) {
        await vscode.env.clipboard.writeText(copied.text);
        void vscode.window.showInformationMessage(
          `已将批次 ${batchId} 的原文复制到剪贴板。`
        );
      } else {
        void vscode.window.showErrorMessage(`复制失败：${copied.message}`);
      }
      return;
    }
    const dismissed = await this.hubClient.batchDismissReceipt(batchId);
    if (dismissed.ok) {
      void vscode.window.showInformationMessage(
        `已停止等待批次 ${batchId}（未改动现有待附批次）。`
      );
    } else {
      void vscode.window.showWarningMessage(`无法取消等待：${dismissed.message}`);
    }
  }

  async handleUnconfirmed(): Promise<void> {
    const state = this.hubClient.readSnapshot().state;
    const unconfirmed = findUnconfirmedBatches(state);
    if (unconfirmed.length === 0) {
      void vscode.window.showInformationMessage("当前没有未确认的交接条目。");
      return;
    }

    let batch = unconfirmed[0];
    if (unconfirmed.length > 1) {
      const batchPick = await vscode.window.showQuickPick(
        unconfirmed.map((b) => ({
          label: `${b.target_label} · ${b.batch_id}`,
          description: b.items
            .map((it) => `${it.source_label} ${formatTurnRangeLabel(it.turns)}`)
            .join("、"),
          detail: `目标 ${b.target_key} · 批次 ${b.batch_id}`,
          batchId: b.batch_id,
          targetKey: b.target_key,
          batch: b,
        })),
        {
          title: `选择要处理的未确认批次（共 ${unconfirmed.length} 批）`,
          placeHolder: "每批按独立 batch_id 处理，不影响后续已暂存的待附内容",
        }
      );
      if (!batchPick) {
        return;
      }
      batch = batchPick.batch;
    }

    const batchId = batch.batch_id;
    const targetKey = batch.target_key;
    const picked = await vscode.window.showQuickPick(
      [
        {
          label: "查看",
          description: `查看批次 ${batchId} 的原文与交接状态`,
          action: "view" as const,
          batchId,
          targetKey,
        },
        {
          label: "重新核对",
          description: `仅检查 ${batch.target_label} 记录中是否已出现批次 ${batchId} 的标记（不自动重发）`,
          action: "reverify" as const,
          batchId,
          targetKey,
        },
        {
          label: "复制为文本",
          description: `仅复制批次 ${batchId} 的内容到剪贴板，由你手动决定是否贴入`,
          action: "copy" as const,
          batchId,
          targetKey,
        },
        {
          label: "不再等待",
          description: `从待核对列表中移除回执 ${batchId}（不删除新的待附批次）`,
          action: "dismiss" as const,
          batchId,
          targetKey,
        },
      ],
      {
        title: `交接未确认 · ${batch.target_label}（${batchId}）`,
        placeHolder: "未确认条目不会自动重发，请选择处理方式",
      }
    );
    if (!picked) {
      return;
    }

    await this.executeReceiptAction(
      picked.batchId,
      batch.target_label,
      picked.action
    );
  }

  async showPendingBatches(options?: {
    ignoreFocusOut?: boolean;
  }): Promise<void> {
    const state = this.hubClient.readSnapshot().state;
    const entries = buildPendingBatchesList(state);
    if (entries.length === 0) {
      void vscode.window.showInformationMessage("当前没有待附或待核对批次。");
      return;
    }

    const pickItems: (vscode.QuickPickItem & {
      entry?: (typeof entries)[number];
    })[] = [];
    const stagedEntries = entries.filter((e) => e.kind === "staged");
    const claimedEntries = entries.filter((e) => e.kind === "claimed");

    if (stagedEntries.length > 0) {
      pickItems.push({
        kind: vscode.QuickPickItemKind.Separator,
        label: "待附批次（下一次发给目标时自动带上）",
      });
      for (const e of stagedEntries) {
        pickItems.push({
          label: e.summaryLabel,
          description: e.description,
          detail: e.detail,
          iconPath: getCliIconUri(this.extensionUri, e.targetCli),
          entry: e,
        });
      }
    }
    if (claimedEntries.length > 0) {
      pickItems.push({
        kind: vscode.QuickPickItemKind.Separator,
        label: "已提交 · 待核对 / 未确认（不可撤销）",
      });
      for (const e of claimedEntries) {
        pickItems.push({
          label: e.summaryLabel,
          description: e.description,
          detail: e.detail,
          iconPath: getCliIconUri(this.extensionUri, e.targetCli),
          entry: e,
        });
      }
    }

    const picked = await vscode.window.showQuickPick(pickItems, {
      title: `待附 ${stagedEntries.length}${
        claimedEntries.length > 0 ? ` · 核对 ${claimedEntries.length}` : ""
      }`,
      placeHolder: "选择一条查看预览、修改或撤销（已认领批次仅支持核对与复制）",
      ignoreFocusOut: Boolean(options?.ignoreFocusOut),
      matchOnDescription: true,
      matchOnDetail: true,
    });
    const chosenEntry = picked?.entry;
    if (!chosenEntry) {
      return;
    }

    if (chosenEntry.kind === "claimed") {
      const claimedActions: Array<
        vscode.QuickPickItem & {
          action: "view" | "reverify" | "copy" | "dismiss";
        }
      > = [
        {
          label: "查看",
          description: `查看批次 ${chosenEntry.batchId} 的回执与原文`,
          action: "view",
        },
        {
          label: "重新核对",
          description: `检查 ${chosenEntry.targetLabel} 记录中是否已确认附上`,
          action: "reverify",
        },
        {
          label: "复制为文本",
          description: `复制批次 ${chosenEntry.batchId} 的全文到剪贴板`,
          action: "copy",
        },
      ];
      if (chosenEntry.status === "unconfirmed") {
        claimedActions.push({
          label: "不再等待",
          description: `从待核对列表中移除回执 ${chosenEntry.batchId}`,
          action: "dismiss",
        });
      }

      const actionPick = await vscode.window.showQuickPick(claimedActions, {
        title: `已提交批次 · ${chosenEntry.targetLabel}（${chosenEntry.batchId}）`,
        placeHolder:
          chosenEntry.status === "unconfirmed"
            ? "已进入发送核对流程的批次不可撤销；未确认后可查看/重新核对/复制/不再等待"
            : "核对中仅支持查看/重新核对/复制；超时未确认后可选择“不再等待”",
        ignoreFocusOut: Boolean(options?.ignoreFocusOut),
      });
      if (!actionPick) {
        return;
      }
      await this.executeReceiptAction(
        chosenEntry.batchId,
        chosenEntry.targetLabel,
        actionPick.action
      );
      await this.onStateChanged?.();
      return;
    }

    const batchRec = state.batches[chosenEntry.targetKey];
    const expectedBatchId = batchRec?.batch_id ?? chosenEntry.batchId;
    const expectedRevision = batchRec?.revision ?? chosenEntry.revision ?? 1;
    const isWtTarget =
      resolveTargetTerminalBackend(
        state,
        chosenEntry.targetKey,
        batchRec?.target_term_id
      ) === "windowsTerminal";

    if (chosenEntry.items.length > 1) {
      interface MultiActionItem extends vscode.QuickPickItem {
        act?:
          | "reconfirm"
          | "view_batch"
          | "copy_batch"
          | "preview_item"
          | "edit_item"
          | "unstage_item"
          | "reopen"
          | "unstage_batch";
        itemId?: string;
      }
      const multiActions: MultiActionItem[] = [
        ...(batchRec?.needs_reconfirm
          ? [
              {
                label: "需要重新确认",
                description:
                  batchRec.policy_blocked_reason ||
                  "策略或会话归属已变更，确认由你本人重新放行",
                act: "reconfirm" as const,
              },
            ]
          : []),
        {
          label: "整批只读预览",
          description: `${chosenEntry.targetLabel} · 合并查看全部 ${chosenEntry.items.length} 项内容`,
          act: "view_batch",
        },
      ];
      if (isWtTarget) {
        multiActions.push({
          label: "复制为文本",
          description:
            "Windows Terminal 不支持直接预填，可复制全文手动粘贴",
          act: "copy_batch",
        });
      }
      for (const it of chosenEntry.items) {
        multiActions.push(
          {
            kind: vscode.QuickPickItemKind.Separator,
            label: `${it.sourceLabel}（${it.sourceCardName}） · ${it.turnsText}`,
          },
          {
            label: `预览：${it.sourceLabel} ${it.turnsText}`,
            description: `${it.modeLabel} · ${it.budgetText}`,
            act: "preview_item",
            itemId: it.itemId,
          },
          {
            label: `修改：${it.sourceLabel} ${it.turnsText}`,
            description: "打开可编辑预览修改轮次或形态",
            act: "edit_item",
            itemId: it.itemId,
          },
          {
            label: `撤销：${it.sourceLabel} ${it.turnsText}`,
            description: "仅从本批撤销这一项",
            act: "unstage_item",
            itemId: it.itemId,
          }
        );
      }
      multiActions.push({
        kind: vscode.QuickPickItemKind.Separator,
        label: "整批操作",
      });
      if (chosenEntry.targetClosed) {
        multiActions.push({
          label: "打开原终端",
          description: "重启原目标终端（打开后待附会自动跟过去）",
          act: "reopen",
        });
      }
      multiActions.push({
        label: "撤销整批",
        description: `撤销 ${chosenEntry.targetLabel} 上的全部 ${chosenEntry.items.length} 项待附内容`,
        act: "unstage_batch",
      });

      const pickedAct = await vscode.window.showQuickPick(multiActions, {
        title: `待附 · ${chosenEntry.targetLabel}（共 ${chosenEntry.items.length} 项）`,
        placeHolder: chosenEntry.detail,
        ignoreFocusOut: Boolean(options?.ignoreFocusOut),
      });
      if (!pickedAct?.act) {
        return;
      }

      if (pickedAct.act === "reconfirm") {
        const reconf = await this.hubClient.batchReconfirm(
          chosenEntry.targetKey,
          { expectedBatchId, expectedRevision }
        );
        if (!reconf.ok) {
          void vscode.window.showWarningMessage(
            `重新确认失败：${reconf.message}`
          );
        } else {
          void vscode.window.showInformationMessage(
            "已重新确认该待附批次，下次发消息时将自动附上。"
          );
        }
        await this.onStateChanged?.();
        return;
      }
      if (pickedAct.act === "view_batch") {
        await this.executeReceiptAction(
          chosenEntry.batchId,
          chosenEntry.targetLabel,
          "view"
        );
        return;
      }
      if (pickedAct.act === "copy_batch") {
        await this.executeReceiptAction(
          chosenEntry.batchId,
          chosenEntry.targetLabel,
          "copy"
        );
        return;
      }
      if (pickedAct.act === "preview_item" && pickedAct.itemId) {
        if (this.previewManager) {
          await this.previewManager.openStagedItemPreview(
            chosenEntry.batchId,
            pickedAct.itemId,
            {
              targetKey: chosenEntry.targetKey,
              onStateChanged: this.onStateChanged,
            }
          );
        } else {
          await this.executeReceiptAction(
            chosenEntry.batchId,
            chosenEntry.targetLabel,
            "view"
          );
        }
        return;
      }
      if (pickedAct.act === "edit_item" && pickedAct.itemId) {
        const rawItem = batchRec?.items.find(
          (it) => it.item_id === pickedAct.itemId
        );
        if (this.previewManager && rawItem && batchRec) {
          await this.previewManager.open({
            sourceKey: rawItem.source_key,
            targetKey: chosenEntry.targetKey,
            mode: rawItem.mode,
            turns: [...rawItem.turns],
            neutralPrompt: rawItem.neutral_prompt,
            evidenceFiles: rawItem.evidence_files,
            editingBatchId: batchRec.batch_id,
            editingItemId: rawItem.item_id,
            sourceTurnCountAtStage: rawItem.source_turn_count_at_stage,
            onStateChanged: this.onStateChanged,
          });
        }
        return;
      }
      if (pickedAct.act === "reopen") {
        await this.terminalManager.reopenSession(chosenEntry.targetKey);
        await this.onStateChanged?.();
        return;
      }

      const res =
        pickedAct.act === "unstage_item" && pickedAct.itemId
          ? await this.hubClient.unstage({
              target: chosenEntry.targetKey,
              itemId: pickedAct.itemId,
              expectedBatchId,
              expectedRevision,
            })
          : await this.hubClient.unstage({
              target: chosenEntry.targetKey,
              all: true,
              expectedBatchId,
              expectedRevision,
            });
      if (!res.ok) {
        if (res.error === "batch_changed") {
          void vscode.window.showWarningMessage(
            "待附批次在操作前已发生变化，请重新确认后再试。"
          );
        } else {
          void vscode.window.showErrorMessage(`撤销待附失败：${res.message}`);
        }
      }
      await this.onStateChanged?.();
      return;
    }

    const firstItem = chosenEntry.items[0];
    const rawItem = firstItem
      ? batchRec?.items.find((it) => it.item_id === firstItem.itemId)
      : batchRec?.items[0];
    const actions: (vscode.QuickPickItem & {
      act: "reconfirm" | "preview" | "edit" | "copy_batch" | "unstage" | "reopen";
    })[] = [
      ...(batchRec?.needs_reconfirm
        ? [
            {
              label: "需要重新确认",
              description:
                batchRec.policy_blocked_reason ||
                "策略或会话归属已变更，确认由你本人重新放行",
              act: "reconfirm" as const,
            },
          ]
        : []),
      {
        label: "预览",
        description: `${chosenEntry.targetLabel} · 查看已暂存原文`,
        act: "preview",
      },
      {
        label: "修改",
        description: "打开可编辑预览修改轮次或形态",
        act: "edit",
      },
    ];
    if (isWtTarget) {
      actions.push({
        label: "复制为文本",
        description:
          "Windows Terminal 不支持直接预填，复制原文以便手动粘贴",
        act: "copy_batch",
      });
    }
    if (chosenEntry.targetClosed) {
      actions.push({
        label: "打开原终端",
        description: "重启原目标终端（打开后待附会自动跟过去）",
        act: "reopen",
      });
    }
    actions.push({
      label: "撤销",
      description: `撤销 ${chosenEntry.targetLabel} 上的待附内容`,
      act: "unstage",
    });

    const stagedAct = await vscode.window.showQuickPick(actions, {
      title: `待附 · ${chosenEntry.targetLabel}`,
      placeHolder: chosenEntry.detail,
      ignoreFocusOut: Boolean(options?.ignoreFocusOut),
    });
    if (!stagedAct) {
      return;
    }

    if (stagedAct.act === "reconfirm") {
      const reconf = await this.hubClient.batchReconfirm(
        chosenEntry.targetKey,
        { expectedBatchId, expectedRevision }
      );
      if (!reconf.ok) {
        void vscode.window.showWarningMessage(
          `重新确认失败：${reconf.message}`
        );
      } else {
        void vscode.window.showInformationMessage(
          "已重新确认该待附批次，下次发消息时将自动附上。"
        );
      }
      await this.onStateChanged?.();
      return;
    }
    if (stagedAct.act === "preview") {
      if (this.previewManager && firstItem) {
        await this.previewManager.openStagedItemPreview(
          chosenEntry.batchId,
          firstItem.itemId,
          {
            targetKey: chosenEntry.targetKey,
            onStateChanged: this.onStateChanged,
          }
        );
      } else {
        await this.executeReceiptAction(
          chosenEntry.batchId,
          chosenEntry.targetLabel,
          "view"
        );
      }
      return;
    }
    if (stagedAct.act === "copy_batch") {
      await this.executeReceiptAction(
        chosenEntry.batchId,
        chosenEntry.targetLabel,
        "copy"
      );
      return;
    }
    if (stagedAct.act === "edit") {
      if (this.previewManager && rawItem && batchRec) {
        await this.previewManager.open({
          sourceKey: rawItem.source_key,
          targetKey: chosenEntry.targetKey,
          mode: rawItem.mode,
          turns: [...rawItem.turns],
          neutralPrompt: rawItem.neutral_prompt,
          evidenceFiles: rawItem.evidence_files,
          editingBatchId: batchRec.batch_id,
          editingItemId: rawItem.item_id,
          sourceTurnCountAtStage: rawItem.source_turn_count_at_stage,
          onStateChanged: this.onStateChanged,
        });
      }
      return;
    }
    if (stagedAct.act === "reopen") {
      await this.terminalManager.reopenSession(chosenEntry.targetKey);
      await this.onStateChanged?.();
      return;
    }

    const res = await this.hubClient.unstage({
      target: chosenEntry.targetKey,
      ...(firstItem ? { itemId: firstItem.itemId } : { all: true }),
      expectedBatchId,
      expectedRevision,
    });
    if (!res.ok) {
      if (res.error === "batch_changed") {
        void vscode.window.showWarningMessage(
          "待附批次在操作前已发生变化，请重新确认后再试。"
        );
      } else {
        void vscode.window.showErrorMessage(`撤销待附失败：${res.message}`);
      }
    }
    await this.onStateChanged?.();
  }

  dispose(): void {
    this.disposed = true;
    for (const cancel of Array.from(this.pendingFlashCancelers)) {
      cancel();
    }
    this.pendingFlashCancelers.clear();
    this.lastOpenedPendingQuickPick?.dispose();
    this.primaryBar.dispose();
    this.pendingBatchesBar.dispose();
    this.yourTurnBar.dispose();
    this.approvalsBar.dispose();
    this.nextShortcutBar.dispose();
  }
}
