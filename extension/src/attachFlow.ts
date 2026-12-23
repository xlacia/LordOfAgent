import * as vscode from "vscode";
import { HubClient } from "./hubClient";
import { PreviewPanelManager } from "./previewPanel";
import { TerminalManager, getCliIconUri } from "./terminalManager";
import {
  BudgetCheck,
  CliKind,
  HubState,
  PackingMode,
  PreviewSuccessResult,
  PriorExposureInfo,
  TargetDetailSummary,
  TurnClassification,
} from "./types";
import {
  buildAttachSourceItems,
  buildSendTargetCandidates,
  classifyTurnsFromState,
  formatCompactEstimate,
  formatStagingGoButtonLabel,
  formatStagingNextStep,
  formatTargetBudgetWithLimit,
  formatTurnRangeCompact,
  formatUpgradeableOriginLabel,
  getTargetDisplayLabel,
  isTaskOrphanSession,
  MODE_LABELS_CN,
  resolveSessionDisplayLabel,
} from "./viewModel";

export type Step2RowKind =
  | "incremental"
  | "upgradeable"
  | "recent"
  | "custom"
  | "all";

export type SendStep2OptionKind =
  | PackingMode
  | "custom"
  | "retarget";

interface Step1QuickPickItem extends vscode.QuickPickItem {
  sessionKey?: string;
  targetKey?: string;
  rowType?: "source" | "target" | "staged_preview";
  summary?: TargetDetailSummary;
  batchId?: string;
  itemId?: string;
}

interface Step2QuickPickItem extends vscode.QuickPickItem {
  rowKind: Step2RowKind;
  turns: number[];
  preview?: PreviewSuccessResult;
  optionKind?: SendStep2OptionKind;
  priorExposure?: PriorExposureInfo | null;
  targetCli?: CliKind;
}

function resolveTargetCli(state: HubState, targetKey: string): CliKind {
  if (targetKey.startsWith("term:")) {
    const tid = targetKey.slice("term:".length);
    const termCli = state.terminals[tid]?.cli;
    if (termCli) {
      return termCli;
    }
  }
  const sess = state.sessions[targetKey];
  if (sess?.cli) {
    return sess.cli;
  }
  if (targetKey.startsWith("codex:")) {
    return "codex";
  }
  if (targetKey.startsWith("agy:")) {
    return "agy";
  }
  return "claude";
}

function formatSendStep2BudgetPart(
  targetCli: CliKind,
  prev?: PreviewSuccessResult | null
): string {
  if (!prev) {
    return `本批${formatTargetBudgetWithLimit(
      targetCli,
      null
    )} · Enter 待附（不发送）`;
  }
  const mergedTag =
    prev.combined_budget.effective_value > prev.budget.effective_value
      ? "（合并计）"
      : "";
  return `本批${mergedTag}${formatTargetBudgetWithLimit(
    prev.combined_budget.target_cli,
    prev.combined_budget.effective_value
  )} · Enter 待附（不发送）`;
}

const MODE_ORDER: PackingMode[] = [
  "full_qa",
  "index_only",
  "independent_review",
];

function nextPackingMode(current: PackingMode): PackingMode {
  const idx = MODE_ORDER.indexOf(current);
  return MODE_ORDER[(idx + 1) % MODE_ORDER.length];
}

export interface Step2ItemDescriptor {
  rowKind: Step2RowKind;
  turns: number[];
  label: string;
  description?: string;
  detail?: string;
  preview?: PreviewSuccessResult;
}

export function buildStep2OrderAndDefault(params: {
  classification: TurnClassification;
  allTurns: number[];
  targetLabel: string;
  incPrev?: PreviewSuccessResult | null;
  upgPrev?: PreviewSuccessResult | null;
  allPrev?: PreviewSuccessResult | null;
}): {
  items: Step2ItemDescriptor[];
  defaultRowKind: Step2RowKind;
  inFlightTurns: number[];
} {
  const { classification: cls, allTurns, targetLabel, incPrev, upgPrev, allPrev } =
    params;
  const inFlightSet = new Set<number>([
    ...cls.in_flight.staged,
    ...cls.in_flight.verifying,
    ...cls.in_flight.unconfirmed,
  ]);
  const inFlightTurns = Array.from(inFlightSet).sort((a, b) => a - b);
  const selectableAllTurns = allTurns.filter((t) => !inFlightSet.has(t));

  const incrementalItem: Step2ItemDescriptor | null =
    cls.incremental.length > 0
      ? {
          rowKind: "incremental",
          turns: cls.incremental,
          preview: incPrev ?? undefined,
          label: `增量：${
            formatTurnRangeCompact(cls.incremental)
              ? `第 ${formatTurnRangeCompact(cls.incremental)} 轮`
              : ""
          }`,
          description: incPrev
            ? formatCompactEstimate(
                incPrev.budget.effective_value,
                incPrev.budget.target_cli
              )
            : undefined,
          detail: `从没交接给${targetLabel}过的轮次`,
        }
      : null;

  let upgradeableItem: Step2ItemDescriptor | null = null;
  if (cls.upgradeable.length > 0) {
    const allUpgradeModes: PackingMode[] = [];
    for (const t of cls.upgradeable) {
      const det = cls.upgradeable_details[String(t)];
      for (const m of det?.modes ?? []) {
        allUpgradeModes.push(m);
      }
    }
    const originLabel = formatUpgradeableOriginLabel(allUpgradeModes);
    upgradeableItem = {
      rowKind: "upgradeable",
      turns: cls.upgradeable,
      preview: upgPrev ?? undefined,
      label: `可补正文：第 ${formatTurnRangeCompact(cls.upgradeable)} 轮`,
      description: upgPrev
        ? formatCompactEstimate(
            upgPrev.budget.effective_value,
            upgPrev.budget.target_cli
          )
        : undefined,
      detail: `之前${originLabel}，不会自动勾选`,
    };
  }

  const recentItem: Step2ItemDescriptor = {
    rowKind: "recent",
    turns: selectableAllTurns.slice(-3),
    label: "最近 N 轮…",
    detail:
      inFlightTurns.length > 0
        ? `自动跳过待附/核对中的 ${inFlightTurns.length} 轮`
        : undefined,
  };

  const customItem: Step2ItemDescriptor = {
    rowKind: "custom",
    turns: cls.incremental.length > 0 ? [...cls.incremental] : [],
    label: "指定轮次…",
    detail: "打开预览面板逐轮勾选",
  };

  let allItem: Step2ItemDescriptor | null = null;
  if (selectableAllTurns.length > 0) {
    let desc = allPrev
      ? formatCompactEstimate(
          allPrev.budget.effective_value,
          allPrev.budget.target_cli
        )
      : undefined;
    if (allPrev?.budget.over_budget) {
      desc = `⚠ ${desc} · 超出上限`;
    } else if (allPrev?.budget.soft_warning) {
      desc = `⚠ ${desc} · 接近上限`;
    }
    const detailParts: string[] = [];
    if (cls.upgradeable.length > 0) {
      detailParts.push(
        `含可补正文的第 ${formatTurnRangeCompact(cls.upgradeable)} 轮`
      );
    }
    if (inFlightTurns.length > 0) {
      detailParts.push(
        `已排除待附/核对中的第 ${formatTurnRangeCompact(inFlightTurns)} 轮`
      );
    }
    allItem = {
      rowKind: "all",
      turns: selectableAllTurns,
      preview: allPrev ?? undefined,
      label: `全部：第 ${formatTurnRangeCompact(selectableAllTurns)} 轮`,
      description: desc,
      detail: detailParts.length > 0 ? detailParts.join(" · ") : undefined,
    };
  }

  const items: Step2ItemDescriptor[] = [];
  if (incrementalItem) {
    items.push(incrementalItem);
    if (upgradeableItem) {
      items.push(upgradeableItem);
    }
    items.push(recentItem, customItem);
    if (allItem) {
      items.push(allItem);
    }
  } else {
    // When zero incremental turns exist, keep a safe non-mutating item first so Enter never auto-selects 可补正文.
    items.push(customItem, recentItem);
    if (upgradeableItem) {
      items.push(upgradeableItem);
    }
    if (allItem) {
      items.push(allItem);
    }
  }

  const defaultRow =
    items.find((it) => it.rowKind !== "upgradeable") ?? items[0];
  return {
    items,
    defaultRowKind: defaultRow.rowKind,
    inFlightTurns,
  };
}

