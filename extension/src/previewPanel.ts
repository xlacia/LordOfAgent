import * as crypto from "crypto";
import * as path from "path";
import * as vscode from "vscode";
import { HubClient } from "./hubClient";
import { TerminalManager } from "./terminalManager";
import {
  BatchItem,
  BatchRecord,
  BudgetCheck,
  EvidenceFileSpec,
  HubState,
  PackingMode,
  ParsedVisibleTurn,
  PreviewSnapshot,
  PreviewSuccessResult,
} from "./types";
import {
  classifyTurnsFromState,
  computePreviewSegments,
  computeReviewPromptHint,
  formatBudgetUnitName,
  formatClockHHMM,
  formatStagingGoButtonLabel,
  formatStagingNextStep,
  formatTurnRangeCompact,
  formatTurnsCn,
  formatUpgradeableOriginLabel,
  getCliVisual,
  getTargetDisplayLabel,
  measureTextBudget,
  MODE_LABELS_CN,
  PreviewDisplaySegment,
  reconcileTargetKey,
  resolveSessionDisplayLabel,
  resolveTargetTerminalBackend,
} from "./viewModel";

export interface OpenPreviewOptions {
  sourceKey: string;
  targetKey: string;
  mode: PackingMode;
  turns: number[];
  neutralPrompt?: string;
  evidenceFiles?: EvidenceFileSpec[];
  editingBatchId?: string | null;
  editingItemId?: string | null;
  sourceTurnCountAtStage?: number | null;
  readOnlyStagedItem?: boolean;
  onStateChanged?: () => Promise<void>;
}

export interface ReadOnlyStagedPreviewState {
  batch: BatchRecord;
  item: BatchItem;
  onStateChanged?: () => Promise<void>;
}

export interface EditContext {
  expectedBatchId: string;
  itemId: string;
  oldTargetKey: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeDisplayPath(filePath: string): string {
  const wsFolder = vscode.workspace.workspaceFolders?.[0];
  if (wsFolder) {
    const rel = path.relative(wsFolder.uri.fsPath, filePath);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, "/");
    }
  }
  return filePath.replace(/\\/g, "/");
}

function formatInFlightStatusLabel(
  status: "staged" | "verifying" | "unconfirmed"
): string {
  if (status === "staged") {
    return "待附中";
  }
  if (status === "verifying") {
    return "核对中";
  }
  return "未确认（不重复添加）";
}

export function selectEffectiveCombinedBudget(params: {
  hubState: HubState;
  targetKey: string;
  preview: PreviewSuccessResult;
  editContext: EditContext | null;
}): BudgetCheck {
  const { hubState, targetKey, preview, editContext } = params;
  if (
    editContext &&
    targetKey === editContext.oldTargetKey &&
    preview.mode !== "independent_review"
  ) {
    const existingBatch = hubState.batches[targetKey];
    if (existingBatch && existingBatch.status === "staged") {
      const otherItems = existingBatch.items.filter(
        (it) => it.item_id !== editContext.itemId
      );
      if (otherItems.length === 0) {
        return preview.budget;
      }
      if (existingBatch.mode_family === "normal") {
        const combinedText = [
          ...otherItems.map((it) => it.rendered_text),
          preview.rendered_text,
        ].join("\n\n");
        return measureTextBudget(preview.target_cli, combinedText);
      }
    }
  }
  return preview.combined_budget;
}

export interface ParsedTurnRangeResult {
  selected: number[];
  invalidTokens: string[];
  skippedDisabled: number[];
}

export interface TurnSizeEstimate {
  turn: number;
  userLen: number;
  assistantLen: number;
  tokensFull: number;
  tokensIndex: number;
  tokensReview: number;
  charsFull: number;
  charsIndex: number;
  charsReview: number;
  bytesFull: number;
  bytesIndex: number;
  bytesReview: number;
}

const FULLWIDTH_DIGIT_RE = /[\uFF10-\uFF19]/g;
const RANGE_CONNECTOR_SPACE_RE = /\s*([-－~～—–]|到)\s*/g;
const TURN_SEPARATOR_RE = /[,，、;；\s\u3000]+/;

/**
 * Parse a user-entered turn range expression into deduplicated sorted turn numbers.
 * Supports half/full-width digits, `,` `，` `、` `;` `；` whitespace separators,
 * range connectors `-` `－` `~` `～` `—` `–` `到`, and reversed ranges (`9-7`).
 * Out-of-range or malformed tokens are reported in `invalidTokens` and ignored.
 */
export function parseTurnRangeExpression(
  rawInput: string,
  maxTurn: number,
  disabledTurns?: ReadonlySet<number>
): ParsedTurnRangeResult {
  const safeMax = Number.isFinite(maxTurn) && maxTurn > 0 ? Math.floor(maxTurn) : 0;
  const trimmed = String(rawInput ?? "").trim();
  if (!trimmed) {
    return { selected: [], invalidTokens: [], skippedDisabled: [] };
  }
  const normalizedDigits = trimmed.replace(FULLWIDTH_DIGIT_RE, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xff10 + 0x30)
  );
  // Collapse whitespace around explicit range connectors without merging space-separated numbers
  const normalized = normalizedDigits.replace(RANGE_CONNECTOR_SPACE_RE, "-");
  const rawTokens = normalized.split(TURN_SEPARATOR_RE).filter(Boolean);

  const selectedSet = new Set<number>();
  const invalidTokens: string[] = [];
  const skippedSet = new Set<number>();

  for (const tok of rawTokens) {
    const singleMatch = /^(\d+)$/.exec(tok);
    if (singleMatch) {
      const n = Number(singleMatch[1]);
      if (!Number.isSafeInteger(n) || n < 1 || n > safeMax) {
        invalidTokens.push(tok);
        continue;
      }
      if (disabledTurns?.has(n)) {
        skippedSet.add(n);
      } else {
        selectedSet.add(n);
      }
      continue;
    }

    const rangeMatch = /^(\d+)-(\d+)$/.exec(tok);
    if (rangeMatch) {
      const a = Number(rangeMatch[1]);
      const b = Number(rangeMatch[2]);
      if (
        !Number.isSafeInteger(a) ||
        !Number.isSafeInteger(b) ||
        a < 1 ||
        b < 1 ||
        a > safeMax ||
        b > safeMax
      ) {
        invalidTokens.push(tok);
        continue;
      }
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      for (let t = lo; t <= hi; t++) {
        if (disabledTurns?.has(t)) {
          skippedSet.add(t);
        } else {
          selectedSet.add(t);
        }
      }
      continue;
    }

    invalidTokens.push(tok);
  }

  return {
    selected: Array.from(selectedSet).sort((a, b) => a - b),
    invalidTokens,
    skippedDisabled: Array.from(skippedSet).sort((a, b) => a - b),
  };
}

/**
 * Format sorted turn numbers into compact ASCII ranges for the range input box
 * (e.g. `[1,2,3,5,7,8,9]` -> `"1-3, 5, 7-9"`).
 */
export function formatCompactTurnRanges(turns: readonly number[]): string {
  const uniq = Array.from(
    new Set(turns.filter((n) => Number.isInteger(n) && n > 0))
  ).sort((a, b) => a - b);
  if (uniq.length === 0) {
    return "";
  }
  const parts: string[] = [];
  let start = uniq[0];
  let prev = uniq[0];
  for (let i = 1; i < uniq.length; i++) {
    const cur = uniq[i];
    if (cur === prev + 1) {
      prev = cur;
    } else {
      parts.push(start === prev ? String(start) : `${start}-${prev}`);
      start = cur;
      prev = cur;
    }
  }
  parts.push(start === prev ? String(start) : `${start}-${prev}`);
  return parts.join(", ");
}

function estimateTextMetrics(text: string, fullCharLen: number): {
  chars: number;
  tokens: number;
  bytes: number;
} {
  const safe = typeof text === "string" ? text : "";
  const sampleLen = safe.length;
  const targetLen = Math.max(sampleLen, Math.max(0, Math.floor(fullCharLen || 0)));
  if (targetLen === 0) {
    return { chars: 0, tokens: 0, bytes: 0 };
  }
  let ascii = 0;
  let totalCp = 0;
  let sampleBytes = 0;
  for (const ch of safe) {
    totalCp += 1;
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 128) {
      ascii += 1;
      sampleBytes += 1;
    } else if (cp < 0x800) {
      sampleBytes += 2;
    } else if (cp < 0x10000) {
      sampleBytes += 3;
    } else {
      sampleBytes += 4;
    }
  }
  const scale = sampleLen > 0 ? targetLen / sampleLen : 1;
  const chars = sampleLen > 0 ? Math.round(totalCp * scale) : targetLen;
  const nonAscii = totalCp - ascii;
  const sampleTokens = Math.ceil(ascii / 4) + nonAscii;
  const tokens = sampleLen > 0 ? Math.ceil(sampleTokens * scale) : Math.ceil(targetLen / 3);
  const bytes = sampleLen > 0 ? Math.round(sampleBytes * scale) : targetLen * 2;
  return { chars, tokens, bytes };
}

function computeTurnSizeEstimate(
  turn: number,
  userText: string,
  assistantText: string,
  userLen?: number,
  assistantLen?: number
): TurnSizeEstimate {
  const uLen = Math.max(userText.length, Number(userLen || 0));
  const aLen = Math.max(assistantText.length, Number(assistantLen || 0));
  const uFull = estimateTextMetrics(userText, uLen);
  const aFull = estimateTextMetrics(assistantText, aLen);
  const firstLine = (userText.split(/\r?\n/, 1)[0] || "").slice(0, 140);
  const uIndex = estimateTextMetrics(firstLine, firstLine.length);
  // Per-turn header/label overhead in rendered blocks
  const qaOverheadChars = 32;
  const qaOverheadTok = 12;
  const qaOverheadBytes = 48;
  const idxOverheadChars = 24;
  const idxOverheadTok = 10;
  const idxOverheadBytes = 36;
  return {
    turn,
    userLen: uLen,
    assistantLen: aLen,
    tokensFull: uFull.tokens + aFull.tokens + qaOverheadTok,
    tokensIndex: uIndex.tokens + idxOverheadTok,
    tokensReview: uFull.tokens + idxOverheadTok,
    charsFull: uFull.chars + aFull.chars + qaOverheadChars,
    charsIndex: uIndex.chars + idxOverheadChars,
    charsReview: uFull.chars + idxOverheadChars,
    bytesFull: uFull.bytes + aFull.bytes + qaOverheadBytes,
    bytesIndex: uIndex.bytes + idxOverheadBytes,
    bytesReview: uFull.bytes + idxOverheadBytes,
  };
}

