import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { HubClient } from "./hubClient";
import { getExtensionPlatform } from "./platform";
import {
  buildAllRoundtableUiModels,
  collectRoundtableIncludedIds,
  computeRoundtableSignature,
  renderRoundtableBlockHtml,
  RoundtableUiModel,
} from "./roundtableViewModel";
import { buildScoreModel } from "./scoreModel";
import {
  CliKind,
  HubState,
  RosterEntry,
  RoundtableInspectSuccessResult,
  SettingsDeepLink,
  TaskRecord,
  TaskStatus,
  UsageSnapshotResult,
} from "./types";
import { TaskUnreadStore } from "./unreadStore";
import {
  buildCardTurns24hMap,
  buildModernWebviewHtml,
  buildSlimModernMonitorPayload,
  buildTaskFamilyFacts,
  extractCompactUsageBuckets,
  isLiveReceiptBatch,
  isModernUiStyle,
  normalizeScoreWindowHours,
  normalizeUiStyle,
  resolveConfiguredUiStyle,
  resolveInstrumentThresholds,
  resolveSessionDisplayLabelFromState,
  SCORE_WINDOW_MEMENTO_KEY,
  ScoreWindowHours,
  UiStyle,
  persistUiStyle,
} from "./uiStyle";
import { withTitleActivity } from "./titleActivity";
import {
  fetchItemDetail,
  handleCreateRoundtable,
  handleDragStageTurn,
  handleDragTaskHandoff,
} from "./uiBridge";
import {
  buildEffectiveWorksView,
  buildMonitorTimelineViewModel,
  buildMonitorViewModel,
  buildOwnershipModel,
  collectAncestorNodeKeysForTask,
  getCanonicalCliLabel,
  getStatusBadgeSpec,
  isTaskUserOwned,
  MonitorCardGroupModel,
  MonitorConversationNodeModel,
  MonitorIconKey,
  MonitorQuotaViewModel,
  MonitorTaskRowModel,
  MonitorTaskTreeNode,
  MonitorTaskUsageDisplay,
  MonitorTimelineHeatProfile,
  MonitorTimelineRoundSegment,
  MonitorTimelineRowModel,
  MonitorTimelineViewModel,
  MonitorViewModel,
  resolveOwnershipNodeForTarget,
  resolveTreeNodeExpanded,
  RunningBreakdown,
  sanitizeSecondaryModelDisplay,
  StatusBadgeSpec,
  taskTreeNodeKey,
  TimelineWindowHours,
  WorkRoundRowModel,
  isLiveLoaInteractiveSession,
} from "./viewModel";
import { OwnershipModel } from "./types";

export type TimelineStyleMode = "color" | "waveform" | "wave" | "bars";

export const TIMELINE_STYLE_MODES: readonly TimelineStyleMode[] = [
  "color",
  "waveform",
  "wave",
  "bars",
];

export type TimelineUnitMode = "wpm" | "quota_pct_hr";

export const TIMELINE_UNIT_MODES: readonly TimelineUnitMode[] = [
  "wpm",
  "quota_pct_hr",
];

export const TIMELINE_P95_FLOOR_WPM = 10_000;
export const TIMELINE_P95_FLOOR_QUOTA_PCT_HR = 0.5;

/**
 * Rendered pixel width below which a timeline segment's rate shape is too narrow
 * to read reliably and rate is shown instead as a bottom-up fill inside the
 * completed end check-mark badge. Decided strictly from rendered width, never duration.
 */
export const TIMELINE_SHORT_SEGMENT_WIDTH_PX = 22;

const TIMELINE_STYLE_ARIA_LABELS: Record<TimelineStyleMode, string> = {
  color: "颜色深浅",
  waveform: "对称声波",
  wave: "平滑面积波",
  bars: "圆头微柱",
};

export function isShortTimelineSegment(
  renderedWidthPx: number,
  isEndpoint = false
): boolean {
  if (isEndpoint) {
    return true;
  }
  if (typeof renderedWidthPx !== "number" || !Number.isFinite(renderedWidthPx)) {
    return true;
  }
  return renderedWidthPx < TIMELINE_SHORT_SEGMENT_WIDTH_PX;
}

export interface ShortBadgeRateFill {
  kind: "unknown" | "zero" | "rate";
  fillFrac: number;
  isOver: boolean;
}

export function computeShortBadgeRateFill(
  rateVal: number | null | undefined,
  p95Val: number,
  floorVal = TIMELINE_P95_FLOOR_WPM
): ShortBadgeRateFill {
  if (typeof rateVal !== "number" || !Number.isFinite(rateVal) || rateVal < 0) {
    return { kind: "unknown", fillFrac: 0, isOver: false };
  }
  if (rateVal === 0) {
    return { kind: "zero", fillFrac: 0, isOver: false };
  }
  const safeFloor = Number.isFinite(floorVal) && floorVal > 0 ? floorVal : TIMELINE_P95_FLOOR_WPM;
  const denom = Math.max(
    safeFloor,
    Number.isFinite(p95Val) && p95Val > 0 ? p95Val : safeFloor
  );
  const sqrtRatio = Math.sqrt(rateVal / denom);
  return {
    kind: "rate",
    fillFrac: Math.min(1.0, sqrtRatio),
    isOver: sqrtRatio > 1.0,
  };
}

export function renderTimelineStylePreviewSvg(style: TimelineStyleMode): string {
  const mode = normalizeTimelineStyleMode(style);
  const accent = "var(--teal)";
  const peak = "color-mix(in srgb,var(--teal) 44%,var(--tl-peak-target))";
  const capTint = "color-mix(in srgb,var(--teal) var(--tl-cap-tint-pct),var(--paper))";

  if (mode === "color") {
    return (
      `<svg class="tl-style-preview" data-preview-style="color" width="44" height="16" viewBox="0 0 44 16" aria-hidden="true">` +
      `<rect x="2" y="5" width="7.2" height="6" rx="2" fill="color-mix(in srgb,${accent} 16%,var(--paper))"/>` +
      `<rect x="10.2" y="5" width="7.2" height="6" rx="1" fill="color-mix(in srgb,${accent} 34%,var(--paper))"/>` +
      `<rect x="18.4" y="5" width="7.2" height="6" rx="1" fill="color-mix(in srgb,${accent} 58%,var(--paper))"/>` +
      `<rect x="26.6" y="5" width="7.2" height="6" rx="1" fill="color-mix(in srgb,${accent} 80%,var(--paper))"/>` +
      `<rect x="34.8" y="5" width="7.2" height="6" rx="2" fill="color-mix(in srgb,${accent} 96%,var(--fg))"/>` +
      `<rect x="2" y="5" width="40" height="6" rx="3" fill="none" stroke="${accent}" stroke-opacity="0.48" stroke-width="0.8"/>` +
      `</svg>`
    );
  }
  if (mode === "waveform") {
    return (
      `<svg class="tl-style-preview" data-preview-style="waveform" width="44" height="16" viewBox="0 0 44 16" aria-hidden="true">` +
      `<rect x="2" y="7" width="40" height="2" rx="1" fill="${accent}" fill-opacity="0.24"/>` +
      `<rect x="4" y="5.5" width="4.2" height="5" rx="2" fill="${accent}" fill-opacity="0.72"/>` +
      `<rect x="10.2" y="3.8" width="4.2" height="8.4" rx="2" fill="${accent}" fill-opacity="0.84"/>` +
      `<rect x="16.4" y="1.4" width="4.4" height="13.2" rx="2.1" fill="${peak}" stroke="${accent}" stroke-width="0.7"/>` +
      `<rect x="22.8" y="3.2" width="4.2" height="9.6" rx="2" fill="${accent}" fill-opacity="0.88"/>` +
      `<rect x="29" y="4.8" width="4.2" height="6.4" rx="2" fill="${accent}" fill-opacity="0.78"/>` +
      `<rect x="35.2" y="5.8" width="4.2" height="4.4" rx="2" fill="${accent}" fill-opacity="0.68"/>` +
      `</svg>`
    );
  }
  if (mode === "wave") {
    return (
      `<svg class="tl-style-preview" data-preview-style="wave" width="44" height="16" viewBox="0 0 44 16" aria-hidden="true">` +
      `<rect x="2" y="5" width="40" height="9.5" rx="3.5" fill="${capTint}" stroke="${accent}" stroke-opacity="0.45" stroke-width="0.9"/>` +
      `<path d="M 3 14.1 L 3 11.4 C 8 11.4, 10 8.5, 14 7.8 C 18 7.1, 20 2.0, 24 2.2 C 28 2.4, 30 9.0, 35 9.6 C 38 10.0, 40 11.2, 41 11.4 L 41 14.1 Z" fill="${accent}" fill-opacity="0.48"/>` +
      `<path d="M 3 11.4 C 8 11.4, 10 8.5, 14 7.8 C 18 7.1, 20 2.0, 24 2.2 C 28 2.4, 30 9.0, 35 9.6 C 38 10.0, 40 11.2, 41 11.4" fill="none" stroke="${accent}" stroke-width="1.35" stroke-linecap="round"/>` +
      `<path d="M 20.6 5.0 C 21.8 2.8, 22.9 2.1, 24 2.2 C 25.1 2.3, 26.2 3.1, 27.2 5.0 Z" fill="${peak}"/>` +
      `</svg>`
    );
  }
  return (
    `<svg class="tl-style-preview" data-preview-style="bars" width="44" height="16" viewBox="0 0 44 16" aria-hidden="true">` +
    `<rect x="2" y="5" width="40" height="9.5" rx="3.5" fill="${capTint}" stroke="${accent}" stroke-opacity="0.45" stroke-width="0.9"/>` +
    `<rect x="4.5" y="10.2" width="4.4" height="4.0" rx="1.3" fill="${accent}" fill-opacity="0.72"/>` +
    `<rect x="10.7" y="7.8" width="4.4" height="6.4" rx="1.3" fill="${accent}" fill-opacity="0.84"/>` +
    `<rect x="16.9" y="2.0" width="4.4" height="12.2" rx="1.4" fill="${peak}" stroke="${accent}" stroke-opacity="0.65" stroke-width="0.65"/>` +
    `<rect x="23.1" y="6.8" width="4.4" height="7.4" rx="1.3" fill="${accent}" fill-opacity="0.88"/>` +
    `<rect x="29.3" y="8.8" width="4.4" height="5.4" rx="1.3" fill="${accent}" fill-opacity="0.78"/>` +
    `<rect x="35.5" y="10.8" width="4.4" height="3.4" rx="1.3" fill="${accent}" fill-opacity="0.68"/>` +
    `</svg>`
  );
}

export function renderTimelineStylePickerHtml(style: TimelineStyleMode): string {
  const current = normalizeTimelineStyleMode(style);
  const currentLabel = TIMELINE_STYLE_ARIA_LABELS[current];
  const optionsHtml = TIMELINE_STYLE_MODES.map((mode) => {
    const selected = mode === current;
    const label = TIMELINE_STYLE_ARIA_LABELS[mode];
    return (
      `<button type="button" class="tl-style-option${selected ? " is-selected" : ""}" ` +
      `role="option" data-style="${mode}" aria-selected="${selected ? "true" : "false"}" ` +
      `aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}" tabindex="-1">` +
      `${renderTimelineStylePreviewSvg(mode)}` +
      `<svg class="tl-style-check" viewBox="0 0 16 16" aria-hidden="true">` +
      `<path d="M 3.2 8.2 L 6.4 11.4 L 12.8 4.8" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>` +
      `</svg>` +
      `</button>`
    );
  }).join("");

  return (
    `<div class="tl-style-picker" id="timelineStylePicker" data-value="${current}">` +
    `<button type="button" class="tl-style-trigger" id="timelineStyleSelect" ` +
    `aria-haspopup="listbox" aria-expanded="false" aria-controls="timelineStyleMenu" ` +
    `aria-label="时间线显示样式：${escapeHtml(currentLabel)}" title="切换时间线速率样式（${escapeHtml(currentLabel)}）" ` +
    `data-value="${current}">` +
    `<span class="tl-style-trigger-preview" id="timelineStyleTriggerPreview">${renderTimelineStylePreviewSvg(current)}</span>` +
    `<svg class="tl-select-caret" viewBox="0 0 24 24" aria-hidden="true">${MONITOR_SVG_PATHS.caret}</svg>` +
    `</button>` +
    `<div class="tl-style-menu" id="timelineStyleMenu" role="listbox" aria-label="时间线显示样式" hidden>` +
    `${optionsHtml}` +
    `</div>` +
    `</div>`
  );
}

export function normalizeTimelineStyleMode(raw: unknown): TimelineStyleMode {
  if (
    raw === "waveform" ||
    raw === "wave" ||
    raw === "bars" ||
    raw === "color"
  ) {
    return raw;
  }
  return "color";
}

export function normalizeTimelineUnitMode(raw: unknown): TimelineUnitMode {
  return raw === "quota_pct_hr" ? "quota_pct_hr" : "wpm";
}

export function renderTimelineUnitToggleHtml(unit: TimelineUnitMode): string {
  const current = normalizeTimelineUnitMode(unit);
  return (
    `<div class="tl-switch tl-unit-switch" id="timelineUnitSwitch" role="group" aria-label="时间线速率单位" data-value="${current}">` +
    `<button type="button" class="tl-unit-btn" data-timeline-unit="wpm" aria-pressed="${String(
      current === "wpm"
    )}" title="按等效 token/min 显示速率高度">tok/m</button>` +
    `<button type="button" class="tl-unit-btn" data-timeline-unit="quota_pct_hr" aria-pressed="${String(
      current === "quota_pct_hr"
    )}" title="按周额度 %/h 显示速率高度（未校准池自动回退并标 tok）">%/h</button>` +
    `</div>`
  );
}

export function convertBucketToQuotaPctPerHour(
  wt: number,
  usd: number | null | undefined,
  stepSec: number,
  hp: Pick<
    MonitorTimelineHeatProfile,
    "quotaPctPer1mWt" | "quotaCalibrationUnit" | "quotaKPerUnit"
  > | null
): number | null {
  if (!hp || !Number.isFinite(wt) || wt < 0) {
    return null;
  }
  if (wt === 0) {
    return 0;
  }
  const hours = Math.max(1 / 3600, stepSec / 3600);
  if (
    hp.quotaCalibrationUnit === "usd" &&
    typeof usd === "number" &&
    Number.isFinite(usd) &&
    usd > 0 &&
    typeof hp.quotaKPerUnit === "number" &&
    Number.isFinite(hp.quotaKPerUnit) &&
    hp.quotaKPerUnit > 0
  ) {
    return (usd / hours) * hp.quotaKPerUnit;
  }
  if (
    typeof hp.quotaPctPer1mWt === "number" &&
    Number.isFinite(hp.quotaPctPer1mWt) &&
    hp.quotaPctPer1mWt > 0
  ) {
    return (wt / hours / 1_000_000) * hp.quotaPctPer1mWt;
  }
  return null;
}

export function computeTimelineP95QuotaRate(
  timeline: MonitorTimelineViewModel | null | undefined,
  floorQuota = TIMELINE_P95_FLOOR_QUOTA_PCT_HR
): number {
  const samples: number[] = [];
  if (timeline && Array.isArray(timeline.lanes)) {
    for (const lane of timeline.lanes) {
      if (!lane || !Array.isArray(lane.rows)) {
        continue;
      }
      for (const row of lane.rows) {
        if (!row) {
          continue;
        }
        const hp = row.heatProfile;
        if (hp && Array.isArray(hp.buckets) && hp.buckets.length > 0) {
          const stepSec = Math.max(1, hp.bucketStepSec || 300);
          for (const b of hp.buckets) {
            if (!Array.isArray(b) || b.length < 2) {
              continue;
            }
            const wt = Number(b[1]);
            const usd = typeof b[2] === "number" && Number.isFinite(b[2]) ? b[2] : null;
            const qph = convertBucketToQuotaPctPerHour(wt, usd, stepSec, hp);
            if (typeof qph === "number" && Number.isFinite(qph) && qph > 0) {
              samples.push(qph);
            }
          }
        } else if (Array.isArray(row.segments)) {
          for (const seg of row.segments) {
            if (!seg || seg.visualKind === "queued") {
              continue;
            }
            const segHp = seg.heatProfile;
            if (segHp && Array.isArray(segHp.buckets) && segHp.buckets.length > 0) {
              const stepSec = Math.max(1, segHp.bucketStepSec || 300);
              for (const b of segHp.buckets) {
                if (!Array.isArray(b) || b.length < 2) {
                  continue;
                }
                const wt = Number(b[1]);
                const usd = typeof b[2] === "number" && Number.isFinite(b[2]) ? b[2] : null;
                const qph = convertBucketToQuotaPctPerHour(wt, usd, stepSec, segHp);
                if (typeof qph === "number" && Number.isFinite(qph) && qph > 0) {
                  samples.push(qph);
                }
              }
            } else {
              const qph = seg.consumption?.quotaPctPerHour;
              if (typeof qph === "number" && Number.isFinite(qph) && qph > 0) {
                samples.push(qph);
              }
            }
          }
        }
      }
    }
  }
  return computePercentile95Rate(samples, floorQuota);
}

export function formatP95QuotaCompact(pctPerHr: number): string {
  const val =
    typeof pctPerHr === "number" && Number.isFinite(pctPerHr) && pctPerHr > 0
      ? pctPerHr
      : TIMELINE_P95_FLOOR_QUOTA_PCT_HR;
  if (val >= 10) {
    return `${val.toFixed(1)}%/h`;
  }
  return `${val.toFixed(2)}%/h`;
}

export function quotaRateToHeatLevel(
  quotaPctPerHour: number | null | undefined,
  p95Quota: number,
  confirmedZero = false
): number | null {
  if (typeof quotaPctPerHour !== "number" || !Number.isFinite(quotaPctPerHour) || quotaPctPerHour < 0) {
    return null;
  }
  if (quotaPctPerHour === 0) {
    return confirmedZero ? 0 : null;
  }
  const denom = Math.max(
    TIMELINE_P95_FLOOR_QUOTA_PCT_HR,
    Number.isFinite(p95Quota) && p95Quota > 0 ? p95Quota : TIMELINE_P95_FLOOR_QUOTA_PCT_HR
  );
  const s = Math.sqrt(quotaPctPerHour / denom);
  if (s < 0.28) return 1;
  if (s < 0.52) return 2;
  if (s < 0.76) return 3;
  if (s < 1.0) return 4;
  return 5;
}

export function computePercentile95Rate(
  samples: readonly number[],
  floorWpm = TIMELINE_P95_FLOOR_WPM
): number {
  const safeFloor =
    Number.isFinite(floorWpm) && floorWpm > 0
      ? floorWpm
      : TIMELINE_P95_FLOOR_WPM;
  const positive: number[] = [];
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    if (typeof v === "number" && Number.isFinite(v) && v > 0) {
      positive.push(v);
    }
  }
  if (positive.length === 0) {
    return safeFloor;
  }
  positive.sort((a, b) => a - b);
  const pos = 0.95 * (positive.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const p95 =
    lo === hi
      ? positive[lo]
      : positive[lo] + (positive[hi] - positive[lo]) * (pos - lo);
  return Math.max(safeFloor, p95);
}

export function computeTimelineP95Rate(
  timeline: MonitorTimelineViewModel | null | undefined,
  floorWpm = TIMELINE_P95_FLOOR_WPM
): number {
  const samples: number[] = [];
  if (timeline && Array.isArray(timeline.lanes)) {
    for (const lane of timeline.lanes) {
      if (!lane || !Array.isArray(lane.rows)) {
        continue;
      }
      for (const row of lane.rows) {
        if (!row) {
          continue;
        }
        const hp = row.heatProfile;
        if (hp && Array.isArray(hp.buckets) && hp.buckets.length > 0) {
          const stepMin = Math.max(1 / 60, (hp.bucketStepSec || 300) / 60);
          for (const b of hp.buckets) {
            if (!Array.isArray(b) || b.length < 2) {
              continue;
            }
            const wt = Number(b[1]);
            if (Number.isFinite(wt) && wt > 0) {
              samples.push(wt / stepMin);
            }
          }
        } else if (Array.isArray(row.segments)) {
          for (const seg of row.segments) {
            if (!seg || seg.visualKind === "queued") {
              continue;
            }
            const segHp = seg.heatProfile;
            if (segHp && Array.isArray(segHp.buckets) && segHp.buckets.length > 0) {
              const stepMin = Math.max(1 / 60, (segHp.bucketStepSec || 300) / 60);
              for (const b of segHp.buckets) {
                if (!Array.isArray(b) || b.length < 2) {
                  continue;
                }
                const wt = Number(b[1]);
                if (Number.isFinite(wt) && wt > 0) {
                  samples.push(wt / stepMin);
                }
              }
            } else {
              const wpm = seg.consumption?.weightedTokensPerMin;
              if (typeof wpm === "number" && Number.isFinite(wpm) && wpm > 0) {
                samples.push(wpm);
              }
            }
          }
        }
      }
    }
  }
  return computePercentile95Rate(samples, floorWpm);
}

export function mapTimelineRateSqrt(
  rateVal: number,
  p95Val: number,
  baseH: number,
  maxExtra: number,
  minH = 2.0,
  floorVal = TIMELINE_P95_FLOOR_WPM
): { ratio: number; h: number; isOver: boolean } {
  const safeFloor = Number.isFinite(floorVal) && floorVal > 0 ? floorVal : TIMELINE_P95_FLOOR_WPM;
  const denom = Math.max(
    safeFloor,
    Number.isFinite(p95Val) && p95Val > 0 ? p95Val : safeFloor
  );
  const ratio =
    typeof rateVal === "number" && Number.isFinite(rateVal) && rateVal > 0
      ? rateVal / denom
      : 0;
  const s = Math.sqrt(ratio);
  if (s <= 1.0) {
    return {
      ratio,
      h: Math.max(minH, s * baseH),
      isOver: false,
    };
  }
  const extra = maxExtra * Math.tanh((s - 1.0) * 1.15);
  return {
    ratio,
    h: baseH + extra,
    isOver: true,
  };
}

export function formatP95RateCompact(wpm: number): string {
  const val =
    typeof wpm === "number" && Number.isFinite(wpm) && wpm > 0
      ? wpm
      : TIMELINE_P95_FLOOR_WPM;
  if (val >= 1_000_000) {
    const m = val / 1_000_000;
    const str = (m >= 10 ? m.toFixed(1) : m.toFixed(2))
      .replace(/\.00$/, "")
      .replace(/(\.\d)0$/, "$1");
    return `${str}M/min`;
  }
  if (val >= 1_000) {
    return `${Math.round(val / 1_000)}k/min`;
  }
  return `${Math.round(val)}/min`;
}

function buildSmoothWavePath(
  points: ReadonlyArray<{ x: number; y: number }>,
  yBase: number
): { topD: string; areaD: string } {
  if (points.length === 0) {
    return { topD: "", areaD: "" };
  }
  if (points.length === 1) {
    const p = points[0];
    return {
      topD: `M ${p.x.toFixed(2)} ${p.y.toFixed(2)}`,
      areaD: `M ${p.x.toFixed(2)} ${yBase.toFixed(2)} L ${p.x.toFixed(2)} ${p.y.toFixed(2)} Z`,
    };
  }
  const n = points.length;
  const dx: number[] = [];
  const dy: number[] = [];
  const m: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    dx.push(points[i + 1].x - points[i].x);
    dy.push(points[i + 1].y - points[i].y);
    m.push(dx[i] > 1e-6 ? dy[i] / dx[i] : 0);
  }
  const t = new Array<number>(n).fill(0);
  t[0] = m[0];
  t[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (m[i - 1] * m[i] <= 0) {
      t[i] = 0;
    } else {
      const w1 = 2 * dx[i] + dx[i - 1];
      const w2 = dx[i] + 2 * dx[i - 1];
      t[i] = (w1 + w2) / (w1 / m[i - 1] + w2 / m[i]);
    }
  }
  for (let i = 0; i < n - 1; i++) {
    if (Math.abs(m[i]) < 1e-6) {
      t[i] = 0;
      t[i + 1] = 0;
    } else {
      const a = t[i] / m[i];
      const b = t[i + 1] / m[i];
      const s = a * a + b * b;
      if (s > 9) {
        const k = 3 / Math.sqrt(s);
        t[i] = k * a * m[i];
        t[i + 1] = k * b * m[i];
      }
    }
  }
  let topD = `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
  for (let i = 0; i < n - 1; i++) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const h = dx[i] / 3;
    const c1x = p0.x + h;
    const c1y = p0.y + t[i] * h;
    const c2x = p1.x - h;
    const c2y = p1.y - t[i + 1] * h;
    topD += ` C ${c1x.toFixed(2)} ${c1y.toFixed(2)}, ${c2x.toFixed(2)} ${c2y.toFixed(2)}, ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`;
  }
  const areaD = `${topD} L ${points[n - 1].x.toFixed(2)} ${yBase.toFixed(2)} L ${points[0].x.toFixed(2)} ${yBase.toFixed(2)} Z`;
  return { topD, areaD };
}

function buildTopRoundedBarPath(
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): string {
  const rr = Math.min(r, w / 2, h);
  return `M ${x.toFixed(1)} ${(y + h).toFixed(1)} L ${x.toFixed(1)} ${(y + rr).toFixed(1)} Q ${x.toFixed(1)} ${y.toFixed(1)} ${(x + rr).toFixed(1)} ${y.toFixed(1)} L ${(x + w - rr).toFixed(1)} ${y.toFixed(1)} Q ${(x + w).toFixed(1)} ${y.toFixed(1)} ${(x + w).toFixed(1)} ${(y + rr).toFixed(1)} L ${(x + w).toFixed(1)} ${(y + h).toFixed(1)} Z`;
}

function buildOverdueOverlayPathSvg(
  x: number,
  y: number,
  w: number,
  h: number,
  rLeft: number,
  rRight: number
): string {
  const safeW = Math.max(1.2, w);
  const safeH = Math.max(1.2, h);
  const rl = Math.max(0, Math.min(rLeft, safeW / 2, safeH / 2));
  const rr = Math.max(0, Math.min(rRight, safeW / 2, safeH / 2));
  const x2 = x + safeW;
  const y2 = y + safeH;
  return (
    `M ${(x + rl).toFixed(1)} ${y.toFixed(1)} ` +
    `L ${(x2 - rr).toFixed(1)} ${y.toFixed(1)} ` +
    (rr > 0 ? `Q ${x2.toFixed(1)} ${y.toFixed(1)} ${x2.toFixed(1)} ${(y + rr).toFixed(1)} ` : "") +
    `L ${x2.toFixed(1)} ${(y2 - rr).toFixed(1)} ` +
    (rr > 0 ? `Q ${x2.toFixed(1)} ${y2.toFixed(1)} ${(x2 - rr).toFixed(1)} ${y2.toFixed(1)} ` : "") +
    `L ${(x + rl).toFixed(1)} ${y2.toFixed(1)} ` +
    (rl > 0 ? `Q ${x.toFixed(1)} ${y2.toFixed(1)} ${x.toFixed(1)} ${(y2 - rl).toFixed(1)} ` : "") +
    `L ${x.toFixed(1)} ${(y + rl).toFixed(1)} ` +
    (rl > 0 ? `Q ${x.toFixed(1)} ${y.toFixed(1)} ${(x + rl).toFixed(1)} ${y.toFixed(1)} ` : "") +
    `Z`
  );
}

function renderOverdueOverlaySvg(
  x: number,
  y: number,
  w: number,
  h: number,
  rLeft: number,
  rRight: number,
  uid: string,
  inset = 0.6
): string {
  const pad = Math.min(inset, Math.max(0, w / 4), Math.max(0, h / 4));
  const ix = x + pad;
  const iy = y + pad;
  const iw = Math.max(1.2, w - pad * 2);
  const ih = Math.max(1.2, h - pad * 2);
  const d = buildOverdueOverlayPathSvg(
    ix,
    iy,
    iw,
    ih,
    Math.max(0, rLeft - pad),
    Math.max(0, rRight - pad)
  );
  return `<path class="tl-bar-overdue" d="${d}" fill="url(#${uid}_overdue_hatch)" stroke="var(--amber)" stroke-width="1.2" pointer-events="none"/>`;
}

function buildHeatGradientCssServer(
  hp: MonitorTimelineHeatProfile,
  clippedStartMs: number,
  clippedEndMs: number,
  unit: TimelineUnitMode,
  p95Quota: number
): string {
  if (!hp || !Array.isArray(hp.buckets) || hp.buckets.length === 0) {
    return "";
  }
  const spanMs = Math.max(1, clippedEndMs - clippedStartMs);
  const stepSec = Math.max(1, hp.bucketStepSec || 300);
  const stepMs = stepSec * 1000;
  const pctByLvl: Record<number, number> = { 0: 8, 1: 24, 2: 44, 3: 64, 4: 82, 5: 96 };
  const idleCol = "color-mix(in srgb,var(--c) 8%,var(--paper))";
  const canUseQuota =
    unit === "quota_pct_hr" &&
    ((typeof hp.quotaPctPer1mWt === "number" && hp.quotaPctPer1mWt > 0) ||
      (hp.quotaCalibrationUnit === "usd" &&
        typeof hp.quotaKPerUnit === "number" &&
        hp.quotaKPerUnit > 0));
  const slices: Array<{ f0: number; f1: number; lvl: number }> = [];
  for (const b of hp.buckets) {
    if (!Array.isArray(b) || b.length < 2) {
      continue;
    }
    const bStart = Number(b[0]) * 1000;
    const bEnd = bStart + stepMs;
    const f0 = Math.max(0, Math.min(1, (bStart - clippedStartMs) / spanMs));
    const f1 = Math.max(f0, Math.min(1, (bEnd - clippedStartMs) / spanMs));
    if (f1 <= f0) {
      continue;
    }
    let lvl = b[3] !== null && b[3] !== undefined ? Number(b[3]) : 1;
    if (canUseQuota) {
      const qph = convertBucketToQuotaPctPerHour(
        Number(b[1]) || 0,
        typeof b[2] === "number" ? b[2] : null,
        stepSec,
        hp
      );
      const qlvl = quotaRateToHeatLevel(qph, p95Quota, false);
      if (qlvl !== null) {
        lvl = qlvl;
      }
    }
    const last = slices.length > 0 ? slices[slices.length - 1] : null;
    if (last && last.lvl === lvl && f0 <= last.f1 + 0.002) {
      last.f1 = Math.max(last.f1, f1);
    } else {
      slices.push({ f0, f1, lvl });
    }
  }
  if (slices.length === 0) {
    return "";
  }
  const stops: string[] = [];
  let cursorPct = 0;
  for (const s of slices) {
    const p0 = Math.round(s.f0 * 1000) / 10;
    const p1 = Math.max(p0 + 0.1, Math.round(s.f1 * 1000) / 10);
    if (p0 > cursorPct + 0.2) {
      stops.push(`${idleCol} ${cursorPct}% ${p0}%`);
    }
    const mixPct = pctByLvl[s.lvl] ?? 24;
    const col =
      s.lvl >= 5
        ? "color-mix(in srgb,var(--c) 96%,var(--fg))"
        : `color-mix(in srgb,var(--c) ${mixPct}%,var(--paper))`;
    stops.push(`${col} ${p0}% ${p1}%`);
    cursorPct = p1;
  }
  if (cursorPct < 99.8) {
    stops.push(`${idleCol} ${cursorPct}% 100%`);
  }
  return stops.length > 0 ? `;background:linear-gradient(to right,${stops.join(",")})` : "";
}

function renderGraphicEndBadgeSvg(
  cx: number,
  yMid: number,
  seg: Pick<
    MonitorTimelineRoundSegment,
    "visualKind" | "isUnread" | "isOverdue" | "suspectedStall"
  >,
  isConvRow: boolean
): string {
  const unreadCircle = seg.isUnread
    ? `<circle cx="${(cx + 4.4).toFixed(1)}" cy="${(yMid - 4.4).toFixed(1)}" r="3.1" fill="var(--blue)" stroke="var(--paper)" stroke-width="1.5"/>`
    : "";
  if (isConvRow) {
    if (seg.visualKind === "running") {
      return `<circle cx="${cx.toFixed(1)}" cy="${yMid.toFixed(1)}" r="4.6" fill="var(--paper)" stroke="var(--c)" stroke-width="1.35"/><circle cx="${cx.toFixed(1)}" cy="${yMid.toFixed(1)}" r="2.3" fill="var(--c)"/>`;
    }
    return "";
  }
  if (seg.visualKind === "running") {
    if (seg.suspectedStall) {
      return `<rect x="${(cx - 6.5).toFixed(1)}" y="${(yMid - 6.5).toFixed(1)}" width="13" height="13" rx="3.5" fill="color-mix(in srgb,var(--red) 16%,var(--paper))" stroke="var(--red)" stroke-width="1.4"/><path d="M ${(cx - 2).toFixed(1)} ${(yMid - 3.1).toFixed(1)} V ${(yMid + 3.1).toFixed(1)} M ${(cx + 2).toFixed(1)} ${(yMid - 3.1).toFixed(1)} V ${(yMid + 3.1).toFixed(1)}" fill="none" stroke="var(--red)" stroke-width="1.8" stroke-linecap="round"/>${unreadCircle}`;
    }
    const dotCol = seg.isOverdue ? "var(--amber)" : "var(--c)";
    return `<circle cx="${cx.toFixed(1)}" cy="${yMid.toFixed(1)}" r="4.6" fill="var(--paper)" stroke="${dotCol}" stroke-width="1.35"/><circle cx="${cx.toFixed(1)}" cy="${yMid.toFixed(1)}" r="2.3" fill="${dotCol}"/>${unreadCircle}`;
  }
  if (seg.visualKind === "queued") {
    return `<circle cx="${cx.toFixed(1)}" cy="${yMid.toFixed(1)}" r="5.5" fill="var(--paper)" stroke="var(--c)" stroke-width="1.3" stroke-dasharray="2.4 1.8"/><circle cx="${cx.toFixed(1)}" cy="${yMid.toFixed(1)}" r="2.1" fill="none" stroke="var(--c)" stroke-width="1.2"/>${unreadCircle}`;
  }
  let strokeCol = "var(--c)";
  let badgeFill = "color-mix(in srgb,var(--c) 20%,var(--paper))";
  let glyph = "";
  if (seg.visualKind === "failed") {
    strokeCol = "var(--red)";
    badgeFill = "color-mix(in srgb,var(--red) 16%,var(--paper))";
    glyph = `<path d="M ${(cx - 2.3).toFixed(1)} ${(yMid - 2.3).toFixed(1)} L ${(cx + 2.3).toFixed(1)} ${(yMid + 2.3).toFixed(1)} M ${(cx + 2.3).toFixed(1)} ${(yMid - 2.3).toFixed(1)} L ${(cx - 2.3).toFixed(1)} ${(yMid + 2.3).toFixed(1)}" fill="none" stroke="var(--red)" stroke-width="1.6" stroke-linecap="round"/>`;
  } else if (seg.visualKind === "cancelled") {
    glyph = `<path d="M ${(cx - 2.6).toFixed(1)} ${yMid.toFixed(1)} L ${(cx + 2.6).toFixed(1)} ${yMid.toFixed(1)}" fill="none" stroke="var(--c)" stroke-width="1.65" stroke-linecap="round"/>`;
  } else if (seg.visualKind === "waiting_approval") {
    strokeCol = "var(--amber)";
    badgeFill = "color-mix(in srgb,var(--amber) 18%,var(--paper))";
    glyph = `<path d="M ${cx.toFixed(1)} ${(yMid - 2.9).toFixed(1)} V ${(yMid + 0.5).toFixed(1)}" fill="none" stroke="var(--amber)" stroke-width="1.7" stroke-linecap="round"/><circle cx="${cx.toFixed(1)}" cy="${(yMid + 2.6).toFixed(1)}" r="0.95" fill="var(--amber)"/>`;
  } else if (seg.visualKind === "waiting_user") {
    strokeCol = "var(--blue)";
    badgeFill = "color-mix(in srgb,var(--blue) 18%,var(--paper))";
    glyph = `<circle cx="${(cx - 2.4).toFixed(1)}" cy="${yMid.toFixed(1)}" r="0.95" fill="var(--blue)"/><circle cx="${cx.toFixed(1)}" cy="${yMid.toFixed(1)}" r="0.95" fill="var(--blue)"/><circle cx="${(cx + 2.4).toFixed(1)}" cy="${yMid.toFixed(1)}" r="0.95" fill="var(--blue)"/>`;
  } else {
    glyph = `<path d="M ${(cx - 2.6).toFixed(1)} ${(yMid + 0.2).toFixed(1)} L ${(cx - 0.6).toFixed(1)} ${(yMid + 2.2).toFixed(1)} L ${(cx + 2.9).toFixed(1)} ${(yMid - 2.1).toFixed(1)}" fill="none" stroke="var(--c)" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>`;
  }
  return `<circle cx="${cx.toFixed(1)}" cy="${yMid.toFixed(1)}" r="6.2" fill="${badgeFill}" stroke="${strokeCol}" stroke-width="1.35"/>${glyph}${unreadCircle}`;
}

function resolveSegmentEffectiveRateWpm(
  seg: Pick<MonitorTimelineRoundSegment, "consumption" | "clippedStartMs" | "clippedEndMs">,
  heatProfile: MonitorTimelineHeatProfile | null
): number | null {
  if (heatProfile && Array.isArray(heatProfile.buckets) && heatProfile.buckets.length > 0) {
    const stepSec = Math.max(1, heatProfile.bucketStepSec || 300);
    const stepMs = stepSec * 1000;
    const stepMin = stepSec / 60;
    const cStartMs = seg.clippedStartMs;
    const cEndMs = Math.max(cStartMs + 1, seg.clippedEndMs);
    let maxWpm: number | null = null;
    for (const b of heatProfile.buckets) {
      if (!Array.isArray(b) || b.length < 2) {
        continue;
      }
      const bStart = Number(b[0]) * 1000;
      const bEnd = bStart + stepMs;
      if (Math.min(cEndMs, bEnd) <= Math.max(cStartMs, bStart)) {
        continue;
      }
      const wt = Number(b[1]);
      if (Number.isFinite(wt) && wt >= 0) {
        const wpm = wt / stepMin;
        if (maxWpm === null || wpm > maxWpm) {
          maxWpm = wpm;
        }
      }
    }
    if (maxWpm !== null) {
      return maxWpm;
    }
  }
  const avgWpm = seg.consumption?.weightedTokensPerMin;
  if (typeof avgWpm === "number" && Number.isFinite(avgWpm) && avgWpm >= 0) {
    return avgWpm;
  }
  return null;
}

function renderShortCompletedBadgeSvg(opts: {
  cx: number;
  yMid: number;
  uid: string;
  rateWpm: number | null;
  p95Wpm: number;
  floorVal?: number;
  isUnread: boolean;
}): string {
  const { cx, yMid, uid, rateWpm, p95Wpm, floorVal, isUnread } = opts;
  const fillInfo = computeShortBadgeRateFill(rateWpm, p95Wpm, floorVal);
  const peakBright = "color-mix(in srgb,var(--c) 44%,var(--tl-peak-target))";
  const peakGlow = "color-mix(in srgb,var(--c) 32%,var(--tl-peak-target))";
  const rOuter = 6.2;
  const rInner = 5.55;
  const innerDia = rInner * 2;
  const innerBot = yMid + rInner;
  const checkPath = `M ${(cx - 2.6).toFixed(1)} ${(yMid + 0.2).toFixed(1)} L ${(cx - 0.6).toFixed(1)} ${(yMid + 2.2).toFixed(1)} L ${(cx + 2.9).toFixed(1)} ${(yMid - 2.1).toFixed(1)}`;
  const unreadCircle = isUnread
    ? `<circle cx="${(cx + 4.4).toFixed(1)}" cy="${(yMid - 4.4).toFixed(1)}" r="3.1" fill="var(--blue)" stroke="var(--paper)" stroke-width="1.5"/>`
    : "";

  if (fillInfo.kind === "unknown") {
    return (
      `<g class="tl-end-badge tl-short-rate-badge" data-badge-rate="unknown" data-fill-frac="0">` +
      `<circle cx="${cx.toFixed(1)}" cy="${yMid.toFixed(1)}" r="${rOuter}" fill="var(--paper)" stroke="var(--c)" stroke-width="1.35" stroke-dasharray="2.4 1.7"/>` +
      `<path class="tl-end-check" d="${checkPath}" fill="none" stroke="var(--c)" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>` +
      `${unreadCircle}</g>`
    );
  }

  if (fillInfo.kind === "zero") {
    return (
      `<g class="tl-end-badge tl-short-rate-badge" data-badge-rate="zero" data-fill-frac="0">` +
      `<circle cx="${cx.toFixed(1)}" cy="${yMid.toFixed(1)}" r="${rOuter}" fill="var(--paper)" stroke="var(--c)" stroke-width="1.35"/>` +
      `<line class="tl-end-zero-floor" x1="${(cx - 2.6).toFixed(1)}" y1="${(yMid + 4.1).toFixed(1)}" x2="${(cx + 2.6).toFixed(1)}" y2="${(yMid + 4.1).toFixed(1)}" stroke="var(--c)" stroke-opacity="0.58" stroke-width="1.05" stroke-linecap="round"/>` +
      `<path class="tl-end-check" d="${checkPath}" fill="none" stroke="var(--c)" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>` +
      `${unreadCircle}</g>`
    );
  }

  const clipId = `${uid}_shortbadge`;
  const fillH = fillInfo.isOver
    ? innerDia
    : Math.max(1.4, Math.min(innerDia, fillInfo.fillFrac * innerDia));
  const fillY = innerBot - fillH;

  if (fillInfo.isOver) {
    return (
      `<g class="tl-end-badge tl-short-rate-badge is-overcap" data-badge-rate="overcap" data-fill-frac="1">` +
      `<clipPath id="${clipId}"><circle cx="${cx.toFixed(1)}" cy="${yMid.toFixed(1)}" r="${rInner.toFixed(2)}"/></clipPath>` +
      `<circle class="tl-end-overcap-ring" cx="${cx.toFixed(1)}" cy="${yMid.toFixed(1)}" r="7.6" fill="${peakGlow}" fill-opacity="0.34" stroke="${peakBright}" stroke-width="1.1"/>` +
      `<circle cx="${cx.toFixed(1)}" cy="${yMid.toFixed(1)}" r="${rOuter}" fill="var(--paper)" stroke="${peakBright}" stroke-width="1.45"/>` +
      `<g clip-path="url(#${clipId})">` +
      `<rect class="tl-end-rate-fill" x="${(cx - rOuter).toFixed(1)}" y="${(yMid - rOuter).toFixed(1)}" width="${(rOuter * 2).toFixed(1)}" height="${(rOuter * 2).toFixed(1)}" fill="url(#${uid}_peakgrad)"/>` +
      `</g>` +
      `<path class="tl-end-check-halo" d="${checkPath}" fill="none" stroke="var(--paper)" stroke-opacity="0.9" stroke-width="3.1" stroke-linecap="round" stroke-linejoin="round"/>` +
      `<path class="tl-end-check" d="${checkPath}" fill="none" stroke="var(--fg)" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>` +
      `${unreadCircle}</g>`
    );
  }

  const meniscus =
    fillInfo.fillFrac < 0.98
      ? `<line class="tl-end-rate-level" x1="${(cx - rOuter).toFixed(1)}" y1="${fillY.toFixed(1)}" x2="${(cx + rOuter).toFixed(1)}" y2="${fillY.toFixed(1)}" stroke="var(--c)" stroke-opacity="0.88" stroke-width="0.95"/>`
      : "";
  return (
    `<g class="tl-end-badge tl-short-rate-badge" data-badge-rate="rate" data-fill-frac="${fillInfo.fillFrac.toFixed(4)}">` +
    `<clipPath id="${clipId}"><circle cx="${cx.toFixed(1)}" cy="${yMid.toFixed(1)}" r="${rInner.toFixed(2)}"/></clipPath>` +
    `<circle cx="${cx.toFixed(1)}" cy="${yMid.toFixed(1)}" r="${rOuter}" fill="var(--paper)" stroke="var(--c)" stroke-width="1.35"/>` +
    `<g clip-path="url(#${clipId})">` +
    `<rect class="tl-end-rate-fill" x="${(cx - rOuter).toFixed(1)}" y="${fillY.toFixed(1)}" width="${(rOuter * 2).toFixed(1)}" height="${fillH.toFixed(1)}" fill="color-mix(in srgb,var(--c) 46%,var(--paper))"/>` +
    `${meniscus}` +
    `</g>` +
    `<path class="tl-end-check-halo" d="${checkPath}" fill="none" stroke="var(--paper)" stroke-opacity="0.86" stroke-width="3.0" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<path class="tl-end-check" d="${checkPath}" fill="none" stroke="var(--c)" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>` +
    `${unreadCircle}</g>`
  );
}

export function renderTimelineSegmentGraphicSvg(opts: {
  style: Exclude<TimelineStyleMode, "color">;
  seg: MonitorTimelineRoundSegment;
  isConvRow: boolean;
  heatProfile: MonitorTimelineHeatProfile | null;
  p95Wpm: number;
  unit?: TimelineUnitMode;
  p95Quota?: number;
  spanW: number;
  renderedWidthPx?: number;
  uid: string;
}): string {
  const { style, seg, isConvRow, heatProfile, p95Wpm, uid } = opts;
  const unit: TimelineUnitMode = normalizeTimelineUnitMode(opts.unit);
  const p95Quota =
    typeof opts.p95Quota === "number" && Number.isFinite(opts.p95Quota) && opts.p95Quota > 0
      ? opts.p95Quota
      : TIMELINE_P95_FLOOR_QUOTA_PCT_HR;
  const hasBucketsPre = Boolean(
    heatProfile && Array.isArray(heatProfile.buckets) && heatProfile.buckets.length > 0
  );
  const canUseQuota =
    unit === "quota_pct_hr" &&
    (hasBucketsPre
      ? Boolean(
          (typeof heatProfile?.quotaPctPer1mWt === "number" && heatProfile.quotaPctPer1mWt > 0) ||
            (heatProfile?.quotaCalibrationUnit === "usd" &&
              typeof heatProfile?.quotaKPerUnit === "number" &&
              heatProfile.quotaKPerUnit > 0)
        )
      : typeof seg.consumption?.quotaPctPerHour === "number" &&
        Number.isFinite(seg.consumption.quotaPctPerHour) &&
        seg.consumption.quotaPctPerHour > 0);
  const effP95 = canUseQuota ? p95Quota : p95Wpm;
  const effFloor = canUseQuota ? TIMELINE_P95_FLOOR_QUOTA_PCT_HR : TIMELINE_P95_FLOOR_WPM;
  const resolveShortRateVal = (): number | null => {
    if (canUseQuota) {
      if (hasBucketsPre && heatProfile) {
        const stepSec = Math.max(1, heatProfile.bucketStepSec || 300);
        const stepMs = stepSec * 1000;
        const cStart = seg.clippedStartMs;
        const cEnd = Math.max(cStart + 1, seg.clippedEndMs);
        let maxQ: number | null = null;
        for (const b of heatProfile.buckets) {
          if (!Array.isArray(b) || b.length < 2) continue;
          const bStart = Number(b[0]) * 1000;
          if (Math.min(cEnd, bStart + stepMs) <= Math.max(cStart, bStart)) continue;
          const q = convertBucketToQuotaPctPerHour(
            Number(b[1]) || 0,
            typeof b[2] === "number" ? b[2] : null,
            stepSec,
            heatProfile
          );
          if (q !== null && (maxQ === null || q > maxQ)) maxQ = q;
        }
        if (maxQ !== null) return maxQ;
      }
      return seg.consumption?.quotaPctPerHour ?? null;
    }
    return resolveSegmentEffectiveRateWpm(seg, heatProfile);
  };
  const H = 28;
  const yMid = 14.0;
  const badgeY = style === "waveform" ? 14.0 : 16.5;
  const peakBright = "color-mix(in srgb,var(--c) 44%,var(--tl-peak-target))";
  const peakGlow = "color-mix(in srgb,var(--c) 32%,var(--tl-peak-target))";
  const capTint = "color-mix(in srgb,var(--c) var(--tl-cap-tint-pct),var(--paper))";
  const defs = `<defs><pattern id="${uid}_hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(40)"><line x1="0" y1="0" x2="0" y2="6" stroke="var(--c)" stroke-opacity="0.34" stroke-width="1.7"/></pattern><pattern id="${uid}_overdue_hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)"><line x1="0" y1="0" x2="0" y2="6" stroke="var(--amber)" stroke-opacity="0.82" stroke-width="1.8"/></pattern><linearGradient id="${uid}_grad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" style="stop-color:var(--c);stop-opacity:0.92"/><stop offset="100%" style="stop-color:var(--c);stop-opacity:0.36"/></linearGradient><linearGradient id="${uid}_peakgrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" style="stop-color:${peakBright};stop-opacity:1"/><stop offset="38%" style="stop-color:var(--c);stop-opacity:0.96"/><stop offset="100%" style="stop-color:var(--c);stop-opacity:0.48"/></linearGradient></defs>`;

  const effRenderedW =
    typeof opts.renderedWidthPx === "number" && Number.isFinite(opts.renderedWidthPx)
      ? opts.renderedWidthPx
      : seg.isEndpoint
      ? 0
      : opts.spanW;
  const useShortCompletedBadge =
    !isConvRow &&
    seg.visualKind === "completed" &&
    isShortTimelineSegment(effRenderedW, seg.isEndpoint);

  if (seg.isEndpoint) {
    const ovRing = seg.isOverdue
      ? `<circle class="tl-bar-overdue is-endpoint" cx="10" cy="${badgeY.toFixed(1)}" r="8" fill="url(#${uid}_overdue_hatch)" stroke="var(--amber)" stroke-width="1.2"/>`
      : "";
    const badgeSvg = useShortCompletedBadge
      ? renderShortCompletedBadgeSvg({
          cx: 10,
          yMid: badgeY,
          uid,
          rateWpm: resolveShortRateVal(),
          p95Wpm: effP95,
          floorVal: effFloor,
          isUnread: Boolean(seg.isUnread),
        })
      : renderGraphicEndBadgeSvg(10, badgeY, seg, isConvRow);
    return `<svg class="tl-seg-svg" width="20" height="${H}" viewBox="0 0 20 ${H}" overflow="visible" aria-hidden="true">${defs}${ovRing}${badgeSvg}</svg>`;
  }

  const spanW = Math.max(8, opts.spanW);
  const clippedMark = seg.clippedLeft
    ? `<path d="M 3.5 ${(badgeY - 5).toFixed(1)} L 1.5 ${(badgeY + 5).toFixed(1)} M 6.5 ${(badgeY - 5).toFixed(1)} L 4.5 ${(badgeY + 5).toFixed(1)}" stroke="var(--paper)" stroke-width="1.1" opacity="0.88" pointer-events="none"/>`
    : "";

  if (useShortCompletedBadge) {
    const rateWpm = resolveShortRateVal();
    const stemW = Math.max(0, spanW - 6.0);
    const stemY = badgeY - 1.5;
    const stemSvg =
      stemW > 0.5
        ? `<rect class="tl-short-stem" x="0" y="${stemY.toFixed(1)}" width="${stemW.toFixed(1)}" height="3" rx="1.5" fill="var(--c)" fill-opacity="0.32"/>`
        : "";
    const ovStartShort = Math.max(0, Math.min(1, seg.overdueStartFrac ?? 0));
    const ovXShort = ovStartShort * spanW;
    const ovWShort = Math.max(2, spanW - ovXShort);
    const ovShortSvg = seg.isOverdue
      ? renderOverdueOverlaySvg(
          ovXShort,
          badgeY - 3.5,
          ovWShort,
          7,
          ovStartShort <= 0.001 ? 3.5 : 0,
          3.5,
          uid,
          0.5
        )
      : "";
    const shortBadge = renderShortCompletedBadgeSvg({
      cx: spanW,
      yMid: badgeY,
      uid,
      rateWpm,
      p95Wpm: effP95,
      floorVal: effFloor,
      isUnread: Boolean(seg.isUnread),
    });
    return `<svg class="tl-seg-svg is-short-badge-rate" data-short-badge="1" width="${spanW.toFixed(1)}" height="${H}" viewBox="0 0 ${spanW.toFixed(1)} ${H}" overflow="visible" aria-hidden="true">${defs}${stemSvg}${ovShortSvg}${clippedMark}${shortBadge}</svg>`;
  }

  const endBadge = renderGraphicEndBadgeSvg(spanW, badgeY, seg, isConvRow);

  if (seg.visualKind === "queued") {
    const capH = 12;
    const capY = badgeY - capH / 2;
    return `<svg class="tl-seg-svg" width="${spanW.toFixed(1)}" height="${H}" viewBox="0 0 ${spanW.toFixed(1)} ${H}" overflow="visible" aria-hidden="true">${defs}<rect x="0" y="${capY.toFixed(1)}" width="${spanW.toFixed(1)}" height="${capH}" rx="4.8" fill="url(#${uid}_hatch)" stroke="var(--c)" stroke-opacity="0.72" stroke-width="1.1" stroke-dasharray="3.5 2.5"/>${clippedMark}${endBadge}</svg>`;
  }

  const ovStart = Math.max(0, Math.min(1, seg.overdueStartFrac ?? 0));
  const ovX = ovStart * spanW;
  const ovW = Math.max(2, spanW - ovX);

  const hasBuckets = Boolean(
    heatProfile && Array.isArray(heatProfile.buckets) && heatProfile.buckets.length > 0
  );
  if (!hasBuckets) {
    const avgWpm = seg.consumption?.weightedTokensPerMin;
    const hasAvg = typeof avgWpm === "number" && Number.isFinite(avgWpm) && avgWpm > 0;
    const isConfirmedZero =
      !hasAvg &&
      (seg.consumption?.level === 0 ||
        seg.consumption?.observationQuality === "no_usage" ||
        (typeof avgWpm === "number" &&
          Number.isFinite(avgWpm) &&
          avgWpm === 0 &&
          seg.consumption?.quality !== "unknown"));
    if (isConfirmedZero) {
      if (style === "waveform") {
        const spineH = 3.2;
        const spineY = yMid - spineH / 2;
        const ovSvg = seg.isOverdue
          ? renderOverdueOverlaySvg(ovX, yMid - 4, ovW, 8, ovStart <= 0.001 ? 4 : 0, 4, uid)
          : "";
        return `<svg class="tl-seg-svg" data-bar-rate="zero" width="${spanW.toFixed(1)}" height="${H}" viewBox="0 0 ${spanW.toFixed(1)} ${H}" overflow="visible" aria-hidden="true">${defs}<rect class="tl-zero-spine" x="0" y="${spineY.toFixed(1)}" width="${spanW.toFixed(1)}" height="${spineH}" rx="1.6" fill="color-mix(in srgb,var(--c) 18%,var(--paper))" stroke="var(--c)" stroke-opacity="0.62" stroke-width="1"/>${ovSvg}${clippedMark}${endBadge}</svg>`;
      }
      const capH = 15;
      const capY = 9;
      const floorY = capY + capH - 1.5;
      const ovSvg = seg.isOverdue
        ? renderOverdueOverlaySvg(ovX, capY, ovW, capH, ovStart <= 0.001 ? 5.5 : 0, 5.5, uid)
        : "";
      return `<svg class="tl-seg-svg" data-bar-rate="zero" width="${spanW.toFixed(1)}" height="${H}" viewBox="0 0 ${spanW.toFixed(1)} ${H}" overflow="visible" aria-hidden="true">${defs}<rect class="tl-zero-capsule" x="0" y="${capY}" width="${spanW.toFixed(1)}" height="${capH}" rx="5.5" fill="color-mix(in srgb,var(--c) 6%,var(--paper))" stroke="var(--c)" stroke-opacity="0.58" stroke-width="1.1"/><line class="tl-zero-floor" x1="3" y1="${floorY.toFixed(1)}" x2="${Math.max(3, spanW - 3).toFixed(1)}" y2="${floorY.toFixed(1)}" stroke="var(--c)" stroke-opacity="0.72" stroke-width="1.3" stroke-linecap="round"/>${ovSvg}${clippedMark}${endBadge}</svg>`;
    }
    if (!hasAvg) {
      if (style === "waveform") {
        const capH = 8;
        const capY = yMid - capH / 2;
        const ovSvg = seg.isOverdue
          ? renderOverdueOverlaySvg(ovX, capY, ovW, capH, ovStart <= 0.001 ? 4 : 0, 4, uid)
          : "";
        return `<svg class="tl-seg-svg" data-bar-rate="unknown" width="${spanW.toFixed(1)}" height="${H}" viewBox="0 0 ${spanW.toFixed(1)} ${H}" overflow="visible" aria-hidden="true">${defs}<rect x="0" y="${capY.toFixed(1)}" width="${spanW.toFixed(1)}" height="${capH}" rx="4" fill="transparent" stroke="var(--c)" stroke-opacity="0.68" stroke-width="1.1" stroke-dasharray="3.5 2.5"/>${ovSvg}${clippedMark}${endBadge}</svg>`;
      }
      const capH = 15;
      const capY = 9;
      const ovSvg = seg.isOverdue
        ? renderOverdueOverlaySvg(ovX, capY, ovW, capH, ovStart <= 0.001 ? 5.5 : 0, 5.5, uid)
        : "";
      return `<svg class="tl-seg-svg" data-bar-rate="unknown" width="${spanW.toFixed(1)}" height="${H}" viewBox="0 0 ${spanW.toFixed(1)} ${H}" overflow="visible" aria-hidden="true">${defs}<rect x="0" y="${capY}" width="${spanW.toFixed(1)}" height="${capH}" rx="5.5" fill="transparent" stroke="var(--c)" stroke-opacity="0.68" stroke-width="1.1" stroke-dasharray="3.5 2.5"/>${ovSvg}${clippedMark}${endBadge}</svg>`;
    }

    const avgMetric = canUseQuota ? seg.consumption!.quotaPctPerHour! : avgWpm!;
    if (style === "waveform") {
      const mapped = mapTimelineRateSqrt(avgMetric, effP95, 13.5, 8.5, 5.0, effFloor);
      const symH = Math.max(5.0, Math.min(24.0, mapped.h));
      const sy = yMid - symH / 2;
      const rx = symH / 2;
      const strokeCol = mapped.isOver ? peakBright : "var(--c)";
      const ovSvg = seg.isOverdue
        ? renderOverdueOverlaySvg(ovX, sy, ovW, symH, ovStart <= 0.001 ? rx : 0, rx, uid)
        : "";
      return `<svg class="tl-seg-svg" width="${spanW.toFixed(1)}" height="${H}" viewBox="0 0 ${spanW.toFixed(1)} ${H}" overflow="visible" aria-hidden="true">${defs}<rect x="0" y="${sy.toFixed(1)}" width="${spanW.toFixed(1)}" height="${symH.toFixed(1)}" rx="${rx.toFixed(1)}" fill="color-mix(in srgb,var(--c) 24%,var(--paper))" stroke="${strokeCol}" stroke-opacity="${mapped.isOver ? "0.95" : "0.68"}" stroke-width="1.1" stroke-dasharray="4 2.5"/><rect x="0" y="${sy.toFixed(1)}" width="${spanW.toFixed(1)}" height="${symH.toFixed(1)}" rx="${rx.toFixed(1)}" fill="url(#${uid}_hatch)" pointer-events="none"/>${ovSvg}${clippedMark}${endBadge}</svg>`;
    }

    const capH = 15;
    const capY = 9;
    const mapped = mapTimelineRateSqrt(avgMetric, effP95, capH, 0, 2.5, effFloor);
    const fillH = Math.min(capH, Math.max(2.5, Math.sqrt(Math.min(1, mapped.ratio)) * capH));
    const fillY = capY + capH - fillH;
    const topLineCol = mapped.isOver ? peakBright : "var(--c)";
    const ovSvg = seg.isOverdue
      ? renderOverdueOverlaySvg(ovX, capY, ovW, capH, ovStart <= 0.001 ? 5.5 : 0, 5.5, uid)
      : "";
    return `<svg class="tl-seg-svg" width="${spanW.toFixed(1)}" height="${H}" viewBox="0 0 ${spanW.toFixed(1)} ${H}" overflow="visible" aria-hidden="true">${defs}<clipPath id="${uid}_clip"><rect x="0" y="${capY}" width="${spanW.toFixed(1)}" height="${capH}" rx="5.5"/></clipPath><rect x="0" y="${capY}" width="${spanW.toFixed(1)}" height="${capH}" rx="5.5" fill="${capTint}" stroke="var(--c)" stroke-opacity="0.48" stroke-width="1" stroke-dasharray="3.5 2.2"/><g clip-path="url(#${uid}_clip)"><rect x="0" y="${fillY.toFixed(1)}" width="${spanW.toFixed(1)}" height="${fillH.toFixed(1)}" fill="color-mix(in srgb,var(--c) 34%,var(--paper))"/><rect x="0" y="${fillY.toFixed(1)}" width="${spanW.toFixed(1)}" height="${fillH.toFixed(1)}" fill="url(#${uid}_hatch)" pointer-events="none"/><line x1="0" y1="${fillY.toFixed(1)}" x2="${spanW.toFixed(1)}" y2="${fillY.toFixed(1)}" stroke="${topLineCol}" stroke-opacity="${mapped.isOver ? "1" : "0.88"}" stroke-width="${mapped.isOver ? "1.6" : "1.25"}" stroke-dasharray="4 2.5"/>${ovSvg}</g>${clippedMark}${endBadge}</svg>`;
  }

  const hp = heatProfile!;
  const stepSec = Math.max(1, hp.bucketStepSec || 300);
  const stepMs = stepSec * 1000;
  const stepMin = stepSec / 60;
  const cStartMs = seg.clippedStartMs;
  const cEndMs = Math.max(cStartMs + 1, seg.clippedEndMs);
  const spanMs = Math.max(1, cEndMs - cStartMs);
  const visBuckets: Array<{
    idx: number;
    x0: number;
    x1: number;
    w: number;
    wpm: number;
    startMs: number;
    endMs: number;
  }> = [];
  for (let i = 0; i < hp.buckets.length; i++) {
    const b = hp.buckets[i];
    if (!Array.isArray(b) || b.length < 2) {
      continue;
    }
    const bStart = Number(b[0]) * 1000;
    const bEnd = bStart + stepMs;
    const clip0 = Math.max(cStartMs, bStart);
    const clip1 = Math.min(cEndMs, bEnd);
    if (clip1 <= clip0) {
      continue;
    }
    const wt = Number(b[1]) || 0;
    if (wt <= 0) {
      continue;
    }
    const x0 = ((clip0 - cStartMs) / spanMs) * spanW;
    const x1 = ((clip1 - cStartMs) / spanMs) * spanW;
    const bMetric = canUseQuota
      ? convertBucketToQuotaPctPerHour(
          wt,
          typeof b[2] === "number" ? b[2] : null,
          stepSec,
          hp
        ) ?? wt / stepMin
      : wt / stepMin;
    visBuckets.push({
      idx: i,
      x0,
      x1,
      w: Math.max(0.5, x1 - x0),
      wpm: bMetric,
      startMs: bStart,
      endMs: bEnd,
    });
  }

  if (style === "waveform") {
    const baseH = 14.0;
    const maxExtra = 10.0;
    const spineH = 3.2;
    let body = `<rect x="0" y="${(yMid - spineH / 2).toFixed(1)}" width="${spanW.toFixed(1)}" height="${spineH}" rx="1.6" fill="var(--c)" fill-opacity="0.22"/>`;
    for (const b of visBuckets) {
      const gap = b.w > 5.5 ? 1.8 : 0.4;
      const bw = Math.max(2.6, b.w - gap);
      const bx = b.x0 + gap / 2;
      const mapped = mapTimelineRateSqrt(b.wpm, effP95, baseH, maxExtra, 3.8, effFloor);
      const bh = Math.max(3.8, mapped.h);
      const by = yMid - bh / 2;
      const rx = Math.min(bw / 2, bh / 2, 4.5);
      if (mapped.isOver) {
        body += `<rect x="${(bx - 0.8).toFixed(1)}" y="${(by - 0.8).toFixed(1)}" width="${(bw + 1.6).toFixed(1)}" height="${(bh + 1.6).toFixed(1)}" rx="${(rx + 0.8).toFixed(1)}" fill="${peakGlow}" fill-opacity="0.34" pointer-events="none"/>`;
        body += `<rect class="tl-svg-bucket" data-bucket-idx="${b.idx}" x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="${rx.toFixed(1)}" fill="url(#${uid}_peakgrad)" stroke="${peakBright}" stroke-width="0.95"/>`;
      } else {
        const op = (0.68 + 0.28 * Math.min(1, Math.sqrt(mapped.ratio))).toFixed(2);
        body += `<rect class="tl-svg-bucket" data-bucket-idx="${b.idx}" x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="${rx.toFixed(1)}" fill="var(--c)" fill-opacity="${op}"/>`;
      }
    }
    const ovSvg = seg.isOverdue
      ? renderOverdueOverlaySvg(ovX, yMid - 5, ovW, 10, ovStart <= 0.001 ? 4 : 0, 4, uid)
      : "";
    return `<svg class="tl-seg-svg" width="${spanW.toFixed(1)}" height="${H}" viewBox="0 0 ${spanW.toFixed(1)} ${H}" overflow="visible" aria-hidden="true">${defs}${body}${ovSvg}${clippedMark}${endBadge}</svg>`;
  }

  const capH = 15.0;
  const capY = 9.0;
  const capBot = capY + capH;
  const maxExtra = 7.0;

  if (style === "wave") {
    const pts: Array<{ x: number; y: number }> = [];
    const firstStep = Math.floor(cStartMs / stepMs) * stepMs;
    const lastStep = Math.ceil(cEndMs / stepMs) * stepMs;
    const findBucket = (s0: number, s1: number) => {
      for (const b of visBuckets) {
        const c = (b.startMs + b.endMs) / 2;
        if (c >= s0 - 100 && c <= s1 + 100) {
          return b;
        }
      }
      return null;
    };
    const firstB = visBuckets[0];
    const startH =
      firstB && firstB.startMs <= cStartMs + stepMs * 0.25
        ? mapTimelineRateSqrt(firstB.wpm, effP95, capH - 1.0, maxExtra, 1.4, effFloor).h
        : 1.4;
    pts.push({ x: 0, y: capBot - startH });
    for (let st = firstStep; st < lastStep; st += stepMs) {
      const b0 = Math.max(cStartMs, st);
      const b1 = Math.min(cEndMs, st + stepMs);
      if (b1 - b0 < stepMs * 0.05) {
        continue;
      }
      const midMs = (b0 + b1) / 2;
      const match = findBucket(b0, b1);
      const mapped = match
        ? mapTimelineRateSqrt(match.wpm, effP95, capH - 1.0, maxExtra, 1.4, effFloor)
        : { h: 1.4, isOver: false, ratio: 0 };
      const px = ((midMs - cStartMs) / spanMs) * spanW;
      if (px > 0.5 && px < spanW - 0.5) {
        pts.push({ x: px, y: capBot - mapped.h });
      }
    }
    const lastB = visBuckets[visBuckets.length - 1];
    const endH =
      lastB && lastB.endMs >= cEndMs - stepMs * 0.25
        ? mapTimelineRateSqrt(lastB.wpm, effP95, capH - 1.0, maxExtra, 1.4, effFloor).h
        : 1.4;
    pts.push({ x: spanW, y: capBot - endH });

    const { topD, areaD } = buildSmoothWavePath(pts, capBot);
    const hits = visBuckets
      .map(
        (b) =>
          `<rect class="tl-svg-bucket" data-bucket-idx="${b.idx}" x="${b.x0.toFixed(1)}" y="2" width="${Math.max(4, b.w).toFixed(1)}" height="${H - 4}" fill="transparent"/>`
      )
      .join("");
    const ovSvg = seg.isOverdue
      ? renderOverdueOverlaySvg(ovX, capY, ovW, capH, ovStart <= 0.001 ? 5.5 : 0, 5.5, uid)
      : "";
    return `<svg class="tl-seg-svg" width="${spanW.toFixed(1)}" height="${H}" viewBox="0 0 ${spanW.toFixed(1)} ${H}" overflow="visible" aria-hidden="true">${defs}<clipPath id="${uid}_capclip"><rect x="0" y="${capY}" width="${spanW.toFixed(1)}" height="${capH}" rx="5.5"/></clipPath><clipPath id="${uid}_topclip"><rect x="0" y="0" width="${spanW.toFixed(1)}" height="${capY}"/></clipPath><rect x="0" y="${capY}" width="${spanW.toFixed(1)}" height="${capH}" rx="5.5" fill="${capTint}"/><g clip-path="url(#${uid}_capclip)"><path d="${areaD}" fill="url(#${uid}_grad)"/><path d="${topD}" fill="none" stroke="var(--c)" stroke-width="1.4" stroke-linecap="round"/>${ovSvg}</g><rect x="0" y="${capY}" width="${spanW.toFixed(1)}" height="${capH}" rx="5.5" fill="none" stroke="var(--c)" stroke-opacity="0.46" stroke-width="1"/><g clip-path="url(#${uid}_topclip)"><path d="${areaD}" fill="url(#${uid}_peakgrad)" fill-opacity="0.96"/><path d="${topD}" fill="none" stroke="${peakBright}" stroke-width="1.6" stroke-linecap="round"/></g>${hits}${clippedMark}${endBadge}</svg>`;
  }

  // Scheme C: Rounded Capsule + Rounded-Top Micro-Bars ("bars")
  let innerBars = "";
  let outerCrowns = "";
  for (const b of visBuckets) {
    const gap = b.w > 5.5 ? 1.8 : 0.4;
    const bw = Math.max(2.6, b.w - gap);
    const bx = b.x0 + gap / 2;
    const mapped = mapTimelineRateSqrt(b.wpm, effP95, capH - 1.2, maxExtra, 2.5, effFloor);
    const bh = Math.max(2.5, mapped.h);
    const by = capBot - bh;
    const rx = Math.min(bw / 2, 2.8);
    if (mapped.isOver) {
      const innerTop = Math.max(capY, by);
      innerBars += `<path class="tl-svg-bucket" data-bucket-idx="${b.idx}" d="${buildTopRoundedBarPath(bx, innerTop, bw, capBot - innerTop, rx)}" fill="url(#${uid}_peakgrad)"/>`;
      if (by < capY) {
        outerCrowns += `<path class="tl-svg-bucket" data-bucket-idx="${b.idx}" d="${buildTopRoundedBarPath(bx, by, bw, capY - by + 1.2, rx)}" fill="${peakBright}" stroke="var(--c)" stroke-opacity="0.55" stroke-width="0.65"/>`;
      }
    } else {
      innerBars += `<path class="tl-svg-bucket" data-bucket-idx="${b.idx}" d="${buildTopRoundedBarPath(bx, by, bw, bh, rx)}" fill="url(#${uid}_grad)"/>`;
    }
  }
  const ovSvg = seg.isOverdue
    ? renderOverdueOverlaySvg(ovX, capY, ovW, capH, ovStart <= 0.001 ? 5.5 : 0, 5.5, uid)
    : "";
  return `<svg class="tl-seg-svg" width="${spanW.toFixed(1)}" height="${H}" viewBox="0 0 ${spanW.toFixed(1)} ${H}" overflow="visible" aria-hidden="true">${defs}<clipPath id="${uid}_capclip"><rect x="0" y="${capY}" width="${spanW.toFixed(1)}" height="${capH}" rx="5.5"/></clipPath><rect x="0" y="${capY}" width="${spanW.toFixed(1)}" height="${capH}" rx="5.5" fill="${capTint}"/><g clip-path="url(#${uid}_capclip)">${innerBars}${ovSvg}</g><rect x="0" y="${capY}" width="${spanW.toFixed(1)}" height="${capH}" rx="5.5" fill="none" stroke="var(--c)" stroke-opacity="0.46" stroke-width="1" pointer-events="none"/>${outerCrowns}${clippedMark}${endBadge}</svg>`;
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

export interface MonitorLayoutMetrics {
  innerWidth: number;
  clientWidth: number;
  scrollWidth: number;
  rootScrollWidth: number;
  overflowX: boolean;
}

export interface MonitorDomInspection {
  scrollTop: number;
  activeTaskId: string | null;
  activeTag: string | null;
  finishedExpanded: boolean;
  compact: boolean;
  collapsedTaskIds: string[];
  rowTokens: Record<string, number>;
  visibleTaskIds: string[];
  runningAnimationCount: number;
  rightEdgeClipped: boolean;
  maxRightEdge: number;
  innerWidth: number;
  clientWidth: number;
  scrollWidth: number;
  clientHeight: number;
  scrollHeight: number;
  overflowX: boolean;
  eventTimeVisibleCount: number;
  bodyClass: string;
  backgroundColor: string;
  foregroundColor: string;
}

export type MonitorWebviewTestAction =
  | { action: "scroll"; scrollTop: number }
  | { action: "focusTask"; taskId: string }
  | {
      action: "keydown";
      key:
        | "ArrowDown"
        | "ArrowUp"
        | "ArrowLeft"
        | "ArrowRight"
        | "Enter"
        | " ";
    }
  | { action: "toggleCompact"; compact?: boolean }
  | { action: "toggleFinished"; expanded?: boolean }
  | { action: "toggleNode"; taskId: string; expanded?: boolean };

export interface MonitorWebviewRowPayload {
  taskId: string;
  section: "attention" | "active" | "finished";
  cardId: string | null;
  cardName: string;
  nickname: string;
  cli?: string;
  cliLabel: string;
  role?: string;
  model: string;
  title: string;
  status: TaskStatus;
  iconKey: MonitorIconKey;
  statusLabel: string;
  statusBadge?: StatusBadgeSpec;
  isUserOwned?: boolean;
  isUnread: boolean;
  elapsedText: string;
  lastEventText: string;
  parentHintTitle: string | null;
  tooltip: string;
  partialPermissionDenied?: boolean;
  permissionWarning?: string | null;
  usage?: MonitorTaskUsageDisplay | null;
  policyDeniedDeepLink?: SettingsDeepLink | null;
  etaSummaryText?: string | null;
  isOverdue?: boolean;
  overrunText?: string | null;
  suspectedStall?: boolean;
  deadlineAt?: string | null;
  extensionsCount?: number;
  inboxUnackedCount?: number;
  inboxDeliveredCount?: number;
  inboxTotalCount?: number;
  inboxLastDeliveredAt?: string | null;
  inboxLastDeliveredTimeText?: string | null;
  inboxHoverText?: string;
  canSendMessage?: boolean;
  children?: MonitorWebviewRowPayload[];
}

export interface MonitorWebviewGroupPayload {
  groupKey: string;
  cardId: string | null;
  cardName: string;
  totalCount: number;
  roots: MonitorWebviewRowPayload[];
}

export interface MonitorWebviewTreeNodePayload {
  kind: "conversation" | "task" | "finished_summary";
  nodeKey: string;
  taskId?: string;
  sessionKey?: string | null;
  section?: "attention" | "active" | "finished";
  cardId: string | null;
  cardName: string;
  nickname: string;
  cli?: string;
  cliLabel: string;
  role?: string;
  model: string;
  title: string;
  status: string;
  iconKey: string;
  statusLabel: string;
  statusBadge?: StatusBadgeSpec;
  statusTone?: string;
  isClosed?: boolean;
  isUnread: boolean;
  hasMainUnseenReply?: boolean;
  showBubbledUnreadDot: boolean;
  isExpanded: boolean;
  hasChildren: boolean;
  descendantCountsPart?: string;
  descendantChipText?: string;
  descendantHasAttention?: boolean;
  elapsedText: string;
  lastEventText: string;
  parentHintTitle: string | null;
  sourceParentTitle?: string | null;
  isCardDirectRoot?: boolean;
  tooltip: string;
  partialPermissionDenied?: boolean;
  permissionWarning?: string | null;
  usage?: MonitorTaskUsageDisplay | null;
  policyDeniedDeepLink?: SettingsDeepLink | null;
  etaSummaryText?: string | null;
  isOverdue?: boolean;
  overrunText?: string | null;
  suspectedStall?: boolean;
  deadlineAt?: string | null;
  extensionsCount?: number;
  inboxUnackedCount?: number;
  inboxDeliveredCount?: number;
  inboxTotalCount?: number;
  inboxLastDeliveredAt?: string | null;
  inboxLastDeliveredTimeText?: string | null;
  inboxHoverText?: string;
  canSendMessage?: boolean;
  canSendUnified?: boolean;
  hasExecutingRound?: boolean;
  executingRoundId?: string | null;
  workId?: string;
  roundBadgeText?: string | null;
  queuedRoundCount?: number;
  workInferred?: boolean;
  lineageTags?: string[];
  waitingChildLabel?: string | null;
  nativeParallelHidden?: boolean;
  rounds?: WorkRoundRowModel[];
  roundsExpanded?: boolean;
  highlightedRoundId?: string | null;
  isUserOwned?: boolean;
  inFinishedFold?: boolean;
  finishedCount?: number;
  finishedFailedCount?: number;
  finishedUnreadCount?: number;
  children?: MonitorWebviewTreeNodePayload[];
}

export interface MonitorWebviewCardGroupPayload {
  groupKey: string;
  cardId: string | null;
  cardName: string;
  runningCount: number;
  queuedCount: number;
  runningBreakdown?: RunningBreakdown;
  attentionCount: number;
  finishedCount: number;
  totalCount: number;
  nodes: MonitorWebviewTreeNodePayload[];
}

export interface MonitorWebviewStatePayload {
  version: number;
  totalTaskCount: number;
  attentionCount: number;
  attentionRows: MonitorWebviewRowPayload[];
  runningCount: number;
  queuedCount: number;
  runningBreakdown?: RunningBreakdown;
  runningGroups: MonitorWebviewGroupPayload[];
  cardGroups: MonitorWebviewCardGroupPayload[];
  finishedCount: number;
  finishedFailedCount: number;
  finishedUnreadCount: number;
  finishedExpanded: boolean;
  compact: boolean;
  collapsedTaskIds: string[];
  collapsedNodeKeys: string[];
  locateTaskId: string | null;
  finishedRows: MonitorWebviewRowPayload[];
  pulseTaskIds: string[];
  timelineWindowHours: TimelineWindowHours;
  timelineStyle: TimelineStyleMode;
  timelineUnit: TimelineUnitMode;
  timeline?: MonitorTimelineViewModel;
  quota?: MonitorQuotaViewModel;
  roundtablesSignature?: string;
  roundtablesCount?: number;
  roundtablesRunningCount?: number;
  roundtablesAttentionCount?: number;
  roundtablesSummaryText?: string;
  roundtablesSummaryHtml?: string;
  roundtablesCollapsed?: boolean;
  roundtablesCollapsedOverride?: boolean | null;
  roundtablesHtml?: string;
  roundtables?: RoundtableUiModel[];
  roundtablesIncludedTaskIds?: string[];
  roundtablesIncludedWorkIds?: string[];
  paused?: boolean;
  nowMs?: number;
  turns24hByCard?: Record<string, number | null>;
  cardOrderById?: Record<string, number>;
  cardsSnapshot?: Array<{
    cardId: string;
    cardName: string;
    order: number;
    conversations: Array<{
      sessionKey: string;
      cli: string;
      title: string;
      status: string;
      isClosed: boolean;
      isUnread?: boolean;
      turnCount: number | null;
      latestPromptPreview: string;
      note: string;
    }>;
  }>;
  sessionMetaByKey?: Record<
    string,
    {
      turnCount: number | null;
      latestPromptPreview: string;
      note: string;
      buckets?: Array<[number, number]>;
      bucketStepSec?: number;
    }
  >;
  stagedByTarget?: Record<string, Record<string, unknown>>;
  receiptsByTarget?: Record<string, Record<string, unknown>>;
  roster?: RosterEntry[];
  supportsDelegation?: boolean;
  roundtableUi?: {
    expandedIds: string[];
    tabs: Record<string, string>;
    selectedParticipants: Record<string, string>;
  };
}

export interface MonitorPanelManagerOptions {
  unreadStore?: TaskUnreadStore;
  memento?: vscode.Memento;
  uiStyle?: UiStyle;
  onUiStyleChanged?: (style: UiStyle) => void;
  onScoreWindowChanged?: (hours: ScoreWindowHours) => void;
  /** Terminals whose CLI is working right now, seen from the animated title. */
  getBusyTermIds?: () => ReadonlySet<string>;
  onUsageSnapshotUpdated?: (snapshot: UsageSnapshotResult | null) => void;
  onStateMutated?: () => Promise<void> | void;
  onForwardSidebarAction?: (msg: Record<string, unknown>) => Promise<void> | void;
  onOpenTask?: (taskId: string) => Promise<void>;
  onOpenSession?: (sessionKey: string) => Promise<void>;
  elapsedRefreshMs?: number;
  getUsageSnapshot?: (opts?: {
    refreshAgy?: boolean;
    nonBlocking?: boolean;
  }) => Promise<UsageSnapshotResult | null>;
  usageRefreshMs?: number;
  onOpenSettings?: (deepLink?: SettingsDeepLink) => void | Promise<void>;
  onSendTaskMessage?: (
    taskId: string,
    text: string
  ) => Promise<{ ok: boolean; cancelled?: boolean; message?: string } | void>;
  onSendToTask?: (
    taskOrWorkId: string,
    text: string
  ) => Promise<{ ok: boolean; cancelled?: boolean; message?: string } | void>;
  nowProvider?: () => number;
  getTaskLastWriteMs?: (
    task: TaskRecord,
    state: HubState,
    pathStatCache?: Map<string, number | null>
  ) => number | null;
  settleFocusCycle?: () => Promise<void>;
  focusMonitorOsWindow?: () => Promise<boolean>;
}

export const DEFAULT_MONITOR_FOCUS_SETTLE_MS = 120;

export function isRoundtableNeedingUser(rt: RoundtableUiModel): boolean {
  if (rt.isTerminal) {
    return false;
  }
  const st = String(rt.status ?? "").toLowerCase();
  if (
    st === "attention_required" ||
    st === "recovery_required" ||
    st === "waiting_approval" ||
    st === "waiting_user"
  ) {
    return true;
  }
  return rt.participants.some(
    (p) =>
      !p.detached &&
      (p.state === "waiting_approval" ||
        p.state === "waiting_user" ||
        p.state === "attention_required")
  );
}

export function summarizeRoundtablesSection(items: readonly RoundtableUiModel[]): {
  totalCount: number;
  runningCount: number;
  attentionCount: number;
  summaryText: string;
  summaryHtml: string;
} {
  const totalCount = items.length;
  let runningCount = 0;
  let attentionCount = 0;
  for (const it of items) {
    if (it.isTerminal) {
      continue;
    }
    if (isRoundtableNeedingUser(it)) {
      attentionCount += 1;
    } else {
      runningCount += 1;
    }
  }
  const textParts: string[] = [];
  const htmlParts: string[] = [];
  if (runningCount > 0) {
    textParts.push(`${runningCount} 进行中`);
    htmlParts.push(`<span class="rt-sum-run">${runningCount} 进行中</span>`);
  }
  if (attentionCount > 0) {
    textParts.push(`${attentionCount} 需处理`);
    htmlParts.push(`<span class="rt-sum-attn">${attentionCount} 需处理</span>`);
  }
  const summaryText = textParts.length > 0 ? `（${textParts.join(" · ")}）` : "";
  const summaryHtml = htmlParts.length > 0 ? `（${htmlParts.join(" · ")}）` : "";
  return { totalCount, runningCount, attentionCount, summaryText, summaryHtml };
}

function statFileMtimeMs(
  filePath: string | null | undefined,
  pathStatCache?: Map<string, number | null>
): number | null {
  const trimmed = typeof filePath === "string" ? filePath.trim() : "";
  if (!trimmed) {
    return null;
  }
  const cacheKey = path.resolve(trimmed).toLowerCase();
  if (pathStatCache && pathStatCache.has(cacheKey)) {
    return pathStatCache.get(cacheKey) ?? null;
  }
  let mtimeMs: number | null = null;
  try {
    const st = fs.statSync(trimmed);
    if (st.isFile() && Number.isFinite(st.mtimeMs)) {
      mtimeMs = st.mtimeMs;
    }
  } catch {
    mtimeMs = null;
  }
  if (pathStatCache) {
    pathStatCache.set(cacheKey, mtimeMs);
  }
  return mtimeMs;
}

function findLinkedSessionForTask(
  task: TaskRecord,
  state: HubState
): HubState["sessions"][string] | null {
  const sessions = state.sessions;
  if (!sessions) {
    return null;
  }
  if (task.session_key && sessions[task.session_key]) {
    return sessions[task.session_key];
  }
  const normHome = (val: string | null | undefined): string =>
    typeof val === "string" ? val.trim().replace(/\\/g, "/").toLowerCase() : "";
  const taskHome = normHome(task.cli_home);
  for (const sess of Object.values(sessions)) {
    if (!sess) {
      continue;
    }
    if (sess.task_id && sess.task_id === task.task_id) {
      return sess;
    }
    if (
      task.native_session_id &&
      sess.cli === task.cli &&
      sess.session_id === task.native_session_id
    ) {
      const sessHome = normHome(sess.cli_home);
      if (taskHome && sessHome && taskHome !== sessHome) {
        continue;
      }
      return sess;
    }
  }
  return null;
}

/**
 * Read-only mtime lookup for a task's log_path and linked session transcript_path.
 * Never creates or modifies files; returns the max mtime in ms or null.
 */
export function readTaskLastWriteMs(
  task: TaskRecord,
  state: HubState,
  pathStatCache?: Map<string, number | null>
): number | null {
  let latest: number | null = null;
  const consider = (cand: number | null): void => {
    if (cand !== null && Number.isFinite(cand)) {
      latest = latest === null ? cand : Math.max(latest, cand);
    }
  };

  consider(statFileMtimeMs(task.log_path, pathStatCache));

  const sess = findLinkedSessionForTask(task, state);
  const tpath =
    typeof sess?.transcript_path === "string" ? sess.transcript_path.trim() : "";
  if (tpath) {
    consider(statFileMtimeMs(tpath, pathStatCache));
    if (sess?.cli === "agy" && path.basename(tpath) === "transcript.jsonl") {
      consider(
        statFileMtimeMs(
          path.join(path.dirname(tpath), "transcript_full.jsonl"),
          pathStatCache
        )
      );
    }
  }
  return latest;
}

const MONITOR_SVG_PATHS: Record<string, string> = {
  waiting_approval:
    '<path d="M12 3 20 6v5c0 5-3 8-8 10-5-2-8-5-8-10V6Z"/>' +
    '<path d="M12 8v5m0 3h.01"/>',
  waiting_user:
    '<path d="M20 12a8 8 0 0 1-8 8 9 9 0 0 1-4-.9L3 21l1.9-5A8 8 0 1 1 20 12Z"/>' +
    '<path d="M8.5 12h.01M12 12h.01M15.5 12h.01" stroke-width="2.6"/>',
  running:
    '<path d="M19.5 8A8.5 8.5 0 1 1 14 3.75" stroke-width="2"/>' +
    '<circle cx="12" cy="12" r="2.8" fill="currentColor" stroke="none"/>',
  queued:
    '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3.5 2"/>',
  done: '<path d="m5 12 4.5 4.5L19 7" stroke-width="2.1"/>',
  failed: '<circle cx="12" cy="12" r="8.5"/><path d="m9 9 6 6m0-6-6 6"/>',
  cancelled: '<circle cx="12" cy="12" r="8.5"/><path d="M8 12h8"/>',
  x: '<path d="m6 6 12 12m0-12-12 12" stroke-width="2.2"/>',
  dash: '<path d="M7 12h10" stroke-width="2.2"/>',
  hollow: '<circle cx="12" cy="12" r="4.5" stroke-width="2"/>',
  stall: '<path d="M9.5 6.5v11M14.5 6.5v11" stroke-width="2.5"/>',
  conversation:
    '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 20h8M12 17v3"/>',
  archive:
    '<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 9v10h14V9M10 12h4"/>',
  chevron: '<path d="m9 5 7 7-7 7" stroke-width="2"/>',
  caret: '<path d="m6 9 6 6 6-6" stroke-width="2.1"/>',
  compact: '<path d="M4 6h16M4 12h16M4 18h16" stroke-width="1.8"/>',
  normal:
    '<rect x="4" y="4" width="16" height="6" rx="1.5"/>' +
    '<rect x="4" y="14" width="16" height="6" rx="1.5"/>',
  quiet:
    '<rect x="3" y="4" width="18" height="14" rx="3"/>' +
    '<path d="M8 21h8M12 18v3M6 11h3l2-3 3 6 2-3h2"/>',
  gear:
    '<circle cx="12" cy="12" r="3"/>' +
    '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/>',
  timeline:
    '<path d="M3 5h10M6 12h15M10 19h8"/>' +
    '<circle cx="16" cy="5" r="1"/><circle cx="5" cy="19" r="1"/>',
  branch: '<path d="M5 4v7q0 4 4 4h10m-4-4 4 4-4 4"/>',
  group:
    '<path d="M3 7V5a1 1 0 0 1 1-1h5l3 3h8a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h18"/>',
};

function renderInlineSvg(name: string): string {
  const inner = MONITOR_SVG_PATHS[name] ?? MONITOR_SVG_PATHS.cancelled;
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${inner}</svg>`;
}

export class MonitorPanelManager
  implements vscode.WebviewPanelSerializer, vscode.Disposable
{
  public static readonly viewType = "lordOfAgent.monitor";
  public static readonly panelTitle = "LordOfAgent 监视";
  private static readonly TREE_EXPAND_MEMENTO_KEY = "monitorTreeExpandV81";
  private static readonly QUOTA_COLLAPSED_MEMENTO_KEY =
    "monitorQuotaCollapsedV81";
  public static readonly ROUNDTABLES_COLLAPSED_MEMENTO_KEY =
    "monitorRoundtablesCollapsedV093";
  public static readonly TIMELINE_STYLE_MEMENTO_KEY = "monitorTimelineStyleV94";
  public static readonly TIMELINE_UNIT_MEMENTO_KEY = "monitorTimelineUnitV93";
  private static readonly DEFAULT_ELAPSED_REFRESH_MS = 15_000;
  public static readonly DEFAULT_USAGE_REFRESH_MS = 60_000;

  private panel: vscode.WebviewPanel | null = null;
  private htmlInitialized = false;
  private webviewReady = false;
  private finishedExpanded = false;
  private compactMode = false;
  private timelineWindowHours: TimelineWindowHours = 6;
  private timelineStyle: TimelineStyleMode = "color";
  private timelineUnit: TimelineUnitMode = "wpm";
  private quotaCollapsed = false;
  private roundtablesSectionCollapsedOverride: boolean | null = null;
  private lastUsageSnapshot: UsageSnapshotResult | null = null;
  private usageRetainedOnError = false;
  private usageErrorMessage: string | null = null;
  private usageInFlight: Promise<void> | null = null;
  private usageTimer: NodeJS.Timeout | null = null;
  private readonly collapsedTaskNodes = new Set<string>();
  private readonly treeExpandOverrides = new Map<string, boolean>();
  private readonly transientExpandOverrides = new Map<string, boolean>();
  private readonly expandedWorkRounds = new Set<string>();
  private readonly expandedRoundtables = new Set<string>();
  private readonly roundtableTabs = new Map<
    string,
    "discussion" | "evidence" | "cost" | "participants"
  >();
  private readonly roundtableSelectedParticipant = new Map<string, string>();
  private readonly roundtableInspectCache = new Map<
    string,
    { revision: number; data: RoundtableInspectSuccessResult }
  >();
  private readonly roundtableInspectInFlight = new Map<string, Promise<void>>();
  private highlightedRoundId: string | null = null;
  private pendingLocateTaskId: string | null = null;
  private lastViewModel: MonitorViewModel | null = null;
  private lastStatePayload: MonitorWebviewStatePayload | null = null;
  private lastBodyHtml = "";
  private lastBodyHtmlDirty = false;
  private refreshDeferred = false;
  private refreshCoalesceTimer: NodeJS.Timeout | null = null;
  private cachedOwnership: OwnershipModel | null = null;
  private cachedOwnershipKey = "";
  private lastStructuralKey = "";
  private readonly sentMainProfileRevisions = new Map<string, string>();
  private readonly pathActivityCache = new Map<
    string,
    { mtimeMs: number | null; checkedAtMs: number; inFlight: boolean }
  >();
  private readonly taskLastWriteCache = new Map<
    string,
    { mtimeMs: number | null; pathsKey: string; checkedAtMs: number }
  >();
  private activeAsyncStatCount = 0;
  private static readonly ASYNC_STAT_MAX_CONCURRENCY = 8;
  private static readonly PATH_STAT_TTL_MS = 15_000;
  private stateVersion = 0;
  private hasPrimedEventSignatures = false;
  private readonly lastEventSignatures = new Map<string, string>();
  private readonly pendingPulseTaskIds = new Set<string>();
  private elapsedTimer: NodeJS.Timeout | null = null;
  private panelDisposables: vscode.Disposable[] = [];
  private pendingLayoutResolve:
    | ((m: MonitorLayoutMetrics | null) => void)
    | null = null;
  private pendingInspectResolve:
    | ((m: MonitorDomInspection | null) => void)
    | null = null;
  private testActionSeq = 0;
  private readonly pendingTestActionResolves = new Map<
    number,
    (ok: boolean) => void
  >();
  private disposed = false;
  private cachedRosterEntries: RosterEntry[] = [];
  private rosterLoaded = false;
  private rosterLoadPromise: Promise<void> | null = null;
  private readonly unreadStore: TaskUnreadStore;
  private readonly ownsUnreadStore: boolean;
  private unreadSub: { dispose(): void } | null = null;
  private promptRefreshTimer: NodeJS.Timeout | null = null;
  private scoreAsksRefreshTimer: NodeJS.Timeout | null = null;
  private lastModernPayload: Record<string, unknown> | null = null;
  private uiStyle: UiStyle;
  private scoreWindowHours: ScoreWindowHours = 8;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly hubClient: HubClient,
    private readonly options?: MonitorPanelManagerOptions
  ) {
    this.uiStyle = resolveConfiguredUiStyle(options?.uiStyle);
    const savedScoreWin = options?.memento?.get<unknown>(SCORE_WINDOW_MEMENTO_KEY);
    if (savedScoreWin !== undefined) {
      this.scoreWindowHours = normalizeScoreWindowHours(savedScoreWin);
    }
    if (options?.unreadStore) {
      this.unreadStore = options.unreadStore;
      this.ownsUnreadStore = false;
    } else {
      this.unreadStore = new TaskUnreadStore(hubClient);
      this.ownsUnreadStore = true;
    }
    this.unreadSub = this.unreadStore.onDidChange(() => {
      if (this.panel && !this.disposed) {
        this.refresh();
      }
    });
    const savedExpand = options?.memento?.get<Record<string, boolean>>(
      MonitorPanelManager.TREE_EXPAND_MEMENTO_KEY
    );
    if (
      savedExpand &&
      typeof savedExpand === "object" &&
      !Array.isArray(savedExpand)
    ) {
      for (const [nodeKey, expanded] of Object.entries(savedExpand)) {
        if (nodeKey && typeof expanded === "boolean") {
          this.treeExpandOverrides.set(nodeKey, expanded);
          if (nodeKey.startsWith("task:") && !expanded) {
            this.collapsedTaskNodes.add(nodeKey.slice("task:".length));
          }
        }
      }
    }
    const savedQuotaCollapsed = options?.memento?.get<boolean>(
      MonitorPanelManager.QUOTA_COLLAPSED_MEMENTO_KEY
    );
    if (typeof savedQuotaCollapsed === "boolean") {
      this.quotaCollapsed = savedQuotaCollapsed;
    }
    const savedRoundtablesCollapsed = options?.memento?.get<boolean>(
      MonitorPanelManager.ROUNDTABLES_COLLAPSED_MEMENTO_KEY
    );
    if (typeof savedRoundtablesCollapsed === "boolean") {
      this.roundtablesSectionCollapsedOverride = savedRoundtablesCollapsed;
    }
    const savedTimelineStyle = options?.memento?.get<string>(
      MonitorPanelManager.TIMELINE_STYLE_MEMENTO_KEY
    );
    if (typeof savedTimelineStyle === "string") {
      this.timelineStyle = normalizeTimelineStyleMode(savedTimelineStyle);
    }
    const savedTimelineUnit = options?.memento?.get<string>(
      MonitorPanelManager.TIMELINE_UNIT_MEMENTO_KEY
    );
    if (typeof savedTimelineUnit === "string") {
      this.timelineUnit = normalizeTimelineUnitMode(savedTimelineUnit);
    }
  }

  private persistTreeExpandMemento(): void {
    if (!this.options?.memento) {
      return;
    }
    const serialized: Record<string, boolean> = {};
    for (const [key, val] of this.treeExpandOverrides.entries()) {
      serialized[key] = val;
    }
    void Promise.resolve(
      this.options.memento.update(
        MonitorPanelManager.TREE_EXPAND_MEMENTO_KEY,
        serialized
      )
    ).catch(() => undefined);
  }

  private persistQuotaCollapsedMemento(): void {
    if (!this.options?.memento) {
      return;
    }
    void Promise.resolve(
      this.options.memento.update(
        MonitorPanelManager.QUOTA_COLLAPSED_MEMENTO_KEY,
        this.quotaCollapsed
      )
    ).catch(() => undefined);
  }

  private persistRoundtablesCollapsedMemento(): void {
    if (
      !this.options?.memento ||
      this.roundtablesSectionCollapsedOverride === null
    ) {
      return;
    }
    void Promise.resolve(
      this.options.memento.update(
        MonitorPanelManager.ROUNDTABLES_COLLAPSED_MEMENTO_KEY,
        this.roundtablesSectionCollapsedOverride
      )
    ).catch(() => undefined);
  }

  private persistTimelineStyleMemento(): void {
    if (!this.options?.memento) {
      return;
    }
    void Promise.resolve(
      this.options.memento.update(
        MonitorPanelManager.TIMELINE_STYLE_MEMENTO_KEY,
        this.timelineStyle
      )
    ).catch(() => undefined);
  }

  private persistTimelineUnitMemento(): void {
    if (!this.options?.memento) {
      return;
    }
    void Promise.resolve(
      this.options.memento.update(
        MonitorPanelManager.TIMELINE_UNIT_MEMENTO_KEY,
        this.timelineUnit
      )
    ).catch(() => undefined);
  }

  getTimelineWindowHours(): TimelineWindowHours {
    return this.timelineWindowHours;
  }

  setTimelineWindowHours(hours: TimelineWindowHours): void {
    const next: TimelineWindowHours =
      hours === 1 || hours === 24 ? hours : 6;
    if (this.timelineWindowHours === next) {
      return;
    }
    this.timelineWindowHours = next;
    this.refresh();
  }

  getTimelineStyle(): TimelineStyleMode {
    return this.timelineStyle;
  }

  setTimelineStyle(style: TimelineStyleMode): void {
    const next = normalizeTimelineStyleMode(style);
    if (this.timelineStyle === next) {
      return;
    }
    this.timelineStyle = next;
    this.persistTimelineStyleMemento();
    this.refresh();
  }

  getTimelineUnit(): TimelineUnitMode {
    return this.timelineUnit;
  }

  setTimelineUnit(unit: TimelineUnitMode): void {
    const next = normalizeTimelineUnitMode(unit);
    if (this.timelineUnit === next) {
      return;
    }
    this.timelineUnit = next;
    this.persistTimelineUnitMemento();
    this.refresh();
  }

  isQuotaCollapsed(): boolean {
    return this.quotaCollapsed;
  }

  setQuotaCollapsed(collapsed: boolean): void {
    this.quotaCollapsed = Boolean(collapsed);
    this.persistQuotaCollapsedMemento();
    this.refresh();
  }

  /** Starts expanded while any roundtable is active/needs user; user's click wins and persists. */
  isRoundtablesSectionCollapsed(items?: readonly RoundtableUiModel[]): boolean {
    if (this.roundtablesSectionCollapsedOverride !== null) {
      return this.roundtablesSectionCollapsedOverride;
    }
    const list = items ?? this.lastStatePayload?.roundtables ?? [];
    return list.length > 0 && list.every((it) => it.isTerminal);
  }

  setRoundtablesSectionCollapsed(collapsed: boolean): void {
    this.roundtablesSectionCollapsedOverride = Boolean(collapsed);
    this.persistRoundtablesCollapsedMemento();
    this.refresh();
  }

  getLastUsageSnapshot(): UsageSnapshotResult | null {
    return this.lastUsageSnapshot;
  }

  getUiStyle(): UiStyle {
    return this.uiStyle;
  }

  getScoreWindowHours(): ScoreWindowHours {
    return this.scoreWindowHours;
  }

  setScoreWindowHours(hours: ScoreWindowHours): void {
    const next = normalizeScoreWindowHours(hours);
    if (this.scoreWindowHours === next) {
      return;
    }
    this.scoreWindowHours = next;
    if (this.options?.memento) {
      void Promise.resolve(
        this.options.memento.update(SCORE_WINDOW_MEMENTO_KEY, next)
      ).catch(() => undefined);
    }
    this.options?.onScoreWindowChanged?.(next);
    this.refresh();
  }

  getLastModernPayload(): Record<string, unknown> | null {
    return this.lastModernPayload;
  }

  async flushPendingPromptRefreshes(): Promise<void> {
    if (typeof this.hubClient.awaitPendingLatestPromptReads === "function") {
      await this.hubClient.awaitPendingLatestPromptReads();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (this.promptRefreshTimer) {
      clearTimeout(this.promptRefreshTimer);
      this.promptRefreshTimer = null;
      if (!this.disposed && this.panel) {
        this.refresh();
      }
    }
  }

  setUiStyle(style: UiStyle): void {
    const next = normalizeUiStyle(style, this.uiStyle);
    if (next === this.uiStyle) {
      return;
    }
    const prevWasModern = isModernUiStyle(this.uiStyle);
    const nextIsModern = isModernUiStyle(next);
    this.uiStyle = next;
    if (!this.panel || this.disposed) {
      this.htmlInitialized = false;
      return;
    }
    if (prevWasModern && nextIsModern && this.htmlInitialized) {
      // Instant zero-reload switch between score <-> merged preserving folds, drafts & scroll.
      void this.panel.webview.postMessage({ type: "setStyle", style: next });
      return;
    }
    this.htmlInitialized = false;
    this.refresh();
  }

  async refreshUsage(opts?: { refreshAgy?: boolean }): Promise<void> {
    if (this.disposed || typeof this.options?.getUsageSnapshot !== "function") {
      return;
    }
    if (this.usageInFlight) {
      return this.usageInFlight;
    }
    const run = (async () => {
      try {
        const isManualAgyRefresh = Boolean(opts?.refreshAgy);
        const res = await this.options!.getUsageSnapshot!({
          refreshAgy: isManualAgyRefresh,
          nonBlocking: !isManualAgyRefresh,
        });
        if (this.disposed) {
          return;
        }
        if (res && res.ok) {
          this.lastUsageSnapshot = res;
          this.usageRetainedOnError = false;
          this.usageErrorMessage = null;
          this.options?.onUsageSnapshotUpdated?.(res);
        } else {
          if (this.lastUsageSnapshot) {
            this.usageRetainedOnError = true;
          }
          this.usageErrorMessage =
            res && !res.ok
              ? res.message || res.error || "usage_unavailable"
              : "usage_unavailable";
        }
      } catch (err) {
        if (this.disposed) {
          return;
        }
        if (this.lastUsageSnapshot) {
          this.usageRetainedOnError = true;
        }
        this.usageErrorMessage =
          err instanceof Error ? err.message : String(err || "usage_error");
      } finally {
        this.usageInFlight = null;
      }
      if (!this.disposed) {
        this.refresh();
      }
    })();
    this.usageInFlight = run;
    return run;
  }

  isTreeNodeExpanded(
    nodeKey: string,
    hasActiveDescendants = false,
    isFinishedGroup = false
  ): boolean {
    return resolveTreeNodeExpanded(
      nodeKey,
      hasActiveDescendants,
      isFinishedGroup,
      this.treeExpandOverrides,
      this.transientExpandOverrides,
      this.finishedExpanded
    );
  }

  setTreeNodeExpanded(nodeKey: string, expanded: boolean): void {
    if (!nodeKey) {
      return;
    }
    this.treeExpandOverrides.set(nodeKey, expanded);
    this.transientExpandOverrides.delete(nodeKey);
    if (nodeKey.startsWith("task:")) {
      const tid = nodeKey.slice("task:".length);
      if (expanded) {
        this.collapsedTaskNodes.delete(tid);
      } else {
        this.collapsedTaskNodes.add(tid);
      }
    }
    this.persistTreeExpandMemento();
    this.refresh();
  }

  expandTaskAncestorsTransient(taskId: string): void {
    if (!taskId) {
      return;
    }
    const state = this.hubClient.readSnapshot().state;
    const unreadTaskIds = this.unreadStore.getUnreadTaskIds(state);
    const vm =
      this.lastViewModel ??
      buildMonitorViewModel(state, {
        unreadTaskIds,
        finishedExpanded: this.finishedExpanded,
        nowMs: Date.now(),
        rosterEntries: this.cachedRosterEntries,
        treeExpandOverrides: this.treeExpandOverrides,
        transientExpandOverrides: this.transientExpandOverrides,
      });
    const ancestorKeys = collectAncestorNodeKeysForTask(vm.ownership, taskId);
    for (const key of ancestorKeys) {
      this.transientExpandOverrides.set(key, true);
    }
    this.refresh();
  }

  clearTransientExpands(): void {
    if (this.transientExpandOverrides.size === 0 && !this.pendingLocateTaskId) {
      return;
    }
    this.transientExpandOverrides.clear();
    this.pendingLocateTaskId = null;
    this.refresh();
  }

  locateTask(taskId: string, roundId?: string, workId?: string): void {
    const cleanTarget = (roundId || workId || taskId || "").trim();
    if (!cleanTarget) {
      return;
    }
    const vm =
      this.lastViewModel ??
      buildMonitorViewModel(this.hubClient.readSnapshot().state, {
        unreadTaskIds: this.getUnreadTaskIds(),
        finishedExpanded: this.finishedExpanded,
        nowMs: Date.now(),
        rosterEntries: this.cachedRosterEntries,
        treeExpandOverrides: this.treeExpandOverrides,
        transientExpandOverrides: this.transientExpandOverrides,
      });
    const oNode = resolveOwnershipNodeForTarget(vm.ownership, cleanTarget);
    const resolvedTaskId = oNode?.taskId ?? (taskId || cleanTarget);
    const resolvedWorkId = workId || oNode?.workId;
    this.pendingLocateTaskId = resolvedTaskId;
    const ancestorKeys = collectAncestorNodeKeysForTask(
      vm.ownership,
      resolvedTaskId
    );
    for (const key of ancestorKeys) {
      this.transientExpandOverrides.set(key, true);
    }
    if (resolvedWorkId && (roundId || (oNode?.roundCount ?? 1) > 1)) {
      this.expandedWorkRounds.add(resolvedWorkId);
    }
    this.highlightedRoundId = roundId || null;
    this.refresh();
  }

  isOpen(): boolean {
    return this.panel !== null;
  }

  isFinishedExpanded(): boolean {
    return this.finishedExpanded;
  }

  isCompact(): boolean {
    return this.compactMode;
  }

  private isPanelVisible(): boolean {
    return Boolean(this.panel && this.panel.visible !== false);
  }

  private flushScheduledRefreshIfPending(): void {
    if (this.refreshCoalesceTimer && !this.disposed) {
      clearTimeout(this.refreshCoalesceTimer);
      this.refreshCoalesceTimer = null;
      this.refresh();
    }
  }

  getLastViewModel(): MonitorViewModel | null {
    this.flushScheduledRefreshIfPending();
    if (this.refreshDeferred && !this.disposed) {
      this.materializeDeferredViewModel();
    }
    return this.lastViewModel;
  }

  getLastStatePayload(): MonitorWebviewStatePayload | null {
    this.flushScheduledRefreshIfPending();
    if (this.refreshDeferred && !this.disposed) {
      this.materializeDeferredViewModel();
    }
    return this.lastStatePayload;
  }

  getLastBodyHtml(): string {
    this.flushScheduledRefreshIfPending();
    if (this.refreshDeferred && !this.disposed) {
      this.materializeDeferredViewModel();
    }
    if (this.lastBodyHtmlDirty && this.lastViewModel) {
      this.lastBodyHtml = this.buildSnapshotMarkup(this.lastViewModel);
      this.lastBodyHtmlDirty = false;
    }
    return this.lastBodyHtml;
  }

  getUnreadTaskIds(): string[] {
    return this.unreadStore.getUnreadTaskIds();
  }

  private startUsageTimer(): void {
    this.stopUsageTimer();
    if (this.disposed || typeof this.options?.getUsageSnapshot !== "function") {
      return;
    }
    const intervalMs = Math.max(
      50,
      this.options?.usageRefreshMs ??
        MonitorPanelManager.DEFAULT_USAGE_REFRESH_MS
    );
    this.usageTimer = setInterval(() => {
      if (this.isPanelVisible() && !this.disposed) {
        void this.refreshUsage({ refreshAgy: false });
      }
    }, intervalMs);
    (this.usageTimer as { unref?: () => void }).unref?.();
  }

  private stopUsageTimer(): void {
    if (this.usageTimer) {
      clearInterval(this.usageTimer);
      this.usageTimer = null;
    }
  }

  private startElapsedTimer(): void {
    this.stopElapsedTimer();
    if (this.disposed) {
      return;
    }
    const intervalMs = Math.max(
      100,
      this.options?.elapsedRefreshMs ??
        MonitorPanelManager.DEFAULT_ELAPSED_REFRESH_MS
    );
    this.elapsedTimer = setInterval(() => {
      if (this.isPanelVisible() && !this.disposed) {
        this.refreshElapsedOnly();
      }
    }, intervalMs);
    (this.elapsedTimer as { unref?: () => void }).unref?.();
  }

  private stopElapsedTimer(): void {
    if (this.elapsedTimer) {
      clearInterval(this.elapsedTimer);
      this.elapsedTimer = null;
    }
  }

  scheduleRefresh(): void {
    if (this.disposed || this.refreshCoalesceTimer) {
      return;
    }
    this.refreshCoalesceTimer = setTimeout(() => {
      this.refreshCoalesceTimer = null;
      if (!this.disposed) {
        this.refresh();
      }
    }, 16);
    (this.refreshCoalesceTimer as { unref?: () => void }).unref?.();
  }

  private clearPanelBindings(): void {
    if (this.refreshCoalesceTimer) {
      clearTimeout(this.refreshCoalesceTimer);
      this.refreshCoalesceTimer = null;
    }
    for (const d of this.panelDisposables) {
      try {
        d.dispose();
      } catch {
        // Ignore disposal errors.
      }
    }
    this.panelDisposables = [];
    this.htmlInitialized = false;
    this.webviewReady = false;
    this.hasPrimedEventSignatures = false;
    this.lastEventSignatures.clear();
    this.pendingPulseTaskIds.clear();
    this.sentMainProfileRevisions.clear();

    if (this.pendingLayoutResolve) {
      this.pendingLayoutResolve(null);
      this.pendingLayoutResolve = null;
    }
    if (this.pendingInspectResolve) {
      this.pendingInspectResolve(null);
      this.pendingInspectResolve = null;
    }
    for (const resolve of this.pendingTestActionResolves.values()) {
      resolve(false);
    }
    this.pendingTestActionResolves.clear();
  }

  private bindPanel(panel: vscode.WebviewPanel): void {
    this.clearPanelBindings();
    this.panel = panel;

    this.panelDisposables.push(
      panel.webview.onDidReceiveMessage((msg) => {
        void this.handleMessage(msg as Record<string, unknown>);
      }),
      panel.onDidDispose(() => {
        if (this.panel === panel) {
          this.panel = null;
          this.stopElapsedTimer();
          this.stopUsageTimer();
          this.clearPanelBindings();
        }
      })
    );
    if (typeof panel.onDidChangeViewState === "function") {
      this.panelDisposables.push(
        panel.onDidChangeViewState((ev) => {
          if (this.disposed || this.panel !== panel) {
            return;
          }
          if (ev.webviewPanel.visible) {
            this.startElapsedTimer();
            if (this.refreshDeferred) {
              this.refresh();
            }
          } else {
            this.stopElapsedTimer();
          }
        })
      );
    }
  }

  private async settleFocusCycle(): Promise<void> {
    if (typeof this.options?.settleFocusCycle === "function") {
      await this.options.settleFocusCycle();
      return;
    }
    await new Promise<void>((resolve) =>
      setTimeout(resolve, DEFAULT_MONITOR_FOCUS_SETTLE_MS)
    );
  }

  private async focusMonitorOsWindow(): Promise<boolean> {
    if (typeof this.options?.focusMonitorOsWindow === "function") {
      try {
        return Boolean(await this.options.focusMonitorOsWindow());
      } catch {
        return false;
      }
    }
    const isElectronHost = Boolean(
      (process.versions as Record<string, string | undefined>).electron
    );
    if (!isElectronHost) {
      return false;
    }
    const platform = getExtensionPlatform();
    if (typeof platform.focusOwnWindowByTitle !== "function") {
      return false;
    }
    try {
      return await platform.focusOwnWindowByTitle({
        titleContains: MonitorPanelManager.panelTitle,
        workspaceName:
          typeof vscode.workspace?.name === "string"
            ? vscode.workspace.name
            : "",
        pythonPath:
          typeof this.hubClient.getPythonPath === "function"
            ? this.hubClient.getPythonPath()
            : undefined,
        pid: process.pid,
      });
    } catch {
      return false;
    }
  }

  async open(): Promise<{
    opened: boolean;
    reused: boolean;
    movedToNewWindow: boolean;
  }> {
    if (this.disposed) {
      return { opened: false, reused: false, movedToNewWindow: false };
    }
    if (this.panel) {
      this.refresh();
      void this.refreshUsage({ refreshAgy: false });
      await this.settleFocusCycle();
      if (!this.panel || this.disposed) {
        return { opened: false, reused: true, movedToNewWindow: false };
      }
      this.panel.reveal(undefined, false);
      void this.panel.webview.postMessage({ type: "focusWebview" });
      await this.focusMonitorOsWindow();
      return { opened: true, reused: true, movedToNewWindow: false };
    }

    const panel = vscode.window.createWebviewPanel(
      MonitorPanelManager.viewType,
      MonitorPanelManager.panelTitle,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")],
      }
    );
    this.bindPanel(panel);
    this.refresh();
    this.ensureRosterLoaded(true);
    this.startElapsedTimer();
    void this.refreshUsage({ refreshAgy: false });
    this.startUsageTimer();

    let movedToNewWindow = false;
    try {
      const cmds = await vscode.commands.getCommands(true);
      if (cmds.includes("workbench.action.moveEditorToNewWindow")) {
        this.webviewReady = false;
        await vscode.commands.executeCommand(
          "workbench.action.moveEditorToNewWindow"
        );
        movedToNewWindow = true;
      }
    } catch {
      movedToNewWindow = false;
    }

    await this.settleFocusCycle();
    if (!this.isOpen() || this.disposed) {
      return { opened: false, reused: false, movedToNewWindow };
    }
    panel.reveal(undefined, false);
    void panel.webview.postMessage({ type: "focusWebview" });
    if (movedToNewWindow) {
      await this.focusMonitorOsWindow();
    }

    return { opened: true, reused: false, movedToNewWindow };
  }

  async deserializeWebviewPanel(
    webviewPanel: vscode.WebviewPanel,
    savedState: unknown
  ): Promise<void> {
    if (this.disposed) {
      webviewPanel.dispose();
      return;
    }
    if (this.panel && this.panel !== webviewPanel) {
      const prev = this.panel;
      this.panel = null;
      this.stopElapsedTimer();
      this.stopUsageTimer();
      this.clearPanelBindings();
      try {
        prev.dispose();
      } catch {
        // Ignore stale panel disposal error.
      }
    }

    if (savedState && typeof savedState === "object") {
      const st = savedState as Record<string, unknown>;
      if (typeof st.finishedExpanded === "boolean") {
        this.finishedExpanded = st.finishedExpanded;
      }
      if (typeof st.compact === "boolean") {
        this.compactMode = st.compact;
      }
      if (
        st.timelineWindowHours === 1 ||
        st.timelineWindowHours === 6 ||
        st.timelineWindowHours === 24
      ) {
        this.timelineWindowHours = st.timelineWindowHours;
      }
      if (typeof st.timelineStyle === "string") {
        this.timelineStyle = normalizeTimelineStyleMode(st.timelineStyle);
        this.persistTimelineStyleMemento();
      }
      if (typeof st.timelineUnit === "string") {
        this.timelineUnit = normalizeTimelineUnitMode(st.timelineUnit);
        this.persistTimelineUnitMemento();
      }
      if (typeof st.quotaCollapsed === "boolean") {
        this.quotaCollapsed = st.quotaCollapsed;
      }
      if (typeof st.roundtablesCollapsed === "boolean") {
        this.roundtablesSectionCollapsedOverride = st.roundtablesCollapsed;
        this.persistRoundtablesCollapsedMemento();
      }
      if (Array.isArray(st.collapsedTaskIds)) {
        this.collapsedTaskNodes.clear();
        for (const id of st.collapsedTaskIds) {
          if (typeof id === "string" && id.trim()) {
            const clean = id.trim();
            this.collapsedTaskNodes.add(clean);
            this.treeExpandOverrides.set(taskTreeNodeKey(clean), false);
          }
        }
      }
      if (Array.isArray(st.collapsedNodeKeys)) {
        for (const key of st.collapsedNodeKeys) {
          if (typeof key === "string" && key.trim()) {
            this.treeExpandOverrides.set(key.trim(), false);
          }
        }
      }
    }

    webviewPanel.title = MonitorPanelManager.panelTitle;
    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")],
    };
    this.bindPanel(webviewPanel);
    this.refresh();
    this.ensureRosterLoaded(true);
    this.startElapsedTimer();
    void this.refreshUsage({ refreshAgy: false });
    this.startUsageTimer();
  }

  private collectAllMonitorRows(vm: MonitorViewModel): MonitorTaskRowModel[] {
    const rows: MonitorTaskRowModel[] = [...vm.attentionRows];
    const walk = (node: MonitorTaskTreeNode): void => {
      rows.push(node.row);
      for (const child of node.children) {
        walk(child);
      }
    };
    for (const group of vm.runningGroups) {
      for (const root of group.taskTree) {
        walk(root);
      }
    }
    for (const row of vm.finishedRows) {
      rows.push(row);
    }
    return rows;
  }

  private computePulseTaskIds(
    vm: MonitorViewModel,
    initialLoad: boolean
  ): string[] {
    const allRows = this.collectAllMonitorRows(vm);
    const nextSignatures = new Map<string, string>();
    const newPulses: string[] = [];

    for (const row of allRows) {
      nextSignatures.set(row.taskId, row.eventSignature);
      if (this.hasPrimedEventSignatures && row.status === "running") {
        const prevSig = this.lastEventSignatures.get(row.taskId);
        if (prevSig !== undefined && prevSig !== row.eventSignature) {
          newPulses.push(row.taskId);
        }
      }
    }

    this.lastEventSignatures.clear();
    for (const [k, v] of nextSignatures.entries()) {
      this.lastEventSignatures.set(k, v);
    }
    this.hasPrimedEventSignatures = true;

    if (initialLoad) {
      this.pendingPulseTaskIds.clear();
      return [];
    }

    if (this.webviewReady) {
      const combined = new Set<string>([
        ...this.pendingPulseTaskIds,
        ...newPulses,
      ]);
      this.pendingPulseTaskIds.clear();
      return [...combined];
    }

    for (const id of newPulses) {
      this.pendingPulseTaskIds.add(id);
    }
    return [...newPulses];
  }

  private resolveTaskBadgeSpec(
    status: TaskStatus,
    opts: {
      inFinishedFold?: boolean;
      isUserOwned: boolean;
      waitingChildLabel?: string | null;
      workStatusWord?: string;
      runningChildrenCount?: number;
      statusLabel?: string;
    }
  ): StatusBadgeSpec {
    const runningKids = Math.max(0, Math.trunc(opts.runningChildrenCount ?? 0));
    if (opts.waitingChildLabel || opts.workStatusWord === "调度中") {
      return getStatusBadgeSpec("waiting_child", {
        runningChildrenCount: Math.max(1, runningKids),
        fullLabelOverride:
          opts.waitingChildLabel || `调度中（${Math.max(1, runningKids)} 运行中）`,
      });
    }
    switch (status) {
      case "running":
        return getStatusBadgeSpec("running", {
          fullLabelOverride: opts.statusLabel || "运行中",
        });
      case "queued":
        return getStatusBadgeSpec("queued", {
          fullLabelOverride: opts.statusLabel || "排队",
        });
      case "waiting_approval":
        return getStatusBadgeSpec("waiting_approval", {
          fullLabelOverride: opts.statusLabel || "待审批",
          shortWordOverride: "待审批",
        });
      case "waiting_user":
        return getStatusBadgeSpec("waiting_user", {
          fullLabelOverride: opts.statusLabel || "等你回复",
          shortWordOverride: "等你回复",
        });
      case "completed":
        return getStatusBadgeSpec("completed", {
          fullLabelOverride: opts.statusLabel || "已完成",
        });
      case "taken_over":
        return getStatusBadgeSpec("completed", {
          fullLabelOverride: opts.statusLabel || "已接管",
        });
      case "cancelled":
        return getStatusBadgeSpec("cancelled", {
          fullLabelOverride: opts.statusLabel || "已取消",
        });
      case "failed":
        if (opts.inFinishedFold || opts.isUserOwned) {
          return getStatusBadgeSpec("failed", {
            fullLabelOverride: "失败",
          });
        }
        if (runningKids > 0) {
          return getStatusBadgeSpec("waiting_child", {
            runningChildrenCount: runningKids,
          });
        }
        return getStatusBadgeSpec("idle");
      default:
        return getStatusBadgeSpec("idle");
    }
  }

  private resolveConversationBadgeSpec(
    statusKind: string,
    statusDetail: string
  ): StatusBadgeSpec | undefined {
    if (statusKind === "running") {
      return getStatusBadgeSpec("running", {
        fullLabelOverride: statusDetail || "运行中",
      });
    }
    if (statusKind === "waiting_for_approval") {
      return getStatusBadgeSpec("waiting_approval", {
        fullLabelOverride: statusDetail || "待审批",
        shortWordOverride: "待审批",
      });
    }
    if (statusKind === "your_turn") {
      return getStatusBadgeSpec("waiting_user", {
        fullLabelOverride: statusDetail || "等你回复",
        shortWordOverride: "等你回复",
      });
    }
    if (statusKind === "idle") {
      return getStatusBadgeSpec("idle");
    }
    return undefined;
  }

  private renderS1BadgeMarkup(
    spec: StatusBadgeSpec | undefined,
    fallbackText?: string
  ): string {
    if (spec) {
      if (spec.hideBadge) {
        return "";
      }
      const cls = `s1-badge s1-tone-${spec.tone} s1-kind-${spec.kind}`;
      if (spec.isRunningAnimated) {
        return `<span class="${cls} s1-running" title="${escapeHtml(
          spec.fullLabel
        )}" aria-label="${escapeHtml(
          spec.fullLabel
        )}"><span class="s1-dots" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span><span class="s1-static-ellipsis" aria-hidden="true">…</span></span>`;
      }
      return `<span class="${cls}" title="${escapeHtml(
        spec.fullLabel
      )}" aria-label="${escapeHtml(spec.fullLabel)}">${escapeHtml(
        spec.text
      )}</span>`;
    }
    const clean = (fallbackText || "").trim();
    return clean ? `<span class="state">${escapeHtml(clean)}</span>` : "";
  }

  private toRowPayload(row: MonitorTaskRowModel): MonitorWebviewRowPayload {
    const cliName = getCanonicalCliLabel(row.cli);
    const inFinished = row.section === "finished";
    const statusBadge = this.resolveTaskBadgeSpec(row.status, {
      inFinishedFold: inFinished,
      isUserOwned: row.isUserOwned,
      waitingChildLabel: row.waitingChildLabel,
      workStatusWord: row.workStatusWord,
      statusLabel: row.statusLabel,
    });
    const suppressFailIcon =
      !inFinished && !row.isUserOwned && row.status === "failed";
    return {
      taskId: row.taskId,
      section: row.section,
      cardId: row.cardGroupId,
      cardName: row.cardName,
      nickname: cliName,
      cliLabel: cliName,
      model: sanitizeSecondaryModelDisplay(row.model),
      title: row.title,
      status: row.status,
      iconKey: suppressFailIcon ? "cancelled" : row.iconKey,
      statusLabel: statusBadge.hideBadge ? "" : statusBadge.fullLabel,
      statusBadge,
      isUserOwned: row.isUserOwned,
      isUnread: row.isUnread,
      elapsedText: row.elapsedText,
      lastEventText: row.lastEventText,
      parentHintTitle: row.parentHintTitle,
      tooltip: row.tooltip,
      partialPermissionDenied: row.partialPermissionDenied,
      permissionWarning: row.permissionWarning,
      usage: row.usage ?? null,
      policyDeniedDeepLink: row.policyDeniedDeepLink ?? null,
      etaSummaryText: row.etaSummaryText ?? null,
      isOverdue: row.isOverdue,
      overrunText: row.overrunText ?? null,
      suspectedStall: row.suspectedStall,
      deadlineAt: row.deadlineAt ?? null,
      extensionsCount: row.extensionsCount,
      inboxUnackedCount: row.inboxUnackedCount,
      inboxDeliveredCount: row.inboxDeliveredCount,
      inboxTotalCount: row.inboxTotalCount,
      inboxLastDeliveredAt: row.inboxLastDeliveredAt ?? null,
      inboxLastDeliveredTimeText: row.inboxLastDeliveredTimeText ?? null,
      inboxHoverText: row.inboxHoverText ?? "",
      canSendMessage: row.canSendMessage,
    };
  }

  private toTreeNodePayload(
    node: MonitorTaskTreeNode
  ): MonitorWebviewRowPayload {
    const base = this.toRowPayload(node.row);
    if (node.children.length > 0) {
      base.children = node.children.map((c) => this.toTreeNodePayload(c));
    }
    return base;
  }

  private toMonitorTaskTreePayload(
    node: MonitorTaskTreeNode,
    cardId: string | null,
    cardName: string,
    opts?: { inFinishedFold?: boolean }
  ): MonitorWebviewTreeNodePayload {
    const row = node.row;
    const inFinishedFold = Boolean(opts?.inFinishedFold);
    const cliName = getCanonicalCliLabel(row.cli);
    const selfRunning = row.status === "running" ? 1 : 0;
    const selfActive =
      row.status === "running" ||
      row.status === "queued" ||
      row.status === "waiting_approval" ||
      row.status === "waiting_user"
        ? 1
        : 0;
    const childRunningCount = Math.max(
      0,
      (node.subtreeActiveCounts?.running ?? 0) - selfRunning
    );
    const childActiveCount = Math.max(
      0,
      (node.subtreeActiveCounts?.totalActive ?? 0) - selfActive
    );
    const statusBadge = this.resolveTaskBadgeSpec(row.status, {
      inFinishedFold,
      isUserOwned: row.isUserOwned,
      waitingChildLabel: row.waitingChildLabel,
      workStatusWord: row.workStatusWord,
      runningChildrenCount: childRunningCount || childActiveCount,
      statusLabel: row.statusLabel,
    });
    const suppressFailIcon =
      !inFinishedFold && !row.isUserOwned && row.status === "failed";
    return {
      kind: "task",
      nodeKey: node.nodeKey ?? taskTreeNodeKey(row.taskId),
      taskId: row.taskId,
      workId: row.workId,
      section: row.section,
      cardId: cardId ?? row.cardGroupId,
      cardName: cardName || row.cardName,
      nickname: cliName,
      cli: row.cli,
      cliLabel: cliName,
      role: row.role,
      model: sanitizeSecondaryModelDisplay(row.model),
      title: row.title,
      status: row.status,
      iconKey: suppressFailIcon ? "cancelled" : row.iconKey,
      statusLabel: statusBadge.hideBadge ? "" : statusBadge.fullLabel,
      statusBadge,
      statusTone:
        !inFinishedFold && !row.isUserOwned && row.status === "failed"
          ? "muted"
          : row.statusTone,
      isUnread: row.isUnread,
      showBubbledUnreadDot: Boolean(node.showBubbledUnreadDot),
      isExpanded: node.isExpanded ?? true,
      hasChildren: node.children.length > 0,
      descendantCountsPart: node.descendantCountsPart || "",
      descendantChipText: node.descendantChipText || "",
      descendantHasAttention: Boolean(node.descendantHasAttention),
      elapsedText: row.elapsedText,
      lastEventText: row.lastEventText,
      parentHintTitle: row.parentHintTitle,
      sourceParentTitle: node.sourceParentTitle ?? null,
      isCardDirectRoot: Boolean(node.isCardDirectRoot),
      tooltip: row.tooltip,
      partialPermissionDenied: row.partialPermissionDenied,
      permissionWarning: row.permissionWarning,
      usage: row.usage ?? null,
      policyDeniedDeepLink: row.policyDeniedDeepLink ?? null,
      etaSummaryText: row.etaSummaryText ?? null,
      isOverdue: row.isOverdue,
      overrunText: row.overrunText ?? null,
      suspectedStall: row.suspectedStall,
      deadlineAt: row.deadlineAt ?? null,
      extensionsCount: row.extensionsCount,
      inboxUnackedCount: row.inboxUnackedCount,
      inboxDeliveredCount: row.inboxDeliveredCount,
      inboxTotalCount: row.inboxTotalCount,
      inboxLastDeliveredAt: row.inboxLastDeliveredAt ?? null,
      inboxLastDeliveredTimeText: row.inboxLastDeliveredTimeText ?? null,
      inboxHoverText: row.inboxHoverText ?? "",
      canSendMessage: row.canSendMessage,
      canSendUnified: row.canSendUnified,
      hasExecutingRound: row.hasExecutingRound,
      executingRoundId: row.executingRoundId,
      roundBadgeText: row.roundBadgeText,
      queuedRoundCount: row.queuedRoundCount,
      workInferred: row.workInferred,
      lineageTags: row.lineageTags,
      waitingChildLabel: row.waitingChildLabel,
      nativeParallelHidden: row.nativeParallelHidden,
      rounds: row.rounds,
      roundsExpanded: this.expandedWorkRounds.has(row.workId),
      highlightedRoundId: this.highlightedRoundId,
      isUserOwned: row.isUserOwned,
      inFinishedFold,
      children:
        node.children.length > 0
          ? node.children.map((c) =>
              this.toMonitorTaskTreePayload(c, cardId, cardName, opts)
            )
          : undefined,
    };
  }

  private toMonitorFinishedSummaryPayload(opts: {
    nodeKey: string;
    cardId: string | null;
    cardName: string;
    count: number;
    failedCount: number;
    unreadCount: number;
    isExpanded: boolean;
    showBubbledUnread: boolean;
    tasks: readonly MonitorTaskTreeNode[];
    isCardDirect?: boolean;
  }): MonitorWebviewTreeNodePayload {
    return {
      kind: "finished_summary",
      nodeKey: opts.nodeKey,
      cardId: opts.cardId,
      cardName: opts.cardName,
      nickname: "",
      cliLabel: "",
      model: "",
      title: `已完成 (${opts.count})`,
      status: "finished",
      iconKey: "archive",
      statusLabel: "",
      isUnread: false,
      showBubbledUnreadDot: opts.showBubbledUnread,
      isExpanded: opts.isExpanded,
      hasChildren: opts.count > 0,
      elapsedText: "",
      lastEventText: "",
      parentHintTitle: null,
      isCardDirectRoot: Boolean(opts.isCardDirect),
      tooltip: `已完成 (${opts.count})${
        opts.unreadCount > 0 ? ` · ${opts.unreadCount} 未读` : ""
      }`,
      finishedCount: opts.count,
      finishedFailedCount: 0,
      finishedUnreadCount: opts.unreadCount,
      children: opts.tasks.map((t) =>
        this.toMonitorTaskTreePayload(t, opts.cardId, opts.cardName, {
          inFinishedFold: true,
        })
      ),
    };
  }

  private toMonitorConversationPayload(
    conv: MonitorConversationNodeModel,
    cardName: string
  ): MonitorWebviewTreeNodePayload {
    const children: MonitorWebviewTreeNodePayload[] = conv.activeTaskTree.map(
      (n) => this.toMonitorTaskTreePayload(n, conv.cardId, cardName)
    );
    if (conv.finishedCount > 0) {
      children.push(
        this.toMonitorFinishedSummaryPayload({
          nodeKey: conv.finishedNodeKey,
          cardId: conv.cardId,
          cardName,
          count: conv.finishedCount,
          failedCount: conv.finishedFailedCount,
          unreadCount: conv.finishedUnreadCount,
          isExpanded: conv.finishedExpanded,
          showBubbledUnread: conv.finishedShowBubbledUnread,
          tasks: conv.finishedTaskTree,
        })
      );
    }
    const convBadge = this.resolveConversationBadgeSpec(
      conv.ownStatusKind,
      conv.ownStatusDetail || conv.ownStatusLabel
    );
    return {
      kind: "conversation",
      nodeKey: conv.nodeKey,
      sessionKey: conv.sessionKey,
      cardId: conv.cardId,
      cardName,
      nickname: conv.cliLabel,
      cli: conv.cli,
      cliLabel: conv.cliLabel,
      model: "",
      title: conv.label,
      status: conv.ownStatusKind,
      iconKey: "conversation",
      statusLabel: convBadge
        ? convBadge.hideBadge
          ? ""
          : convBadge.fullLabel
        : conv.ownStatusLabel,
      statusBadge: convBadge,
      statusTone: conv.ownStatusTone,
      isClosed: conv.isClosed,
      isUnread: conv.ownShowBlueDot,
      hasMainUnseenReply: Boolean(conv.hasMainUnseenReply),
      showBubbledUnreadDot: conv.showBubbledUnreadDot,
      isExpanded: conv.isExpanded,
      hasChildren: children.length > 0,
      descendantCountsPart: conv.descendantCountsPart,
      descendantChipText: conv.descendantChipText,
      descendantHasAttention: conv.descendantHasAttention,
      elapsedText: conv.elapsedText || "",
      lastEventText: conv.lastEventText,
      parentHintTitle: null,
      tooltip: conv.tooltip,
      children,
    };
  }

  private buildCardGroupPayload(
    g: MonitorCardGroupModel
  ): MonitorWebviewCardGroupPayload {
    const nodes: MonitorWebviewTreeNodePayload[] = [
      ...g.conversations.map((c) =>
        this.toMonitorConversationPayload(c, g.cardName)
      ),
      ...g.cardDirectActiveTree.map((n) =>
        this.toMonitorTaskTreePayload(n, g.cardId, g.cardName)
      ),
    ];
    if (g.cardDirectFinishedCount > 0) {
      nodes.push(
        this.toMonitorFinishedSummaryPayload({
          nodeKey: g.cardDirectFinishedNodeKey,
          cardId: g.cardId,
          cardName: g.cardName,
          count: g.cardDirectFinishedCount,
          failedCount: g.cardDirectFinishedFailedCount,
          unreadCount: g.cardDirectFinishedUnreadCount,
          isExpanded: g.cardDirectFinishedExpanded,
          showBubbledUnread: g.cardDirectFinishedShowBubbledUnread,
          tasks: g.cardDirectFinishedTree,
          isCardDirect: g.cardId !== null,
        })
      );
    }
    return {
      groupKey: g.groupKey,
      cardId: g.cardId,
      cardName: g.cardName,
      runningCount: g.runningCount,
      queuedCount: g.queuedCount,
      attentionCount: g.attentionCount,
      finishedCount: g.finishedCount,
      totalCount: g.totalCount,
      nodes,
    };
  }

  private collectCollapsedKeysFromCardGroups(
    groups: readonly MonitorWebviewCardGroupPayload[]
  ): { collapsedTaskIds: string[]; collapsedNodeKeys: string[] } {
    const taskIds = new Set<string>(this.collapsedTaskNodes);
    const nodeKeys: string[] = [];
    const walk = (n: MonitorWebviewTreeNodePayload): void => {
      if (n.hasChildren && !n.isExpanded) {
        nodeKeys.push(n.nodeKey);
        if (n.kind === "task" && n.taskId) {
          taskIds.add(n.taskId);
        }
      } else if (n.kind === "task" && n.taskId && n.hasChildren && n.isExpanded) {
        // Explicit expanded overrides stale collapsedTaskNodes entry if resolved open
        if (!this.collapsedTaskNodes.has(n.taskId)) {
          taskIds.delete(n.taskId);
        }
      }
      if (n.children) {
        for (const ch of n.children) {
          walk(ch);
        }
      }
    };
    for (const g of groups) {
      for (const n of g.nodes) {
        walk(n);
      }
    }
    return {
      collapsedTaskIds: [...taskIds],
      collapsedNodeKeys: nodeKeys,
    };
  }

  private compactTimelineForWire(
    timeline: MonitorTimelineViewModel | undefined,
    isInitialHtml: boolean
  ): MonitorTimelineViewModel | undefined {
    if (!timeline) {
      return timeline;
    }
    if (isInitialHtml || !this.webviewReady) {
      this.sentMainProfileRevisions.clear();
    }
    const canElide = !isInitialHtml && this.webviewReady;
    const nextSent = new Map<string, string>();
    const compactHeatProfile = (
      hp: MonitorTimelineHeatProfile | null | undefined
    ): MonitorTimelineHeatProfile | null => {
      if (!hp) {
        return null;
      }
      const revKey = `${hp.sessionKey}|${timeline.windowHours}|${hp.profileRevision}`;
      nextSent.set(hp.sessionKey, revKey);
      if (
        canElide &&
        this.sentMainProfileRevisions.get(hp.sessionKey) === revKey
      ) {
        // Numeric buckets unchanged since last postMessage -> omit array, webview reuses cached profile
        return { ...hp, buckets: [] };
      }
      return hp;
    };
    const compactLanes = timeline.lanes.map((lane) => ({
      ...lane,
      rows: lane.rows.map((row) => {
        const wireHeat = compactHeatProfile(row.heatProfile);
        return {
          ...row,
          usage: null,
          heatProfile: wireHeat,
          segments: row.segments.map((seg) => ({
            ...seg,
            usage: null,
            heatProfile: seg.heatProfile ? compactHeatProfile(seg.heatProfile) : undefined,
            consumption: seg.consumption
              ? ({
                  cli: seg.consumption.cli,
                  quality: seg.consumption.quality,
                  observationQuality: seg.consumption.observationQuality,
                  level: seg.consumption.level,
                  weightedTokens: seg.consumption.weightedTokens,
                  weightedTokensPerMin: seg.consumption.weightedTokensPerMin,
                  costPerMinUsd: seg.consumption.costPerMinUsd,
                  quotaPctPerHour: seg.consumption.quotaPctPerHour ?? null,
                  quotaPctPer1mWt: seg.consumption.quotaPctPer1mWt ?? null,
                  quotaCalibrationUnit: seg.consumption.quotaCalibrationUnit ?? null,
                  quotaKPerUnit: seg.consumption.quotaKPerUnit ?? null,
                  quotaFallbackReason: seg.consumption.quotaFallbackReason ?? null,
                } as typeof seg.consumption)
              : seg.consumption,
          })),
        };
      }),
    }));
    this.sentMainProfileRevisions.clear();
    if (isInitialHtml || this.webviewReady) {
      for (const [k, v] of nextSent.entries()) {
        this.sentMainProfileRevisions.set(k, v);
      }
    }
    return {
      ...timeline,
      lanes: compactLanes,
    };
  }

  private ensureRoundtableInspectLoaded(rtId: string, revision: number): void {
    const cached = this.roundtableInspectCache.get(rtId);
    if (cached && cached.revision === revision) {
      return;
    }
    if (
      this.roundtableInspectInFlight.has(rtId) ||
      typeof this.hubClient.roundtableInspect !== "function"
    ) {
      return;
    }
    const p = (async () => {
      try {
        const res = await this.hubClient.roundtableInspect(rtId, { noSync: true });
        if (!this.disposed && res && res.ok) {
          this.roundtableInspectCache.set(rtId, {
            revision: Number(res.roundtable?.revision ?? revision),
            data: res,
          });
          if (this.isPanelVisible()) {
            this.scheduleRefresh();
          } else {
            this.refreshDeferred = true;
          }
        }
      } catch {
        // Non-fatal: index summary still renders truthfully
      } finally {
        this.roundtableInspectInFlight.delete(rtId);
      }
    })();
    this.roundtableInspectInFlight.set(rtId, p);
  }

  async refreshRoundtableDetails(): Promise<void> {
    const state = this.hubClient.readSnapshot().state;
    for (const rt of Object.values(state.roundtables ?? {})) {
      if (rt && rt.roundtable_id) {
        this.ensureRoundtableInspectLoaded(rt.roundtable_id, Number(rt.revision ?? 0));
      }
    }
    if (this.roundtableInspectInFlight.size > 0) {
      await Promise.allSettled(Array.from(this.roundtableInspectInFlight.values()));
    }
  }

  private buildRoundtablesPayloadSection(state: HubState): {
    signature: string;
    items: RoundtableUiModel[];
    html: string;
    collapsed: boolean;
    collapsedOverride: boolean | null;
    runningCount: number;
    attentionCount: number;
    summaryText: string;
    summaryHtml: string;
    includedTaskIds: string[];
    includedWorkIds: string[];
  } {
    const inspectMap = new Map<string, RoundtableInspectSuccessResult>();
    for (const rt of Object.values(state.roundtables ?? {})) {
      if (!rt || !rt.roundtable_id) continue;
      const rev = Number(rt.revision ?? 0);
      const cached = this.roundtableInspectCache.get(rt.roundtable_id);
      if (cached) {
        inspectMap.set(rt.roundtable_id, cached.data);
      }
      if (!cached || cached.revision !== rev) {
        this.ensureRoundtableInspectLoaded(rt.roundtable_id, rev);
      }
    }
    const items = buildAllRoundtableUiModels(
      state,
      inspectMap,
      this.lastUsageSnapshot
    );
    const { taskIds, workIds } = collectRoundtableIncludedIds(items);
    const usagePricingSig =
      this.lastUsageSnapshot && this.lastUsageSnapshot.ok
        ? `${this.lastUsageSnapshot.pricing?.pricing_revision ?? ""}:${Object.keys(
            this.lastUsageSnapshot.pricing?.negative_cache ?? {}
          ).length}`
        : "";
    const uiParts = items.map(
      (it) =>
        `${it.roundtableId}:${it.revision}:${this.expandedRoundtables.has(it.roundtableId) ? 1 : 0}:${
          this.roundtableTabs.get(it.roundtableId) ?? "discussion"
        }:${this.roundtableSelectedParticipant.get(it.roundtableId) ?? ""}:${
          inspectMap.has(it.roundtableId) ? 1 : 0
        }`
    );
    const signature = `${computeRoundtableSignature(state)}::${usagePricingSig}::${uiParts.join(",")}`;
    const html = items
      .map((it) =>
        renderRoundtableBlockHtml(it, {
          expanded: this.expandedRoundtables.has(it.roundtableId),
          activeTab: this.roundtableTabs.get(it.roundtableId) ?? "discussion",
          selectedParticipantId: this.roundtableSelectedParticipant.get(it.roundtableId),
          surface: "monitor",
        })
      )
      .join("");
    const collapsed = this.isRoundtablesSectionCollapsed(items);
    const summary = summarizeRoundtablesSection(items);
    return {
      signature,
      items,
      html,
      collapsed,
      collapsedOverride: this.roundtablesSectionCollapsedOverride,
      runningCount: summary.runningCount,
      attentionCount: summary.attentionCount,
      summaryText: summary.summaryText,
      summaryHtml: summary.summaryHtml,
      includedTaskIds: Array.from(taskIds),
      includedWorkIds: Array.from(workIds),
    };
  }

  private buildStatePayload(
    vm: MonitorViewModel,
    pulseTaskIds: string[],
    isInitialHtml = false
  ): MonitorWebviewStatePayload {
    this.stateVersion += 1;
    const cardGroups = vm.cardGroups.map((g) => this.buildCardGroupPayload(g));
    const { collapsedTaskIds, collapsedNodeKeys } =
      this.collectCollapsedKeysFromCardGroups(cardGroups);
    const locateTaskId = this.pendingLocateTaskId;
    this.pendingLocateTaskId = null;
    const rtState = vm.ownership.sourceState ?? this.hubClient.readSnapshot().state;
    const rtSec = this.buildRoundtablesPayloadSection(rtState);
    const nowMs = this.options?.nowProvider ? this.options.nowProvider() : Date.now();
    const turns24hByCard = buildCardTurns24hMap(rtState, this.lastUsageSnapshot);

    const scheduleAsyncPromptRefresh = (): void => {
      if (this.disposed || this.promptRefreshTimer) {
        return;
      }
      this.promptRefreshTimer = setTimeout(() => {
        this.promptRefreshTimer = null;
        if (!this.disposed && this.panel) {
          this.refresh();
        }
      }, 60);
      (this.promptRefreshTimer as { unref?: () => void }).unref?.();
    };
    const useAsyncPrompt =
      typeof this.hubClient.getLatestUserPromptCachedOrSchedule === "function";
    const resolveRealLatestPrompt = (sess: {
      cli?: string;
      transcript_path?: string | null;
      extra?: Record<string, unknown> | null;
    }): string => {
      const cli =
        sess.cli === "codex" || sess.cli === "agy" ? sess.cli : "claude";
      if (useAsyncPrompt && sess.transcript_path) {
        const info = this.hubClient.getLatestUserPromptCachedOrSchedule(
          cli,
          sess.transcript_path,
          scheduleAsyncPromptRefresh
        );
        if (info?.previewText) {
          return info.previewText;
        }
      }
      const extraPreview =
        sess.extra && typeof sess.extra.latest_prompt_preview === "string"
          ? sess.extra.latest_prompt_preview.trim()
          : "";
      return extraPreview;
    };

    const cardOrderById: Record<string, number> = {};
    const cardsSnapshot: NonNullable<MonitorWebviewStatePayload["cardsSnapshot"]> = [];
    const promptBySessionKey = new Map<string, string>();
    for (const [sk, sess] of Object.entries(rtState.sessions ?? {})) {
      if (!sess) continue;
      promptBySessionKey.set(sk, resolveRealLatestPrompt(sess));
    }
    for (let i = 0; i < (rtState.cards ?? []).length; i++) {
      const c = rtState.cards[i];
      if (c && c.card_id) {
        const ord = typeof c.order === "number" ? c.order : i;
        cardOrderById[c.card_id] = ord;
        const convs: NonNullable<MonitorWebviewStatePayload["cardsSnapshot"]>[number]["conversations"] = [];
        for (const mKey of c.members ?? []) {
          const sess = rtState.sessions?.[mKey];
          if (!sess) continue;
          convs.push({
            sessionKey: sess.session_key,
            cli: String(sess.cli || "claude"),
            title: resolveSessionDisplayLabelFromState(rtState, sess.session_key),
            status: sess.closed ? "closed" : String(sess.status || "idle"),
            isClosed: Boolean(sess.closed || sess.status === "closed"),
            isUnread:
              !sess.closed &&
              Boolean(sess.unseen_reply || sess.status === "your_turn") &&
              isLiveLoaInteractiveSession(rtState, sess),
            turnCount:
              typeof sess.turn_count === "number" && Number.isFinite(sess.turn_count)
                ? sess.turn_count
                : null,
            latestPromptPreview: promptBySessionKey.get(sess.session_key) ?? "",
            note: String(sess.note || ""),
          });
        }
        cardsSnapshot.push({
          cardId: c.card_id,
          cardName: String(c.name || c.card_id),
          order: ord,
          conversations: convs,
        });
      }
    }
    const snapMain =
      this.lastUsageSnapshot && this.lastUsageSnapshot.ok
        ? ((this.lastUsageSnapshot.main_sessions ?? {}) as unknown as Record<
            string,
            Record<string, unknown>
          >)
        : {};
    const sessionMetaByKey: Record<
      string,
      {
        turnCount: number | null;
        latestPromptPreview: string;
        note: string;
        buckets?: Array<[number, number]>;
        bucketStepSec?: number;
      }
    > = {};
    for (const [sk, sess] of Object.entries(rtState.sessions ?? {})) {
      if (!sess) continue;
      const bInfo = extractCompactUsageBuckets(snapMain[sk]);
      sessionMetaByKey[sk] = {
        turnCount:
          typeof sess.turn_count === "number" && Number.isFinite(sess.turn_count)
            ? sess.turn_count
            : null,
        latestPromptPreview: promptBySessionKey.get(sk) ?? "",
        note: String(sess.note ?? ""),
        ...(bInfo.buckets.length > 0
          ? { buckets: bInfo.buckets, bucketStepSec: bInfo.bucketStepSec }
          : {}),
      };
    }
    const stagedByTarget: Record<string, Record<string, unknown>> = {};
    const receiptsByTarget: Record<string, Record<string, unknown>> = {};
    for (const b of Object.values(rtState.batches ?? {})) {
      if (!b || !b.target_key) continue;
      const resolvedTarget = resolveSessionDisplayLabelFromState(
        rtState,
        b.target_key,
        b.target_label
      );
      const entry = {
        batchId: b.batch_id,
        revision: b.revision ?? 1,
        targetKey: b.target_key,
        targetLabel: resolvedTarget,
        status: b.status,
        needsReconfirm: Boolean(b.needs_reconfirm),
        combinedBudgetText: b.combined_budget?.summary_text ?? "",
        canModify: b.status === "staged",
        items: (b.items ?? []).map((it) => ({
          itemId: it.item_id,
          sourceKey: it.source_key,
          sourceLabel: resolveSessionDisplayLabelFromState(
            rtState,
            it.source_key,
            it.source_label
          ),
          turnsText: it.turns?.length ? `#${it.turns.join(",")}` : "",
          modeLabel:
            it.mode === "full_qa"
              ? "问答全文"
              : it.mode === "independent_review"
              ? "独立审查"
              : "只带索引",
          canModify: b.status === "staged" && it.item_status === "staged",
        })),
      };
      if (b.status === "staged") {
        stagedByTarget[b.target_key] = entry;
      } else if (isLiveReceiptBatch(b, rtState)) {
        receiptsByTarget[b.target_key] = entry;
      }
    }
    for (const pb of Object.values(rtState.pending_receipts ?? {})) {
      if (!pb || !pb.target_key) continue;
      if (!isLiveReceiptBatch(pb, rtState)) continue;
      const resolvedTarget = resolveSessionDisplayLabelFromState(
        rtState,
        pb.target_key,
        pb.target_label
      );
      const resolvedItems = (pb.items ?? []).map((it) => ({
        itemId: it.item_id,
        sourceKey: it.source_key,
        sourceLabel: resolveSessionDisplayLabelFromState(
          rtState,
          it.source_key,
          it.source_label
        ),
        turnsText: it.turns?.length ? `#${it.turns.join(",")}` : "",
      }));
      receiptsByTarget[pb.target_key] = {
        batchId: pb.batch_id,
        revision: pb.revision ?? 1,
        targetKey: pb.target_key,
        targetLabel: resolvedTarget,
        status: pb.status,
        attachedReceiptText:
          resolvedItems.length > 0
            ? `${resolvedItems[0].sourceLabel} ${resolvedItems[0].turnsText} → ${resolvedTarget}`.trim()
            : resolvedTarget,
        canViewReceipt: true,
        canReverify: pb.status === "verifying" || pb.status === "unconfirmed",
        canDismiss: pb.status === "verifying" || pb.status === "unconfirmed",
        items: resolvedItems,
      };
    }
    const rtTabs: Record<string, string> = {};
    for (const [k, v] of this.roundtableTabs.entries()) rtTabs[k] = v;
    const rtSel: Record<string, string> = {};
    for (const [k, v] of this.roundtableSelectedParticipant.entries()) rtSel[k] = v;

    return {
      version: this.stateVersion,
      totalTaskCount: vm.totalTaskCount,
      attentionCount: vm.attentionCount,
      attentionRows: vm.attentionRows.map((r) => this.toRowPayload(r)),
      runningCount: vm.runningCount,
      queuedCount: vm.queuedCount,
      runningBreakdown: vm.runningBreakdown,
      runningGroups: vm.runningGroups.map((g) => ({
        groupKey: g.cardId ?? "__unattached__",
        cardId: g.cardId,
        cardName: g.cardName,
        totalCount: g.totalCount,
        roots: g.taskTree.map((n) => this.toTreeNodePayload(n)),
      })),
      cardGroups,
      finishedCount: vm.finishedCount,
      finishedFailedCount: vm.finishedFailedCount,
      finishedUnreadCount: vm.finishedUnreadCount,
      finishedExpanded: vm.finishedExpanded,
      compact: this.compactMode,
      collapsedTaskIds,
      collapsedNodeKeys,
      locateTaskId,
      // P2: trim redundant 1,000-row finishedRows duplicate from webview wire payload
      finishedRows: [],
      pulseTaskIds,
      timelineWindowHours: this.timelineWindowHours,
      timelineStyle: this.timelineStyle,
      timelineUnit: this.timelineUnit,
      timeline: this.compactTimelineForWire(vm.timeline, isInitialHtml),
      quota: vm.quota,
      roundtablesSignature: rtSec.signature,
      roundtablesCount: rtSec.items.length,
      roundtablesRunningCount: rtSec.runningCount,
      roundtablesAttentionCount: rtSec.attentionCount,
      roundtablesSummaryText: rtSec.summaryText,
      roundtablesSummaryHtml: rtSec.summaryHtml,
      roundtablesCollapsed: rtSec.collapsed,
      roundtablesCollapsedOverride: rtSec.collapsedOverride,
      roundtablesHtml: rtSec.html,
      roundtables: rtSec.items,
      roundtablesIncludedTaskIds: rtSec.includedTaskIds,
      roundtablesIncludedWorkIds: rtSec.includedWorkIds,
      paused: Boolean(rtState.paused),
      nowMs,
      turns24hByCard,
      cardOrderById,
      cardsSnapshot,
      sessionMetaByKey,
      stagedByTarget,
      receiptsByTarget,
      roster: this.cachedRosterEntries,
      supportsDelegation: getExtensionPlatform().supportsBackgroundDelegation(),
      roundtableUi: {
        expandedIds: Array.from(this.expandedRoundtables),
        tabs: rtTabs,
        selectedParticipants: rtSel,
      },
    };
  }

  private computeStateOwnershipKey(
    state: HubState,
    unreadTaskIds: readonly string[]
  ): string {
    // Section 17.2: exclude global state.updated_at; key strictly on fields that affect ownership/tree structure.
    let hash = 2166136261;
    const feed = (s: string): void => {
      for (let i = 0; i < s.length; i++) {
        hash ^= s.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
    };
    const cards = Array.isArray(state.cards) ? state.cards : [];
    feed(`c:${cards.length}`);
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      if (!c) continue;
      feed(`|${c.card_id}:${c.order ?? i}:${(c.members ?? []).join(",")}`);
    }
    const works = state.works ?? {};
    const workList = Object.values(works);
    feed(`|w:${workList.length}`);
    for (let i = 0; i < workList.length; i++) {
      const w = workList[i];
      if (!w) continue;
      feed(
        `|${w.work_id}:${w.card_id ?? ""}:${w.owner_work_id ?? ""}:${w.owner_ref?.kind ?? ""}:${w.owner_ref?.id ?? ""}:${w.owner_ref?.session_key ?? ""}:${(w.round_ids ?? []).join(",")}:${(w.queue ?? []).length}`
      );
    }
    const tasks = Object.values(state.tasks ?? {});
    feed(`|t:${tasks.length}`);
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i];
      if (!t) continue;
      feed(
        `|${t.task_id}:${t.work_id ?? ""}:${t.card_id ?? ""}:${t.parent_task_id ?? ""}:${t.parent_session_key ?? ""}:${t.owner_work_id ?? ""}:${t.owner_ref?.kind ?? ""}:${t.owner_ref?.id ?? ""}:${t.owner_ref?.session_key ?? ""}:${t.status}:${t.sub_state ?? ""}:${t.ended_at ?? ""}:${t.created_at ?? ""}:${(t.followups ?? []).length}`
      );
    }
    const sessions = Object.values(state.sessions ?? {});
    feed(`|s:${sessions.length}`);
    for (let i = 0; i < sessions.length; i++) {
      const s = sessions[i];
      if (!s) continue;
      feed(`|${s.session_key}:${s.closed ? 1 : 0}:${s.task_id ?? ""}:${s.term_id ?? ""}:${s.binding_source ?? ""}`);
    }
    const terminals = Object.values(state.terminals ?? {});
    feed(`|tm:${terminals.length}`);
    for (let i = 0; i < terminals.length; i++) {
      const tm = terminals[i];
      if (!tm) continue;
      feed(`|${tm.term_id}:${tm.closed ? 1 : 0}:${tm.binding_state}:${tm.session_key ?? ""}:${tm.card_id ?? ""}`);
    }
    feed(`|u:${unreadTaskIds.join(",")}`);
    feed(`|${computeRoundtableSignature(state)}`);
    return `own:${cards.length}:${workList.length}:${tasks.length}:${sessions.length}:${hash >>> 0}`;
  }

  private computePresentationKey(
    state: HubState,
    ownershipKey: string
  ): string {
    let presHash = 2166136261;
    const feed = (s: string): void => {
      for (let i = 0; i < s.length; i++) {
        presHash ^= s.charCodeAt(i);
        presHash = Math.imul(presHash, 16777619);
      }
    };
    const tasks = Object.values(state.tasks ?? {});
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i];
      if (!t) continue;
      const inbox = Array.isArray(t.inbox) ? t.inbox : [];
      let delivered = 0;
      let lastDel = "";
      for (let j = 0; j < inbox.length; j++) {
        const d = inbox[j]?.delivered_at;
        if (d) {
          delivered += 1;
          if (d > lastDel) lastDel = d;
        }
      }
      feed(
        `|${t.task_id}:${t.updated_at ?? ""}:${t.title ?? ""}:${t.usage?.captured_at ?? ""}:${t.usage?.frozen ? 1 : 0}:${t.usage?.cost_usd ?? ""}:${t.deadline_at ?? ""}:${t.attention_event_id ?? ""}:${inbox.length}:${delivered}:${lastDel}`
      );
    }
    const sessions = Object.values(state.sessions ?? {});
    for (let i = 0; i < sessions.length; i++) {
      const s = sessions[i];
      if (!s) continue;
      feed(
        `|${s.session_key}:${s.status}:${s.updated_at ?? ""}:${s.label ?? ""}:${s.user_label ?? ""}:${s.unseen_reply ? 1 : 0}:${s.approval_pending ? 1 : 0}:${s.last_event_at ?? ""}`
      );
    }
    const usageKey = `${
      this.lastUsageSnapshot && this.lastUsageSnapshot.ok
        ? `${this.lastUsageSnapshot.captured_at}|${this.lastUsageSnapshot.pricing?.pricing_revision ?? ""}`
        : "none"
    }|ret:${this.usageRetainedOnError ? 1 : 0}|err:${this.usageErrorMessage ?? ""}`;
    const ovParts: string[] = [];
    for (const [k, v] of this.treeExpandOverrides.entries()) {
      ovParts.push(`${k}=${v ? 1 : 0}`);
    }
    const trParts: string[] = [];
    for (const [k, v] of this.transientExpandOverrides.entries()) {
      trParts.push(`${k}=${v ? 1 : 0}`);
    }
    return [
      ownershipKey,
      `p:${presHash >>> 0}`,
      usageKey,
      this.finishedExpanded ? 1 : 0,
      this.compactMode ? 1 : 0,
      this.timelineWindowHours,
      this.scoreWindowHours,
      this.quotaCollapsed ? 1 : 0,
      this.roundtablesSectionCollapsedOverride === null
        ? "auto"
        : this.roundtablesSectionCollapsedOverride
        ? 1
        : 0,
      ovParts.join(";"),
      trParts.join(";"),
      Array.from(this.expandedWorkRounds).join(";"),
      Array.from(this.expandedRoundtables).sort().join(";"),
      Array.from(this.roundtableTabs.entries()).map(([k, v]) => `${k}=${v}`).sort().join(";"),
      Array.from(this.roundtableSelectedParticipant.entries()).map(([k, v]) => `${k}=${v}`).sort().join(";"),
      Array.from(this.roundtableInspectCache.entries()).map(([k, v]) => `${k}@${v.revision}`).sort().join(";"),
      this.highlightedRoundId ?? "",
      this.pendingLocateTaskId ?? "",
      this.cachedRosterEntries.length,
    ].join("#");
  }

  private resolveCandidatePathsForTask(
    task: TaskRecord,
    state: HubState
  ): string[] {
    const paths: string[] = [];
    const logTrim = typeof task.log_path === "string" ? task.log_path.trim() : "";
    if (logTrim) {
      paths.push(logTrim);
    }
    const sess = findLinkedSessionForTask(task, state);
    const tpath =
      typeof sess?.transcript_path === "string" ? sess.transcript_path.trim() : "";
    if (tpath) {
      paths.push(tpath);
      if (sess?.cli === "agy" && path.basename(tpath) === "transcript.jsonl") {
        paths.push(path.join(path.dirname(tpath), "transcript_full.jsonl"));
      }
    }
    return paths;
  }

  private scheduleAsyncPathStat(filePath: string, nowMs: number): void {
    const cacheKey = path.resolve(filePath).toLowerCase();
    const existing = this.pathActivityCache.get(cacheKey);
    if (
      existing?.inFlight ||
      this.activeAsyncStatCount >= MonitorPanelManager.ASYNC_STAT_MAX_CONCURRENCY
    ) {
      return;
    }
    const entry = existing ?? { mtimeMs: null, checkedAtMs: 0, inFlight: false };
    entry.inFlight = true;
    this.pathActivityCache.set(cacheKey, entry);
    this.activeAsyncStatCount += 1;
    void fs.promises
      .stat(filePath)
      .then((st) => {
        const m = st.isFile() && Number.isFinite(st.mtimeMs) ? st.mtimeMs : null;
        this.pathActivityCache.set(cacheKey, {
          mtimeMs: m,
          checkedAtMs: Date.now(),
          inFlight: false,
        });
      })
      .catch(() => {
        // Retain last valid mtimeMs on transient failure; update checkedAtMs to avoid tight retries.
        const prev = this.pathActivityCache.get(cacheKey);
        this.pathActivityCache.set(cacheKey, {
          mtimeMs: prev ? prev.mtimeMs : null,
          checkedAtMs: Math.max(nowMs, Date.now()),
          inFlight: false,
        });
      })
      .finally(() => {
        this.activeAsyncStatCount = Math.max(0, this.activeAsyncStatCount - 1);
      });
  }

  private collectRunningLastWrites(
    state: HubState,
    opts?: { asyncOnly?: boolean; nowMs?: number }
  ): Map<string, number | null> {
    const asyncOnly = Boolean(opts?.asyncOnly);
    const nowMs = opts?.nowMs ?? (this.options?.nowProvider ? this.options.nowProvider() : Date.now());
    const taskLastWriteMsById = new Map<string, number | null>();
    const syncPathCache = asyncOnly ? undefined : new Map<string, number | null>();
    const customReader = this.options?.getTaskLastWriteMs;
    const activeRunningIds = new Set<string>();

    for (const task of Object.values(state.tasks ?? {})) {
      if (!task || task.status !== "running") {
        continue;
      }
      activeRunningIds.add(task.task_id);
      const paths = this.resolveCandidatePathsForTask(task, state);
      const pathsKey = paths.join("|");

      if (customReader) {
        const cached = this.taskLastWriteCache.get(task.task_id);
        if (
          asyncOnly &&
          cached &&
          cached.pathsKey === pathsKey &&
          nowMs - cached.checkedAtMs < MonitorPanelManager.PATH_STAT_TTL_MS
        ) {
          taskLastWriteMsById.set(task.task_id, cached.mtimeMs);
        } else {
          const mtimeMs = customReader(task, state, syncPathCache);
          this.taskLastWriteCache.set(task.task_id, {
            mtimeMs,
            pathsKey,
            checkedAtMs: nowMs,
          });
          taskLastWriteMsById.set(task.task_id, mtimeMs);
        }
        continue;
      }

      if (!asyncOnly) {
        const mtimeMs = readTaskLastWriteMs(task, state, syncPathCache);
        if (syncPathCache) {
          for (const [k, v] of syncPathCache.entries()) {
            const prev = this.pathActivityCache.get(k);
            this.pathActivityCache.set(k, {
              mtimeMs: v,
              checkedAtMs: nowMs,
              inFlight: prev?.inFlight ?? false,
            });
          }
        }
        this.taskLastWriteCache.set(task.task_id, {
          mtimeMs,
          pathsKey,
          checkedAtMs: nowMs,
        });
        taskLastWriteMsById.set(task.task_id, mtimeMs);
      } else {
        // Section 17.6: reuse cached per-path metadata across elapsed ticks & refresh asynchronously.
        let latest: number | null = null;
        for (const p of paths) {
          const k = path.resolve(p).toLowerCase();
          const entry = this.pathActivityCache.get(k);
          if (entry && entry.mtimeMs !== null && Number.isFinite(entry.mtimeMs)) {
            latest = latest === null ? entry.mtimeMs : Math.max(latest, entry.mtimeMs);
          }
          if (
            !entry ||
            nowMs - entry.checkedAtMs >= MonitorPanelManager.PATH_STAT_TTL_MS
          ) {
            this.scheduleAsyncPathStat(p, nowMs);
          }
        }
        if (latest === null) {
          const prevTask = this.taskLastWriteCache.get(task.task_id);
          if (prevTask && prevTask.pathsKey === pathsKey) {
            latest = prevTask.mtimeMs;
          }
        } else {
          this.taskLastWriteCache.set(task.task_id, {
            mtimeMs: latest,
            pathsKey,
            checkedAtMs: nowMs,
          });
        }
        taskLastWriteMsById.set(task.task_id, latest);
      }
    }

    // Prune non-running tasks from persistent cache to keep memory bounded
    if (this.taskLastWriteCache.size > activeRunningIds.size + 32) {
      for (const tid of this.taskLastWriteCache.keys()) {
        if (!activeRunningIds.has(tid)) {
          this.taskLastWriteCache.delete(tid);
        }
      }
    }
    return taskLastWriteMsById;
  }

  private rebindOwnershipRecords(
    ownership: OwnershipModel,
    state: HubState
  ): void {
    const tasks = state.tasks ?? {};
    const sessions = state.sessions ?? {};
    for (const [tid, task] of Object.entries(tasks)) {
      if (task) {
        ownership.allTasksById.set(tid, task);
      }
    }
    const visited = new Set<object>();
    const rebindNode = (oNode: OwnershipModel["nodesById"] extends Map<string, infer N> ? N : never): void => {
      if (!oNode || visited.has(oNode)) {
        return;
      }
      visited.add(oNode);
      const fresh = tasks[oNode.taskId];
      if (fresh) {
        oNode.task = fresh;
      }
      if (Array.isArray(oNode.children)) {
        for (let i = 0; i < oNode.children.length; i++) {
          rebindNode(oNode.children[i]);
        }
      }
    };
    for (const oNode of ownership.nodesById.values()) {
      rebindNode(oNode);
    }
    const cardById = new Map<string, HubState["cards"][number]>();
    for (const card of state.cards ?? []) {
      if (card) {
        cardById.set(card.card_id, card);
      }
    }
    for (const bucket of ownership.cardBuckets) {
      const freshCard = cardById.get(bucket.cardId);
      if (freshCard) {
        bucket.card = freshCard;
      }
      for (const r of bucket.cardDirectActiveRoots) {
        rebindNode(r);
      }
      for (const fe of bucket.cardDirectFinishedEntries) {
        rebindNode(fe.node);
      }
      for (const conv of bucket.conversations) {
        if (sessions[conv.sessionKey]) {
          conv.session = sessions[conv.sessionKey];
        }
        for (const r of conv.activeRootTasks) {
          rebindNode(r);
        }
        for (const fe of conv.finishedEntries) {
          rebindNode(fe.node);
        }
      }
    }
    for (const r of ownership.ungroupedBucket.directActiveRoots) {
      rebindNode(r);
    }
    for (const fe of ownership.ungroupedBucket.directFinishedEntries) {
      rebindNode(fe.node);
    }
    for (const conv of ownership.ungroupedBucket.conversations) {
      if (sessions[conv.sessionKey]) {
        conv.session = sessions[conv.sessionKey];
      }
      for (const r of conv.activeRootTasks) {
        rebindNode(r);
      }
      for (const fe of conv.finishedEntries) {
        rebindNode(fe.node);
      }
    }
    for (const r of ownership.ownerUnverifiedRoots ?? []) {
      rebindNode(r);
    }
    for (const fe of ownership.ownerUnverifiedFinishedEntries ?? []) {
      rebindNode(fe.node);
    }
  }

  private getOrBuildOwnership(
    state: HubState,
    unreadTaskIds: readonly string[],
    ownershipKey: string
  ): OwnershipModel {
    if (this.cachedOwnership && this.cachedOwnershipKey === ownershipKey) {
      this.rebindOwnershipRecords(this.cachedOwnership, state);
      return this.cachedOwnership;
    }
    const built = buildOwnershipModel(state, { unreadTaskIds });
    this.cachedOwnership = built;
    this.cachedOwnershipKey = ownershipKey;
    return built;
  }

  private readDisplayState(): HubState {
    return withTitleActivity(
      this.hubClient.readSnapshot().state,
      this.options?.getBusyTermIds?.()
    );
  }

  private materializeDeferredViewModel(): void {
    this.refreshDeferred = false;
    const state = this.readDisplayState();
    const unreadTaskIds = this.unreadStore.getUnreadTaskIds(state);
    const nowMs = this.options?.nowProvider ? this.options.nowProvider() : Date.now();
    const ownershipKey = this.computeStateOwnershipKey(state, unreadTaskIds);
    const presentationKey = this.computePresentationKey(state, ownershipKey);
    const ownership = this.getOrBuildOwnership(state, unreadTaskIds, ownershipKey);
    const taskLastWriteMsById = this.collectRunningLastWrites(state, {
      asyncOnly: false,
      nowMs,
    });
    const vm = buildMonitorViewModel(state, {
      unreadTaskIds,
      finishedExpanded: this.finishedExpanded,
      nowMs,
      rosterEntries: this.cachedRosterEntries,
      treeExpandOverrides: this.treeExpandOverrides,
      transientExpandOverrides: this.transientExpandOverrides,
      usageSnapshot: this.lastUsageSnapshot,
      timelineWindowHours: this.timelineWindowHours,
      quotaCollapsed: this.quotaCollapsed,
      quotaRetainedOnError: this.usageRetainedOnError,
      quotaErrorMessage: this.usageErrorMessage,
      taskLastWriteMsById,
      ownership,
    });
    this.lastViewModel = vm;
    this.lastStructuralKey = presentationKey;
    this.lastBodyHtmlDirty = true;
  }

  private ensureRosterLoaded(force = false): void {
    if (this.disposed || this.rosterLoadPromise) {
      return;
    }
    if (!force && this.rosterLoaded) {
      return;
    }
    if (typeof this.hubClient.listRoster !== "function") {
      this.rosterLoaded = true;
      return;
    }
    this.rosterLoadPromise = (async () => {
      try {
        const entries = await this.hubClient.listRoster();
        if (this.disposed) {
          return;
        }
        this.rosterLoaded = true;
        if (Array.isArray(entries)) {
          const prevJson = JSON.stringify(this.cachedRosterEntries);
          const nextEntries = [...entries];
          if (JSON.stringify(nextEntries) !== prevJson) {
            this.cachedRosterEntries = nextEntries;
            if (this.isPanelVisible() && !this.disposed) {
              this.scheduleRefresh();
            } else {
              this.refreshDeferred = true;
            }
          }
        }
      } catch {
        this.rosterLoaded = true;
      } finally {
        this.rosterLoadPromise = null;
      }
    })();
  }

  private refreshWithSnapshot(
    state: HubState,
    unreadTaskIds: readonly string[],
    ownershipKey: string,
    presentationKey: string
  ): void {
    if (!this.panel || this.disposed) {
      return;
    }
    const nowMs = this.options?.nowProvider ? this.options.nowProvider() : Date.now();
    const ownership = this.getOrBuildOwnership(state, unreadTaskIds, ownershipKey);
    const taskLastWriteMsById = this.collectRunningLastWrites(state, {
      asyncOnly: false,
      nowMs,
    });
    const vm = buildMonitorViewModel(state, {
      unreadTaskIds,
      finishedExpanded: this.finishedExpanded,
      nowMs,
      rosterEntries: this.cachedRosterEntries,
      treeExpandOverrides: this.treeExpandOverrides,
      transientExpandOverrides: this.transientExpandOverrides,
      usageSnapshot: this.lastUsageSnapshot,
      timelineWindowHours: this.timelineWindowHours,
      quotaCollapsed: this.quotaCollapsed,
      quotaRetainedOnError: this.usageRetainedOnError,
      quotaErrorMessage: this.usageErrorMessage,
      taskLastWriteMsById,
      ownership,
    });
    this.lastViewModel = vm;
    this.lastStructuralKey = presentationKey;
    this.lastBodyHtmlDirty = true;

    const isInitialHtml = !this.htmlInitialized;
    const pulseTaskIds = this.computePulseTaskIds(vm, isInitialHtml);
    const payload = this.buildStatePayload(vm, pulseTaskIds, isInitialHtml);
    this.lastStatePayload = payload;
    const modernPayload = isModernUiStyle(this.uiStyle)
      ? buildSlimModernMonitorPayload(
          payload as unknown as Record<string, unknown>,
          buildTaskFamilyFacts(state)
        )
      : null;
    if (modernPayload) {
      const inspectMap = new Map<string, RoundtableInspectSuccessResult>();
      for (const [rtId, cached] of this.roundtableInspectCache.entries()) {
        inspectMap.set(rtId, cached.data);
      }
      const tabs: Record<string, string> = {};
      for (const [k, v] of this.roundtableTabs.entries()) {
        tabs[k] = v;
      }
      const selectedParticipants: Record<string, string> = {};
      for (const [k, v] of this.roundtableSelectedParticipant.entries()) {
        selectedParticipants[k] = v;
      }
      const scheduleScoreAsksRefresh = (): void => {
        if (this.disposed || this.scoreAsksRefreshTimer) {
          return;
        }
        this.scoreAsksRefreshTimer = setTimeout(() => {
          this.scoreAsksRefreshTimer = null;
          if (!this.disposed && this.panel) {
            this.scheduleRefresh();
          }
        }, 60);
        (this.scoreAsksRefreshTimer as { unref?: () => void }).unref?.();
      };
      const score = buildScoreModel({
        state,
        usageSnapshot: this.lastUsageSnapshot,
        unreadTaskIds,
        roundtables: payload.roundtables,
        roundtableInspectCache: inspectMap,
        instrumentThresholds: resolveInstrumentThresholds(
          this.lastUsageSnapshot,
          state,
          nowMs
        ),
        scoreWindowHours: this.scoreWindowHours,
        nowMs,
        fallbackCwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || "",
        taskLastWriteMsById,
        onAsksReady: scheduleScoreAsksRefresh,
        roster: this.cachedRosterEntries,
        paused: Boolean(state.paused),
        supportsDelegation: getExtensionPlatform().supportsBackgroundDelegation(),
        roundtableUi: {
          expandedIds: Array.from(this.expandedRoundtables),
          tabs,
          selectedParticipants,
        },
      });
      modernPayload.score = score;
      modernPayload.scoreWindowHours = this.scoreWindowHours;
    }
    this.lastModernPayload = modernPayload;

    if (isInitialHtml) {
      this.htmlInitialized = true;
      if (isModernUiStyle(this.uiStyle)) {
        this.panel.webview.html = buildModernWebviewHtml({
          webview: this.panel.webview,
          extensionUri: this.extensionUri,
          surface: "monitor",
          style: this.uiStyle,
          title: MonitorPanelManager.panelTitle,
          initialPayload: {
            surface: "monitor",
            uiStyle: this.uiStyle,
            payload: modernPayload,
          },
        });
      } else {
        this.panel.webview.html = this.buildDocumentHtml(
          this.panel.webview,
          payload
        );
      }
    } else if (isModernUiStyle(this.uiStyle)) {
      void this.panel.webview.postMessage({
        type: "state",
        uiStyle: this.uiStyle,
        payload: modernPayload,
      });
    } else {
      void this.panel.webview.postMessage({ type: "state", payload });
    }
  }

  /**
   * P1 + Section 17.2/17.6: Lightweight elapsed-only refresh path.
   * Reads snapshot & hashes keys once; passes them directly to full refresh if anything structural/presentation changed.
   * When unchanged, reuses cachedOwnership and persistent async mtime cache, posting a compact { type: "elapsed" } update.
   */
  refreshElapsedOnly(preloaded?: {
    state: HubState;
    unreadTaskIds: readonly string[];
    ownershipKey: string;
    presentationKey: string;
  }): void {
    if (this.disposed) {
      return;
    }
    if (!this.isPanelVisible()) {
      this.refreshDeferred = true;
      return;
    }
    const state = preloaded?.state ?? this.readDisplayState();
    const unreadTaskIds =
      preloaded?.unreadTaskIds ?? this.unreadStore.getUnreadTaskIds(state);
    const ownershipKey =
      preloaded?.ownershipKey ??
      this.computeStateOwnershipKey(state, unreadTaskIds);
    const presentationKey =
      preloaded?.presentationKey ??
      this.computePresentationKey(state, ownershipKey);
    if (
      !this.htmlInitialized ||
      !this.lastViewModel ||
      !this.lastStatePayload ||
      !this.cachedOwnership ||
      presentationKey !== this.lastStructuralKey
    ) {
      this.refreshWithSnapshot(
        state,
        unreadTaskIds,
        ownershipKey,
        presentationKey
      );
      return;
    }
    const nowMs = this.options?.nowProvider ? this.options.nowProvider() : Date.now();
    const taskLastWriteMsById = this.collectRunningLastWrites(state, {
      asyncOnly: true,
      nowMs,
    });
    const nextTimeline = buildMonitorTimelineViewModel(
      this.cachedOwnership,
      this.timelineWindowHours,
      nowMs,
      this.lastUsageSnapshot,
      taskLastWriteMsById,
      state.sessions,
      state
    );
    const convElapsed: Record<string, string> = {};
    for (const grp of this.lastViewModel.cardGroups) {
      for (const conv of grp.conversations) {
        if (
          !conv.isClosed &&
          (conv.ownStatusKind === "running" ||
            conv.ownStatusKind === "waiting_for_approval")
        ) {
          const sess = state.sessions?.[conv.sessionKey];
          const startIso =
            conv.ownStatusKind === "waiting_for_approval" && sess?.approval_since
              ? sess.approval_since
              : sess?.last_event_at || sess?.updated_at || sess?.created_at || "";
          const startMs = Date.parse(startIso);
          if (Number.isFinite(startMs) && startMs <= nowMs) {
            const diffSec = Math.max(0, Math.round((nowMs - startMs) / 1000));
            const elText =
              diffSec < 60
                ? `${diffSec}s`
                : diffSec < 3600
                ? `${Math.floor(diffSec / 60)}m`
                : `${Math.floor(diffSec / 3600)}h${String(Math.floor((diffSec % 3600) / 60)).padStart(2, "0")}m`;
            conv.elapsedText = elText;
            convElapsed[conv.nodeKey] = elText;
          }
        }
      }
    }
    this.lastViewModel = {
      ...this.lastViewModel,
      timeline: nextTimeline,
    };
    this.lastBodyHtmlDirty = true;
    this.stateVersion += 1;
    const wireTimeline = this.compactTimelineForWire(nextTimeline, false);
    const nextPayload: MonitorWebviewStatePayload = {
      ...this.lastStatePayload,
      version: this.stateVersion,
      pulseTaskIds: [],
      locateTaskId: null,
      timeline: wireTimeline,
    };
    this.lastStatePayload = nextPayload;
    if (this.panel) {
      void this.panel.webview.postMessage({
        type: "elapsed",
        payload: {
          version: this.stateVersion,
          nowMs,
          pulseTaskIds: [],
          timeline: wireTimeline,
          convElapsed,
        },
      });
    }
  }

  refresh(): void {
    if (this.disposed) {
      return;
    }
    if (!this.rosterLoaded) {
      this.ensureRosterLoaded(false);
    }
    // P1: defer rendering while monitor panel is closed or hidden (single catch-up on reveal; lazy on diagnostic getters)
    if (!this.panel || this.panel.visible === false) {
      this.refreshDeferred = true;
      return;
    }
    this.refreshDeferred = false;

    const state = this.readDisplayState();
    const unreadTaskIds = this.unreadStore.getUnreadTaskIds(state);
    const ownershipKey = this.computeStateOwnershipKey(state, unreadTaskIds);
    const presentationKey = this.computePresentationKey(state, ownershipKey);
    this.refreshWithSnapshot(state, unreadTaskIds, ownershipKey, presentationKey);
  }

  scrollToTop(): void {
    if (this.panel && !this.disposed) {
      void this.panel.webview.postMessage({ type: "scrollToTop" });
    }
  }

  async handleMessage(msg: Record<string, unknown>): Promise<void> {
    const type = String(msg?.type ?? "");
    switch (type) {
      case "ready": {
        this.webviewReady = true;
        this.sentMainProfileRevisions.clear();
        if (this.panel && !this.disposed) {
          this.refresh();
          this.ensureRosterLoaded(true);
          if (this.pendingLayoutResolve) {
            void this.panel.webview.postMessage({ type: "measureLayout" });
          }
          if (this.pendingInspectResolve) {
            void this.panel.webview.postMessage({ type: "inspectDom" });
          }
        }
        break;
      }
      case "layoutMetrics": {
        if (this.pendingLayoutResolve) {
          const resolve = this.pendingLayoutResolve;
          this.pendingLayoutResolve = null;
          const raw = (
            msg.metrics && typeof msg.metrics === "object" ? msg.metrics : msg
          ) as Record<string, unknown>;
          resolve({
            innerWidth: Number(raw.innerWidth ?? 0),
            clientWidth: Number(raw.clientWidth ?? 0),
            scrollWidth: Number(raw.scrollWidth ?? 0),
            rootScrollWidth: Number(raw.rootScrollWidth ?? 0),
            overflowX: Boolean(raw.overflowX),
          });
        }
        break;
      }
      case "domInspection": {
        if (this.pendingInspectResolve) {
          const resolve = this.pendingInspectResolve;
          this.pendingInspectResolve = null;
          const raw = (
            msg.inspection && typeof msg.inspection === "object"
              ? msg.inspection
              : msg
          ) as Record<string, unknown>;
          const rawTokens =
            raw.rowTokens && typeof raw.rowTokens === "object"
              ? (raw.rowTokens as Record<string, unknown>)
              : {};
          const rowTokens: Record<string, number> = {};
          for (const [k, v] of Object.entries(rawTokens)) {
            rowTokens[k] = Number(v ?? 0);
          }
          resolve({
            scrollTop: Number(raw.scrollTop ?? 0),
            activeTaskId:
              typeof raw.activeTaskId === "string" ? raw.activeTaskId : null,
            activeTag: typeof raw.activeTag === "string" ? raw.activeTag : null,
            finishedExpanded: Boolean(raw.finishedExpanded),
            compact: Boolean(raw.compact),
            collapsedTaskIds: Array.isArray(raw.collapsedTaskIds)
              ? Array.from(raw.collapsedTaskIds, (x) => String(x))
              : [],
            rowTokens,
            visibleTaskIds: Array.isArray(raw.visibleTaskIds)
              ? Array.from(raw.visibleTaskIds, (x) => String(x))
              : [],
            runningAnimationCount: Number(raw.runningAnimationCount ?? 0),
            rightEdgeClipped: Boolean(raw.rightEdgeClipped),
            maxRightEdge: Number(raw.maxRightEdge ?? 0),
            innerWidth: Number(raw.innerWidth ?? raw.clientWidth ?? 0),
            clientWidth: Number(raw.clientWidth ?? 0),
            scrollWidth: Number(raw.scrollWidth ?? 0),
            clientHeight: Number(raw.clientHeight ?? 0),
            scrollHeight: Number(raw.scrollHeight ?? 0),
            overflowX: Boolean(raw.overflowX),
            eventTimeVisibleCount: Number(raw.eventTimeVisibleCount ?? 0),
            bodyClass: String(raw.bodyClass ?? ""),
            backgroundColor: String(raw.backgroundColor ?? ""),
            foregroundColor: String(raw.foregroundColor ?? ""),
          });
        }
        break;
      }
      case "webviewTestActionDone": {
        const reqId = Number(msg.requestId ?? 0);
        const resolve = this.pendingTestActionResolves.get(reqId);
        if (resolve) {
          this.pendingTestActionResolves.delete(reqId);
          resolve(true);
        }
        break;
      }
      case "toggleFinished": {
        const next =
          typeof msg.expanded === "boolean"
            ? msg.expanded
            : !this.finishedExpanded;
        this.finishedExpanded = next;
        // Synchronize finished:* overrides when global finished toggle is triggered
        for (const key of Array.from(this.treeExpandOverrides.keys())) {
          if (key.startsWith("finished:")) {
            this.treeExpandOverrides.delete(key);
          }
        }
        this.persistTreeExpandMemento();
        this.refresh();
        break;
      }
      case "toggleCompact": {
        this.compactMode =
          typeof msg.compact === "boolean" ? msg.compact : !this.compactMode;
        this.refresh();
        break;
      }
      case "toggleTreeNode":
      case "toggleTaskNode": {
        const explicitKey = String(msg.nodeKey ?? "").trim();
        const taskId = String(msg.taskId ?? "").trim();
        const nodeKey = explicitKey || (taskId ? taskTreeNodeKey(taskId) : "");
        if (!nodeKey) {
          break;
        }
        let nextExpanded: boolean;
        if (typeof msg.expanded === "boolean") {
          nextExpanded = msg.expanded;
        } else {
          const isFin = nodeKey.startsWith("finished:");
          const curExpanded = this.isTreeNodeExpanded(nodeKey, !isFin, isFin);
          nextExpanded = !curExpanded;
        }
        this.setTreeNodeExpanded(nodeKey, nextExpanded);
        break;
      }
      case "locateTask": {
        const taskId = String(msg.taskId ?? "").trim();
        const roundId =
          typeof msg.roundId === "string" ? msg.roundId.trim() : undefined;
        const workId =
          typeof msg.workId === "string" ? msg.workId.trim() : undefined;
        if (taskId || roundId || workId) {
          this.locateTask(taskId || roundId || workId || "", roundId, workId);
        }
        break;
      }
      case "toggleWorkRounds": {
        const wid = String(msg.workId ?? "").trim();
        const tid = String(msg.taskId ?? "").trim();
        const key = wid || (tid ? `work_inferred_${tid}` : "");
        if (key) {
          if (this.expandedWorkRounds.has(key)) {
            this.expandedWorkRounds.delete(key);
          } else {
            this.expandedWorkRounds.add(key);
          }
          this.refresh();
        }
        break;
      }
      case "viewRoundResult": {
        const roundOrTaskId = String(msg.roundId ?? msg.taskId ?? "").trim();
        const workId = String(msg.workId ?? "").trim();
        if (roundOrTaskId) {
          const snap = this.hubClient.readSnapshot().state;
          const eff = buildEffectiveWorksView(snap);
          const wid = workId || eff.roundToWorkId.get(roundOrTaskId) || "";
          const work = wid ? eff.worksById.get(wid) : undefined;
          const foundRound = work?.rounds.find(
            (r) => r.round_id === roundOrTaskId || r.task_id === roundOrTaskId
          );
          const targetTid = foundRound?.task_id || roundOrTaskId;
          if (wid) {
            this.expandedWorkRounds.add(wid);
          }
          this.highlightedRoundId = foundRound?.round_id || roundOrTaskId;
          if (this.options?.onOpenTask) {
            await this.options.onOpenTask(targetTid);
          } else if (
            snap.tasks?.[targetTid] &&
            isTaskUserOwned(snap, snap.tasks[targetTid])
          ) {
            await this.unreadStore.markRead(targetTid);
          }
          this.refresh();
        }
        break;
      }
      case "setTimelineWindow": {
        const rawHours = Number(msg.hours ?? 6);
        if (this.uiStyle === "score" || rawHours === 3 || rawHours === 8) {
          this.setScoreWindowHours(normalizeScoreWindowHours(rawHours));
        } else {
          const next: TimelineWindowHours =
            rawHours === 1 ? 1 : rawHours === 24 ? 24 : 6;
          this.setTimelineWindowHours(next);
        }
        break;
      }
      case "setTimelineStyle": {
        this.setTimelineStyle(normalizeTimelineStyleMode(msg.style));
        break;
      }
      case "setTimelineUnit": {
        this.setTimelineUnit(normalizeTimelineUnitMode(msg.unit));
        break;
      }
      case "toggleQuotaCollapsed": {
        const next =
          typeof msg.collapsed === "boolean"
            ? msg.collapsed
            : !this.quotaCollapsed;
        this.setQuotaCollapsed(next);
        break;
      }
      case "openSettings": {
        const rawDeep =
          msg.deepLink && typeof msg.deepLink === "object"
            ? (msg.deepLink as SettingsDeepLink)
            : undefined;
        if (this.options?.onOpenSettings) {
          await this.options.onOpenSettings(rawDeep);
        }
        break;
      }
      case "openSession": {
        const sessionKey = String(msg.sessionKey ?? "").trim();
        if (sessionKey && this.options?.onOpenSession) {
          await this.options.onOpenSession(sessionKey);
        }
        break;
      }
      case "openTask": {
        const taskId = String(msg.taskId ?? "").trim();
        if (!taskId) {
          break;
        }
        if (this.options?.onOpenTask) {
          await this.options.onOpenTask(taskId);
        } else {
          await this.unreadStore.markRead(taskId);
        }
        this.refresh();
        break;
      }
      case "sendTaskMessage": {
        const taskId = String(msg.taskId ?? "").trim();
        const text = typeof msg.text === "string" ? msg.text : "";
        if (!taskId) {
          break;
        }
        let result: {
          ok: boolean;
          cancelled?: boolean;
          message?: string;
        } = {
          ok: false,
          message: "发送消息回调未配置",
        };
        if (this.options?.onSendToTask) {
          try {
            const raw = await this.options.onSendToTask(taskId, text);
            if (raw && typeof raw === "object" && "ok" in raw) {
              result = {
                ok: Boolean(raw.ok),
                cancelled: Boolean(raw.cancelled),
                message:
                  typeof raw.message === "string" ? raw.message : undefined,
              };
            } else {
              result = { ok: true };
            }
          } catch (err) {
            result = {
              ok: false,
              message: err instanceof Error ? err.message : String(err),
            };
          }
        } else {
          const snap = this.hubClient.readSnapshot().state;
          const eff = buildEffectiveWorksView(snap);
          const work =
            eff.worksById.get(taskId) ??
            (eff.roundToWorkId.get(taskId)
              ? eff.worksById.get(eff.roundToWorkId.get(taskId)!)
              : undefined);
          const execRoundId = work?.hasExecutingRound
            ? work.executingRoundId
            : null;
          if (execRoundId && this.options?.onSendTaskMessage) {
            try {
              const raw = await this.options.onSendTaskMessage(taskId, text);
              if (raw && typeof raw === "object" && "ok" in raw) {
                result = {
                  ok: Boolean(raw.ok),
                  cancelled: Boolean(raw.cancelled),
                  message:
                    typeof raw.message === "string" ? raw.message : undefined,
                };
              } else {
                result = { ok: true };
              }
            } catch (err) {
              result = {
                ok: false,
                message: err instanceof Error ? err.message : String(err),
              };
            }
          } else {
            let fellThrough = !execRoundId;
            if (
              execRoundId &&
              typeof this.hubClient.taskMessage === "function"
            ) {
              const mRes = await this.hubClient.taskMessage(execRoundId, {
                text,
              });
              if (mRes && mRes.ok) {
                result = { ok: true };
                this.refresh();
              } else {
                const errCode =
                  mRes && "error" in mRes && typeof mRes.error === "string"
                    ? mRes.error
                    : "";
                if (
                  errCode === "no_executing_round" ||
                  errCode === "round_not_executing" ||
                  errCode === "task_not_active"
                ) {
                  fellThrough = true;
                } else {
                  result = {
                    ok: false,
                    message:
                      (mRes &&
                      "message" in mRes &&
                      typeof mRes.message === "string"
                        ? mRes.message
                        : errCode) || "发送消息失败",
                  };
                }
              }
            }
            if (fellThrough) {
              const picked = await vscode.window.showInformationMessage(
                "当前没有执行中的轮次，要作为新一轮追问吗？（会启动执行并消耗额度）",
                { modal: true },
                "作为新一轮追问"
              );
              if (picked !== "作为新一轮追问") {
                result = {
                  ok: false,
                  cancelled: true,
                  message: "已取消作为新一轮追问",
                };
              } else {
                const fuTarget = work?.workId || taskId;
                const fuRes =
                  typeof this.hubClient.followUpTask === "function"
                    ? await this.hubClient.followUpTask(fuTarget, {
                        briefText: text,
                        requestedBy: "user",
                      })
                    : await this.hubClient.taskFollowUp(fuTarget, {
                        briefText: text,
                        requestedBy: "user",
                      });
                if (fuRes && fuRes.ok) {
                  result = { ok: true };
                  this.refresh();
                } else {
                  result = {
                    ok: false,
                    message:
                      (fuRes &&
                      "message" in fuRes &&
                      typeof fuRes.message === "string"
                        ? fuRes.message
                        : undefined) || "启动新一轮追问失败",
                  };
                }
              }
            }
          }
        }
        if (this.panel && !this.disposed) {
          void this.panel.webview.postMessage({
            type: "taskMessageResult",
            taskId,
            ok: result.ok,
            ...(result.cancelled ? { cancelled: true } : {}),
            message: result.message ?? "",
          });
        }
        break;
      }
      case "roundtableSectionToggle":
      case "toggleRoundtablesCollapsed": {
        const next =
          typeof msg.collapsed === "boolean"
            ? msg.collapsed
            : !this.isRoundtablesSectionCollapsed();
        this.setRoundtablesSectionCollapsed(next);
        break;
      }
      case "roundtableToggle": {
        const rtId = String(msg.rtId ?? "").trim();
        if (rtId) {
          if (this.expandedRoundtables.has(rtId)) {
            this.expandedRoundtables.delete(rtId);
          } else {
            this.expandedRoundtables.add(rtId);
            const st = this.hubClient.readSnapshot().state;
            const rt = st.roundtables?.[rtId];
            if (rt) {
              this.ensureRoundtableInspectLoaded(rtId, Number(rt.revision ?? 0));
            }
          }
          this.refresh();
        }
        break;
      }
      case "roundtableTab": {
        const rtId = String(msg.rtId ?? "").trim();
        const tabRaw = String(msg.tab ?? "discussion").trim();
        if (
          rtId &&
          (tabRaw === "discussion" ||
            tabRaw === "evidence" ||
            tabRaw === "cost" ||
            tabRaw === "participants")
        ) {
          this.expandedRoundtables.add(rtId);
          this.roundtableTabs.set(rtId, tabRaw);
          this.refresh();
        }
        break;
      }
      case "roundtableSelectParticipant": {
        const rtId = String(msg.rtId ?? "").trim();
        const pid = String(msg.participant ?? "").trim();
        if (rtId && pid) {
          this.roundtableSelectedParticipant.set(rtId, pid);
          this.refresh();
        }
        break;
      }
      case "roundtableCopyCmd": {
        const cmdText = String(msg.cmd ?? "").trim();
        if (cmdText) {
          await vscode.env.clipboard.writeText(cmdText);
          void vscode.window.showInformationMessage("已复制主持人圆桌续跑命令。");
        }
        break;
      }
      case "roundtableStop": {
        const rtId = String(msg.rtId ?? "").trim();
        if (!rtId) break;
        const cancelRunning =
          typeof msg.cancelRunning === "boolean"
            ? msg.cancelRunning
            : (await vscode.window.showWarningMessage(
                `确认停止圆桌 ${rtId}？停止后不会再派发新轮次，并可取消本圆桌正在运行的评审任务。`,
                { modal: true },
                "停止并取消运行中任务",
                "仅停止新派发"
              )) === "停止并取消运行中任务"
            ? true
            : undefined;
        if (typeof msg.cancelRunning !== "boolean" && cancelRunning === undefined) {
          break;
        }
        const res = await this.hubClient.roundtableStop(rtId, {
          cancelRunning: Boolean(cancelRunning),
          reason: typeof msg.reason === "string" ? msg.reason : "Stopped from Monitor",
        });
        if (!res.ok) {
          void vscode.window.showErrorMessage(`停止圆桌失败：${res.message}`);
        } else {
          this.roundtableInspectCache.delete(rtId);
          this.refresh();
        }
        break;
      }
      case "roundtableExtend": {
        const rtId = String(msg.rtId ?? "").trim();
        if (!rtId) break;
        const reason =
          typeof msg.reason === "string" && msg.reason.trim()
            ? msg.reason.trim()
            : await vscode.window.showInputBox({
                prompt: `延长圆桌 ${rtId} 轮次上限的原因（必填）`,
                placeHolder: "例如：需要再补充一轮核对",
              });
        if (!reason || !reason.trim()) break;
        const addRounds =
          typeof msg.addRounds === "number" && msg.addRounds > 0
            ? Math.trunc(msg.addRounds)
            : 1;
        const res = await this.hubClient.roundtableExtend(rtId, {
          addRounds,
          addAttempts: typeof msg.addAttempts === "number" ? msg.addAttempts : undefined,
          addExperiments:
            typeof msg.addExperiments === "number" ? msg.addExperiments : undefined,
          reason: reason.trim(),
        });
        if (!res.ok) {
          void vscode.window.showErrorMessage(`延长圆桌上限失败：${res.message}`);
        } else {
          this.roundtableInspectCache.delete(rtId);
          this.refresh();
        }
        break;
      }
      case "roundtableComment": {
        const rtId = String(msg.rtId ?? "").trim();
        if (!rtId) break;
        const text =
          typeof msg.text === "string" && msg.text.trim()
            ? msg.text.trim()
            : await vscode.window.showInputBox({
                prompt: `给圆桌 ${rtId} 添加轮间留言（将在下一轮资料包生效）`,
                placeHolder: "输入你的补充说明或焦点问题",
              });
        if (!text || !text.trim()) break;
        const res = await this.hubClient.roundtableComment(rtId, text.trim());
        if (!res.ok) {
          void vscode.window.showErrorMessage(`添加圆桌留言失败：${res.message}`);
        } else {
          this.roundtableInspectCache.delete(rtId);
          this.refresh();
        }
        break;
      }
      case "roundtableDetach": {
        const rtId = String(msg.rtId ?? "").trim();
        const participant = String(msg.participant ?? "").trim() || undefined;
        const taskId = String(msg.taskId ?? "").trim() || undefined;
        if (!rtId || (!participant && !taskId)) break;
        const res = await this.hubClient.roundtableDetach(rtId, {
          participant,
          taskId,
          reason: typeof msg.reason === "string" ? msg.reason : "Detached from Monitor",
        });
        if (!res.ok) {
          void vscode.window.showErrorMessage(`分离圆桌成员失败：${res.message}`);
        } else {
          this.roundtableInspectCache.delete(rtId);
          this.refresh();
        }
        break;
      }
      case "setUiStyle": {
        const nextStyle = normalizeUiStyle(msg.style, this.uiStyle);
        if (nextStyle === "score" || nextStyle === "merged") {
          await persistUiStyle(nextStyle);
          this.setUiStyle(nextStyle);
          this.options?.onUiStyleChanged?.(nextStyle);
        }
        break;
      }
      case "fetchDetail": {
        const snap = this.hubClient.readSnapshot().state;
        const itemKind =
          msg.itemKind === "task"
            ? "task"
            : msg.itemKind === "roundtable"
            ? "roundtable"
            : "conversation";
        const rtId =
          typeof msg.roundtableId === "string"
            ? msg.roundtableId.trim()
            : typeof msg.itemId === "string" && msg.itemId.startsWith("rt:")
            ? msg.itemId.slice(3).trim()
            : "";
        if (itemKind === "roundtable" && rtId) {
          const rt = snap.roundtables?.[rtId];
          if (rt) {
            this.ensureRoundtableInspectLoaded(rtId, Number(rt.revision ?? 0));
          }
        }
        const res = await fetchItemDetail(this.hubClient, this.unreadStore, snap, {
          itemKind,
          itemId: String(msg.itemId ?? ""),
          sessionKey: typeof msg.sessionKey === "string" ? msg.sessionKey : undefined,
          taskId: typeof msg.taskId === "string" ? msg.taskId : undefined,
          roundtableId: rtId || undefined,
          markRead: Boolean(msg.markRead),
        });
        if (this.panel && !this.disposed) {
          void this.panel.webview.postMessage(res);
        }
        if (itemKind === "conversation" && msg.markRead) {
          if (typeof this.hubClient.invalidateSnapshotCache === "function") {
            this.hubClient.invalidateSnapshotCache();
          }
          await this.options?.onStateMutated?.();
          this.refresh();
        } else if (itemKind === "task" && msg.markRead) {
          this.refresh();
        }
        break;
      }
      case "dragStageTurn": {
        const snap = this.hubClient.readSnapshot().state;
        const out = await handleDragStageTurn(this.hubClient, snap, {
          sourceKey: String(msg.sourceKey ?? ""),
          targetKey: String(msg.targetKey ?? ""),
          replace: Boolean(msg.replace),
          expectedBatchId:
            typeof msg.expectedBatchId === "string" ? msg.expectedBatchId : undefined,
          expectedRevision:
            typeof msg.expectedRevision === "number" ? msg.expectedRevision : undefined,
        });
        if (this.panel && !this.disposed) {
          void this.panel.webview.postMessage(out.message);
        }
        if (out.mutated) {
          await this.options?.onStateMutated?.();
          this.refresh();
        }
        break;
      }
      case "dragTaskHandoff": {
        const snap = this.hubClient.readSnapshot().state;
        const out = await handleDragTaskHandoff(this.hubClient, snap, {
          taskId: String(msg.taskId ?? ""),
          targetKey: String(msg.targetKey ?? ""),
          text: String(msg.text ?? ""),
          replace: Boolean(msg.replace),
          expectedBatchId:
            typeof msg.expectedBatchId === "string" ? msg.expectedBatchId : undefined,
          expectedRevision:
            typeof msg.expectedRevision === "number" ? msg.expectedRevision : undefined,
        });
        if (this.panel && !this.disposed) {
          void this.panel.webview.postMessage(out.message);
        }
        if (out.mutated) {
          await this.options?.onStateMutated?.();
          this.refresh();
        }
        break;
      }
      case "copyText": {
        const text = typeof msg.text === "string" ? msg.text : "";
        if (text) {
          await vscode.env.clipboard.writeText(text);
          if (typeof msg.notice === "string" && msg.notice.trim()) {
            void vscode.window.showInformationMessage(msg.notice.trim());
          }
        }
        break;
      }
      case "createRoundtable": {
        const snap = this.hubClient.readSnapshot().state;
        const participants = Array.isArray(msg.participants)
          ? msg.participants.map((p) => String(p))
          : [];
        const out = await handleCreateRoundtable(this.hubClient, snap, {
          cardId: typeof msg.cardId === "string" ? msg.cardId : undefined,
          title: String(msg.title ?? ""),
          charterText: String(msg.charterText ?? ""),
          participants,
        });
        if (out.ok) {
          await this.options?.onStateMutated?.();
          this.refresh();
        }
        break;
      }
      case "refreshUsage": {
        await this.refreshUsage({ refreshAgy: false });
        break;
      }
      case "openSidebar": {
        await vscode.commands.executeCommand("lordOfAgent.openSidebar");
        break;
      }
      case "togglePause": {
        await vscode.commands.executeCommand("lordOfAgent.togglePause");
        break;
      }
      case "reopenSession":
      case "createCard":
      case "addToCard":
      case "addExistingToCard":
      case "newTerminalInCard":
      case "launchNewCli":
      case "editCardNote":
      case "cardMenu":
      case "rowMenu":
      case "taskMenu":
      case "editSessionNote":
      case "sendFromSource":
      case "locateTerminal":
      case "openTaskPermissions":
      case "submitDelegateForm":
      case "previewItem":
      case "editItem":
      case "unstageItem":
      case "unstageBatch":
      case "goToTarget":
      case "reconfirmBatch":
      case "viewReceipt":
      case "copyReceipt":
      case "reverifyReceipt":
      case "dismissReceipt": {
        if (this.options?.onForwardSidebarAction) {
          await this.options.onForwardSidebarAction(msg);
          this.refresh();
        }
        break;
      }
    }
  }

  isWebviewReady(): boolean {
    return this.webviewReady;
  }

  private requestFromWebview<T>(
    messageType: "measureLayout" | "inspectDom",
    getSlot: () => ((val: T | null) => void) | null,
    setSlot: (fn: ((val: T | null) => void) | null) => void,
    timeoutMs: number
  ): Promise<T | null> {
    if (!this.panel || this.disposed) {
      return Promise.resolve(null);
    }
    return new Promise<T | null>((resolve) => {
      let settled = false;
      let retryTimer: NodeJS.Timeout | null = null;
      const cleanup = () => {
        settled = true;
        clearTimeout(timer);
        if (retryTimer) {
          clearInterval(retryTimer);
          retryTimer = null;
        }
      };
      const done = (value: T | null) => {
        if (settled) {
          return;
        }
        cleanup();
        resolve(value);
      };
      const timer = setTimeout(() => {
        if (getSlot() === done) {
          setSlot(null);
        }
        done(null);
      }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
      setSlot(done);
      void this.panel!.webview.postMessage({ type: messageType });
      if (!settled && this.panel && !this.disposed) {
        retryTimer = setInterval(() => {
          if (!settled && getSlot() === done && this.panel && !this.disposed) {
            void this.panel.webview.postMessage({ type: messageType });
          } else if (settled && retryTimer) {
            clearInterval(retryTimer);
            retryTimer = null;
          }
        }, 150);
        (retryTimer as { unref?: () => void }).unref?.();
      }
    });
  }

  async measureLayout(timeoutMs = 2000): Promise<MonitorLayoutMetrics | null> {
    return this.requestFromWebview<MonitorLayoutMetrics>(
      "measureLayout",
      () => this.pendingLayoutResolve,
      (fn) => {
        this.pendingLayoutResolve = fn;
      },
      timeoutMs
    );
  }

  async inspectDom(timeoutMs = 2000): Promise<MonitorDomInspection | null> {
    return this.requestFromWebview<MonitorDomInspection>(
      "inspectDom",
      () => this.pendingInspectResolve,
      (fn) => {
        this.pendingInspectResolve = fn;
      },
      timeoutMs
    );
  }

  async postTestAction(
    actionPayload: MonitorWebviewTestAction,
    timeoutMs = 2000
  ): Promise<boolean> {
    if (!this.panel || this.disposed) {
      return false;
    }
    const requestId = ++this.testActionSeq;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        this.pendingTestActionResolves.delete(requestId);
        resolve(false);
      }, timeoutMs);
      this.pendingTestActionResolves.set(requestId, (ok) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      });
      void this.panel!.webview.postMessage({
        type: "webviewTestAction",
        requestId,
        ...actionPayload,
      });
    });
  }

  private renderSnapshotMeta(
    row: MonitorTaskRowModel,
    mode: "attention" | "active" | "finished",
    extra?: { isCardDirectRoot?: boolean; sourceParentTitle?: string | null }
  ): string {
    const sep = '<span class="sep">·</span>';
    const baseBits =
      mode === "active" || mode === "finished"
        ? [getCanonicalCliLabel(row.cli)]
        : [row.cardName, getCanonicalCliLabel(row.cli)];
    const dedupedBits: string[] = [];
    for (const bit of baseBits) {
      const clean = bit.trim();
      if (!clean) {
        continue;
      }
      if (
        dedupedBits.length > 0 &&
        dedupedBits[dedupedBits.length - 1].toLowerCase() === clean.toLowerCase()
      ) {
        continue;
      }
      dedupedBits.push(clean);
    }
    const directHtml = extra?.isCardDirectRoot
      ? `${sep}<span class="direct-badge">卡片直接委派</span>`
      : "";
    const modelHtml = row.model
      ? `<span class="model">${sep}${escapeHtml(row.model)}</span>`
      : "";
    const srcParent = extra?.sourceParentTitle || row.parentHintTitle;
    const parentHtml = srcParent
      ? `<span class="parent-hint-wrap">${sep}<span class="parent-hint">${
          extra?.sourceParentTitle
            ? escapeHtml(srcParent)
            : `父任务：${escapeHtml(srcParent)}`
        }</span></span>`
      : "";
    const warnHtml = row.permissionWarning
      ? `<span class="perm-warn-wrap">${sep}${
          row.policyDeniedDeepLink
            ? `<button type="button" class="perm-warn perm-link" data-action="openPermissionsSettings" data-perm-task-id="${escapeHtml(
                row.taskId
              )}" title="点击在设置中查看权限规则">${escapeHtml(
                row.permissionWarning
              )}</button>`
            : `<span class="perm-warn">${escapeHtml(
                row.permissionWarning
              )}</span>`
        }</span>`
      : "";
    return `${dedupedBits.map((b) => escapeHtml(b)).join(sep)}${directHtml}${modelHtml}${parentHtml}${warnHtml}`;
  }

  private renderSnapshotUsageMarkup(
    usage: MonitorTaskUsageDisplay | null | undefined,
    taskId: string
  ): string {
    if (!usage) {
      return "";
    }
    if (usage.isQueuedPlaceholder) {
      return '<span class="row-usage"><span class="row-price"><span class="muted-cost">尚未计费</span></span></span>';
    }
    const shareHtml = usage.weeklyShareText
      ? `<span class="row-share"><small class="share-txt">${escapeHtml(
          usage.weeklyShareText
        )}</small></span>`
      : "";
    const tokensHtml =
      usage.isUnavailable || usage.isNoUsage
        ? `<span class="row-tokens"><span>${escapeHtml(
            usage.tokensSummaryText
          )}</span></span>`
        : usage.isInProgress && !usage.tokens
        ? ""
        : `<span class="row-tokens"><span>入 ${escapeHtml(
            usage.inputText
          )}</span><span>出 ${escapeHtml(
            usage.outputText
          )}</span><span>缓存 ${escapeHtml(usage.cachedText)}</span></span>`;
    const priceInner = usage.hasUnpriced
      ? `<button type="button" class="price-unpriced-btn${
          usage.isQuotaOnlyPricing ? " is-quota-only" : ""
        }" data-action="openPricingSettings" data-unpriced-task-id="${escapeHtml(
          taskId
        )}" data-provider="${escapeHtml(
          usage.unpricedProvider || usage.cli
        )}" data-model="${escapeHtml(
          usage.unpricedModel || ""
        )}" title="${
          usage.isQuotaOnlyPricing
            ? "额度制模型无公开价，以周占比为主指标；仍可在设置中手动指定参考价"
            : "点击在设置中补充单价"
        }">${escapeHtml(
          usage.isQuotaOnlyPricing ? usage.costText : "单价未知"
        )}</button>`
      : `<b class="${usage.costUsd === null ? "unknown" : ""}">${escapeHtml(
          usage.costText
        )}</b>`;
    // Details order: weekly quota share FIRST, then tokens, then USD LAST
    const usageLine = `<span class="row-usage">${shareHtml}${tokensHtml}<span class="row-price">${priceInner}</span></span>`;
    const rollupLine =
      usage.hasSubtree && usage.subtreeCostText && usage.subtreeTokensSummaryText
        ? `<span class="row-rollup"><span>含下级</span><span>${escapeHtml(
            usage.subtreeTokensSummaryText
          )}</span><span class="split">|</span><b>${escapeHtml(
            usage.subtreeCostText
          )}</b></span>`
        : "";
    return `${usageLine}${rollupLine}`;
  }

  private renderSnapshotQuotaSection(quota: MonitorQuotaViewModel): string {
    const rowsHtml = quota.providers
      .map((prov) => {
        const groupedCls = prov.rows.length > 1 ? " grouped" : "";
        const staleCls = prov.stale ? " stale" : "";
        const provHtml = `<div class="qprovider${staleCls}" data-provider="${escapeHtml(
          prov.provider
        )}"><strong>${escapeHtml(prov.title)}</strong><small>${escapeHtml(
          prov.ageText
        )}</small></div>`;
        const cellsHtml = prov.rows
          .map((row, idx) => {
            const renderCell = (
              w: MonitorQuotaViewModel["providers"][0]["rows"][0]["fiveHour"]
            ): string => {
              if (!w.available || w.usedPercent === null) {
                return '<div class="qcell na" title="没有此窗口的数据"><span>未知</span><div class="qrail"></div></div>';
              }
              return `<div class="qcell${
                w.isWarn ? " warn" : ""
              }" aria-label="${escapeHtml(w.ariaLabel)}" title="${escapeHtml(
                w.ariaLabel
              )}"><div class="qread"><b>${escapeHtml(
                w.usedPercentText
              )}</b><time>${escapeHtml(
                w.resetTimeText
              )}</time></div><div class="qrail"><i style="width:${
                w.usedPercent
              }%"></i></div></div>`;
            };
            const planInner = row.isStaleBadge
              ? `<span class="stale-txt">${escapeHtml(
                  row.planSubText || "快照较早"
                )}</span>${
                  row.label && row.label !== "未知"
                    ? `<small>${escapeHtml(row.label)}</small>`
                    : ""
                }`
              : `<strong>${escapeHtml(row.label)}</strong>${
                  row.planSubText
                    ? `<small>${escapeHtml(row.planSubText)}</small>`
                    : ""
                }`;
            return `${
              idx === 0 ? provHtml : ""
            }<div class="qplan">${planInner}</div>${renderCell(
              row.fiveHour
            )}${renderCell(row.sevenDay)}`;
          })
          .join("");
        return `<div class="qrow qgrid${groupedCls}" data-quota-provider="${escapeHtml(
          prov.provider
        )}">${cellsHtml}</div>`;
      })
      .join("");

    return `<section class="quota" id="quotaSection" aria-label="套餐额度">
      <div class="qtop">
        <button id="quotaToggle" class="qgrid quota-toggle" type="button" aria-expanded="${String(
          !quota.collapsed
        )}" aria-controls="quotaRows" title="本地快照 · 每 60 秒检查一次 · 时间为本地重置时间">
          <b>${renderInlineSvg("chevron")}套餐额度 · 已用</b>
          <span class="qh">5 小时 / 重置</span>
          <span class="qh">7 天 / 重置</span>
          <span class="qs" id="quotaSummary">${escapeHtml(
            quota.collapsedSummaryText
          )}</span>
        </button>
        <button class="icon-btn gear-btn" id="openSettingsBtn" type="button" data-action="openSettings" title="打开 LordOfAgent 设置" aria-label="打开 LordOfAgent 设置">${renderInlineSvg(
          "gear"
        )}</button>
      </div>
      <div id="quotaRows"${quota.collapsed ? " hidden" : ""}>${rowsHtml}</div>
    </section>`;
  }

  private renderSnapshotTimelineSection(
    timeline: MonitorTimelineViewModel
  ): string {
    const hours = timeline.windowHours;
    const style = this.timelineStyle;
    const unit = this.timelineUnit;
    const isGraphicStyle = style !== "color";
    const p95Wpm = computeTimelineP95Rate(timeline);
    const p95Quota = computeTimelineP95QuotaRate(timeline);
    const snapshotTrackW = 640;
    let snapSvgUid = 0;
    const ticks = timeline.ticks6;
    const gridHtml = `<div class="tl-grid">${ticks
      .map((tk) => `<i${tk.isNow ? ' class="now"' : ""} style="left:${tk.pct}%"></i>`)
      .join("")}</div>`;
    const lanesHtml = timeline.lanes
      .map((lane) => {
        const rowsHtml = lane.rows
          .map((row) => {
            const endIconName =
              row.visualKind === "failed"
                ? "x"
                : row.visualKind === "cancelled"
                ? "dash"
                : row.visualKind === "queued"
                ? "hollow"
                : row.visualKind === "waiting_approval"
                ? "waiting_approval"
                : row.visualKind === "waiting_user"
                ? "waiting_user"
                : "done";
            const unreadDot = row.isUnread
              ? '<i class="unread" aria-label="未读"></i>'
              : "";
            const isActiveBar =
              row.status === "running" ||
              row.status === "queued" ||
              row.status === "waiting_approval" ||
              row.status === "waiting_user";
            const deadlineTickHtml =
              isActiveBar && row.deadlineFrac !== null
                ? `<span class="tl-deadline-tick" data-deadline-task-id="${escapeHtml(
                    row.taskId
                  )}" style="left:min(calc(100% - 1px),max(1px,${
                    Math.round(row.deadlineFrac * 10000) / 100
                  }%))" title="${escapeHtml(
                    row.deadlineTimeLabel
                      ? `预计截止 ${row.deadlineTimeLabel}`
                      : "预计截止"
                  )}"></span>`
                : "";
            const stallMarkerHtml = row.suspectedStall
              ? `<span class="tl-stall-marker" aria-label="疑似停滞">${renderInlineSvg(
                  "stall"
                )}${unreadDot}</span>`
              : "";
            const endBadge =
              row.visualKind === "running"
                ? stallMarkerHtml ||
                  (unreadDot ? `<span class="tl-run-unread">${unreadDot}</span>` : "")
                : `<span class="tl-end">${renderInlineSvg(endIconName)}${unreadDot}</span>`;
            const overdueStart = Math.max(0, Math.min(1, row.overdueStartFrac ?? 0));
            const overdueOverlayHtml = row.isOverdue
              ? row.isEndpoint
                ? '<span class="tl-bar-overdue is-endpoint"></span>'
                : `<span class="tl-bar-overdue${
                    overdueStart === 0 ? " full" : ""
                  }" style="left:${
                    Math.round(overdueStart * 10000) / 100
                  }%;width:${
                    Math.round((1 - overdueStart) * 10000) / 100
                  }%"></span>`
              : "";
            const originStub = row.parentOutsideWindow
              ? `<span class="tl-origin-stub" title="来自 ${escapeHtml(
                  row.originHintTitle || "窗口外父任务"
                )}"></span>`
              : "";
            const rowCli = escapeHtml(row.cli || "unknown");
            const isConvRow = row.rowKind === "conversation";
            const segs =
              Array.isArray(row.segments) && row.segments.length > 0
                ? row.segments
                : [
                    {
                      segmentId: `${row.workId}:${row.taskId}`,
                      roundId: row.taskId,
                      workId: row.workId,
                      roundIndex: 1,
                      cli: row.cli || "unknown",
                      title: row.title,
                      status: row.status,
                      statusLabel: row.statusLabel,
                      visualKind: row.visualKind,
                      startMs: row.startMs,
                      endMs: row.endMs,
                      clippedStartMs: row.clippedStartMs,
                      clippedEndMs: row.clippedEndMs,
                      clippedLeft: row.clippedLeft,
                      clippedRight: row.clippedRight,
                      startFrac: row.startFrac,
                      endFrac: row.endFrac,
                      widthFrac: row.widthFrac,
                      anchorFrac: row.anchorFrac,
                      isEndpoint: row.isEndpoint,
                      isFinished: row.isFinished,
                      isUnread: row.isUnread,
                      timeRangeText: row.timeRangeText,
                      durationText: row.durationText,
                      deadlineFrac: row.deadlineFrac,
                      deadlineBeforeWindow: row.deadlineBeforeWindow,
                      isOverdue: row.isOverdue,
                      overdueStartFrac: row.overdueStartFrac,
                      suspectedStall: row.suspectedStall,
                      usage: row.usage,
                      consumption: {
                        cli: row.cli || "unknown",
                        quality: "unknown" as const,
                        observationQuality: "unavailable" as const,
                        baselineUncertain: false,
                        level: null,
                        weightedTokens: null,
                        weightedTokensPerMin: null,
                        costUsd: null,
                        costPerMinUsd: null,
                        priced: false,
                        weightSource: null,
                        tokens: null,
                        weeklySharePct: null,
                        weeklyShareStatus: null,
                        weeklyShareLabel: null,
                        weeklyShareReason: null,
                        durationMs: Math.max(0, row.endMs - row.startMs),
                      },
                      tooltip: row.tooltip,
                    },
                  ];
            const barsHtml = segs
              .map((seg) => {
                const segHeat = seg.heatProfile ?? row.heatProfile ?? null;
                const sEndIcon =
                  seg.visualKind === "failed"
                    ? "x"
                    : seg.visualKind === "cancelled"
                    ? "dash"
                    : seg.visualKind === "queued"
                    ? "hollow"
                    : seg.visualKind === "waiting_approval"
                    ? "waiting_approval"
                    : seg.visualKind === "waiting_user"
                    ? "waiting_user"
                    : "done";
                const sUnreadDot = seg.isUnread
                  ? '<i class="unread" aria-label="未读"></i>'
                  : "";
                const sStallMarker = seg.suspectedStall
                  ? `<span class="tl-stall-marker" aria-label="疑似停滞">${renderInlineSvg(
                      "stall"
                    )}${sUnreadDot}</span>`
                  : "";
                const rawSnapW = seg.isEndpoint ? 0 : seg.widthFrac * snapshotTrackW;
                const isColorShortCompleted =
                  !isGraphicStyle &&
                  !isConvRow &&
                  seg.visualKind === "completed" &&
                  isShortTimelineSegment(rawSnapW, seg.isEndpoint);
                let sEndBadge = "";
                if (isConvRow) {
                  sEndBadge =
                    seg.visualKind === "running"
                      ? '<span class="tl-conv-dot" aria-hidden="true"></span>'
                      : "";
                } else if (seg.visualKind === "running") {
                  sEndBadge =
                    sStallMarker ||
                    (sUnreadDot
                      ? `<span class="tl-run-unread">${sUnreadDot}</span>`
                      : "");
                } else if (isColorShortCompleted) {
                  const sShortRate = resolveSegmentEffectiveRateWpm(
                    seg,
                    segHeat
                  );
                  const sShortFill = computeShortBadgeRateFill(sShortRate, p95Wpm);
                  const sBadgeKind =
                    sShortFill.kind === "rate" && sShortFill.isOver
                      ? "overcap"
                      : sShortFill.kind;
                  const sFillPct = Math.round(sShortFill.fillFrac * 1000) / 10;
                  const sZeroMark =
                    sBadgeKind === "zero"
                      ? '<i class="tl-end-zero-bar" aria-hidden="true"></i>'
                      : "";
                  sEndBadge =
                    `<span class="tl-end is-short-rate-badge${
                      sBadgeKind === "overcap" ? " is-overcap" : ""
                    }" data-badge-rate="${sBadgeKind}" data-fill-frac="${sShortFill.fillFrac.toFixed(
                      3
                    )}" style="--short-fill-pct:${sFillPct}%">` +
                    `${sZeroMark}${renderInlineSvg(sEndIcon)}${sUnreadDot}</span>`;
                } else {
                  sEndBadge = `<span class="tl-end">${renderInlineSvg(
                    sEndIcon
                  )}${sUnreadDot}</span>`;
                }
                const sOverStart = Math.max(
                  0,
                  Math.min(1, seg.overdueStartFrac ?? 0)
                );
                const sOverOverlay = seg.isOverdue
                  ? seg.isEndpoint
                    ? '<span class="tl-bar-overdue is-endpoint"></span>'
                    : `<span class="tl-bar-overdue${
                        sOverStart === 0 ? " full" : ""
                      }" style="left:${
                        Math.round(sOverStart * 10000) / 100
                      }%;width:${
                        Math.round((1 - sOverStart) * 10000) / 100
                      }%"></span>`
                  : "";
                const sOverCls = seg.isOverdue ? " is-overdue" : "";
                const sStallCls = seg.suspectedStall ? " is-stalled" : "";
                const sCli = escapeHtml(seg.cli || row.cli || "unknown");
                const isHeatBar = Boolean(
                  seg.visualKind !== "queued" &&
                    segHeat &&
                    Array.isArray(segHeat.buckets) &&
                    segHeat.buckets.length > 0
                );
                const segUseQuota =
                  unit === "quota_pct_hr" &&
                  typeof seg.consumption?.quotaPctPerHour === "number" &&
                  Number.isFinite(seg.consumption.quotaPctPerHour) &&
                  seg.consumption.quotaPctPerHour > 0;
                let sRateLevel = segUseQuota
                  ? quotaRateToHeatLevel(seg.consumption.quotaPctPerHour, p95Quota, false)
                  : seg.consumption?.level;
                if ((sRateLevel === null || sRateLevel === undefined) && isHeatBar && segHeat) {
                  let maxLvl = 1;
                  for (const b of segHeat.buckets) {
                    if (Array.isArray(b) && typeof b[3] === "number" && b[3] > maxLvl) {
                      maxLvl = b[3];
                    }
                  }
                  sRateLevel = maxLvl;
                }
                const sRateAttr =
                  sRateLevel !== null && sRateLevel !== undefined
                    ? String(sRateLevel)
                    : "unknown";
                const segHeatGradStyle =
                  !isGraphicStyle && isHeatBar && segHeat
                    ? buildHeatGradientCssServer(
                        segHeat,
                        seg.clippedStartMs,
                        seg.clippedEndMs,
                        unit,
                        p95Quota
                      )
                    : "";
                let sInner = "";
                if (isGraphicStyle) {
                  const snapSpanW = seg.isEndpoint ? 20 : Math.max(8, Math.round(rawSnapW * 10) / 10);
                  const svgMarkup = renderTimelineSegmentGraphicSvg({
                    style,
                    seg,
                    isConvRow,
                    heatProfile: segHeat,
                    p95Wpm,
                    unit,
                    p95Quota,
                    spanW: snapSpanW,
                    renderedWidthPx: rawSnapW,
                    uid: `tlsnap_${++snapSvgUid}`,
                  });
                  sInner = `<span class="tl-svg-host">${svgMarkup}</span>`;
                } else {
                  sInner = seg.isEndpoint
                    ? `<span class="tl-point ${escapeHtml(
                        seg.visualKind
                      )}${sOverCls}${sStallCls}">${sOverOverlay}${sEndBadge}</span>`
                    : `<span class="tl-ink ${escapeHtml(seg.visualKind)}${
                        seg.clippedLeft ? " clipped" : ""
                      }${isHeatBar ? " is-heat-strip" : ""}${sOverCls}${sStallCls}" style="height:${Math.max(
                        5,
                        13 - 3 * Math.min(row.depth, 3)
                      )}px${isHeatBar ? segHeatGradStyle : ""}">${sOverOverlay}${sEndBadge}</span>`;
                }
                const sLeftPct = Math.round(seg.startFrac * 10000) / 100;
                const sWidthPct = Math.round(seg.widthFrac * 10000) / 100;
                return `<button type="button" class="tl-bar ${escapeHtml(
                  seg.visualKind
                )}${seg.isEndpoint ? " is-endpoint" : ""}${
                  isConvRow ? " is-conversation" : ""
                }" data-bar="${escapeHtml(
                  row.taskId
                )}" data-seg-id="${escapeHtml(
                  seg.segmentId
                )}" data-cli="${sCli}" data-rate="${escapeHtml(
                  sRateAttr
                )}" data-work-id="${escapeHtml(
                  row.workId
                )}" data-round-id="${escapeHtml(
                  seg.roundId
                )}" data-multi-seg="${
                  segs.length > 1 ? "1" : "0"
                }" aria-label="定位 ${escapeHtml(row.title)} 第 ${
                  seg.roundIndex
                } 轮 ${escapeHtml(seg.statusLabel)}" style="left:${sLeftPct}%;width:${
                  seg.isEndpoint ? "20px" : `max(18px,${sWidthPct}%)`
                }">${sInner}</button>`;
              })
              .join("");
            const queuedBadgeHtml =
              row.queuedRoundCount > 0
                ? `<span class="tl-queued-badge" title="后续排队 ${row.queuedRoundCount} 轮">后续 ${row.queuedRoundCount} 轮</span>`
                : "";
            const rowUnitFallback =
              unit === "quota_pct_hr" && row.hasQuotaCalibration === false;
            const unitFallbackReason =
              row.quotaFallbackReason || "该时段配额池未校准";
            const unitFallbackBadgeHtml = rowUnitFallback
              ? `<span class="tl-unit-fallback-badge" data-unit-fallback="tok" title="${escapeHtml(
                  `${unitFallbackReason}，已回退显示 等效 token/min`
                )}">tok</span>`
              : "";
            const convBadgeHtml = isConvRow
              ? '<span class="tl-conv-badge" aria-label="主会话">主</span>'
              : "";
            const ownTotalText = escapeHtml(row.ownTotalDisplay || "—");
            return `<div class="tl-plotrow${
              isConvRow ? (row.isUnread ? " is-conversation main-reply-unseen" : " is-conversation") : ""
            }${rowUnitFallback ? " is-unit-fallback" : ""}" data-task-id="${escapeHtml(
              row.taskId
            )}" data-work-id="${escapeHtml(row.workId)}" data-cli="${rowCli}"${
              rowUnitFallback ? ' data-unit-fallback="tok"' : ""
            }>
              <div class="tl-tag" style="--tl-d:${row.depth}" title="${escapeHtml(
              row.originHintTitle
                ? `${row.title}（来自 ${row.originHintTitle}）`
                : row.title
            )}">${row.hasParentTask ? renderInlineSvg("branch") : ""}${convBadgeHtml}<span class="tl-tag-name">${escapeHtml(
              row.title
            )}</span>${unitFallbackBadgeHtml}${queuedBadgeHtml}</div>
              <div class="tl-track">${originStub}${deadlineTickHtml}${barsHtml}</div>
              <span class="tl-row-total" data-partial="${
                row.ownPartial ? "1" : "0"
              }">${ownTotalText}</span>
            </div>`;
          })
          .join("");
        return `<div class="tl-lane" data-lane-key="${escapeHtml(
          lane.laneKey
        )}"><div class="tl-caption">${renderInlineSvg("group")}<span>${escapeHtml(
          lane.cardName
        )}</span></div>${rowsHtml}<svg class="tl-lines" aria-hidden="true"></svg></div>`;
      })
      .join("");

    const p95LegendText =
      unit === "quota_pct_hr"
        ? formatP95QuotaCompact(p95Quota)
        : formatP95RateCompact(p95Wpm);
    const rateLegendItem = isGraphicStyle
      ? `<span class="tl-leg-scale">满格 P95 ≈ <strong>${escapeHtml(
          p95LegendText
        )}</strong>（平方根）</span>`
      : unit === "quota_pct_hr"
      ? `<span class="tl-leg-ramp" title="周额度 %/h（未校准池自动回退并标 tok）"><b class="tl-sw r1"></b><b class="tl-sw r2"></b><b class="tl-sw r3"></b><b class="tl-sw r4"></b><b class="tl-sw r5"></b><b class="tl-sw ru" title="未知"></b>周额度 %/h</span>`
      : `<span class="tl-leg-ramp" title="等效 token/min：1=&lt;10k · 2=10–50k · 3=50–200k · 4=200–800k · 5=≥800k"><b class="tl-sw r1"></b><b class="tl-sw r2"></b><b class="tl-sw r3"></b><b class="tl-sw r4"></b><b class="tl-sw r5"></b><b class="tl-sw ru" title="未知"></b>速率</span>`;

    const legendHtml = `<div class="tl-legend" id="timelineLegend">
      <span class="tl-leg-cli" data-cli="claude"><i></i>Claude</span>
      <span class="tl-leg-cli" data-cli="codex"><i></i>Codex</span>
      <span class="tl-leg-cli" data-cli="agy"><i></i>agy</span>
      <span class="tl-leg-sep" aria-hidden="true">|</span>
      ${rateLegendItem}
      <span class="tl-leg-overdue" title="超出预计时长（琥珀斜纹与边框叠加于速率之上）"><b class="tl-sw ov"></b>超时</span>
      <span class="tl-leg-sep" aria-hidden="true">|</span>
      <span class="tl-leg-glyph">✓ 完成 <strong>${timeline.statusCounts.completed}</strong></span>
      <span class="tl-leg-glyph">✗ 失败 <strong>${timeline.statusCounts.failed}</strong></span>
      <span class="tl-leg-glyph">⊘ 取消 <strong>${timeline.statusCounts.cancelled}</strong></span>
      <span class="tl-leg-glyph">运行 <strong>${timeline.statusCounts.running}</strong></span>
    </div>`;

    return `<section class="timeline-section" id="timelineSection" data-tl-style="${escapeHtml(
      style
    )}" data-tl-unit="${escapeHtml(unit)}"${timeline.hasTasksOverall ? "" : " hidden"}>
      <div class="tl-header">
        <div class="tl-title">${renderInlineSvg("timeline")}<span>任务时间线</span></div>
        <div class="tl-controls">
          ${renderTimelineStylePickerHtml(style)}
          ${renderTimelineUnitToggleHtml(unit)}
          <div class="tl-switch" id="timelineRangeSwitch" role="group" aria-label="时间范围">
            <button type="button" class="tl-range-btn" data-window-hours="1" aria-pressed="${String(
              hours === 1
            )}">1h</button>
            <button type="button" class="tl-range-btn" data-window-hours="6" aria-pressed="${String(
              hours === 6
            )}">6h</button>
            <button type="button" class="tl-range-btn" data-window-hours="24" aria-pressed="${String(
              hours === 24
            )}">24h</button>
          </div>
        </div>
      </div>
      ${legendHtml}
      <div class="tl-chart" id="timelineChart" data-tl-style="${escapeHtml(
        style
      )}" data-tl-unit="${escapeHtml(unit)}">
        <div class="tl-axis">
          <div class="tl-clock" id="timelineClock">${renderInlineSvg(
            "queued"
          )}<span>${escapeHtml(timeline.clockText)}</span></div>
          <div class="tl-ticks" id="timelineTicks">${ticks
            .map((tk) => {
              const cls = `tl-tick${tk.isNow ? " now" : ""}${
                tk.pct < 10 ? " edge-left" : ""
              }`;
              const edgeStyle =
                tk.pct >= 92 ? ";transform:translateX(-100%)" : "";
              return `<span class="${cls}" style="left:${tk.pct}%${edgeStyle}">${escapeHtml(
                tk.label
              )}</span>`;
            })
            .join("")}</div>
          <span class="tl-axis-total">累计</span>
        </div>
        <div class="tl-scroll" id="timelineChartScroll">
          <div class="tl-empty-window" id="timelineEmptyWindow"${
            timeline.hasTasksOverall && !timeline.hasVisibleTasks ? "" : " hidden"
          }>当前时间段内无任务</div>
          <div class="tl-lanes" id="timelineLanes"${
            timeline.hasVisibleTasks ? "" : " hidden"
          }>${gridHtml}${lanesHtml}</div>
        </div>
      </div>
    </section>`;
  }

  private renderSnapshotTreePayloadNode(
    item: MonitorWebviewTreeNodePayload
  ): string {
    const children = item.children ?? [];
    const hasChildren = children.length > 0;
    const expanded = item.isExpanded;
    const toggleId =
      item.kind === "task" && item.taskId ? item.taskId : item.nodeKey;
    const toggle = hasChildren
      ? `<button class="tree-toggle" type="button" data-toggle="${escapeHtml(
          toggleId
        )}" data-node-key="${escapeHtml(item.nodeKey)}"${
          item.taskId ? ` data-task-id="${escapeHtml(item.taskId)}"` : ""
        } aria-expanded="${String(expanded)}" aria-controls="children-${escapeHtml(
          item.nodeKey
        )}" aria-label="展开或收起子项">${renderInlineSvg("chevron")}</button>`
      : '<span class="tree-space"></span>';

    let mainRowHtml = "";
    if (item.kind === "conversation") {
      const chipHtml =
        hasChildren && !expanded && item.descendantCountsPart
          ? `<span class="descendant-chip${
              item.descendantHasAttention ? " has-attention" : ""
            }" title="后代任务">${escapeHtml(item.descendantCountsPart)}</span>`
          : "";
      const unreadVisible = item.isUnread || item.showBubbledUnreadDot;
      const eventText =
        item.lastEventText && item.lastEventText !== "—"
          ? `最近事件 ${item.lastEventText}`
          : "";
      const convStateHtml = this.renderS1BadgeMarkup(
        item.statusBadge,
        item.statusLabel
      );
      const mainUnseenCls = item.hasMainUnseenReply ? " main-reply-unseen" : "";
      const mainUnseenAttr = item.hasMainUnseenReply
        ? ' data-main-reply-unseen="1"'
        : "";
      const convCliAttr = item.cli ? ` data-cli="${escapeHtml(item.cli)}"` : "";
      const convElapsedHtml = item.elapsedText
        ? `<span class="conv-elapsed">${escapeHtml(item.elapsedText)}</span>`
        : "";
      mainRowHtml = `<div class="conv-row ${escapeHtml(
        item.status
      )}${item.isClosed ? " closed" : ""}${mainUnseenCls}"${mainUnseenAttr}${convCliAttr} role="button" tabindex="0" data-session-key="${escapeHtml(
        item.sessionKey ?? ""
      )}" data-node-key="${escapeHtml(item.nodeKey)}" aria-label="${escapeHtml(
        item.tooltip
      )}" title="${escapeHtml(item.tooltip)}">
        <span class="status-icon">${renderInlineSvg("conversation")}</span>
        <span class="copy">
          <span class="title">${escapeHtml(item.title)}</span>
          <span class="meta">${escapeHtml(item.cliLabel)}<span class="sep">·</span>会话</span>
        </span>
        <span class="event-time">${escapeHtml(eventText)}</span>
        <span class="right">
          <span class="right-copy">
            ${chipHtml}
            ${convElapsedHtml}
            ${convStateHtml}
          </span>
          ${unreadVisible ? '<span class="unread" aria-label="未读"></span>' : ""}
        </span>
      </div>`;
    } else if (item.kind === "finished_summary") {
      const directMeta = item.isCardDirectRoot
        ? '<span class="direct-badge">卡片直接委派</span>'
        : "";
      mainRowHtml = `<button class="summary-row" type="button" data-fin-toggle="${escapeHtml(
        item.nodeKey
      )}" data-node-key="${escapeHtml(item.nodeKey)}" aria-expanded="${String(
        expanded
      )}" title="${escapeHtml(item.tooltip)}">
        <span class="status-icon">${renderInlineSvg("archive")}</span>
        <span class="copy">
          <span class="title">${escapeHtml(item.title)}</span>
          ${directMeta ? `<span class="meta">${directMeta}</span>` : ""}
        </span>
        <span class="event-time"></span>
        <span class="right">
          ${
            item.showBubbledUnreadDot
              ? '<span class="unread" aria-label="未读"></span>'
              : ""
          }
        </span>
      </button>`;
    } else {
      const eventText =
        item.lastEventText && item.lastEventText !== "—"
          ? `最近事件 ${item.lastEventText}`
          : "";
      const chipHtml =
        hasChildren && !expanded && item.descendantCountsPart
          ? `<span class="descendant-chip${
              item.descendantHasAttention ? " has-attention" : ""
            }" title="后代任务">${escapeHtml(item.descendantCountsPart)}</span>`
          : "";
      const unreadVisible = item.isUnread || item.showBubbledUnreadDot;
      const sep = '<span class="sep">·</span>';
      const metaBits = [item.nickname, item.cliLabel]
        .map((b) => b.trim())
        .filter((b, i, a) => b && (i === 0 || a[i - 1].toLowerCase() !== b.toLowerCase()));
      const directHtml = item.isCardDirectRoot
        ? `${sep}<span class="direct-badge">卡片直接委派</span>`
        : "";
      const modelHtml = item.model
        ? `<span class="model">${sep}${escapeHtml(item.model)}</span>`
        : "";
      const roundBadgeHtml = item.roundBadgeText
        ? `<button type="button" class="row-round-toggle" data-action="toggleWorkRounds" data-work-id="${escapeHtml(
            item.workId ?? ""
          )}" data-task-id="${escapeHtml(
            item.taskId ?? ""
          )}" aria-expanded="${String(
            Boolean(item.roundsExpanded)
          )}" title="展开或收起轮次历史">${escapeHtml(
            item.roundBadgeText
          )}</button>`
        : "";
      const inferredHtml = item.workInferred
        ? '<span class="row-tag-muted">历史推断</span>'
        : "";
      const nativeHiddenHtml = item.nativeParallelHidden
        ? '<span class="row-tag-muted row-tag-native-hidden">内部并行不可见</span>'
        : "";
      const lineageHtml = Array.isArray(item.lineageTags)
        ? item.lineageTags
            .map((t) => `<span class="row-tag-muted">${escapeHtml(t)}</span>`)
            .join("")
        : "";
      const srcHint = item.sourceParentTitle || item.parentHintTitle;
      const parentHtml = srcHint
        ? `<span class="parent-hint-wrap">${sep}<span class="parent-hint">${
            item.sourceParentTitle
              ? escapeHtml(srcHint)
              : `父任务：${escapeHtml(srcHint)}`
          }</span></span>`
        : "";
      const warnHtml = item.permissionWarning
        ? `<span class="perm-warn-wrap">${sep}${
            item.policyDeniedDeepLink
              ? `<button type="button" class="perm-warn perm-link" data-action="openPermissionsSettings" data-perm-task-id="${escapeHtml(
                  item.taskId ?? ""
                )}" title="点击在设置中查看权限规则">${escapeHtml(
                  item.permissionWarning
                )}</button>`
              : `<span class="perm-warn">${escapeHtml(
                  item.permissionWarning
                )}</span>`
          }</span>`
        : "";
      const usageHtml = this.renderSnapshotUsageMarkup(
        item.usage,
        item.taskId ?? ""
      );
      const inboxCount = item.inboxUnackedCount ?? 0;
      const hasInboxBadge = inboxCount > 0;
      const badgesHtml =
        hasInboxBadge || item.isOverdue || item.suspectedStall
          ? `<span class="row-badges">${
              hasInboxBadge
                ? `<span class="badge-inbox" title="${escapeHtml(
                    item.inboxHoverText || `消息 ${inboxCount}`
                  )}">消息 ${inboxCount}</span>`
                : ""
            }${
              item.isOverdue
                ? `<span class="badge-overdue" title="${escapeHtml(
                    item.overrunText ? `超时 ${item.overrunText}` : "超时"
                  )}">超时</span>`
                : ""
            }${
              item.suspectedStall
                ? '<span class="badge-stall" title="疑似停滞：日志或对话记录长时间未更新">疑似停滞</span>'
                : ""
            }</span>`
          : "";
      const allowSendBtn = Boolean(item.canSendUnified ?? item.canSendMessage);
      const rowActionsHtml = allowSendBtn
        ? `<span class="row-actions"><button type="button" class="row-msg-btn" data-action="openMsgBox" data-task-id="${escapeHtml(
            item.taskId ?? ""
          )}" title="给此工作发指令">发指令</button><button type="button" class="row-more-btn" data-action="openRowMenu" data-task-id="${escapeHtml(
            item.taskId ?? ""
          )}" aria-label="任务操作" title="更多操作">⋯</button></span>`
        : '<span class="row-actions" hidden></span>';
      const durationDisplay = item.etaSummaryText || item.elapsedText;
      const taskStateHtml = this.renderS1BadgeMarkup(
        item.statusBadge,
        item.statusLabel
      );

      mainRowHtml = `<div class="row ${escapeHtml(item.status)}${
        item.inFinishedFold ? " in-finished-fold" : ""
      }${item.isUserOwned ? " is-user-owned" : ""}${
        allowSendBtn ? " can-msg" : ""
      }" role="button" tabindex="0" data-id="${escapeHtml(
        item.taskId ?? ""
      )}" data-work-id="${escapeHtml(
        item.workId ?? ""
      )}" data-node-key="${escapeHtml(item.nodeKey)}" aria-label="${escapeHtml(
        item.tooltip
      )}" title="${escapeHtml(item.tooltip)}">
        <span class="status-icon">${renderInlineSvg(item.iconKey)}</span>
        <span class="copy">
          <span class="title"><span class="title-text">${escapeHtml(item.title)}</span>${roundBadgeHtml}${inferredHtml}${nativeHiddenHtml}${lineageHtml}</span>
          <span class="meta">${metaBits
            .map((b) => escapeHtml(b))
            .join(sep)}${directHtml}${modelHtml}${parentHtml}${warnHtml}</span>
        </span>
        <span class="event-time">${escapeHtml(eventText)}</span>
        <span class="right">
          <span class="right-copy">
            ${chipHtml}
            ${badgesHtml}
            ${taskStateHtml}
            <span class="duration">${escapeHtml(durationDisplay)}</span>
          </span>
          ${
            unreadVisible
              ? '<span class="unread" aria-label="未读"></span>'
              : ""
          }
        </span>
        ${rowActionsHtml}
        ${usageHtml}
      </div>`;
    }

    const childrenHtml = hasChildren
      ? `<div class="children" id="children-${escapeHtml(item.nodeKey)}"${
          expanded ? "" : " hidden"
        }>${children
          .map((c) => this.renderSnapshotTreePayloadNode(c))
          .join("")}</div>`
      : "";
    const usageClasses = item.usage
      ? item.usage.hasSubtree
        ? " has-usage has-rollup"
        : " has-usage"
      : "";
    const roundDrawerHtml =
      item.kind === "task" &&
      item.roundsExpanded &&
      Array.isArray(item.rounds) &&
      item.rounds.length > 0
        ? `<div class="round-history" data-work-id="${escapeHtml(
            item.workId ?? ""
          )}">${item.rounds
            .map((r) => {
              const isHi =
                item.highlightedRoundId &&
                (item.highlightedRoundId === r.roundId ||
                  item.highlightedRoundId === r.taskId);
              const uHtml = r.isUnread
                ? '<span class="round-unread-badge">本轮未读</span>'
                : "";
              const usgHtml = r.usageSummaryText
                ? `<span class="round-usage">${escapeHtml(
                    r.usageSummaryText
                  )}</span>`
                : "";
              const natHtml = r.nativeParallelHidden
                ? '<span class="row-tag-muted">内部并行不可见</span>'
                : "";
              const rBadge = this.resolveTaskBadgeSpec(r.status, {
                inFinishedFold: true,
                isUserOwned: Boolean(item.isUserOwned),
                statusLabel: r.statusLabel,
              });
              const rBadgeHtml = this.renderS1BadgeMarkup(rBadge, r.statusLabel);
              return `<div class="round-row${
                isHi ? " round-highlighted" : ""
              }" data-round-id="${escapeHtml(r.roundId)}" data-task-id="${escapeHtml(
                r.taskId
              )}"><span class="round-main"><span class="round-idx">第 ${
                r.roundIndex
              } 轮</span>${rBadgeHtml}${uHtml}${natHtml}<span class="round-time">${escapeHtml(
                r.timeRangeText
              )}</span>${usgHtml}</span><button type="button" class="row-mini-btn round-result-btn" data-action="viewRoundResult" data-round-id="${escapeHtml(
                r.roundId
              )}" data-task-id="${escapeHtml(r.taskId)}" data-work-id="${escapeHtml(
                item.workId ?? ""
              )}">查看结果</button></div>`;
            })
            .join("")}</div>`
        : "";
    return `<div class="node ${hasChildren ? "has-kids" : "is-leaf"}${usageClasses}" data-node="${escapeHtml(
      toggleId
    )}" data-node-key="${escapeHtml(item.nodeKey)}">
      <div class="node-line">${toggle}${mainRowHtml}</div>
      ${roundDrawerHtml}
      ${childrenHtml}
    </div>`;
  }

  private renderSnapshotAttentionJump(row: MonitorTaskRowModel): string {
    const hasInboxBadge = row.inboxUnackedCount > 0;
    const overdueBadgeHtml =
      hasInboxBadge || row.isOverdue
        ? `<span class="row-badges">${
            hasInboxBadge
              ? `<span class="badge-inbox" title="${escapeHtml(
                  row.inboxHoverText || `消息 ${row.inboxUnackedCount}`
                )}">消息 ${row.inboxUnackedCount}</span>`
              : ""
          }${
            row.isOverdue
              ? `<span class="badge-overdue" title="${escapeHtml(
                  row.overrunText ? `超时 ${row.overrunText}` : "超时"
                )}">超时</span>`
              : ""
          }</span>`
        : "";
    const durationDisplay = row.etaSummaryText || row.elapsedText;
    const jumpBadge = this.resolveTaskBadgeSpec(row.status, {
      inFinishedFold: false,
      isUserOwned: row.isUserOwned,
      waitingChildLabel: row.waitingChildLabel,
      workStatusWord: row.workStatusWord,
      statusLabel: row.statusLabel,
    });
    const jumpBadgeHtml = this.renderS1BadgeMarkup(jumpBadge, row.statusLabel);
    return `<button class="attention-jump ${escapeHtml(
      row.status
    )}" type="button" data-jump-task-id="${escapeHtml(
      row.taskId
    )}" aria-label="定位 ${escapeHtml(row.title)}" title="${escapeHtml(
      row.tooltip
    )}">
      <span class="status-icon">${renderInlineSvg(row.iconKey)}</span>
      <span class="copy">
        <span class="title">${escapeHtml(row.title)}</span>
        <span class="meta">${this.renderSnapshotMeta(row, "attention")}</span>
      </span>
      <span class="right">
        <span class="right-copy">
          ${overdueBadgeHtml}
          ${jumpBadgeHtml}
          <span class="duration">${escapeHtml(durationDisplay)}</span>
        </span>
        ${row.isUnread ? '<span class="unread" aria-label="未读"></span>' : ""}
      </span>
    </button>`;
  }

  private buildSnapshotMarkup(vm: MonitorViewModel): string {
    const compactBtn = `<button class="icon-btn" id="compact" type="button" title="紧凑模式" aria-label="紧凑模式" aria-pressed="${String(
      this.compactMode
    )}">${renderInlineSvg(this.compactMode ? "normal" : "compact")}</button>`;

    const attentionSection = `<section class="attention" id="attention"${
      vm.attentionCount === 0 ? " hidden" : ""
    }>
      <div class="heading" id="attentionHeading">
        <h2>需要你处理</h2>
        <span class="count" id="attentionCount">${vm.attentionCount}</span>
        ${
          vm.attentionCount > 0
            ? `<div class="actions" id="actions">${compactBtn}</div>`
            : ""
        }
      </div>
      <div class="attention-list" id="attentionList">${vm.attentionRows
        .map((r) => `<div class="entry">${this.renderSnapshotAttentionJump(r)}</div>`)
        .join("")}</div>
    </section>`;

    const payloadGroups = vm.cardGroups.map((g) => this.buildCardGroupPayload(g));
    const hasAnyActive =
      vm.runningCount + vm.queuedCount + vm.attentionCount > 0;
    const hasLiveConvs = vm.cardGroups.some((g) =>
      g.conversations.some((c) => !c.isClosed)
    );
    const quietBannerHtml =
      !hasAnyActive && !hasLiveConvs && vm.totalTaskCount > 0
        ? '<div class="empty">当前没有运行中的任务</div>'
        : "";
    const groupsHtml =
      payloadGroups.length > 0
        ? `${quietBannerHtml}${payloadGroups
            .map(
              (g) => `<section class="group" data-group="${escapeHtml(
                g.groupKey
              )}">
                <div class="group-head">
                  <span class="group-name" title="${escapeHtml(
                    g.cardName
                  )}">${escapeHtml(g.cardName)}</span>
                  <span class="rule"></span>
                  <span class="group-count">${g.totalCount}</span>
                </div>
                <div class="tree">${g.nodes
                  .map((n) => this.renderSnapshotTreePayloadNode(n))
                  .join("")}</div>
              </section>`
            )
            .join("")}`
        : `<div class="empty all-quiet">${renderInlineSvg(
            "quiet"
          )}<span>从卡片委派任务后，可在这里查看进度</span></div>`;

    const quotaHtml = vm.quota
      ? this.renderSnapshotQuotaSection(vm.quota)
      : "";
    const timelineHtml = vm.timeline
      ? this.renderSnapshotTimelineSection(vm.timeline)
      : "";

    const activeSection = `<section id="active">
      <div class="heading" id="activeHeading">
        <h2>运行中</h2>
        <span class="count" id="runningCount">${vm.runningCount}</span>
        <span class="queue-total" id="queueTotal"${
          vm.queuedCount > 0 ? "" : " hidden"
        }>${vm.queuedCount > 0 ? `排队 <b>${vm.queuedCount}</b>` : ""}</span>
        <span class="money-key">费用估算 · USD</span>
        ${
          vm.attentionCount === 0
            ? `<div class="actions" id="actions">${compactBtn}</div>`
            : ""
        }
      </div>
      <div id="groups">${groupsHtml}</div>
    </section>`;

    // Keep hidden #finished shell element cleanly out of view to avoid double-rendering tasks
    const finishedSection = `<section class="finished" id="finished" hidden>
      <button class="finished-toggle" id="finishedToggle" type="button" aria-expanded="${String(
        vm.finishedExpanded
      )}" aria-controls="finishedList">
        ${renderInlineSvg("chevron")}
        <span class="finished-label">已完成</span>
        <span class="count" id="finishedCount">${vm.finishedCount}</span>
      </button>
      <div class="finished-list" id="finishedList" hidden></div>
    </section>`;

    const rtStateSnap = vm.ownership.sourceState ?? this.hubClient.readSnapshot().state;
    const rtSecSnap = this.buildRoundtablesPayloadSection(rtStateSnap);
    const roundtablesSection =
      rtSecSnap.items.length > 0
        ? `<section id="roundtables" class="rt-section${rtSecSnap.collapsed ? " is-collapsed" : ""}">
      <div class="heading rt-group-hdr" id="roundtablesHeading" role="button" tabindex="0" data-act="roundtableSectionToggle" aria-expanded="${String(
        !rtSecSnap.collapsed
      )}" aria-controls="roundtablesList" title="${rtSecSnap.collapsed ? "展开" : "收起"}圆桌讨论">
        <span class="rt-group-chev" id="roundtablesChevron" aria-hidden="true">${rtSecSnap.collapsed ? "▸" : "▾"}</span>
        <h2>圆桌讨论</h2>
        <span class="count" id="roundtablesCount">${rtSecSnap.items.length}</span>
        <span class="rt-section-summary" id="roundtablesSummary"${rtSecSnap.summaryHtml ? "" : " hidden"}>${rtSecSnap.summaryHtml}</span>
      </div>
      <div id="roundtablesList"${rtSecSnap.collapsed ? " hidden" : ""}>${rtSecSnap.html}</div>
    </section>`
        : "";

    return `${quotaHtml}\n${timelineHtml}\n${attentionSection}\n${roundtablesSection}\n${activeSection}\n${finishedSection}`;
  }

  private buildDocumentHtml(
    webview: vscode.Webview,
    initialPayload: MonitorWebviewStatePayload
  ): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    const serializedState = serializeInlineJson(initialPayload);
    const serializedPaths = serializeInlineJson(MONITOR_SVG_PATHS);

    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<title>${escapeHtml(MonitorPanelManager.panelTitle)}</title>
<style>
* { box-sizing: border-box; }
:root {
  --bg: var(--vscode-editor-background);
  --paper: var(--vscode-sideBar-background, var(--vscode-editorWidget-background, color-mix(in srgb, var(--fg) 4%, var(--bg))));
  --fg: var(--vscode-foreground);
  --muted: var(--vscode-descriptionForeground, color-mix(in srgb, var(--fg) 65%, var(--bg)));
  --line: var(--vscode-panel-border, var(--vscode-widget-border, color-mix(in srgb, var(--fg) 16%, var(--bg))));
  --guide: var(--vscode-tree-indentGuidesStroke, color-mix(in srgb, var(--fg) 22%, var(--bg)));
  --hover: var(--vscode-list-hoverBackground, color-mix(in srgb, var(--fg) 7%, var(--bg)));
  --active: var(--vscode-list-activeSelectionBackground, color-mix(in srgb, var(--fg) 12%, var(--bg)));
  --pick: var(--vscode-list-inactiveSelectionBackground, color-mix(in srgb, var(--vscode-textLink-foreground) 14%, var(--bg)));
  --focus: var(--vscode-focusBorder, var(--vscode-textLink-foreground));
  --blue: var(--vscode-notificationsInfoIcon-foreground, var(--vscode-textLink-foreground));
  --amber: var(--vscode-editorWarning-foreground, var(--vscode-list-warningForeground));
  --red: var(--vscode-errorForeground, var(--vscode-testing-iconFailed));
  --green: var(--vscode-testing-iconPassed, var(--vscode-charts-green));
  --teal: var(--vscode-charts-green, var(--vscode-terminal-ansiCyan));
  --slate: color-mix(in srgb, var(--vscode-charts-blue, var(--blue)) 44%, var(--muted));
  --cli-claude: color-mix(in srgb, var(--vscode-charts-orange, var(--amber)) 78%, var(--vscode-charts-red, var(--red)));
  --cli-codex: var(--vscode-charts-blue, var(--blue));
  --cli-agy: var(--vscode-charts-green, var(--teal));
  --cli-unknown: var(--muted);
  --tl-peak-target: color-mix(in srgb, var(--amber) 45%, var(--fg));
  --tl-cap-tint-pct: 12%;
  --mono: var(--vscode-editor-font-family, monospace);
  --pad: 20px;
  --row: 48px;
  --indent: 20px;
  --chevron-w: 18px;
  --tl-label: 102px;
  --tl-total: 52px;
}
html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  max-width: 100%;
  min-height: 100%;
  overflow-x: hidden;
}
body {
  background: var(--bg);
  color: var(--fg);
  font-family: var(--vscode-font-family, "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif);
  font-size: 13px;
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
}
button {
  font: inherit;
  color: inherit;
  background: transparent;
  border: 0;
  padding: 0;
  cursor: pointer;
}
button:focus-visible, [tabindex]:focus-visible {
  outline: 1px solid var(--focus);
  outline-offset: -1px;
}
button:disabled { cursor: default; }
button, summary { -webkit-tap-highlight-color: transparent; }
svg {
  width: 17px;
  height: 17px;
  display: block;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.65;
  stroke-linecap: round;
  stroke-linejoin: round;
  flex: none;
}
[hidden] { display: none !important; }
.shell {
  width: 100%;
  max-width: 1080px;
  min-width: 0;
  margin: 0 auto;
  padding: 16px var(--pad) 24px;
  overflow-x: hidden;
}
.attention,
.attention-list,
#active,
.group,
.tree,
.node,
.node-line,
.children,
.finished,
.finished-toggle,
.finished-list,
.entry {
  min-width: 0;
  max-width: 100%;
}
.heading {
  display: flex;
  align-items: center;
  gap: 9px;
  min-height: 30px;
  min-width: 0;
  max-width: 100%;
}
.heading h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: .015em;
  white-space: nowrap;
}
.count {
  font-family: var(--mono);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  font-weight: 500;
  color: var(--muted);
  flex: none;
}
.attention .count { color: var(--amber); }
.actions {
  display: flex;
  align-items: center;
  margin-left: auto;
  gap: 3px;
  flex: none;
}
.icon-btn {
  display: grid;
  place-items: center;
  width: 29px;
  height: 29px;
  border-radius: 6px;
  color: var(--muted);
}
.icon-btn:hover, .icon-btn[aria-pressed="true"] {
  color: var(--fg);
  background: var(--hover);
}
.icon-btn svg { width: 16px; height: 16px; }
.attention-list {
  margin: 10px 0 20px;
  background: color-mix(in srgb, var(--amber) 7%, var(--bg));
  border-radius: 9px;
  border: 1px solid color-mix(in srgb, var(--amber) 24%, var(--bg));
  overflow: hidden;
}
.attention-list .entry + .entry {
  border-top: 1px solid color-mix(in srgb, var(--amber) 14%, var(--bg));
}
.attention-jump {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  min-height: 52px;
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr) auto;
  column-gap: 10px;
  align-items: center;
  text-align: left;
  padding: 6px 12px;
  cursor: pointer;
}
.attention-jump:hover {
  background: color-mix(in srgb, var(--amber) 12%, var(--bg));
}
.attention-jump .state { color: var(--amber); }
.row,
.conv-row,
.summary-row {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  min-height: var(--row);
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr) minmax(0, auto);
  column-gap: 9px;
  align-items: center;
  text-align: left;
  padding: 4px 6px 4px 5px;
  border-radius: 6px;
  position: relative;
  overflow: hidden;
  cursor: pointer;
  user-select: none;
  transition: background-color .12s ease;
}
.conv-row,
.summary-row {
  height: var(--row);
}
.row > .status-icon { grid-column: 1; grid-row: 1; align-self: center; }
.row > .copy { grid-column: 2; grid-row: 1; }
.row > .event-time { grid-column: 3; grid-row: 1; }
.row > .right { grid-column: 3; grid-row: 1; }
.row:hover,
.conv-row:hover,
.summary-row:hover {
  background: var(--hover);
}
.conv-row[data-cli="claude"] .status-icon { color: var(--cli-claude); }
.conv-row[data-cli="codex"] .status-icon { color: var(--cli-codex); }
.conv-row[data-cli="agy"] .status-icon { color: var(--cli-agy); }
.conv-row[data-cli="claude"]:not(.main-reply-unseen) {
  box-shadow: inset 2px 0 0 color-mix(in srgb, var(--cli-claude) 55%, transparent);
}
.conv-row[data-cli="codex"]:not(.main-reply-unseen) {
  box-shadow: inset 2px 0 0 color-mix(in srgb, var(--cli-codex) 55%, transparent);
}
.conv-row[data-cli="agy"]:not(.main-reply-unseen) {
  box-shadow: inset 2px 0 0 color-mix(in srgb, var(--cli-agy) 55%, transparent);
}
.conv-elapsed {
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
  white-space: nowrap;
}
/* Pulse only the background. The existing reduced-motion rule keeps the static amber fill. */
.conv-row.main-reply-unseen,
.tl-plotrow.main-reply-unseen > .tl-tag {
  --reply-gold: #ffc024;
  color: var(--vscode-foreground);
  background-color: color-mix(in srgb, var(--reply-gold) 24%, transparent);
  box-shadow: inset 3px 0 0 var(--reply-gold);
  animation: reply-attention 1.65s ease-in-out infinite;
}
body.vscode-light .main-reply-unseen,
body.vscode-high-contrast-light .main-reply-unseen {
  --reply-gold: #efab00;
}
body.vscode-light,
body.vscode-high-contrast-light {
  --tl-peak-target: color-mix(in srgb, var(--amber) 72%, var(--paper));
  --tl-cap-tint-pct: 9%;
}
@keyframes reply-attention {
  0%, 100% { background-color: color-mix(in srgb, var(--reply-gold) 11%, transparent); }
  48%, 56% { background-color: color-mix(in srgb, var(--reply-gold) 39%, transparent); }
}
@media (forced-colors: active) {
  .conv-row.main-reply-unseen, .tl-plotrow.main-reply-unseen > .tl-tag {
    animation: none;
    outline: 2px solid Highlight;
    outline-offset: -2px;
  }
}
.row.chosen {
  background: var(--pick);
  box-shadow: inset 2px 0 var(--teal);
}
.status-icon {
  position: relative;
  display: grid;
  width: 18px;
  height: 18px;
  place-items: center;
  align-self: center;
  color: var(--muted);
}
.status-icon svg { width: 17px; height: 17px; }
.running .status-icon { color: var(--teal); }
.waiting_approval .status-icon,
.waiting_user .status-icon { color: var(--amber); }
.failed .status-icon { color: var(--red); }
.row.failed:not(.in-finished-fold):not(.is-user-owned) .status-icon,
.row.failed:not(.in-finished-fold):not(.is-user-owned) .state {
  color: var(--muted);
  font-weight: 400;
}
.s1-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.35;
  padding: 0 5px;
  border-radius: 7px;
  white-space: nowrap;
  flex: none;
  margin-bottom: 1px;
}
.s1-tone-accent { color: var(--blue); background: color-mix(in srgb, var(--blue) 15%, transparent); }
.s1-tone-green { color: var(--teal); background: color-mix(in srgb, var(--teal) 14%, transparent); }
.s1-tone-red { color: var(--red); background: color-mix(in srgb, var(--red) 15%, transparent); }
.s1-tone-muted { color: var(--muted); background: color-mix(in srgb, var(--muted) 12%, transparent); }
.s1-tone-amber { color: var(--amber); background: color-mix(in srgb, var(--amber) 16%, transparent); }
.s1-tone-blue { color: var(--blue); background: color-mix(in srgb, var(--blue) 16%, transparent); }
.s1-running .s1-dots {
  display: inline-flex;
  align-items: center;
  gap: 1px;
}
.s1-running .s1-dots > span {
  display: inline-block;
  animation: s1-dot-pulse 1.2s ease-in-out infinite;
}
.s1-running .s1-dots > span:nth-child(2) { animation-delay: 0.2s; }
.s1-running .s1-dots > span:nth-child(3) { animation-delay: 0.4s; }
.s1-running .s1-static-ellipsis { display: none; }
@keyframes s1-dot-pulse {
  0%, 80%, 100% { opacity: 0.28; }
  40% { opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .s1-running .s1-dots { display: none; }
  .s1-running .s1-static-ellipsis { display: inline; }
}
.row-round-toggle,
.row-mini-btn {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  padding: 0 6px;
  height: 18px;
  border-radius: 4px;
  border: 1px solid color-mix(in srgb, var(--blue) 35%, var(--line));
  background: color-mix(in srgb, var(--blue) 12%, transparent);
  color: var(--blue);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.row-round-toggle:hover,
.row-mini-btn:hover {
  background: color-mix(in srgb, var(--blue) 22%, transparent);
}
.row-tag-muted {
  display: inline-block;
  flex-shrink: 0;
  padding: 0 5px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 400;
  color: var(--muted);
  background: color-mix(in srgb, var(--line) 55%, transparent);
  white-space: nowrap;
}
@media (max-width: 520px) {
  .row-tag-native-hidden { display: none; }
}
.round-history {
  margin: 2px 0 4px calc(18px + var(--pad));
  padding: 6px 8px;
  border-left: 2px solid color-mix(in srgb, var(--blue) 45%, var(--line));
  background: color-mix(in srgb, var(--card) 85%, transparent);
  border-radius: 0 6px 6px 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.round-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding: 3px 6px;
  border-radius: 4px;
}
.round-row.round-highlighted {
  background: color-mix(in srgb, var(--blue) 16%, transparent);
  outline: 1px solid color-mix(in srgb, var(--blue) 45%, transparent);
}
.round-main {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
}
.round-idx { font-weight: 600; color: var(--fg); }
.round-state, .round-time, .round-usage { color: var(--muted); font-size: 11.5px; }
.round-unread-badge {
  padding: 0 6px;
  border-radius: 999px;
  font-size: 11px;
  color: var(--blue);
  background: color-mix(in srgb, var(--blue) 16%, transparent);
}
.tl-queued-badge {
  flex: none;
  margin-left: 4px;
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10px;
  color: var(--muted);
  background: color-mix(in srgb, var(--line) 55%, transparent);
  white-space: nowrap;
}
.completed .status-icon { color: var(--green); }
.queued .status-icon,
.cancelled .status-icon,
.taken_over .status-icon { color: var(--muted); }
.conv-row .status-icon { color: var(--blue); }
.conv-row.closed .status-icon { color: var(--muted); opacity: 0.65; }
.summary-row .status-icon { color: var(--muted); }
.running .status-icon svg { width: 18px; height: 18px; }
.attention-jump .status-icon svg { width: 18px; height: 18px; }
.status-icon.pulse::after {
  content: "";
  position: absolute;
  width: 13px;
  height: 13px;
  border: 1px solid currentColor;
  border-radius: 50%;
  pointer-events: none;
  animation: event-pulse 900ms ease-out 1 both;
}
@keyframes event-pulse {
  0% { transform: scale(.7); opacity: .6; }
  100% { transform: scale(1.8); opacity: 0; }
}
.copy {
  min-width: 0;
  display: block;
  overflow: hidden;
}
.title, .meta, .event-time {
  display: block;
  white-space: nowrap;
  text-overflow: ellipsis;
  overflow: hidden;
}
.title {
  font-size: 13px;
  font-weight: 500;
  line-height: 1.45;
  letter-spacing: .005em;
}
.row .title {
  display: flex;
  align-items: center;
  gap: 5px;
  overflow: hidden;
  text-overflow: clip;
}
.row .title .title-text {
  min-width: 4.5em;
  flex: 0 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.row .title .row-tag-native-hidden {
  display: none;
}
.meta {
  margin-top: 1px;
  color: var(--muted);
  font-size: 11.5px;
  line-height: 1.35;
}
.sep { opacity: .65; padding-inline: 5px; }
.parent-hint { color: var(--muted); }
.direct-badge {
  color: var(--amber);
  font-weight: 500;
}
.descendant-chip {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 5px;
  font-size: 11px;
  color: var(--teal);
  background: color-mix(in srgb, var(--teal) 12%, transparent);
  margin-right: 6px;
  white-space: nowrap;
}
.descendant-chip.has-attention {
  color: var(--amber);
  background: color-mix(in srgb, var(--amber) 14%, transparent);
}
.model, .event-time { display: none; }
.right {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  white-space: nowrap;
  flex-shrink: 0;
  min-width: 0;
  max-width: 100%;
}
.right-copy {
  text-align: right;
  min-width: 0;
  max-width: 100%;
}
.row-badges {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  flex-wrap: wrap;
  vertical-align: middle;
}
.badge-inbox,
.badge-overdue,
.badge-stall {
  display: inline-flex;
  align-items: center;
  padding: 0 5px;
  height: 16px;
  border-radius: 4px;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
  flex: none;
}
.badge-inbox {
  color: var(--blue);
  background: color-mix(in srgb, var(--blue) 15%, transparent);
  border: 1px solid color-mix(in srgb, var(--blue) 45%, transparent);
}
.badge-overdue {
  color: var(--amber);
  background: color-mix(in srgb, var(--amber) 16%, transparent);
  border: 1px solid color-mix(in srgb, var(--amber) 45%, transparent);
}
.badge-stall {
  color: var(--red);
  background: color-mix(in srgb, var(--red) 15%, transparent);
  border: 1px solid color-mix(in srgb, var(--red) 48%, transparent);
}
.row-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  min-width: 0;
}
.row > .row-actions {
  grid-column: 2 / -1;
  grid-row: 4;
  justify-self: end;
  margin-top: 2px;
}
.row-msg-btn,
.row-more-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 20px;
  border-radius: 4px;
  font-size: 11px;
  line-height: 1;
  white-space: nowrap;
  flex: none;
  color: var(--blue);
  background: color-mix(in srgb, var(--blue) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--blue) 35%, transparent);
}
.row-msg-btn {
  padding: 0 7px;
  font-weight: 500;
}
.row-more-btn {
  width: 22px;
  padding: 0;
  color: var(--muted);
  background: transparent;
  border-color: transparent;
}
.row-msg-btn:hover {
  background: color-mix(in srgb, var(--blue) 20%, transparent);
  border-color: color-mix(in srgb, var(--blue) 55%, transparent);
}
.row-more-btn:hover {
  color: var(--fg);
  background: var(--hover);
  border-color: var(--line);
}
.msg-box {
  margin: 4px 4px 6px var(--chevron-w);
  padding: 8px 10px;
  border-radius: 7px;
  border: 1px solid var(--line);
  background: var(--paper);
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  max-width: calc(100% - var(--chevron-w) - 4px);
}
.msg-error {
  padding: 4px 7px;
  border-radius: 5px;
  font-size: 11.5px;
  color: var(--red);
  background: color-mix(in srgb, var(--red) 14%, var(--bg));
  border: 1px solid color-mix(in srgb, var(--red) 42%, transparent);
  overflow-wrap: anywhere;
}
.msg-input {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  box-sizing: border-box;
  resize: vertical;
  min-height: 48px;
  padding: 6px 8px;
  border-radius: 5px;
  border: 1px solid var(--line);
  background: var(--vscode-input-background, var(--bg));
  color: var(--vscode-input-foreground, var(--fg));
  font-family: inherit;
  font-size: 12px;
  line-height: 1.45;
}
.msg-input:focus {
  outline: 1px solid var(--focus);
  border-color: var(--focus);
}
.msg-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.msg-count {
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  color: var(--muted);
}
.msg-count.over {
  color: var(--red);
  font-weight: 600;
}
.msg-btns {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
  flex: none;
}
.msg-send-btn {
  padding: 3px 10px;
  border-radius: 5px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--vscode-button-foreground, var(--bg));
  background: var(--vscode-button-background, var(--blue));
}
.msg-send-btn:hover:not(:disabled) {
  background: var(--vscode-button-hoverBackground, var(--focus));
}
.msg-send-btn:disabled {
  opacity: 0.55;
}
.msg-cancel-btn {
  padding: 3px 9px;
  border-radius: 5px;
  font-size: 11.5px;
  color: var(--muted);
  border: 1px solid var(--line);
}
.msg-cancel-btn:hover {
  color: var(--fg);
  background: var(--hover);
}
.msg-box + .children::before {
  top: 0;
}
.ctx-menu {
  position: fixed;
  z-index: 30;
  min-width: 132px;
  max-width: min(240px, calc(100vw - 16px));
  padding: 4px;
  border-radius: 7px;
  border: 1px solid var(--line);
  background: var(--paper);
  box-shadow: 0 4px 16px color-mix(in srgb, var(--bg) 60%, transparent);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ctx-item {
  width: 100%;
  text-align: left;
  padding: 5px 9px;
  border-radius: 5px;
  font-size: 12px;
  color: var(--fg);
  white-space: nowrap;
}
.ctx-item:hover {
  background: var(--hover);
}
.duration {
  display: block;
  color: var(--muted);
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
  font-size: 12px;
  line-height: 1.4;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}
.state {
  display: block;
  font-size: 11.5px;
  font-weight: 500;
  margin-bottom: 1px;
  color: var(--muted);
}
.queued .title,
.cancelled .title,
.taken_over .title,
.conv-row.closed .title { color: var(--muted); }
.failed .state { color: var(--red); }
.waiting_approval .state,
.waiting_user .state { color: var(--amber); }
.unread {
  width: 6px;
  height: 6px;
  display: inline-block;
  border-radius: 50%;
  background: var(--blue);
  flex: none;
}
.queue-total {
  margin-left: 5px;
  padding-left: 13px;
  border-left: 1px solid var(--line);
  color: var(--muted);
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
}
.queue-total b {
  margin-left: 4px;
  font-family: var(--mono);
  font-weight: 400;
}
.group { margin-top: 15px; }
.group + .group { margin-top: 16px; }
.group-head {
  display: flex;
  align-items: center;
  color: var(--muted);
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: .055em;
  gap: 11px;
  height: 22px;
  margin-bottom: 4px;
  min-width: 0;
  max-width: 100%;
}
.group-name {
  max-width: 75%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.rule {
  height: 1px;
  flex: 1;
  min-width: 12px;
  background: var(--line);
}
.group-count {
  font-family: var(--mono);
  font-size: 11px;
  letter-spacing: 0;
  font-weight: 400;
  flex: none;
}
.tree { margin-inline: 0; }
.node { position: relative; }
.node-line { display: flex; align-items: center; min-width: 0; }
.node-line .row,
.node-line .conv-row,
.node-line .summary-row {
  flex: 1 1 0;
  min-width: 0;
}
.tree-toggle, .tree-space {
  display: grid;
  place-items: center;
  width: var(--chevron-w);
  flex: 0 0 var(--chevron-w);
  height: 27px;
  align-self: flex-start;
  margin-top: calc(var(--row) / 2 - 13.5px);
  border-radius: 4px;
  color: var(--muted);
}
.tree-toggle:hover {
  background: var(--hover);
  color: var(--fg);
}
.tree-toggle svg { width: 13px; height: 13px; }
.tree-toggle[aria-expanded="true"] svg { transform: rotate(90deg); }
.children {
  margin-left: var(--indent);
  position: relative;
}
.children::before {
  content: "";
  position: absolute;
  top: calc(8px - var(--row) / 2);
  bottom: 100%;
  left: calc(9px - var(--indent));
  width: 1px;
  background: var(--guide);
  pointer-events: none;
}
.children > .node::before,
.children > .node::after {
  content: "";
  position: absolute;
  pointer-events: none;
  background: var(--guide);
  left: calc(9px - var(--indent));
}
.children > .node::before {
  top: 0;
  bottom: 0;
  width: 1px;
}
.children > .node:last-child::before {
  height: calc(var(--row) / 2);
  bottom: auto;
}
.children > .node::after {
  height: 1px;
  top: calc(var(--row) / 2);
  width: calc(var(--indent) - 8px);
}
.children > .node.is-leaf::after {
  width: calc(var(--indent) + 6px);
}
.finished {
  margin-top: 22px;
  border-top: 1px solid var(--line);
  padding-top: 10px;
}
.empty {
  padding: 18px 0;
  font-size: 13px;
  color: var(--muted);
  text-align: center;
}
.all-quiet {
  display: grid;
  justify-items: center;
  gap: 10px;
  padding: 55px 18px;
}
.all-quiet svg { width: 32px; height: 32px; stroke-width: 1.25; }

body.compact {
  --row: 34px;
}
.compact .shell { padding-top: 10px; }
.compact .group { margin-top: 9px; }
.compact .group-head { margin-bottom: 2px; }
.compact .tree .meta { display: none; }
.compact .tree .title { font-size: 12.5px; }
.compact .tree .row,
.compact .tree .conv-row,
.compact .tree .summary-row { padding-block: 2px; }
.compact .tree .state { display: none; }
.compact .tree .duration { font-size: 10.5px; line-height: 1.25; }
.compact .tree .row-tokens,
.compact .tree .share-txt { display: none; }
.compact .tree .row-actions { gap: 3px; }
.compact .tree .row-msg-btn,
.compact .tree .row-more-btn { height: 18px; font-size: 10.5px; }
.compact .attention-list { margin: 6px 0 14px; }
.compact .attention-jump { min-height: 44px; padding-block: 4px; }

/* W4 Quota Header */
.quota {
  margin-bottom: 12px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--line);
  font-variant-numeric: tabular-nums;
  min-width: 0;
  max-width: 100%;
}
.qtop {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}
.qgrid {
  display: grid;
  grid-template-columns: 58px 80px repeat(2, minmax(0, 1fr));
  column-gap: 8px;
  align-items: center;
  min-width: 0;
}
.quota-toggle {
  flex: 1 1 0;
  min-width: 0;
  height: 30px;
  text-align: left;
  color: var(--muted);
  font-size: 11.5px;
  border-radius: 5px;
  padding-inline: 2px;
}
.quota-toggle:hover { background: var(--hover); color: var(--fg); }
.quota-toggle b {
  grid-column: 1 / 3;
  display: flex;
  align-items: center;
  gap: 5px;
  font-weight: 600;
  font-size: 13px;
  color: var(--fg);
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
}
.quota-toggle b svg { width: 14px; height: 14px; }
.quota-toggle[aria-expanded="true"] b svg { transform: rotate(90deg); }
.quota-toggle[aria-expanded="false"] .qh { display: none; }
.quota-toggle[aria-expanded="false"] .qs {
  display: block;
  grid-column: 3 / 5;
  text-align: right;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.qh { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.qs { display: none; }
.gear-btn { flex: 0 0 29px; }
.qrow {
  min-height: 35px;
  row-gap: 4px;
  padding: 3px 0;
  font-size: 11.5px;
  color: var(--muted);
}
.qrow + .qrow {
  border-top: 1px solid color-mix(in srgb, var(--line) 68%, transparent);
}
.qrow.grouped .qprovider { grid-row: 1 / span 2; }
.qprovider, .qplan, .qcell, .qread { min-width: 0; overflow: hidden; }
.qprovider { display: grid; line-height: 15px; white-space: nowrap; }
.qprovider strong {
  color: var(--fg);
  font-weight: 600;
  font-size: 12.5px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.qprovider small, .qplan small {
  font-size: 10.5px;
  color: var(--muted);
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.qprovider.stale small, .stale-txt { color: var(--amber); font-weight: 500; }
.qplan { line-height: 15px; white-space: nowrap; }
.qplan strong {
  font-weight: 600;
  color: var(--fg);
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
}
.qcell { display: grid; gap: 3px; color: var(--muted); }
.qread {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 3px;
  white-space: nowrap;
}
.qread b {
  font-family: var(--mono);
  font-weight: 600;
  font-size: 12px;
  color: var(--fg);
}
.qread time {
  font-size: 10.5px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.qrail {
  height: 4px;
  border-radius: 2px;
  background: color-mix(in srgb, var(--guide) 44%, var(--paper));
  overflow: hidden;
}
.qrail i {
  display: block;
  height: 100%;
  background: var(--blue);
  border-radius: 2px;
}
.qcell.warn .qrail i { background: var(--amber); }
.qcell.warn .qread b { color: var(--amber); }
.qcell.na { font-size: 11px; }
.qcell.na .qrail {
  height: 1px;
  background: repeating-linear-gradient(90deg, var(--guide) 0 3px, transparent 3px 7px);
  margin: 2px 0;
}

/* W3 Timeline Section */
.timeline-section {
  margin-bottom: 16px;
  min-width: 0;
  max-width: 100%;
}
.tl-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.tl-title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 14.5px;
  font-weight: 600;
  min-width: 0;
}
.tl-title svg { width: 18px; height: 18px; color: var(--teal); }
.tl-controls {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
  min-width: 0;
}
.tl-style-picker {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex: none;
}
.tl-style-trigger {
  height: 28px;
  padding: 0 22px 0 7px;
  border: 1px solid var(--vscode-dropdown-border, var(--line));
  border-radius: 8px;
  background: var(--vscode-dropdown-background, var(--paper));
  color: var(--vscode-dropdown-foreground, var(--fg));
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  cursor: pointer;
  transition: border-color .14s ease, background-color .14s ease;
}
.tl-style-trigger:hover {
  border-color: color-mix(in srgb, var(--fg) 32%, var(--line));
  background: color-mix(in srgb, var(--hover) 65%, var(--paper));
}
.tl-style-trigger:focus-visible {
  outline: 1px solid var(--focus);
  outline-offset: -1px;
}
.tl-style-trigger-preview {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  line-height: 0;
}
.tl-select-caret {
  position: absolute;
  right: 6px;
  top: 50%;
  transform: translateY(-50%);
  width: 12px;
  height: 12px;
  color: var(--muted);
  pointer-events: none;
  stroke-width: 2.1;
  transition: transform .14s ease;
}
.tl-style-trigger[aria-expanded="true"] .tl-select-caret {
  transform: translateY(-50%) rotate(180deg);
}
.tl-style-menu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 30;
  min-width: 78px;
  padding: 4px;
  border-radius: 8px;
  border: 1px solid var(--vscode-dropdown-border, var(--line));
  background: var(--vscode-dropdown-background, var(--paper));
  box-shadow: 0 6px 18px color-mix(in srgb, var(--fg) 14%, transparent);
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.tl-style-menu[hidden] {
  display: none;
}
.tl-style-option {
  width: 100%;
  height: 26px;
  padding: 0 6px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--vscode-dropdown-foreground, var(--fg));
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  cursor: pointer;
}
.tl-style-option:hover {
  background: var(--hover);
}
.tl-style-option:focus-visible {
  outline: 1px solid var(--focus);
  outline-offset: -1px;
  background: var(--hover);
}
.tl-style-option[aria-selected="true"] {
  background: var(--active);
  border-color: color-mix(in srgb, var(--teal) 55%, var(--line));
}
.tl-style-preview {
  display: block;
  flex: none;
  overflow: visible;
}
.tl-style-check {
  width: 12px;
  height: 12px;
  flex: none;
  color: var(--teal);
  opacity: 0;
}
.tl-style-option[aria-selected="true"] .tl-style-check {
  opacity: 1;
}
.tl-switch {
  display: flex;
  border: 1px solid var(--line);
  padding: 2px;
  background: var(--paper);
  border-radius: 8px;
  flex: none;
}
.tl-range-btn, .tl-unit-btn {
  height: 22px;
  min-width: 34px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--muted);
  border-radius: 5px;
  padding-inline: 6px;
}
.tl-unit-btn {
  font-family: var(--mono);
  font-size: 10.5px;
  min-width: 36px;
}
.tl-range-btn[aria-pressed="true"], .tl-unit-btn[aria-pressed="true"] {
  color: var(--fg);
  background: var(--active);
}
.tl-unit-fallback-badge {
  flex: none;
  font-family: var(--mono);
  font-size: 9.5px;
  font-weight: 600;
  line-height: 1;
  padding: 2px 4px;
  border-radius: 4px;
  border: 1px solid color-mix(in srgb, var(--amber) 55%, var(--line));
  background: color-mix(in srgb, var(--amber) 14%, transparent);
  color: var(--amber);
}
.tl-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  color: var(--muted);
  font-size: 11px;
  margin: 8px 0 8px;
}
.tl-legend span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}
.tl-legend i {
  width: 8px;
  height: 8px;
  border-radius: 3px;
  display: inline-block;
}
.tl-leg-cli[data-cli="claude"] i { background: var(--cli-claude); }
.tl-leg-cli[data-cli="codex"] i { background: var(--cli-codex); }
.tl-leg-cli[data-cli="agy"] i { background: var(--cli-agy); }
.tl-leg-sep { color: var(--line); }
.tl-leg-ramp { gap: 2px; }
.tl-sw {
  width: 8px;
  height: 8px;
  border-radius: 2px;
  display: inline-block;
}
.tl-sw.r1 { background: color-mix(in srgb, var(--cli-codex) 24%, var(--paper)); }
.tl-sw.r2 { background: color-mix(in srgb, var(--cli-codex) 44%, var(--paper)); }
.tl-sw.r3 { background: color-mix(in srgb, var(--cli-codex) 64%, var(--paper)); }
.tl-sw.r4 { background: color-mix(in srgb, var(--cli-codex) 82%, var(--paper)); }
.tl-sw.r5 { background: color-mix(in srgb, var(--cli-codex) 96%, var(--fg)); }
.tl-sw.ru { background: transparent; border: 1px dashed var(--muted); margin-left: 2px; }
.tl-sw.ov {
  width: 12px;
  height: 8px;
  border-radius: 2px;
  background: repeating-linear-gradient(
    -45deg,
    color-mix(in srgb, var(--amber) 78%, transparent) 0 2px,
    transparent 2px 5px
  );
  border: 1px solid var(--amber);
}
.tl-legend strong {
  color: var(--fg);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.tl-chart {
  padding: 6px 12px 6px 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--paper);
  position: relative;
  min-width: 0;
  max-width: 100%;
  overflow: clip;
}
.tl-axis, .tl-plotrow {
  display: grid;
  grid-template-columns: var(--tl-label) minmax(0, 1fr) var(--tl-total);
  align-items: center;
  min-width: 0;
}
.tl-axis {
  position: sticky;
  top: 0;
  z-index: 6;
  height: 24px;
  color: var(--muted);
  font: 11px var(--mono);
  background: var(--paper);
  border-bottom: 1px solid color-mix(in srgb, var(--line) 55%, transparent);
  padding-right: 10px;
}
.tl-axis-total {
  text-align: right;
  font-size: 10.5px;
  color: var(--muted);
  padding-left: 4px;
  white-space: nowrap;
}
.tl-clock {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  overflow: hidden;
  position: relative;
  z-index: 2;
  padding-right: 6px;
}
.tl-clock span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tl-clock svg { width: 12px; height: 12px; flex: none; }
.tl-ticks, .tl-track {
  position: relative;
  height: 100%;
  min-width: 0;
}
.tl-ticks {
  overflow: hidden;
}
.tl-tick {
  position: absolute;
  top: 0;
  height: 100%;
  display: flex;
  align-items: center;
  transform: translateX(-50%);
  white-space: nowrap;
}
.tl-tick.now {
  color: var(--teal);
  font-weight: 700;
}
.tl-scroll {
  overflow: visible;
  position: relative;
}
.tl-empty-window {
  padding: 16px 8px;
  text-align: center;
  font-size: 12px;
  color: var(--muted);
}
.tl-lanes {
  position: relative;
  isolation: isolate;
  min-width: 0;
  padding-right: 10px;
}
.tl-grid {
  position: absolute;
  inset: 0 calc(var(--tl-total) + 10px) 0 var(--tl-label);
  z-index: -1;
  pointer-events: none;
}
.tl-grid i {
  position: absolute;
  top: 2px;
  bottom: 4px;
  border-left: 1px dashed color-mix(in srgb, var(--guide) 65%, transparent);
}
.tl-grid i.now {
  border-left: 1px solid color-mix(in srgb, var(--teal) 66%, transparent);
}
.tl-deadline-tick {
  position: absolute;
  top: 2px;
  bottom: 2px;
  width: 2px;
  transform: translateX(-50%);
  border-radius: 1px;
  background: color-mix(in srgb, var(--amber) 85%, var(--fg));
  z-index: 3;
  cursor: pointer;
}
.tl-lane {
  position: relative;
  padding: 5px 0 6px;
  min-width: 0;
}
.tl-lane + .tl-lane { border-top: 1px solid var(--line); }
.tl-caption {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 20px;
  font-size: 12px;
  font-weight: 600;
  min-width: 0;
}
.tl-caption svg { width: 13px; height: 13px; color: var(--muted); flex: none; }
.tl-caption span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tl-plotrow { height: 23px; }
.tl-row-total {
  text-align: right;
  font: 10.5px var(--mono);
  font-variant-numeric: tabular-nums;
  color: var(--muted);
  padding-left: 4px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tl-conv-badge {
  flex: none;
  font-size: 9.5px;
  line-height: 1;
  padding: 2px 3px;
  border-radius: 3px;
  color: var(--fg);
  background: color-mix(in srgb, var(--guide) 35%, transparent);
}
.tl-tag {
  color: var(--muted);
  font-size: 11.5px;
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  padding-right: 6px;
  padding-left: calc(2px + var(--tl-d, 0) * 10px);
}
.tl-tag svg { width: 11px; height: 11px; flex: none; }
.tl-tag-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tl-origin-stub {
  position: absolute;
  left: 0;
  top: 50%;
  width: 8px;
  height: 1px;
  border-top: 1px dashed var(--guide);
  pointer-events: none;
}
.tl-bar {
  position: absolute;
  top: 0;
  height: 100%;
  min-width: 18px;
  min-height: 18px;
  --c: var(--cli-unknown);
  --rate-bg: transparent;
  --rate-fg: var(--fg);
  color: var(--c);
  border-radius: 4px;
}
.tl-bar[data-cli="claude"] { --c: var(--cli-claude); }
.tl-bar[data-cli="codex"] { --c: var(--cli-codex); }
.tl-bar[data-cli="agy"] { --c: var(--cli-agy); }
.tl-bar[data-rate="0"] { --rate-bg: color-mix(in srgb, var(--c) 8%, var(--paper)); --rate-fg: var(--fg); }
.tl-bar[data-rate="1"] { --rate-bg: color-mix(in srgb, var(--c) 24%, var(--paper)); --rate-fg: var(--fg); }
.tl-bar[data-rate="2"] { --rate-bg: color-mix(in srgb, var(--c) 44%, var(--paper)); --rate-fg: var(--fg); }
.tl-bar[data-rate="3"] { --rate-bg: color-mix(in srgb, var(--c) 64%, var(--paper)); --rate-fg: var(--fg); }
.tl-bar[data-rate="4"] { --rate-bg: color-mix(in srgb, var(--c) 82%, var(--paper)); --rate-fg: var(--bg); }
.tl-bar[data-rate="5"] { --rate-bg: color-mix(in srgb, var(--c) 96%, var(--fg)); --rate-fg: var(--bg); }
.tl-bar[data-rate="unknown"] { --rate-bg: transparent; --rate-fg: var(--c); }
.tl-bar:hover, .tl-bar.linked {
  background: color-mix(in srgb, var(--c) 12%, transparent);
}
.tl-bar:hover .tl-ink, .tl-bar.linked .tl-ink {
  outline: 1px solid var(--c);
  outline-offset: 2px;
}
.tl-ink {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  border-radius: 4px;
  left: var(--offset, 0px);
  width: var(--wpx, 100%);
  background: var(--rate-bg);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--c) 72%, transparent);
}
.tl-bar[data-rate="unknown"] .tl-ink:not(.is-heat-strip):not(.queued) {
  background: transparent;
  border: 1px dashed color-mix(in srgb, var(--c) 78%, var(--muted));
  box-shadow: none;
}
.tl-ink.is-heat-strip {
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--c) 55%, transparent);
}
.tl-ink.clipped { border-radius: 0 4px 4px 0; }
.tl-ink.clipped::before {
  content: "";
  position: absolute;
  left: 2px;
  top: 0;
  bottom: 0;
  width: 4px;
  border-inline: 1px solid var(--paper);
  transform: skew(-18deg);
}
.tl-ink.running::after {
  content: "";
  position: absolute;
  top: 50%;
  right: 0;
  transform: translate(50%, -50%);
  width: 6px;
  height: 6px;
  background: var(--c);
  border-radius: 50%;
  border: 2px solid var(--paper);
  box-shadow: 0 0 0 1px var(--c);
  z-index: 2;
}
.tl-ink.running.is-overdue::after {
  background: var(--amber);
  box-shadow: 0 0 0 1px var(--amber);
}
.tl-ink.running.is-stalled::after {
  display: none;
}
.tl-bar-overdue {
  position: absolute;
  top: 0;
  bottom: 0;
  background: repeating-linear-gradient(
    -45deg,
    color-mix(in srgb, var(--amber) 78%, transparent) 0 2px,
    transparent 2px 6px
  );
  box-shadow: inset 0 0 0 1.25px var(--amber);
  border-radius: 0 4px 4px 0;
  pointer-events: none;
  z-index: 1;
}
.tl-bar-overdue.full {
  border-radius: 4px;
}
.tl-ink.clipped .tl-bar-overdue.full {
  border-radius: 0 4px 4px 0;
}
.tl-bar-overdue.is-endpoint {
  inset: 0;
  border-radius: 50%;
}
.tl-stall-marker {
  position: absolute;
  top: 50%;
  right: 0;
  transform: translate(50%, -50%);
  width: 14px;
  height: 14px;
  display: grid;
  place-items: center;
  border: 1.5px solid var(--red);
  border-radius: 4px;
  background: color-mix(in srgb, var(--red) 16%, var(--paper));
  color: var(--red);
  z-index: 4;
}
.tl-point .tl-stall-marker {
  position: relative;
  top: auto;
  right: auto;
  transform: none;
}
.tl-stall-marker svg { width: 10px; height: 10px; stroke-width: 2.5; }
.tl-stall-marker .unread {
  position: absolute;
  top: -4px;
  right: -5px;
  box-shadow: 0 0 0 2px var(--paper);
}
.tl-ink.queued {
  background: repeating-linear-gradient(-50deg, transparent 0 3px, color-mix(in srgb, var(--c) 36%, transparent) 3px 5px);
  border: 1px dashed var(--c);
  box-shadow: none;
}
.tl-point {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  display: grid;
  place-items: center;
}
.tl-point.running {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--c);
  border: 2px solid var(--paper);
  box-shadow: 0 0 0 1px var(--c);
}
.tl-point.running.is-overdue {
  background: var(--amber);
  box-shadow: 0 0 0 1px var(--amber);
}
.tl-point.running.is-stalled {
  width: 14px;
  height: 14px;
  background: transparent;
  border: 0;
  box-shadow: none;
}
.tl-end {
  position: absolute;
  top: 50%;
  right: 0;
  transform: translate(50%, -50%);
  width: 14px;
  height: 14px;
  display: grid;
  place-items: center;
  border: 1.5px solid var(--c);
  border-radius: 50%;
  background: var(--rate-bg, var(--paper));
  color: var(--rate-fg, var(--fg));
  z-index: 2;
}
.tl-bar[data-rate="unknown"] .tl-end {
  border-style: dashed;
  background: var(--paper);
  color: var(--c);
}
.tl-end.is-short-rate-badge {
  position: relative;
  overflow: visible;
}
.tl-ink .tl-end.is-short-rate-badge {
  position: absolute;
}
.tl-end.is-short-rate-badge[data-badge-rate="unknown"] {
  border-style: dashed;
  border-color: color-mix(in srgb, var(--c) 76%, var(--paper));
  background: var(--paper);
  color: var(--c);
  box-shadow: none;
}
.tl-end.is-short-rate-badge[data-badge-rate="zero"] {
  border-style: solid;
  border-color: var(--c);
  background: var(--paper);
  color: var(--c);
  box-shadow: none;
}
.tl-end.is-short-rate-badge[data-badge-rate="zero"] .tl-end-zero-bar {
  position: absolute;
  left: 3px;
  right: 3px;
  bottom: 1.5px;
  height: 1.5px;
  border-radius: 1px;
  background: color-mix(in srgb, var(--c) 82%, var(--paper));
  pointer-events: none;
}
.tl-end.is-short-rate-badge[data-badge-rate="rate"] {
  border-style: solid;
  border-color: var(--c);
  background: linear-gradient(
    to top,
    color-mix(in srgb, var(--c) 78%, var(--paper)) 0%,
    color-mix(in srgb, var(--c) 62%, var(--paper)) var(--short-fill-pct, 0%),
    var(--paper) var(--short-fill-pct, 0%),
    var(--paper) 100%
  );
  color: var(--c);
  box-shadow: none;
}
.tl-end.is-short-rate-badge[data-badge-rate="overcap"] {
  border-style: solid;
  border-color: var(--c);
  background: linear-gradient(
    to top,
    var(--c) 0%,
    color-mix(in srgb, var(--c) 44%, var(--tl-peak-target)) 100%
  );
  color: var(--fg);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--c) 32%, var(--tl-peak-target));
}
.tl-end.is-short-rate-badge svg {
  position: relative;
  z-index: 1;
  filter: drop-shadow(0 0 1px var(--paper)) drop-shadow(0 0 1px var(--paper));
}
.tl-point .tl-end {
  position: relative;
  top: auto;
  right: auto;
  transform: none;
}
.tl-end svg { width: 10px; height: 10px; stroke-width: 2.3; }
.tl-end .unread, .tl-run-unread .unread {
  position: absolute;
  top: -4px;
  right: -5px;
  box-shadow: 0 0 0 2px var(--paper);
}
.tl-run-unread {
  position: absolute;
  top: 0;
  right: 0;
}
.tl-lines {
  position: absolute;
  pointer-events: none;
  top: 0;
  left: var(--tl-label);
  height: 100%;
  width: calc(100% - var(--tl-label) - var(--tl-total));
  stroke: var(--guide);
  stroke-width: 1.3;
  overflow: visible;
  z-index: -1;
}
.timeline-section[data-tl-style="waveform"] .tl-plotrow,
.timeline-section[data-tl-style="wave"] .tl-plotrow,
.timeline-section[data-tl-style="bars"] .tl-plotrow {
  height: 28px;
}
.tl-svg-host {
  position: absolute;
  top: 0;
  left: var(--offset, 0px);
  width: var(--wpx, 100%);
  height: 28px;
  display: block;
  overflow: visible;
}
.tl-bar.is-endpoint .tl-svg-host {
  left: 0;
  width: 20px;
}
.tl-seg-svg {
  width: 100%;
  height: 28px;
  display: block;
  overflow: visible;
  fill: none;
  stroke: none;
  stroke-width: 0;
}
.timeline-section[data-tl-style="waveform"] .tl-bar:hover,
.timeline-section[data-tl-style="wave"] .tl-bar:hover,
.timeline-section[data-tl-style="bars"] .tl-bar:hover,
.timeline-section[data-tl-style="waveform"] .tl-bar.linked,
.timeline-section[data-tl-style="wave"] .tl-bar.linked,
.timeline-section[data-tl-style="bars"] .tl-bar.linked {
  background: color-mix(in srgb, var(--c) 8%, transparent);
}
.tl-seg-svg .tl-svg-bucket:hover {
  filter: brightness(1.13);
}
@media (max-width: 440px) {
  :root {
    --tl-label: 88px;
    --tl-total: 44px;
  }
}
#timelineTip {
  position: fixed;
  pointer-events: none;
  z-index: 20;
  background: var(--fg);
  color: var(--bg);
  padding: 8px 11px;
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-line;
  max-width: min(320px, calc(100vw - 16px));
  border-radius: 7px;
  border: 1px solid var(--line);
  font-variant-numeric: tabular-nums;
}

/* W4 Tree Row Cost & Rollup */
.money-key {
  font-size: 11px;
  font-weight: 400;
  color: var(--muted);
  white-space: nowrap;
}
.row-usage, .row-rollup {
  grid-column: 2 / -1;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 10px;
  min-width: 0;
  max-width: 100%;
  font-size: 11.5px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.row-usage { grid-row: 2; justify-content: space-between; padding-top: 2px; }
.row-rollup { grid-row: 3; gap: 3px 6px; padding-top: 1px; }
.row-price {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  flex-wrap: wrap;
}
.row-price b, .row-rollup b {
  font-family: var(--mono);
  font-weight: 600;
  font-size: 12px;
  color: var(--fg);
}
.row-rollup b { color: var(--teal); }
.row-rollup .split { color: var(--guide); }
.row-tokens {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
}
.row-share {
  display: inline-flex;
  align-items: baseline;
  font-weight: 600;
  color: var(--fg);
}
.row-share .share-txt { color: var(--fg); font-size: 11.5px; font-weight: 600; }
.muted-cost, .unknown, .share-txt { color: var(--muted); }
.price-unpriced-btn, .perm-link {
  color: var(--amber);
  text-decoration: underline dotted;
  text-underline-offset: 2px;
  font-size: inherit;
  font-weight: 500;
  padding: 0 2px;
  border-radius: 3px;
}
.price-unpriced-btn.is-quota-only {
  color: var(--muted);
  text-decoration: none;
  font-weight: 400;
}
.price-unpriced-btn.is-quota-only:hover {
  background: color-mix(in srgb, var(--muted) 12%, transparent);
  text-decoration: underline dotted;
}
.price-unpriced-btn:hover, .perm-link:hover {
  background: color-mix(in srgb, var(--amber) 14%, transparent);
}

@media (min-width: 680px) {
  :root { --pad: 26px; --indent: 22px; --row: 48px; --tl-label: 160px; }
  .shell { padding-top: 22px; }
  .heading h2 { font-size: 16px; }
  .title { font-size: 14px; }
  .model { display: inline; }
  .qgrid {
    grid-template-columns: 104px 128px repeat(2, minmax(0, 1fr));
    column-gap: 18px;
  }
  .qread b { font-size: 13px; }
  .qrail { height: 5px; }
  .tl-plotrow { height: 25px; }
  .event-time {
    display: block;
    width: 120px;
    text-align: right;
    color: var(--muted);
    font-size: 11.5px;
  }
  .row,
  .conv-row,
  .summary-row {
    grid-template-columns: 18px minmax(0, 1fr) 120px auto;
    padding: 4px 10px 4px 5px;
  }
  .row.can-msg {
    grid-template-columns: 18px minmax(0, 1fr) 120px auto auto;
  }
  .row > .event-time { grid-column: 3; grid-row: 1; }
  .row > .right { grid-column: 4; grid-row: 1; }
  .row > .row-actions {
    grid-column: 5;
    grid-row: 1;
    margin-top: 0;
    margin-left: 4px;
    align-self: center;
  }
  .right { min-width: 75px; gap: 9px; }
  .attention-jump { padding-inline: 16px; }
  .attention-jump .right-copy,
  .tree .right-copy {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 10px;
  }
  .right-copy .state { margin: 0; }
  .group-head { font-size: 12px; }
}
@media (max-width: 455px) {
  :root { --pad: 14px; --indent: 19px; --tl-label: 96px; }
  .tl-tick.edge-left { opacity: 0; }
  .title { font-size: 13px; }
  .row,
  .conv-row,
  .summary-row {
    column-gap: 7px;
    padding: 4px 4px 4px 5px;
  }
  .attention-jump { padding-inline: 10px; }
  .right { flex-shrink: 0; min-width: 0; max-width: 100%; gap: 6px; }
  .duration { font-size: 11px; max-width: 168px; }
}
@media (max-width: 390px) {
  .qgrid {
    grid-template-columns: 50px 72px repeat(2, minmax(0, 1fr));
    column-gap: 5px;
  }
  .money-key { display: none; }
}
@media (max-width: 360px) {
  :root { --pad: 10px; --indent: 18px; --tl-label: 84px; }
  .title { font-size: 12.5px; }
  .row,
  .conv-row,
  .summary-row {
    column-gap: 5px;
    padding: 4px 3px 4px 5px;
  }
  .direct-badge { display: none; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::after { animation: none !important; transition: none !important; }
}
@media (forced-colors: active) {
  .attention-list { border: 1px solid CanvasText; }
  .unread { background: Highlight; }
  .row:hover, .conv-row:hover, .summary-row:hover { outline: 1px solid Highlight; }
}
.perm-warn { color: var(--amber); font-weight: 500; }
.rt-section { margin: 8px 0 12px; }
.rt-section.is-collapsed { margin-bottom: 10px; }
.rt-section.is-collapsed #roundtablesList { display: none; }
.rt-group-hdr {
  cursor: pointer;
  user-select: none;
  border-radius: 4px;
  padding: 2px 5px;
  margin-left: -5px;
  gap: 6px;
  flex-wrap: nowrap;
  white-space: nowrap;
  overflow: hidden;
}
.rt-group-hdr:hover { background: var(--hover); color: var(--fg); }
.rt-group-hdr:focus-visible { outline: 1px solid var(--focus, var(--blue)); outline-offset: 1px; }
.rt-group-chev { display: inline-block; width: 12px; flex: 0 0 auto; color: var(--muted); font-size: 12px; line-height: 1; }
.rt-group-hdr:hover .rt-group-chev { color: var(--fg); }
.rt-section-summary { font-size: 12px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rt-sum-run { color: var(--blue); }
.rt-sum-attn { color: var(--amber); font-weight: 500; }
.rt-block { border: 1px solid var(--line); border-radius: 6px; padding: 8px 10px; margin-bottom: 8px; background: var(--paper); }
.rt-block.is-terminal { opacity: 0.85; }
.rt-hdr { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.rt-toggle-btn { background: transparent; border: none; color: inherit; cursor: pointer; padding: 0 4px; font-size: 12px; }
.rt-title { font-weight: 600; font-size: 12.5px; }
.rt-meta { font-size: 11px; opacity: 0.8; }
.rt-row2 { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; margin-top: 6px; }
.rt-pbadges, .rt-quick-tabs, .rt-controls, .rt-ptab-bar { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.rt-pbadge, .rt-pill { font-size: 11px; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--line); }
.rt-tone-ok { border-color: var(--green); color: var(--green); }
.rt-tone-run { border-color: var(--blue); color: var(--blue); }
.rt-tone-warn { border-color: var(--amber); color: var(--amber); }
.rt-tone-err { border-color: var(--red); color: var(--red); }
.rt-tone-muted { opacity: 0.72; }
.rt-mini-btn { font-size: 11px; padding: 2px 7px; border-radius: 4px; border: 1px solid var(--line); background: transparent; color: inherit; cursor: pointer; }
.rt-mini-btn.is-active { border-color: var(--blue); font-weight: 600; }
.rt-danger-btn { border-color: var(--red); color: var(--red); }
.rt-body { margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--line); font-size: 12px; }
.rt-subhead { font-weight: 600; font-size: 11.5px; margin: 6px 0 4px; }
.rt-table { width: 100%; border-collapse: collapse; font-size: 11.5px; margin-bottom: 6px; }
.rt-table th, .rt-table td { border: 1px solid var(--line); padding: 4px 6px; text-align: left; vertical-align: top; }
.rt-vote-rows, .rt-issue-list, .rt-exp-list { display: flex; flex-direction: column; gap: 3px; }
.rt-issue-row { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; }
.rt-pcols { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 8px; }
.rt-pcol { border: 1px solid var(--line); border-radius: 5px; padding: 6px 8px; }
.rt-excerpt { font-size: 11.5px; opacity: 0.85; margin: 4px 0; white-space: pre-wrap; word-break: break-word; }
.rt-warn-box { padding: 5px 8px; border: 1px solid var(--amber); border-radius: 5px; color: var(--amber); font-size: 11.5px; margin-bottom: 6px; }
.rt-empty-note, .rt-pools { font-size: 11.5px; opacity: 0.78; margin: 4px 0; }
.rt-controls { margin-top: 8px; }
</style>
</head>
<body>
<main class="shell" id="shell">
  <section class="quota" id="quotaSection" aria-label="套餐额度">
    <div class="qtop">
      <button id="quotaToggle" class="qgrid quota-toggle" type="button"
        aria-expanded="true" aria-controls="quotaRows"
        title="本地快照 · 每 60 秒检查一次 · 时间为本地重置时间">
        <b><svg viewBox="0 0 24 24" aria-hidden="true">${MONITOR_SVG_PATHS.chevron}</svg>套餐额度 · 已用</b>
        <span class="qh">5 小时 / 重置</span>
        <span class="qh">7 天 / 重置</span>
        <span class="qs" id="quotaSummary">展开查看 3 个 CLI</span>
      </button>
      <button class="icon-btn gear-btn" id="openSettingsBtn" type="button"
        data-action="openSettings" title="打开 LordOfAgent 设置" aria-label="打开 LordOfAgent 设置">
        <svg viewBox="0 0 24 24" aria-hidden="true">${MONITOR_SVG_PATHS.gear}</svg>
      </button>
    </div>
    <div id="quotaRows"></div>
  </section>

  <section class="timeline-section" id="timelineSection" data-tl-style="${escapeHtml(
    initialPayload.timelineStyle || "color"
  )}" data-tl-unit="${escapeHtml(initialPayload.timelineUnit || "wpm")}" hidden>
    <div class="tl-header">
      <div class="tl-title">
        <svg viewBox="0 0 24 24" aria-hidden="true">${MONITOR_SVG_PATHS.timeline}</svg>
        <span>任务时间线</span>
      </div>
      <div class="tl-controls">
        ${renderTimelineStylePickerHtml(initialPayload.timelineStyle || "color")}
        ${renderTimelineUnitToggleHtml(initialPayload.timelineUnit || "wpm")}
        <div class="tl-switch" id="timelineRangeSwitch" role="group" aria-label="时间范围">
          <button type="button" class="tl-range-btn" data-window-hours="1" aria-pressed="false">1h</button>
          <button type="button" class="tl-range-btn" data-window-hours="6" aria-pressed="true">6h</button>
          <button type="button" class="tl-range-btn" data-window-hours="24" aria-pressed="false">24h</button>
        </div>
      </div>
    </div>
    <div class="tl-legend" id="timelineLegend"></div>
    <div class="tl-chart" id="timelineChart" data-tl-style="${escapeHtml(
      initialPayload.timelineStyle || "color"
    )}" data-tl-unit="${escapeHtml(initialPayload.timelineUnit || "wpm")}">
      <div class="tl-axis">
        <div class="tl-clock" id="timelineClock"></div>
        <div class="tl-ticks" id="timelineTicks"></div>
        <span class="tl-axis-total">累计</span>
      </div>
      <div class="tl-scroll" id="timelineChartScroll">
        <div class="tl-empty-window" id="timelineEmptyWindow" hidden>当前时间段内无任务</div>
        <div class="tl-lanes" id="timelineLanes"></div>
      </div>
    </div>
  </section>

  <section class="attention" id="attention" hidden>
    <div class="heading" id="attentionHeading">
      <h2>需要你处理</h2>
      <span class="count" id="attentionCount">0</span>
      <div class="actions" id="actions">
        <button class="icon-btn" id="compact" type="button"
          title="紧凑模式" aria-label="紧凑模式" aria-pressed="false"></button>
      </div>
    </div>
    <div class="attention-list" id="attentionList"></div>
  </section>

  <section id="roundtables" class="rt-section" hidden>
    <div class="heading rt-group-hdr" id="roundtablesHeading" role="button" tabindex="0"
      data-act="roundtableSectionToggle" aria-expanded="true" aria-controls="roundtablesList"
      title="收起圆桌讨论">
      <span class="rt-group-chev" id="roundtablesChevron" aria-hidden="true">▾</span>
      <h2>圆桌讨论</h2>
      <span class="count" id="roundtablesCount">0</span>
      <span class="rt-section-summary" id="roundtablesSummary" hidden></span>
    </div>
    <div id="roundtablesList"></div>
  </section>

  <section id="active">
    <div class="heading" id="activeHeading">
      <h2>运行中</h2>
      <span class="count" id="runningCount">0</span>
      <span class="queue-total" id="queueTotal" hidden>排队 <b id="queueCountValue">0</b></span>
      <span class="money-key">费用估算 · USD</span>
    </div>
    <div id="groups"></div>
  </section>

  <section class="finished" id="finished" hidden>
    <button class="finished-toggle" id="finishedToggle" type="button"
      aria-expanded="false" aria-controls="finishedList">
      <svg viewBox="0 0 24 24" aria-hidden="true">${MONITOR_SVG_PATHS.chevron}</svg>
      <span class="finished-label">已完成</span>
      <span class="count" id="finishedCount">0</span>
    </button>
    <div class="finished-list" id="finishedList" hidden></div>
  </section>
</main>
<div id="rowContextMenu" class="ctx-menu" role="menu" hidden>
  <button type="button" class="ctx-item" data-ctx-action="openMsgBox" role="menuitem">发指令</button>
  <button type="button" class="ctx-item" data-ctx-action="openTask" role="menuitem">查看任务详情</button>
</div>
<div id="timelineTip" role="tooltip" hidden></div>
<script nonce="${nonce}">
(function () {
  const vscode = acquireVsCodeApi();
  const SVG_PATHS = ${serializedPaths};
  const INITIAL_STATE = ${serializedState};

  const $ = (id) => document.getElementById(id);

  function svgHtml(name) {
    const inner = SVG_PATHS[name] || SVG_PATHS.cancelled || '';
    return '<svg viewBox="0 0 24 24" aria-hidden="true">' + inner + '</svg>';
  }

  function isElementVisible(el) {
    if (!el) return false;
    if (typeof el.closest === 'function' && el.closest('[hidden]')) return false;
    if (typeof el.getClientRects === 'function') {
      const rects = el.getClientRects();
      if (rects && typeof rects.length === 'number') {
        return rects.length > 0;
      }
    }
    return true;
  }

  function reconcileChildOrder(parent, desiredChildren) {
    for (let i = 0; i < desiredChildren.length; i++) {
      const desired = desiredChildren[i];
      const current = parent.children[i] || null;
      if (current !== desired) {
        parent.insertBefore(desired, current);
      }
    }
    while (parent.children.length > desiredChildren.length) {
      parent.removeChild(parent.children[parent.children.length - 1]);
    }
  }

  let nextDomToken = 0;
  const rowMap = new Map();
  const convRowMap = new Map();
  const summaryRowMap = new Map();
  const jumpEntryMap = new Map();
  const groupMap = new Map();
  const nodeMap = new Map();
  const quotaProviderMap = new Map();
  const tlLaneMap = new Map();
  const tlRowMap = new Map();
  const tlTipMap = new Map();
  const unpricedLinkMap = new Map();
  const permLinkMap = new Map();
  const taskCanSendMap = new Map();
  const taskHasExecMap = new Map();
  const msgBoxMap = new Map();
  let openMsgTaskId = null;
  let menuTaskId = null;
  let tlGridEl = null;
  let quietNoticeEl = null;
  let emptyStateEl = null;
  let emptyStateKind = '';

  function normalizeTimelineStyle(raw) {
    return raw === 'waveform' || raw === 'wave' || raw === 'bars' || raw === 'color'
      ? raw
      : 'color';
  }

  function normalizeTimelineUnit(raw) {
    return raw === 'quota_pct_hr' ? 'quota_pct_hr' : 'wpm';
  }

  let currentState = INITIAL_STATE;
  let currentCompact = Boolean(INITIAL_STATE && INITIAL_STATE.compact);
  let currentFinishedExpanded = Boolean(INITIAL_STATE && INITIAL_STATE.finishedExpanded);
  let currentTimelineWindowHours = Number(
    (INITIAL_STATE && INITIAL_STATE.timelineWindowHours) || 6
  );
  let currentTimelineStyle = normalizeTimelineStyle(
    INITIAL_STATE && INITIAL_STATE.timelineStyle
  );
  let currentTimelineUnit = normalizeTimelineUnit(
    INITIAL_STATE && INITIAL_STATE.timelineUnit
  );
  let currentTimelineP95Wpm = 10000;
  let currentTimelineP95Quota = 0.5;
  let currentQuotaCollapsed = Boolean(
    INITIAL_STATE && INITIAL_STATE.quota && INITIAL_STATE.quota.collapsed
  );
  let currentRoundtablesCollapsed = Boolean(
    INITIAL_STATE && INITIAL_STATE.roundtablesCollapsed
  );
  let currentRoundtablesCollapsedOverride =
    INITIAL_STATE && typeof INITIAL_STATE.roundtablesCollapsedOverride === 'boolean'
      ? INITIAL_STATE.roundtablesCollapsedOverride
      : null;
  const collapsedTaskSet = new Set(
    Array.isArray(INITIAL_STATE && INITIAL_STATE.collapsedTaskIds)
      ? INITIAL_STATE.collapsedTaskIds
      : []
  );
  const collapsedNodeKeySet = new Set(
    Array.isArray(INITIAL_STATE && INITIAL_STATE.collapsedNodeKeys)
      ? INITIAL_STATE.collapsedNodeKeys
      : []
  );

  function saveWebviewState() {
    if (typeof vscode.setState === 'function') {
      vscode.setState({
        view: 'monitor',
        version: 2,
        compact: currentCompact,
        finishedExpanded: currentFinishedExpanded,
        timelineWindowHours: currentTimelineWindowHours,
        timelineStyle: currentTimelineStyle,
        timelineUnit: currentTimelineUnit,
        quotaCollapsed: currentQuotaCollapsed,
        ...(currentRoundtablesCollapsedOverride !== null
          ? { roundtablesCollapsed: currentRoundtablesCollapsedOverride }
          : {}),
        collapsedTaskIds: Array.from(collapsedTaskSet),
        collapsedNodeKeys: Array.from(collapsedNodeKeySet)
      });
    }
  }

  function toggleRoundtablesSectionLocal() {
    currentRoundtablesCollapsed = !currentRoundtablesCollapsed;
    currentRoundtablesCollapsedOverride = currentRoundtablesCollapsed;
    const rtSec = $('roundtables');
    const rtHdr = $('roundtablesHeading');
    const rtChv = $('roundtablesChevron');
    const rtLst = $('roundtablesList');
    if (rtSec) rtSec.classList.toggle('is-collapsed', currentRoundtablesCollapsed);
    if (rtHdr) {
      rtHdr.setAttribute('aria-expanded', String(!currentRoundtablesCollapsed));
      rtHdr.setAttribute(
        'title',
        (currentRoundtablesCollapsed ? '展开' : '收起') + '圆桌讨论'
      );
    }
    if (rtChv) rtChv.textContent = currentRoundtablesCollapsed ? '▸' : '▾';
    if (rtLst) rtLst.hidden = currentRoundtablesCollapsed;
    saveWebviewState();
    vscode.postMessage({
      type: 'roundtableSectionToggle',
      collapsed: currentRoundtablesCollapsed
    });
  }

  function updateCompactButton() {
    const btn = $('compact');
    if (!btn) return;
    document.body.classList.toggle('compact', currentCompact);
    btn.setAttribute('aria-pressed', String(currentCompact));
    const nextIconKey = currentCompact ? 'normal' : 'compact';
    if (btn._iconKey !== nextIconKey) {
      btn._iconKey = nextIconKey;
      btn.innerHTML = svgHtml(nextIconKey);
    }
  }

  function triggerPulse(iconEl) {
    if (!iconEl) return;
    if (iconEl._pulseTimer) {
      clearTimeout(iconEl._pulseTimer);
      iconEl._pulseTimer = null;
    }
    iconEl.classList.remove('pulse');
    void iconEl.offsetWidth;
    iconEl.classList.add('pulse');
    const cleanup = () => {
      if (iconEl._pulseTimer) {
        clearTimeout(iconEl._pulseTimer);
        iconEl._pulseTimer = null;
      }
      iconEl.classList.remove('pulse');
    };
    if (typeof iconEl.addEventListener === 'function') {
      iconEl.addEventListener('animationend', cleanup, { once: true });
    }
    iconEl._pulseTimer = setTimeout(cleanup, 1000);
  }

  function createRowEntry(taskId) {
    const row = document.createElement('div');
    row.className = 'row';
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    row.setAttribute('data-id', taskId);
    row.__loaDomToken = ++nextDomToken;

    const statusIcon = document.createElement('span');
    statusIcon.className = 'status-icon';

    const copy = document.createElement('span');
    copy.className = 'copy';
    const titleEl = document.createElement('span');
    titleEl.className = 'title';
    const metaEl = document.createElement('span');
    metaEl.className = 'meta';
    copy.appendChild(titleEl);
    copy.appendChild(metaEl);

    const eventTimeEl = document.createElement('span');
    eventTimeEl.className = 'event-time';

    const rightEl = document.createElement('span');
    rightEl.className = 'right';
    const rightCopyEl = document.createElement('span');
    rightCopyEl.className = 'right-copy';
    const chipEl = document.createElement('span');
    chipEl.className = 'descendant-chip';
    chipEl.title = '后代任务';
    chipEl.hidden = true;
    const badgesEl = document.createElement('span');
    badgesEl.className = 'row-badges';
    badgesEl.hidden = true;
    const inboxBadgeEl = document.createElement('span');
    inboxBadgeEl.className = 'badge-inbox';
    inboxBadgeEl.hidden = true;
    const overdueBadgeEl = document.createElement('span');
    overdueBadgeEl.className = 'badge-overdue';
    overdueBadgeEl.textContent = '超时';
    overdueBadgeEl.hidden = true;
    const stallBadgeEl = document.createElement('span');
    stallBadgeEl.className = 'badge-stall';
    stallBadgeEl.textContent = '疑似停滞';
    stallBadgeEl.title = '疑似停滞：日志或对话记录长时间未更新';
    stallBadgeEl.hidden = true;
    badgesEl.appendChild(inboxBadgeEl);
    badgesEl.appendChild(overdueBadgeEl);
    badgesEl.appendChild(stallBadgeEl);
    const stateEl = document.createElement('span');
    stateEl.className = 'state';
    const durationEl = document.createElement('span');
    durationEl.className = 'duration';
    rightCopyEl.appendChild(chipEl);
    rightCopyEl.appendChild(badgesEl);
    rightCopyEl.appendChild(stateEl);
    rightCopyEl.appendChild(durationEl);

    const unreadEl = document.createElement('span');
    unreadEl.className = 'unread';
    unreadEl.setAttribute('aria-label', '未读');
    unreadEl.hidden = true;

    rightEl.appendChild(rightCopyEl);
    rightEl.appendChild(unreadEl);

    const rowActionsEl = document.createElement('span');
    rowActionsEl.className = 'row-actions';
    rowActionsEl.hidden = true;
    const msgBtn = document.createElement('button');
    msgBtn.type = 'button';
    msgBtn.className = 'row-msg-btn';
    msgBtn.setAttribute('data-action', 'openMsgBox');
    msgBtn.setAttribute('data-task-id', taskId);
    msgBtn.title = '给此工作发指令';
    msgBtn.textContent = '发指令';
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'row-more-btn';
    moreBtn.setAttribute('data-action', 'openRowMenu');
    moreBtn.setAttribute('data-task-id', taskId);
    moreBtn.setAttribute('aria-label', '任务操作');
    moreBtn.title = '更多操作';
    moreBtn.textContent = '⋯';
    rowActionsEl.appendChild(msgBtn);
    rowActionsEl.appendChild(moreBtn);

    const rowUsageEl = document.createElement('span');
    rowUsageEl.className = 'row-usage';
    rowUsageEl.hidden = true;

    const rowRollupEl = document.createElement('span');
    rowRollupEl.className = 'row-rollup';
    rowRollupEl.hidden = true;

    row.appendChild(statusIcon);
    row.appendChild(copy);
    row.appendChild(eventTimeEl);
    row.appendChild(rightEl);
    row.appendChild(rowActionsEl);
    row.appendChild(rowUsageEl);
    row.appendChild(rowRollupEl);

    const entry = {
      el: row,
      statusIcon,
      titleEl,
      metaEl,
      eventTimeEl,
      chipEl,
      badgesEl,
      inboxBadgeEl,
      overdueBadgeEl,
      stallBadgeEl,
      stateEl,
      durationEl,
      unreadEl,
      rowActionsEl,
      msgBtn,
      moreBtn,
      rowUsageEl,
      rowRollupEl,
      iconKey: '',
      titleSig: '',
      metaSig: '',
      usageSig: ''
    };
    rowMap.set(taskId, entry);
    return entry;
  }

  function applyS1BadgeToEl(el, spec, fallbackText) {
    if (!el) return;
    if (spec) {
      if (spec.hideBadge) {
        el.hidden = true;
        el.className = 'state';
        el.textContent = '';
        el.removeAttribute('title');
        el.removeAttribute('aria-label');
        return;
      }
      el.hidden = false;
      const cls =
        's1-badge s1-tone-' +
        (spec.tone || 'muted') +
        ' s1-kind-' +
        (spec.kind || 'idle') +
        (spec.isRunningAnimated ? ' s1-running' : '');
      if (el.className !== cls) el.className = cls;
      const full = String(spec.fullLabel || '');
      if (el.title !== full) el.title = full;
      if (el.getAttribute('aria-label') !== full) el.setAttribute('aria-label', full);
      if (spec.isRunningAnimated) {
        if (!el.querySelector('.s1-dots')) {
          el.innerHTML =
            '<span class="s1-dots" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span><span class="s1-static-ellipsis" aria-hidden="true">…</span>';
        }
      } else if (el.textContent !== String(spec.text || '')) {
        el.textContent = String(spec.text || '');
      }
      return;
    }
    const clean = String(fallbackText || '').trim();
    if (!clean) {
      el.hidden = true;
      el.className = 'state';
      el.textContent = '';
      return;
    }
    el.hidden = false;
    if (el.className !== 'state') el.className = 'state';
    if (el.textContent !== clean) el.textContent = clean;
    if (el.title !== clean) el.title = clean;
    if (el.getAttribute('aria-label') !== clean) el.setAttribute('aria-label', clean);
  }

  function makeRoundBadgeSpec(r) {
    const st = String((r && r.status) || '');
    const lbl = String((r && r.statusLabel) || '');
    if (st === 'running') return { kind: 'running', text: '…', fullLabel: lbl || '运行中', tone: 'accent', isRunningAnimated: true, hideBadge: false };
    if (st === 'completed' || st === 'taken_over') return { kind: 'completed', text: '✓', fullLabel: lbl || (st === 'taken_over' ? '已接管' : '已完成'), tone: 'green', isRunningAnimated: false, hideBadge: false };
    if (st === 'failed') return { kind: 'failed', text: '✗', fullLabel: '失败', tone: 'red', isRunningAnimated: false, hideBadge: false };
    if (st === 'cancelled') return { kind: 'cancelled', text: '⊘', fullLabel: lbl || '已取消', tone: 'muted', isRunningAnimated: false, hideBadge: false };
    if (st === 'queued') return { kind: 'queued', text: '◷', fullLabel: lbl || '排队', tone: 'muted', isRunningAnimated: false, hideBadge: false };
    if (st === 'waiting_approval') return { kind: 'waiting_approval', text: '! 待审批', fullLabel: lbl || '待审批', tone: 'amber', isRunningAnimated: false, hideBadge: false };
    if (st === 'waiting_user') return { kind: 'waiting_user', text: '? 等你回复', fullLabel: lbl || '等你回复', tone: 'blue', isRunningAnimated: false, hideBadge: false };
    return null;
  }

  function buildMetaDom(metaEl, item, mode) {
    while (metaEl.firstChild) {
      metaEl.removeChild(metaEl.firstChild);
    }
    const baseBits = mode === 'active' || mode === 'finished'
      ? [item.nickname, item.cliLabel]
      : [item.cardName, item.nickname, item.cliLabel];
    const deduped = [];
    for (const raw of baseBits) {
      const clean = String(raw || '').trim();
      if (!clean) continue;
      if (
        deduped.length > 0 &&
        deduped[deduped.length - 1].toLowerCase() === clean.toLowerCase()
      ) {
        continue;
      }
      deduped.push(clean);
    }
    const appendSep = () => {
      const sep = document.createElement('span');
      sep.className = 'sep';
      sep.textContent = '·';
      metaEl.appendChild(sep);
    };
    deduped.forEach((bit, idx) => {
      if (idx > 0) appendSep();
      metaEl.appendChild(document.createTextNode(bit));
    });
    if (item.isCardDirectRoot) {
      if (deduped.length > 0) appendSep();
      const dirSpan = document.createElement('span');
      dirSpan.className = 'direct-badge';
      dirSpan.textContent = '卡片直接委派';
      metaEl.appendChild(dirSpan);
    }
    if (item.model) {
      const modelSpan = document.createElement('span');
      modelSpan.className = 'model';
      const sep = document.createElement('span');
      sep.className = 'sep';
      sep.textContent = '·';
      modelSpan.appendChild(sep);
      modelSpan.appendChild(document.createTextNode(item.model));
      metaEl.appendChild(modelSpan);
    }
    const srcHint = item.sourceParentTitle || item.parentHintTitle;
    if (srcHint) {
      const hintWrap = document.createElement('span');
      hintWrap.className = 'parent-hint-wrap';
      const sep = document.createElement('span');
      sep.className = 'sep';
      sep.textContent = '·';
      const hint = document.createElement('span');
      hint.className = 'parent-hint';
      hint.textContent = item.sourceParentTitle ? srcHint : ('父任务：' + srcHint);
      hintWrap.appendChild(sep);
      hintWrap.appendChild(hint);
      metaEl.appendChild(hintWrap);
    }
    if (item.permissionWarning) {
      const warnWrap = document.createElement('span');
      warnWrap.className = 'perm-warn-wrap';
      const sep = document.createElement('span');
      sep.className = 'sep';
      sep.textContent = '·';
      warnWrap.appendChild(sep);
      if (item.policyDeniedDeepLink) {
        const warnBtn = document.createElement('button');
        warnBtn.type = 'button';
        warnBtn.className = 'perm-warn perm-link';
        warnBtn.setAttribute('data-action', 'openPermissionsSettings');
        warnBtn.setAttribute('data-perm-task-id', item.taskId || '');
        warnBtn.title = '点击在设置中查看权限规则';
        warnBtn.textContent = item.permissionWarning;
        warnWrap.appendChild(warnBtn);
      } else {
        const warn = document.createElement('span');
        warn.className = 'perm-warn';
        warn.textContent = item.permissionWarning;
        warnWrap.appendChild(warn);
      }
      metaEl.appendChild(warnWrap);
    }
  }

  function buildRowUsageDom(entry, item) {
    const usage = item.usage;
    const taskId = item.taskId || '';
    if (!usage) {
      entry.rowUsageEl.hidden = true;
      entry.rowRollupEl.hidden = true;
      unpricedLinkMap.delete(taskId);
      return;
    }
    while (entry.rowUsageEl.firstChild) {
      entry.rowUsageEl.removeChild(entry.rowUsageEl.firstChild);
    }
    while (entry.rowRollupEl.firstChild) {
      entry.rowRollupEl.removeChild(entry.rowRollupEl.firstChild);
    }
    entry.rowUsageEl.hidden = false;

    if (usage.isQueuedPlaceholder) {
      const priceWrap = document.createElement('span');
      priceWrap.className = 'row-price';
      const muted = document.createElement('span');
      muted.className = 'muted-cost';
      muted.textContent = '尚未计费';
      priceWrap.appendChild(muted);
      entry.rowUsageEl.appendChild(priceWrap);
      entry.rowRollupEl.hidden = true;
      unpricedLinkMap.delete(taskId);
      return;
    }

    // Details order: weekly quota share FIRST, then tokens, then USD LAST
    if (usage.weeklyShareText) {
      const shareWrap = document.createElement('span');
      shareWrap.className = 'row-share';
      const share = document.createElement('small');
      share.className = 'share-txt';
      share.textContent = usage.weeklyShareText;
      shareWrap.appendChild(share);
      entry.rowUsageEl.appendChild(shareWrap);
    }

    const tokWrap = document.createElement('span');
    tokWrap.className = 'row-tokens';
    if (usage.isUnavailable || usage.isNoUsage) {
      const sp = document.createElement('span');
      sp.textContent = usage.tokensSummaryText || (usage.isNoUsage ? '0 tokens' : '用量未知');
      tokWrap.appendChild(sp);
      entry.rowUsageEl.appendChild(tokWrap);
    } else if (!(usage.isInProgress && !usage.tokens)) {
      const s1 = document.createElement('span');
      s1.textContent = '入 ' + usage.inputText;
      const s2 = document.createElement('span');
      s2.textContent = '出 ' + usage.outputText;
      const s3 = document.createElement('span');
      s3.textContent = '缓存 ' + usage.cachedText;
      tokWrap.appendChild(s1);
      tokWrap.appendChild(s2);
      tokWrap.appendChild(s3);
      entry.rowUsageEl.appendChild(tokWrap);
    }

    const priceWrap = document.createElement('span');
    priceWrap.className = 'row-price';
    if (usage.hasUnpriced) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'price-unpriced-btn' + (usage.isQuotaOnlyPricing ? ' is-quota-only' : '');
      btn.setAttribute('data-action', 'openPricingSettings');
      btn.setAttribute('data-unpriced-task-id', taskId);
      btn.setAttribute('data-provider', usage.unpricedProvider || usage.cli || '');
      btn.setAttribute('data-model', usage.unpricedModel || '');
      btn.title = usage.isQuotaOnlyPricing
        ? '额度制模型无公开价，以周占比为主指标；仍可在设置中手动指定参考价'
        : '点击在设置中补充单价';
      btn.textContent = usage.isQuotaOnlyPricing ? (usage.costText || '额度制，无公开价') : '单价未知';
      priceWrap.appendChild(btn);
      unpricedLinkMap.set(taskId, {
        section: 'usage',
        provider: usage.unpricedProvider || usage.cli || undefined,
        model: usage.unpricedModel || undefined
      });
    } else {
      unpricedLinkMap.delete(taskId);
      const b = document.createElement('b');
      if (usage.costUsd === null) {
        b.className = 'unknown';
      }
      b.textContent = usage.costText || '费用未知';
      priceWrap.appendChild(b);
    }
    entry.rowUsageEl.appendChild(priceWrap);

    if (usage.hasSubtree && usage.subtreeCostText && usage.subtreeTokensSummaryText) {
      entry.rowRollupEl.hidden = false;
      const lbl = document.createElement('span');
      lbl.textContent = '含下级';
      const toks = document.createElement('span');
      toks.textContent = usage.subtreeTokensSummaryText;
      const sp = document.createElement('span');
      sp.className = 'split';
      sp.textContent = '|';
      const val = document.createElement('b');
      val.textContent = usage.subtreeCostText;
      entry.rowRollupEl.appendChild(lbl);
      entry.rowRollupEl.appendChild(toks);
      entry.rowRollupEl.appendChild(sp);
      entry.rowRollupEl.appendChild(val);
    } else {
      entry.rowRollupEl.hidden = true;
    }
  }

  function buildTitleDom(titleEl, item) {
    while (titleEl.firstChild) {
      titleEl.removeChild(titleEl.firstChild);
    }
    const textSpan = document.createElement('span');
    textSpan.className = 'title-text';
    textSpan.textContent = item.title || '';
    titleEl.appendChild(textSpan);
    if (item.roundBadgeText) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'row-round-toggle';
      btn.setAttribute('data-action', 'toggleWorkRounds');
      btn.setAttribute('data-work-id', item.workId || '');
      btn.setAttribute('data-task-id', item.taskId || '');
      btn.setAttribute('aria-expanded', String(Boolean(item.roundsExpanded)));
      btn.title = '展开或收起轮次历史';
      btn.textContent = item.roundBadgeText;
      titleEl.appendChild(btn);
    }
    if (item.workInferred) {
      const inf = document.createElement('span');
      inf.className = 'row-tag-muted';
      inf.textContent = '历史推断';
      titleEl.appendChild(inf);
    }
    if (item.nativeParallelHidden) {
      const nh = document.createElement('span');
      nh.className = 'row-tag-muted row-tag-native-hidden';
      nh.textContent = '内部并行不可见';
      titleEl.appendChild(nh);
    }
    if (Array.isArray(item.lineageTags)) {
      for (const lt of item.lineageTags) {
        const ls = document.createElement('span');
        ls.className = 'row-tag-muted';
        ls.textContent = lt;
        titleEl.appendChild(ls);
      }
    }
  }

  function patchRow(item, mode) {
    const taskId = item.taskId || '';
    let entry = rowMap.get(taskId);
    if (!entry) {
      entry = createRowEntry(taskId);
    }
    const el = entry.el;
    const isChosen = el.classList.contains('chosen');
    const canSend = Boolean(item.canSendUnified ?? item.canSendMessage);
    taskCanSendMap.set(taskId, canSend);
    taskHasExecMap.set(taskId, Boolean(item.hasExecutingRound));
    const nextClass =
      'row ' +
      item.status +
      (item.inFinishedFold ? ' in-finished-fold' : '') +
      (item.isUserOwned ? ' is-user-owned' : '') +
      (canSend ? ' can-msg' : '') +
      (isChosen ? ' chosen' : '');
    if (el.className !== nextClass) {
      el.className = nextClass;
    }
    if (el.getAttribute('data-id') !== taskId) {
      el.setAttribute('data-id', taskId);
    }
    if (item.workId && el.getAttribute('data-work-id') !== item.workId) {
      el.setAttribute('data-work-id', item.workId);
    }
    if (item.nodeKey && el.getAttribute('data-node-key') !== item.nodeKey) {
      el.setAttribute('data-node-key', item.nodeKey);
    }
    if (el.title !== item.tooltip) {
      el.title = item.tooltip;
    }
    if (el.getAttribute('aria-label') !== item.tooltip) {
      el.setAttribute('aria-label', item.tooltip);
    }
    if (entry.iconKey !== item.iconKey) {
      entry.iconKey = item.iconKey;
      entry.statusIcon.innerHTML = svgHtml(item.iconKey);
    }
    const titleSig =
      (item.title || '') +
      '|' +
      (item.roundBadgeText || '') +
      '|' +
      (item.roundsExpanded ? '1' : '0') +
      '|' +
      (item.workInferred ? '1' : '0') +
      '|' +
      (item.nativeParallelHidden ? '1' : '0') +
      '|' +
      (Array.isArray(item.lineageTags) ? item.lineageTags.join(',') : '');
    if (entry.titleSig !== titleSig) {
      entry.titleSig = titleSig;
      buildTitleDom(entry.titleEl, item);
    }
    if (item.policyDeniedDeepLink) {
      permLinkMap.set(taskId, item.policyDeniedDeepLink);
    } else {
      permLinkMap.delete(taskId);
    }
    const effectiveMode = item.section || mode;
    const metaSig =
      effectiveMode +
      '|' +
      (item.cardName || '') +
      '|' +
      (item.nickname || '') +
      '|' +
      (item.cliLabel || '') +
      '|' +
      (item.model || '') +
      '|' +
      (item.isCardDirectRoot ? '1' : '0') +
      '|' +
      (item.sourceParentTitle || '') +
      '|' +
      (item.parentHintTitle || '') +
      '|' +
      (item.permissionWarning || '') +
      '|' +
      (item.policyDeniedDeepLink ? '1' : '0');
    if (entry.metaSig !== metaSig) {
      entry.metaSig = metaSig;
      buildMetaDom(entry.metaEl, item, effectiveMode);
    }
    const u = item.usage;
    const usageSig = u
      ? [
          u.isQueuedPlaceholder ? 'q' : u.isNoUsage ? '0' : u.isUnavailable ? 'na' : 'ok',
          u.costText || '',
          u.weeklyShareText || '',
          u.tokensSummaryText || '',
          u.hasUnpriced ? '1' : '0',
          u.unpricedModel || '',
          u.subtreeRollupText || ''
        ].join('|')
      : '';
    if (entry.usageSig !== usageSig) {
      entry.usageSig = usageSig;
      buildRowUsageDom(entry, item);
    }
    const eventText =
      item.lastEventText && item.lastEventText !== '—'
        ? '最近事件 ' + item.lastEventText
        : '';
    if (entry.eventTimeEl.textContent !== eventText) {
      entry.eventTimeEl.textContent = eventText;
    }
    const showChip =
      Boolean(item.hasChildren) &&
      !Boolean(item.isExpanded) &&
      Boolean(item.descendantCountsPart);
    entry.chipEl.hidden = !showChip;
    if (showChip) {
      entry.chipEl.textContent = item.descendantCountsPart || '';
      entry.chipEl.className = item.descendantHasAttention
        ? 'descendant-chip has-attention'
        : 'descendant-chip';
    }
    const inboxCount = Number(item.inboxUnackedCount || 0);
    const showInbox = inboxCount > 0;
    const showOverdue = Boolean(item.isOverdue);
    const showStall = Boolean(item.suspectedStall);
    if (entry.inboxBadgeEl.hidden !== !showInbox) {
      entry.inboxBadgeEl.hidden = !showInbox;
    }
    if (showInbox) {
      const inboxTxt = '消息 ' + inboxCount;
      if (entry.inboxBadgeEl.textContent !== inboxTxt) {
        entry.inboxBadgeEl.textContent = inboxTxt;
      }
      const inboxTip = item.inboxHoverText || inboxTxt;
      if (entry.inboxBadgeEl.title !== inboxTip) {
        entry.inboxBadgeEl.title = inboxTip;
      }
    }
    if (entry.overdueBadgeEl.hidden !== !showOverdue) {
      entry.overdueBadgeEl.hidden = !showOverdue;
    }
    if (showOverdue) {
      entry.overdueBadgeEl.title = item.overrunText ? '超时 ' + item.overrunText : '超时';
    }
    if (entry.stallBadgeEl.hidden !== !showStall) {
      entry.stallBadgeEl.hidden = !showStall;
    }
    if (entry.badgesEl.hidden !== (!showInbox && !showOverdue && !showStall)) {
      entry.badgesEl.hidden = !showInbox && !showOverdue && !showStall;
    }
    if (entry.rowActionsEl.hidden !== !canSend) {
      entry.rowActionsEl.hidden = !canSend;
    }
    if (!canSend && openMsgTaskId === taskId) {
      closeMsgBox(taskId, true);
    }
    applyS1BadgeToEl(entry.stateEl, item.statusBadge || null, item.statusLabel);
    const durationText = item.etaSummaryText || item.elapsedText || '';
    if (entry.durationEl.textContent !== durationText) {
      entry.durationEl.textContent = durationText;
    }
    const showUnread = Boolean(item.isUnread || item.showBubbledUnreadDot);
    if (entry.unreadEl.hidden !== !showUnread) {
      entry.unreadEl.hidden = !showUnread;
    }
    return entry;
  }

  function createConversationRowEntry(nodeKey) {
    const row = document.createElement('div');
    row.className = 'conv-row';
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    row.setAttribute('data-node-key', nodeKey);

    const statusIcon = document.createElement('span');
    statusIcon.className = 'status-icon';
    statusIcon.innerHTML = svgHtml('conversation');

    const copy = document.createElement('span');
    copy.className = 'copy';
    const titleEl = document.createElement('span');
    titleEl.className = 'title';
    const metaEl = document.createElement('span');
    metaEl.className = 'meta';
    copy.appendChild(titleEl);
    copy.appendChild(metaEl);

    const eventTimeEl = document.createElement('span');
    eventTimeEl.className = 'event-time';

    const rightEl = document.createElement('span');
    rightEl.className = 'right';
    const rightCopyEl = document.createElement('span');
    rightCopyEl.className = 'right-copy';
    const chipEl = document.createElement('span');
    chipEl.className = 'descendant-chip';
    chipEl.title = '后代任务';
    chipEl.hidden = true;
    const elapsedEl = document.createElement('span');
    elapsedEl.className = 'conv-elapsed';
    elapsedEl.hidden = true;
    const stateEl = document.createElement('span');
    stateEl.className = 'state';
    rightCopyEl.appendChild(chipEl);
    rightCopyEl.appendChild(elapsedEl);
    rightCopyEl.appendChild(stateEl);

    const unreadEl = document.createElement('span');
    unreadEl.className = 'unread';
    unreadEl.setAttribute('aria-label', '未读');
    unreadEl.hidden = true;

    rightEl.appendChild(rightCopyEl);
    rightEl.appendChild(unreadEl);

    row.appendChild(statusIcon);
    row.appendChild(copy);
    row.appendChild(eventTimeEl);
    row.appendChild(rightEl);

    const entry = {
      el: row,
      statusIcon,
      titleEl,
      metaEl,
      eventTimeEl,
      chipEl,
      elapsedEl,
      stateEl,
      unreadEl
    };
    convRowMap.set(nodeKey, entry);
    return entry;
  }

  function patchConversationRow(item) {
    let entry = convRowMap.get(item.nodeKey);
    if (!entry) {
      entry = createConversationRowEntry(item.nodeKey);
    }
    const hasMainUnseen = Boolean(item.hasMainUnseenReply);
    const nextClass =
      'conv-row ' +
      (item.status || 'idle') +
      (item.isClosed ? ' closed' : '') +
      (hasMainUnseen ? ' main-reply-unseen' : '');
    if (entry.el.className !== nextClass) {
      entry.el.className = nextClass;
    }
    if (hasMainUnseen) {
      entry.el.setAttribute('data-main-reply-unseen', '1');
    } else {
      entry.el.removeAttribute('data-main-reply-unseen');
    }
    if (item.cli) {
      entry.el.setAttribute('data-cli', item.cli);
    } else {
      entry.el.removeAttribute('data-cli');
    }
    entry.el.setAttribute('data-session-key', item.sessionKey || '');
    entry.el.setAttribute('data-node-key', item.nodeKey);
    entry.el.title = item.tooltip || '';
    entry.el.setAttribute('aria-label', item.tooltip || '');
    if (entry.titleEl.textContent !== item.title) {
      entry.titleEl.textContent = item.title;
    }
    const metaText = (item.cliLabel || 'CLI') + ' · 会话';
    if (entry.metaEl.textContent !== metaText) {
      entry.metaEl.textContent = metaText;
    }
    const eventText =
      item.lastEventText && item.lastEventText !== '—'
        ? '最近事件 ' + item.lastEventText
        : '';
    if (entry.eventTimeEl.textContent !== eventText) {
      entry.eventTimeEl.textContent = eventText;
    }
    const showChip =
      Boolean(item.hasChildren) &&
      !Boolean(item.isExpanded) &&
      Boolean(item.descendantCountsPart);
    entry.chipEl.hidden = !showChip;
    if (showChip) {
      entry.chipEl.textContent = item.descendantCountsPart || '';
      entry.chipEl.className = item.descendantHasAttention
        ? 'descendant-chip has-attention'
        : 'descendant-chip';
    }
    const convElapsed = item.elapsedText || '';
    entry.elapsedEl.hidden = !convElapsed;
    if (convElapsed && entry.elapsedEl.textContent !== convElapsed) {
      entry.elapsedEl.textContent = convElapsed;
    }
    applyS1BadgeToEl(entry.stateEl, item.statusBadge || null, item.statusLabel);
    const showUnread = Boolean(item.isUnread || item.showBubbledUnreadDot);
    entry.unreadEl.hidden = !showUnread;
    return entry;
  }

  function createSummaryRowEntry(nodeKey) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'summary-row';
    row.setAttribute('data-node-key', nodeKey);
    row.setAttribute('data-fin-toggle', nodeKey);

    const statusIcon = document.createElement('span');
    statusIcon.className = 'status-icon';
    statusIcon.innerHTML = svgHtml('archive');

    const copy = document.createElement('span');
    copy.className = 'copy';
    const titleEl = document.createElement('span');
    titleEl.className = 'title';
    const metaEl = document.createElement('span');
    metaEl.className = 'meta';
    metaEl.hidden = true;
    const directBadge = document.createElement('span');
    directBadge.className = 'direct-badge';
    directBadge.textContent = '卡片直接委派';
    metaEl.appendChild(directBadge);
    copy.appendChild(titleEl);
    copy.appendChild(metaEl);

    const eventTimeEl = document.createElement('span');
    eventTimeEl.className = 'event-time';

    const rightEl = document.createElement('span');
    rightEl.className = 'right';
    const unreadEl = document.createElement('span');
    unreadEl.className = 'unread';
    unreadEl.setAttribute('aria-label', '未读');
    unreadEl.hidden = true;
    rightEl.appendChild(unreadEl);

    row.appendChild(statusIcon);
    row.appendChild(copy);
    row.appendChild(eventTimeEl);
    row.appendChild(rightEl);

    const entry = { el: row, titleEl, metaEl, unreadEl };
    summaryRowMap.set(nodeKey, entry);
    return entry;
  }

  function patchSummaryRow(item) {
    let entry = summaryRowMap.get(item.nodeKey);
    if (!entry) {
      entry = createSummaryRowEntry(item.nodeKey);
    }
    entry.el.setAttribute('aria-expanded', String(Boolean(item.isExpanded)));
    entry.el.title = item.tooltip || '';
    if (entry.titleEl.textContent !== item.title) {
      entry.titleEl.textContent = item.title;
    }
    entry.metaEl.hidden = !Boolean(item.isCardDirectRoot);
    entry.unreadEl.hidden = !Boolean(item.showBubbledUnreadDot);
    return entry;
  }

  function createJumpEntry(taskId) {
    const wrap = document.createElement('div');
    wrap.className = 'entry';
    wrap.setAttribute('data-jump-entry', taskId);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'attention-jump';
    btn.setAttribute('data-jump-task-id', taskId);

    const statusIcon = document.createElement('span');
    statusIcon.className = 'status-icon';
    const copy = document.createElement('span');
    copy.className = 'copy';
    const titleEl = document.createElement('span');
    titleEl.className = 'title';
    const metaEl = document.createElement('span');
    metaEl.className = 'meta';
    copy.appendChild(titleEl);
    copy.appendChild(metaEl);

    const rightEl = document.createElement('span');
    rightEl.className = 'right';
    const rightCopyEl = document.createElement('span');
    rightCopyEl.className = 'right-copy';
    const badgesEl = document.createElement('span');
    badgesEl.className = 'row-badges';
    badgesEl.hidden = true;
    const inboxBadgeEl = document.createElement('span');
    inboxBadgeEl.className = 'badge-inbox';
    inboxBadgeEl.hidden = true;
    const overdueBadgeEl = document.createElement('span');
    overdueBadgeEl.className = 'badge-overdue';
    overdueBadgeEl.textContent = '超时';
    overdueBadgeEl.hidden = true;
    badgesEl.appendChild(inboxBadgeEl);
    badgesEl.appendChild(overdueBadgeEl);
    const stateEl = document.createElement('span');
    stateEl.className = 'state';
    const durationEl = document.createElement('span');
    durationEl.className = 'duration';
    rightCopyEl.appendChild(badgesEl);
    rightCopyEl.appendChild(stateEl);
    rightCopyEl.appendChild(durationEl);

    const unreadEl = document.createElement('span');
    unreadEl.className = 'unread';
    unreadEl.setAttribute('aria-label', '未读');
    unreadEl.hidden = true;
    rightEl.appendChild(rightCopyEl);
    rightEl.appendChild(unreadEl);

    btn.appendChild(statusIcon);
    btn.appendChild(copy);
    btn.appendChild(rightEl);
    wrap.appendChild(btn);

    const rec = { wrap, btn, statusIcon, titleEl, metaEl, badgesEl, inboxBadgeEl, overdueBadgeEl, stateEl, durationEl, unreadEl, iconKey: '', metaSig: '' };
    jumpEntryMap.set(taskId, rec);
    return rec;
  }

  function patchJumpEntry(item) {
    let rec = jumpEntryMap.get(item.taskId);
    if (!rec) {
      rec = createJumpEntry(item.taskId);
    }
    rec.btn.className = 'attention-jump ' + item.status;
    rec.btn.title = item.tooltip || '';
    rec.btn.setAttribute('aria-label', '定位 ' + item.title);
    if (rec.iconKey !== item.iconKey) {
      rec.iconKey = item.iconKey;
      rec.statusIcon.innerHTML = svgHtml(item.iconKey);
    }
    if (rec.titleEl.textContent !== item.title) {
      rec.titleEl.textContent = item.title;
    }
    const metaSig = (item.cardName || '') + '|' + (item.nickname || '') + '|' + (item.cliLabel || '');
    if (rec.metaSig !== metaSig) {
      rec.metaSig = metaSig;
      buildMetaDom(rec.metaEl, item, 'attention');
    }
    const inboxCount = Number(item.inboxUnackedCount || 0);
    const showInbox = inboxCount > 0;
    rec.inboxBadgeEl.hidden = !showInbox;
    if (showInbox) {
      const inboxTxt = '消息 ' + inboxCount;
      rec.inboxBadgeEl.textContent = inboxTxt;
      rec.inboxBadgeEl.title = item.inboxHoverText || inboxTxt;
    }
    const showOverdue = Boolean(item.isOverdue);
    rec.overdueBadgeEl.hidden = !showOverdue;
    rec.badgesEl.hidden = !showInbox && !showOverdue;
    if (showOverdue) {
      rec.overdueBadgeEl.title = item.overrunText ? '超时 ' + item.overrunText : '超时';
    }
    applyS1BadgeToEl(rec.stateEl, item.statusBadge || null, item.statusLabel || '');
    rec.durationEl.textContent = item.etaSummaryText || item.elapsedText || '';
    rec.unreadEl.hidden = !Boolean(item.isUnread);
    return rec.wrap;
  }

  function updateMsgCounter(box) {
    if (!box) return;
    const len = String(box.inputEl.value || '').length;
    box.countEl.textContent = len + ' / 4000';
    box.countEl.className = len > 4000 ? 'msg-count over' : 'msg-count';
  }

  function getOrCreateMsgBox(taskId) {
    let rec = msgBoxMap.get(taskId);
    if (rec) return rec;
    const box = document.createElement('div');
    box.className = 'msg-box';
    box.setAttribute('data-task-id', taskId);

    const errEl = document.createElement('div');
    errEl.className = 'msg-error';
    errEl.hidden = true;

    const inputEl = document.createElement('textarea');
    inputEl.className = 'msg-input';
    inputEl.rows = 2;
    inputEl.placeholder = '给运行中任务发消息（不注入终端按键，最多 4000 字）';
    inputEl.setAttribute('data-task-id', taskId);

    const footEl = document.createElement('div');
    footEl.className = 'msg-foot';

    const countEl = document.createElement('span');
    countEl.className = 'msg-count';
    countEl.textContent = '0 / 4000';

    const btnsEl = document.createElement('div');
    btnsEl.className = 'msg-btns';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'msg-cancel-btn';
    cancelBtn.setAttribute('data-task-id', taskId);
    cancelBtn.textContent = '取消';

    const sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.className = 'msg-send-btn';
    sendBtn.setAttribute('data-task-id', taskId);
    sendBtn.textContent = '发送';

    btnsEl.appendChild(cancelBtn);
    btnsEl.appendChild(sendBtn);
    footEl.appendChild(countEl);
    footEl.appendChild(btnsEl);
    box.appendChild(errEl);
    box.appendChild(inputEl);
    box.appendChild(footEl);

    rec = { el: box, errEl, inputEl, countEl, cancelBtn, sendBtn, submitting: false };
    msgBoxMap.set(taskId, rec);
    return rec;
  }

  function closeMsgBox(taskId, clearDraft) {
    if (openMsgTaskId === taskId) {
      openMsgTaskId = null;
    }
    const rec = msgBoxMap.get(taskId);
    if (!rec) return;
    if (rec.el.parentElement) {
      rec.el.parentElement.removeChild(rec.el);
    }
    if (clearDraft) {
      rec.inputEl.value = '';
      rec.errEl.textContent = '';
      rec.errEl.hidden = true;
      rec.submitting = false;
      rec.sendBtn.disabled = false;
      rec.sendBtn.textContent = '发送';
      updateMsgCounter(rec);
    }
  }

  function openMsgBox(taskId) {
    if (!taskId || !taskCanSendMap.get(taskId)) return;
    if (openMsgTaskId && openMsgTaskId !== taskId) {
      closeMsgBox(openMsgTaskId, true);
    }
    openMsgTaskId = taskId;
    const box = getOrCreateMsgBox(taskId);
    const hasExec = taskHasExecMap.get(taskId) !== false;
    box.inputEl.placeholder = hasExec
      ? '给运行中任务发消息（不注入终端按键，最多 4000 字）'
      : '输入要追问的内容（无执行中轮次，发送前将弹出确认）';
    updateMsgCounter(box);
    const rowEntry = rowMap.get(taskId);
    const nodeKey = rowEntry ? rowEntry.el.getAttribute('data-node-key') : '';
    const nodeRec = nodeKey ? nodeMap.get(nodeKey) : null;
    if (nodeRec) {
      const desired = [nodeRec.lineEl];
      if (nodeRec.roundDrawerEl && !nodeRec.roundDrawerEl.hidden) {
        desired.push(nodeRec.roundDrawerEl);
      }
      desired.push(box.el);
      if (nodeRec.childrenEl && nodeRec.childrenEl.parentElement === nodeRec.el) {
        desired.push(nodeRec.childrenEl);
      }
      reconcileChildOrder(nodeRec.el, desired);
    }
    if (typeof box.inputEl.focus === 'function') {
      box.inputEl.focus({ preventScroll: true });
    }
  }

  function submitMsgBox(taskId) {
    const box = msgBoxMap.get(taskId);
    if (!box || box.submitting) return;
    const text = String(box.inputEl.value || '');
    if (!text.trim()) {
      box.errEl.textContent = '请输入要发送的消息内容';
      box.errEl.hidden = false;
      if (typeof box.inputEl.focus === 'function') {
        box.inputEl.focus({ preventScroll: true });
      }
      return;
    }
    if (text.length > 4000) {
      box.errEl.textContent = '消息长度不能超过 4000 字（当前 ' + text.length + ' 字）';
      box.errEl.hidden = false;
      if (typeof box.inputEl.focus === 'function') {
        box.inputEl.focus({ preventScroll: true });
      }
      return;
    }
    box.errEl.hidden = true;
    box.submitting = true;
    box.sendBtn.disabled = true;
    box.sendBtn.textContent = '发送中…';
    vscode.postMessage({ type: 'sendTaskMessage', taskId, text });
  }

  function hideRowMenu() {
    menuTaskId = null;
    const menu = $('rowContextMenu');
    if (menu) menu.hidden = true;
  }

  function openRowMenuAt(clientX, clientY, taskId) {
    const menu = $('rowContextMenu');
    if (!menu || !taskId) return;
    menuTaskId = taskId;
    const canSend = Boolean(taskCanSendMap.get(taskId));
    const sendItem = menu.querySelector('[data-ctx-action="openMsgBox"]');
    if (sendItem) {
      sendItem.hidden = !canSend;
    }
    menu.hidden = false;
    if (menu.style) {
      const vw = typeof window.innerWidth === 'number' ? window.innerWidth : 414;
      const vh = typeof window.innerHeight === 'number' ? window.innerHeight : 700;
      const mw = menu.offsetWidth || 140;
      const mh = menu.offsetHeight || 68;
      menu.style.left = Math.max(8, Math.min(Number(clientX || 8), vw - mw - 8)) + 'px';
      menu.style.top = Math.max(8, Math.min(Number(clientY || 8), vh - mh - 8)) + 'px';
    }
  }

  function openRowMenuForButton(btnEl, taskId) {
    if (!btnEl || !taskId) return;
    if (typeof btnEl.getBoundingClientRect === 'function') {
      const r = btnEl.getBoundingClientRect();
      openRowMenuAt(r.right - 132, r.bottom + 4, taskId);
    } else {
      openRowMenuAt(16, 16, taskId);
    }
  }

  function getOrCreateNode(nodeKey, toggleAttrVal, taskId) {
    let rec = nodeMap.get(nodeKey);
    if (rec) return rec;
    const el = document.createElement('div');
    el.className = 'node';
    el.setAttribute('data-node', toggleAttrVal);
    el.setAttribute('data-node-key', nodeKey);

    const lineEl = document.createElement('div');
    lineEl.className = 'node-line';

    const toggleEl = document.createElement('button');
    toggleEl.type = 'button';
    toggleEl.className = 'tree-toggle';
    toggleEl.setAttribute('data-toggle', toggleAttrVal);
    toggleEl.setAttribute('data-node-key', nodeKey);
    if (taskId) {
      toggleEl.setAttribute('data-task-id', taskId);
    }
    toggleEl.setAttribute('aria-controls', 'children-' + nodeKey);
    toggleEl.setAttribute('aria-label', '展开或收起子项');
    toggleEl.innerHTML = svgHtml('chevron');

    const spaceEl = document.createElement('span');
    spaceEl.className = 'tree-space';

    const childrenEl = document.createElement('div');
    childrenEl.className = 'children';
    childrenEl.id = 'children-' + nodeKey;

    el.appendChild(lineEl);
    rec = { el, lineEl, toggleEl, spaceEl, childrenEl, kind: 'task', item: null };
    nodeMap.set(nodeKey, rec);
    return rec;
  }

  function reconcileTreeNode(item, seenTaskIds, seenNodeKeys) {
    const nodeKey = item.nodeKey || ('task:' + (item.taskId || ''));
    const toggleVal = item.kind === 'task' && item.taskId ? item.taskId : nodeKey;
    seenNodeKeys.add(nodeKey);
    if (item.kind === 'task' && item.taskId) {
      seenTaskIds.add(item.taskId);
    }

    const rec = getOrCreateNode(nodeKey, toggleVal, item.taskId);
    rec.kind = item.kind;
    rec.item = item;
    if (rec.toggleEl.getAttribute('data-node-key') !== nodeKey) {
      rec.toggleEl.setAttribute('data-node-key', nodeKey);
    }
    if (rec.toggleEl.getAttribute('data-toggle') !== toggleVal) {
      rec.toggleEl.setAttribute('data-toggle', toggleVal);
    }
    if (item.taskId && rec.toggleEl.getAttribute('data-task-id') !== item.taskId) {
      rec.toggleEl.setAttribute('data-task-id', item.taskId);
    }

    let mainEl;
    if (item.kind === 'conversation') {
      mainEl = patchConversationRow(item).el;
    } else if (item.kind === 'finished_summary') {
      mainEl = patchSummaryRow(item).el;
    } else {
      mainEl = patchRow(item, item.section || 'active').el;
    }

    const children = Array.isArray(item.children) ? item.children : [];
    const hasChildren = children.length > 0;
    const usageCls = item.usage
      ? item.usage.hasSubtree
        ? ' has-usage has-rollup'
        : ' has-usage'
      : '';
    const nodeClass = 'node ' + (hasChildren ? 'has-kids' : 'is-leaf') + usageCls;
    if (rec.el.className !== nodeClass) {
      rec.el.className = nodeClass;
    }

    const showMsgBox =
      item.kind === 'task' &&
      Boolean(item.taskId) &&
      openMsgTaskId === item.taskId &&
      Boolean(item.canSendUnified ?? item.canSendMessage);
    const desiredNodeChildren = [rec.lineEl];

    const showRoundDrawer =
      item.kind === 'task' &&
      Boolean(item.roundsExpanded) &&
      Array.isArray(item.rounds) &&
      item.rounds.length > 0;
    if (showRoundDrawer) {
      if (!rec.roundDrawerEl) {
        rec.roundDrawerEl = document.createElement('div');
        rec.roundDrawerEl.className = 'round-history';
      }
      rec.roundDrawerEl.hidden = false;
      rec.roundDrawerEl.setAttribute('data-work-id', item.workId || '');
      const drawerSig = JSON.stringify({
        hi: item.highlightedRoundId || '',
        rounds: item.rounds.map((r) => [
          r.roundId,
          r.statusLabel,
          r.isUnread,
          r.timeRangeText,
          r.usageSummaryText,
          r.nativeParallelHidden,
        ]),
      });
      if (rec.roundDrawerSig !== drawerSig) {
        rec.roundDrawerSig = drawerSig;
        rec.roundDrawerEl.innerHTML = '';
        for (const r of item.rounds) {
          const rRow = document.createElement('div');
          const isHi =
            item.highlightedRoundId &&
            (item.highlightedRoundId === r.roundId ||
              item.highlightedRoundId === r.taskId);
          rRow.className = 'round-row' + (isHi ? ' round-highlighted' : '');
          rRow.setAttribute('data-round-id', r.roundId || '');
          rRow.setAttribute('data-task-id', r.taskId || '');
          const mainSpan = document.createElement('span');
          mainSpan.className = 'round-main';
          const idxSpan = document.createElement('span');
          idxSpan.className = 'round-idx';
          idxSpan.textContent = '第 ' + r.roundIndex + ' 轮';
          const stSpan = document.createElement('span');
          applyS1BadgeToEl(stSpan, makeRoundBadgeSpec(r), r.statusLabel || '');
          mainSpan.appendChild(idxSpan);
          mainSpan.appendChild(stSpan);
          if (r.isUnread) {
            const unEl = document.createElement('span');
            unEl.className = 'round-unread-badge';
            unEl.textContent = '本轮未读';
            mainSpan.appendChild(unEl);
          }
          if (r.nativeParallelHidden) {
            const nhEl = document.createElement('span');
            nhEl.className = 'row-tag-muted';
            nhEl.textContent = '内部并行不可见';
            mainSpan.appendChild(nhEl);
          }
          const tSpan = document.createElement('span');
          tSpan.className = 'round-time';
          tSpan.textContent = r.timeRangeText || '';
          mainSpan.appendChild(tSpan);
          if (r.usageSummaryText) {
            const usEl = document.createElement('span');
            usEl.className = 'round-usage';
            usEl.textContent = r.usageSummaryText;
            mainSpan.appendChild(usEl);
          }
          const resBtn = document.createElement('button');
          resBtn.type = 'button';
          resBtn.className = 'row-mini-btn round-result-btn';
          resBtn.setAttribute('data-action', 'viewRoundResult');
          resBtn.setAttribute('data-round-id', r.roundId || '');
          resBtn.setAttribute('data-task-id', r.taskId || '');
          resBtn.setAttribute('data-work-id', item.workId || '');
          resBtn.textContent = '查看结果';
          rRow.appendChild(mainSpan);
          rRow.appendChild(resBtn);
          rec.roundDrawerEl.appendChild(rRow);
        }
      }
      desiredNodeChildren.push(rec.roundDrawerEl);
    } else if (rec.roundDrawerEl) {
      rec.roundDrawerEl.hidden = true;
    }

    if (showMsgBox) {
      desiredNodeChildren.push(getOrCreateMsgBox(item.taskId).el);
    }

    if (hasChildren) {
      const expanded = Boolean(item.isExpanded);
      if (rec.toggleEl.getAttribute('aria-expanded') !== String(expanded)) {
        rec.toggleEl.setAttribute('aria-expanded', String(expanded));
      }
      reconcileChildOrder(rec.lineEl, [rec.toggleEl, mainEl]);
      if (rec.childrenEl.hidden !== !expanded) {
        rec.childrenEl.hidden = !expanded;
      }
      const childEls = children.map((c) =>
        reconcileTreeNode(c, seenTaskIds, seenNodeKeys)
      );
      reconcileChildOrder(rec.childrenEl, childEls);
      desiredNodeChildren.push(rec.childrenEl);
      reconcileChildOrder(rec.el, desiredNodeChildren);
    } else {
      reconcileChildOrder(rec.lineEl, [rec.spaceEl, mainEl]);
      reconcileChildOrder(rec.el, desiredNodeChildren);
    }
    return rec.el;
  }

  function getOrCreateGroup(groupKey) {
    let rec = groupMap.get(groupKey);
    if (rec) return rec;
    const el = document.createElement('section');
    el.className = 'group';
    el.setAttribute('data-group', groupKey);

    const headEl = document.createElement('div');
    headEl.className = 'group-head';
    const nameEl = document.createElement('span');
    nameEl.className = 'group-name';
    const ruleEl = document.createElement('span');
    ruleEl.className = 'rule';
    const countEl = document.createElement('span');
    countEl.className = 'group-count';
    headEl.appendChild(nameEl);
    headEl.appendChild(ruleEl);
    headEl.appendChild(countEl);

    const treeEl = document.createElement('div');
    treeEl.className = 'tree';

    el.appendChild(headEl);
    el.appendChild(treeEl);
    rec = { el, headEl, nameEl, countEl, treeEl };
    groupMap.set(groupKey, rec);
    return rec;
  }

  function getEmptyStateEl(kind) {
    if (!emptyStateEl) {
      emptyStateEl = document.createElement('div');
    }
    if (emptyStateKind !== kind) {
      emptyStateKind = kind;
      if (kind === 'all-quiet') {
        emptyStateEl.className = 'empty all-quiet';
        emptyStateEl.innerHTML = svgHtml('quiet');
        const labelSpan = document.createElement('span');
        labelSpan.textContent = '从卡片委派任务后，可在这里查看进度';
        emptyStateEl.appendChild(labelSpan);
      } else {
        emptyStateEl.className = 'empty';
        emptyStateEl.textContent = '当前没有运行中的任务';
      }
    }
    return emptyStateEl;
  }

  function getQuietNoticeEl() {
    if (!quietNoticeEl) {
      quietNoticeEl = document.createElement('div');
      quietNoticeEl.className = 'empty';
      quietNoticeEl.id = 'quietNotice';
      quietNoticeEl.textContent = '当前没有运行中的任务';
    }
    return quietNoticeEl;
  }

  function getOrCreateQuotaProviderRow(provKey) {
    let rec = quotaProviderMap.get(provKey);
    if (rec) return rec;
    const rowEl = document.createElement('div');
    rowEl.className = 'qrow qgrid';
    rowEl.setAttribute('data-quota-provider', provKey);
    rec = { el: rowEl, sig: '' };
    quotaProviderMap.set(provKey, rec);
    return rec;
  }

  function makeQuotaCellDom(win) {
    const cell = document.createElement('div');
    if (!win || !win.available || win.usedPercent === null) {
      cell.className = 'qcell na';
      cell.title = '没有此窗口的数据';
      const lbl = document.createElement('span');
      lbl.textContent = '未知';
      const rail = document.createElement('div');
      rail.className = 'qrail';
      cell.appendChild(lbl);
      cell.appendChild(rail);
      return cell;
    }
    cell.className = 'qcell' + (win.isWarn ? ' warn' : '');
    cell.setAttribute('aria-label', win.ariaLabel || '');
    cell.title = win.ariaLabel || '';
    const read = document.createElement('div');
    read.className = 'qread';
    const b = document.createElement('b');
    b.textContent = win.usedPercentText || '';
    const tm = document.createElement('time');
    tm.textContent = win.resetTimeText || '';
    read.appendChild(b);
    read.appendChild(tm);
    const rail = document.createElement('div');
    rail.className = 'qrail';
    const bar = document.createElement('i');
    if (bar.style) bar.style.width = String(win.usedPercent) + '%';
    rail.appendChild(bar);
    cell.appendChild(read);
    cell.appendChild(rail);
    return cell;
  }

  function reconcileQuota(quota) {
    const sec = $('quotaSection');
    const toggle = $('quotaToggle');
    const rowsEl = $('quotaRows');
    const summaryEl = $('quotaSummary');
    if (!sec || !toggle || !rowsEl) return;
    if (!quota) {
      sec.hidden = true;
      return;
    }
    sec.hidden = false;
    currentQuotaCollapsed = Boolean(quota.collapsed);
    toggle.setAttribute('aria-expanded', String(!currentQuotaCollapsed));
    rowsEl.hidden = currentQuotaCollapsed;
    if (summaryEl) {
      summaryEl.textContent = quota.collapsedSummaryText || '展开查看 3 个 CLI';
    }
    const desired = [];
    const seen = new Set();
    for (const prov of (Array.isArray(quota.providers) ? quota.providers : [])) {
      seen.add(prov.provider);
      const rec = getOrCreateQuotaProviderRow(prov.provider);
      const sig = JSON.stringify(prov);
      if (rec.sig !== sig) {
        rec.sig = sig;
        const rowsList = Array.isArray(prov.rows) ? prov.rows : [];
        rec.el.className = 'qrow qgrid' + (rowsList.length > 1 ? ' grouped' : '');
        while (rec.el.firstChild) rec.el.removeChild(rec.el.firstChild);

        const provBox = document.createElement('div');
        provBox.className = 'qprovider' + (prov.stale ? ' stale' : '');
        provBox.setAttribute('data-provider', prov.provider);
        const strong = document.createElement('strong');
        strong.textContent = prov.title || prov.provider;
        const small = document.createElement('small');
        small.textContent = prov.ageText || '';
        provBox.appendChild(strong);
        provBox.appendChild(small);
        rec.el.appendChild(provBox);

        rowsList.forEach((r) => {
          const planEl = document.createElement('div');
          planEl.className = 'qplan';
          if (r.isStaleBadge) {
            const st = document.createElement('span');
            st.className = 'stale-txt';
            st.textContent = r.planSubText || '快照较早';
            planEl.appendChild(st);
            if (r.label && r.label !== '未知') {
              const sm = document.createElement('small');
              sm.textContent = r.label;
              planEl.appendChild(sm);
            }
          } else {
            const st = document.createElement('strong');
            st.textContent = r.label || '';
            planEl.appendChild(st);
            if (r.planSubText) {
              const sm = document.createElement('small');
              sm.textContent = r.planSubText;
              planEl.appendChild(sm);
            }
          }
          rec.el.appendChild(planEl);
          rec.el.appendChild(makeQuotaCellDom(r.fiveHour));
          rec.el.appendChild(makeQuotaCellDom(r.sevenDay));
        });
      }
      desired.push(rec.el);
    }
    reconcileChildOrder(rowsEl, desired);
    for (const [k] of quotaProviderMap.entries()) {
      if (!seen.has(k)) quotaProviderMap.delete(k);
    }
  }

  function timelineEndIconName(visualKind) {
    if (visualKind === 'failed') return 'x';
    if (visualKind === 'cancelled') return 'dash';
    if (visualKind === 'queued') return 'hollow';
    if (visualKind === 'waiting_approval') return 'waiting_approval';
    if (visualKind === 'waiting_user') return 'waiting_user';
    return 'done';
  }

  function getOrCreateTimelineLane(laneKey) {
    let rec = tlLaneMap.get(laneKey);
    if (rec) return rec;
    const laneEl = document.createElement('div');
    laneEl.className = 'tl-lane';
    laneEl.setAttribute('data-lane-key', laneKey);

    const capEl = document.createElement('div');
    capEl.className = 'tl-caption';
    capEl.innerHTML = svgHtml('group');
    const capText = document.createElement('span');
    capEl.appendChild(capText);

    const rowsWrap = document.createElement('div');
    rowsWrap.className = 'tl-lane-rows';

    const svgWrap = document.createElement('div');
    svgWrap.innerHTML = '<svg class="tl-lines" aria-hidden="true"></svg>';
    const linesSvg = svgWrap.firstChild;

    laneEl.appendChild(capEl);
    laneEl.appendChild(rowsWrap);
    laneEl.appendChild(linesSvg);
    rec = { el: laneEl, capText, rowsWrap, linesSvg };
    tlLaneMap.set(laneKey, rec);
    return rec;
  }

  const tlSegTipMap = new Map();
  const mainProfileCache = new Map();
  const heatGradCache = new Map();
  let activeTooltipBtn = null;
  let activeTooltipBucketIdx = null;
  let tlGeomRafId = 0;
  let tlResizeRafId = 0;
  let tlSvgUidSeq = 0;

  const TL_P95_FLOOR_WPM = 10000;

  function resolveCachedHeatProfile(row) {
    let resolvedHeat = (row && row.heatProfile) || null;
    if (resolvedHeat && resolvedHeat.sessionKey) {
      const pKey = resolvedHeat.sessionKey + '|' + currentTimelineWindowHours;
      if (Array.isArray(resolvedHeat.buckets) && resolvedHeat.buckets.length > 0) {
        mainProfileCache.set(pKey, resolvedHeat);
      } else {
        const cached = mainProfileCache.get(pKey);
        if (cached && cached.profileRevision === resolvedHeat.profileRevision) {
          resolvedHeat = cached;
        }
      }
    }
    return resolvedHeat;
  }

  function computeTimelineP95RateClient(timeline) {
    const samples = [];
    if (timeline && Array.isArray(timeline.lanes)) {
      for (let li = 0; li < timeline.lanes.length; li++) {
        const lane = timeline.lanes[li];
        if (!lane || !Array.isArray(lane.rows)) continue;
        for (let ri = 0; ri < lane.rows.length; ri++) {
          const row = lane.rows[ri];
          if (!row) continue;
          const hp = resolveCachedHeatProfile(row);
          if (hp && Array.isArray(hp.buckets) && hp.buckets.length > 0) {
            const stepMin = Math.max(1 / 60, (hp.bucketStepSec || 300) / 60);
            for (let bi = 0; bi < hp.buckets.length; bi++) {
              const b = hp.buckets[bi];
              if (!Array.isArray(b) || b.length < 2) continue;
              const wt = Number(b[1]);
              if (Number.isFinite(wt) && wt > 0) samples.push(wt / stepMin);
            }
          } else if (Array.isArray(row.segments)) {
            for (let si = 0; si < row.segments.length; si++) {
              const seg = row.segments[si];
              if (!seg || seg.visualKind === 'queued') continue;
              const segHp = resolveCachedHeatProfile(seg);
              if (segHp && Array.isArray(segHp.buckets) && segHp.buckets.length > 0) {
                const stepMin = Math.max(1 / 60, (segHp.bucketStepSec || 300) / 60);
                for (let bi = 0; bi < segHp.buckets.length; bi++) {
                  const b = segHp.buckets[bi];
                  if (!Array.isArray(b) || b.length < 2) continue;
                  const wt = Number(b[1]);
                  if (Number.isFinite(wt) && wt > 0) samples.push(wt / stepMin);
                }
              } else {
                const wpm = seg.consumption && seg.consumption.weightedTokensPerMin;
                if (typeof wpm === 'number' && Number.isFinite(wpm) && wpm > 0) {
                  samples.push(wpm);
                }
              }
            }
          }
        }
      }
    }
    if (samples.length === 0) return TL_P95_FLOOR_WPM;
    samples.sort((a, b) => a - b);
    const pos = 0.95 * (samples.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    const p95 = lo === hi ? samples[lo] : samples[lo] + (samples[hi] - samples[lo]) * (pos - lo);
    return Math.max(TL_P95_FLOOR_WPM, p95);
  }

  const TL_P95_FLOOR_QUOTA = 0.5;

  function convertBucketToQuotaPctPerHourClient(wt, usd, stepSec, hp) {
    if (!hp || !Number.isFinite(wt) || wt < 0) return null;
    if (wt === 0) return 0;
    const hours = Math.max(1 / 3600, (stepSec || 300) / 3600);
    if (
      hp.quotaCalibrationUnit === 'usd' &&
      typeof usd === 'number' && Number.isFinite(usd) && usd > 0 &&
      typeof hp.quotaKPerUnit === 'number' && Number.isFinite(hp.quotaKPerUnit) && hp.quotaKPerUnit > 0
    ) {
      return (usd / hours) * hp.quotaKPerUnit;
    }
    if (typeof hp.quotaPctPer1mWt === 'number' && Number.isFinite(hp.quotaPctPer1mWt) && hp.quotaPctPer1mWt > 0) {
      return (wt / hours / 1000000) * hp.quotaPctPer1mWt;
    }
    return null;
  }

  function computeTimelineP95QuotaRateClient(timeline) {
    const samples = [];
    if (timeline && Array.isArray(timeline.lanes)) {
      for (let li = 0; li < timeline.lanes.length; li++) {
        const lane = timeline.lanes[li];
        if (!lane || !Array.isArray(lane.rows)) continue;
        for (let ri = 0; ri < lane.rows.length; ri++) {
          const row = lane.rows[ri];
          if (!row) continue;
          const hp = resolveCachedHeatProfile(row);
          if (hp && Array.isArray(hp.buckets) && hp.buckets.length > 0) {
            const stepSec = Math.max(1, hp.bucketStepSec || 300);
            for (let bi = 0; bi < hp.buckets.length; bi++) {
              const b = hp.buckets[bi];
              if (!Array.isArray(b) || b.length < 2) continue;
              const qph = convertBucketToQuotaPctPerHourClient(
                Number(b[1]),
                typeof b[2] === 'number' ? b[2] : null,
                stepSec,
                hp
              );
              if (typeof qph === 'number' && Number.isFinite(qph) && qph > 0) samples.push(qph);
            }
          } else if (Array.isArray(row.segments)) {
            for (let si = 0; si < row.segments.length; si++) {
              const seg = row.segments[si];
              if (!seg || seg.visualKind === 'queued') continue;
              const segHp = resolveCachedHeatProfile(seg);
              if (segHp && Array.isArray(segHp.buckets) && segHp.buckets.length > 0) {
                const stepSec = Math.max(1, segHp.bucketStepSec || 300);
                for (let bi = 0; bi < segHp.buckets.length; bi++) {
                  const b = segHp.buckets[bi];
                  if (!Array.isArray(b) || b.length < 2) continue;
                  const qph = convertBucketToQuotaPctPerHourClient(
                    Number(b[1]),
                    typeof b[2] === 'number' ? b[2] : null,
                    stepSec,
                    segHp
                  );
                  if (typeof qph === 'number' && Number.isFinite(qph) && qph > 0) samples.push(qph);
                }
              } else {
                const qph = seg.consumption && seg.consumption.quotaPctPerHour;
                if (typeof qph === 'number' && Number.isFinite(qph) && qph > 0) samples.push(qph);
              }
            }
          }
        }
      }
    }
    if (samples.length === 0) return TL_P95_FLOOR_QUOTA;
    samples.sort((a, b) => a - b);
    const pos = 0.95 * (samples.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    const p95 = lo === hi ? samples[lo] : samples[lo] + (samples[hi] - samples[lo]) * (pos - lo);
    return Math.max(TL_P95_FLOOR_QUOTA, p95);
  }

  function formatP95QuotaClient(pctPerHr) {
    const val = typeof pctPerHr === 'number' && Number.isFinite(pctPerHr) && pctPerHr > 0 ? pctPerHr : TL_P95_FLOOR_QUOTA;
    return (val >= 10 ? val.toFixed(1) : val.toFixed(2)) + '%/h';
  }

  function quotaRateToHeatLevelClient(qph, p95Quota) {
    if (typeof qph !== 'number' || !Number.isFinite(qph) || qph <= 0) return null;
    const denom = Math.max(TL_P95_FLOOR_QUOTA, Number.isFinite(p95Quota) && p95Quota > 0 ? p95Quota : TL_P95_FLOOR_QUOTA);
    const s = Math.sqrt(qph / denom);
    if (s < 0.28) return 1;
    if (s < 0.52) return 2;
    if (s < 0.76) return 3;
    if (s < 1.0) return 4;
    return 5;
  }

  function mapRateSqrtClient(rateVal, p95Val, baseH, maxExtra, minH, floorVal) {
    const safeFloor = Number.isFinite(floorVal) && floorVal > 0 ? floorVal : TL_P95_FLOOR_WPM;
    const denom = Math.max(safeFloor, Number.isFinite(p95Val) && p95Val > 0 ? p95Val : safeFloor);
    const ratio = typeof rateVal === 'number' && Number.isFinite(rateVal) && rateVal > 0 ? rateVal / denom : 0;
    const s = Math.sqrt(ratio);
    if (s <= 1.0) {
      return { ratio, h: Math.max(minH || 2.0, s * baseH), isOver: false };
    }
    const extra = maxExtra * Math.tanh((s - 1.0) * 1.15);
    return { ratio, h: baseH + extra, isOver: true };
  }

  function formatP95RateClient(wpm) {
    const val = typeof wpm === 'number' && Number.isFinite(wpm) && wpm > 0 ? wpm : TL_P95_FLOOR_WPM;
    if (val >= 1000000) {
      const m = val / 1000000;
      return (m >= 10 ? m.toFixed(1) : m.toFixed(2)).replace(/\\.00$/, '').replace(/(\\.\\d)0$/, '$1') + 'M/min';
    }
    if (val >= 1000) return Math.round(val / 1000) + 'k/min';
    return Math.round(val) + '/min';
  }

  function formatLocalHHMMClient(ms) {
    const d = new Date(ms);
    if (!Number.isFinite(d.getTime())) return '--:--';
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function buildSmoothWavePathClient(points, yBase) {
    if (!points || points.length === 0) return { topD: '', areaD: '' };
    if (points.length === 1) {
      const p = points[0];
      return {
        topD: 'M ' + p.x.toFixed(2) + ' ' + p.y.toFixed(2),
        areaD: 'M ' + p.x.toFixed(2) + ' ' + yBase.toFixed(2) + ' L ' + p.x.toFixed(2) + ' ' + p.y.toFixed(2) + ' Z'
      };
    }
    const n = points.length;
    const dx = [];
    const dy = [];
    const m = [];
    for (let i = 0; i < n - 1; i++) {
      dx.push(points[i + 1].x - points[i].x);
      dy.push(points[i + 1].y - points[i].y);
      m.push(dx[i] > 1e-6 ? dy[i] / dx[i] : 0);
    }
    const t = new Array(n).fill(0);
    t[0] = m[0];
    t[n - 1] = m[n - 2];
    for (let i = 1; i < n - 1; i++) {
      if (m[i - 1] * m[i] <= 0) {
        t[i] = 0;
      } else {
        const w1 = 2 * dx[i] + dx[i - 1];
        const w2 = dx[i] + 2 * dx[i - 1];
        t[i] = (w1 + w2) / (w1 / m[i - 1] + w2 / m[i]);
      }
    }
    for (let i = 0; i < n - 1; i++) {
      if (Math.abs(m[i]) < 1e-6) {
        t[i] = 0;
        t[i + 1] = 0;
      } else {
        const a = t[i] / m[i];
        const b = t[i + 1] / m[i];
        const s = a * a + b * b;
        if (s > 9) {
          const k = 3 / Math.sqrt(s);
          t[i] = k * a * m[i];
          t[i + 1] = k * b * m[i];
        }
      }
    }
    let topD = 'M ' + points[0].x.toFixed(2) + ' ' + points[0].y.toFixed(2);
    for (let i = 0; i < n - 1; i++) {
      const p0 = points[i];
      const p1 = points[i + 1];
      const h = dx[i] / 3;
      const c1x = p0.x + h;
      const c1y = p0.y + t[i] * h;
      const c2x = p1.x - h;
      const c2y = p1.y - t[i + 1] * h;
      topD += ' C ' + c1x.toFixed(2) + ' ' + c1y.toFixed(2) + ', ' + c2x.toFixed(2) + ' ' + c2y.toFixed(2) + ', ' + p1.x.toFixed(2) + ' ' + p1.y.toFixed(2);
    }
    const areaD = topD + ' L ' + points[n - 1].x.toFixed(2) + ' ' + yBase.toFixed(2) + ' L ' + points[0].x.toFixed(2) + ' ' + yBase.toFixed(2) + ' Z';
    return { topD, areaD };
  }

  function buildTopRoundedBarPathClient(x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h);
    return (
      'M ' + x.toFixed(1) + ' ' + (y + h).toFixed(1) +
      ' L ' + x.toFixed(1) + ' ' + (y + rr).toFixed(1) +
      ' Q ' + x.toFixed(1) + ' ' + y.toFixed(1) + ' ' + (x + rr).toFixed(1) + ' ' + y.toFixed(1) +
      ' L ' + (x + w - rr).toFixed(1) + ' ' + y.toFixed(1) +
      ' Q ' + (x + w).toFixed(1) + ' ' + y.toFixed(1) + ' ' + (x + w).toFixed(1) + ' ' + (y + rr).toFixed(1) +
      ' L ' + (x + w).toFixed(1) + ' ' + (y + h).toFixed(1) + ' Z'
    );
  }

  function renderGraphicEndBadgeClient(cx, yMid, seg, isConvRow) {
    const unreadCircle = seg.isUnread
      ? '<circle cx="' + (cx + 4.4).toFixed(1) + '" cy="' + (yMid - 4.4).toFixed(1) + '" r="3.1" fill="var(--blue)" stroke="var(--paper)" stroke-width="1.5"/>'
      : '';
    if (isConvRow) {
      if (seg.visualKind === 'running') {
        return '<circle cx="' + cx.toFixed(1) + '" cy="' + yMid.toFixed(1) + '" r="4.6" fill="var(--paper)" stroke="var(--c)" stroke-width="1.35"/><circle cx="' + cx.toFixed(1) + '" cy="' + yMid.toFixed(1) + '" r="2.3" fill="var(--c)"/>';
      }
      return '';
    }
    if (seg.visualKind === 'running') {
      if (seg.suspectedStall) {
        return '<rect x="' + (cx - 6.5).toFixed(1) + '" y="' + (yMid - 6.5).toFixed(1) + '" width="13" height="13" rx="3.5" fill="color-mix(in srgb,var(--red) 16%,var(--paper))" stroke="var(--red)" stroke-width="1.4"/><path d="M ' + (cx - 2).toFixed(1) + ' ' + (yMid - 3.1).toFixed(1) + ' V ' + (yMid + 3.1).toFixed(1) + ' M ' + (cx + 2).toFixed(1) + ' ' + (yMid - 3.1).toFixed(1) + ' V ' + (yMid + 3.1).toFixed(1) + '" fill="none" stroke="var(--red)" stroke-width="1.8" stroke-linecap="round"/>' + unreadCircle;
      }
      const dotCol = seg.isOverdue ? 'var(--amber)' : 'var(--c)';
      return '<circle cx="' + cx.toFixed(1) + '" cy="' + yMid.toFixed(1) + '" r="4.6" fill="var(--paper)" stroke="' + dotCol + '" stroke-width="1.35"/><circle cx="' + cx.toFixed(1) + '" cy="' + yMid.toFixed(1) + '" r="2.3" fill="' + dotCol + '"/>' + unreadCircle;
    }
    if (seg.visualKind === 'queued') {
      return '<circle cx="' + cx.toFixed(1) + '" cy="' + yMid.toFixed(1) + '" r="5.5" fill="var(--paper)" stroke="var(--c)" stroke-width="1.3" stroke-dasharray="2.4 1.8"/><circle cx="' + cx.toFixed(1) + '" cy="' + yMid.toFixed(1) + '" r="2.1" fill="none" stroke="var(--c)" stroke-width="1.2"/>' + unreadCircle;
    }
    let strokeCol = 'var(--c)';
    let badgeFill = 'color-mix(in srgb,var(--c) 20%,var(--paper))';
    let glyph = '';
    if (seg.visualKind === 'failed') {
      strokeCol = 'var(--red)';
      badgeFill = 'color-mix(in srgb,var(--red) 16%,var(--paper))';
      glyph = '<path d="M ' + (cx - 2.3).toFixed(1) + ' ' + (yMid - 2.3).toFixed(1) + ' L ' + (cx + 2.3).toFixed(1) + ' ' + (yMid + 2.3).toFixed(1) + ' M ' + (cx + 2.3).toFixed(1) + ' ' + (yMid - 2.3).toFixed(1) + ' L ' + (cx - 2.3).toFixed(1) + ' ' + (yMid + 2.3).toFixed(1) + '" fill="none" stroke="var(--red)" stroke-width="1.6" stroke-linecap="round"/>';
    } else if (seg.visualKind === 'cancelled') {
      glyph = '<path d="M ' + (cx - 2.6).toFixed(1) + ' ' + yMid.toFixed(1) + ' L ' + (cx + 2.6).toFixed(1) + ' ' + yMid.toFixed(1) + '" fill="none" stroke="var(--c)" stroke-width="1.65" stroke-linecap="round"/>';
    } else if (seg.visualKind === 'waiting_approval') {
      strokeCol = 'var(--amber)';
      badgeFill = 'color-mix(in srgb,var(--amber) 18%,var(--paper))';
      glyph = '<path d="M ' + cx.toFixed(1) + ' ' + (yMid - 2.9).toFixed(1) + ' V ' + (yMid + 0.5).toFixed(1) + '" fill="none" stroke="var(--amber)" stroke-width="1.7" stroke-linecap="round"/><circle cx="' + cx.toFixed(1) + '" cy="' + (yMid + 2.6).toFixed(1) + '" r="0.95" fill="var(--amber)"/>';
    } else if (seg.visualKind === 'waiting_user') {
      strokeCol = 'var(--blue)';
      badgeFill = 'color-mix(in srgb,var(--blue) 18%,var(--paper))';
      glyph = '<circle cx="' + (cx - 2.4).toFixed(1) + '" cy="' + yMid.toFixed(1) + '" r="0.95" fill="var(--blue)"/><circle cx="' + cx.toFixed(1) + '" cy="' + yMid.toFixed(1) + '" r="0.95" fill="var(--blue)"/><circle cx="' + (cx + 2.4).toFixed(1) + '" cy="' + yMid.toFixed(1) + '" r="0.95" fill="var(--blue)"/>';
    } else {
      glyph = '<path d="M ' + (cx - 2.6).toFixed(1) + ' ' + (yMid + 0.2).toFixed(1) + ' L ' + (cx - 0.6).toFixed(1) + ' ' + (yMid + 2.2).toFixed(1) + ' L ' + (cx + 2.9).toFixed(1) + ' ' + (yMid - 2.1).toFixed(1) + '" fill="none" stroke="var(--c)" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>';
    }
    return '<circle cx="' + cx.toFixed(1) + '" cy="' + yMid.toFixed(1) + '" r="6.2" fill="' + badgeFill + '" stroke="' + strokeCol + '" stroke-width="1.35"/>' + glyph + unreadCircle;
  }

  const TL_SHORT_SEG_WIDTH_PX = ${TIMELINE_SHORT_SEGMENT_WIDTH_PX};
  const TL_STYLE_LABELS = {
    color: '颜色深浅',
    waveform: '对称声波',
    wave: '平滑面积波',
    bars: '圆头微柱'
  };

  function isShortSegmentClient(renderedWidthPx, isEndpoint) {
    if (isEndpoint) return true;
    if (typeof renderedWidthPx !== 'number' || !Number.isFinite(renderedWidthPx)) return true;
    return renderedWidthPx < TL_SHORT_SEG_WIDTH_PX;
  }

  function computeShortBadgeRateFillClient(rateVal, p95Val, floorVal) {
    if (typeof rateVal !== 'number' || !Number.isFinite(rateVal) || rateVal < 0) {
      return { kind: 'unknown', fillFrac: 0, isOver: false };
    }
    if (rateVal === 0) {
      return { kind: 'zero', fillFrac: 0, isOver: false };
    }
    const safeFloor = Number.isFinite(floorVal) && floorVal > 0 ? floorVal : TL_P95_FLOOR_WPM;
    const denom = Math.max(safeFloor, Number.isFinite(p95Val) && p95Val > 0 ? p95Val : safeFloor);
    const s = Math.sqrt(rateVal / denom);
    return { kind: 'rate', fillFrac: Math.min(1.0, s), isOver: s > 1.0 };
  }

  function resolveSegmentEffectiveRateWpmClient(seg, hp) {
    if (hp && Array.isArray(hp.buckets) && hp.buckets.length > 0) {
      const stepSec = Math.max(1, hp.bucketStepSec || 300);
      const stepMs = stepSec * 1000;
      const stepMin = stepSec / 60;
      const cStartMs = seg.clippedStartMs || 0;
      const cEndMs = Math.max(cStartMs + 1, seg.clippedEndMs || (cStartMs + stepMs));
      let maxWpm = null;
      for (let i = 0; i < hp.buckets.length; i++) {
        const b = hp.buckets[i];
        if (!Array.isArray(b) || b.length < 2) continue;
        const bStart = Number(b[0]) * 1000;
        const bEnd = bStart + stepMs;
        if (Math.min(cEndMs, bEnd) <= Math.max(cStartMs, bStart)) continue;
        const wt = Number(b[1]);
        if (Number.isFinite(wt) && wt >= 0) {
          const wpm = wt / stepMin;
          if (maxWpm === null || wpm > maxWpm) maxWpm = wpm;
        }
      }
      if (maxWpm !== null) return maxWpm;
    }
    const avgWpm = seg && seg.consumption ? seg.consumption.weightedTokensPerMin : null;
    if (typeof avgWpm === 'number' && Number.isFinite(avgWpm) && avgWpm >= 0) return avgWpm;
    return null;
  }

  function renderShortCompletedBadgeClient(cx, yMid, uid, rateVal, p95Val, isUnread, floorVal) {
    const fillInfo = computeShortBadgeRateFillClient(rateVal, p95Val, floorVal);
    const peakBright = 'color-mix(in srgb,var(--c) 44%,var(--tl-peak-target))';
    const peakGlow = 'color-mix(in srgb,var(--c) 32%,var(--tl-peak-target))';
    const rOuter = 6.2;
    const rInner = 5.55;
    const innerDia = rInner * 2;
    const innerBot = yMid + rInner;
    const checkPath =
      'M ' + (cx - 2.6).toFixed(1) + ' ' + (yMid + 0.2).toFixed(1) +
      ' L ' + (cx - 0.6).toFixed(1) + ' ' + (yMid + 2.2).toFixed(1) +
      ' L ' + (cx + 2.9).toFixed(1) + ' ' + (yMid - 2.1).toFixed(1);
    const unreadCircle = isUnread
      ? '<circle cx="' + (cx + 4.4).toFixed(1) + '" cy="' + (yMid - 4.4).toFixed(1) + '" r="3.1" fill="var(--blue)" stroke="var(--paper)" stroke-width="1.5"/>'
      : '';

    if (fillInfo.kind === 'unknown') {
      return (
        '<g class="tl-end-badge tl-short-rate-badge" data-badge-rate="unknown" data-fill-frac="0">' +
        '<circle cx="' + cx.toFixed(1) + '" cy="' + yMid.toFixed(1) + '" r="' + rOuter + '" fill="var(--paper)" stroke="var(--c)" stroke-width="1.35" stroke-dasharray="2.4 1.7"/>' +
        '<path class="tl-end-check" d="' + checkPath + '" fill="none" stroke="var(--c)" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>' +
        unreadCircle + '</g>'
      );
    }

    if (fillInfo.kind === 'zero') {
      return (
        '<g class="tl-end-badge tl-short-rate-badge" data-badge-rate="zero" data-fill-frac="0">' +
        '<circle cx="' + cx.toFixed(1) + '" cy="' + yMid.toFixed(1) + '" r="' + rOuter + '" fill="var(--paper)" stroke="var(--c)" stroke-width="1.35"/>' +
        '<line class="tl-end-zero-floor" x1="' + (cx - 2.6).toFixed(1) + '" y1="' + (yMid + 4.1).toFixed(1) + '" x2="' + (cx + 2.6).toFixed(1) + '" y2="' + (yMid + 4.1).toFixed(1) + '" stroke="var(--c)" stroke-opacity="0.58" stroke-width="1.05" stroke-linecap="round"/>' +
        '<path class="tl-end-check" d="' + checkPath + '" fill="none" stroke="var(--c)" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>' +
        unreadCircle + '</g>'
      );
    }

    const clipId = uid + '_shortbadge';
    const fillH = fillInfo.isOver
      ? innerDia
      : Math.max(1.4, Math.min(innerDia, fillInfo.fillFrac * innerDia));
    const fillY = innerBot - fillH;

    if (fillInfo.isOver) {
      return (
        '<g class="tl-end-badge tl-short-rate-badge is-overcap" data-badge-rate="overcap" data-fill-frac="1">' +
        '<clipPath id="' + clipId + '"><circle cx="' + cx.toFixed(1) + '" cy="' + yMid.toFixed(1) + '" r="' + rInner.toFixed(2) + '"/></clipPath>' +
        '<circle class="tl-end-overcap-ring" cx="' + cx.toFixed(1) + '" cy="' + yMid.toFixed(1) + '" r="7.6" fill="' + peakGlow + '" fill-opacity="0.34" stroke="' + peakBright + '" stroke-width="1.1"/>' +
        '<circle cx="' + cx.toFixed(1) + '" cy="' + yMid.toFixed(1) + '" r="' + rOuter + '" fill="var(--paper)" stroke="' + peakBright + '" stroke-width="1.45"/>' +
        '<g clip-path="url(#' + clipId + ')">' +
        '<rect class="tl-end-rate-fill" x="' + (cx - rOuter).toFixed(1) + '" y="' + (yMid - rOuter).toFixed(1) + '" width="' + (rOuter * 2).toFixed(1) + '" height="' + (rOuter * 2).toFixed(1) + '" fill="url(#' + uid + '_peakgrad)"/>' +
        '</g>' +
        '<path class="tl-end-check-halo" d="' + checkPath + '" fill="none" stroke="var(--paper)" stroke-opacity="0.9" stroke-width="3.1" stroke-linecap="round" stroke-linejoin="round"/>' +
        '<path class="tl-end-check" d="' + checkPath + '" fill="none" stroke="var(--fg)" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>' +
        unreadCircle + '</g>'
      );
    }

    const meniscus = fillInfo.fillFrac < 0.98
      ? '<line class="tl-end-rate-level" x1="' + (cx - rOuter).toFixed(1) + '" y1="' + fillY.toFixed(1) + '" x2="' + (cx + rOuter).toFixed(1) + '" y2="' + fillY.toFixed(1) + '" stroke="var(--c)" stroke-opacity="0.88" stroke-width="0.95"/>'
      : '';
    return (
      '<g class="tl-end-badge tl-short-rate-badge" data-badge-rate="rate" data-fill-frac="' + fillInfo.fillFrac.toFixed(4) + '">' +
      '<clipPath id="' + clipId + '"><circle cx="' + cx.toFixed(1) + '" cy="' + yMid.toFixed(1) + '" r="' + rInner.toFixed(2) + '"/></clipPath>' +
      '<circle cx="' + cx.toFixed(1) + '" cy="' + yMid.toFixed(1) + '" r="' + rOuter + '" fill="var(--paper)" stroke="var(--c)" stroke-width="1.35"/>' +
      '<g clip-path="url(#' + clipId + ')">' +
      '<rect class="tl-end-rate-fill" x="' + (cx - rOuter).toFixed(1) + '" y="' + fillY.toFixed(1) + '" width="' + (rOuter * 2).toFixed(1) + '" height="' + fillH.toFixed(1) + '" fill="color-mix(in srgb,var(--c) 46%,var(--paper))"/>' +
      meniscus +
      '</g>' +
      '<path class="tl-end-check-halo" d="' + checkPath + '" fill="none" stroke="var(--paper)" stroke-opacity="0.86" stroke-width="3.0" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<path class="tl-end-check" d="' + checkPath + '" fill="none" stroke="var(--c)" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>' +
      unreadCircle + '</g>'
    );
  }

  function renderSegmentGraphicSvgClient(style, seg, isConvRow, hp, p95Wpm, rawSpanW, renderedWidthPx, unit, p95Quota) {
    const H = 28;
    const yMid = 14.0;
    const badgeY = style === 'waveform' ? 14.0 : 16.5;
    const effUnit = normalizeTimelineUnit(unit);
    const hasBucketsPre = Boolean(hp && Array.isArray(hp.buckets) && hp.buckets.length > 0);
    const canUseQuota =
      effUnit === 'quota_pct_hr' &&
      (hasBucketsPre
        ? Boolean(
            (typeof hp.quotaPctPer1mWt === 'number' && hp.quotaPctPer1mWt > 0) ||
            (hp.quotaCalibrationUnit === 'usd' && typeof hp.quotaKPerUnit === 'number' && hp.quotaKPerUnit > 0)
          )
        : Boolean(
            seg.consumption &&
            typeof seg.consumption.quotaPctPerHour === 'number' &&
            Number.isFinite(seg.consumption.quotaPctPerHour) &&
            seg.consumption.quotaPctPerHour > 0
          ));
    const effP95 = canUseQuota ? (Number.isFinite(p95Quota) && p95Quota > 0 ? p95Quota : TL_P95_FLOOR_QUOTA) : p95Wpm;
    const effFloor = canUseQuota ? TL_P95_FLOOR_QUOTA : TL_P95_FLOOR_WPM;
    function resolveShortRateValClient() {
      if (canUseQuota) {
        if (hasBucketsPre && hp) {
          const stepSec = Math.max(1, hp.bucketStepSec || 300);
          const stepMs = stepSec * 1000;
          const cStart = seg.clippedStartMs || 0;
          const cEnd = Math.max(cStart + 1, seg.clippedEndMs || (cStart + stepMs));
          let maxQ = null;
          for (let i = 0; i < hp.buckets.length; i++) {
            const b = hp.buckets[i];
            if (!Array.isArray(b) || b.length < 2) continue;
            const bStart = Number(b[0]) * 1000;
            if (Math.min(cEnd, bStart + stepMs) <= Math.max(cStart, bStart)) continue;
            const q = convertBucketToQuotaPctPerHourClient(
              Number(b[1]) || 0,
              typeof b[2] === 'number' ? b[2] : null,
              stepSec,
              hp
            );
            if (q !== null && (maxQ === null || q > maxQ)) maxQ = q;
          }
          if (maxQ !== null) return maxQ;
        }
        return seg.consumption && typeof seg.consumption.quotaPctPerHour === 'number' ? seg.consumption.quotaPctPerHour : null;
      }
      return resolveSegmentEffectiveRateWpmClient(seg, hp);
    }
    const uid = 'tlsvg_' + (++tlSvgUidSeq);
    const peakBright = 'color-mix(in srgb,var(--c) 44%,var(--tl-peak-target))';
    const peakGlow = 'color-mix(in srgb,var(--c) 32%,var(--tl-peak-target))';
    const capTint = 'color-mix(in srgb,var(--c) var(--tl-cap-tint-pct),var(--paper))';
    function renderOverdueOverlayClient(x, y, w, h, rLeft, rRight, insetVal) {
      const ins = typeof insetVal === 'number' ? insetVal : 0.6;
      const pad = Math.min(ins, Math.max(0, w / 4), Math.max(0, h / 4));
      const ix = x + pad;
      const iy = y + pad;
      const iw = Math.max(1.2, w - pad * 2);
      const ih = Math.max(1.2, h - pad * 2);
      const rl = Math.max(0, Math.min(Math.max(0, rLeft - pad), iw / 2, ih / 2));
      const rr = Math.max(0, Math.min(Math.max(0, rRight - pad), iw / 2, ih / 2));
      const x2 = ix + iw;
      const y2 = iy + ih;
      const d =
        'M ' + (ix + rl).toFixed(1) + ' ' + iy.toFixed(1) +
        ' L ' + (x2 - rr).toFixed(1) + ' ' + iy.toFixed(1) +
        (rr > 0 ? ' Q ' + x2.toFixed(1) + ' ' + iy.toFixed(1) + ' ' + x2.toFixed(1) + ' ' + (iy + rr).toFixed(1) : '') +
        ' L ' + x2.toFixed(1) + ' ' + (y2 - rr).toFixed(1) +
        (rr > 0 ? ' Q ' + x2.toFixed(1) + ' ' + y2.toFixed(1) + ' ' + (x2 - rr).toFixed(1) + ' ' + y2.toFixed(1) : '') +
        ' L ' + (ix + rl).toFixed(1) + ' ' + y2.toFixed(1) +
        (rl > 0 ? ' Q ' + ix.toFixed(1) + ' ' + y2.toFixed(1) + ' ' + ix.toFixed(1) + ' ' + (y2 - rl).toFixed(1) : '') +
        ' L ' + ix.toFixed(1) + ' ' + (iy + rl).toFixed(1) +
        (rl > 0 ? ' Q ' + ix.toFixed(1) + ' ' + iy.toFixed(1) + ' ' + (ix + rl).toFixed(1) + ' ' + iy.toFixed(1) : '') +
        ' Z';
      return '<path class="tl-bar-overdue" d="' + d + '" fill="url(#' + uid + '_overdue_hatch)" stroke="var(--amber)" stroke-width="1.2" pointer-events="none"/>';
    }
    const defs =
      '<defs>' +
      '<pattern id="' + uid + '_hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(40)"><line x1="0" y1="0" x2="0" y2="6" stroke="var(--c)" stroke-opacity="0.34" stroke-width="1.7"/></pattern>' +
      '<pattern id="' + uid + '_overdue_hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)"><line x1="0" y1="0" x2="0" y2="6" stroke="var(--amber)" stroke-opacity="0.82" stroke-width="1.8"/></pattern>' +
      '<linearGradient id="' + uid + '_grad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" style="stop-color:var(--c);stop-opacity:0.92"/><stop offset="100%" style="stop-color:var(--c);stop-opacity:0.36"/></linearGradient>' +
      '<linearGradient id="' + uid + '_peakgrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" style="stop-color:' + peakBright + ';stop-opacity:1"/><stop offset="38%" style="stop-color:var(--c);stop-opacity:0.96"/><stop offset="100%" style="stop-color:var(--c);stop-opacity:0.48"/></linearGradient>' +
      '</defs>';

    const effRenderedW = typeof renderedWidthPx === 'number' && Number.isFinite(renderedWidthPx)
      ? renderedWidthPx
      : (seg.isEndpoint ? 0 : (Number(rawSpanW) || 0));
    const useShortCompletedBadge =
      !isConvRow &&
      seg.visualKind === 'completed' &&
      isShortSegmentClient(effRenderedW, Boolean(seg.isEndpoint));

    if (seg.isEndpoint) {
      const ovRing = seg.isOverdue
        ? '<circle class="tl-bar-overdue is-endpoint" cx="10" cy="' + badgeY.toFixed(1) + '" r="8" fill="url(#' + uid + '_overdue_hatch)" stroke="var(--amber)" stroke-width="1.2"/>'
        : '';
      const badgeSvg = useShortCompletedBadge
        ? renderShortCompletedBadgeClient(10, badgeY, uid, resolveShortRateValClient(), effP95, Boolean(seg.isUnread), effFloor)
        : renderGraphicEndBadgeClient(10, badgeY, seg, isConvRow);
      return '<svg class="tl-seg-svg' + (useShortCompletedBadge ? ' is-short-badge-rate' : '') + '"' + (useShortCompletedBadge ? ' data-short-badge="1"' : '') + ' width="20" height="' + H + '" viewBox="0 0 20 ' + H + '" overflow="visible" aria-hidden="true">' + defs + ovRing + badgeSvg + '</svg>';
    }

    const spanW = Math.max(8, Number(rawSpanW) || 8);
    const clippedMark = seg.clippedLeft
      ? '<path d="M 3.5 ' + (badgeY - 5).toFixed(1) + ' L 1.5 ' + (badgeY + 5).toFixed(1) + ' M 6.5 ' + (badgeY - 5).toFixed(1) + ' L 4.5 ' + (badgeY + 5).toFixed(1) + '" stroke="var(--paper)" stroke-width="1.1" opacity="0.88" pointer-events="none"/>'
      : '';

    if (useShortCompletedBadge) {
      const rateWpm = resolveShortRateValClient();
      const stemW = Math.max(0, spanW - 6.0);
      const stemY = badgeY - 1.5;
      const stemSvg = stemW > 0.5
        ? '<rect class="tl-short-stem" x="0" y="' + stemY.toFixed(1) + '" width="' + stemW.toFixed(1) + '" height="3" rx="1.5" fill="var(--c)" fill-opacity="0.32"/>'
        : '';
      const ovStartShort = Math.max(0, Math.min(1, typeof seg.overdueStartFrac === 'number' ? seg.overdueStartFrac : 0));
      const ovXShort = ovStartShort * spanW;
      const ovWShort = Math.max(2, spanW - ovXShort);
      const ovShortSvg = seg.isOverdue
        ? renderOverdueOverlayClient(ovXShort, badgeY - 3.5, ovWShort, 7, ovStartShort <= 0.001 ? 3.5 : 0, 3.5, 0.5)
        : '';
      const shortBadge = renderShortCompletedBadgeClient(spanW, badgeY, uid, rateWpm, effP95, Boolean(seg.isUnread), effFloor);
      return '<svg class="tl-seg-svg is-short-badge-rate" data-short-badge="1" width="' + spanW.toFixed(1) + '" height="' + H + '" viewBox="0 0 ' + spanW.toFixed(1) + ' ' + H + '" overflow="visible" aria-hidden="true">' + defs + stemSvg + ovShortSvg + clippedMark + shortBadge + '</svg>';
    }

    const endBadge = renderGraphicEndBadgeClient(spanW, badgeY, seg, isConvRow);

    if (seg.visualKind === 'queued') {
      const capH = 12;
      const capY = badgeY - capH / 2;
      return '<svg class="tl-seg-svg" width="' + spanW.toFixed(1) + '" height="' + H + '" viewBox="0 0 ' + spanW.toFixed(1) + ' ' + H + '" overflow="visible" aria-hidden="true">' + defs + '<rect x="0" y="' + capY.toFixed(1) + '" width="' + spanW.toFixed(1) + '" height="' + capH + '" rx="4.8" fill="url(#' + uid + '_hatch)" stroke="var(--c)" stroke-opacity="0.72" stroke-width="1.1" stroke-dasharray="3.5 2.5"/>' + clippedMark + endBadge + '</svg>';
    }

    const ovStart = Math.max(0, Math.min(1, typeof seg.overdueStartFrac === 'number' ? seg.overdueStartFrac : 0));
    const ovX = ovStart * spanW;
    const ovW = Math.max(2, spanW - ovX);

    const hasBuckets = Boolean(hp && Array.isArray(hp.buckets) && hp.buckets.length > 0);
    if (!hasBuckets) {
      const avgWpm = seg.consumption && seg.consumption.weightedTokensPerMin;
      const hasAvg = typeof avgWpm === 'number' && Number.isFinite(avgWpm) && avgWpm > 0;
      const isConfirmedZero =
        !hasAvg &&
        seg.consumption &&
        (seg.consumption.level === 0 ||
          seg.consumption.observationQuality === 'no_usage' ||
          (typeof avgWpm === 'number' &&
            Number.isFinite(avgWpm) &&
            avgWpm === 0 &&
            seg.consumption.quality !== 'unknown'));
      if (isConfirmedZero) {
        if (style === 'waveform') {
          const spineH = 3.2;
          const spineY = yMid - spineH / 2;
          const ovSvg = seg.isOverdue
            ? renderOverdueOverlayClient(ovX, yMid - 4, ovW, 8, ovStart <= 0.001 ? 4 : 0, 4)
            : '';
          return '<svg class="tl-seg-svg" data-bar-rate="zero" width="' + spanW.toFixed(1) + '" height="' + H + '" viewBox="0 0 ' + spanW.toFixed(1) + ' ' + H + '" overflow="visible" aria-hidden="true">' + defs + '<rect class="tl-zero-spine" x="0" y="' + spineY.toFixed(1) + '" width="' + spanW.toFixed(1) + '" height="' + spineH + '" rx="1.6" fill="color-mix(in srgb,var(--c) 18%,var(--paper))" stroke="var(--c)" stroke-opacity="0.62" stroke-width="1"/>' + ovSvg + clippedMark + endBadge + '</svg>';
        }
        const capH = 15;
        const capY = 9;
        const floorY = capY + capH - 1.5;
        const ovSvg = seg.isOverdue
          ? renderOverdueOverlayClient(ovX, capY, ovW, capH, ovStart <= 0.001 ? 5.5 : 0, 5.5)
          : '';
        return '<svg class="tl-seg-svg" data-bar-rate="zero" width="' + spanW.toFixed(1) + '" height="' + H + '" viewBox="0 0 ' + spanW.toFixed(1) + ' ' + H + '" overflow="visible" aria-hidden="true">' + defs + '<rect class="tl-zero-capsule" x="0" y="' + capY + '" width="' + spanW.toFixed(1) + '" height="' + capH + '" rx="5.5" fill="color-mix(in srgb,var(--c) 6%,var(--paper))" stroke="var(--c)" stroke-opacity="0.58" stroke-width="1.1"/><line class="tl-zero-floor" x1="3" y1="' + floorY.toFixed(1) + '" x2="' + Math.max(3, spanW - 3).toFixed(1) + '" y2="' + floorY.toFixed(1) + '" stroke="var(--c)" stroke-opacity="0.72" stroke-width="1.3" stroke-linecap="round"/>' + ovSvg + clippedMark + endBadge + '</svg>';
      }
      if (!hasAvg) {
        if (style === 'waveform') {
          const capH = 8;
          const capY = yMid - capH / 2;
          const ovSvg = seg.isOverdue
            ? renderOverdueOverlayClient(ovX, capY, ovW, capH, ovStart <= 0.001 ? 4 : 0, 4)
            : '';
          return '<svg class="tl-seg-svg" data-bar-rate="unknown" width="' + spanW.toFixed(1) + '" height="' + H + '" viewBox="0 0 ' + spanW.toFixed(1) + ' ' + H + '" overflow="visible" aria-hidden="true">' + defs + '<rect x="0" y="' + capY.toFixed(1) + '" width="' + spanW.toFixed(1) + '" height="' + capH + '" rx="4" fill="transparent" stroke="var(--c)" stroke-opacity="0.68" stroke-width="1.1" stroke-dasharray="3.5 2.5"/>' + ovSvg + clippedMark + endBadge + '</svg>';
        }
        const capH = 15;
        const capY = 9;
        const ovSvg = seg.isOverdue
          ? renderOverdueOverlayClient(ovX, capY, ovW, capH, ovStart <= 0.001 ? 5.5 : 0, 5.5)
          : '';
        return '<svg class="tl-seg-svg" data-bar-rate="unknown" width="' + spanW.toFixed(1) + '" height="' + H + '" viewBox="0 0 ' + spanW.toFixed(1) + ' ' + H + '" overflow="visible" aria-hidden="true">' + defs + '<rect x="0" y="' + capY + '" width="' + spanW.toFixed(1) + '" height="' + capH + '" rx="5.5" fill="transparent" stroke="var(--c)" stroke-opacity="0.68" stroke-width="1.1" stroke-dasharray="3.5 2.5"/>' + ovSvg + clippedMark + endBadge + '</svg>';
      }

      const avgMetric = canUseQuota ? seg.consumption.quotaPctPerHour : avgWpm;
      if (style === 'waveform') {
        const mapped = mapRateSqrtClient(avgMetric, effP95, 13.5, 8.5, 5.0, effFloor);
        const symH = Math.max(5.0, Math.min(24.0, mapped.h));
        const sy = yMid - symH / 2;
        const rx = symH / 2;
        const strokeCol = mapped.isOver ? peakBright : 'var(--c)';
        const ovSvg = seg.isOverdue
          ? renderOverdueOverlayClient(ovX, sy, ovW, symH, ovStart <= 0.001 ? rx : 0, rx)
          : '';
        return '<svg class="tl-seg-svg" width="' + spanW.toFixed(1) + '" height="' + H + '" viewBox="0 0 ' + spanW.toFixed(1) + ' ' + H + '" overflow="visible" aria-hidden="true">' + defs + '<rect x="0" y="' + sy.toFixed(1) + '" width="' + spanW.toFixed(1) + '" height="' + symH.toFixed(1) + '" rx="' + rx.toFixed(1) + '" fill="color-mix(in srgb,var(--c) 24%,var(--paper))" stroke="' + strokeCol + '" stroke-opacity="' + (mapped.isOver ? '0.95' : '0.68') + '" stroke-width="1.1" stroke-dasharray="4 2.5"/><rect x="0" y="' + sy.toFixed(1) + '" width="' + spanW.toFixed(1) + '" height="' + symH.toFixed(1) + '" rx="' + rx.toFixed(1) + '" fill="url(#' + uid + '_hatch)" pointer-events="none"/>' + ovSvg + clippedMark + endBadge + '</svg>';
      }

      const capH = 15;
      const capY = 9;
      const mapped = mapRateSqrtClient(avgMetric, effP95, capH, 0, 2.5, effFloor);
      const fillH = Math.min(capH, Math.max(2.5, Math.sqrt(Math.min(1, mapped.ratio)) * capH));
      const fillY = capY + capH - fillH;
      const topLineCol = mapped.isOver ? peakBright : 'var(--c)';
      const ovSvg = seg.isOverdue
        ? renderOverdueOverlayClient(ovX, capY, ovW, capH, ovStart <= 0.001 ? 5.5 : 0, 5.5)
        : '';
      return '<svg class="tl-seg-svg" width="' + spanW.toFixed(1) + '" height="' + H + '" viewBox="0 0 ' + spanW.toFixed(1) + ' ' + H + '" overflow="visible" aria-hidden="true">' + defs + '<clipPath id="' + uid + '_clip"><rect x="0" y="' + capY + '" width="' + spanW.toFixed(1) + '" height="' + capH + '" rx="5.5"/></clipPath><rect x="0" y="' + capY + '" width="' + spanW.toFixed(1) + '" height="' + capH + '" rx="5.5" fill="' + capTint + '" stroke="var(--c)" stroke-opacity="0.48" stroke-width="1" stroke-dasharray="3.5 2.2"/><g clip-path="url(#' + uid + '_clip)"><rect x="0" y="' + fillY.toFixed(1) + '" width="' + spanW.toFixed(1) + '" height="' + fillH.toFixed(1) + '" fill="color-mix(in srgb,var(--c) 34%,var(--paper))"/><rect x="0" y="' + fillY.toFixed(1) + '" width="' + spanW.toFixed(1) + '" height="' + fillH.toFixed(1) + '" fill="url(#' + uid + '_hatch)" pointer-events="none"/><line x1="0" y1="' + fillY.toFixed(1) + '" x2="' + spanW.toFixed(1) + '" y2="' + fillY.toFixed(1) + '" stroke="' + topLineCol + '" stroke-opacity="' + (mapped.isOver ? '1' : '0.88') + '" stroke-width="' + (mapped.isOver ? '1.6' : '1.25') + '" stroke-dasharray="4 2.5"/>' + ovSvg + '</g>' + clippedMark + endBadge + '</svg>';
    }

    const stepSec = Math.max(1, hp.bucketStepSec || 300);
    const stepMs = stepSec * 1000;
    const stepMin = stepSec / 60;
    const cStartMs = seg.clippedStartMs || 0;
    const cEndMs = Math.max(cStartMs + 1, seg.clippedEndMs || (cStartMs + stepMs));
    const spanMs = Math.max(1, cEndMs - cStartMs);
    const visBuckets = [];
    for (let i = 0; i < hp.buckets.length; i++) {
      const b = hp.buckets[i];
      if (!Array.isArray(b) || b.length < 2) continue;
      const bStart = Number(b[0]) * 1000;
      const bEnd = bStart + stepMs;
      const clip0 = Math.max(cStartMs, bStart);
      const clip1 = Math.min(cEndMs, bEnd);
      if (clip1 <= clip0) continue;
      const wt = Number(b[1]) || 0;
      if (wt <= 0) continue;
      const x0 = ((clip0 - cStartMs) / spanMs) * spanW;
      const x1 = ((clip1 - cStartMs) / spanMs) * spanW;
      const bMetric = canUseQuota
        ? (convertBucketToQuotaPctPerHourClient(wt, typeof b[2] === 'number' ? b[2] : null, stepSec, hp) || (wt / stepMin))
        : (wt / stepMin);
      visBuckets.push({
        idx: i,
        x0,
        x1,
        w: Math.max(0.5, x1 - x0),
        wpm: bMetric,
        startMs: bStart,
        endMs: bEnd
      });
    }

    if (style === 'waveform') {
      const baseH = 14.0;
      const maxExtra = 10.0;
      const spineH = 3.2;
      let body = '<rect x="0" y="' + (yMid - spineH / 2).toFixed(1) + '" width="' + spanW.toFixed(1) + '" height="' + spineH + '" rx="1.6" fill="var(--c)" fill-opacity="0.22"/>';
      for (let i = 0; i < visBuckets.length; i++) {
        const b = visBuckets[i];
        const gap = b.w > 5.5 ? 1.8 : 0.4;
        const bw = Math.max(2.6, b.w - gap);
        const bx = b.x0 + gap / 2;
        const mapped = mapRateSqrtClient(b.wpm, effP95, baseH, maxExtra, 3.8, effFloor);
        const bh = Math.max(3.8, mapped.h);
        const by = yMid - bh / 2;
        const rx = Math.min(bw / 2, bh / 2, 4.5);
        if (mapped.isOver) {
          body += '<rect x="' + (bx - 0.8).toFixed(1) + '" y="' + (by - 0.8).toFixed(1) + '" width="' + (bw + 1.6).toFixed(1) + '" height="' + (bh + 1.6).toFixed(1) + '" rx="' + (rx + 0.8).toFixed(1) + '" fill="' + peakGlow + '" fill-opacity="0.34" pointer-events="none"/>';
          body += '<rect class="tl-svg-bucket" data-bucket-idx="' + b.idx + '" x="' + bx.toFixed(1) + '" y="' + by.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="' + rx.toFixed(1) + '" fill="url(#' + uid + '_peakgrad)" stroke="' + peakBright + '" stroke-width="0.95"/>';
        } else {
          const op = (0.68 + 0.28 * Math.min(1, Math.sqrt(mapped.ratio))).toFixed(2);
          body += '<rect class="tl-svg-bucket" data-bucket-idx="' + b.idx + '" x="' + bx.toFixed(1) + '" y="' + by.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="' + rx.toFixed(1) + '" fill="var(--c)" fill-opacity="' + op + '"/>';
        }
      }
      const ovSvg = seg.isOverdue
        ? renderOverdueOverlayClient(ovX, yMid - 5, ovW, 10, ovStart <= 0.001 ? 4 : 0, 4)
        : '';
      return '<svg class="tl-seg-svg" width="' + spanW.toFixed(1) + '" height="' + H + '" viewBox="0 0 ' + spanW.toFixed(1) + ' ' + H + '" overflow="visible" aria-hidden="true">' + defs + body + ovSvg + clippedMark + endBadge + '</svg>';
    }

    const capH = 15.0;
    const capY = 9.0;
    const capBot = capY + capH;
    const maxExtra = 7.0;

    if (style === 'wave') {
      const pts = [];
      const firstStep = Math.floor(cStartMs / stepMs) * stepMs;
      const lastStep = Math.ceil(cEndMs / stepMs) * stepMs;
      const findBucket = (s0, s1) => {
        for (let i = 0; i < visBuckets.length; i++) {
          const b = visBuckets[i];
          const c = (b.startMs + b.endMs) / 2;
          if (c >= s0 - 100 && c <= s1 + 100) return b;
        }
        return null;
      };
      const firstB = visBuckets[0];
      const startH = firstB && firstB.startMs <= cStartMs + stepMs * 0.25
        ? mapRateSqrtClient(firstB.wpm, effP95, capH - 1.0, maxExtra, 1.4, effFloor).h
        : 1.4;
      pts.push({ x: 0, y: capBot - startH });
      for (let st = firstStep; st < lastStep; st += stepMs) {
        const b0 = Math.max(cStartMs, st);
        const b1 = Math.min(cEndMs, st + stepMs);
        if (b1 - b0 < stepMs * 0.05) continue;
        const midMs = (b0 + b1) / 2;
        const match = findBucket(b0, b1);
        const mapped = match
          ? mapRateSqrtClient(match.wpm, effP95, capH - 1.0, maxExtra, 1.4, effFloor)
          : { h: 1.4, isOver: false, ratio: 0 };
        const px = ((midMs - cStartMs) / spanMs) * spanW;
        if (px > 0.5 && px < spanW - 0.5) {
          pts.push({ x: px, y: capBot - mapped.h });
        }
      }
      const lastB = visBuckets[visBuckets.length - 1];
      const endH = lastB && lastB.endMs >= cEndMs - stepMs * 0.25
        ? mapRateSqrtClient(lastB.wpm, effP95, capH - 1.0, maxExtra, 1.4, effFloor).h
        : 1.4;
      pts.push({ x: spanW, y: capBot - endH });

      const smooth = buildSmoothWavePathClient(pts, capBot);
      let hits = '';
      for (let i = 0; i < visBuckets.length; i++) {
        const b = visBuckets[i];
        hits += '<rect class="tl-svg-bucket" data-bucket-idx="' + b.idx + '" x="' + b.x0.toFixed(1) + '" y="2" width="' + Math.max(4, b.w).toFixed(1) + '" height="' + (H - 4) + '" fill="transparent"/>';
      }
      const ovSvg = seg.isOverdue
        ? renderOverdueOverlayClient(ovX, capY, ovW, capH, ovStart <= 0.001 ? 5.5 : 0, 5.5)
        : '';
      return '<svg class="tl-seg-svg" width="' + spanW.toFixed(1) + '" height="' + H + '" viewBox="0 0 ' + spanW.toFixed(1) + ' ' + H + '" overflow="visible" aria-hidden="true">' + defs + '<clipPath id="' + uid + '_capclip"><rect x="0" y="' + capY + '" width="' + spanW.toFixed(1) + '" height="' + capH + '" rx="5.5"/></clipPath><clipPath id="' + uid + '_topclip"><rect x="0" y="0" width="' + spanW.toFixed(1) + '" height="' + capY + '"/></clipPath><rect x="0" y="' + capY + '" width="' + spanW.toFixed(1) + '" height="' + capH + '" rx="5.5" fill="' + capTint + '"/><g clip-path="url(#' + uid + '_capclip)"><path d="' + smooth.areaD + '" fill="url(#' + uid + '_grad)"/><path d="' + smooth.topD + '" fill="none" stroke="var(--c)" stroke-width="1.4" stroke-linecap="round"/>' + ovSvg + '</g><rect x="0" y="' + capY + '" width="' + spanW.toFixed(1) + '" height="' + capH + '" rx="5.5" fill="none" stroke="var(--c)" stroke-opacity="0.46" stroke-width="1"/><g clip-path="url(#' + uid + '_topclip)"><path d="' + smooth.areaD + '" fill="url(#' + uid + '_peakgrad)" fill-opacity="0.96"/><path d="' + smooth.topD + '" fill="none" stroke="' + peakBright + '" stroke-width="1.6" stroke-linecap="round"/></g>' + hits + clippedMark + endBadge + '</svg>';
    }

    let innerBars = '';
    let outerCrowns = '';
    for (let i = 0; i < visBuckets.length; i++) {
      const b = visBuckets[i];
      const gap = b.w > 5.5 ? 1.8 : 0.4;
      const bw = Math.max(2.6, b.w - gap);
      const bx = b.x0 + gap / 2;
      const mapped = mapRateSqrtClient(b.wpm, effP95, capH - 1.2, maxExtra, 2.5, effFloor);
      const bh = Math.max(2.5, mapped.h);
      const by = capBot - bh;
      const rx = Math.min(bw / 2, 2.8);
      if (mapped.isOver) {
        const innerTop = Math.max(capY, by);
        innerBars += '<path class="tl-svg-bucket" data-bucket-idx="' + b.idx + '" d="' + buildTopRoundedBarPathClient(bx, innerTop, bw, capBot - innerTop, rx) + '" fill="url(#' + uid + '_peakgrad)"/>';
        if (by < capY) {
          outerCrowns += '<path class="tl-svg-bucket" data-bucket-idx="' + b.idx + '" d="' + buildTopRoundedBarPathClient(bx, by, bw, capY - by + 1.2, rx) + '" fill="' + peakBright + '" stroke="var(--c)" stroke-opacity="0.55" stroke-width="0.65"/>';
        }
      } else {
        innerBars += '<path class="tl-svg-bucket" data-bucket-idx="' + b.idx + '" d="' + buildTopRoundedBarPathClient(bx, by, bw, bh, rx) + '" fill="url(#' + uid + '_grad)"/>';
      }
    }
    const ovSvg = seg.isOverdue
      ? renderOverdueOverlayClient(ovX, capY, ovW, capH, ovStart <= 0.001 ? 5.5 : 0, 5.5)
      : '';
    return '<svg class="tl-seg-svg" width="' + spanW.toFixed(1) + '" height="' + H + '" viewBox="0 0 ' + spanW.toFixed(1) + ' ' + H + '" overflow="visible" aria-hidden="true">' + defs + '<clipPath id="' + uid + '_capclip"><rect x="0" y="' + capY + '" width="' + spanW.toFixed(1) + '" height="' + capH + '" rx="5.5"/></clipPath><rect x="0" y="' + capY + '" width="' + spanW.toFixed(1) + '" height="' + capH + '" rx="5.5" fill="' + capTint + '"/><g clip-path="url(#' + uid + '_capclip)">' + innerBars + ovSvg + '</g><rect x="0" y="' + capY + '" width="' + spanW.toFixed(1) + '" height="' + capH + '" rx="5.5" fill="none" stroke="var(--c)" stroke-opacity="0.46" stroke-width="1" pointer-events="none"/>' + outerCrowns + clippedMark + endBadge + '</svg>';
  }

  function buildHeatGradientCss(hp, clippedStartMs, clippedEndMs, widthPx, unit, p95Quota) {
    if (!hp || !Array.isArray(hp.buckets) || hp.buckets.length === 0) return '';
    const effUnit = normalizeTimelineUnit(unit);
    const wBucket = Math.max(16, Math.round(Math.max(16, widthPx || 120) / 8) * 8);
    const themeKey = document.body ? document.body.className : '';
    const qKey = effUnit === 'quota_pct_hr' ? Math.round((Number(p95Quota) || 0) * 100) : 0;
    const cacheKey = hp.sessionKey + '|' + hp.profileRevision + '|' + hp.bucketStepSec + '|' + wBucket + '|' + themeKey + '|' + effUnit + '|' + qKey;
    const cached = heatGradCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const spanMs = Math.max(1, clippedEndMs - clippedStartMs);
    const stepSec = Math.max(1, hp.bucketStepSec || 300);
    const stepMs = stepSec * 1000;
    const minPxFrac = 1 / Math.max(16, widthPx || 120);
    const pctByLvl = { 0: 8, 1: 24, 2: 44, 3: 64, 4: 82, 5: 96 };
    const canUseQuota =
      effUnit === 'quota_pct_hr' &&
      ((typeof hp.quotaPctPer1mWt === 'number' && hp.quotaPctPer1mWt > 0) ||
        (hp.quotaCalibrationUnit === 'usd' && typeof hp.quotaKPerUnit === 'number' && hp.quotaKPerUnit > 0));

    // Merge buckets narrower than 1px (taking peak intensity in merged slice)
    const merged = [];
    for (let i = 0; i < hp.buckets.length; i++) {
      const b = hp.buckets[i];
      if (!Array.isArray(b) || b.length < 2) continue;
      const bStart = Number(b[0]) * 1000;
      const bEnd = bStart + stepMs;
      const f0 = Math.max(0, Math.min(1, (bStart - clippedStartMs) / spanMs));
      const f1 = Math.max(f0, Math.min(1, (bEnd - clippedStartMs) / spanMs));
      if (f1 <= f0) continue;
      let lvl = b[3] !== null && b[3] !== undefined ? Number(b[3]) : 1;
      if (canUseQuota) {
        const qph = convertBucketToQuotaPctPerHourClient(
          Number(b[1]) || 0,
          typeof b[2] === 'number' ? b[2] : null,
          stepSec,
          hp
        );
        const qlvl = quotaRateToHeatLevelClient(qph, p95Quota);
        if (qlvl !== null) lvl = qlvl;
      }
      const last = merged.length > 0 ? merged[merged.length - 1] : null;
      if (last && (f1 - last.f0) < minPxFrac && f0 <= last.f1 + minPxFrac) {
        last.f1 = Math.max(last.f1, f1);
        if (lvl > last.lvl) last.lvl = lvl;
      } else if (last && last.lvl === lvl && f0 <= last.f1 + 0.002) {
        last.f1 = Math.max(last.f1, f1);
      } else {
        merged.push({ f0, f1, lvl });
      }
    }
    const stops = [];
    const idleCol = 'color-mix(in srgb,var(--c) 8%,var(--paper))';
    let cursorPct = 0;
    for (let i = 0; i < merged.length; i++) {
      const m = merged[i];
      const p0 = Math.round(m.f0 * 1000) / 10;
      const p1 = Math.max(p0 + 0.1, Math.round(m.f1 * 1000) / 10);
      if (p0 > cursorPct + 0.2) {
        stops.push(idleCol + ' ' + cursorPct + '% ' + p0 + '%');
      }
      const mixPct = pctByLvl[m.lvl] !== undefined ? pctByLvl[m.lvl] : 24;
      const col = m.lvl >= 5
        ? 'color-mix(in srgb,var(--c) 96%,var(--fg))'
        : 'color-mix(in srgb,var(--c) ' + mixPct + '%,var(--paper))';
      stops.push(col + ' ' + p0 + '% ' + p1 + '%');
      cursorPct = p1;
    }
    if (cursorPct < 99.8) {
      stops.push(idleCol + ' ' + cursorPct + '% 100%');
    }
    const grad = stops.length > 0 ? 'linear-gradient(to right,' + stops.join(',') + ')' : '';
    if (heatGradCache.size > 256) heatGradCache.clear();
    heatGradCache.set(cacheKey, grad);
    return grad;
  }

  function getOrCreateTimelineRow(taskId) {
    let rec = tlRowMap.get(taskId);
    if (rec) return rec;
    const rowEl = document.createElement('div');
    rowEl.className = 'tl-plotrow';
    rowEl.setAttribute('data-task-id', taskId);

    const tagEl = document.createElement('div');
    tagEl.className = 'tl-tag';
    const branchWrap = document.createElement('span');
    branchWrap.className = 'tl-branch';
    branchWrap.innerHTML = svgHtml('branch');
    branchWrap.hidden = true;
    const convBadgeEl = document.createElement('span');
    convBadgeEl.className = 'tl-conv-badge';
    convBadgeEl.textContent = '主';
    convBadgeEl.setAttribute('aria-label', '主会话');
    convBadgeEl.hidden = true;
    const tagNameEl = document.createElement('span');
    tagNameEl.className = 'tl-tag-name';
    const unitFallbackBadgeEl = document.createElement('span');
    unitFallbackBadgeEl.className = 'tl-unit-fallback-badge';
    unitFallbackBadgeEl.setAttribute('data-unit-fallback', 'tok');
    unitFallbackBadgeEl.textContent = 'tok';
    const queuedBadgeEl = document.createElement('span');
    queuedBadgeEl.className = 'tl-queued-badge';
    tagEl.appendChild(branchWrap);
    tagEl.appendChild(convBadgeEl);
    tagEl.appendChild(tagNameEl);

    const trackEl = document.createElement('div');
    trackEl.className = 'tl-track';
    const originStub = document.createElement('span');
    originStub.className = 'tl-origin-stub';
    originStub.hidden = true;
    const deadlineTickEl = document.createElement('span');
    deadlineTickEl.className = 'tl-deadline-tick';
    deadlineTickEl.setAttribute('data-deadline-task-id', taskId);
    deadlineTickEl.hidden = true;

    const totalEl = document.createElement('span');
    totalEl.className = 'tl-row-total';
    totalEl.textContent = '—';

    trackEl.appendChild(originStub);
    trackEl.appendChild(deadlineTickEl);
    rowEl.appendChild(tagEl);
    rowEl.appendChild(trackEl);
    rowEl.appendChild(totalEl);

    rec = {
      el: rowEl,
      tagEl,
      branchWrap,
      convBadgeEl,
      tagNameEl,
      unitFallbackBadgeEl,
      queuedBadgeEl,
      trackEl,
      originStub,
      deadlineTickEl,
      totalEl,
      segMap: new Map(),
      rowMetaSig: '',
      data: null,
    };
    tlRowMap.set(taskId, rec);
    return rec;
  }

  function renderSegmentButtonInto(btnEl, row, seg, isConvRow, resolvedHeat) {
    const segId = seg.segmentId || ((row.workId || row.taskId) + ':' + (seg.roundId || row.taskId));
    const cliVal = seg.cli || row.cli || 'unknown';
    const segHeat = resolveCachedHeatProfile(seg) || resolvedHeat;
    const hasGraphicBuckets = Boolean(
      seg.visualKind !== 'queued' &&
      segHeat &&
      Array.isArray(segHeat.buckets) &&
      segHeat.buckets.length > 0
    );
    const isHeatBar = hasGraphicBuckets;
    const segUseQuota =
      currentTimelineUnit === 'quota_pct_hr' &&
      seg.consumption &&
      typeof seg.consumption.quotaPctPerHour === 'number' &&
      Number.isFinite(seg.consumption.quotaPctPerHour) &&
      seg.consumption.quotaPctPerHour > 0;
    let effLvlVal = segUseQuota
      ? quotaRateToHeatLevelClient(seg.consumption.quotaPctPerHour, currentTimelineP95Quota)
      : (seg.consumption ? seg.consumption.level : null);
    if ((effLvlVal === null || effLvlVal === undefined) && isHeatBar && segHeat) {
      let maxLvl = 1;
      for (let bi = 0; bi < segHeat.buckets.length; bi++) {
        const b = segHeat.buckets[bi];
        if (Array.isArray(b) && typeof b[3] === 'number' && b[3] > maxLvl) maxLvl = b[3];
      }
      effLvlVal = maxLvl;
    }
    const lvl = effLvlVal !== null && effLvlVal !== undefined
      ? String(effLvlVal)
      : 'unknown';
    const isGraphicStyle = currentTimelineStyle !== 'color';
    const barH = Math.max(5, 13 - 3 * Math.min(row.depth || 0, 3));
    const tipText = seg.tooltip || row.tooltip || '';
    btnEl.__tipText = tipText;
    btnEl.__segRef = seg;
    btnEl.__rowRef = row;
    btnEl.__isConvRow = isConvRow;
    btnEl.__heatProfile = hasGraphicBuckets ? segHeat : null;
    btnEl.__clippedStartMs = seg.clippedStartMs || row.clippedStartMs || 0;
    btnEl.__clippedEndMs = seg.clippedEndMs || row.clippedEndMs || 0;
    tlSegTipMap.set(segId, tipText);

    // 1. Structural signature: ONLY rebuild button innerHTML when structure genuinely changes (0 writes on elapsed tick!)
    const structSig = [
      currentTimelineStyle,
      segId,
      seg.visualKind,
      seg.isEndpoint ? 1 : 0,
      seg.clippedLeft ? 1 : 0,
      seg.isUnread ? 1 : 0,
      seg.isOverdue ? 1 : 0,
      seg.suspectedStall ? 1 : 0,
      isConvRow ? 1 : 0,
      isHeatBar ? 1 : 0,
      barH,
      Array.isArray(row.segments) && row.segments.length > 1 ? 1 : 0,
      row.parentTaskId || '',
      row.ownerWorkId || '',
    ].join('|');

    if (btnEl.__structSig !== structSig) {
      btnEl.__structSig = structSig;
      btnEl.className =
        'tl-bar ' +
        seg.visualKind +
        (seg.isEndpoint ? ' is-endpoint' : '') +
        (isConvRow ? ' is-conversation' : '');
      btnEl.setAttribute('data-bar', row.taskId || '');
      btnEl.setAttribute('data-seg-id', segId);
      btnEl.setAttribute('data-work-id', row.workId || '');
      btnEl.setAttribute('data-round-id', seg.roundId || '');
      btnEl.setAttribute('data-multi-seg', Array.isArray(row.segments) && row.segments.length > 1 ? '1' : '0');
      btnEl.setAttribute('data-parent-id', row.parentTaskId || '');
      btnEl.setAttribute('data-owner-work-id', row.ownerWorkId || '');
      btnEl.setAttribute(
        'aria-label',
        '定位 ' + row.title + ' 第 ' + (seg.roundIndex || 1) + ' 轮 ' + seg.statusLabel
      );
      // T1: NEVER set native title on .tl-bar (custom #timelineTip is the sole tooltip)
      if (btnEl.hasAttribute('title')) btnEl.removeAttribute('title');

      if (isGraphicStyle) {
        btnEl.innerHTML = '<span class="tl-svg-host"></span>';
        btnEl.__lastSvgSig = '';
      } else {
        const unreadHtml = seg.isUnread ? '<i class="unread" aria-label="未读"></i>' : '';
        // T1: NEVER set native title on .tl-stall-marker inside .tl-bar
        const stallHtml = seg.suspectedStall
          ? '<span class="tl-stall-marker" aria-label="疑似停滞">' + svgHtml('stall') + unreadHtml + '</span>'
          : '';
        const endHtml = isConvRow
          ? (seg.visualKind === 'running' ? '<span class="tl-conv-dot" aria-hidden="true"></span>' : '')
          : seg.visualKind === 'running'
          ? stallHtml || (unreadHtml ? '<span class="tl-run-unread">' + unreadHtml + '</span>' : '')
          : '<span class="tl-end">' + svgHtml(timelineEndIconName(seg.visualKind)) + unreadHtml + '</span>';

        const overStart = Math.max(0, Math.min(1, typeof seg.overdueStartFrac === 'number' ? seg.overdueStartFrac : 0));
        const overdueHtml = seg.isOverdue
          ? seg.isEndpoint
            ? '<span class="tl-bar-overdue is-endpoint"></span>'
            : '<span class="tl-bar-overdue' +
              (overStart === 0 ? ' full' : '') +
              '" style="left:' +
              Math.round(overStart * 10000) / 100 +
              '%;width:' +
              Math.round((1 - overStart) * 10000) / 100 +
              '%"></span>'
          : '';
        const overdueCls = seg.isOverdue ? ' is-overdue' : '';
        const stallCls = seg.suspectedStall ? ' is-stalled' : '';

        if (seg.isEndpoint) {
          btnEl.innerHTML =
            '<span class="tl-point ' + seg.visualKind + overdueCls + stallCls + '">' +
            overdueHtml +
            endHtml +
            '</span>';
        } else {
          btnEl.innerHTML =
            '<span class="tl-ink ' +
            seg.visualKind +
            (seg.clippedLeft ? ' clipped' : '') +
            (isHeatBar ? ' is-heat-strip' : '') +
            overdueCls +
            stallCls +
            '" style="height:' + barH + 'px">' +
            overdueHtml +
            endHtml +
            '</span>';
        }
      }
      btnEl.__lastHeatGrad = '';
    }

    // 2. Consumption signature: patch CLI hue, rate level, and overdue overlay in place (0 innerHTML writes)
    const overStartPct = seg.isOverdue ? Math.round(Math.max(0, Math.min(1, seg.overdueStartFrac || 0)) * 10000) / 100 : -1;
    const segWpmRounded =
      seg.consumption && typeof seg.consumption.weightedTokensPerMin === 'number' && Number.isFinite(seg.consumption.weightedTokensPerMin)
        ? Math.round(seg.consumption.weightedTokensPerMin)
        : -1;
    const consSig =
      currentTimelineUnit + '|' + cliVal + '|' + lvl + '|' + segWpmRounded + '|' + overStartPct + '|' +
      (hasGraphicBuckets && segHeat ? segHeat.profileRevision : '');
    if (btnEl.__consSig !== consSig) {
      btnEl.__consSig = consSig;
      btnEl.setAttribute('data-cli', cliVal);
      btnEl.setAttribute('data-rate', lvl);
      if (!isGraphicStyle && seg.isOverdue && !seg.isEndpoint) {
        const ovEl = btnEl.querySelector('.tl-bar-overdue');
        if (ovEl && ovEl.style) {
          ovEl.classList.toggle('full', overStartPct === 0);
          ovEl.style.left = overStartPct + '%';
          ovEl.style.width = (Math.round((100 - overStartPct) * 100) / 100) + '%';
        }
      }
    }

    // 3. Geometry signature: patch left/width/data-* in place (0 innerHTML writes!)
    const start4 = Math.round((seg.startFrac || 0) * 10000);
    const width4 = Math.round((seg.widthFrac || 0) * 10000);
    const anchor4 = Math.round((seg.anchorFrac || 0) * 10000);
    const geomSig = start4 + ':' + width4 + ':' + anchor4 + ':' + (seg.isEndpoint ? 1 : 0);
    if (btnEl.__geomSig !== geomSig) {
      btnEl.__geomSig = geomSig;
      btnEl.setAttribute('data-start', String(seg.startFrac));
      btnEl.setAttribute('data-width', String(seg.widthFrac));
      btnEl.setAttribute('data-anchor', String(seg.anchorFrac));
      if (btnEl.style) {
        if (seg.isEndpoint) {
          const anchorPct = anchor4 / 100;
          btnEl.style.left =
            'max(0px, min(calc(100% - 20px), calc(' + anchorPct + '% - 10px)))';
          btnEl.style.width = '20px';
        } else {
          const leftPct = start4 / 100;
          const widthPct = width4 / 100;
          btnEl.style.left =
            'max(0px, min(calc(100% - 18px), ' + leftPct + '%))';
          btnEl.style.width = 'max(18px, ' + widthPct + '%)';
        }
      }
    }
  }

  function patchTimelineRow(row) {
    const rec = getOrCreateTimelineRow(row.taskId);
    rec.data = row;
    tlTipMap.set(row.taskId, row.tooltip || '');
    const isConvRow = row.rowKind === 'conversation';

    // Resolve cached main-session heat profile when buckets were elided for unchanged revision
    const resolvedHeat = resolveCachedHeatProfile(row);

    const rowUnitFallback =
      currentTimelineUnit === 'quota_pct_hr' && row.hasQuotaCalibration === false;
    const rowFallbackReason = row.quotaFallbackReason || '该时段配额池未校准';
    const rowMetaSig = [
      currentTimelineUnit,
      rowUnitFallback ? 1 : 0,
      row.depth,
      isConvRow ? 1 : 0,
      isConvRow && row.isUnread ? 1 : 0,
      row.cli || '',
      row.hasParentTask ? 1 : 0,
      row.parentOutsideWindow ? 1 : 0,
      row.originHintTitle || '',
      row.title,
      row.status,
      row.queuedRoundCount || 0,
      row.ownTotalDisplay || '—',
      row.ownPartial ? 1 : 0,
      row.deadlineFrac === null || row.deadlineFrac === undefined ? 'n' : Math.round(row.deadlineFrac * 10000),
      row.deadlineTimeLabel || '',
    ].join('|');

    if (rec.rowMetaSig !== rowMetaSig) {
      rec.rowMetaSig = rowMetaSig;
      if (row.workId) rec.el.setAttribute('data-work-id', row.workId);
      if (row.cli) rec.el.setAttribute('data-cli', row.cli);
      if (rowUnitFallback) {
        rec.el.setAttribute('data-unit-fallback', 'tok');
      } else {
        rec.el.removeAttribute('data-unit-fallback');
      }
      rec.el.className = 'tl-plotrow' + (isConvRow ? ' is-conversation' : '') +
        (isConvRow && row.isUnread ? ' main-reply-unseen' : '') +
        (rowUnitFallback ? ' is-unit-fallback' : '');
      if (rec.tagEl.style) {
        rec.tagEl.style.setProperty('--tl-d', String(row.depth || 0));
      }
      rec.tagEl.title = row.originHintTitle
        ? row.title + '（来自 ' + row.originHintTitle + '）'
        : row.title;
      rec.branchWrap.hidden = !Boolean(row.hasParentTask);
      rec.convBadgeEl.hidden = !isConvRow;
      rec.tagNameEl.textContent = row.title || '';
      if (rowUnitFallback) {
        rec.unitFallbackBadgeEl.title = rowFallbackReason + '，已回退显示 等效 token/min';
        if (rec.unitFallbackBadgeEl.parentNode !== rec.tagEl) {
          rec.tagEl.appendChild(rec.unitFallbackBadgeEl);
        }
      } else if (rec.unitFallbackBadgeEl.parentNode === rec.tagEl) {
        rec.tagEl.removeChild(rec.unitFallbackBadgeEl);
      }
      const qCnt = Number(row.queuedRoundCount || 0);
      if (qCnt > 0) {
        rec.queuedBadgeEl.textContent = '后续 ' + qCnt + ' 轮';
        if (rec.queuedBadgeEl.parentNode !== rec.tagEl) {
          rec.tagEl.appendChild(rec.queuedBadgeEl);
        }
      } else if (rec.queuedBadgeEl.parentNode === rec.tagEl) {
        rec.tagEl.removeChild(rec.queuedBadgeEl);
      }
      rec.totalEl.textContent = row.ownTotalDisplay || '—';
      rec.totalEl.setAttribute('data-partial', row.ownPartial ? '1' : '0');

      rec.originStub.hidden = !Boolean(row.parentOutsideWindow);
      if (row.parentOutsideWindow) {
        rec.originStub.title = '来自 ' + (row.originHintTitle || '窗口外父任务');
      }

      const isActiveBar =
        row.status === 'running' ||
        row.status === 'queued' ||
        row.status === 'waiting_approval' ||
        row.status === 'waiting_user';
      const hasDeadlineTick =
        isActiveBar &&
        typeof row.deadlineFrac === 'number' &&
        Number.isFinite(row.deadlineFrac);
      rec.deadlineTickEl.hidden = !hasDeadlineTick;
      if (hasDeadlineTick) {
        const dlPct = Math.round(row.deadlineFrac * 10000) / 100;
        if (rec.deadlineTickEl.style) {
          rec.deadlineTickEl.style.left =
            'min(calc(100% - 1px), max(1px, ' + dlPct + '%))';
        }
        rec.deadlineTickEl.title = row.deadlineTimeLabel
          ? '预计截止 ' + row.deadlineTimeLabel
          : '预计截止';
      }
    }

    const segs =
      Array.isArray(row.segments) && row.segments.length > 0
        ? row.segments
        : [row];
    const desiredTrackKids = [rec.originStub, rec.deadlineTickEl];
    const seenSegIds = new Set();
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      const segId = seg.segmentId || ((row.workId || row.taskId) + ':' + (seg.roundId || row.taskId));
      seenSegIds.add(segId);
      let btn = rec.segMap.get(segId);
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        rec.segMap.set(segId, btn);
      }
      renderSegmentButtonInto(btn, row, seg, isConvRow, resolvedHeat);
      desiredTrackKids.push(btn);
    }
    for (const [oldSegId, oldBtn] of rec.segMap.entries()) {
      if (!seenSegIds.has(oldSegId)) {
        if (activeTooltipBtn === oldBtn) hideTimelineTip();
        rec.segMap.delete(oldSegId);
        tlSegTipMap.delete(oldSegId);
      }
    }
    reconcileChildOrder(rec.trackEl, desiredTrackKids);
    return rec;
  }

  function renderTimelineTicksAndGrid(timeline) {
    const ticksEl = $('timelineTicks');
    const lanesEl = $('timelineLanes');
    if (!ticksEl || !timeline) return;
    const w = typeof window.innerWidth === 'number' ? window.innerWidth : 414;
    const ticks = w >= 680 ? timeline.ticks6 : timeline.ticks3;
    const desiredTicks = [];
    for (const tk of (Array.isArray(ticks) ? ticks : [])) {
      const span = document.createElement('span');
      span.className = 'tl-tick' + (tk.isNow ? ' now' : '') + (tk.pct < 10 ? ' edge-left' : '');
      if (span.style) {
        span.style.left = String(tk.pct) + '%';
        span.style.transform =
          tk.pct >= 92
            ? 'translateX(-100%)'
            : tk.pct < 10
            ? 'translateX(0)'
            : 'translateX(-50%)';
      }
      span.textContent = tk.label || '';
      desiredTicks.push(span);
    }
    reconcileChildOrder(ticksEl, desiredTicks);

    if (lanesEl && timeline.hasVisibleTasks) {
      if (!tlGridEl) {
        tlGridEl = document.createElement('div');
        tlGridEl.className = 'tl-grid';
      }
      const gridLines = [];
      for (const tk of (Array.isArray(ticks) ? ticks : [])) {
        const line = document.createElement('i');
        if (tk.isNow) line.className = 'now';
        if (line.style) line.style.left = String(tk.pct) + '%';
        gridLines.push(line);
      }
      reconcileChildOrder(tlGridEl, gridLines);
    }
  }

  function scheduleTimelineGeometry() {
    if (tlGeomRafId) return;
    if (typeof requestAnimationFrame === 'function') {
      tlGeomRafId = requestAnimationFrame(() => {
        tlGeomRafId = 0;
        drawTimelineGeometry();
      });
    } else {
      drawTimelineGeometry();
    }
  }

  function drawTimelineGeometry() {
    const lanesEl = $('timelineLanes');
    if (!lanesEl || lanesEl.hidden) return;
    const laneEls = Array.from(lanesEl.children).filter(
      (el) => el.classList && el.classList.contains('tl-lane')
    );

    // Pass 1 (READ ONLY): batch all getBoundingClientRect() measurements before any style writes
    const measuredLanes = [];
    for (let li = 0; li < laneEls.length; li++) {
      const laneEl = laneEls[li];
      const svg = laneEl.querySelector('svg.tl-lines');
      if (!svg || typeof svg.getBoundingClientRect !== 'function') continue;
      const bounds = svg.getBoundingClientRect();
      if (!bounds || !Number.isFinite(bounds.width) || bounds.width <= 0) continue;
      const bars = Array.from(laneEl.querySelectorAll('.tl-bar'));
      const barRects = new Array(bars.length);
      for (let bi = 0; bi < bars.length; bi++) {
        barRects[bi] = bars[bi].getBoundingClientRect();
      }
      measuredLanes.push({ laneEl, svg, bounds, bars, barRects });
    }

    // Pass 2 (WRITE ONLY): apply CSS custom properties, heat gradients / 1:1 SVGs, and cached SVG connectors
    const isGraphicStyle = currentTimelineStyle !== 'color';
    const cyCapsuleOffset = (currentTimelineStyle === 'wave' || currentTimelineStyle === 'bars') ? 2.5 : 0;
    for (let li = 0; li < measuredLanes.length; li++) {
      const { laneEl, svg, bounds, bars, barRects } = measuredLanes[li];
      const width = bounds.width;
      const barInfo = new Map();
      for (let bi = 0; bi < bars.length; bi++) {
        const b = bars[bi];
        const r = barRects[bi];
        const tid = b.getAttribute('data-bar') || '';
        const wid = b.getAttribute('data-work-id') || '';
        const rid = b.getAttribute('data-round-id') || '';
        const startFrac = Number(b.getAttribute('data-start') || 0);
        const widthFrac = Number(b.getAttribute('data-width') || 0);
        const anchorFrac = Number(b.getAttribute('data-anchor') || 0);
        const isEnd = b.classList.contains('is-endpoint');
        const startPx = startFrac * width;
        const lenPx = Math.max(2, widthFrac * width);
        const anchorPx = anchorFrac * width;
        const lenRounded = Math.round(lenPx * 10) / 10;
        if (!isEnd && b.style) {
          const offsetPx = Math.round((Math.min(width - lenPx, startPx) + bounds.left - r.left) * 10) / 10;
          if (b.__lastOffset !== offsetPx) {
            b.__lastOffset = offsetPx;
            b.style.setProperty('--offset', offsetPx + 'px');
          }
          if (b.__lastWpx !== lenRounded) {
            b.__lastWpx = lenRounded;
            b.style.setProperty('--wpx', lenRounded + 'px');
          }
          if (!isGraphicStyle && b.__heatProfile) {
            const grad = buildHeatGradientCss(
              b.__heatProfile,
              b.__clippedStartMs,
              b.__clippedEndMs,
              lenRounded,
              currentTimelineUnit,
              currentTimelineP95Quota
            );
            if (grad && b.__lastHeatGrad !== grad) {
              b.__lastHeatGrad = grad;
              const inkEl = b.firstElementChild;
              if (inkEl && inkEl.style) {
                inkEl.style.background = grad;
              }
            }
          }
        }
        if (isGraphicStyle && b.__segRef) {
          const rawWidthPx = isEnd ? 0 : (widthFrac * width);
          const svgSpanW = isEnd ? 20 : Math.max(8, lenRounded);
          const svgSig =
            currentTimelineStyle + '|' +
            currentTimelineUnit + '|' +
            Math.round(svgSpanW * 2) + '|' +
            Math.round(rawWidthPx * 2) + '|' +
            Math.round(currentTimelineP95Wpm) + '|' +
            Math.round(currentTimelineP95Quota * 100) + '|' +
            (b.__structSig || '') + '|' +
            (b.__consSig || '') + '|' +
            (b.__clippedStartMs || 0) + '|' +
            (b.__clippedEndMs || 0);
          if (b.__lastSvgSig !== svgSig) {
            b.__lastSvgSig = svgSig;
            const hostEl = b.firstElementChild;
            if (hostEl) {
              hostEl.innerHTML = renderSegmentGraphicSvgClient(
                currentTimelineStyle,
                b.__segRef,
                Boolean(b.__isConvRow),
                b.__heatProfile || null,
                currentTimelineP95Wpm,
                svgSpanW,
                rawWidthPx,
                currentTimelineUnit,
                currentTimelineP95Quota
              );
            }
          }
        } else if (!isGraphicStyle && b.__segRef) {
          const rawWidthPx = isEnd ? 0 : (widthFrac * width);
          const endEl = b.querySelector('.tl-end');
          if (endEl) {
            const useShortBadge =
              !b.__isConvRow &&
              b.__segRef.visualKind === 'completed' &&
              isShortSegmentClient(rawWidthPx, isEnd);
            if (useShortBadge) {
              const useQuotaShort =
                currentTimelineUnit === 'quota_pct_hr' &&
                b.__segRef.consumption &&
                typeof b.__segRef.consumption.quotaPctPerHour === 'number' &&
                Number.isFinite(b.__segRef.consumption.quotaPctPerHour) &&
                b.__segRef.consumption.quotaPctPerHour > 0;
              const effRate = useQuotaShort
                ? b.__segRef.consumption.quotaPctPerHour
                : resolveSegmentEffectiveRateWpmClient(b.__segRef, b.__heatProfile || null);
              const fillInfo = computeShortBadgeRateFillClient(
                effRate,
                useQuotaShort ? currentTimelineP95Quota : currentTimelineP95Wpm,
                useQuotaShort ? TL_P95_FLOOR_QUOTA : TL_P95_FLOOR_WPM
              );
              const badgeKind =
                fillInfo.kind === 'rate' && fillInfo.isOver ? 'overcap' : fillInfo.kind;
              const fillPct = Math.round(fillInfo.fillFrac * 1000) / 10;
              const badgeSig = badgeKind + '|' + fillPct;
              if (endEl.__shortBadgeSig !== badgeSig) {
                endEl.__shortBadgeSig = badgeSig;
                endEl.classList.add('is-short-rate-badge');
                endEl.classList.toggle('is-overcap', badgeKind === 'overcap');
                endEl.setAttribute('data-badge-rate', badgeKind);
                endEl.setAttribute('data-fill-frac', fillInfo.fillFrac.toFixed(3));
                endEl.style.setProperty('--short-fill-pct', fillPct + '%');
                let zeroBar = endEl.querySelector('.tl-end-zero-bar');
                if (badgeKind === 'zero') {
                  if (!zeroBar) {
                    zeroBar = document.createElement('i');
                    zeroBar.className = 'tl-end-zero-bar';
                    zeroBar.setAttribute('aria-hidden', 'true');
                    endEl.insertBefore(zeroBar, endEl.firstChild);
                  }
                } else if (zeroBar) {
                  zeroBar.remove();
                }
              }
            } else if (endEl.__shortBadgeSig) {
              endEl.__shortBadgeSig = '';
              endEl.classList.remove('is-short-rate-badge', 'is-overcap');
              endEl.removeAttribute('data-badge-rate');
              endEl.removeAttribute('data-fill-frac');
              endEl.style.removeProperty('--short-fill-pct');
              const zeroBar = endEl.querySelector('.tl-end-zero-bar');
              if (zeroBar) zeroBar.remove();
            }
          }
        }
        const infoObj = {
          startPx: isEnd ? anchorPx : startPx,
          endPx: isEnd ? anchorPx : startPx + lenPx,
          cy: r.top + r.height / 2 - bounds.top + cyCapsuleOffset,
        };
        if (tid && !barInfo.has(tid)) barInfo.set(tid, infoObj);
        if (wid) barInfo.set(wid, infoObj);
        if (rid) barInfo.set(rid, infoObj);
      }

      let links = '';
      const linkedTracks = new Set();
      for (let bi = 0; bi < bars.length; bi++) {
        const b = bars[bi];
        const tid = b.getAttribute('data-bar') || '';
        if (!tid || linkedTracks.has(tid)) continue;
        linkedTracks.add(tid);
        const pid = b.getAttribute('data-parent-id') || '';
        const pwid = b.getAttribute('data-owner-work-id') || '';
        const par = (pid && barInfo.get(pid)) || (pwid && barInfo.get(pwid));
        const cur = barInfo.get(tid);
        if (!par || !cur) continue;
        if (cur.startPx > 9) {
          const x = Math.max(par.startPx + 2, cur.startPx - 9);
          if (x < cur.startPx - 2 && x <= par.endPx) {
            const dy = cur.cy - par.cy;
            const rad = Math.min(5, Math.abs(dy) / 2);
            const vEnd = dy >= 0 ? cur.cy - rad : cur.cy + rad;
            links +=
              '<path d="M' +
              x.toFixed(1) +
              ' ' +
              par.cy.toFixed(1) +
              ' V' +
              vEnd.toFixed(1) +
              ' Q' +
              x.toFixed(1) +
              ' ' +
              cur.cy.toFixed(1) +
              ' ' +
              (x + rad).toFixed(1) +
              ' ' +
              cur.cy.toFixed(1) +
              ' H' +
              cur.startPx.toFixed(1) +
              '"/>';
          }
        }
      }
      if (laneEl.__lastLinks !== links) {
        laneEl.__lastLinks = links;
        svg.innerHTML = links;
      }
    }
  }

  function syncTimelineStylePickerDom(style) {
    const mode = normalizeTimelineStyle(style);
    const pickerEl = $('timelineStylePicker');
    const triggerEl = $('timelineStyleSelect');
    const previewEl = $('timelineStyleTriggerPreview');
    const menuEl = $('timelineStyleMenu');
    const label = TL_STYLE_LABELS[mode] || mode;
    if (pickerEl) pickerEl.setAttribute('data-value', mode);
    if (triggerEl) {
      triggerEl.setAttribute('data-value', mode);
      triggerEl.setAttribute('aria-label', '时间线显示样式：' + label);
      triggerEl.setAttribute('title', '切换时间线速率样式（' + label + '）');
    }
    if (menuEl) {
      const opts = Array.from(menuEl.querySelectorAll('.tl-style-option'));
      for (let i = 0; i < opts.length; i++) {
        const o = opts[i];
        const isSel = o.getAttribute('data-style') === mode;
        o.setAttribute('aria-selected', isSel ? 'true' : 'false');
        o.classList.toggle('is-selected', isSel);
        if (isSel && previewEl) {
          const svgEl = o.querySelector('.tl-style-preview');
          if (svgEl) {
            previewEl.innerHTML = svgEl.outerHTML;
          }
        }
      }
    }
  }

  function closeTimelineStyleMenu(returnFocus) {
    const triggerEl = $('timelineStyleSelect');
    const menuEl = $('timelineStyleMenu');
    if (menuEl) menuEl.hidden = true;
    if (triggerEl) {
      triggerEl.setAttribute('aria-expanded', 'false');
      if (returnFocus && typeof triggerEl.focus === 'function') {
        triggerEl.focus();
      }
    }
  }

  function openTimelineStyleMenu(focusIndex) {
    const triggerEl = $('timelineStyleSelect');
    const menuEl = $('timelineStyleMenu');
    if (!menuEl || !triggerEl) return;
    menuEl.hidden = false;
    triggerEl.setAttribute('aria-expanded', 'true');
    const opts = Array.from(menuEl.querySelectorAll('.tl-style-option'));
    if (opts.length === 0) return;
    let idx = typeof focusIndex === 'number' ? focusIndex : opts.findIndex((o) => o.getAttribute('aria-selected') === 'true');
    if (idx < 0 || idx >= opts.length) idx = 0;
    if (typeof opts[idx].focus === 'function') opts[idx].focus();
  }

  function applyTimelineStyleSelection(rawStyle, notifyHost) {
    const nextStyle = normalizeTimelineStyle(rawStyle);
    currentTimelineStyle = nextStyle;
    syncTimelineStylePickerDom(nextStyle);
    hideTimelineTip();
    saveWebviewState();
    if (notifyHost) {
      vscode.postMessage({ type: 'setTimelineStyle', style: nextStyle });
    }
    if (currentState && currentState.timeline) {
      reconcileTimeline(currentState.timeline, true);
    } else {
      const sec = $('timelineSection');
      const chartEl = $('timelineChart');
      if (sec) sec.setAttribute('data-tl-style', nextStyle);
      if (chartEl) chartEl.setAttribute('data-tl-style', nextStyle);
    }
  }

  function syncTimelineUnitSwitchDom(unit) {
    const u = normalizeTimelineUnit(unit);
    const sw = $('timelineUnitSwitch');
    if (!sw) return;
    sw.setAttribute('data-value', u);
    for (const btn of Array.from(sw.querySelectorAll('.tl-unit-btn'))) {
      const val = btn.getAttribute('data-timeline-unit') || 'wpm';
      btn.setAttribute('aria-pressed', String(val === u));
    }
  }

  function applyTimelineUnitSelection(rawUnit, notifyHost) {
    const nextUnit = normalizeTimelineUnit(rawUnit);
    currentTimelineUnit = nextUnit;
    syncTimelineUnitSwitchDom(nextUnit);
    hideTimelineTip();
    saveWebviewState();
    if (notifyHost) {
      vscode.postMessage({ type: 'setTimelineUnit', unit: nextUnit });
    }
    if (currentState && currentState.timeline) {
      reconcileTimeline(currentState.timeline, true);
    } else {
      const sec = $('timelineSection');
      const chartEl = $('timelineChart');
      if (sec) sec.setAttribute('data-tl-unit', nextUnit);
      if (chartEl) chartEl.setAttribute('data-tl-unit', nextUnit);
    }
  }

  function reconcileTimeline(timeline, immediateGeometry) {
    const sec = $('timelineSection');
    const chartEl = $('timelineChart');
    const switchEl = $('timelineRangeSwitch');
    const legendEl = $('timelineLegend');
    const clockEl = $('timelineClock');
    const emptyEl = $('timelineEmptyWindow');
    const lanesEl = $('timelineLanes');
    if (!sec || !lanesEl) return;

    sec.setAttribute('data-tl-style', currentTimelineStyle);
    sec.setAttribute('data-tl-unit', currentTimelineUnit);
    if (chartEl) {
      chartEl.setAttribute('data-tl-style', currentTimelineStyle);
      chartEl.setAttribute('data-tl-unit', currentTimelineUnit);
    }
    syncTimelineStylePickerDom(currentTimelineStyle);
    syncTimelineUnitSwitchDom(currentTimelineUnit);

    if (!timeline || !timeline.hasTasksOverall) {
      sec.hidden = true;
      hideTimelineTip();
      tlRowMap.clear();
      tlLaneMap.clear();
      tlTipMap.clear();
      tlSegTipMap.clear();
      mainProfileCache.clear();
      heatGradCache.clear();
      return;
    }
    sec.hidden = false;
    currentTimelineWindowHours = Number(timeline.windowHours || 6);
    currentTimelineP95Wpm = computeTimelineP95RateClient(timeline);
    currentTimelineP95Quota = computeTimelineP95QuotaRateClient(timeline);

    if (switchEl) {
      for (const btn of Array.from(switchEl.children)) {
        const h = Number(btn.getAttribute('data-window-hours') || 0);
        btn.setAttribute('aria-pressed', String(h === currentTimelineWindowHours));
      }
    }

    if (legendEl && timeline.statusCounts) {
      const sc = timeline.statusCounts;
      const isGraphic = currentTimelineStyle !== 'color';
      const p95Label = isGraphic
        ? (currentTimelineUnit === 'quota_pct_hr'
            ? formatP95QuotaClient(currentTimelineP95Quota)
            : formatP95RateClient(currentTimelineP95Wpm))
        : '';
      const legSig = [
        currentTimelineStyle,
        currentTimelineUnit,
        p95Label,
        sc.completed || 0,
        sc.failed || 0,
        sc.cancelled || 0,
        sc.running || 0
      ].join(':');
      if (legendEl.__legSig !== legSig) {
        legendEl.__legSig = legSig;
        const rateMid = isGraphic
          ? '<span class="tl-leg-scale">满格 P95 ≈ <strong>' + p95Label + '</strong>（平方根）</span>'
          : (currentTimelineUnit === 'quota_pct_hr'
              ? '<span class="tl-leg-ramp" title="周额度 %/h（未校准池自动回退并标 tok）"><b class="tl-sw r1"></b><b class="tl-sw r2"></b><b class="tl-sw r3"></b><b class="tl-sw r4"></b><b class="tl-sw r5"></b><b class="tl-sw ru" title="未知"></b>周额度 %/h</span>'
              : '<span class="tl-leg-ramp" title="等效 token/min：1=<10k · 2=10–50k · 3=50–200k · 4=200–800k · 5=≥800k"><b class="tl-sw r1"></b><b class="tl-sw r2"></b><b class="tl-sw r3"></b><b class="tl-sw r4"></b><b class="tl-sw r5"></b><b class="tl-sw ru" title="未知"></b>速率</span>');
        legendEl.innerHTML =
          '<span class="tl-leg-cli" data-cli="claude"><i></i>Claude</span>' +
          '<span class="tl-leg-cli" data-cli="codex"><i></i>Codex</span>' +
          '<span class="tl-leg-cli" data-cli="agy"><i></i>agy</span>' +
          '<span class="tl-leg-sep" aria-hidden="true">|</span>' +
          rateMid +
          '<span class="tl-leg-overdue" title="超出预计时长（琥珀斜纹与边框叠加于速率之上）"><b class="tl-sw ov"></b>超时</span>' +
          '<span class="tl-leg-sep" aria-hidden="true">|</span>' +
          '<span class="tl-leg-glyph">✓ 完成 <strong>' + (sc.completed || 0) + '</strong></span>' +
          '<span class="tl-leg-glyph">✗ 失败 <strong>' + (sc.failed || 0) + '</strong></span>' +
          '<span class="tl-leg-glyph">⊘ 取消 <strong>' + (sc.cancelled || 0) + '</strong></span>' +
          '<span class="tl-leg-glyph">运行 <strong>' + (sc.running || 0) + '</strong></span>';
      }
    }

    if (clockEl) {
      const clkTxt = timeline.clockText || '';
      if (clockEl.__clkTxt !== clkTxt) {
        clockEl.__clkTxt = clkTxt;
        if (!clockEl.firstElementChild) {
          clockEl.innerHTML = svgHtml('queued') + '<span></span>';
        }
        if (clockEl.lastChild) {
          clockEl.lastChild.textContent = clkTxt;
        }
      }
    }

    renderTimelineTicksAndGrid(timeline);

    if (!timeline.hasVisibleTasks) {
      if (emptyEl) emptyEl.hidden = false;
      lanesEl.hidden = true;
      hideTimelineTip();
      tlRowMap.clear();
      tlLaneMap.clear();
      tlTipMap.clear();
      tlSegTipMap.clear();
      return;
    }

    if (emptyEl) emptyEl.hidden = true;
    lanesEl.hidden = false;

    const seenLanes = new Set();
    const seenRows = new Set();
    const desiredLaneChildren = [];
    if (tlGridEl) {
      desiredLaneChildren.push(tlGridEl);
    }

    for (const lane of (Array.isArray(timeline.lanes) ? timeline.lanes : [])) {
      seenLanes.add(lane.laneKey);
      const lrec = getOrCreateTimelineLane(lane.laneKey);
      if (lrec.capText.textContent !== lane.cardName) {
        lrec.capText.textContent = lane.cardName;
      }
      const rowEls = [];
      for (const r of (Array.isArray(lane.rows) ? lane.rows : [])) {
        seenRows.add(r.taskId);
        rowEls.push(patchTimelineRow(r).el);
      }
      reconcileChildOrder(lrec.rowsWrap, rowEls);
      desiredLaneChildren.push(lrec.el);
    }
    reconcileChildOrder(lanesEl, desiredLaneChildren);

    for (const [lk] of tlLaneMap.entries()) {
      if (!seenLanes.has(lk)) tlLaneMap.delete(lk);
    }
    for (const [tid, oldRec] of tlRowMap.entries()) {
      if (!seenRows.has(tid)) {
        for (const [oldSegId, oldBtn] of oldRec.segMap.entries()) {
          if (activeTooltipBtn === oldBtn) hideTimelineTip();
          tlSegTipMap.delete(oldSegId);
        }
        tlRowMap.delete(tid);
        tlTipMap.delete(tid);
      }
    }

    if (immediateGeometry) {
      if (tlGeomRafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(tlGeomRafId);
        tlGeomRafId = 0;
      }
      drawTimelineGeometry();
    } else {
      scheduleTimelineGeometry();
    }
  }

  function applyState(payload) {
    if (!payload || typeof payload !== 'object') return;
    currentState = payload;

    const scrollingEl = document.scrollingElement || document.documentElement;
    const prevScrollTop = scrollingEl ? scrollingEl.scrollTop : (window.scrollY || 0);
    const activeEl = document.activeElement;
    const activeRowId =
      activeEl &&
      activeEl.classList &&
      activeEl.classList.contains('row')
        ? activeEl.getAttribute('data-id')
        : null;
    const activeConvKey =
      activeEl &&
      activeEl.classList &&
      activeEl.classList.contains('conv-row')
        ? activeEl.getAttribute('data-node-key')
        : null;
    const activeSummaryKey =
      activeEl &&
      activeEl.classList &&
      activeEl.classList.contains('summary-row')
        ? activeEl.getAttribute('data-node-key')
        : null;
    const activeToggleKey =
      activeEl &&
      activeEl.classList &&
      activeEl.classList.contains('tree-toggle')
        ? activeEl.getAttribute('data-node-key')
        : null;
    const activeControlId = activeEl && activeEl.id ? activeEl.id : null;

    currentCompact = Boolean(payload.compact);
    currentFinishedExpanded = Boolean(payload.finishedExpanded);
    if (typeof payload.timelineWindowHours === 'number') {
      currentTimelineWindowHours = payload.timelineWindowHours;
    }
    if (typeof payload.timelineStyle === 'string') {
      currentTimelineStyle = normalizeTimelineStyle(payload.timelineStyle);
    }
    if (typeof payload.timelineUnit === 'string') {
      currentTimelineUnit = normalizeTimelineUnit(payload.timelineUnit);
    }
    if (payload.quota && typeof payload.quota.collapsed === 'boolean') {
      currentQuotaCollapsed = payload.quota.collapsed;
    }
    collapsedTaskSet.clear();
    if (Array.isArray(payload.collapsedTaskIds)) {
      for (const id of payload.collapsedTaskIds) {
        if (typeof id === 'string' && id) collapsedTaskSet.add(id);
      }
    }
    collapsedNodeKeySet.clear();
    if (Array.isArray(payload.collapsedNodeKeys)) {
      for (const k of payload.collapsedNodeKeys) {
        if (typeof k === 'string' && k) collapsedNodeKeySet.add(k);
      }
    }

    updateCompactButton();
    if ($('quotaSection') && payload.quota) {
      reconcileQuota(payload.quota);
    }
    if ($('timelineSection') && payload.timeline) {
      reconcileTimeline(payload.timeline);
    }

    // Incremental Roundtable reconciliation (only touch list DOM when revision/UI signature changes;
    // section collapse toggles independently so each table keeps its own expanded state)
    const rtSectionEl = $('roundtables');
    const rtHeadingEl = $('roundtablesHeading');
    const rtChevEl = $('roundtablesChevron');
    const rtListEl = $('roundtablesList');
    const rtCountEl = $('roundtablesCount');
    const rtSummaryEl = $('roundtablesSummary');
    if (rtSectionEl && rtListEl) {
      const nextRtSig = String(payload.roundtablesSignature || 'rt:0');
      const nextRtCount = Number(payload.roundtablesCount || 0);
      currentRoundtablesCollapsed = Boolean(payload.roundtablesCollapsed);
      if (
        typeof payload.roundtablesCollapsedOverride === 'boolean' ||
        payload.roundtablesCollapsedOverride === null
      ) {
        currentRoundtablesCollapsedOverride = payload.roundtablesCollapsedOverride;
      }
      rtSectionEl.hidden = nextRtCount <= 0;
      if (rtCountEl && rtCountEl.textContent !== String(nextRtCount)) {
        rtCountEl.textContent = String(nextRtCount);
      }
      if (rtSummaryEl) {
        const nextSummaryHtml = String(payload.roundtablesSummaryHtml || '');
        if (rtSummaryEl.dataset.summaryHtml !== nextSummaryHtml) {
          rtSummaryEl.dataset.summaryHtml = nextSummaryHtml;
          rtSummaryEl.innerHTML = nextSummaryHtml;
        }
        rtSummaryEl.hidden = !nextSummaryHtml;
      }
      rtSectionEl.classList.toggle('is-collapsed', currentRoundtablesCollapsed);
      if (rtHeadingEl) {
        rtHeadingEl.setAttribute('aria-expanded', String(!currentRoundtablesCollapsed));
        rtHeadingEl.setAttribute(
          'title',
          (currentRoundtablesCollapsed ? '展开' : '收起') + '圆桌讨论'
        );
      }
      if (rtChevEl) {
        rtChevEl.textContent = currentRoundtablesCollapsed ? '▸' : '▾';
      }
      rtListEl.hidden = currentRoundtablesCollapsed;
      if (rtSectionEl.dataset.rtSig !== nextRtSig) {
        rtSectionEl.dataset.rtSig = nextRtSig;
        rtListEl.innerHTML = nextRtCount > 0 ? String(payload.roundtablesHtml || '') : '';
      }
    }

    const seenTaskIds = new Set();
    const seenNodeKeys = new Set();

    // 1. Attention quick strip (non-duplicating jump shortcuts)
    const attRows = Array.isArray(payload.attentionRows) ? payload.attentionRows : [];
    const attEl = $('attention');
    const attCountEl = $('attentionCount');
    const attListEl = $('attentionList');
    const actionsEl = $('actions');
    const attHeadingEl = $('attentionHeading');
    const activeHeadingEl = $('activeHeading');

    if (attCountEl && attCountEl.textContent !== String(payload.attentionCount || 0)) {
      attCountEl.textContent = String(payload.attentionCount || 0);
    }
    const hasAttention = attRows.length > 0;
    if (attEl) {
      attEl.hidden = !hasAttention;
    }
    if (actionsEl) {
      const targetHeading = hasAttention ? attHeadingEl : activeHeadingEl;
      if (targetHeading && actionsEl.parentElement !== targetHeading) {
        targetHeading.appendChild(actionsEl);
      }
    }
    if (attListEl) {
      const desiredJumps = attRows.map((item) => patchJumpEntry(item));
      reconcileChildOrder(attListEl, desiredJumps);
      for (const [tid] of jumpEntryMap.entries()) {
        if (!attRows.some((r) => r.taskId === tid)) {
          jumpEntryMap.delete(tid);
        }
      }
    }

    // 2. Active count & W2 unified card tree
    const runCountEl = $('runningCount');
    if (runCountEl && runCountEl.textContent !== String(payload.runningCount || 0)) {
      runCountEl.textContent = String(payload.runningCount || 0);
    }
    const queueTotalEl = $('queueTotal');
    const queueValEl = $('queueCountValue');
    const queuedCount = Number(payload.queuedCount || 0);
    if (queueTotalEl) {
      queueTotalEl.hidden = queuedCount <= 0;
    }
    if (queueValEl && queueValEl.textContent !== String(queuedCount)) {
      queueValEl.textContent = String(queuedCount);
    }

    const groupsContainer = $('groups');
    const cardGroups = Array.isArray(payload.cardGroups) ? payload.cardGroups : [];
    const hasAnyActive =
      Number(payload.runningCount || 0) +
        Number(payload.queuedCount || 0) +
        Number(payload.attentionCount || 0) >
      0;

    const hasLiveConvs = cardGroups.some(
      (g) =>
        Array.isArray(g.nodes) &&
        g.nodes.some((n) => n && n.kind === 'conversation' && !n.isClosed)
    );

    if (groupsContainer) {
      if (cardGroups.length > 0) {
        const seenGroups = new Set();
        const desiredEls = [];
        if (!hasAnyActive && !hasLiveConvs) {
          desiredEls.push(getQuietNoticeEl());
        }
        for (const g of cardGroups) {
          seenGroups.add(g.groupKey);
          const grecord = getOrCreateGroup(g.groupKey);
          if (grecord.nameEl.textContent !== g.cardName) {
            grecord.nameEl.textContent = g.cardName;
          }
          if (grecord.nameEl.title !== g.cardName) {
            grecord.nameEl.title = g.cardName;
          }
          if (grecord.countEl.textContent !== String(g.totalCount)) {
            grecord.countEl.textContent = String(g.totalCount);
          }
          const nodeEls = (Array.isArray(g.nodes) ? g.nodes : []).map((node) =>
            reconcileTreeNode(node, seenTaskIds, seenNodeKeys)
          );
          reconcileChildOrder(grecord.treeEl, nodeEls);
          desiredEls.push(grecord.el);
        }
        reconcileChildOrder(groupsContainer, desiredEls);
        for (const [gKey] of groupMap.entries()) {
          if (!seenGroups.has(gKey)) {
            groupMap.delete(gKey);
          }
        }
      } else {
        const emptyKind =
          Number(payload.totalTaskCount || 0) > 0 ? 'quiet' : 'all-quiet';
        reconcileChildOrder(groupsContainer, [getEmptyStateEl(emptyKind)]);
        groupMap.clear();
      }
    }

    const finSection = $('finished');
    if (finSection) {
      finSection.hidden = true;
    }

    // Prune stale row/node entries no longer in monitor
    for (const [tid] of rowMap.entries()) {
      if (!seenTaskIds.has(tid)) {
        rowMap.delete(tid);
        taskCanSendMap.delete(tid);
        if (openMsgTaskId === tid) {
          closeMsgBox(tid, true);
        }
      }
    }
    for (const [nk] of nodeMap.entries()) {
      if (!seenNodeKeys.has(nk)) {
        nodeMap.delete(nk);
      }
    }
    for (const [nk] of convRowMap.entries()) {
      if (!seenNodeKeys.has(nk)) {
        convRowMap.delete(nk);
      }
    }
    for (const [nk] of summaryRowMap.entries()) {
      if (!seenNodeKeys.has(nk)) {
        summaryRowMap.delete(nk);
      }
    }

    // Focus/locate target or preserve focus & scrollTop
    const locateId =
      typeof payload.locateTaskId === 'string' && payload.locateTaskId
        ? payload.locateTaskId
        : null;
    if (locateId && rowMap.has(locateId)) {
      for (const rec of rowMap.values()) {
        rec.el.classList.remove('chosen');
      }
      const targetRow = rowMap.get(locateId).el;
      targetRow.classList.add('chosen');
      if (isElementVisible(targetRow)) {
        targetRow.focus({ preventScroll: true });
        if (typeof targetRow.scrollIntoView === 'function') {
          targetRow.scrollIntoView({ block: 'nearest' });
        }
      }
    } else if (activeRowId && rowMap.has(activeRowId)) {
      const targetRow = rowMap.get(activeRowId).el;
      if (isElementVisible(targetRow) && document.activeElement !== targetRow) {
        targetRow.focus({ preventScroll: true });
      }
    } else if (activeConvKey && convRowMap.has(activeConvKey)) {
      const targetConv = convRowMap.get(activeConvKey).el;
      if (isElementVisible(targetConv) && document.activeElement !== targetConv) {
        targetConv.focus({ preventScroll: true });
      }
    } else if (activeSummaryKey && summaryRowMap.has(activeSummaryKey)) {
      const targetSummary = summaryRowMap.get(activeSummaryKey).el;
      if (isElementVisible(targetSummary) && document.activeElement !== targetSummary) {
        targetSummary.focus({ preventScroll: true });
      }
    } else if (activeToggleKey && nodeMap.has(activeToggleKey)) {
      const targetToggle = nodeMap.get(activeToggleKey).toggleEl;
      if (isElementVisible(targetToggle) && document.activeElement !== targetToggle) {
        targetToggle.focus({ preventScroll: true });
      }
    } else if (activeControlId === 'compact' || activeControlId === 'finishedToggle') {
      const targetBtn = $(activeControlId);
      if (targetBtn && isElementVisible(targetBtn) && document.activeElement !== targetBtn) {
        targetBtn.focus({ preventScroll: true });
      }
    }
    if (!locateId && scrollingEl && scrollingEl.scrollTop !== prevScrollTop) {
      scrollingEl.scrollTop = prevScrollTop;
    }

    // One-shot pulse strictly for running tasks with real event deltas
    const pulseIds = Array.isArray(payload.pulseTaskIds) ? payload.pulseTaskIds : [];
    for (const pid of pulseIds) {
      const rec = rowMap.get(pid);
      if (rec && rec.el.classList.contains('running')) {
        triggerPulse(rec.statusIcon);
      }
    }

    saveWebviewState();
  }

  function setCompactLocal(next, notifyHost) {
    currentCompact = Boolean(next);
    updateCompactButton();
    saveWebviewState();
    if (notifyHost) {
      vscode.postMessage({
        type: 'toggleCompact',
        compact: currentCompact
      });
    }
  }

  function setNodeExpandedLocal(nodeKey, taskId, expanded, notifyHost) {
    if (!nodeKey) return;
    if (expanded) {
      collapsedNodeKeySet.delete(nodeKey);
      if (taskId) collapsedTaskSet.delete(taskId);
    } else {
      collapsedNodeKeySet.add(nodeKey);
      if (taskId) collapsedTaskSet.add(taskId);
    }
    const rec = nodeMap.get(nodeKey);
    if (rec) {
      if (rec.item) {
        rec.item.isExpanded = Boolean(expanded);
        if (rec.item.kind === 'conversation') {
          patchConversationRow(rec.item);
        } else if (rec.item.kind === 'finished_summary') {
          patchSummaryRow(rec.item);
        } else {
          patchRow(rec.item, rec.item.section || 'active');
        }
      }
      rec.toggleEl.setAttribute('aria-expanded', String(Boolean(expanded)));
      rec.childrenEl.hidden = !expanded;
    }
    saveWebviewState();
    if (notifyHost) {
      vscode.postMessage({
        type: 'toggleTreeNode',
        nodeKey,
        taskId: taskId || '',
        expanded: Boolean(expanded)
      });
    }
  }

  function collectInspection() {
    const docEl = document.documentElement;
    const scroller = document.scrollingElement || docEl;
    const scrollTop = scroller ? scroller.scrollTop : (window.scrollY || 0);
    const activeEl = document.activeElement;
    let activeTaskId = null;
    if (activeEl && typeof activeEl.getAttribute === 'function') {
      activeTaskId =
        activeEl.getAttribute('data-id') ||
        activeEl.getAttribute('data-toggle') ||
        activeEl.getAttribute('data-node-key') ||
        (typeof activeEl.closest === 'function'
          ? activeEl.closest('[data-id]')?.getAttribute('data-id') ||
            activeEl.closest('[data-node-key]')?.getAttribute('data-node-key') ||
            null
          : null);
    }
    const activeTag =
      activeEl && activeEl.tagName ? activeEl.tagName.toLowerCase() : null;

    const rowTokens = {};
    const visibleTaskIds = [];
    for (const rowEl of document.querySelectorAll('.row')) {
      const tid = rowEl.getAttribute('data-id');
      if (!tid) continue;
      rowTokens[tid] = Number(rowEl.__loaDomToken || 0);
      if (isElementVisible(rowEl)) {
        visibleTaskIds.push(tid);
      }
    }

    const collapsedTaskIds = [];
    for (const tBtn of document.querySelectorAll('.tree-toggle[aria-expanded="false"]')) {
      const tid = tBtn.getAttribute('data-task-id');
      if (tid) collapsedTaskIds.push(tid);
    }

    let runningAnimationCount = 0;
    if (typeof document.getAnimations === 'function') {
      const anims = document.getAnimations({ subtree: true });
      for (const anim of anims) {
        if (anim && anim.playState === 'running' && anim.animationName !== 's1-dot-pulse') {
          runningAnimationCount += 1;
        }
      }
    } else {
      runningAnimationCount = document.querySelectorAll('.status-icon.pulse').length;
    }

    const clientWidth = docEl ? docEl.clientWidth : 0;
    const scrollWidth = docEl ? docEl.scrollWidth : 0;
    const innerWidth =
      typeof window.innerWidth === 'number' && window.innerWidth > 0
        ? window.innerWidth
        : clientWidth;
    const clientHeight = docEl ? (docEl.clientHeight || 0) : 0;
    const scrollHeight = docEl ? (docEl.scrollHeight || 0) : 0;
    const overflowX = scrollWidth > clientWidth;
    const bodyEl = document.body;
    const bodyClass = bodyEl ? String(bodyEl.className || '') : '';
    const bodyCs =
      bodyEl && typeof window.getComputedStyle === 'function'
        ? window.getComputedStyle(bodyEl)
        : null;
    const backgroundColor =
      bodyCs && bodyCs.backgroundColor ? String(bodyCs.backgroundColor) : '';
    const foregroundColor =
      bodyCs && bodyCs.color ? String(bodyCs.color) : '';
    let maxRightEdge = 0;
    for (const el of document.querySelectorAll(
      '.row, .conv-row, .summary-row, .right, .duration, .state, .unread'
    )) {
      if (!isElementVisible(el) || typeof el.getBoundingClientRect !== 'function') {
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect && Number.isFinite(rect.right) && rect.right > maxRightEdge) {
        maxRightEdge = rect.right;
      }
    }
    const rightEdgeClipped =
      overflowX || (clientWidth > 0 && maxRightEdge > clientWidth + 0.5);

    let eventTimeVisibleCount = 0;
    for (const rowEl of document.querySelectorAll('.row')) {
      if (!isElementVisible(rowEl)) continue;
      const et = rowEl.querySelector('.event-time');
      if (!et) continue;
      const cs =
        typeof window.getComputedStyle === 'function'
          ? window.getComputedStyle(et)
          : null;
      if (cs && cs.display !== 'none' && isElementVisible(et)) {
        eventTimeVisibleCount += 1;
      }
    }

    return {
      scrollTop,
      activeTaskId,
      activeTag,
      finishedExpanded: currentFinishedExpanded,
      compact: currentCompact,
      collapsedTaskIds,
      rowTokens,
      visibleTaskIds,
      runningAnimationCount,
      rightEdgeClipped,
      maxRightEdge,
      innerWidth,
      clientWidth,
      scrollWidth,
      clientHeight,
      scrollHeight,
      overflowX,
      eventTimeVisibleCount,
      bodyClass,
      backgroundColor,
      foregroundColor
    };
  }

  function handleKeyDown(event) {
    const target = event.target;
    if (
      target &&
      typeof target.closest === 'function' &&
      target.closest('.msg-box, #rowContextMenu')
    ) {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        const msgBoxEl = target.closest('.msg-box');
        if (msgBoxEl) {
          event.preventDefault();
          event.stopPropagation();
          submitMsgBox(msgBoxEl.getAttribute('data-task-id') || '');
        }
      } else if (event.key === 'Escape') {
        const msgBoxEl = target.closest('.msg-box');
        if (msgBoxEl) {
          event.preventDefault();
          event.stopPropagation();
          closeMsgBox(msgBoxEl.getAttribute('data-task-id') || '', true);
        }
      }
      return;
    }
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) {
      return;
    }
    const current = document.activeElement || target;

    if (
      (event.key === 'Enter' || event.key === ' ') &&
      current &&
      current.classList
    ) {
      if (current.classList.contains('row')) {
        event.preventDefault();
        const taskId = current.getAttribute('data-id') || '';
        if (taskId) {
          vscode.postMessage({ type: 'openTask', taskId });
        }
        return;
      }
      if (current.classList.contains('summary-row')) {
        event.preventDefault();
        const nodeKey = current.getAttribute('data-node-key') || '';
        const expanded = current.getAttribute('aria-expanded') !== 'true';
        if (nodeKey) {
          setNodeExpandedLocal(nodeKey, '', expanded, true);
        }
        return;
      }
      if (current.id === 'roundtablesHeading') {
        event.preventDefault();
        event.stopPropagation();
        toggleRoundtablesSectionLocal();
        return;
      }
      if (current.classList.contains('conv-row')) {
        event.preventDefault();
        const sessionKey = current.getAttribute('data-session-key') || '';
        if (sessionKey) {
          vscode.postMessage({ type: 'openSession', sessionKey });
        }
        return;
      }
    }

    const focusableRows = Array.from(
      document.querySelectorAll('.row, .conv-row, .summary-row')
    ).filter((el) => isElementVisible(el));
    let index = focusableRows.indexOf(current);
    if (
      index < 0 &&
      current &&
      typeof current.closest === 'function' &&
      current.closest('.node-line')
    ) {
      const lineRow =
        current.closest('.row, .conv-row, .summary-row') ||
        current.closest('.node-line').querySelector('.row, .conv-row, .summary-row');
      if (lineRow) {
        index = focusableRows.indexOf(lineRow);
      }
    }

    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && focusableRows.length > 0) {
      event.preventDefault();
      const next =
        index < 0
          ? event.key === 'ArrowDown'
            ? 0
            : focusableRows.length - 1
          : Math.max(
              0,
              Math.min(
                focusableRows.length - 1,
                index + (event.key === 'ArrowDown' ? 1 : -1)
              )
            );
      focusableRows[next].focus({ preventScroll: true });
      if (typeof focusableRows[next].scrollIntoView === 'function') {
        focusableRows[next].scrollIntoView({ block: 'nearest' });
      }
      return;
    }

    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
      return;
    }
    const node =
      current && typeof current.closest === 'function'
        ? current.closest('.node')
        : null;
    if (!node || (index < 0 && !current.classList?.contains('tree-toggle'))) return;
    event.preventDefault();
    const nodeKey = node.getAttribute('data-node-key') || '';
    const rec = nodeKey ? nodeMap.get(nodeKey) : null;
    const taskId = rec && rec.item && rec.item.taskId ? rec.item.taskId : '';
    const hasToggle = rec && rec.toggleEl && rec.toggleEl.parentElement === rec.lineEl;

    if (event.key === 'ArrowRight' && hasToggle) {
      if (rec.toggleEl.getAttribute('aria-expanded') === 'false') {
        setNodeExpandedLocal(nodeKey, taskId, true, true);
      } else if (rec.childrenEl) {
        const childRows = Array.from(
          rec.childrenEl.querySelectorAll('.row, .conv-row, .summary-row')
        ).filter((el) => isElementVisible(el));
        if (childRows[0]) {
          childRows[0].focus({ preventScroll: true });
        }
      }
    } else if (event.key === 'ArrowLeft') {
      if (hasToggle && rec.toggleEl.getAttribute('aria-expanded') === 'true') {
        setNodeExpandedLocal(nodeKey, taskId, false, true);
      } else {
        const parentNode =
          node.parentElement && typeof node.parentElement.closest === 'function'
            ? node.parentElement.closest('.node')
            : null;
        if (parentNode) {
          const parentKey = parentNode.getAttribute('data-node-key') || '';
          const parentRec = parentKey ? nodeMap.get(parentKey) : null;
          const parentMain =
            parentRec && parentRec.lineEl ? parentRec.lineEl.children[1] : null;
          if (parentMain && isElementVisible(parentMain)) {
            parentMain.focus({ preventScroll: true });
          }
        }
      }
    }
  }

  function hideTimelineTip() {
    if (activeTooltipBtn) {
      activeTooltipBtn.classList.remove('linked');
      activeTooltipBtn = null;
    }
    activeTooltipBucketIdx = null;
    const tip = $('timelineTip');
    if (tip && !tip.hidden) tip.hidden = true;
  }

  function showTimelineTipForTarget(el, bucketIdx) {
    const tip = $('timelineTip');
    if (!tip || !el) return;
    const segId = el.getAttribute('data-seg-id') || '';
    const barId = el.getAttribute('data-bar') || '';
    let text =
      (typeof el.__tipText === 'string' && el.__tipText) ||
      (segId && tlSegTipMap.get(segId)) ||
      (barId && tlTipMap.get(barId)) ||
      '';
    if (currentTimelineUnit === 'quota_pct_hr' && el.__rowRef && el.__rowRef.hasQuotaCalibration === false) {
      const fbReason = el.__rowRef.quotaFallbackReason || '该时段配额池未校准';
      text = (text ? text + '\\n' : '') + '单位回退：' + fbReason + '，当前按 等效 token/min 显示';
    }
    if (currentTimelineStyle !== 'color') {
      const hp = el.__heatProfile;
      if (
        bucketIdx !== null &&
        bucketIdx !== undefined &&
        hp &&
        Array.isArray(hp.buckets) &&
        hp.buckets[bucketIdx]
      ) {
        const b = hp.buckets[bucketIdx];
        const stepSec = Math.max(1, hp.bucketStepSec || 300);
        const bStart = Number(b[0]) * 1000;
        const bEnd = bStart + stepSec * 1000;
        const wt = Number(b[1]) || 0;
        const wpm = wt / (stepSec / 60);
        const qph = convertBucketToQuotaPctPerHourClient(wt, typeof b[2] === 'number' ? b[2] : null, stepSec, hp);
        const useQuotaCap = currentTimelineUnit === 'quota_pct_hr' && typeof qph === 'number' && qph > 0;
        const pct = useQuotaCap
          ? Math.round((qph / Math.max(TL_P95_FLOOR_QUOTA, currentTimelineP95Quota)) * 100)
          : Math.round((wpm / Math.max(TL_P95_FLOOR_WPM, currentTimelineP95Wpm)) * 100);
        const overNote = pct > 100 ? ' · 超出满格 +' + (pct - 100) + '%' : '';
        const bothRates = (typeof qph === 'number' && Number.isFinite(qph) && qph > 0)
          ? formatP95QuotaClient(qph) + ' · ' + formatP95RateClient(wpm)
          : formatP95RateClient(wpm);
        text =
          (text ? text + '\\n' : '') +
          '当前桶 ' + formatLocalHHMMClient(bStart) + '–' + formatLocalHHMMClient(bEnd) +
          ' · ' + bothRates + '（' + pct + '% 满格' + overNote + '）';
      } else if (
        (!hp || !Array.isArray(hp.buckets) || hp.buckets.length === 0) &&
        el.__segRef &&
        el.__segRef.visualKind !== 'queued' &&
        el.__segRef.consumption &&
        typeof el.__segRef.consumption.weightedTokensPerMin === 'number' &&
        el.__segRef.consumption.weightedTokensPerMin > 0
      ) {
        const wpm = el.__segRef.consumption.weightedTokensPerMin;
        const qph = el.__segRef.consumption.quotaPctPerHour;
        const useQuotaCap = currentTimelineUnit === 'quota_pct_hr' && typeof qph === 'number' && qph > 0;
        const pct = useQuotaCap
          ? Math.round((qph / Math.max(TL_P95_FLOOR_QUOTA, currentTimelineP95Quota)) * 100)
          : Math.round((wpm / Math.max(TL_P95_FLOOR_WPM, currentTimelineP95Wpm)) * 100);
        text = (text ? text + '\\n' : '') + '全程均值占比 ' + pct + '% 满格（斜纹胶囊）';
      }
    }
    if (!text) return;
    if (activeTooltipBtn && activeTooltipBtn !== el) {
      activeTooltipBtn.classList.remove('linked');
    }
    activeTooltipBtn = el;
    activeTooltipBucketIdx = bucketIdx !== undefined ? bucketIdx : null;
    el.classList.add('linked');
    tip.textContent = text;
    tip.hidden = false;
    if (typeof el.getBoundingClientRect === 'function' && tip.style) {
      const r = el.getBoundingClientRect();
      const vw = typeof window.innerWidth === 'number' ? window.innerWidth : 414;
      const vh = typeof window.innerHeight === 'number' ? window.innerHeight : 700;
      const tipW = tip.offsetWidth || 220;
      const tipH = tip.offsetHeight || 100;
      tip.style.left = Math.max(8, Math.min(r.left, vw - tipW - 9)) + 'px';
      tip.style.top =
        (r.bottom + tipH + 9 < vh
          ? r.bottom + 6
          : Math.max(4, r.top - tipH - 6)) + 'px';
    }
  }

  $('shell').addEventListener('input', (event) => {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    if (target.classList && target.classList.contains('msg-input')) {
      const tid = target.getAttribute('data-task-id') || '';
      const box = tid ? msgBoxMap.get(tid) : null;
      if (box) updateMsgCounter(box);
    }
  });

  $('shell').addEventListener('contextmenu', (event) => {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    if (target.closest('.msg-box')) return;
    const rowEl = target.closest('.row');
    if (rowEl) {
      const tid = rowEl.getAttribute('data-id') || '';
      if (tid) {
        event.preventDefault();
        event.stopPropagation();
        openRowMenuAt(event.clientX, event.clientY, tid);
      }
    }
  });

  $('shell').addEventListener('click', (event) => {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;

    const msgSendBtn = target.closest('.msg-send-btn');
    if (msgSendBtn) {
      event.preventDefault();
      event.stopPropagation();
      submitMsgBox(msgSendBtn.getAttribute('data-task-id') || '');
      return;
    }

    const msgCancelBtn = target.closest('.msg-cancel-btn');
    if (msgCancelBtn) {
      event.preventDefault();
      event.stopPropagation();
      closeMsgBox(msgCancelBtn.getAttribute('data-task-id') || '', true);
      return;
    }

    if (target.closest('.msg-box')) {
      event.stopPropagation();
      return;
    }

    const roundToggleBtn = target.closest('.row-round-toggle');
    if (roundToggleBtn) {
      event.preventDefault();
      event.stopPropagation();
      vscode.postMessage({
        type: 'toggleWorkRounds',
        workId: roundToggleBtn.getAttribute('data-work-id') || '',
        taskId: roundToggleBtn.getAttribute('data-task-id') || ''
      });
      return;
    }

    const roundResBtn = target.closest('.round-result-btn');
    if (roundResBtn) {
      event.preventDefault();
      event.stopPropagation();
      vscode.postMessage({
        type: 'viewRoundResult',
        roundId: roundResBtn.getAttribute('data-round-id') || '',
        taskId: roundResBtn.getAttribute('data-task-id') || '',
        workId: roundResBtn.getAttribute('data-work-id') || ''
      });
      return;
    }

    const msgBtn = target.closest('.row-msg-btn');
    if (msgBtn) {
      event.preventDefault();
      event.stopPropagation();
      hideRowMenu();
      openMsgBox(msgBtn.getAttribute('data-task-id') || '');
      return;
    }

    const moreBtn = target.closest('.row-more-btn');
    if (moreBtn) {
      event.preventDefault();
      event.stopPropagation();
      openRowMenuForButton(moreBtn, moreBtn.getAttribute('data-task-id') || '');
      return;
    }

    hideRowMenu();

    const gearBtn = target.closest('.gear-btn');
    if (gearBtn) {
      event.preventDefault();
      event.stopPropagation();
      vscode.postMessage({ type: 'openSettings' });
      return;
    }

    const quotaToggle = target.closest('#quotaToggle');
    if (quotaToggle) {
      event.preventDefault();
      event.stopPropagation();
      currentQuotaCollapsed = !currentQuotaCollapsed;
      quotaToggle.setAttribute('aria-expanded', String(!currentQuotaCollapsed));
      const rowsEl = $('quotaRows');
      if (rowsEl) rowsEl.hidden = currentQuotaCollapsed;
      saveWebviewState();
      vscode.postMessage({
        type: 'toggleQuotaCollapsed',
        collapsed: currentQuotaCollapsed
      });
      return;
    }

    const rtSecHdr = target.closest('#roundtablesHeading');
    if (rtSecHdr) {
      event.preventDefault();
      event.stopPropagation();
      toggleRoundtablesSectionLocal();
      return;
    }

    const unitBtn = target.closest('.tl-unit-btn');
    if (unitBtn) {
      event.preventDefault();
      event.stopPropagation();
      const nextUnit = normalizeTimelineUnit(unitBtn.getAttribute('data-timeline-unit'));
      applyTimelineUnitSelection(nextUnit, true);
      return;
    }

    const rangeBtn = target.closest('.tl-range-btn');
    if (rangeBtn) {
      event.preventDefault();
      event.stopPropagation();
      const hours = Number(rangeBtn.getAttribute('data-window-hours') || 6);
      if (hours === 1 || hours === 6 || hours === 24) {
        currentTimelineWindowHours = hours;
        const switchEl = $('timelineRangeSwitch');
        if (switchEl) {
          for (const b of Array.from(switchEl.children)) {
            b.setAttribute('aria-pressed', String(b === rangeBtn));
          }
        }
        saveWebviewState();
        vscode.postMessage({ type: 'setTimelineWindow', hours });
      }
      return;
    }

    const tlDeadlineTick = target.closest('.tl-deadline-tick');
    if (tlDeadlineTick) {
      event.preventDefault();
      event.stopPropagation();
      hideTimelineTip();
      const tid = tlDeadlineTick.getAttribute('data-deadline-task-id') || '';
      if (tid) {
        vscode.postMessage({ type: 'locateTask', taskId: tid });
      }
      return;
    }

    const tlBar = target.closest('.tl-bar');
    if (tlBar) {
      event.preventDefault();
      event.stopPropagation();
      hideTimelineTip();
      const tid = tlBar.getAttribute('data-bar') || '';
      const wid = tlBar.getAttribute('data-work-id') || '';
      const rid = tlBar.getAttribute('data-round-id') || '';
      const isMulti = tlBar.getAttribute('data-multi-seg') === '1' || (rid && rid !== tid);
      if (tid || wid || rid) {
        vscode.postMessage(
          isMulti
            ? {
                type: 'locateTask',
                taskId: tid,
                workId: wid,
                roundId: rid
              }
            : { type: 'locateTask', taskId: tid }
        );
      }
      return;
    }

    const unpricedBtn = target.closest('.price-unpriced-btn');
    if (unpricedBtn) {
      event.preventDefault();
      event.stopPropagation();
      const tid = unpricedBtn.getAttribute('data-unpriced-task-id') || '';
      const mapped = tid ? unpricedLinkMap.get(tid) : null;
      const deepLink = mapped || {
        section: 'usage',
        provider: unpricedBtn.getAttribute('data-provider') || undefined,
        model: unpricedBtn.getAttribute('data-model') || undefined
      };
      vscode.postMessage({ type: 'openSettings', deepLink });
      return;
    }

    const permBtn = target.closest('.perm-link');
    if (permBtn) {
      event.preventDefault();
      event.stopPropagation();
      const tid = permBtn.getAttribute('data-perm-task-id') || '';
      const deepLink = (tid ? permLinkMap.get(tid) : null) || {
        section: 'permissions'
      };
      vscode.postMessage({ type: 'openSettings', deepLink });
      return;
    }

    const compactBtn = target.closest('#compact');
    if (compactBtn) {
      event.preventDefault();
      event.stopPropagation();
      setCompactLocal(!currentCompact, true);
      return;
    }

    const finToggle = target.closest('#finishedToggle');
    if (finToggle) {
      event.preventDefault();
      event.stopPropagation();
      vscode.postMessage({
        type: 'toggleFinished',
        expanded: !currentFinishedExpanded
      });
      return;
    }

    const jumpBtn = target.closest('.attention-jump');
    if (jumpBtn) {
      event.preventDefault();
      event.stopPropagation();
      const tid = jumpBtn.getAttribute('data-jump-task-id') || '';
      if (tid) {
        vscode.postMessage({ type: 'locateTask', taskId: tid });
      }
      return;
    }

    const treeToggle = target.closest('[data-toggle]');
    if (treeToggle) {
      event.preventDefault();
      event.stopPropagation();
      const nodeKey = treeToggle.getAttribute('data-node-key') || '';
      const taskId = treeToggle.getAttribute('data-task-id') || '';
      if (nodeKey) {
        const expanded = treeToggle.getAttribute('aria-expanded') !== 'true';
        setNodeExpandedLocal(nodeKey, taskId, expanded, true);
      }
      return;
    }

    const sumRow = target.closest('.summary-row');
    if (sumRow) {
      event.preventDefault();
      event.stopPropagation();
      const nodeKey = sumRow.getAttribute('data-node-key') || '';
      if (nodeKey) {
        const expanded = sumRow.getAttribute('aria-expanded') !== 'true';
        setNodeExpandedLocal(nodeKey, '', expanded, true);
      }
      return;
    }

    const convRow = target.closest('.conv-row');
    if (convRow) {
      const sessionKey = convRow.getAttribute('data-session-key') || '';
      if (sessionKey) {
        vscode.postMessage({ type: 'openSession', sessionKey });
      }
      return;
    }

    const rowEl = target.closest('.row');
    if (rowEl) {
      const taskId = rowEl.getAttribute('data-id') || '';
      if (taskId) {
        vscode.postMessage({ type: 'openTask', taskId });
      }
    }
  });

  const rowMenuEl = $('rowContextMenu');
  if (rowMenuEl) {
    rowMenuEl.addEventListener('click', (event) => {
      event.stopPropagation();
      const t = event.target;
      if (!t || typeof t.closest !== 'function') return;
      const itemBtn = t.closest('.ctx-item');
      if (!itemBtn) return;
      const act = itemBtn.getAttribute('data-ctx-action') || '';
      const tid = menuTaskId;
      hideRowMenu();
      if (!tid) return;
      if (act === 'openMsgBox') {
        openMsgBox(tid);
      } else if (act === 'openTask') {
        vscode.postMessage({ type: 'openTask', taskId: tid });
      }
    });
  }

  document.addEventListener('click', (event) => {
    const t = event && event.target;
    if (t && typeof t.closest === 'function') {
      const rtActEl = t.closest('[data-act^="roundtable"]');
      if (rtActEl) {
        if (rtActEl.id === 'roundtablesHeading') {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        vscode.postMessage({
          type: rtActEl.dataset.act || '',
          rtId: rtActEl.dataset.rt || '',
          tab: rtActEl.dataset.tab || '',
          participant: rtActEl.dataset.participant || '',
          taskId: rtActEl.dataset.task || '',
          cmd: rtActEl.dataset.cmd || ''
        });
        return;
      }
      if (t.closest('#rowContextMenu') || t.closest('.row-more-btn')) {
        return;
      }
    }
    hideRowMenu();
  });

  const tlStyleTriggerEl = $('timelineStyleSelect');
  const tlStyleMenuEl = $('timelineStyleMenu');
  if (tlStyleTriggerEl && tlStyleMenuEl) {
    tlStyleTriggerEl.addEventListener('click', (event) => {
      event.stopPropagation();
      if (tlStyleMenuEl.hidden) {
        openTimelineStyleMenu();
      } else {
        closeTimelineStyleMenu(false);
      }
    });
    tlStyleTriggerEl.addEventListener('keydown', (event) => {
      const k = event && event.key;
      if (k === 'ArrowDown' || k === 'Enter' || k === ' ') {
        event.preventDefault();
        event.stopPropagation();
        openTimelineStyleMenu();
      } else if (k === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        const opts = Array.from(tlStyleMenuEl.querySelectorAll('.tl-style-option'));
        openTimelineStyleMenu(Math.max(0, opts.length - 1));
      } else if (k === 'Escape' && !tlStyleMenuEl.hidden) {
        event.preventDefault();
        event.stopPropagation();
        closeTimelineStyleMenu(true);
      }
    });
    tlStyleMenuEl.addEventListener('click', (event) => {
      const t = event && event.target;
      const opt = t && typeof t.closest === 'function' ? t.closest('.tl-style-option') : null;
      if (!opt) return;
      event.stopPropagation();
      const chosen = opt.getAttribute('data-style') || 'color';
      closeTimelineStyleMenu(true);
      applyTimelineStyleSelection(chosen, true);
    });
    tlStyleMenuEl.addEventListener('keydown', (event) => {
      const k = event && event.key;
      const opts = Array.from(tlStyleMenuEl.querySelectorAll('.tl-style-option'));
      if (opts.length === 0) return;
      const curIdx = opts.indexOf(document.activeElement);
      if (k === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        const nextIdx = curIdx >= 0 ? (curIdx + 1) % opts.length : 0;
        if (typeof opts[nextIdx].focus === 'function') opts[nextIdx].focus();
      } else if (k === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        const prevIdx = curIdx >= 0 ? (curIdx - 1 + opts.length) % opts.length : opts.length - 1;
        if (typeof opts[prevIdx].focus === 'function') opts[prevIdx].focus();
      } else if (k === 'Home') {
        event.preventDefault();
        event.stopPropagation();
        if (typeof opts[0].focus === 'function') opts[0].focus();
      } else if (k === 'End') {
        event.preventDefault();
        event.stopPropagation();
        if (typeof opts[opts.length - 1].focus === 'function') opts[opts.length - 1].focus();
      } else if (k === 'Enter' || k === ' ') {
        event.preventDefault();
        event.stopPropagation();
        const chosenOpt = curIdx >= 0 ? opts[curIdx] : opts[0];
        const chosen = chosenOpt.getAttribute('data-style') || 'color';
        closeTimelineStyleMenu(true);
        applyTimelineStyleSelection(chosen, true);
      } else if (k === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeTimelineStyleMenu(true);
      } else if (k === 'Tab') {
        closeTimelineStyleMenu(false);
      }
    });
    document.addEventListener('click', (event) => {
      if (tlStyleMenuEl.hidden) return;
      const t = event && event.target;
      if (t && typeof t.closest === 'function' && t.closest('#timelineStylePicker')) return;
      closeTimelineStyleMenu(false);
    });
  }

  if (typeof ResizeObserver === 'function' && $('timelineChart')) {
    const tlResizeObserver = new ResizeObserver(() => {
      if (tlResizeRafId) return;
      const runResize = () => {
        tlResizeRafId = 0;
        if (currentState && currentState.timeline) {
          scheduleTimelineGeometry();
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        tlResizeRafId = requestAnimationFrame(runResize);
      } else {
        runResize();
      }
    });
    tlResizeObserver.observe($('timelineChart'));
  }

  document.addEventListener('pointerover', (event) => {
    const t = event && event.target;
    if (!t || typeof t.closest !== 'function') return;
    const bar = t.closest('.tl-bar');
    if (!bar) {
      if (activeTooltipBtn) hideTimelineTip();
      return;
    }
    const bucketEl = t.closest('[data-bucket-idx]');
    const bucketIdx = bucketEl ? Number(bucketEl.getAttribute('data-bucket-idx')) : null;
    const safeIdx = Number.isFinite(bucketIdx) ? bucketIdx : null;
    if (bar === activeTooltipBtn && safeIdx === activeTooltipBucketIdx) return;
    showTimelineTipForTarget(bar, safeIdx);
  });
  document.addEventListener('pointerout', (event) => {
    const t = event && event.target;
    if (!t || typeof t.closest !== 'function') return;
    const bar = t.closest('.tl-bar');
    if (!bar) return;
    const rel = event.relatedTarget;
    if (rel && typeof bar.contains === 'function' && bar.contains(rel)) return;
    if (bar === activeTooltipBtn) hideTimelineTip();
  });
  document.addEventListener('keydown', (event) => {
    if (event && event.key === 'Escape') {
      hideTimelineTip();
      hideRowMenu();
      closeTimelineStyleMenu(false);
    }
    handleKeyDown(event);
  });
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('scroll', hideTimelineTip, { passive: true });
    window.addEventListener('resize', () => {
      if (tlResizeRafId) return;
      const runResize = () => {
        tlResizeRafId = 0;
        if (currentState && currentState.timeline) {
          renderTimelineTicksAndGrid(currentState.timeline);
          scheduleTimelineGeometry();
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        tlResizeRafId = requestAnimationFrame(runResize);
      } else {
        runResize();
      }
    });
  }

  window.addEventListener('message', (event) => {
    const msg = event && event.data;
    if (!msg) return;
    if (msg.type === 'state' && msg.payload) {
      applyState(msg.payload);
    } else if (msg.type === 'elapsed' && msg.payload) {
      if (currentState && msg.payload.timeline) {
        currentState = { ...currentState, version: msg.payload.version, timeline: msg.payload.timeline };
      }
      if (msg.payload.convElapsed && typeof msg.payload.convElapsed === 'object') {
        for (const [nk, txt] of Object.entries(msg.payload.convElapsed)) {
          const ce = convRowMap.get(nk);
          if (ce && ce.elapsedEl) {
            const s = String(txt || '');
            ce.elapsedEl.hidden = !s;
            if (s && ce.elapsedEl.textContent !== s) {
              ce.elapsedEl.textContent = s;
            }
          }
        }
      }
      if ($('timelineSection') && msg.payload.timeline) {
        reconcileTimeline(msg.payload.timeline);
      }
    } else if (msg.type === 'taskMessageResult') {
      const tid = String(msg.taskId || '');
      const box = tid ? msgBoxMap.get(tid) : null;
      if (box) {
        box.submitting = false;
        box.sendBtn.disabled = false;
        box.sendBtn.textContent = '发送';
        if (msg.ok) {
          closeMsgBox(tid, true);
        } else if (msg.cancelled) {
          box.errEl.hidden = true;
          if (typeof box.inputEl.focus === 'function') {
            box.inputEl.focus({ preventScroll: true });
          }
        } else {
          box.errEl.textContent = String(msg.message || '发送消息失败');
          box.errEl.hidden = false;
        }
      }
    } else if (msg.type === 'focusWebview') {
      if (typeof window.focus === 'function') {
        window.focus();
      }
    } else if (msg.type === 'scrollToTop') {
      const scroller = document.scrollingElement || document.documentElement;
      if (scroller) scroller.scrollTop = 0;
      if (typeof window.scrollTo === 'function') window.scrollTo(0, 0);
    } else if (msg.type === 'measureLayout') {
      const docEl = document.documentElement;
      const shell = $('shell');
      vscode.postMessage({
        type: 'layoutMetrics',
        metrics: {
          innerWidth: window.innerWidth,
          clientWidth: docEl ? docEl.clientWidth : 0,
          scrollWidth: docEl ? docEl.scrollWidth : 0,
          rootScrollWidth: shell ? shell.scrollWidth : 0,
          overflowX: Boolean(docEl && docEl.scrollWidth > docEl.clientWidth)
        }
      });
    } else if (msg.type === 'inspectDom') {
      vscode.postMessage({
        type: 'domInspection',
        inspection: collectInspection()
      });
    } else if (msg.type === 'webviewTestAction') {
      const action = String(msg.action || '');
      if (action === 'scroll') {
        const val = Number(msg.scrollTop || 0);
        const scroller = document.scrollingElement || document.documentElement;
        if (scroller) scroller.scrollTop = val;
        if (typeof window.scrollTo === 'function') window.scrollTo(0, val);
      } else if (action === 'focusTask') {
        const tid = String(msg.taskId || '');
        const entry = rowMap.get(tid);
        const target =
          (entry && entry.el) ||
          (convRowMap.get(tid) && convRowMap.get(tid).el) ||
          (summaryRowMap.get(tid) && summaryRowMap.get(tid).el) ||
          null;
        if (target && isElementVisible(target)) {
          target.focus({ preventScroll: true });
        }
      } else if (action === 'keydown') {
        const key = String(msg.key || '');
        const active =
          document.activeElement && document.activeElement !== document.body
            ? document.activeElement
            : document;
        if (typeof KeyboardEvent === 'function') {
          active.dispatchEvent(
            new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
          );
        } else {
          handleKeyDown({
            key,
            target: active,
            ctrlKey: false,
            altKey: false,
            metaKey: false,
            shiftKey: false,
            preventDefault: function () {}
          });
        }
      } else if (action === 'toggleCompact') {
        const next =
          typeof msg.compact === 'boolean' ? msg.compact : !currentCompact;
        setCompactLocal(next, true);
      } else if (action === 'toggleFinished') {
        const next =
          typeof msg.expanded === 'boolean'
            ? msg.expanded
            : !currentFinishedExpanded;
        currentFinishedExpanded = next;
        vscode.postMessage({
          type: 'toggleFinished',
          expanded: next
        });
      } else if (action === 'toggleNode') {
        const tid = String(msg.taskId || '');
        if (tid) {
          const nk = tid.includes(':') ? tid : ('task:' + tid);
          const next =
            typeof msg.expanded === 'boolean'
              ? msg.expanded
              : collapsedNodeKeySet.has(nk);
          setNodeExpandedLocal(nk, tid.includes(':') ? '' : tid, next, true);
        }
      }
      vscode.postMessage({
        type: 'webviewTestActionDone',
        requestId: Number(msg.requestId || 0)
      });
    }
  });

  applyState(INITIAL_STATE);
  vscode.postMessage({ type: 'ready' });
})();
</script>
</body>
</html>`;
  }

  close(): void {
    this.stopElapsedTimer();
    this.stopUsageTimer();
    if (this.promptRefreshTimer) {
      clearTimeout(this.promptRefreshTimer);
      this.promptRefreshTimer = null;
    }
    this.clearPanelBindings();
    if (this.panel) {
      const p = this.panel;
      this.panel = null;
      try {
        p.dispose();
      } catch {
        // Ignore panel disposal errors.
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.scoreAsksRefreshTimer) {
      clearTimeout(this.scoreAsksRefreshTimer);
      this.scoreAsksRefreshTimer = null;
    }
    this.unreadSub?.dispose();
    this.unreadSub = null;
    if (this.ownsUnreadStore) {
      this.unreadStore.dispose();
    }
    this.close();
  }
}