export class AttachFlowController implements vscode.Disposable {
  private currentStep: 0 | 1 | 2 = 0;
  private flowKind: "target_first" | "source_first" = "target_first";
  private activeTargetKey: string | null = null;
  private activeTargetCli: CliKind = "claude";
  private activeSourceKey: string | null = null;
  private activeMode: PackingMode = "full_qa";
  private sendDefaultTurns: number[] = [];
  private sendFallbackTurns: number[] = [];
  private sendTurnOverride: number[] | null = null;
  private defaultIgnoreFocusOut = false;
  private step1Qp: vscode.QuickPick<Step1QuickPickItem> | null = null;
  private step2Qp: vscode.QuickPick<Step2QuickPickItem> | null = null;
  private step2Token = 0;
  private readonly inflightAttachOptions = new Map<
    string,
    Promise<Record<string, unknown> | null>
  >();
  private onStateChanged?: () => Promise<void>;

  private canUseAttachOptions(): boolean {
    if (typeof this.hubClient.attachOptions !== "function") {
      return false;
    }
    // Preserve unit tests that directly stub instance.preview without stubbing attachOptions
    const hasOwnPreview = Object.prototype.hasOwnProperty.call(
      this.hubClient,
      "preview"
    );
    const hasOwnAttachOpts = Object.prototype.hasOwnProperty.call(
      this.hubClient,
      "attachOptions"
    );
    if (hasOwnPreview && !hasOwnAttachOpts) {
      return false;
    }
    return true;
  }

  private fetchAttachOptionsDeduped(params: {
    source: string;
    target: string;
    mode?: PackingMode;
    modes?: readonly PackingMode[];
    turns?: readonly number[];
  }): Promise<Record<string, unknown> | null> {
    const key = JSON.stringify([
      params.source,
      params.target,
      params.mode ?? "full_qa",
      params.modes ?? [],
      params.turns ?? [],
    ]);
    const existing = this.inflightAttachOptions.get(key);
    if (existing) {
      return existing;
    }
    const p = this.hubClient
      .attachOptions(params)
      .then((res) => (res && res.ok === true ? res : null))
      .catch(() => null)
      .finally(() => {
        this.inflightAttachOptions.delete(key);
      });
    this.inflightAttachOptions.set(key, p);
    return p;
  }

