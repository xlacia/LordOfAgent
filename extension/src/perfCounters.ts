/**
 * Test-only performance instrumentation counters (Audit §20.4).
 * Zero overhead when disabled (only enabled explicitly in tests or via LORDOFAGENT_PERF_COUNTERS=1).
 */

export interface PerfCounterSnapshot {
  stateSnapshotReads: number;
  stateSnapshotBytes: number;
  stateSnapshotCacheHits: number;
  hubLaunchesTotal: number;
  hubLaunchesByCmd: Record<string, number>;
  latestPromptReads: number;
  latestPromptBytes: number;
  latestPromptCacheHits: number;
  sidebarBodyBuilds: number;
  sidebarBodyPosts: number;
  sidebarHiddenSkips: number;
  sidebarUnchangedSkips: number;
  previewProcessCalls: number;
  attachOptionsCalls: number;
  readonlyDocsCached: number;
  readonlyDocsEvicted: number;
  handoverPollRuns: number;
  focusStateWritesSkipped: number;
  flashClaimsSkipped: number;
}

interface GlobalPerfState {
  enabled: boolean;
  counters: PerfCounterSnapshot;
}

function createEmptyCounters(): PerfCounterSnapshot {
  return {
    stateSnapshotReads: 0,
    stateSnapshotBytes: 0,
    stateSnapshotCacheHits: 0,
    hubLaunchesTotal: 0,
    hubLaunchesByCmd: {},
    latestPromptReads: 0,
    latestPromptBytes: 0,
    latestPromptCacheHits: 0,
    sidebarBodyBuilds: 0,
    sidebarBodyPosts: 0,
    sidebarHiddenSkips: 0,
    sidebarUnchangedSkips: 0,
    previewProcessCalls: 0,
    attachOptionsCalls: 0,
    readonlyDocsCached: 0,
    readonlyDocsEvicted: 0,
    handoverPollRuns: 0,
    focusStateWritesSkipped: 0,
    flashClaimsSkipped: 0,
  };
}

const GLOBAL_PERF_KEY = "__LOA_PERF_COUNTERS_V92__";

function getGlobalPerfState(): GlobalPerfState {
  const g = globalThis as unknown as Record<string, GlobalPerfState | undefined>;
  if (!g[GLOBAL_PERF_KEY]) {
    g[GLOBAL_PERF_KEY] = {
      enabled: (process.env.LORDOFAGENT_PERF_COUNTERS ?? "").trim() === "1",
      counters: createEmptyCounters(),
    };
  }
  return g[GLOBAL_PERF_KEY]!;
}

export function enablePerfCounters(
  enabled = true,
  opts?: { reset?: boolean }
): void {
  const st = getGlobalPerfState();
  st.enabled = Boolean(enabled);
  if (opts?.reset) {
    st.counters = createEmptyCounters();
  }
}

export function isPerfCountersEnabled(): boolean {
  return getGlobalPerfState().enabled;
}

export function resetPerfCounters(): void {
  getGlobalPerfState().counters = createEmptyCounters();
}

export function getPerfCounters(): PerfCounterSnapshot {
  const c = getGlobalPerfState().counters;
  return {
    ...c,
    hubLaunchesByCmd: { ...c.hubLaunchesByCmd },
  };
}

export type NumericPerfCounterKey = Exclude<
  keyof PerfCounterSnapshot,
  "hubLaunchesByCmd"
>;

export function recordPerfCounter(
  key: NumericPerfCounterKey,
  delta = 1
): void {
  const st = getGlobalPerfState();
  if (!st.enabled) {
    return;
  }
  st.counters[key] += delta;
}

export function recordHubLaunch(args: readonly string[]): void {
  const st = getGlobalPerfState();
  if (!st.enabled) {
    return;
  }
  const counters = st.counters;
  counters.hubLaunchesTotal += 1;
  const cmdParts: string[] = [];
  for (let i = 0; i < args.length && cmdParts.length < 2; i++) {
    const tok = args[i];
    if (tok === "--json" || tok === "--dry-run" || tok === "--apply") {
      continue;
    }
    if (
      tok === "--state-dir" ||
      tok === "--config-dir" ||
      tok === "--runtime-dir"
    ) {
      i += 1;
      continue;
    }
    if (tok.startsWith("-")) {
      continue;
    }
    cmdParts.push(tok);
  }
  const cmdKey = cmdParts.join(" ") || "unknown";
  counters.hubLaunchesByCmd[cmdKey] =
    (counters.hubLaunchesByCmd[cmdKey] ?? 0) + 1;
  if (cmdKey === "preview") {
    counters.previewProcessCalls += 1;
  } else if (cmdKey === "attach-options") {
    counters.attachOptionsCalls += 1;
  }
}