export class PreviewPanelManager implements vscode.Disposable {
  private panel: vscode.WebviewPanel | null = null;
  private htmlInitialized = false;
  private state: OpenPreviewOptions | null = null;
  private readOnlyStagedState: ReadOnlyStagedPreviewState | null = null;
  private editContext: EditContext | null = null;
  private originalTargetKey: string | null = null;
  private originalExposureInfo: {
    targetLabel: string;
    timeStr: string;
    turnsLabel: string;
  } | null = null;
  private turnsData: ParsedVisibleTurn[] = [];
  private turnSizes = new Map<number, TurnSizeEstimate>();
  private selectedTurns = new Set<number>();
  private rangeInputText = "";
  private rangeInvalidTokens: string[] = [];
  private rangeSkippedDisabled: number[] = [];
  private upgradeableExpanded = false;
  private reviewOtherTurnsExpanded = false;
  private expandedFolds = new Set<string>();
  private lastPreview: PreviewSuccessResult | null = null;
  private currentSnapshot: PreviewSnapshot | null = null;
  private lastSnapshotFingerprint: string | null = null;
  private lastError: string | null = null;
  private previewRequestSeq = 0;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly hubClient: HubClient,
    private readonly terminalManager: TerminalManager
  ) {}

  isOpen(): boolean {
    return this.panel !== null;
  }

  isReadOnlyStagedPreview(): boolean {
    return this.readOnlyStagedState !== null;
  }

  getReadOnlyStagedState(): ReadOnlyStagedPreviewState | null {
    return this.readOnlyStagedState;
  }

  getPanel(): vscode.WebviewPanel | null {
    return this.panel;
  }

  getCurrentRenderedText(): string {
    if (this.readOnlyStagedState) {
      return this.readOnlyStagedState.item.rendered_text;
    }
    return this.currentSnapshot?.rendered_text ?? this.lastPreview?.rendered_text ?? "";
  }

  getCurrentSnapshot(): PreviewSnapshot | null {
    return this.currentSnapshot;
  }

  getPreviewRequestSeq(): number {
    return this.previewRequestSeq;
  }

  getEditContext(): EditContext | null {
    return this.editContext;
  }

  getSelectedTurns(): number[] {
    return Array.from(this.selectedTurns).sort((a, b) => a - b);
  }

  private computeParamsFingerprint(): string {
    if (!this.state) {
      return "";
    }
    const orderedTurns = Array.from(this.selectedTurns).sort((a, b) => a - b);
    const isReview = this.state.mode === "independent_review";
    return JSON.stringify({
      sourceKey: this.state.sourceKey,
      targetKey: this.state.targetKey,
      mode: this.state.mode,
      turns: orderedTurns,
      neutralPrompt: isReview ? (this.state.neutralPrompt ?? "").trim() : "",
      evidenceFiles: isReview ? this.state.evidenceFiles ?? [] : [],
    });
  }

  private getInFlightTurnStatusMap(
    hubState: HubState,
    targetKey: string
  ): Map<number, "staged" | "verifying" | "unconfirmed"> {
    const excludeItemId =
      this.editContext && targetKey === this.editContext.oldTargetKey
        ? this.editContext.itemId
        : null;
    const maxTurn = Math.max(
      0,
      ...this.turnsData.map((t) => t.turn),
      hubState.sessions[this.state?.sourceKey ?? ""]?.turn_count ?? 0
    );
    const cls = classifyTurnsFromState(
      hubState,
      this.state?.sourceKey ?? "",
      targetKey,
      maxTurn,
      { excludeItemId }
    );
    const map = new Map<number, "staged" | "verifying" | "unconfirmed">();
    for (const t of cls.in_flight.staged) {
      map.set(t, "staged");
    }
    for (const t of cls.in_flight.verifying) {
      map.set(t, "verifying");
    }
    for (const t of cls.in_flight.unconfirmed) {
      map.set(t, "unconfirmed");
    }
    return map;
  }

  async retargetTo(targetKey: string): Promise<void> {
    if (!this.state) {
      return;
    }
    const hubState = this.hubClient.readSnapshot().state;
    const resolvedTarget = reconcileTargetKey(hubState, targetKey) ?? targetKey;
    this.state.targetKey = resolvedTarget;

    // Exclude any turns already in-flight at the new destination target
    const inFlightMap = this.getInFlightTurnStatusMap(hubState, resolvedTarget);
    for (const t of Array.from(this.selectedTurns)) {
      if (inFlightMap.has(t)) {
        this.selectedTurns.delete(t);
      }
    }
    await this.recomputeAndRender();
  }

  private ensurePanel(title: string): void {
    if (!this.panel) {
      this.htmlInitialized = false;
      this.panel = vscode.window.createWebviewPanel(
        "lordOfAgent.preview",
        title,
        vscode.ViewColumn.Active,
        {
          enableScripts: true,
          retainContextWhenHidden: true,
        }
      );
      this.panel.iconPath = vscode.Uri.joinPath(
        this.extensionUri,
        "media",
        "hub-activity.svg"
      );
      this.panel.onDidDispose(() => {
        this.panel = null;
        this.clearSessionState();
      });
      this.panel.webview.onDidReceiveMessage((msg) => {
        void this.handleMessage(msg);
      });
    } else {
      this.panel.title = title;
      this.panel.reveal(vscode.ViewColumn.Active);
    }
  }

  async openStagedItemPreview(
    batchId: string,
    itemId: string,
    options?: {
      targetKey?: string;
      batch?: BatchRecord;
      item?: BatchItem;
      onStateChanged?: () => Promise<void>;
    }
  ): Promise<boolean> {
    let batch: BatchRecord | undefined = options?.batch;
    if (batchId) {
      try {
        const shown = await this.hubClient.batchShowById(batchId);
        if (shown.ok && shown.batch) {
          batch = shown.batch;
        }
      } catch {
        // Fall back to snapshot read below.
      }
    }

    const hubState = this.hubClient.readSnapshot().state;
    if (!batch) {
      if (batchId) {
        for (const b of Object.values(hubState.batches)) {
          if (b && b.batch_id === batchId) {
            batch = b;
            break;
          }
        }
        if (!batch) {
          for (const b of Object.values(hubState.pending_receipts)) {
            if (b && b.batch_id === batchId) {
              batch = b;
              break;
            }
          }
        }
      } else if (options?.targetKey) {
        batch = hubState.batches[options.targetKey];
      }
    }

    const item =
      batch?.items.find((it) => it.item_id === itemId) ??
      (options?.item && options.item.item_id === itemId
        ? options.item
        : undefined);
    if (!batch || !item) {
      void vscode.window.showWarningMessage("未找到对应的已暂存条目。");
      return false;
    }

    this.previewRequestSeq++;
    this.readOnlyStagedState = {
      batch,
      item,
      onStateChanged: options?.onStateChanged,
    };
    this.state = null;
    this.editContext = null;
    this.originalTargetKey = batch.target_key;
    this.originalExposureInfo = null;
    this.turnsData = [];
    this.turnSizes.clear();
    this.selectedTurns = new Set<number>(item.turns);
    this.rangeInputText = formatCompactTurnRanges(item.turns);
    this.rangeInvalidTokens = [];
    this.rangeSkippedDisabled = [];
    this.upgradeableExpanded = false;
    this.reviewOtherTurnsExpanded = false;
    this.expandedFolds.clear();
    this.lastPreview = null;
    this.currentSnapshot = null;
    this.lastSnapshotFingerprint = null;
    this.lastError = null;

    const titleBase = `已暂存预览：${item.source_label} → ${batch.target_label}`;
    const panelTitle =
      item.mode === "independent_review" ? `${titleBase} · 独立审查` : titleBase;
    this.ensurePanel(panelTitle);
    this.renderHtml(hubState);
    return true;
  }

  async open(opts: OpenPreviewOptions): Promise<void> {
    if (opts.readOnlyStagedItem && opts.editingBatchId && opts.editingItemId) {
      await this.openStagedItemPreview(opts.editingBatchId, opts.editingItemId, {
        targetKey: opts.targetKey,
        onStateChanged: opts.onStateChanged,
      });
      return;
    }

    this.readOnlyStagedState = null;
    const hubState = this.hubClient.readSnapshot().state;
    const resolvedTarget =
      reconcileTargetKey(hubState, opts.targetKey) ?? opts.targetKey;
    this.state = {
      ...opts,
      targetKey: resolvedTarget,
      neutralPrompt: opts.neutralPrompt ?? "",
      evidenceFiles: [...(opts.evidenceFiles ?? [])],
    };
    this.editContext =
      opts.editingBatchId && opts.editingItemId
        ? {
            expectedBatchId: opts.editingBatchId,
            itemId: opts.editingItemId,
            oldTargetKey: resolvedTarget,
          }
        : null;
    this.originalTargetKey = resolvedTarget;
    this.originalExposureInfo = null;
    this.selectedTurns = new Set<number>(opts.turns);
    this.rangeInvalidTokens = [];
    this.rangeSkippedDisabled = [];
    this.upgradeableExpanded = false;
    this.reviewOtherTurnsExpanded = false;
    this.expandedFolds.clear();
    this.lastPreview = null;
    this.currentSnapshot = null;
    this.lastSnapshotFingerprint = null;
    this.lastError = null;

    await this.loadSourceTurns();

    // Filter out any turns already in-flight (except the edited item's own turns).
    // Never auto-check fallback/upgradeable turns when opts.turns is explicitly empty (MF-6).
    const inFlightMap = this.getInFlightTurnStatusMap(hubState, resolvedTarget);
    for (const t of Array.from(this.selectedTurns)) {
      if (inFlightMap.has(t)) {
        this.selectedTurns.delete(t);
      }
    }
    this.rangeInputText = formatCompactTurnRanges(Array.from(this.selectedTurns));

    this.ensurePanel("附加预览");
    if (this.selectedTurns.size > 0) {
      await this.recomputeAndRender();
    } else {
      this.lastError = "当前未勾选轮次，请先在左侧勾选要附上的轮次";
      this.renderHtml(hubState);
    }
  }

  private async loadSourceTurns(): Promise<void> {
    if (!this.state) {
      return;
    }
    const collected: ParsedVisibleTurn[] = [];
    const sizes = new Map<number, TurnSizeEstimate>();
    let offset = 0;
    try {
      for (let page = 0; page < 200; page++) {
        const res = await this.hubClient.readStructured(this.state.sourceKey, {
          maxChars: 100000,
          offset,
        });
        if (!res.ok) {
          break;
        }
        for (const t of res.turns) {
          collected.push({
            turn: t.turn,
            userText: t.user_text,
            assistantText: t.assistant_text,
          });
          sizes.set(
            t.turn,
            computeTurnSizeEstimate(
              t.turn,
              t.user_text,
              t.assistant_text,
              t.user_len,
              t.assistant_len
            )
          );
        }
        if (!res.has_more || res.next_offset <= offset) {
          break;
        }
        offset = res.next_offset;
      }
      this.turnsData = collected;
      this.turnSizes = sizes;
    } catch {
      this.turnsData = [];
      this.turnSizes = new Map();
    }
  }

  private computeLocalBudgetEstimate(
    hubState: HubState,
    orderedTurns: readonly number[]
  ): {
    targetCli: "claude" | "codex" | "agy";
    targetLabel: string;
    itemValue: number;
    combinedValue: number;
    hardLimit: number;
    softLimit: number;
    pct: number;
    overBudget: boolean;
    softWarning: boolean;
    budgetText: string;
    limitText: string;
    barColor: string;
  } {
    const targetKey = this.state!.targetKey;
    const targetLabel =
      this.lastPreview?.target_label ?? getTargetDisplayLabel(hubState, targetKey);
    const targetCli =
      this.lastPreview?.target_cli ??
      hubState.sessions[targetKey]?.cli ??
      hubState.terminals[targetKey.replace(/^term:/, "")]?.cli ??
      "codex";
    const targetVisual = getCliVisual(targetCli);
    const mode = this.state!.mode;
    const hardLimit = targetCli === "agy" ? 48 * 1024 : 10000;
    const softLimit = targetCli === "agy" ? 40 * 1024 : 8500;
    const unitName = formatBudgetUnitName(targetCli);

    // If we have an up-to-date exact preview for the current selection, use its exact budget
    const isExact =
      Boolean(this.lastPreview) &&
      this.lastSnapshotFingerprint === this.computeParamsFingerprint();
    if (isExact && this.lastPreview) {
      const itemBudget = this.lastPreview.budget;
      const combinedBudget = selectEffectiveCombinedBudget({
        hubState,
        targetKey,
        preview: this.lastPreview,
        editContext: this.editContext,
      });
      const pct = Math.min(
        100,
        Math.max(
          0,
          Math.round(
            (combinedBudget.effective_value / combinedBudget.hard_limit) * 100
          )
        )
      );
      let budgetText: string;
      if (combinedBudget.effective_value > itemBudget.effective_value) {
        if (targetCli === "agy") {
          budgetText = `本次约 ${(itemBudget.effective_value / 1024).toFixed(
            1
          )} · 合并计 ${(combinedBudget.effective_value / 1024).toFixed(
            1
          )} / 48 KiB`;
        } else {
          budgetText = `本次约 ${itemBudget.effective_value.toLocaleString(
            "en-US"
          )} · 合并计 ${combinedBudget.effective_value.toLocaleString(
            "en-US"
          )} / ${combinedBudget.hard_limit.toLocaleString("en-US")} ${unitName}`;
        }
      } else if (targetCli === "agy") {
        budgetText = `本次约 ${(combinedBudget.effective_value / 1024).toFixed(
          1
        )} KiB（含 ${combinedBudget.wrapper_overhead} B 包装）`;
      } else {
        budgetText = `本次约 ${combinedBudget.effective_value.toLocaleString(
          "en-US"
        )} ${unitName}（含引用头）`;
      }
      const limitText =
        targetCli === "agy"
          ? `${targetLabel}（${targetVisual.label}）单次上限 48 KiB`
          : `${targetLabel}（${targetVisual.label}）单次上限 ${combinedBudget.hard_limit.toLocaleString(
              "en-US"
            )} ${unitName}`;
      const barColor = combinedBudget.over_budget
        ? "#d16969"
        : combinedBudget.soft_warning
        ? "#e2a54a"
        : "#4c9df3";
      return {
        targetCli,
        targetLabel,
        itemValue: itemBudget.effective_value,
        combinedValue: combinedBudget.effective_value,
        hardLimit: combinedBudget.hard_limit,
        softLimit: combinedBudget.soft_limit,
        pct,
        overBudget: combinedBudget.over_budget,
        softWarning: combinedBudget.soft_warning,
        budgetText,
        limitText,
        barColor,
      };
    }

    // Pure local O(selected) estimate from cached per-turn sizes (0 subprocess calls!)
    let itemVal = 0;
    if (orderedTurns.length > 0) {
      const headerOverhead = targetCli === "agy" ? 360 : targetCli === "codex" ? 60 : 120;
      itemVal = headerOverhead;
      for (const t of orderedTurns) {
        const sz = this.turnSizes.get(t);
        if (!sz) continue;
        if (targetCli === "claude") {
          itemVal +=
            mode === "index_only"
              ? sz.charsIndex
              : mode === "independent_review"
              ? sz.charsReview
              : sz.charsFull;
        } else if (targetCli === "codex") {
          itemVal +=
            mode === "index_only"
              ? sz.tokensIndex
              : mode === "independent_review"
              ? sz.tokensReview
              : sz.tokensFull;
        } else {
          itemVal +=
            mode === "index_only"
              ? sz.bytesIndex
              : mode === "independent_review"
              ? sz.bytesReview
              : sz.bytesFull;
        }
      }
      if (mode === "independent_review" && this.state!.neutralPrompt) {
        const npBudget = measureTextBudget(targetCli, this.state!.neutralPrompt);
        itemVal += npBudget.raw_value;
      }
    }

    // Add existing staged batch items (for normal mode) locally
    let otherBatchVal = 0;
    if (mode !== "independent_review") {
      const existingBatch = hubState.batches[targetKey];
      if (existingBatch && existingBatch.status === "staged" && existingBatch.mode_family === "normal") {
        const excludeId =
          this.editContext && targetKey === this.editContext.oldTargetKey
            ? this.editContext.itemId
            : null;
        for (const it of existingBatch.items) {
          if (excludeId && it.item_id === excludeId) continue;
          otherBatchVal += measureTextBudget(targetCli, it.rendered_text).raw_value;
        }
      }
    }
    const combinedVal = itemVal + otherBatchVal;
    const pct = Math.min(100, Math.max(0, Math.round((combinedVal / hardLimit) * 100)));
    const overBudget = combinedVal > hardLimit;
    const softWarning = !overBudget && combinedVal > softLimit;

    let budgetText: string;
    if (orderedTurns.length === 0) {
      budgetText =
        targetCli === "agy"
          ? "0.0 / 48 KiB"
          : `0 / ${hardLimit.toLocaleString("en-US")} ${unitName}`;
    } else if (otherBatchVal > 0) {
      budgetText =
        targetCli === "agy"
          ? `估算约 ${(itemVal / 1024).toFixed(1)} · 合并约 ${(combinedVal / 1024).toFixed(1)} / 48 KiB`
          : `估算约 ${itemVal.toLocaleString("en-US")} · 合并约 ${combinedVal.toLocaleString("en-US")} / ${hardLimit.toLocaleString("en-US")} ${unitName}`;
    } else if (targetCli === "agy") {
      budgetText = `估算约 ${(combinedVal / 1024).toFixed(1)} / 48 KiB`;
    } else {
      budgetText = `估算约 ${combinedVal.toLocaleString("en-US")} / ${hardLimit.toLocaleString("en-US")} ${unitName}`;
    }
    const limitText =
      targetCli === "agy"
        ? `${targetLabel}（${targetVisual.label}）单次上限 48 KiB`
        : `${targetLabel}（${targetVisual.label}）单次上限 ${hardLimit.toLocaleString("en-US")} ${unitName}`;
    const barColor = overBudget ? "#d16969" : softWarning ? "#e2a54a" : "#4c9df3";

    return {
      targetCli,
      targetLabel,
      itemValue: itemVal,
      combinedValue: combinedVal,
      hardLimit,
      softLimit,
      pct,
      overBudget,
      softWarning,
      budgetText,
      limitText,
      barColor,
    };
  }

  private getSelectableTurnNumbers(hubState: HubState): number[] {
    if (!this.state) {
      return [];
    }
    const inFlightMap = this.getInFlightTurnStatusMap(hubState, this.state.targetKey);
    const out: number[] = [];
    for (const t of this.turnsData) {
      if (!inFlightMap.has(t.turn)) {
        out.push(t.turn);
      }
    }
    return out;
  }

  private postLocalSelectionUpdate(
    hubState: HubState,
    opts?: { preserveRangeInput?: boolean }
  ): void {
    if (!this.state) {
      return;
    }
    const orderedTurns = Array.from(this.selectedTurns).sort((a, b) => a - b);
    if (!opts?.preserveRangeInput) {
      this.rangeInputText = formatCompactTurnRanges(orderedTurns);
      this.rangeInvalidTokens = [];
      this.rangeSkippedDisabled = [];
    }
    if (orderedTurns.length === 0) {
      this.lastError = "当前未勾选轮次，请先在左侧勾选要附上的轮次";
    } else {
      this.lastError = null;
    }
    // Invalidate stale snapshot when selection diverges from last rendered snapshot
    if (this.lastSnapshotFingerprint !== this.computeParamsFingerprint()) {
      this.currentSnapshot = null;
    }

    const est = this.computeLocalBudgetEstimate(hubState, orderedTurns);
    const hasSelection = orderedTurns.length > 0;
    const isExactPreview =
      Boolean(this.lastPreview) &&
      this.lastSnapshotFingerprint === this.computeParamsFingerprint();

    const isWtTarget =
      resolveTargetTerminalBackend(hubState, this.state.targetKey) ===
      "windowsTerminal";
    const wtNoticeHtml = isWtTarget
      ? `<div class="hint-note" style="color:#f0c27a;padding:0 0 6px 0">目标终端运行在 Windows Terminal（不支持直接预填）：点「待附」将在下次提交时由钩子自动附上，或点「复制为文本」手动粘贴。</div>`
      : "";

    const footerHtml = `<div class="budget-row">
        <span id="budgetText">${escapeHtml(est.budgetText)}</span>
        <div class="bar-bg"><div id="budgetFill" class="bar-fill" style="width:${est.pct}%;background:${est.barColor}"></div></div>
        <span id="limitText" class="n">${escapeHtml(est.limitText)}</span>
      </div>
      ${wtNoticeHtml}
      <div class="btn-row">
        <button class="btn-primary" id="stageBtn" ${
          !hasSelection ? "disabled" : ""
        }>待附到 ${escapeHtml(est.targetLabel)}</button>
        <button class="btn-sec" id="copyBtn" ${
          !hasSelection ? "disabled" : ""
        }>复制为文本</button>
        <button class="btn-link" id="cancelBtn">取消</button>
      </div>`;

    if (this.panel && this.htmlInitialized) {
      void this.panel.webview.postMessage({
        type: "selectionSync",
        selectedTurns: orderedTurns,
        rangeText: this.rangeInputText,
        preserveRangeInput: Boolean(opts?.preserveRangeInput),
        invalidTokens: this.rangeInvalidTokens,
        skippedDisabled: this.rangeSkippedDisabled,
        budgetText: est.budgetText,
        limitText: est.limitText,
        budgetPct: est.pct,
        barColor: est.barColor,
        hasSelection,
        isExactPreview,
        footerHtml,
      });
    }
  }

  async recomputeAndRender(options?: { updateLeft?: boolean }): Promise<boolean> {
    if (!this.state) {
      return false;
    }
    const mySeq = ++this.previewRequestSeq;
    const hubState = this.hubClient.readSnapshot().state;
    const reconciledTarget =
      reconcileTargetKey(hubState, this.state.targetKey) ?? this.state.targetKey;
    this.state.targetKey = reconciledTarget;

    const srcSess = hubState.sessions[this.state.sourceKey];
    const sourceLabel = srcSess
      ? resolveSessionDisplayLabel(srcSess)
      : this.state.sourceKey;
    const targetLabel = getTargetDisplayLabel(hubState, this.state.targetKey);

    if (this.panel) {
      this.panel.title =
        this.state.mode === "independent_review"
          ? `附加预览：${sourceLabel} → ${targetLabel} · 独立审查`
          : `附加预览：${sourceLabel} → ${targetLabel}`;
    }

    const orderedTurns = Array.from(this.selectedTurns).sort((a, b) => a - b);
    if (orderedTurns.length === 0) {
      this.lastPreview = null;
      this.currentSnapshot = null;
      this.lastSnapshotFingerprint = null;
      this.lastError = "当前未勾选轮次，请先在左侧勾选要附上的轮次";
      this.renderHtml(hubState, options);
      return false;
    }

    const fingerprint = this.computeParamsFingerprint();
    const res = await this.hubClient.preview({
      source: this.state.sourceKey,
      target: this.state.targetKey,
      mode: this.state.mode,
      turns: orderedTurns,
      neutralPrompt:
        this.state.mode === "independent_review"
          ? this.state.neutralPrompt
          : "",
      evidenceFiles:
        this.state.mode === "independent_review"
          ? this.state.evidenceFiles
          : [],
    });

    // Reject stale out-of-order responses
    if (mySeq !== this.previewRequestSeq || !this.state) {
      return false;
    }

    if (res.ok) {
      this.lastPreview = res;
      this.currentSnapshot = res.snapshot;
      this.lastSnapshotFingerprint = fingerprint;
      this.lastError = null;
      if (
        this.state.targetKey === this.originalTargetKey &&
        res.prior_exposure.exposed
      ) {
        this.originalExposureInfo = {
          targetLabel: res.target_label,
          timeStr: formatClockHHMM(res.prior_exposure.latest_timestamp),
          turnsLabel: formatTurnRangeCompact(res.prior_exposure.exposed_turns),
        };
      }
      this.renderHtml(hubState, options);
      return true;
    }

    this.lastPreview = null;
    this.currentSnapshot = null;
    this.lastSnapshotFingerprint = null;
    this.lastError = res.message;
    this.renderHtml(hubState, options);
    return false;
  }

  private async ensureFreshSnapshot(
    incomingNeutralPrompt?: string
  ): Promise<PreviewSnapshot | null> {
    if (!this.state) {
      return null;
    }
    if (
      typeof incomingNeutralPrompt === "string" &&
      this.state.mode === "independent_review"
    ) {
      this.state.neutralPrompt = incomingNeutralPrompt;
    }
    const desiredFingerprint = this.computeParamsFingerprint();
    if (
      !this.currentSnapshot ||
      !this.lastPreview ||
      this.lastSnapshotFingerprint !== desiredFingerprint
    ) {
      const ok = await this.recomputeAndRender({ updateLeft: false });
      if (!ok) {
        return null;
      }
    }
    if (
      !this.currentSnapshot ||
      this.lastSnapshotFingerprint !== this.computeParamsFingerprint()
    ) {
      return null;
    }
    return this.currentSnapshot;
  }

  async handleMessage(msg: Record<string, unknown>): Promise<void> {
    if (this.readOnlyStagedState) {
      const ro = this.readOnlyStagedState;
      const type = String(msg.type ?? "");
      switch (type) {
        case "toggleFold": {
          const foldId = String(msg.foldId ?? "");
          if (this.expandedFolds.has(foldId)) {
            this.expandedFolds.delete(foldId);
          } else {
            this.expandedFolds.add(foldId);
          }
          this.renderHtml(this.hubClient.readSnapshot().state);
          break;
        }
        case "copy": {
          await vscode.env.clipboard.writeText(ro.item.rendered_text);
          void vscode.window.showInformationMessage("已将原文复制到剪贴板。");
          break;
        }
        case "switchToEdit": {
          if (ro.batch.status !== "staged" || ro.item.item_status !== "staged") {
            void vscode.window.showWarningMessage(
              "只有处于“待附加”状态的批次条目才可修改。"
            );
            break;
          }
          await this.open({
            sourceKey: ro.item.source_key,
            targetKey: ro.batch.target_key,
            mode: ro.item.mode,
            turns: [...ro.item.turns],
            neutralPrompt: ro.item.neutral_prompt,
            evidenceFiles: [...(ro.item.evidence_files ?? [])],
            editingBatchId: ro.batch.batch_id,
            editingItemId: ro.item.item_id,
            sourceTurnCountAtStage: ro.item.source_turn_count_at_stage,
            onStateChanged: ro.onStateChanged,
          });
          break;
        }
        case "cancel": {
          this.panel?.dispose();
          break;
        }
      }
      return;
    }

    if (!this.state) {
      return;
    }
    const type = String(msg.type ?? "");

    switch (type) {
      case "toggleTurn": {
        const turn = Number(msg.turn);
        const hubState = this.hubClient.readSnapshot().state;
        const inFlightMap = this.getInFlightTurnStatusMap(
          hubState,
          this.state.targetKey
        );
        if (inFlightMap.has(turn)) {
          return;
        }
        if (this.selectedTurns.has(turn)) {
          this.selectedTurns.delete(turn);
        } else {
          this.selectedTurns.add(turn);
        }
        // Zero-lag local selection sync (NEVER runs hubClient.preview subprocess!)
        this.postLocalSelectionUpdate(hubState);
        break;
      }
      case "selectAllTurns": {
        const hubState = this.hubClient.readSnapshot().state;
        const selectable = this.getSelectableTurnNumbers(hubState);
        this.selectedTurns = new Set<number>(selectable);
        this.postLocalSelectionUpdate(hubState);
        break;
      }
      case "invertTurns": {
        const hubState = this.hubClient.readSnapshot().state;
        const selectable = this.getSelectableTurnNumbers(hubState);
        const next = new Set<number>();
        for (const t of selectable) {
          if (!this.selectedTurns.has(t)) {
            next.add(t);
          }
        }
        this.selectedTurns = next;
        this.postLocalSelectionUpdate(hubState);
        break;
      }
      case "clearTurns": {
        const hubState = this.hubClient.readSnapshot().state;
        this.selectedTurns.clear();
        this.postLocalSelectionUpdate(hubState);
        break;
      }
      case "setRangeText": {
        const hubState = this.hubClient.readSnapshot().state;
        const text = String(msg.text ?? "");
        const maxTurn = Math.max(
          0,
          ...this.turnsData.map((t) => t.turn),
          hubState.sessions[this.state.sourceKey]?.turn_count ?? 0
        );
        const inFlightMap = this.getInFlightTurnStatusMap(
          hubState,
          this.state.targetKey
        );
        const parsed = parseTurnRangeExpression(
          text,
          maxTurn,
          new Set(inFlightMap.keys())
        );
        this.rangeInputText = text;
        this.rangeInvalidTokens = parsed.invalidTokens;
        this.rangeSkippedDisabled = parsed.skippedDisabled;
        this.selectedTurns = new Set<number>(parsed.selected);
        this.postLocalSelectionUpdate(hubState, { preserveRangeInput: true });
        break;
      }
      case "syncSelection": {
        const hubState = this.hubClient.readSnapshot().state;
        const inFlightMap = this.getInFlightTurnStatusMap(
          hubState,
          this.state.targetKey
        );
        const incoming = Array.isArray(msg.turns) ? msg.turns : [];
        const next = new Set<number>();
        for (const raw of incoming) {
          const n = Number(raw);
          if (Number.isInteger(n) && n > 0 && !inFlightMap.has(n)) {
            next.add(n);
          }
        }
        this.selectedTurns = next;
        if (typeof msg.rangeText === "string") {
          this.rangeInputText = msg.rangeText;
        } else {
          this.rangeInputText = formatCompactTurnRanges(Array.from(next));
        }
        this.rangeInvalidTokens = Array.isArray(msg.invalidTokens)
          ? msg.invalidTokens.map(String)
          : [];
        this.rangeSkippedDisabled = Array.isArray(msg.skippedDisabled)
          ? msg.skippedDisabled.map(Number).filter(Number.isInteger)
          : [];
        if (this.lastSnapshotFingerprint !== this.computeParamsFingerprint()) {
          this.currentSnapshot = null;
        }
        this.lastError =
          next.size === 0 ? "当前未勾选轮次，请先在左侧勾选要附上的轮次" : null;
        break;
      }
      case "loadFullPreview": {
        await this.recomputeAndRender({ updateLeft: false });
        break;
      }
      case "toggleUpgradeableGroup": {
        this.upgradeableExpanded = !this.upgradeableExpanded;
        this.renderHtml(this.hubClient.readSnapshot().state);
        break;
      }
      case "toggleReviewOtherTurns": {
        this.reviewOtherTurnsExpanded = !this.reviewOtherTurnsExpanded;
        this.renderHtml(this.hubClient.readSnapshot().state);
        break;
      }
      case "setMode": {
        const nextMode = String(msg.mode) as PackingMode;
        if (
          nextMode === "full_qa" ||
          nextMode === "index_only" ||
          nextMode === "independent_review"
        ) {
          this.state.mode = nextMode;
          this.expandedFolds.clear();
          await this.recomputeAndRender();
        }
        break;
      }
      case "toggleFold": {
        const foldId = String(msg.foldId ?? "");
        if (this.expandedFolds.has(foldId)) {
          this.expandedFolds.delete(foldId);
        } else {
          this.expandedFolds.add(foldId);
        }
        this.renderHtml(this.hubClient.readSnapshot().state);
        break;
      }
      case "updateNeutralPrompt": {
        this.state.neutralPrompt = String(msg.text ?? "");
        await this.recomputeAndRender({ updateLeft: false });
        break;
      }
      case "addEvidenceFile": {
        const uris = await vscode.window.showOpenDialog({
          canSelectMany: true,
          openLabel: "添加证据文件",
        });
        if (uris && uris.length > 0) {
          const existing = this.state.evidenceFiles ?? [];
          for (const uri of uris) {
            const norm = normalizeDisplayPath(uri.fsPath);
            if (
              !existing.some(
                (e) => e.path === uri.fsPath || e.display_path === norm
              )
            ) {
              existing.push({
                path: uri.fsPath,
                display_path: norm,
                include_content: false,
              });
            }
          }
          this.state.evidenceFiles = existing;
          await this.recomputeAndRender();
        }
        break;
      }
      case "setEvidenceInclude": {
        const idx = Number(msg.index);
        const includeContent = Boolean(msg.includeContent);
        const files = this.state.evidenceFiles ?? [];
        if (idx >= 0 && idx < files.length) {
          files[idx] = { ...files[idx], include_content: includeContent };
          await this.recomputeAndRender();
        }
        break;
      }
      case "removeEvidence": {
        const idx = Number(msg.index);
        const files = this.state.evidenceFiles ?? [];
        if (idx >= 0 && idx < files.length) {
          files.splice(idx, 1);
          await this.recomputeAndRender();
        }
        break;
      }
      case "retarget": {
        await this.pickNewTarget();
        break;
      }
      case "revertTarget": {
        if (this.originalTargetKey) {
          await this.retargetTo(this.originalTargetKey);
        }
        break;
      }
      case "copy": {
        const incomingPrompt =
          typeof msg.neutralPrompt === "string" ? msg.neutralPrompt : undefined;
        const snapshot = await this.ensureFreshSnapshot(incomingPrompt);
        if (snapshot?.rendered_text) {
          await vscode.env.clipboard.writeText(snapshot.rendered_text);
          void vscode.window.showInformationMessage("已将原文复制到剪贴板。");
        }
        break;
      }
      case "stage": {
        const incomingPrompt =
          typeof msg.neutralPrompt === "string" ? msg.neutralPrompt : undefined;
        await this.executeStage(false, incomingPrompt);
        break;
      }
      case "cancel": {
        this.panel?.dispose();
        break;
      }
    }
  }

  private async pickNewTarget(): Promise<void> {
    if (!this.state) {
      return;
    }
    const hubState = this.hubClient.readSnapshot().state;
    const candidates: (vscode.QuickPickItem & { targetKey: string })[] = [];

    for (const sess of Object.values(hubState.sessions)) {
      if (
        !sess ||
        sess.closed ||
        sess.status === "closed" ||
        sess.session_key === this.state.sourceKey
      ) {
        continue;
      }
      candidates.push({
        label: resolveSessionDisplayLabel(sess),
        description: `${getCliVisual(sess.cli).label} · ${
          sess.binding_state === "locked" ? "已绑定" : "未绑定"
        }`,
        targetKey: sess.session_key,
      });
    }
    for (const term of Object.values(hubState.terminals)) {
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
        description: `${getCliVisual(term.cli).label} · 等待首轮确认`,
        targetKey: `term:${term.term_id}`,
      });
    }

    const picked = await vscode.window.showQuickPick(candidates, {
      title: "改投目标会话（重新计算预算与已收记录）",
      placeHolder: "选择接收这批附件的目标会话",
    });
    if (!picked) {
      return;
    }
    await this.retargetTo(picked.targetKey);
  }

  async executeStage(
    replace = false,
    incomingNeutralPrompt?: string,
    expectedDest?: { batchId?: string; revision?: number }
  ): Promise<boolean> {
    if (!this.state) {
      return false;
    }
    const turns = Array.from(this.selectedTurns).sort((a, b) => a - b);
    if (turns.length === 0) {
      return false;
    }

    const snapshot = await this.ensureFreshSnapshot(incomingNeutralPrompt);
    if (!snapshot) {
      void vscode.window.showWarningMessage(
        this.lastError || "无法生成一致的预览快照，请重试。"
      );
      return false;
    }

    const neutralPrompt =
      this.state.mode === "independent_review"
        ? this.state.neutralPrompt ?? ""
        : "";
    const evidenceFiles =
      this.state.mode === "independent_review"
        ? this.state.evidenceFiles ?? []
        : [];

    const res = this.editContext
      ? await this.hubClient.batchEditItem(
          {
            expectedBatchId: this.editContext.expectedBatchId,
            itemId: this.editContext.itemId,
            oldTarget: this.editContext.oldTargetKey,
            newTarget: this.state.targetKey,
            source: this.state.sourceKey,
            mode: this.state.mode,
            turns,
            neutralPrompt,
            evidenceFiles,
            replace,
            expectedDestBatchId: expectedDest?.batchId,
            expectedDestRevision: expectedDest?.revision,
          },
          snapshot
        )
      : await this.hubClient.stageWithSnapshot(
          {
            source: this.state.sourceKey,
            target: this.state.targetKey,
            mode: this.state.mode,
            turns,
            neutralPrompt,
            evidenceFiles,
            replace,
            expectedDestBatchId: expectedDest?.batchId,
            expectedDestRevision: expectedDest?.revision,
          },
          snapshot
        );

    if (res.ok) {
      if (this.state.onStateChanged) {
        await this.state.onStateChanged();
      }
      const stagedTargetKey = this.state.targetKey;
      const targetCli =
        res.batch?.target_cli ??
        (stagedTargetKey.startsWith("codex:")
          ? "codex"
          : stagedTargetKey.startsWith("agy:")
          ? "agy"
          : "claude");
      const goBtn = formatStagingGoButtonLabel(targetCli);
      void vscode.window
        .showInformationMessage(formatStagingNextStep(targetCli), goBtn)
        .then(async (picked) => {
          if (picked === goBtn) {
            if (stagedTargetKey.startsWith("term:")) {
              await this.terminalManager.focusTerminalById(
                stagedTargetKey.slice(5)
              );
            } else {
              const focused = await this.terminalManager.focusSession(
                stagedTargetKey
              );
              if (!focused) {
                await this.terminalManager.reopenSession(stagedTargetKey);
              }
            }
          }
        });
      this.panel?.dispose();
      return true;
    }

    // Existing batch remains untouched on disk for all refusals
    if (res.error === "over_budget") {
      const pick = await vscode.window.showQuickPick(
        [
          { label: "缩小范围（留在预览继续勾选）", action: "shrink" as const },
          { label: "改为只给目录", action: "index_only" as const },
          { label: "取消这次添加", action: "cancel" as const },
        ],
        {
          title: "超出目标单次上限 · 这一项没加入",
          placeHolder: res.message,
        }
      );
      if (pick?.action === "index_only") {
        this.state.mode = "index_only";
        await this.recomputeAndRender();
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
        await this.pickNewTarget();
      } else if (pick?.action === "replace") {
        return this.executeStage(true, undefined, {
          batchId: destBatchId,
          revision: destRev,
        });
      }
      return false;
    }

    if (res.error === "turns_in_flight") {
      const pick = await vscode.window.showQuickPick(
        [
          { label: "缩小范围（在预览中改选其他轮次）", action: "shrink" as const },
          { label: "改投别的会话…", action: "retarget" as const },
          { label: "取消", action: "cancel" as const },
        ],
        {
          title: "所选轮次已在待附或核对中 · 未重复添加",
          placeHolder: res.message,
        }
      );
      if (pick?.action === "retarget") {
        await this.pickNewTarget();
      } else {
        await this.recomputeAndRender();
      }
      return false;
    }

    if (res.error === "batch_changed") {
      if (
        replace ||
        expectedDest?.batchId !== undefined ||
        expectedDest?.revision !== undefined
      ) {
        void vscode.window.showWarningMessage(
          `目标批内容已变化，未执行替换，请重新确认（${res.message}）`
        );
      } else {
        void vscode.window.showWarningMessage(
          `原待附批次已变更或已提交，未能修改：${res.message}`
        );
      }
      if (this.state.onStateChanged) {
        await this.state.onStateChanged();
      }
      return false;
    }

    void vscode.window.showErrorMessage(`待附失败：${res.message}`);
    return false;
  }

  private renderSegmentsHtml(segments: PreviewDisplaySegment[]): string {
    return segments
      .map((seg) => {
        if (seg.kind === "text") {
          return escapeHtml(seg.text);
        }
        const isExpanded = this.expandedFolds.has(seg.id);
        if (isExpanded) {
          return `${escapeHtml(
            seg.fullText
          )}\n<button class="fold-btn" data-fold-id="${escapeHtml(
            seg.id
          )}">▾ 收起预览</button>`;
        }
        const prefixPart = seg.prefix ? `${escapeHtml(seg.prefix)}\n` : "";
        return `${prefixPart}<button class="fold-btn" data-fold-id="${escapeHtml(
          seg.id
        )}">${escapeHtml(seg.barLabel)}</button>`;
      })
      .join("\n");
  }

  private buildReadOnlyViewFragments(hubState: HubState): {
    bannerHtml: string;
    leftHtml: string;
    rightTopHtml: string;
    previewTitle: string;
    previewHtml: string;
    footerHtml: string;
  } {
    const ro = this.readOnlyStagedState!;
    const { batch, item } = ro;
    const srcSess = hubState.sessions[item.source_key];
    const targetVisual = getCliVisual(batch.target_cli);
    const srcVisual = getCliVisual(item.source_cli);
    const orderedTurns = [...item.turns].sort((a, b) => a - b);

    const itemBudget = measureTextBudget(batch.target_cli, item.rendered_text);
    const combinedBudget = batch.combined_budget ?? itemBudget;
    const pct = Math.min(
      100,
      Math.max(
        0,
        Math.round(
          (combinedBudget.effective_value / combinedBudget.hard_limit) * 100
        )
      )
    );
    const unitName = formatBudgetUnitName(batch.target_cli);
    let budgetText: string;
    if (batch.items.length > 1) {
      if (batch.target_cli === "agy") {
        budgetText = `本项约 ${(itemBudget.effective_value / 1024).toFixed(
          1
        )} · 整批合并计 ${(combinedBudget.effective_value / 1024).toFixed(
          1
        )} / 48 KiB`;
      } else {
        budgetText = `本项约 ${itemBudget.effective_value.toLocaleString(
          "en-US"
        )} · 整批合并计 ${combinedBudget.effective_value.toLocaleString(
          "en-US"
        )} / ${combinedBudget.hard_limit.toLocaleString("en-US")} ${unitName}`;
      }
    } else if (batch.target_cli === "agy") {
      budgetText = `已暂存约 ${(combinedBudget.effective_value / 1024).toFixed(
        1
      )} KiB（含 ${combinedBudget.wrapper_overhead} B 包装）`;
    } else {
      budgetText = `已暂存约 ${combinedBudget.effective_value.toLocaleString(
        "en-US"
      )} ${unitName}（含引用头）`;
    }

    const limitText =
      batch.target_cli === "agy"
        ? `${batch.target_label}（${targetVisual.label}）单次上限 48 KiB`
        : `${batch.target_label}（${targetVisual.label}）单次上限 ${combinedBudget.hard_limit.toLocaleString(
            "en-US"
          )} ${unitName}`;

    const barColor = combinedBudget.over_budget
      ? "#d16969"
      : combinedBudget.soft_warning
      ? "#e2a54a"
      : "#4c9df3";

    const newerTurnNotice =
      srcSess && srcSess.turn_count > item.source_turn_count_at_stage
        ? `<div class="hint-note" style="padding:10px 14px;color:#9fc7ea">暂存时来源共 ${
            item.source_turn_count_at_stage
          } 轮（当前已新增至第 ${srcSess.turn_count} 轮）。只读预览严格显示已暂存原文，如需增删轮次请点右下角「修改」。</div>`
        : "";

    const evidenceSummaryHtml =
      item.mode === "independent_review"
        ? `<div class="prompt-label"><p class="h">中立题面</p></div>
           <div class="hint-note" style="padding:4px 16px 8px;color:#e0e0e0">${escapeHtml(
             item.neutral_prompt || "（无）"
           )}</div>
           <div class="ev-header"><p class="h">证据文件</p></div>
           ${
             item.evidence_files && item.evidence_files.length > 0
               ? item.evidence_files
                   .map(
                     (ev) =>
                       `<div class="ev-row"><span class="mono ev-path">${escapeHtml(
                         ev.display_path
                       )}</span><span class="ev-actions n">${
                         ev.include_content ? "附正文" : "仅路径"
                       }</span></div>`
                   )
                   .join("")
               : `<div class="empty-ev n">未附证据文件</div>`
           }`
        : "";

    const leftHtml = `<div class="left-top">
        <span class="g" style="background:${srcVisual.color}">${srcVisual.glyph}</span>
        <span class="h">来源：${escapeHtml(item.source_label)}</span>
        <span class="sel-count">只读快照 · 已暂存</span>
      </div>
      <div class="turns-scroll">
        <div class="turn-row selected" style="cursor:default">
          <span class="cb on">✓</span>
          <div>
            <div class="meta info">已暂存轮次：第 ${escapeHtml(
              formatTurnsCn(orderedTurns)
            )} 轮 · ${escapeHtml(MODE_LABELS_CN[item.mode])}</div>
            <div class="txt"><span class="who">条目</span><span class="mono">${escapeHtml(
              item.item_id
            )}</span></div>
            <div class="txt"><span class="who">批次</span><span class="mono">${escapeHtml(
              batch.batch_id
            )}</span> · rev ${batch.revision ?? 1}</div>
          </div>
        </div>
        ${newerTurnNotice}
        ${evidenceSummaryHtml}
      </div>`;

    const rightTopHtml = `<div class="meta-row">
        <span class="lbl">目标</span>
        <span class="g" style="background:${targetVisual.color}">${targetVisual.glyph}</span>
        <span style="font-size:13px;color:#e8e8e8;white-space:nowrap;flex:none">${escapeHtml(
          batch.target_label
        )}</span>
        <span class="n" style="min-width:0">已暂存（只读）</span>
      </div>
      <div class="meta-row">
        <span class="lbl">条目</span>
        <span class="mono" style="font-size:12px;color:#cfe3f5">${escapeHtml(
          item.item_id
        )}</span>
      </div>
      <div class="meta-row">
        <span class="lbl">轮次</span>
        <span style="font-size:13px">第 ${escapeHtml(
          formatTurnsCn(orderedTurns)
        )} 轮</span>
      </div>
      <div class="meta-row">
        <span class="lbl">内容</span>
        <span style="font-size:13px">${escapeHtml(
          MODE_LABELS_CN[item.mode]
        )}</span>
      </div>`;

    const previewHtml = this.renderSegmentsHtml(
      computePreviewSegments(item.rendered_text, item.mode)
    );

    const canModify =
      batch.status === "staged" && item.item_status === "staged";
    const isWtTarget =
      resolveTargetTerminalBackend(
        hubState,
        batch.target_key,
        batch.target_term_id
      ) === "windowsTerminal";
    const wtNoticeHtml = isWtTarget
      ? `<div class="hint-note" style="color:#f0c27a;padding:0 0 6px 0">目标终端运行在 Windows Terminal（不支持直接预填）：已暂存待下轮由钩子自动附上，或点「复制为文本」手动粘贴。</div>`
      : "";
    const footerHtml = `<div class="budget-row">
        <span>${escapeHtml(budgetText)}</span>
        <div class="bar-bg"><div class="bar-fill" style="width:${pct}%;background:${barColor}"></div></div>
        <span class="n">${escapeHtml(limitText)}</span>
      </div>
      ${wtNoticeHtml}
      <div class="btn-row">
        <button class="btn-primary" id="copyBtn">复制为文本</button>
        ${
          canModify
            ? `<button class="btn-sec" id="switchToEditBtn">修改</button>`
            : ""
        }
        <button class="btn-link" id="cancelBtn">关闭</button>
      </div>`;

    return {
      bannerHtml: "",
      leftHtml,
      rightTopHtml,
      previewTitle: `已暂存给 ${batch.target_label} 的原文（只读 · 与投递内容完全一致）`,
      previewHtml,
      footerHtml,
    };
  }

  private buildViewFragments(hubState: HubState): {
    bannerHtml: string;
    leftHtml: string;
    rightTopHtml: string;
    previewTitle: string;
    previewHtml: string;
    footerHtml: string;
  } {
    if (this.readOnlyStagedState) {
      return this.buildReadOnlyViewFragments(hubState);
    }
    const srcSess = hubState.sessions[this.state!.sourceKey];
    const sourceLabel = srcSess
      ? resolveSessionDisplayLabel(srcSess)
      : this.state!.sourceKey;
    const targetLabel =
      this.lastPreview?.target_label ??
      getTargetDisplayLabel(hubState, this.state!.targetKey);
    const targetCli =
      this.lastPreview?.target_cli ??
      hubState.sessions[this.state!.targetKey]?.cli ??
      hubState.terminals[this.state!.targetKey.replace(/^term:/, "")]?.cli ??
      "codex";
    const targetVisual = getCliVisual(targetCli);
    const srcVisual = getCliVisual(srcSess?.cli);

    const isReview = this.state!.mode === "independent_review";
    const orderedTurns = Array.from(this.selectedTurns).sort((a, b) => a - b);
    const maxKnownTurn = Math.max(
      srcSess?.turn_count ?? 0,
      ...this.turnsData.map((t) => t.turn)
    );
    const classification =
      this.lastPreview?.classification ??
      classifyTurnsFromState(
        hubState,
        this.state!.sourceKey,
        this.state!.targetKey,
        maxKnownTurn
      );
    const inFlightMap = this.getInFlightTurnStatusMap(
      hubState,
      this.state!.targetKey
    );

    const est = this.computeLocalBudgetEstimate(hubState, orderedTurns);
    const pct = est.pct;
    const budgetText = est.budgetText;
    const limitText = est.limitText;
    const barColor = est.barColor;
    const hasSelection = orderedTurns.length > 0;
    const isExactPreview =
      Boolean(this.lastPreview) &&
      this.lastSnapshotFingerprint === this.computeParamsFingerprint();

    let bannerHtml = "";
    if (isReview) {
      if (
        this.originalExposureInfo &&
        this.state!.targetKey !== this.originalTargetKey &&
        !this.lastPreview?.prior_exposure.exposed
      ) {
        bannerHtml = `<div class="warn-banner">
          <span>原目标 ${escapeHtml(
            this.originalExposureInfo.targetLabel
          )}：${escapeHtml(
          this.originalExposureInfo.timeStr
        )} 已附第 ${escapeHtml(
          this.originalExposureInfo.turnsLabel
        )} 轮问答。已按你的选择改投 ${escapeHtml(
          targetLabel
        )}：未查到这几轮回答的交接记录。Hub 只管得了这次附件，管不了会话里原有的信息。</span>
          <a href="#" id="revertTarget">换回原目标</a>
        </div>`;
      } else if (this.lastPreview?.prior_exposure.exposed) {
        const exp = this.lastPreview.prior_exposure;
        bannerHtml = `<div class="warn-banner">
          <span>${escapeHtml(targetLabel)} 在 ${escapeHtml(
          formatClockHHMM(exp.latest_timestamp)
        )} 已附第 ${escapeHtml(
          formatTurnRangeCompact(exp.exposed_turns)
        )} 轮完整问答。建议点右侧「改投…」切换到未读过回答的会话。</span>
        </div>`;
      }
    }

    let leftHtml = "";
    if (isReview) {
      const initialSet = new Set(this.state!.turns);
      const primaryTurns = this.turnsData.filter(
        (t) => this.selectedTurns.has(t.turn) || initialSet.has(t.turn)
      );
      const otherTurns = this.turnsData.filter(
        (t) => !this.selectedTurns.has(t.turn) && !initialSet.has(t.turn)
      );

      const renderReviewTurn = (t: ParsedVisibleTurn) => {
        const inFlightStatus = inFlightMap.get(t.turn);
        const disabled = inFlightStatus !== undefined;
        const checked = !disabled && this.selectedTurns.has(t.turn);
        const hint = computeReviewPromptHint(t.userText);
        const metaParts = [`第 ${t.turn} 轮`];
        if (hint) {
          metaParts.push(hint);
        }
        if (disabled) {
          metaParts.push(formatInFlightStatusLabel(inFlightStatus));
        } else if (!checked && initialSet.has(t.turn)) {
          metaParts.push("你取消了勾选");
        }
        return `<div class="rev-item ${disabled ? "disabled" : checked ? "" : "unchecked"}" ${
          disabled ? `data-disabled-turn="${t.turn}"` : `data-turn="${t.turn}"`
        }>
          <span class="cb ${disabled ? "disabled" : checked ? "on" : ""}">${
          disabled ? "—" : checked ? "✓" : ""
        }</span>
          <div class="rev-body">
            <div class="n">${escapeHtml(metaParts.join(" · "))}</div>
            <div>${escapeHtml(t.userText)}</div>
          </div>
        </div>`;
      };

      const primaryHtml =
        primaryTurns.length > 0
          ? primaryTurns.map(renderReviewTurn).join("")
          : `<div class="hint-note">当前未勾选轮次，请展开下方列表勾选要附上的问题</div>`;
      const otherToggleHtml =
        otherTurns.length > 0
          ? `<div class="rev-expand-row">
              <a href="#" id="toggleReviewOtherTurns">${
                this.reviewOtherTurnsExpanded
                  ? `▾ 收起其余 ${otherTurns.length} 轮提问`
                  : `＋ 展开其余 ${otherTurns.length} 轮提问`
              }</a>
            </div>`
          : "";
      const expandedOtherHtml =
        this.reviewOtherTurnsExpanded && otherTurns.length > 0
          ? otherTurns.map(renderReviewTurn).join("")
          : "";

      const evidenceHtml = (this.state!.evidenceFiles ?? [])
        .map((ev, idx) => {
          return `<div class="ev-row">
            <span class="mono ev-path">${escapeHtml(ev.display_path)}</span>
            <span class="ev-actions">
              <span class="seg-group">
                <button class="seg small ${
                  !ev.include_content ? "active" : ""
                }" data-ev-idx="${idx}" data-ev-include="false">仅路径</button>
                <button class="seg small ${
                  ev.include_content ? "active" : ""
                }" data-ev-idx="${idx}" data-ev-include="true">附正文</button>
              </span>
              <a href="#" class="ev-remove" data-remove-idx="${idx}">移除</a>
            </span>
          </div>`;
        })
        .join("");

      leftHtml = `<div class="rev-header">
          <p class="h">要带的问题</p>
          <span class="n">只带你的发言，AI 回复一律不带，也不附读取回复的命令</span>
        </div>
        <div class="bulk-bar">
          <button class="bulk-btn" id="selectAllTurnsBtn" type="button">全选</button>
          <button class="bulk-btn" id="invertTurnsBtn" type="button">反选</button>
          <button class="bulk-btn" id="clearTurnsBtn" type="button">清空</button>
          <span id="selCountBadge" class="sel-count">已选 ${orderedTurns.length} 轮</span>
        </div>
        <div class="turns-scroll">
          ${primaryHtml}
          ${otherToggleHtml}
          ${expandedOtherHtml}
          <div class="hint-note">所选轮次默认全勾；字数只作提示，Hub 不判断哪句该去掉。</div>
          <div class="prompt-label"><p class="h">补一句中立题面（可选）</p></div>
          <textarea id="neutralPrompt" class="neutral-box" rows="3" placeholder="例如：请独立分析…">${escapeHtml(
            this.state!.neutralPrompt ?? ""
          )}</textarea>
          <div class="ev-header">
            <p class="h">证据文件</p>
            <a href="#" id="addEvidence">＋ 添加文件</a>
          </div>
          ${
            evidenceHtml ||
            `<div class="empty-ev n">尚未添加证据文件，可按仅路径或附正文引入</div>`
          }
        </div>`;
    } else {
      const upgradeable = classification?.upgradeable ?? [];
      const upgradeableSet = new Set(upgradeable);
      const blocks: string[] = [];

      if (upgradeable.length > 0 && !this.upgradeableExpanded) {
        const firstDetail =
          classification?.upgradeable_details[String(upgradeable[0])];
        const hhmm = formatClockHHMM(firstDetail?.last_delivered_at);
        const allUpModes = upgradeable.flatMap(
          (u) => classification?.upgradeable_details[String(u)]?.modes ?? []
        );
        const originLabel = formatUpgradeableOriginLabel(allUpModes);
        blocks.push(`<div class="turn-row group-row" id="toggleUpgradeGroup">
          <span class="cb"></span>
          <div>
            <div class="meta muted">第 ${escapeHtml(
              formatTurnRangeCompact(upgradeable)
            )} 轮 · 可补正文：${escapeHtml(hhmm)} ${escapeHtml(originLabel)}</div>
            <div class="txt muted">不会自动勾选；展开后可逐轮补发正文</div>
          </div>
        </div>`);
      }

      for (const t of this.turnsData) {
        if (upgradeableSet.has(t.turn) && !this.upgradeableExpanded) {
          continue;
        }
        const inFlightStatus = inFlightMap.get(t.turn);
        const disabled = inFlightStatus !== undefined;
        const checked = !disabled && this.selectedTurns.has(t.turn);

        let statusTag = "未收到";
        if (disabled) {
          statusTag = formatInFlightStatusLabel(inFlightStatus);
        } else if (
          this.state!.sourceTurnCountAtStage &&
          t.turn > this.state!.sourceTurnCountAtStage &&
          !checked
        ) {
          statusTag = "登记后新增，未选";
        } else if (upgradeableSet.has(t.turn)) {
          const detail = classification?.upgradeable_details[String(t.turn)];
          const originLabel = formatUpgradeableOriginLabel(detail?.modes);
          statusTag = `可补正文：${formatClockHHMM(
            detail?.last_delivered_at
          )} ${originLabel}`;
        } else if (classification?.delivered_full.includes(t.turn)) {
          const fullDet =
            classification.delivered_full_details[String(t.turn)];
          statusTag = fullDet?.possibly_compacted
            ? "已收到全文 · 可能已被概括"
            : "已收到全文";
        }

        const assistantDisplay =
          t.assistantText.length > 180
            ? `${escapeHtml(t.assistantText.slice(0, 120))}……<span class="muted">（共 ${t.assistantText.length} 字）</span>`
            : escapeHtml(t.assistantText);

        blocks.push(`<div class="turn-row ${
          disabled ? "disabled" : checked ? "selected" : ""
        }" ${
          disabled ? `data-disabled-turn="${t.turn}"` : `data-turn="${t.turn}"`
        }>
          <span class="cb ${disabled ? "disabled" : checked ? "on" : ""}">${
          disabled ? "—" : checked ? "✓" : ""
        }</span>
          <div>
            <div class="meta ${
              disabled ? "warn" : checked ? "info" : "muted"
            }">第 ${t.turn} 轮 · ${escapeHtml(statusTag)}</div>
            <div class="txt"><span class="who">你</span>${escapeHtml(
              t.userText
            )}</div>
            ${
              t.assistantText
                ? `<div class="txt"><span class="who">${escapeHtml(
                    srcVisual.label
                  )}</span>${assistantDisplay}</div>`
                : ""
            }
          </div>
        </div>`);
      }

      leftHtml = `<div class="left-top">
          <span class="h">来源：${escapeHtml(sourceLabel)}</span>
          <span class="n">${this.turnsData.length} 轮 · 标注的是${escapeHtml(
        targetLabel
      )}收到过什么</span>
        </div>
        <div class="bulk-bar">
          <button class="bulk-btn" id="selectAllTurnsBtn" type="button">全选</button>
          <button class="bulk-btn" id="invertTurnsBtn" type="button">反选</button>
          <button class="bulk-btn" id="clearTurnsBtn" type="button">清空</button>
          <span id="selCountBadge" class="sel-count">已选 ${orderedTurns.length} 轮</span>
        </div>
        <div class="turns-scroll">${blocks.join("")}</div>`;
    }

    const previewHtml = isExactPreview && this.lastPreview
      ? this.renderSegmentsHtml(
          computePreviewSegments(this.lastPreview.rendered_text, this.state!.mode)
        )
      : hasSelection
      ? `<div class="preview-deferred">
          <div>已选第 ${escapeHtml(formatTurnsCn(orderedTurns))} 轮（${escapeHtml(budgetText)}）。</div>
          <div class="n" style="margin-top:4px">勾选与输入轮次即时本地估算，点击下方「待附」或「复制」时实时拉取完整原文与校验快照。</div>
          <button class="btn-sec" id="loadFullPreviewBtn" type="button" style="margin-top:10px">加载完整正文预览</button>
        </div>`
      : escapeHtml(this.lastError ?? "当前未勾选轮次，请先在左侧勾选要附上的轮次");

    const targetMetaSuffix = isReview
      ? this.lastPreview?.prior_exposure.exposed
        ? "已锁定 · 曾收到过完整问答"
        : "已锁定 · 未查到所选轮次的回答交接记录"
      : "已锁定";

    const errParts: string[] = [];
    if (this.rangeInvalidTokens.length > 0) {
      errParts.push(
        `已忽略无效或超范围项（1–${maxKnownTurn}）：${this.rangeInvalidTokens.join("、")}`
      );
    }
    if (this.rangeSkippedDisabled.length > 0) {
      errParts.push(
        `已跳过待附/核对中轮次：第 ${formatCompactTurnRanges(this.rangeSkippedDisabled)} 轮`
      );
    }
    const rangeErrText = errParts.join("；");

    const rightTopHtml = `<div class="meta-row">
        <span class="lbl">目标</span>
        <span class="g" style="background:${targetVisual.color}">${targetVisual.glyph}</span>
        <span style="font-size:13px;color:#e8e8e8;white-space:nowrap;flex:none">${escapeHtml(
          targetLabel
        )}</span>
        <span class="n" style="min-width:0">${escapeHtml(targetMetaSuffix)}</span>
        <a href="#" id="retargetLink" style="margin-left:auto;font-size:12px;white-space:nowrap;flex:none">改投…（重新计算）</a>
      </div>
      <div class="meta-row range-row">
        <span class="lbl">轮次</span>
        <div class="range-input-wrap">
          <input id="turnRangeInput" class="range-input mono" type="text" value="${escapeHtml(
            this.rangeInputText
          )}" placeholder="例如 3，5、7-9 或 20到22，回车确认" autocomplete="off" spellcheck="false" />
          <div id="turnRangeError" class="range-error"${
            rangeErrText ? "" : " hidden"
          }>${escapeHtml(rangeErrText)}</div>
        </div>
      </div>
      <div class="meta-row">
        <span class="lbl">内容</span>
        <div class="seg-group">
          ${(["full_qa", "index_only", "independent_review"] as PackingMode[])
            .map(
              (m) =>
                `<button class="seg ${
                  this.state!.mode === m ? "active" : ""
                }" data-mode="${m}">${MODE_LABELS_CN[m]}</button>`
            )
            .join("")}
        </div>
      </div>`;

    const previewTitle = isReview
      ? `${targetLabel}将收到的原文`
      : `${targetLabel}将收到的原文（复制与待附用同一份）`;

    const isWtTarget =
      resolveTargetTerminalBackend(hubState, this.state!.targetKey) ===
      "windowsTerminal";
    const wtNoticeHtml = isWtTarget
      ? `<div class="hint-note" style="color:#f0c27a;padding:0 0 6px 0">目标终端运行在 Windows Terminal（不支持直接预填）：点「待附」将在下次提交时由钩子自动附上，或点「复制为文本」手动粘贴。</div>`
      : "";

    const footerHtml = `<div class="budget-row">
        <span id="budgetText">${escapeHtml(budgetText)}</span>
        <div class="bar-bg"><div id="budgetFill" class="bar-fill" style="width:${pct}%;background:${barColor}"></div></div>
        <span id="limitText" class="n">${escapeHtml(limitText)}</span>
      </div>
      ${wtNoticeHtml}
      <div class="btn-row">
        <button class="btn-primary" id="stageBtn" ${
          !hasSelection ? "disabled" : ""
        }>待附到 ${escapeHtml(targetLabel)}</button>
        <button class="btn-sec" id="copyBtn" ${
          !hasSelection ? "disabled" : ""
        }>复制为文本</button>
        <button class="btn-link" id="cancelBtn">取消</button>
      </div>`;

    return {
      bannerHtml,
      leftHtml,
      rightTopHtml,
      previewTitle,
      previewHtml,
      footerHtml,
    };
  }

  private buildClientPickerMeta(hubState: HubState): Record<string, unknown> {
    if (!this.state || this.readOnlyStagedState) {
      return { readOnly: true };
    }
    const srcSess = hubState.sessions[this.state.sourceKey];
    const targetKey = this.state.targetKey;
    const targetCli =
      this.lastPreview?.target_cli ??
      hubState.sessions[targetKey]?.cli ??
      hubState.terminals[targetKey.replace(/^term:/, "")]?.cli ??
      "codex";
    const targetLabel =
      this.lastPreview?.target_label ?? getTargetDisplayLabel(hubState, targetKey);
    const maxTurn = Math.max(
      0,
      srcSess?.turn_count ?? 0,
      ...this.turnsData.map((t) => t.turn)
    );
    const inFlightMap = this.getInFlightTurnStatusMap(hubState, targetKey);
    const sizesObj: Record<string, [number, number, number]> = {};
    for (const [turnNum, sz] of this.turnSizes.entries()) {
      if (targetCli === "claude") {
        sizesObj[String(turnNum)] = [sz.charsFull, sz.charsIndex, sz.charsReview];
      } else if (targetCli === "codex") {
        sizesObj[String(turnNum)] = [sz.tokensFull, sz.tokensIndex, sz.tokensReview];
      } else {
        sizesObj[String(turnNum)] = [sz.bytesFull, sz.bytesIndex, sz.bytesReview];
      }
    }
    let otherBatchVal = 0;
    if (this.state.mode !== "independent_review") {
      const existingBatch = hubState.batches[targetKey];
      if (
        existingBatch &&
        existingBatch.status === "staged" &&
        existingBatch.mode_family === "normal"
      ) {
        const excludeId =
          this.editContext && targetKey === this.editContext.oldTargetKey
            ? this.editContext.itemId
            : null;
        for (const it of existingBatch.items) {
          if (excludeId && it.item_id === excludeId) continue;
          otherBatchVal += measureTextBudget(targetCli, it.rendered_text).raw_value;
        }
      }
    }
    const ordered = Array.from(this.selectedTurns).sort((a, b) => a - b);
    const hardLimit = targetCli === "agy" ? 48 * 1024 : 10000;
    const softLimit = targetCli === "agy" ? 40 * 1024 : 8500;
    return {
      readOnly: false,
      mode: this.state.mode,
      targetCli,
      targetLabel,
      unitName: formatBudgetUnitName(targetCli),
      maxTurn,
      selectableTurns: this.getSelectableTurnNumbers(hubState),
      disabledTurns: Array.from(inFlightMap.keys()),
      selectedTurns: ordered,
      rangeText: this.rangeInputText,
      sizes: sizesObj,
      otherBatchVal,
      hardLimit,
      softLimit,
    };
  }

  private renderHtml(
    hubState: HubState,
    options?: { updateLeft?: boolean }
  ): void {
    if (!this.panel || (!this.state && !this.readOnlyStagedState)) {
      return;
    }
    const fragments = this.buildViewFragments(hubState);
    const pickerMeta = this.buildClientPickerMeta(hubState);

    if (this.htmlInitialized) {
      void this.panel.webview.postMessage({
        type: "update",
        updateLeft: options?.updateLeft !== false,
        pickerMeta,
        ...fragments,
      });
      return;
    }

    this.htmlInitialized = true;
    const nonce = crypto.randomBytes(16).toString("hex");
    const safeMetaJson = JSON.stringify(pickerMeta).replace(/</g, "\\u003c");
    this.panel.webview.html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${this.panel.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  *{box-sizing:border-box}
  body{margin:0;background:#1f1f1f;color:#cccccc;font-family:'Segoe UI',system-ui,sans-serif;height:100vh;display:flex;flex-direction:column;overflow:hidden}
  a{color:#4daafc;text-decoration:none}
  a:hover{color:#7cc0ff;text-decoration:underline}
  .g{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:3px;font:700 10px/1 system-ui;color:#141414;flex:none}
  .mono{font-family:'Cascadia Mono',Consolas,monospace}
  .warn-banner{background:#3a2a1a;border-bottom:1px solid #8a6a2e;padding:10px 18px;display:flex;align-items:center;gap:12px;font-size:13px;color:#f0c27a}
  .warn-banner a{margin-left:auto;flex:none}
  .main{flex:1;min-height:0;display:flex}
  .left-col{flex:1;min-width:0;display:flex;flex-direction:column;border-right:1px solid #2b2b2b}
  .right-col{width:clamp(360px,47%,540px);flex:none;display:flex;flex-direction:column;background:#1b1b1b;min-width:0}
  @media (max-width: 820px) {
    .main{flex-direction:column;overflow:auto}
    .left-col{border-right:0;border-bottom:1px solid #2b2b2b;max-height:46vh;min-height:220px}
    .right-col{width:100%;flex:1;min-height:320px}
    .meta-row,.budget-row,.left-top,.bulk-bar{flex-wrap:wrap}
  }
  .left-top{min-height:40px;flex:none;display:flex;align-items:center;gap:10px;padding:6px 14px;border-bottom:1px solid #2b2b2b}
  .bulk-bar{flex:none;display:flex;align-items:center;gap:6px;padding:6px 14px;border-bottom:1px solid #2b2b2b;background:#232325}
  .bulk-btn{background:#2d2d30;color:#d8d8d8;border:1px solid #424245;border-radius:3px;padding:3px 10px;font-size:12px;font-family:inherit;cursor:pointer;line-height:1.4}
  .bulk-btn:hover{background:#38383c;border-color:#5a5a5f}
  .bulk-btn:active{background:#0078d4;border-color:#0078d4;color:#ffffff}
  .sel-count{margin-left:auto;font-size:12px;color:#cfe3f5;white-space:nowrap;flex:none}
  .turns-scroll{flex:1;min-height:0;overflow:auto}
  .turn-row,.rev-item{display:flex;gap:10px;padding:10px 14px;border-bottom:1px solid #2b2b2b;cursor:pointer;align-items:flex-start}
  .turn-row:hover,.rev-item:hover{background:#252526}
  .turn-row.selected{background:#1a2a38}
  .turn-row.disabled,.rev-item.disabled{opacity:0.55;cursor:not-allowed;background:transparent}
  .turn-row.disabled:hover,.rev-item.disabled:hover{background:transparent}
  .rev-item.unchecked{opacity:0.6}
  .cb{width:15px;height:15px;border:1px solid #6b6b6b;border-radius:3px;flex:none;margin-top:3px;font:700 11px/13px system-ui;text-align:center;color:#ffffff}
  .cb.on{background:#0078d4;border-color:#0078d4}
  .cb.disabled{background:#2d2d2d;border-color:#4d4d4d;color:#8a8a8a}
  .meta{font-size:11px;margin-bottom:2px}
  .meta.info{color:#9fc7ea}
  .meta.warn{color:#f0c27a}
  .meta.muted,.muted,.n{font-size:12px;color:#9d9d9d}
  .txt{font-size:13px;line-height:1.55;color:#cccccc}
  .who{font-size:12px;font-weight:600;color:#cfe3f5;margin-right:6px}
  .h{font-size:13px;font-weight:600;color:#e8e8e8;margin:0;white-space:nowrap}
  .rev-header{padding:12px 16px 8px;display:flex;align-items:center;gap:10px;border-bottom:1px solid #2b2b2b;flex-wrap:wrap}
  .rev-expand-row{padding:8px 16px;border-bottom:1px solid #2b2b2b;font-size:12px}
  .hint-note{padding:8px 16px 0;font-size:12px;color:#9d9d9d}
  .prompt-label{padding:14px 16px 8px}
  .neutral-box{width:calc(100% - 32px);margin:0 16px;background:#141414;border:1px solid #0078d4;border-radius:4px;padding:10px 12px;font-size:13px;line-height:1.55;color:#e0e0e0;font-family:inherit;resize:vertical}
  .ev-header{padding:16px 16px 8px;display:flex;align-items:center;gap:10px}
  .ev-row{display:flex;align-items:center;gap:10px;padding:9px 16px;border-top:1px solid #2b2b2b;font-size:12px}
  .ev-path{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ev-actions{margin-left:auto;display:flex;align-items:center;gap:8px;flex:none}
  .empty-ev{padding:6px 16px 12px}
  .right-top{padding:12px 16px;display:flex;flex-direction:column;gap:10px;border-bottom:1px solid #2b2b2b}
  .meta-row{display:flex;align-items:center;gap:10px}
  .range-row{align-items:flex-start}
  .range-row .lbl{margin-top:6px}
  .range-input-wrap{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
  .range-input{width:100%;background:#141414;color:#e8e8e8;border:1px solid #3c3c3c;border-radius:3px;padding:5px 8px;font-size:12.5px;line-height:1.4;outline:none}
  .range-input:focus{border-color:#0078d4}
  .range-input.has-error{border-color:#d16969}
  .range-error{color:#f48771;font-size:11.5px;line-height:1.4;word-break:break-word}
  .lbl{font-size:12px;color:#9d9d9d;width:44px;flex:none}
  .seg-group{display:inline-flex}
  .seg{padding:5px 10px;font-size:12px;border:1px solid #3c3c3c;color:#cccccc;background:#252526;cursor:pointer;font-family:inherit}
  .seg.small{padding:3px 8px}
  .seg:first-child{border-radius:3px 0 0 3px}
  .seg:last-child{border-radius:0 3px 3px 0}
  .seg.active{background:#0078d4;border-color:#0078d4;color:#ffffff}
  .preview-wrap{flex:1;min-height:0;padding:12px 16px;display:flex;flex-direction:column;gap:8px}
  .preview-box{flex:1;min-height:0;overflow:auto;background:#141414;border:1px solid #2b2b2b;border-radius:4px;padding:12px;font-size:12px;line-height:1.6;color:#bdbdbd;white-space:pre-wrap;word-break:break-word}
  .preview-deferred{white-space:normal;color:#d0d0d0;font-family:'Segoe UI',system-ui,sans-serif;font-size:12.5px;line-height:1.6}
  .fold-btn{display:block;width:100%;text-align:left;background:#202a33;color:#9fc7ea;border:0;padding:3px 8px;margin:4px 0;border-radius:3px;font-family:inherit;font-size:12px;cursor:pointer}
  .fold-btn:hover{background:#283642}
  .footer{padding:12px 16px 16px;display:flex;flex-direction:column;gap:10px;border-top:1px solid #2b2b2b}
  .budget-row{display:flex;align-items:center;gap:10px;font-size:12px}
  .bar-bg{flex:1;min-width:48px;height:6px;background:#2b2b2b;border-radius:3px;overflow:hidden}
  .bar-fill{height:6px}
  .btn-row{display:flex;gap:10px}
  .btn-primary{background:#0078d4;color:#ffffff;border:0;border-radius:3px;padding:8px 14px;font-size:13px;font-family:inherit;cursor:pointer}
  .btn-primary:disabled{opacity:0.45;cursor:not-allowed}
  .btn-sec{background:#313131;color:#cccccc;border:1px solid #3c3c3c;border-radius:3px;padding:8px 14px;font-size:13px;font-family:inherit;cursor:pointer}
  .btn-sec:disabled{opacity:0.45;cursor:not-allowed}
  .btn-link{background:transparent;color:#cccccc;border:0;padding:8px 6px;font-size:13px;font-family:inherit;margin-left:auto;cursor:pointer}
</style>
</head>
<body>
  <div id="bannerSlot">${fragments.bannerHtml}</div>
  <div class="main">
    <div id="leftSlot" class="left-col">${fragments.leftHtml}</div>
    <div class="right-col">
      <div id="rightTopSlot" class="right-top">${fragments.rightTopHtml}</div>
      <div class="preview-wrap">
        <div id="previewTitle" class="n">${escapeHtml(fragments.previewTitle)}</div>
        <div id="previewBox" class="preview-box mono">${fragments.previewHtml}</div>
      </div>
      <div id="footerSlot" class="footer">${fragments.footerHtml}</div>
    </div>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let promptTimer = null;
    let pickerMeta = ${safeMetaJson};
    let selectedSet = new Set(Array.isArray(pickerMeta.selectedTurns) ? pickerMeta.selectedTurns : []);
    let disabledSet = new Set(Array.isArray(pickerMeta.disabledTurns) ? pickerMeta.disabledTurns : []);
    const turnRowCache = new Map();

    function indexTurnRows() {
      turnRowCache.clear();
      const nodes = document.querySelectorAll('#leftSlot [data-turn]');
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        const t = Number(el.getAttribute('data-turn'));
        if (Number.isInteger(t) && t > 0) {
          turnRowCache.set(t, {
            el,
            cb: el.querySelector('.cb'),
            meta: el.querySelector('.meta'),
            isReview: el.classList.contains('rev-item')
          });
        }
      }
    }

    function formatCompactRanges(turns) {
      if (!turns || turns.length === 0) return '';
      const sorted = Array.from(new Set(turns)).sort((a, b) => a - b);
      const parts = [];
      let s = sorted[0], p = sorted[0];
      for (let i = 1; i < sorted.length; i++) {
        if (sorted[i] === p + 1) {
          p = sorted[i];
        } else {
          parts.push(s === p ? String(s) : s + '-' + p);
          s = p = sorted[i];
        }
      }
      parts.push(s === p ? String(s) : s + '-' + p);
      return parts.join(', ');
    }

    function parseRangeTextLocal(raw, maxTurn) {
      const trimmed = String(raw || '').trim();
      if (!trimmed) return { selected: [], invalidTokens: [], skippedDisabled: [] };
      const digits = trimmed.replace(/[\\uFF10-\\uFF19]/g, (ch) =>
        String.fromCharCode(ch.charCodeAt(0) - 0xFF10 + 0x30)
      );
      const normalized = digits.replace(/\\s*([-－~～—–]|到)\\s*/g, '-');
      const toks = normalized.split(/[,，、;；\\s\\u3000]+/).filter(Boolean);
      const sel = new Set();
      const inv = [];
      const skip = new Set();
      for (let i = 0; i < toks.length; i++) {
        const tok = toks[i];
        const sm = /^(\\d+)$/.exec(tok);
        if (sm) {
          const n = Number(sm[1]);
          if (!Number.isSafeInteger(n) || n < 1 || n > maxTurn) {
            inv.push(tok);
          } else if (disabledSet.has(n)) {
            skip.add(n);
          } else {
            sel.add(n);
          }
          continue;
        }
        const rm = /^(\\d+)-(\\d+)$/.exec(tok);
        if (rm) {
          const a = Number(rm[1]);
          const b = Number(rm[2]);
          if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 1 || b < 1 || a > maxTurn || b > maxTurn) {
            inv.push(tok);
          } else {
            const lo = Math.min(a, b);
            const hi = Math.max(a, b);
            for (let t = lo; t <= hi; t++) {
              if (disabledSet.has(t)) skip.add(t);
              else sel.add(t);
            }
          }
          continue;
        }
        inv.push(tok);
      }
      return {
        selected: Array.from(sel).sort((a, b) => a - b),
        invalidTokens: inv,
        skippedDisabled: Array.from(skip).sort((a, b) => a - b)
      };
    }

    function patchSingleTurnRow(turn, checked) {
      const rec = turnRowCache.get(turn);
      if (!rec) return;
      if (rec.isReview) {
        rec.el.classList.toggle('unchecked', !checked);
      } else {
        rec.el.classList.toggle('selected', checked);
      }
      if (rec.cb) {
        rec.cb.classList.toggle('on', checked);
        rec.cb.textContent = checked ? '✓' : '';
      }
      if (rec.meta && !rec.meta.classList.contains('warn')) {
        rec.meta.classList.toggle('info', checked);
        rec.meta.classList.toggle('muted', !checked);
      }
    }

    function updateLocalBudgetAndChrome(ordered, rangeText, invalidTokens, skippedDisabled, fromInputBox) {
      const cntEl = document.getElementById('selCountBadge');
      if (cntEl) cntEl.textContent = '已选 ' + ordered.length + ' 轮';

      const inputEl = document.getElementById('turnRangeInput');
      if (inputEl instanceof HTMLInputElement) {
        if (!fromInputBox && inputEl.value !== rangeText) {
          inputEl.value = rangeText;
        }
        inputEl.classList.toggle('has-error', invalidTokens.length > 0);
      }
      const errEl = document.getElementById('turnRangeError');
      if (errEl) {
        const parts = [];
        if (invalidTokens.length > 0) {
          parts.push('已忽略无效或超范围项（1–' + (pickerMeta.maxTurn || 0) + '）：' + invalidTokens.join('、'));
        }
        if (skippedDisabled.length > 0) {
          parts.push('已跳过待附/核对中轮次：第 ' + formatCompactRanges(skippedDisabled) + ' 轮');
        }
        const msg = parts.join('；');
        errEl.textContent = msg;
        errEl.hidden = !msg;
      }

      // Compute O(selected) local budget estimate in < 0.1 ms
      const cli = pickerMeta.targetCli || 'codex';
      const modeIdx = pickerMeta.mode === 'index_only' ? 1 : pickerMeta.mode === 'independent_review' ? 2 : 0;
      const sizes = pickerMeta.sizes || {};
      const hardLimit = Number(pickerMeta.hardLimit || (cli === 'agy' ? 49152 : 10000));
      const softLimit = Number(pickerMeta.softLimit || (cli === 'agy' ? 40960 : 8500));
      const unitName = pickerMeta.unitName || 'tokens';
      const otherVal = Number(pickerMeta.otherBatchVal || 0);
      let itemVal = 0;
      if (ordered.length > 0) {
        itemVal = cli === 'agy' ? 360 : cli === 'codex' ? 60 : 120;
        for (let i = 0; i < ordered.length; i++) {
          const arr = sizes[String(ordered[i])];
          if (arr) itemVal += Number(arr[modeIdx] || 0);
        }
      }
      const combinedVal = itemVal + otherVal;
      const pct = Math.min(100, Math.max(0, Math.round((combinedVal / hardLimit) * 100)));
      const barColor = combinedVal > hardLimit ? '#d16969' : combinedVal > softLimit ? '#e2a54a' : '#4c9df3';
      let bText = '';
      if (ordered.length === 0) {
        bText = cli === 'agy' ? '0.0 / 48 KiB' : '0 / ' + hardLimit.toLocaleString('en-US') + ' ' + unitName;
      } else if (otherVal > 0) {
        bText = cli === 'agy'
          ? '估算约 ' + (itemVal / 1024).toFixed(1) + ' · 合并约 ' + (combinedVal / 1024).toFixed(1) + ' / 48 KiB'
          : '估算约 ' + itemVal.toLocaleString('en-US') + ' · 合并约 ' + combinedVal.toLocaleString('en-US') + ' / ' + hardLimit.toLocaleString('en-US') + ' ' + unitName;
      } else if (cli === 'agy') {
        bText = '估算约 ' + (combinedVal / 1024).toFixed(1) + ' / 48 KiB';
      } else {
        bText = '估算约 ' + combinedVal.toLocaleString('en-US') + ' / ' + hardLimit.toLocaleString('en-US') + ' ' + unitName;
      }

      const bTextEl = document.getElementById('budgetText');
      if (bTextEl) bTextEl.textContent = bText;
      const bFillEl = document.getElementById('budgetFill');
      if (bFillEl) {
        bFillEl.style.width = pct + '%';
        bFillEl.style.background = barColor;
      }
      const hasSel = ordered.length > 0;
      const stageBtn = document.getElementById('stageBtn');
      if (stageBtn instanceof HTMLButtonElement) stageBtn.disabled = !hasSel;
      const copyBtn = document.getElementById('copyBtn');
      if (copyBtn instanceof HTMLButtonElement) copyBtn.disabled = !hasSel;

      const pBox = document.getElementById('previewBox');
      if (pBox) {
        if (!hasSel) {
          pBox.textContent = '当前未勾选轮次，请先在左侧勾选要附上的轮次';
        } else {
          pBox.innerHTML =
            '<div class="preview-deferred"><div>已选第 ' +
            formatCompactRanges(ordered) +
            ' 轮（' +
            bText +
            '）。</div><div class="n" style="margin-top:4px">勾选与输入轮次即时本地估算，点击下方「待附」或「复制」时实时拉取完整原文与校验快照。</div><button class="btn-sec" id="loadFullPreviewBtn" type="button" style="margin-top:10px">加载完整正文预览</button></div>';
        }
      }
    }

    function applyLocalSelectionSet(nextSet, opts) {
      const fromInputBox = Boolean(opts && opts.fromInputBox);
      const invalidTokens = (opts && opts.invalidTokens) || [];
      const skippedDisabled = (opts && opts.skippedDisabled) || [];
      // Diff prev vs next -> O(changed) DOM mutations ONLY!
      for (const t of selectedSet) {
        if (!nextSet.has(t)) patchSingleTurnRow(t, false);
      }
      for (const t of nextSet) {
        if (!selectedSet.has(t)) patchSingleTurnRow(t, true);
      }
      selectedSet = nextSet;
      const ordered = Array.from(selectedSet).sort((a, b) => a - b);
      const rangeText = fromInputBox ? String(opts.rawInput || '') : formatCompactRanges(ordered);
      updateLocalBudgetAndChrome(ordered, rangeText, invalidTokens, skippedDisabled, fromInputBox);
      vscode.postMessage({
        type: 'syncSelection',
        turns: ordered,
        rangeText,
        invalidTokens,
        skippedDisabled
      });
    }

    function readCurrentNeutralPrompt() {
      const np = document.getElementById('neutralPrompt');
      return np instanceof HTMLTextAreaElement ? np.value : undefined;
    }

    indexTurnRows();

    document.body.addEventListener('click', (e) => {
      const target = e.target;
      if (!(target instanceof Element)) return;

      if (target.closest('#selectAllTurnsBtn')) {
        if (pickerMeta.readOnly) return;
        const next = new Set(Array.isArray(pickerMeta.selectableTurns) ? pickerMeta.selectableTurns : []);
        applyLocalSelectionSet(next, { fromInputBox: false });
        return;
      }
      if (target.closest('#invertTurnsBtn')) {
        if (pickerMeta.readOnly) return;
        const selectable = Array.isArray(pickerMeta.selectableTurns) ? pickerMeta.selectableTurns : [];
        const next = new Set();
        for (let i = 0; i < selectable.length; i++) {
          if (!selectedSet.has(selectable[i])) next.add(selectable[i]);
        }
        applyLocalSelectionSet(next, { fromInputBox: false });
        return;
      }
      if (target.closest('#clearTurnsBtn')) {
        if (pickerMeta.readOnly) return;
        applyLocalSelectionSet(new Set(), { fromInputBox: false });
        return;
      }
      if (target.closest('#loadFullPreviewBtn')) {
        vscode.postMessage({ type: 'loadFullPreview' });
        return;
      }

      const turnEl = target.closest('[data-turn]');
      if (turnEl && !pickerMeta.readOnly) {
        const turn = Number(turnEl.getAttribute('data-turn'));
        if (Number.isInteger(turn) && turn > 0 && !disabledSet.has(turn)) {
          const next = new Set(selectedSet);
          if (next.has(turn)) next.delete(turn);
          else next.add(turn);
          applyLocalSelectionSet(next, { fromInputBox: false });
        }
        return;
      }
      if (target.closest('#toggleUpgradeGroup')) {
        vscode.postMessage({ type: 'toggleUpgradeableGroup' });
        return;
      }
      const expandOther = target.closest('#toggleReviewOtherTurns');
      if (expandOther) {
        e.preventDefault();
        vscode.postMessage({ type: 'toggleReviewOtherTurns' });
        return;
      }
      const modeEl = target.closest('[data-mode]');
      if (modeEl) {
        vscode.postMessage({ type: 'setMode', mode: modeEl.dataset.mode });
        return;
      }
      const foldEl = target.closest('[data-fold-id]');
      if (foldEl) {
        vscode.postMessage({ type: 'toggleFold', foldId: foldEl.dataset.foldId });
        return;
      }
      if (target.closest('#addEvidence')) {
        e.preventDefault();
        vscode.postMessage({ type: 'addEvidenceFile' });
        return;
      }
      const evIncEl = target.closest('[data-ev-idx]');
      if (evIncEl) {
        vscode.postMessage({
          type: 'setEvidenceInclude',
          index: Number(evIncEl.dataset.evIdx),
          includeContent: evIncEl.dataset.evInclude === 'true'
        });
        return;
      }
      const evRemEl = target.closest('[data-remove-idx]');
      if (evRemEl) {
        e.preventDefault();
        vscode.postMessage({ type: 'removeEvidence', index: Number(evRemEl.dataset.removeIdx) });
        return;
      }
      if (target.closest('#retargetLink')) {
        e.preventDefault();
        vscode.postMessage({ type: 'retarget' });
        return;
      }
      if (target.closest('#revertTarget')) {
        e.preventDefault();
        vscode.postMessage({ type: 'revertTarget' });
        return;
      }
      if (target.closest('#stageBtn')) {
        if (promptTimer) {
          clearTimeout(promptTimer);
          promptTimer = null;
        }
        vscode.postMessage({ type: 'stage', neutralPrompt: readCurrentNeutralPrompt() });
        return;
      }
      if (target.closest('#copyBtn')) {
        if (promptTimer) {
          clearTimeout(promptTimer);
          promptTimer = null;
        }
        vscode.postMessage({ type: 'copy', neutralPrompt: readCurrentNeutralPrompt() });
        return;
      }
      if (target.closest('#switchToEditBtn')) {
        vscode.postMessage({ type: 'switchToEdit' });
        return;
      }
      if (target.closest('#cancelBtn')) {
        vscode.postMessage({ type: 'cancel' });
      }
    });

    document.body.addEventListener('input', (e) => {
      const target = e.target;
      if (target instanceof HTMLInputElement && target.id === 'turnRangeInput' && !pickerMeta.readOnly) {
        const parsed = parseRangeTextLocal(target.value, Number(pickerMeta.maxTurn || 0));
        applyLocalSelectionSet(new Set(parsed.selected), {
          fromInputBox: true,
          rawInput: target.value,
          invalidTokens: parsed.invalidTokens,
          skippedDisabled: parsed.skippedDisabled
        });
        return;
      }
      if (target instanceof HTMLTextAreaElement && target.id === 'neutralPrompt') {
        clearTimeout(promptTimer);
        promptTimer = setTimeout(() => {
          promptTimer = null;
          vscode.postMessage({ type: 'updateNeutralPrompt', text: target.value });
        }, 250);
      }
    });

    document.body.addEventListener('keydown', (e) => {
      const target = e.target;
      if (
        target instanceof HTMLInputElement &&
        target.id === 'turnRangeInput' &&
        e.key === 'Enter' &&
        !e.isComposing
      ) {
        e.preventDefault();
        if (selectedSet.size > 0) {
          vscode.postMessage({ type: 'stage', neutralPrompt: readCurrentNeutralPrompt() });
        }
      }
    });

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'selectionSync') {
        const nextSet = new Set(Array.isArray(msg.selectedTurns) ? msg.selectedTurns : []);
        for (const t of selectedSet) {
          if (!nextSet.has(t)) patchSingleTurnRow(t, false);
        }
        for (const t of nextSet) {
          if (!selectedSet.has(t)) patchSingleTurnRow(t, true);
        }
        selectedSet = nextSet;
        const ordered = Array.from(selectedSet).sort((a, b) => a - b);
        updateLocalBudgetAndChrome(
          ordered,
          String(msg.rangeText || ''),
          Array.isArray(msg.invalidTokens) ? msg.invalidTokens : [],
          Array.isArray(msg.skippedDisabled) ? msg.skippedDisabled : [],
          Boolean(msg.preserveRangeInput)
        );
        return;
      }
      if (msg.type !== 'update') return;
      if (msg.pickerMeta) {
        pickerMeta = msg.pickerMeta;
        selectedSet = new Set(Array.isArray(pickerMeta.selectedTurns) ? pickerMeta.selectedTurns : []);
        disabledSet = new Set(Array.isArray(pickerMeta.disabledTurns) ? pickerMeta.disabledTurns : []);
      }
      document.getElementById('bannerSlot').innerHTML = msg.bannerHtml || '';
      if (msg.updateLeft) {
        document.getElementById('leftSlot').innerHTML = msg.leftHtml || '';
        indexTurnRows();
      }
      document.getElementById('rightTopSlot').innerHTML = msg.rightTopHtml || '';
      document.getElementById('previewTitle').textContent = msg.previewTitle || '';
      document.getElementById('previewBox').innerHTML = msg.previewHtml || '';
      document.getElementById('footerSlot').innerHTML = msg.footerHtml || '';
    });
  </script>
</body>
</html>`;
  }

  /**
   * Release all retained turn/snapshot/preview state on dispose, source switch, or abort (Audit §18.2).
   */
  clearSessionState(): void {
    this.previewRequestSeq += 1;
    this.htmlInitialized = false;
    this.readOnlyStagedState = null;
    this.state = null;
    this.editContext = null;
    this.originalTargetKey = null;
    this.originalExposureInfo = null;
    this.turnsData = [];
    this.turnSizes.clear();
    this.selectedTurns.clear();
    this.rangeInputText = "";
    this.rangeInvalidTokens = [];
    this.rangeSkippedDisabled = [];
    this.upgradeableExpanded = false;
    this.reviewOtherTurnsExpanded = false;
    this.expandedFolds.clear();
    this.lastPreview = null;
    this.currentSnapshot = null;
    this.lastSnapshotFingerprint = null;
    this.lastError = null;
  }

  dispose(): void {
    this.panel?.dispose();
    this.panel = null;
    this.clearSessionState();
  }
}