  private optionEntryToBudgetPreview(
    entry: unknown,
    meta: {
      sourceKey: string;
      targetKey: string;
      targetCli: CliKind;
      targetLabel: string;
      sourceTurnCount: number;
      classification: TurnClassification;
    }
  ): PreviewSuccessResult | null {
    if (!entry || typeof entry !== "object") {
      return null;
    }
    const e = entry as {
      mode?: PackingMode;
      turns?: number[];
      budget?: BudgetCheck;
      combined_budget?: BudgetCheck;
      prior_exposure?: PriorExposureInfo;
    };
    if (!e.budget || !e.combined_budget || !Array.isArray(e.turns)) {
      return null;
    }
    return {
      ok: true,
      source_key: meta.sourceKey,
      target_key: meta.targetKey,
      target_cli: meta.targetCli,
      target_label: meta.targetLabel,
      mode: e.mode ?? "full_qa",
      turns: e.turns,
      source_turn_count: meta.sourceTurnCount,
      rendered_text: "",
      item: {
        item_id: "",
        marker: "",
        mode: e.mode ?? "full_qa",
        turns: e.turns,
        neutral_prompt: "",
        evidence_files: [],
        rendered_text: "",
      },
      // Lightweight options response intentionally omits snapshot; confirmed rows fetch compact preview once.
      snapshot: undefined as unknown as PreviewSuccessResult["snapshot"],
      budget: e.budget,
      combined_budget: e.combined_budget,
      classification: meta.classification,
      prior_exposure: e.prior_exposure ?? {
        exposed: false,
        exposed_turns: [],
        target_key: meta.targetKey,
        latest_timestamp: null,
        details: [],
      },
    };
  }

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly hubClient: HubClient,
    private readonly terminalManager: TerminalManager,
    private readonly previewManager: PreviewPanelManager,
    onStateChanged?: () => Promise<void>
  ) {
    this.onStateChanged = onStateChanged;
  }

  private async setAttachStepContext(step: 0 | 1 | 2): Promise<void> {
    this.currentStep = step;
    await vscode.commands.executeCommand(
      "setContext",
      "lordOfAgent.attachStep",
      step
    );
  }

  getState(): {
    step: 0 | 1 | 2;
    flowKind: "target_first" | "source_first";
    targetKey: string | null;
    sourceKey: string | null;
    mode: PackingMode;
    title: string;
    placeholder: string;
    items: string[];
    activeItem: string | null;
    itemDetails: Array<{
      label: string;
      description: string;
      detail: string;
      optionKind?: SendStep2OptionKind;
    }>;
  } {
    const qp = this.currentStep === 2 ? this.step2Qp : this.step1Qp;
    return {
      step: this.currentStep,
      flowKind: this.flowKind,
      targetKey: this.activeTargetKey,
      sourceKey: this.activeSourceKey,
      mode: this.activeMode,
      title: qp?.title ?? "",
      placeholder: qp?.placeholder ?? "",
      items: qp ? qp.items.map((i) => i.label) : [],
      activeItem: qp?.activeItems[0]?.label ?? null,
      itemDetails: qp
        ? qp.items.map((i) => ({
            label: i.label,
            description: i.description ?? "",
            detail: i.detail ?? "",
            optionKind: (i as Step2QuickPickItem).optionKind,
          }))
        : [],
    };
  }

  async start(
    explicitTargetKey?: string | null,
    options?: { ignoreFocusOut?: boolean }
  ): Promise<void> {
    this.defaultIgnoreFocusOut = Boolean(options?.ignoreFocusOut);
    this.flowKind = "target_first";
    this.sendTurnOverride = null;
    const lockedTarget = await this.resolveTargetAtOpen(explicitTargetKey);
    if (!lockedTarget) {
      return;
    }
    this.activeTargetKey = lockedTarget;
    this.activeSourceKey = null;
    this.activeMode = "full_qa";
    await this.openStep1();
  }

  async sendFromSource(
    sourceKey: string,
    options?: {
      ignoreFocusOut?: boolean;
      turns?: number[];
      explicitTargetKey?: string;
    }
  ): Promise<void> {
    this.defaultIgnoreFocusOut = Boolean(options?.ignoreFocusOut);
    this.flowKind = "source_first";
    const state = this.hubClient.readSnapshot().state;
    const srcSess = state.sessions[sourceKey];
    if (!srcSess) {
      void vscode.window.showWarningMessage(`找不到来源会话 ${sourceKey}。`);
      return;
    }
    this.activeSourceKey = sourceKey;
    this.activeTargetKey = null;
    this.activeMode = "full_qa";
    this.sendDefaultTurns = [];
    this.sendFallbackTurns = [];
    this.sendTurnOverride = options?.turns ? [...options.turns] : null;
    const explicitTarget =
      typeof options?.explicitTargetKey === "string" &&
      options.explicitTargetKey.trim()
        ? options.explicitTargetKey.trim()
        : null;
    if (explicitTarget) {
      this.activeTargetKey = explicitTarget;
      await this.openSendStep2();
      return;
    }
    await this.openSendStep1();
  }

  private async openSendStep1(): Promise<void> {
    const sourceKey = this.activeSourceKey;
    if (!sourceKey) {
      return;
    }
    this.step1Qp?.hide();
    this.step2Qp?.hide();

    const state = this.hubClient.readSnapshot().state;
    const srcSess = state.sessions[sourceKey];
    const sourceLabel = srcSess ? resolveSessionDisplayLabel(srcSess) : sourceKey;
    const targetsRes = await this.hubClient
      .targetsForSource(sourceKey)
      .catch(() => null);
    const descriptors = buildSendTargetCandidates(
      state,
      sourceKey,
      targetsRes && targetsRes.ok ? targetsRes.targets : null
    );
    const targetRows = descriptors.filter((d) => d.kind === "target" && d.summary);
    if (targetRows.length === 0) {
      void vscode.window.showInformationMessage(
        `暂时没有可接收「${sourceLabel}」内容的目标会话或已定位终端。`
      );
      return;
    }

    const items: Step1QuickPickItem[] = descriptors.map((d) => {
      if (d.kind === "separator" || !d.summary) {
        return {
          kind: vscode.QuickPickItemKind.Separator,
          label: d.label,
        };
      }
      const isViewStaged =
        d.summary.action === "view_staged" &&
        Boolean(d.summary.staged_batch_id) &&
        d.summary.staged_item_ids.length > 0;
      return {
        kind: vscode.QuickPickItemKind.Default,
        label: d.label,
        description: d.description,
        detail: d.detail,
        iconPath: getCliIconUri(this.extensionUri, d.summary.cli),
        targetKey: d.summary.target_key,
        rowType: isViewStaged ? "staged_preview" : "target",
        summary: d.summary,
        batchId: d.summary.staged_batch_id ?? undefined,
        itemId: d.summary.staged_item_ids[0],
      };
    });

    const alsoStaged = targetRows.filter(
      (d) =>
        d.summary &&
        d.summary.has_staged_from_source &&
        d.summary.action !== "view_staged" &&
        Boolean(d.summary.staged_batch_id) &&
        d.summary.staged_item_ids.length > 0
    );
    if (alsoStaged.length > 0) {
      items.push({
        kind: vscode.QuickPickItemKind.Separator,
        label: "已待附",
      });
      for (const d of alsoStaged) {
        const s = d.summary!;
        items.push({
          kind: vscode.QuickPickItemKind.Default,
          label: `${s.label} · 已待附`,
          description: `已待附 ${formatTurnRangeCompact(s.staged_turns)} · 查看`,
          detail: "Enter 打开只读预览（不重复添加或覆盖）",
          iconPath: getCliIconUri(this.extensionUri, s.cli),
          targetKey: s.target_key,
          rowType: "staged_preview",
          summary: s,
          batchId: s.staged_batch_id ?? undefined,
          itemId: s.staged_item_ids[0],
        });
      }
    }

    const qp = vscode.window.createQuickPick<Step1QuickPickItem>();
    this.step1Qp = qp;
    qp.ignoreFocusOut = this.defaultIgnoreFocusOut;
    qp.title = `把 ${sourceLabel} 的内容发给…`;
    qp.placeholder = "输入名称搜索目标（同卡优先 · 已待附项按 Enter 直接查看）";
    qp.canSelectMany = false;
    qp.keepScrollPosition = true;
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    qp.items = items;

    const firstIdx = items.findIndex(
      (it) => it.kind !== vscode.QuickPickItemKind.Separator
    );
    if (firstIdx >= 0) {
      qp.activeItems = [items[firstIdx]];
    }

    const disposables: vscode.Disposable[] = [];
    let cleaned = false;
    const cleanup = async (resetContext: boolean) => {
      if (cleaned) {
        return;
      }
      cleaned = true;
      for (const d of disposables) {
        d.dispose();
      }
      if (this.step1Qp === qp) {
        this.step1Qp = null;
      }
      qp.dispose();
      if (resetContext && this.currentStep === 1) {
        await this.setAttachStepContext(0);
      }
    };

    const acceptStep1Item = async (chosen: Step1QuickPickItem): Promise<void> => {
      if (
        chosen.rowType === "staged_preview" &&
        chosen.batchId &&
        chosen.itemId
      ) {
        await cleanup(true);
        await this.previewManager.openStagedItemPreview(
          chosen.batchId,
          chosen.itemId,
          {
            targetKey: chosen.targetKey,
            onStateChanged: this.onStateChanged,
          }
        );
        return;
      }
      if (!chosen.targetKey) {
        return;
      }
      this.activeTargetKey = chosen.targetKey;
      await cleanup(false);
      await this.openSendStep2();
    };

    disposables.push(
      qp.onDidAccept(async () => {
        const chosen = qp.selectedItems[0];
        if (!chosen) {
          return;
        }
        await acceptStep1Item(chosen);
      }),
      qp.onDidHide(async () => {
        await cleanup(true);
      })
    );

    try {
      await this.setAttachStepContext(1);
      if (!cleaned) {
        qp.show();
      }
    } catch (err) {
      await cleanup(true);
      throw err;
    }
  }

  private async openSendStep2(): Promise<void> {
    if (!this.activeSourceKey || !this.activeTargetKey) {
      return;
    }
    this.step2Qp?.hide();
    const qp = vscode.window.createQuickPick<Step2QuickPickItem>();
    this.step2Qp = qp;
    qp.ignoreFocusOut = this.defaultIgnoreFocusOut;
    qp.canSelectMany = false;
    qp.keepScrollPosition = true;
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    qp.buttons = [
      vscode.QuickInputButtons.Back,
      {
        iconPath: new vscode.ThemeIcon("arrow-swap"),
        tooltip: "切换高亮选项 (Alt+C)",
      },
      {
        iconPath: new vscode.ThemeIcon("open-preview"),
        tooltip: "打开预览面板 (Alt+P)",
      },
    ];

    const disposables: vscode.Disposable[] = [];
    let closedCleanly = false;
    const cleanup = async () => {
      if (closedCleanly) {
        return;
      }
      closedCleanly = true;
      this.step2Token++;
      for (const d of disposables) {
        d.dispose();
      }
      if (this.step2Qp === qp) {
        this.step2Qp = null;
      }
      try {
        await this.setAttachStepContext(0);
      } finally {
        qp.dispose();
      }
    };

    disposables.push(
      qp.onDidTriggerButton(async (btn) => {
        if (btn === vscode.QuickInputButtons.Back) {
          await cleanup();
          await this.openSendStep1();
          return;
        }
        if (btn.tooltip?.includes("Alt+C")) {
          await this.switchMode();
          return;
        }
        if (btn.tooltip?.includes("Alt+P")) {
          await this.openPreviewFromStep2();
        }
      }),
      qp.onDidChangeActive((active) => {
        const current = active[0];
        if (current) {
          this.updateSendStep2Placeholder(qp, current);
        }
      }),
      qp.onDidAccept(async () => {
        const chosen = qp.selectedItems[0];
        if (!chosen) {
          return;
        }
        await cleanup();
        await this.executeSendStep2Choice(chosen);
      }),
      qp.onDidHide(async () => {
        await cleanup();
      })
    );

    try {
      await this.setAttachStepContext(2);
      if (closedCleanly) {
        return;
      }
      const initState = this.hubClient.readSnapshot().state;
      this.activeTargetCli = resolveTargetCli(initState, this.activeTargetKey);
      qp.busy = true;
      qp.placeholder = `正在计算 本批${formatTargetBudgetWithLimit(
        this.activeTargetCli,
        null
      )} · Enter 待附（不发送）`;
      qp.show();
      await this.populateSendStep2(qp);
      if (!closedCleanly) {
        qp.busy = false;
      }
    } catch (err) {
      await cleanup();
      throw err;
    }
  }

  private updateSendStep2Placeholder(
    qp: vscode.QuickPick<Step2QuickPickItem>,
    item?: Step2QuickPickItem
  ): void {
    const targetCli = item?.targetCli ?? this.activeTargetCli;
    const preview = item?.preview;
    const budgetPart = formatSendStep2BudgetPart(targetCli, preview);
    if (!preview && item?.optionKind === "retarget") {
      qp.placeholder = `对方已看过所选轮次回复 · ${budgetPart}`;
      return;
    }
    qp.placeholder = budgetPart;
  }

  private async populateSendStep2(
    qp: vscode.QuickPick<Step2QuickPickItem>,
    preferredOptionOverride?: SendStep2OptionKind
  ): Promise<void> {
    if (!this.activeSourceKey || !this.activeTargetKey) {
      return;
    }
    const prevOption = preferredOptionOverride ?? qp.activeItems[0]?.optionKind;
    const token = ++this.step2Token;
    const state = this.hubClient.readSnapshot().state;
    const sourceKey = this.activeSourceKey;
    const targetKey = this.activeTargetKey;
    const targetCli = resolveTargetCli(state, targetKey);
    this.activeTargetCli = targetCli;
    const srcSess = state.sessions[sourceKey];
    const sourceLabel = srcSess ? resolveSessionDisplayLabel(srcSess) : sourceKey;
    const targetLabel = getTargetDisplayLabel(state, targetKey);
    const totalTurns = Math.max(0, srcSess?.turn_count ?? 0);

    const cls = classifyTurnsFromState(state, sourceKey, targetKey, totalTurns);
    const inFlightSet = new Set<number>([
      ...cls.in_flight.staged,
      ...cls.in_flight.verifying,
      ...cls.in_flight.unconfirmed,
    ]);
    const defaultTurns =
      this.sendTurnOverride !== null
        ? this.sendTurnOverride.filter((t) => !inFlightSet.has(t))
        : [...cls.incremental];
    const fallbackTurns = [...defaultTurns];

    this.sendDefaultTurns = defaultTurns;
    this.sendFallbackTurns = fallbackTurns;

    qp.title =
      defaultTurns.length > 0
        ? `${sourceLabel} → ${targetLabel} · 第 ${formatTurnRangeCompact(
            defaultTurns
          )} 轮`
        : `${sourceLabel} → ${targetLabel}`;

    let fullPrev: PreviewSuccessResult | null = null;
    let indexPrev: PreviewSuccessResult | null = null;
    let reviewPrev: PreviewSuccessResult | null = null;

    if (defaultTurns.length > 0 && this.canUseAttachOptions()) {
      const optRes = await this.fetchAttachOptionsDeduped({
        source: sourceKey,
        target: targetKey,
        mode: "full_qa",
        modes: ["full_qa", "index_only", "independent_review"],
        turns: defaultTurns,
      });
      if (token !== this.step2Token || this.step2Qp !== qp) {
        return;
      }
      if (optRes) {
        const mb = (optRes.mode_budgets ?? {}) as Record<string, unknown>;
        const optCls = (optRes.classification as TurnClassification) ?? cls;
        const optTotal =
          typeof optRes.source_turn_count === "number"
            ? optRes.source_turn_count
            : totalTurns;
        const meta = {
          sourceKey,
          targetKey,
          targetCli,
          targetLabel,
          sourceTurnCount: optTotal,
          classification: optCls,
        };
        fullPrev = this.optionEntryToBudgetPreview(mb.full_qa, meta);
        indexPrev = this.optionEntryToBudgetPreview(mb.index_only, meta);
        reviewPrev = this.optionEntryToBudgetPreview(mb.independent_review, meta);
      }
    } else if (defaultTurns.length > 0) {
      const safePreview = async (mode: PackingMode, turns: number[]) => {
        if (turns.length === 0) {
          return null;
        }
        const res = await this.hubClient.preview({
          source: sourceKey,
          target: targetKey,
          mode,
          turns,
        });
        return res.ok ? res : null;
      };
      [fullPrev, indexPrev, reviewPrev] = await Promise.all([
        safePreview("full_qa", defaultTurns),
        safePreview("index_only", defaultTurns),
        safePreview("independent_review", fallbackTurns),
      ]);
      if (token !== this.step2Token || this.step2Qp !== qp) {
        return;
      }
    }

    const selectedSet = new Set(fallbackTurns);
    const deliveredFullSet = new Set(cls.delivered_full);
    const rawExposed =
      reviewPrev?.prior_exposure?.exposed_turns ??
      fullPrev?.prior_exposure?.exposed_turns ??
      null;
    const exposedTurns =
      rawExposed !== null
        ? rawExposed.filter((t) => selectedSet.has(t))
        : fallbackTurns.filter((t) => deliveredFullSet.has(t));
    const hasExposure = exposedTurns.length > 0;
    const exposedRange = hasExposure ? formatTurnRangeCompact(exposedTurns) : "";
    const priorExposure: PriorExposureInfo | null = hasExposure
      ? {
          exposed: true,
          exposed_turns: exposedTurns,
          target_key: targetKey,
          latest_timestamp:
            reviewPrev?.prior_exposure?.latest_timestamp ??
            fullPrev?.prior_exposure?.latest_timestamp ??
            null,
          details:
            reviewPrev?.prior_exposure?.details ??
            fullPrev?.prior_exposure?.details ??
            [],
        }
      : null;

    const detailBudget = (
      prev: PreviewSuccessResult | null,
      notePrefix?: string
    ): string => {
      const budgetPart = formatSendStep2BudgetPart(targetCli, prev);
      return notePrefix ? `${notePrefix} · ${budgetPart}` : budgetPart;
    };

    const items: Step2QuickPickItem[] = [];
    if (hasExposure && this.activeMode === "independent_review") {
      items.push({
        kind: vscode.QuickPickItemKind.Default,
        rowKind: "custom",
        optionKind: "retarget",
        turns: fallbackTurns,
        preview: reviewPrev ?? undefined,
        priorExposure,
        targetCli,
        label: "改投别的目标…",
        description: `对方已看过第 ${exposedRange} 轮回复`,
        detail: `独立审查建议改投未读过回答的目标 · ${formatSendStep2BudgetPart(
          targetCli,
          reviewPrev
        )}`,
      });
    }

    items.push(
      {
        kind: vscode.QuickPickItemKind.Default,
        rowKind: defaultTurns.length > 0 ? "incremental" : "custom",
        optionKind: "full_qa",
        turns: defaultTurns,
        preview: fullPrev ?? undefined,
        priorExposure,
        targetCli,
        label: "问答全文",
        description:
          defaultTurns.length > 0
            ? "默认 · 原话发出问与答"
            : "当前无新增轮次",
        detail: detailBudget(
          fullPrev,
          fullPrev
            ? undefined
            : defaultTurns.length > 0
            ? "按原话打包问与答"
            : "当前无未发新轮，可选下方“自己挑轮次…”"
        ),
      },
      {
        kind: vscode.QuickPickItemKind.Default,
        rowKind: defaultTurns.length > 0 ? "upgradeable" : "custom",
        optionKind: "index_only",
        turns: defaultTurns,
        preview: indexPrev ?? undefined,
        priorExposure,
        targetCli,
        label: "只给每轮问题首行",
        description:
          defaultTurns.length > 0
            ? "目标可按需用 hub read 追读正文"
            : "当前无新增轮次",
        detail: detailBudget(
          indexPrev,
          indexPrev
            ? undefined
            : defaultTurns.length > 0
            ? "仅列每轮问题首行，节省上下文"
            : "当前无未发新轮，可选下方“自己挑轮次…”"
        ),
      },
      {
        kind: vscode.QuickPickItemKind.Default,
        rowKind: "custom",
        optionKind: "independent_review",
        turns: fallbackTurns,
        preview: reviewPrev ?? undefined,
        priorExposure,
        targetCli,
        label: "只给问题，不附回复",
        description: hasExposure
          ? `对方已看过第 ${exposedRange} 轮回复，建议改投`
          : "独立审查 · 打开审查页写中性提问（单独成批）",
        detail: detailBudget(
          reviewPrev,
          reviewPrev
            ? undefined
            : "打开独立审查预览页（单独成批，不自动注入原回复）"
        ),
      },
      {
        kind: vscode.QuickPickItemKind.Default,
        rowKind: "custom",
        optionKind: "custom",
        turns: fallbackTurns,
        preview: (fullPrev ?? reviewPrev) ?? undefined,
        priorExposure,
        targetCli,
        label: "自己挑轮次…",
        description:
          defaultTurns.length === 0 && cls.upgradeable.length > 0
            ? `第 ${formatTurnRangeCompact(cls.upgradeable)} 轮只给过标题，可补正文`
            : "打开预览面板手选轮次 / 补正文 / 改投",
        detail: detailBudget(
          fullPrev ?? reviewPrev,
          "打开预览面板手选轮次、切换形态或改投"
        ),
      }
    );

    qp.items = items;
    const preferredOption: SendStep2OptionKind =
      prevOption ??
      (defaultTurns.length === 0 ? "custom" : "full_qa");
    const defaultItem =
      (hasExposure && this.activeMode === "independent_review"
        ? items.find((it) => it.optionKind === "retarget")
        : undefined) ??
      items.find((it) => it.optionKind === preferredOption) ??
      items[0];
    qp.activeItems = [defaultItem];
    if (
      defaultItem.optionKind === "full_qa" ||
      defaultItem.optionKind === "index_only" ||
      defaultItem.optionKind === "independent_review"
    ) {
      this.activeMode = defaultItem.optionKind;
    }
    this.updateSendStep2Placeholder(qp, defaultItem);
  }

  private async executeSendStep2Choice(
    item: Step2QuickPickItem
  ): Promise<void> {
    const sourceKey = this.activeSourceKey;
    const targetKey = this.activeTargetKey;
    if (!sourceKey || !targetKey) {
      return;
    }

    if (item.optionKind === "retarget") {
      this.activeTargetKey = null;
      await this.openSendStep1();
      return;
    }

    if (item.optionKind === "custom") {
      await this.previewManager.open({
        sourceKey,
        targetKey,
        mode: this.activeMode,
        turns: [...item.turns],
        onStateChanged: this.onStateChanged,
      });
      return;
    }

    if (item.optionKind === "independent_review") {
      const turnsToReview = [...item.turns];
      if (item.priorExposure?.exposed && item.priorExposure.exposed_turns.length > 0) {
        const range = formatTurnRangeCompact(item.priorExposure.exposed_turns);
        const choice = await vscode.window.showQuickPick(
          [
            {
              label: "改投别的目标…",
              description: `当前目标已看过第 ${range} 轮回复`,
              action: "retarget" as const,
            },
            {
              label: "仍去独立审查预览页…",
              description: "检查排除后轮次并撰写中性问题",
              action: "open_review" as const,
            },
            { label: "取消", action: "cancel" as const },
          ],
          {
            title: `独立审查提醒：目标已看过第 ${range} 轮回复`,
            placeHolder: "独立审查建议换一个未看过原始答案的目标会话",
          }
        );
        if (!choice || choice.action === "cancel") {
          return;
        }
        if (choice.action === "retarget") {
          this.activeTargetKey = null;
          await this.openSendStep1();
          return;
        }
      }

      await this.previewManager.open({
        sourceKey,
        targetKey,
        mode: "independent_review",
        turns: turnsToReview,
        onStateChanged: this.onStateChanged,
      });
      return;
    }

    const chosenMode: PackingMode =
      item.optionKind === "index_only" ? "index_only" : "full_qa";
    this.activeMode = chosenMode;
    if (item.turns.length === 0) {
      await this.previewManager.open({
        sourceKey,
        targetKey,
        mode: chosenMode,
        turns: [],
        onStateChanged: this.onStateChanged,
      });
      return;
    }

    let sendSnapshotToUse = item.preview?.snapshot;
    if (!sendSnapshotToUse && item.turns.length > 0) {
      const prevRes = await this.hubClient.preview({
        source: sourceKey,
        target: targetKey,
        mode: chosenMode,
        turns: item.turns,
      });
      if (prevRes.ok && prevRes.snapshot) {
        sendSnapshotToUse = prevRes.snapshot;
      }
    }
    await this.stageWithRefusalHandling(
      sourceKey,
      targetKey,
      chosenMode,
      item.turns,
      false,
      sendSnapshotToUse
    );
  }

  private async resolveTargetAtOpen(
    explicitTargetKey?: string | null
  ): Promise<string | null> {
    if (explicitTargetKey) {
      return explicitTargetKey;
    }
    const fromTerminal = await this.terminalManager.resolveCurrentTarget();
    if (fromTerminal) {
      return fromTerminal;
    }

    const state = this.hubClient.readSnapshot().state;
    const activeTerm = vscode.window.activeTerminal;
    const termId = this.terminalManager.getTermIdForTerminal(activeTerm);
    const activeTermRec = termId ? state.terminals[termId] : undefined;

    const candidates: (vscode.QuickPickItem & {
      action: "bind" | "target";
      targetKey?: string;
    })[] = [];

    if (
      activeTermRec &&
      !activeTermRec.session_key &&
      !activeTermRec.closed &&
      activeTermRec.binding_state !== "pending_reopen"
    ) {
      candidates.push({
        label: "绑定当前终端到会话…",
        description: `${activeTermRec.label} 尚未绑定`,
        action: "bind",
      });
    }

    for (const sess of Object.values(state.sessions)) {
      if (
        !sess ||
        sess.closed ||
        sess.status === "closed" ||
        isTaskOrphanSession(state, sess)
      ) {
        continue;
      }
      candidates.push({
        label: resolveSessionDisplayLabel(sess),
        description:
          sess.binding_state === "locked" ? "已绑定终端" : "未绑定（仍可暂存）",
        iconPath: getCliIconUri(this.extensionUri, sess.cli),
        action: "target",
        targetKey: sess.session_key,
      });
    }
    for (const term of Object.values(state.terminals)) {
      if (
        !term ||
        term.closed ||
        term.session_key ||
        !term.created_by_hub ||
        !term.cli ||
        term.binding_state !== "pending_first_turn"
      ) {
        continue;
      }
      candidates.push({
        label: term.label,
        description: "已定位终端 · 等待首轮确认",
        iconPath: getCliIconUri(this.extensionUri, term.cli),
        action: "target",
        targetKey: `term:${term.term_id}`,
      });
    }

    if (candidates.length === 0) {
      void vscode.window.showInformationMessage(
        "当前没有可用的目标会话，请先打开 CLI 会话或点“＋ 新终端”。"
      );
      return null;
    }
    if (candidates.length === 1 && candidates[0].action === "target") {
      return candidates[0].targetKey ?? null;
    }

    const picked = await vscode.window.showQuickPick(candidates, {
      title: "选择目标会话",
      placeHolder: "当前终端未绑定到特定会话，请选择接收附件的目标",
    });
    if (!picked) {
      return null;
    }
    if (picked.action === "bind" && termId) {
      const bound = await this.terminalManager.bindPrompt({ termId });
      if (!bound) {
        return null;
      }
      return this.terminalManager.resolveCurrentTarget();
    }
    return picked.targetKey ?? null;
  }

  private buildStep1Items(
    state: HubState,
    targetKey: string
  ): Step1QuickPickItem[] {
    const candidates = buildAttachSourceItems(state, targetKey);
    return candidates.map((c) => {
      if (c.kind === "separator") {
        return {
          label: c.label,
          kind: vscode.QuickPickItemKind.Separator,
        };
      }
      return {
        label: c.label,
        description: c.description,
        detail: c.detail,
        iconPath: getCliIconUri(this.extensionUri, c.cli, Boolean(c.dimIcon)),
        sessionKey: c.sessionKey,
      };
    });
  }

  async openStep1(): Promise<void> {
    if (!this.activeTargetKey) {
      return;
    }
    this.step2Qp?.hide();
    this.step1Qp?.hide();

    const state = this.hubClient.readSnapshot().state;
    const targetLabel = getTargetDisplayLabel(state, this.activeTargetKey);

    const qp = vscode.window.createQuickPick<Step1QuickPickItem>();
    this.step1Qp = qp;
    qp.ignoreFocusOut = this.defaultIgnoreFocusOut;
    qp.title = `给 ${targetLabel} · 1/2 选来源`;
    qp.placeholder = "输入可搜索，包括已关闭的历史会话";
    qp.canSelectMany = false;
    qp.keepScrollPosition = true;
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    qp.items = this.buildStep1Items(state, this.activeTargetKey);

    const defaultIdx = qp.items.findIndex(
      (it) => it.kind !== vscode.QuickPickItemKind.Separator
    );
    if (defaultIdx >= 0) {
      qp.activeItems = [qp.items[defaultIdx]];
    }

    const disposables: vscode.Disposable[] = [];
    let cleaned = false;
    const cleanup = async (resetContext: boolean) => {
      if (cleaned) {
        return;
      }
      cleaned = true;
      for (const d of disposables) {
        d.dispose();
      }
      if (this.step1Qp === qp) {
        this.step1Qp = null;
      }
      qp.dispose();
      if (resetContext && this.currentStep === 1) {
        await this.setAttachStepContext(0);
      }
    };

    disposables.push(
      qp.onDidAccept(async () => {
        const chosen = qp.selectedItems[0];
        if (!chosen?.sessionKey) {
          return;
        }
        this.activeSourceKey = chosen.sessionKey;
        await cleanup(false);
        await this.openStep2();
      }),
      qp.onDidHide(async () => {
        await cleanup(true);
      })
    );

    try {
      await this.setAttachStepContext(1);
      if (!cleaned) {
        qp.show();
      }
    } catch (err) {
      await cleanup(true);
      throw err;
    }
  }

  async openStep2(): Promise<void> {
    if (!this.activeTargetKey || !this.activeSourceKey) {
      return;
    }
    this.step2Qp?.hide();
    const qp = vscode.window.createQuickPick<Step2QuickPickItem>();
    this.step2Qp = qp;
    qp.ignoreFocusOut = this.defaultIgnoreFocusOut;
    qp.canSelectMany = false;
    qp.keepScrollPosition = true;
    qp.buttons = [
      vscode.QuickInputButtons.Back,
      {
        iconPath: new vscode.ThemeIcon("arrow-swap"),
        tooltip: "切换内容形态 (Alt+C)",
      },
      {
        iconPath: new vscode.ThemeIcon("open-preview"),
        tooltip: "打开预览面板 (Alt+P)",
      },
    ];

    const disposables: vscode.Disposable[] = [];
    let closedCleanly = false;
    const cleanup = async () => {
      if (closedCleanly) {
        return;
      }
      closedCleanly = true;
      this.step2Token++;
      for (const d of disposables) {
        d.dispose();
      }
      if (this.step2Qp === qp) {
        this.step2Qp = null;
      }
      try {
        await this.setAttachStepContext(0);
      } finally {
        qp.dispose();
      }
    };

    // Register lifecycle & hide handlers BEFORE any await so failures never strand attachStep == 2.
    disposables.push(
      qp.onDidTriggerButton(async (btn) => {
        if (btn === vscode.QuickInputButtons.Back) {
          await cleanup();
          await this.openStep1();
          return;
        }
        if (btn.tooltip?.includes("Alt+C")) {
          await this.switchMode();
          return;
        }
        if (btn.tooltip?.includes("Alt+P")) {
          await this.openPreviewFromStep2();
        }
      }),
      qp.onDidChangeActive((active) => {
        const current = active[0];
        if (current) {
          this.updateStep2Placeholder(qp, current.preview);
        }
      }),
      qp.onDidAccept(async () => {
        const chosen = qp.selectedItems[0];
        if (!chosen) {
          return;
        }
        await cleanup();
        await this.executeStep2Choice(chosen);
      }),
      qp.onDidHide(async () => {
        await cleanup();
      })
    );

    try {
      await this.setAttachStepContext(2);
      if (closedCleanly) {
        return;
      }
      qp.busy = true;
      qp.placeholder = "正在计算各选项大小…";
      qp.show();
      await this.populateStep2(qp);
      if (!closedCleanly) {
        qp.busy = false;
      }
    } catch (err) {
      await cleanup();
      throw err;
    }
  }

  private updateStep2Placeholder(
    qp: vscode.QuickPick<Step2QuickPickItem>,
    preview?: PreviewSuccessResult
  ): void {
    const budgetPart = formatSendStep2BudgetPart(
      preview?.combined_budget.target_cli ?? this.activeTargetCli,
      preview
    );
    if (!preview) {
      qp.placeholder = `Enter 选择 · Alt+C 切换内容 · Alt+P 打开预览（${formatTargetBudgetWithLimit(
        this.activeTargetCli,
        null
      )}）`;
      return;
    }
    qp.placeholder = budgetPart;
  }

  private async populateStep2(
    qp: vscode.QuickPick<Step2QuickPickItem>
  ): Promise<void> {
    if (!this.activeTargetKey || !this.activeSourceKey) {
      return;
    }
    const prevActiveRowKind = qp.activeItems[0]?.rowKind;
    const token = ++this.step2Token;
    const state = this.hubClient.readSnapshot().state;
    this.activeTargetCli = resolveTargetCli(state, this.activeTargetKey);
    const srcSess = state.sessions[this.activeSourceKey];
    const sourceLabel = srcSess
      ? resolveSessionDisplayLabel(srcSess)
      : this.activeSourceKey;
    const targetLabel = getTargetDisplayLabel(state, this.activeTargetKey);
    const totalTurns = Math.max(0, srcSess?.turn_count ?? 0);

    qp.title = `${sourceLabel} → ${targetLabel} · 内容：${
      MODE_LABELS_CN[this.activeMode]
    }`;

    const cls: TurnClassification = classifyTurnsFromState(
      state,
      this.activeSourceKey,
      this.activeTargetKey,
      totalTurns
    );
    const allTurns: number[] = [];
    for (let t = 1; t <= totalTurns; t++) {
      allTurns.push(t);
    }
    const inFlightSet = new Set<number>([
      ...cls.in_flight.staged,
      ...cls.in_flight.verifying,
      ...cls.in_flight.unconfirmed,
    ]);
    const selectableAllTurns = allTurns.filter((t) => !inFlightSet.has(t));

    let incPrev: PreviewSuccessResult | null = null;
    let upgPrev: PreviewSuccessResult | null = null;
    let allPrev: PreviewSuccessResult | null = null;
    let effCls: TurnClassification = cls;
    let effAllTurns: number[] = allTurns;

    if (
      this.activeSourceKey &&
      this.activeTargetKey &&
      (cls.incremental.length > 0 ||
        cls.upgradeable.length > 0 ||
        selectableAllTurns.length > 0)
    ) {
      if (this.canUseAttachOptions()) {
        const optRes = await this.fetchAttachOptionsDeduped({
          source: this.activeSourceKey,
          target: this.activeTargetKey,
          mode: this.activeMode,
        });
        if (token !== this.step2Token || this.step2Qp !== qp) {
          return;
        }
        if (optRes) {
          const ranges = (optRes.ranges ?? {}) as Record<string, unknown>;
          if (optRes.classification) {
            effCls = optRes.classification as TurnClassification;
          }
          if (Array.isArray(optRes.all_turns)) {
            effAllTurns = optRes.all_turns as number[];
          }
          const optTotal =
            typeof optRes.source_turn_count === "number"
              ? optRes.source_turn_count
              : totalTurns;
          const meta = {
            sourceKey: this.activeSourceKey,
            targetKey: this.activeTargetKey,
            targetCli: resolveTargetCli(state, this.activeTargetKey),
            targetLabel,
            sourceTurnCount: optTotal,
            classification: effCls,
          };
          incPrev = this.optionEntryToBudgetPreview(ranges.incremental, meta);
          upgPrev = this.optionEntryToBudgetPreview(ranges.upgradeable, meta);
          allPrev = this.optionEntryToBudgetPreview(ranges.all, meta);
        }
      } else {
        const safePreview = async (turns: number[]) => {
          if (turns.length === 0 || !this.activeSourceKey || !this.activeTargetKey) {
            return null;
          }
          const res = await this.hubClient.preview({
            source: this.activeSourceKey,
            target: this.activeTargetKey,
            mode: this.activeMode,
            turns,
          });
          return res.ok ? res : null;
        };
        [incPrev, upgPrev, allPrev] = await Promise.all([
          safePreview(cls.incremental),
          safePreview(cls.upgradeable),
          safePreview(selectableAllTurns),
        ]);
        if (token !== this.step2Token || this.step2Qp !== qp) {
          return;
        }
      }
    }

    const built = buildStep2OrderAndDefault({
      classification: effCls,
      allTurns: effAllTurns,
      targetLabel,
      incPrev,
      upgPrev,
      allPrev,
    });
    const items: Step2QuickPickItem[] = built.items.map((desc) => ({ ...desc }));
    qp.items = items;

    if (items.length > 0) {
      const preserved = prevActiveRowKind
        ? items.find((it) => it.rowKind === prevActiveRowKind)
        : undefined;
      const defaultItem =
        preserved ??
        items.find((it) => it.rowKind === built.defaultRowKind) ??
        items[0];
      qp.activeItems = [defaultItem];
      this.updateStep2Placeholder(qp, defaultItem.preview);
    }
  }

  async switchMode(): Promise<void> {
    if (this.currentStep !== 2 || !this.step2Qp) {
      return;
    }
    this.activeMode = nextPackingMode(this.activeMode);
    if (this.flowKind === "source_first") {
      await this.populateSendStep2(this.step2Qp, this.activeMode);
      return;
    }
    await this.populateStep2(this.step2Qp);
  }

  async openPreviewFromStep2(): Promise<void> {
    if (!this.activeSourceKey || !this.activeTargetKey) {
      return;
    }
    const activeItem = this.step2Qp?.activeItems[0];
    const isSourceFirst = this.flowKind === "source_first";
    const turns = activeItem
      ? [...activeItem.turns]
      : isSourceFirst
      ? [...this.sendDefaultTurns]
      : [];
    const mode =
      isSourceFirst &&
      (activeItem?.optionKind === "full_qa" ||
        activeItem?.optionKind === "index_only" ||
        activeItem?.optionKind === "independent_review")
        ? activeItem.optionKind
        : this.activeMode;
    const sourceKey = this.activeSourceKey;
    const targetKey = this.activeTargetKey;

    this.step2Qp?.hide();
    await this.setAttachStepContext(0);
    await this.previewManager.open({
      sourceKey,
      targetKey,
      mode,
      turns,
      onStateChanged: this.onStateChanged,
    });
  }

  async selectStep1Target(targetKey: string): Promise<boolean> {
    if (
      this.flowKind !== "source_first" ||
      this.currentStep !== 1 ||
      !this.step1Qp
    ) {
      return false;
    }
    const match = this.step1Qp.items.find((it) => it.targetKey === targetKey);
    if (!match) {
      return false;
    }
    if (match.rowType === "staged_preview" && match.batchId && match.itemId) {
      this.step1Qp.hide();
      await this.setAttachStepContext(0);
      await this.previewManager.openStagedItemPreview(
        match.batchId,
        match.itemId,
        {
          targetKey: match.targetKey,
          onStateChanged: this.onStateChanged,
        }
      );
      return true;
    }
    this.activeTargetKey = targetKey;
    this.step1Qp.hide();
    await this.openSendStep2();
    return true;
  }

  async selectStep2Option(optionKind: SendStep2OptionKind): Promise<boolean> {
    if (
      this.flowKind !== "source_first" ||
      this.currentStep !== 2 ||
      !this.step2Qp
    ) {
      return false;
    }
    const match = this.step2Qp.items.find((it) => it.optionKind === optionKind);
    if (!match) {
      return false;
    }
    this.step2Qp.hide();
    await this.setAttachStepContext(0);
    await this.executeSendStep2Choice(match);
    return true;
  }

  async selectStep1Source(sourceKey: string): Promise<boolean> {
    if (this.currentStep !== 1 || !this.step1Qp) {
      return false;
    }
    const match = this.step1Qp.items.find((it) => it.sessionKey === sourceKey);
    if (!match?.sessionKey) {
      return false;
    }
    this.activeSourceKey = match.sessionKey;
    this.step1Qp.hide();
    await this.openStep2();
    return true;
  }

  async selectStep2Kind(rowKind: Step2RowKind): Promise<boolean> {
    if (this.currentStep !== 2 || !this.step2Qp) {
      return false;
    }
    const match = this.step2Qp.items.find((it) => it.rowKind === rowKind);
    if (!match) {
      return false;
    }
    this.step2Qp.hide();
    await this.setAttachStepContext(0);
    await this.executeStep2Choice(match);
    return true;
  }

  private async executeStep2Choice(item: Step2QuickPickItem): Promise<void> {
    if (!this.activeSourceKey || !this.activeTargetKey) {
      return;
    }
    const sourceKey = this.activeSourceKey;
    const targetKey = this.activeTargetKey;

    if (item.rowKind === "custom") {
      await this.previewManager.open({
        sourceKey,
        targetKey,
        mode: this.activeMode,
        turns: item.turns,
        onStateChanged: this.onStateChanged,
      });
      return;
    }

    let turns = item.turns;
    let snapshotToUse = item.preview?.snapshot;
    if (item.rowKind === "recent") {
      const state = this.hubClient.readSnapshot().state;
      const total = state.sessions[sourceKey]?.turn_count ?? 1;
      const cls = classifyTurnsFromState(state, sourceKey, targetKey, total);
      const inFlightSet = new Set<number>([
        ...cls.in_flight.staged,
        ...cls.in_flight.verifying,
        ...cls.in_flight.unconfirmed,
      ]);
      const raw = await vscode.window.showInputBox({
        title: "最近 N 轮",
        prompt: `输入要附加的最近轮数（共 ${total} 轮）`,
        value: String(Math.min(3, total)),
        validateInput: (val) => {
          const n = Number(val.trim());
          if (!Number.isInteger(n) || n < 1 || n > total) {
            return `请输入 1 到 ${total} 之间的整数`;
          }
          return null;
        },
      });
      if (!raw) {
        return;
      }
      const count = Number(raw.trim());
      turns = [];
      for (let t = Math.max(1, total - count + 1); t <= total; t++) {
        if (!inFlightSet.has(t)) {
          turns.push(t);
        }
      }
      snapshotToUse = undefined;
      if (turns.length === 0) {
        void vscode.window.showWarningMessage(
          `最近 ${count} 轮均处于待附或核对中，未重复添加。`
        );
        return;
      }
    }

    if (!snapshotToUse && turns.length > 0 && item.rowKind !== "recent") {
      const prevRes = await this.hubClient.preview({
        source: sourceKey,
        target: targetKey,
        mode: this.activeMode,
        turns,
      });
      if (prevRes.ok && prevRes.snapshot) {
        snapshotToUse = prevRes.snapshot;
      }
    }

    await this.stageWithRefusalHandling(
      sourceKey,
      targetKey,
      this.activeMode,
      turns,
      false,
      snapshotToUse
    );
  }

  private async stageWithRefusalHandling(
    sourceKey: string,
    targetKey: string,
    mode: PackingMode,
    turns: number[],
    replace: boolean,
    snapshot?: PreviewSuccessResult["snapshot"],
    expectedDest?: { batchId?: string; revision?: number }
  ): Promise<boolean> {
    const orderedTurns = [...turns].sort((a, b) => a - b);
    const canUseSnapshot =
      snapshot &&
      snapshot.source_key === sourceKey &&
      snapshot.mode === mode &&
      JSON.stringify([...snapshot.turns].sort((a, b) => a - b)) ===
        JSON.stringify(orderedTurns);
    const res = canUseSnapshot
      ? await this.hubClient.stageWithSnapshot(
          {
            source: sourceKey,
            target: targetKey,
            mode,
            turns: orderedTurns,
            replace,
            expectedDestBatchId: expectedDest?.batchId,
            expectedDestRevision: expectedDest?.revision,
          },
          snapshot
        )
      : await this.hubClient.stage({
          source: sourceKey,
          target: targetKey,
          mode,
          turns: orderedTurns,
          replace,
          expectedDestBatchId: expectedDest?.batchId,
          expectedDestRevision: expectedDest?.revision,
        });
    if (res.ok) {
      if (this.onStateChanged) {
        await this.onStateChanged();
      }
      const targetCli: CliKind =
        res.batch?.target_cli ??
        (targetKey.startsWith("codex:")
          ? "codex"
          : targetKey.startsWith("agy:")
          ? "agy"
          : "claude");
      const goBtn = formatStagingGoButtonLabel(targetCli);
      void vscode.window
        .showInformationMessage(formatStagingNextStep(targetCli), goBtn)
        .then(async (picked) => {
          if (picked === goBtn) {
            if (targetKey.startsWith("term:")) {
              await this.terminalManager.focusTerminalById(targetKey.slice(5));
            } else {
              const focused = await this.terminalManager.focusSession(targetKey);
              if (!focused) {
                await this.terminalManager.reopenSession(targetKey);
              }
            }
          }
        });
      return true;
    }

    if (res.error === "batch_changed") {
      void vscode.window.showWarningMessage(
        `目标批内容已变化，未执行替换，请重新确认（${res.message}）`
      );
      if (this.onStateChanged) {
        await this.onStateChanged();
      }
      return false;
    }

    if (res.error === "turns_in_flight") {
      const pick = await vscode.window.showWarningMessage(
        `${res.message}。可在预览面板中核对或改选其他轮次。`,
        "打开预览"
      );
      if (pick === "打开预览") {
        await this.previewManager.open({
          sourceKey,
          targetKey,
          mode,
          turns: orderedTurns.filter(
            (t) => !(res.conflicting_turns ?? []).includes(t)
          ),
          onStateChanged: this.onStateChanged,
        });
      }
      return false;
    }

    if (res.error === "over_budget") {
      const pick = await vscode.window.showQuickPick(
        [
          { label: "缩小范围（打开预览）", action: "shrink" as const },
          { label: "改为只给目录", action: "index_only" as const },
          { label: "取消这次添加", action: "cancel" as const },
        ],
        {
          title: "超出目标上限 · 这一项没加入",
          placeHolder: res.message,
        }
      );
      if (pick?.action === "shrink") {
        await this.previewManager.open({
          sourceKey,
          targetKey,
          mode,
          turns: orderedTurns,
          onStateChanged: this.onStateChanged,
        });
      } else if (pick?.action === "index_only") {
        return this.stageWithRefusalHandling(
          sourceKey,
          targetKey,
          "index_only",
          orderedTurns,
          false,
          undefined,
          undefined
        );
      }
      return false;
    }

    if (res.error === "review_batch_conflict") {
      const destBatchId = res.existing_batch_id ?? res.existing_batch?.batch_id;
      const destRev =
        res.existing_batch_revision ?? res.existing_batch?.revision;
      const pick = await vscode.window.showQuickPick(
        [
          { label: "改投别的会话…", action: "retarget" as const },
          { label: "取消这次添加", action: "cancel" as const },
          { label: "明确替换原来那批", action: "replace" as const },
        ],
        {
          title: "独立审查要单独成批 · 这一项没加入",
          placeHolder: res.message,
        }
      );
      if (pick?.action === "retarget") {
        const snap = this.hubClient.readSnapshot().state;
        const origCli = targetKey.startsWith("term:")
          ? snap.terminals[targetKey.slice(5)]?.cli ?? null
          : snap.sessions[targetKey]?.cli ?? null;
        const targets: (vscode.QuickPickItem & {
          targetKey: string;
          cli: CliKind | null;
        })[] = [];
        for (const s of Object.values(snap.sessions)) {
          if (
            !s ||
            s.closed ||
            s.status === "closed" ||
            s.session_key === sourceKey ||
            s.session_key === targetKey
          ) {
            continue;
          }
          targets.push({
            label: resolveSessionDisplayLabel(s),
            description: s.session_key,
            targetKey: s.session_key,
            cli: s.cli,
          });
        }
        for (const t of Object.values(snap.terminals)) {
          const termTgtKey = `term:${t.term_id}`;
          if (
            !t ||
            t.closed ||
            t.session_key ||
            !t.created_by_hub ||
            !t.cli ||
            t.binding_state !== "pending_first_turn" ||
            termTgtKey === targetKey
          ) {
            continue;
          }
          targets.push({
            label: t.label,
            description: "已定位终端 · 等待首轮确认",
            targetKey: termTgtKey,
            cli: t.cli,
          });
        }
        const chosen = await vscode.window.showQuickPick(targets, {
          title: "改投别的会话",
          placeHolder: "选择接收这一项的目标会话",
        });
        if (chosen) {
          if (snapshot && origCli && chosen.cli === origCli) {
            return this.stageWithRefusalHandling(
              sourceKey,
              chosen.targetKey,
              mode,
              orderedTurns,
              false,
              snapshot
            );
          }
          const newPrev = await this.hubClient.preview({
            source: sourceKey,
            target: chosen.targetKey,
            mode,
            turns: orderedTurns,
          });
          if (!newPrev.ok) {
            void vscode.window.showErrorMessage(`预览失败：${newPrev.message}`);
            return false;
          }
          const confirmPick = await vscode.window.showQuickPick(
            [
              {
                label: "确认按新目标预览待附",
                description: newPrev.combined_budget.summary_text,
                action: "confirm" as const,
              },
              {
                label: "打开预览面板核对",
                action: "preview" as const,
              },
              { label: "取消", action: "cancel" as const },
            ],
            {
              title: `改投后目标预算单位已变化（${origCli ?? "?"} → ${
                chosen.cli ?? newPrev.target_cli
              }）`,
              placeHolder: `${chosen.label}：${newPrev.combined_budget.summary_text}`,
            }
          );
          if (confirmPick?.action === "confirm") {
            return this.stageWithRefusalHandling(
              sourceKey,
              chosen.targetKey,
              mode,
              orderedTurns,
              false,
              newPrev.snapshot
            );
          }
          if (confirmPick?.action === "preview") {
            await this.previewManager.open({
              sourceKey,
              targetKey: chosen.targetKey,
              mode,
              turns: orderedTurns,
              onStateChanged: this.onStateChanged,
            });
          }
          return false;
        }
      } else if (pick?.action === "replace") {
        return this.stageWithRefusalHandling(
          sourceKey,
          targetKey,
          mode,
          orderedTurns,
          true,
          snapshot,
          { batchId: destBatchId, revision: destRev }
        );
      }
      return false;
    }

    void vscode.window.showErrorMessage(`待附失败：${res.message}`);
    return false;
  }

  async refreshIfOpen(): Promise<void> {
    if (this.currentStep === 1 && this.step1Qp) {
      if (this.flowKind === "source_first" && this.activeSourceKey) {
        return;
      }
      if (this.activeTargetKey) {
        const activeKey = this.step1Qp.activeItems[0]?.sessionKey;
        const state = this.hubClient.readSnapshot().state;
        const nextItems = this.buildStep1Items(state, this.activeTargetKey);
        this.step1Qp.items = nextItems;
        if (activeKey) {
          const match = nextItems.find((it) => it.sessionKey === activeKey);
          if (match) {
            this.step1Qp.activeItems = [match];
          }
        }
      }
    } else if (this.currentStep === 2 && this.step2Qp) {
      if (this.flowKind === "source_first") {
        await this.populateSendStep2(this.step2Qp);
      } else {
        await this.populateStep2(this.step2Qp);
      }
    }
  }

  async hide(): Promise<void> {
    this.step1Qp?.hide();
    this.step2Qp?.hide();
    await this.setAttachStepContext(0);
  }

  dispose(): void {
    this.step1Qp?.dispose();
    this.step2Qp?.dispose();
    void this.setAttachStepContext(0);
  }
}
