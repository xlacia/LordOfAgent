import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { CardWindowMembershipTracker } from "./cardWindowTracker";
import {
  CloseTerminalOptions,
  HubClient,
  HubTargetConfigSnapshot,
} from "./hubClient";
import { recordPerfCounter } from "./perfCounters";
import {
  CliLaunchCommandOptions,
  getExtensionPlatform,
  probeCodexNoDaemonSupport,
  validateNativeSessionId,
} from "./platform";
import {
  createPythonActivationBarrier,
  PythonActivationBarrier,
  resolveIntegratedTerminalLaunchPlan,
} from "./pythonTerminalActivation";
import {
  LoaReadOnlyContentProvider,
  openTaskOutputReadOnly,
} from "./readonlyViewer";
import {
  createTerminalBackend,
  ITerm2LaunchError,
  TerminalBackend,
  terminalHandleFromRecord,
} from "./terminalBackend";
import {
  CliAccountInfo,
  CliKind,
  CoreCompatGateState,
  HubState,
  SessionRecord,
  TaskRecord,
  TerminalBackendKind,
  TerminalRecord,
} from "./types";
import {
  CLI_VISUALS,
  findCardForMember,
  findRunningTaskForSession,
  getCliVisual,
  isNoteTaskCli,
  isSessionBoundToLiveTerminal,
  resolveLivePendingReopenTerminal,
  isTaskOrphanSession,
  reconcileTargetKey,
  resolveSessionDisplayLabel,
} from "./viewModel";

const CARD_WINDOW_HINTS_KEY = "lordOfAgent.cardWindowHints";

interface CardWindowHintEntry {
  viewColumn: number;
  termIds: string[];
}

export interface TerminalManagerOptions {
  getProcessStartTimeMs?: (pid: number) => Promise<number | null>;
  awaitInitialCompatibility?: () => Promise<void>;
  initialCompatTimeoutMs?: number;
  readonlyProvider?: LoaReadOnlyContentProvider | null;
  memento?: vscode.Memento;
  findWtExe?: () => string | null;
  findItermApp?: () => string | null;
  wtBackend?: TerminalBackend;
  iterm2Backend?: TerminalBackend;
  vscodeBackend?: TerminalBackend;
  getProfileTerminalHost?: () => string | null | undefined;
  probeCodexNoDaemon?: (codexExe: string) => Promise<boolean>;
}

export interface ReopenSessionOptions {
  cardId?: string | null;
  cliHome?: string | null;
  fallbackSession?: {
    cli: CliKind;
    nativeSessionId: string;
    cwd?: string | null;
    label?: string | null;
  };
}

export function defaultGetProcessStartTimeMs(pid: number): Promise<number | null> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return Promise.resolve(null);
  }
  return getExtensionPlatform().getProcessStartTimeMs(pid);
}

export function psSingleQuote(value: string): string {
  return getExtensionPlatform().quoteShellArg(value);
}

export { validateNativeSessionId };

export function getCliIconUri(
  extensionUri: vscode.Uri,
  cli: CliKind | null | undefined,
  dim = false
): vscode.Uri {
  const visual = getCliVisual(cli);
  const fileName = dim ? visual.dimIconFile : visual.iconFile;
  return vscode.Uri.joinPath(extensionUri, "media", fileName);
}

/** Prefix a CLI command with the user's optional PowerShell prelude (e.g. conda activation). */
function allTabGroups(): readonly vscode.TabGroup[] {
  return vscode.window.tabGroups?.all ?? [];
}

/**
 * VS Code's main-window primary editor group always occupies viewColumn 1 (ViewColumn.One).
 * Popped-out floating card windows always use viewColumn >= 2.
 */
function isFloatingCardViewColumn(viewColumn: unknown): viewColumn is number {
  return (
    typeof viewColumn === "number" &&
    Number.isFinite(viewColumn) &&
    viewColumn >= 2
  );
}

function getApplicationStringSetting(key: string, defaultValue = ""): string {
  const inspected = vscode.workspace
    .getConfiguration("lordOfAgent")
    .inspect<string>(key);
  return typeof inspected?.globalValue === "string"
    ? inspected.globalValue
    : defaultValue;
}

export function withTerminalPrelude(cmd: string, prelude?: string): string {
  const raw = prelude ?? getApplicationStringSetting("terminalPrelude", "");
  const p = (raw ?? "").trim();
  return p ? `${p}; ${cmd}` : cmd;
}

export function buildCliLaunchCommand(
  cli: CliKind,
  options?: CliLaunchCommandOptions
): string {
  return getExtensionPlatform().buildLaunchCommand(cli, undefined, options);
}

/**
 * Validate the native ID and return an OS-appropriate interactive resume command
 * that reads the ID strictly from CLI_HUB_REOPEN_ID (never interpolating session text).
 */
export function buildCliReopenCommand(
  cli: CliKind,
  sessionId: string,
  options?: CliLaunchCommandOptions
): string {
  return getExtensionPlatform().buildResumeCommand(
    cli,
    sessionId,
    undefined,
    options
  );
}

export function buildHubTerminalTitle(
  cli: CliKind,
  label: string,
  cardName?: string | null
): string {
  const visual = getCliVisual(cli);
  const cleanLabel = label.trim() || `${visual.label} 会话`;
  const cleanCard = cardName?.trim();
  if (cleanCard) {
    return `${visual.glyph} ${cleanLabel} · ${cleanCard}`;
  }
  return `${visual.glyph} ${cleanLabel}`;
}

export const buildFloatingTerminalName = buildHubTerminalTitle;

export interface FloatingMoveResult {
  termId: string;
  usedFloatingCommand: boolean;
  availableCommand: boolean;
  abortedByFocusChange: boolean;
  commandExecuted: boolean;
  windowVerified: boolean;
  cdpTargetsBefore?: number;
  cdpTargetsAfter?: number;
  fallback: "editor" | "none";
  error?: string;
  timestamp: string;
}

export class TerminalManager implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly termToId = new Map<vscode.Terminal, string>();
  private readonly idToTerm = new Map<string, vscode.Terminal>();
  private readonly windowKnownTermIds = new Set<string>();
  private readonly closedTermIds = new Set<string>();
  private readonly closedTerminals = new WeakSet<vscode.Terminal>();
  private readonly rejectedEnvTerminals = new WeakSet<vscode.Terminal>();
  private readonly unverifiedEnvTerminals = new WeakSet<vscode.Terminal>();
  private readonly pendingLegacyCreationTermIds = new Set<string>();
  private readonly termBoundIdentity = new WeakMap<
    vscode.Terminal,
    { termId: string; pid: number; startedAtMs: number | null }
  >();
  private readonly termQueues = new Map<string, Promise<void>>();
  private readonly trackingPromises = new Map<
    vscode.Terminal,
    Promise<string | null>
  >();
  private readonly initialTrackingPromises: Promise<string | null>[] = [];
  private readonly inflightReopens = new Map<string, Promise<boolean>>();
  private readonly lastReopenTermIds = new Map<string, string | null>();
  private readonly onActiveTargetChangedEmitter = new vscode.EventEmitter<
    string | null
  >();
  private readonly onTerminalStateChangedEmitter = new vscode.EventEmitter<void>();
  private readonly getProcessStartTimeMs: (pid: number) => Promise<number | null>;
  private readonly hasCustomStartTimeFn: boolean;
  private readonly pidStartCache = new Map<
    number,
    { startedAtMs: number | null; cachedAtMs: number }
  >();
  private readonly pidStartInflight = new Map<number, Promise<number | null>>();
  private lastEmittedTargetKey: string | null | undefined = undefined;
  private handoverDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly maintenanceOwnerId = `win_${process.pid}_${crypto.randomBytes(4).toString("hex")}`;
  private readonly findWtExe: () => string | null;
  private readonly findItermApp: () => string | null;
  private readonly wtBackend: TerminalBackend;
  private readonly iterm2Backend: TerminalBackend;
  private readonly vscodeBackend: TerminalBackend;
  private readonly getProfileTerminalHost?: () => string | null | undefined;
  private readonly probeCodexNoDaemon: (codexExe: string) => Promise<boolean>;
  private readonly awaitInitialCompatibility?: () => Promise<void>;
  private readonly readonlyProvider: LoaReadOnlyContentProvider | null;
  private readonly memento: vscode.Memento | null;
  private readonly initialCompatTimeoutMs: number;
  private wtMissingFallbackWarned = false;
  private readonly hostFallbackWarned = new Set<string>();
  private needsCardWindowRebuild = false;
  private readonly promptedWtHandovers = new Set<string>();
  private readonly deferredCloseOps = new Map<
    string,
    { term: vscode.Terminal; boundPid?: number; boundStartedAtMs?: number | null }
  >();
  private initialCompatGatePromise: Promise<void> | null = null;
  private initialCompatFullPromise: Promise<void> | null = null;
  private reconcilePromise: Promise<void> | null = null;
  private reconcileInFlight: Promise<void> | null = null;
  private reconcileQueued: Promise<void> | null = null;
  private initialCompatSettled: boolean;
  private initialCompatTimedOut = false;
  private needDeferredReconcile = false;
  private deferredOpsVersion = 0;
  private reconciledOpsVersion = 0;
  private activeReconcileTargetOpsVersion = 0;
  private initialCompatTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  private initialCompatTimerResolve: (() => void) | undefined = undefined;
  private disposed = false;
  private focusQueue: Promise<void> = Promise.resolve();
  private activeTargetKey: string | null = null;
  private focusGen = 0;
  private lastFocusChangedTerminal: vscode.Terminal | null = null;
  private selfSeq = 0;
  private lastFloatingMoveResult: FloatingMoveResult | null = null;
  private coreCompatState: CoreCompatGateState;

  readonly onDidChangeActiveTarget = this.onActiveTargetChangedEmitter.event;
  readonly onDidChangeTerminalState = this.onTerminalStateChangedEmitter.event;

  private getCoreCompatState(): CoreCompatGateState {
    return this.coreCompatState;
  }

  setCoreCompatibilityState(
    state: "compatible" | "incompatible" | "unknown"
  ): void {
    const prevState = this.coreCompatState;
    this.coreCompatState = state;
    if (state === "incompatible") {
      this.needDeferredReconcile = false;
      this.deferredCloseOps.clear();
      return;
    }
    if (state === "unknown") {
      return;
    }
    if (this.disposed) {
      return;
    }
    if (
      prevState === "unknown" ||
      (prevState === "pending" &&
        (this.initialCompatSettled ||
          this.initialCompatTimedOut ||
          this.needDeferredReconcile ||
          this.deferredCloseOps.size > 0)) ||
      (prevState === "compatible" &&
        (this.needDeferredReconcile || this.deferredCloseOps.size > 0))
    ) {
      this.triggerReconcile();
    }
  }

  setCoreIncompatible(incompatible: boolean): void {
    this.setCoreCompatibilityState(incompatible ? "incompatible" : "compatible");
  }

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly hubClient: HubClient,
    options?: TerminalManagerOptions
  ) {
    this.hasCustomStartTimeFn = Boolean(options?.getProcessStartTimeMs);
    const rawStartTimeFn =
      options?.getProcessStartTimeMs ?? defaultGetProcessStartTimeMs;
    this.getProcessStartTimeMs = (pid: number) =>
      this.lookupProcessStartTimeCached(pid, rawStartTimeFn);
    this.findWtExe =
      options?.findWtExe ??
      (() => getExtensionPlatform().findExternalTerminalExe("windowsTerminal"));
    this.findItermApp =
      options?.findItermApp ??
      (() => getExtensionPlatform().findExternalTerminalExe("iterm2"));
    this.getProfileTerminalHost = options?.getProfileTerminalHost;
    this.probeCodexNoDaemon =
      options?.probeCodexNoDaemon ?? probeCodexNoDaemonSupport;
    this.wtBackend =
      options?.wtBackend ??
      createTerminalBackend("windowsTerminal", { hubClient: this.hubClient });
    this.iterm2Backend =
      options?.iterm2Backend ??
      createTerminalBackend("iterm2", { hubClient: this.hubClient });
    this.vscodeBackend =
      options?.vscodeBackend ??
      createTerminalBackend("vscode", {
        getTerminal: (tid) => this.idToTerm.get(tid),
        getProcessStartTimeMs: this.getProcessStartTimeMs,
      });
    this.awaitInitialCompatibility = options?.awaitInitialCompatibility;
    this.readonlyProvider = options?.readonlyProvider ?? null;
    this.memento = options?.memento ?? null;
    const rawTimeout = options?.initialCompatTimeoutMs;
    this.initialCompatTimeoutMs =
      typeof rawTimeout === "number" &&
      Number.isFinite(rawTimeout) &&
      rawTimeout >= 0
        ? rawTimeout
        : 2000;
    this.coreCompatState = this.awaitInitialCompatibility
      ? "pending"
      : "compatible";
    this.initialCompatSettled = !this.awaitInitialCompatibility;
    // Audit §11.1: Pre-fetch PID start times for all open terminals in ONE batched native hub call.
    if (!this.hasCustomStartTimeFn && vscode.window.terminals.length > 0) {
      void this.prefetchTerminalPids(vscode.window.terminals);
    }
    for (const term of vscode.window.terminals) {
      this.initialTrackingPromises.push(this.trackExistingTerminal(term));
    }
    this.rebuildCardWindowMappings();
    if (this.initialTrackingPromises.length > 0) {
      void Promise.allSettled(this.initialTrackingPromises).then(() => {
        if (!this.disposed) {
          this.rebuildCardWindowMappings();
        }
      });
    }

    this.disposables.push(
      vscode.window.onDidOpenTerminal((term) => {
        void this.trackExistingTerminal(term);
      }),
      vscode.window.onDidChangeActiveTerminal((term) => {
        void this.handleActiveTerminalChanged(term);
      }),
      vscode.window.onDidCloseTerminal((term) => {
        void this.handleTerminalClosed(term);
      })
    );
    const firstReap = setTimeout(
      () => void this.reapDeadTerminals({ useLease: true }),
      3000
    );
    const reapTimer = setInterval(
      () => void this.reapDeadTerminals({ useLease: true }),
      30000
    );
    // Audit §10.1: Event-driven handovers (watcher + earliest-deadline timer);
    // keep only a low-frequency 60s missed-event recovery check instead of a 1.5s poll.
    const handoverRecoveryTimer = setInterval(
      () => void this.processHandovers(),
      60_000
    );
    (handoverRecoveryTimer as { unref?: () => void }).unref?.();
    this.disposables.push({
      dispose: () => {
        clearInterval(handoverRecoveryTimer);
        if (this.handoverDeadlineTimer) {
          clearTimeout(this.handoverDeadlineTimer);
          this.handoverDeadlineTimer = null;
        }
      },
    });
    (firstReap as { unref?: () => void }).unref?.();
    (reapTimer as { unref?: () => void }).unref?.();
    this.disposables.push({
      dispose: () => {
        clearTimeout(firstReap);
        clearInterval(reapTimer);
      },
    });
    const tabGroupsApi = vscode.window.tabGroups;
    if (tabGroupsApi?.onDidChangeTabs) {
      this.disposables.push(
        tabGroupsApi.onDidChangeTabs((e) => {
          this.cardWindowTracker.onTabsChanged(e, allTabGroups());
          const opened = e.opened ?? [];
          const changed = e.changed ?? [];
          if (
            (opened.some((t) => TerminalManager.isTerminalTab(t)) ||
              changed.some((t) => TerminalManager.isTerminalTab(t))) &&
            (this.needsCardWindowRebuild || this.hasAnyUntrackedLiveTerminal())
          ) {
            this.rebuildCardWindowMappings();
          }
        })
      );
    }
    if (tabGroupsApi?.onDidChangeTabGroups) {
      this.disposables.push(
        tabGroupsApi.onDidChangeTabGroups((e) => {
          if (e.closed.length > 0) {
            this.handleCardWindowGroupsClosed(e.closed);
          }
          if (
            ((e.opened?.length ?? 0) > 0 || (e.changed?.length ?? 0) > 0) &&
            (this.needsCardWindowRebuild || this.hasAnyUntrackedLiveTerminal())
          ) {
            this.rebuildCardWindowMappings();
          }
        })
      );
    }
  }

  private enqueueTerminalOp(
    termId: string,
    op: () => Promise<void>
  ): Promise<void> {
    const prev = this.termQueues.get(termId) ?? Promise.resolve();
    const next = prev.then(op, op).finally(() => {
      if (this.termQueues.get(termId) === next) {
        this.termQueues.delete(termId);
      }
    });
    this.termQueues.set(termId, next);
    return next;
  }

  private enqueueFocusOp(op: () => Promise<void>): Promise<void> {
    const next = this.focusQueue.then(op, op);
    this.focusQueue = next.catch(() => undefined);
    return next;
  }

  private extractEnvTermId(term: vscode.Terminal): string | null {
    const opts = term.creationOptions as vscode.TerminalOptions | undefined;
    const raw = opts?.env?.CLI_HUB_TERM_ID;
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  }

  private resolveTargetFromTermRec(
    snap: HubState,
    termId: string
  ): string | null {
    if (this.closedTermIds.has(termId)) {
      return null;
    }
    const termRec = snap.terminals[termId];
    if (!termRec || termRec.closed) {
      return null;
    }
    if (termRec.session_key) {
      return termRec.session_key;
    }
    if (termRec.created_by_hub && termRec.binding_state === "pending_first_turn") {
      return `term:${termId}`;
    }
    return null;
  }

  private isTerminalLive(term: vscode.Terminal): boolean {
    if (term.exitStatus !== undefined || this.closedTerminals.has(term)) {
      return false;
    }
    return vscode.window.terminals.includes(term);
  }

  private markDeferredOpsPending(): void {
    this.needDeferredReconcile = true;
    this.deferredOpsVersion += 1;
  }

  private runReconcilePass(): Promise<void> {
    this.needDeferredReconcile = false;
    const targetOpsVersion = this.deferredOpsVersion;
    this.activeReconcileTargetOpsVersion = targetOpsVersion;
    const pass = this.reconcileAfterInitialCompatSettled()
      .then(() => {
        if (!this.disposed && this.coreCompatState === "compatible") {
          this.reconciledOpsVersion = Math.max(
            this.reconciledOpsVersion,
            targetOpsVersion
          );
        }
      })
      .finally(() => {
        if (this.reconcileInFlight === pass) {
          this.reconcileInFlight = null;
        }
      });
    this.reconcileInFlight = pass;
    this.reconcilePromise = pass;
    return pass;
  }

  private triggerReconcile(): Promise<void> {
    if (this.reconcileInFlight) {
      if (
        !this.needDeferredReconcile &&
        this.deferredOpsVersion <= this.activeReconcileTargetOpsVersion
      ) {
        return this.reconcileInFlight;
      }
      if (!this.reconcileQueued) {
        this.reconcileQueued = this.reconcileInFlight
          .catch(() => undefined)
          .then(() => {
            this.reconcileQueued = null;
            if (!this.disposed && this.coreCompatState === "compatible") {
              return this.runReconcilePass();
            }
            return undefined;
          });
        this.reconcilePromise = this.reconcileQueued;
      }
      return this.reconcileQueued;
    }
    return this.runReconcilePass();
  }

  private getInitialCompatibilityGate(): Promise<void> {
    if (
      !this.awaitInitialCompatibility ||
      this.initialCompatSettled ||
      this.initialCompatTimedOut ||
      this.disposed
    ) {
      return Promise.resolve();
    }
    if (!this.initialCompatGatePromise) {
      let compatSettledLocally = false;
      const compatPromise = Promise.resolve()
        .then(() => this.awaitInitialCompatibility!())
        .catch(() => undefined)
        .then(() => {
          compatSettledLocally = true;
          this.initialCompatSettled = true;
          if (this.initialCompatTimer !== undefined) {
            clearTimeout(this.initialCompatTimer);
            this.initialCompatTimer = undefined;
          }
          this.initialCompatTimerResolve = undefined;
          if (this.disposed || this.coreCompatState === "incompatible") {
            this.needDeferredReconcile = false;
            this.deferredCloseOps.clear();
            return;
          }
          if (
            this.coreCompatState === "compatible" &&
            (this.initialCompatTimedOut ||
              this.needDeferredReconcile ||
              this.deferredOpsVersion > this.reconciledOpsVersion ||
              this.deferredCloseOps.size > 0)
          ) {
            return this.triggerReconcile();
          }
          return undefined;
        });
      this.initialCompatFullPromise = compatPromise;
      const timeoutPromise = new Promise<void>((resolve) => {
        this.initialCompatTimerResolve = resolve;
        this.initialCompatTimer = setTimeout(() => {
          this.initialCompatTimer = undefined;
          this.initialCompatTimerResolve = undefined;
          if (!compatSettledLocally) {
            this.initialCompatTimedOut = true;
            if (this.coreCompatState === "pending") {
              this.markDeferredOpsPending();
            }
          }
          resolve();
        }, this.initialCompatTimeoutMs);
      });
      this.initialCompatGatePromise = Promise.race([
        compatPromise,
        timeoutPromise,
      ]).finally(() => {
        if (this.initialCompatTimer !== undefined) {
          clearTimeout(this.initialCompatTimer);
          this.initialCompatTimer = undefined;
        }
        this.initialCompatTimerResolve = undefined;
      });
    }
    return this.initialCompatGatePromise;
  }

  private async ensureCoreCapabilitiesConfirmed(): Promise<boolean> {
    if (this.disposed) {
      return false;
    }
    if (this.awaitInitialCompatibility && !this.initialCompatSettled) {
      if (!this.initialCompatGatePromise) {
        void this.getInitialCompatibilityGate();
      }
      if (this.initialCompatFullPromise) {
        await this.initialCompatFullPromise.catch(() => undefined);
      }
    }
    if (this.disposed) {
      return false;
    }
    if (typeof this.hubClient.isCoreCapabilitiesNegotiated === "function") {
      if (!this.hubClient.isCoreCapabilitiesNegotiated()) {
        if (typeof this.hubClient.ensureCapabilitiesNegotiated === "function") {
          await this.hubClient.ensureCapabilitiesNegotiated().catch(() => false);
        }
      }
      if (this.disposed) {
        return false;
      }
      return this.hubClient.isCoreCapabilitiesNegotiated();
    }
    return true;
  }

  private async canAutoWriteState(): Promise<boolean> {
    await this.getInitialCompatibilityGate();
    if (this.disposed || this.coreCompatState !== "compatible") {
      if (
        !this.disposed &&
        (this.coreCompatState === "pending" ||
          this.coreCompatState === "unknown")
      ) {
        this.markDeferredOpsPending();
      }
      return false;
    }
    const snap = this.hubClient.readSnapshot();
    if (snap.corrupt) {
      return false;
    }
    return true;
  }

  private async reconcileAfterInitialCompatSettled(): Promise<void> {
    if (this.disposed || this.coreCompatState !== "compatible") {
      if (this.disposed || this.coreCompatState === "incompatible") {
        this.deferredCloseOps.clear();
      }
      return;
    }

    const liveTerms = [...vscode.window.terminals];
    for (const term of liveTerms) {
      if (this.disposed || this.coreCompatState !== "compatible") {
        return;
      }
      const inflight = this.trackingPromises.get(term);
      if (inflight) {
        await inflight.catch(() => null);
      }
      if (!this.isTerminalLive(term)) {
        continue;
      }
      const termId = this.termToId.get(term);
      if (!termId || this.closedTermIds.has(termId)) {
        continue;
      }
      if (this.idToTerm.get(termId) !== term) {
        continue;
      }
      await this.enqueueTerminalOp(termId, async () => {
        if (
          this.disposed ||
          this.coreCompatState !== "compatible" ||
          this.closedTermIds.has(termId) ||
          !this.isTerminalLive(term) ||
          this.termToId.get(term) !== termId ||
          this.idToTerm.get(termId) !== term
        ) {
          return;
        }
        const envTermId = this.extractEnvTermId(term);
        if (envTermId && envTermId !== termId) {
          return;
        }
        if (
          envTermId &&
          this.getLiveTerminalsWithEnvTermId(envTermId, term).length > 1
        ) {
          return;
        }
        const pid = await term.processId;
        if (
          this.disposed ||
          this.coreCompatState !== "compatible" ||
          this.closedTermIds.has(termId) ||
          !this.isTerminalLive(term) ||
          this.termToId.get(term) !== termId ||
          this.idToTerm.get(termId) !== term
        ) {
          return;
        }
        const preSnap = this.hubClient.readSnapshot();
        if (preSnap.corrupt) {
          return;
        }
        const existingRec = preSnap.state.terminals[termId];
        if (envTermId) {
          if (
            existingRec &&
            this.classifyPersistedRecordPidStartMatch(existingRec, pid) ===
              "mismatch"
          ) {
            this.unverifiedEnvTerminals.delete(term);
            this.rejectedEnvTerminals.add(term);
            this.evictTerminalMapping(term, termId);
            return;
          }
          const supportsStartTime =
            typeof this.hubClient.getSupportsShellPidStartedAt !== "function" ||
            this.hubClient.getSupportsShellPidStartedAt();
          const hasRecordedStartTime =
            typeof existingRec?.shell_pid_started_at_ms === "number" &&
            Number.isFinite(existingRec.shell_pid_started_at_ms);
          if (
            pid !== undefined &&
            existingRec &&
            !existingRec.closed &&
            existingRec.shell_pid === pid &&
            hasRecordedStartTime
          ) {
            const osStartMs = await this.getProcessStartTimeMs(pid);
            if (
              this.disposed ||
              this.coreCompatState !== "compatible" ||
              this.closedTermIds.has(termId) ||
              !this.isTerminalLive(term) ||
              this.termToId.get(term) !== termId ||
              this.idToTerm.get(termId) !== term ||
              this.getLiveTerminalsWithEnvTermId(envTermId, term).length > 1
            ) {
              return;
            }
            const postSnap = this.hubClient.readSnapshot();
            if (postSnap.corrupt) {
              return;
            }
            const freshRec = postSnap.state.terminals[termId];
            const matchStatus = this.classifyPersistedRecordPidStartMatch(
              freshRec,
              pid,
              osStartMs
            );
            if (!freshRec || matchStatus === "mismatch") {
              this.unverifiedEnvTerminals.delete(term);
              this.rejectedEnvTerminals.add(term);
              this.evictTerminalMapping(term, termId);
              return;
            }
            if (matchStatus === "unverified") {
              this.unverifiedEnvTerminals.add(term);
              this.evictTerminalMapping(term, termId);
              return;
            }
            const freshHasStartTime =
              typeof freshRec.shell_pid_started_at_ms === "number" &&
              Number.isFinite(freshRec.shell_pid_started_at_ms);
            if (
              freshRec.shell_pid === pid &&
              (freshHasStartTime || !supportsStartTime)
            ) {
              if (osStartMs !== null) {
                this.recordVerifiedBoundIdentity(term, termId, pid, osStartMs);
              }
              return;
            }
            if (!(await this.canAutoWriteState())) {
              return;
            }
            await this.syncEnvTerminalRegistration(
              term,
              termId,
              pid,
              osStartMs,
              true,
              supportsStartTime
            );
            return;
          }
          const needsSync =
            pid !== undefined &&
            (!existingRec ||
              (!existingRec.closed &&
                (existingRec.shell_pid === undefined ||
                  existingRec.shell_pid === null ||
                  (existingRec.shell_pid === pid &&
                    supportsStartTime &&
                    !hasRecordedStartTime))));
          if (!needsSync) {
            return;
          }
          const startedAtMs = await this.getProcessStartTimeMs(pid);
          if (
            this.disposed ||
            this.coreCompatState !== "compatible" ||
            this.closedTermIds.has(termId) ||
            !this.isTerminalLive(term) ||
            this.termToId.get(term) !== termId ||
            this.idToTerm.get(termId) !== term ||
            this.getLiveTerminalsWithEnvTermId(envTermId, term).length > 1
          ) {
            return;
          }
          if (!(await this.canAutoWriteState())) {
            return;
          }
          await this.syncEnvTerminalRegistration(
            term,
            termId,
            pid,
            startedAtMs,
            Boolean(existingRec),
            supportsStartTime
          );
          return;
        }

        if (existingRec) {
          if (
            this.classifyPersistedRecordPidStartMatch(existingRec, pid) ===
            "mismatch"
          ) {
            this.evictTerminalMapping(term, termId);
            return;
          }
          if (
            pid !== undefined &&
            typeof existingRec.shell_pid_started_at_ms === "number" &&
            Number.isFinite(existingRec.shell_pid_started_at_ms)
          ) {
            const osStartMs = await this.getProcessStartTimeMs(pid);
            if (
              this.disposed ||
              this.coreCompatState !== "compatible" ||
              this.closedTermIds.has(termId) ||
              !this.isTerminalLive(term) ||
              this.termToId.get(term) !== termId ||
              this.idToTerm.get(termId) !== term
            ) {
              return;
            }
            const postSnap = this.hubClient.readSnapshot();
            if (postSnap.corrupt) {
              return;
            }
            const freshRec = postSnap.state.terminals[termId];
            if (
              !freshRec ||
              this.classifyPersistedRecordPidStartMatch(
                freshRec,
                pid,
                osStartMs
              ) !== "match"
            ) {
              this.evictTerminalMapping(term, termId);
            } else if (osStartMs !== null) {
              this.recordVerifiedBoundIdentity(term, termId, pid, osStartMs);
            }
          }
          return;
        }
        const startedAtMs =
          pid !== undefined ? await this.getProcessStartTimeMs(pid) : null;
        if (
          this.disposed ||
          this.coreCompatState !== "compatible" ||
          this.closedTermIds.has(termId) ||
          !this.isTerminalLive(term) ||
          this.termToId.get(term) !== termId ||
          this.idToTerm.get(termId) !== term
        ) {
          return;
        }
        if (!(await this.canAutoWriteState())) {
          return;
        }
        await this.registerSelfOpenedTerminalIfAbsent(
          term,
          termId,
          pid,
          startedAtMs
        );
      });
      if (
        !this.closedTermIds.has(termId) &&
        this.isTerminalLive(term) &&
        this.termToId.get(term) === termId
      ) {
        this.emitMappedTerminalChange(term, termId);
      }
    }

    const pendingCloses = Array.from(this.deferredCloseOps.entries());
    this.deferredCloseOps.clear();
    for (let i = 0; i < pendingCloses.length; i++) {
      const [termId, deferred] = pendingCloses[i];
      const gateState = this.getCoreCompatState();
      if (this.disposed || gateState !== "compatible") {
        if (!this.disposed && (gateState === "unknown" || gateState === "pending")) {
          for (let j = i; j < pendingCloses.length; j++) {
            const [remId, remDef] = pendingCloses[j];
            this.deferredCloseOps.set(remId, remDef);
          }
          this.markDeferredOpsPending();
        }
        return;
      }
      await this.enqueueTerminalOp(termId, async () => {
        if (!(await this.canAutoWriteState())) {
          const postGateState = this.getCoreCompatState();
          if (
            !this.disposed &&
            (postGateState === "pending" || postGateState === "unknown")
          ) {
            this.deferredCloseOps.set(termId, deferred);
            this.markDeferredOpsPending();
          }
          return;
        }
        const owner = this.idToTerm.get(termId);
        if (owner && owner !== deferred.term && this.isTerminalLive(owner)) {
          this.closedTermIds.delete(termId);
          return;
        }
        const snap = this.hubClient.readSnapshot();
        if (snap.corrupt) {
          return;
        }
        const rec = snap.state.terminals[termId];
        if (
          !rec ||
          !this.isPersistedRecordStillOwnedByTerminal(
            deferred.term,
            termId,
            rec,
            deferred.boundPid !== undefined
              ? {
                  pid: deferred.boundPid,
                  startedAtMs: deferred.boundStartedAtMs,
                }
              : undefined
          )
        ) {
          this.closedTermIds.delete(termId);
          return;
        }
        await this.executeGuardedCloseTerminal(
          deferred.term,
          termId,
          rec,
          deferred.boundPid,
          deferred.boundStartedAtMs ?? null
        );
      });
    }

    const active = vscode.window.activeTerminal;
    if (
      !this.disposed &&
      this.coreCompatState === "compatible" &&
      active &&
      this.isTerminalLive(active)
    ) {
      const activeTermId = this.getTermIdForTerminal(active);
      if (activeTermId && !this.closedTermIds.has(activeTermId)) {
        const myFocusGen = this.focusGen;
        await this.enqueueFocusOp(async () => {
          if (
            this.disposed ||
            myFocusGen !== this.focusGen ||
            this.closedTermIds.has(activeTermId) ||
            !this.isTerminalLive(active) ||
            vscode.window.activeTerminal !== active
          ) {
            return;
          }
          if (!(await this.canAutoWriteState())) {
            return;
          }
          try {
            const res = await this.hubClient.focusTerminal(activeTermId);
            if (
              this.disposed ||
              myFocusGen !== this.focusGen ||
              this.closedTermIds.has(activeTermId)
            ) {
              return;
            }
            const snap = this.hubClient.readSnapshot().state;
            const nextTarget =
              res.ok && res.session_key
                ? res.session_key
                : this.resolveTargetFromTermRec(snap, activeTermId);
            this.activeTargetKey = nextTarget;
            this.onActiveTargetChangedEmitter.fire(nextTarget);
          } catch {
            // Keep existing target state on transient focus failure.
          }
        });
      }
    }
    this.onTerminalStateChangedEmitter.fire();
  }

  private getLiveTerminalsWithEnvTermId(
    envTermId: string,
    includeTerm?: vscode.Terminal
  ): vscode.Terminal[] {
    const matches: vscode.Terminal[] = [];
    const seen = new Set<vscode.Terminal>();
    for (const t of vscode.window.terminals) {
      if (!this.isTerminalLive(t)) {
        continue;
      }
      if (this.extractEnvTermId(t) === envTermId && !seen.has(t)) {
        seen.add(t);
        matches.push(t);
      }
    }
    if (
      includeTerm &&
      !seen.has(includeTerm) &&
      !this.closedTerminals.has(includeTerm) &&
      includeTerm.exitStatus === undefined &&
      this.extractEnvTermId(includeTerm) === envTermId
    ) {
      matches.push(includeTerm);
    }
    return matches;
  }

  private clearUnverifiedEnvMappings(
    envTermId: string,
    candidates: readonly vscode.Terminal[],
    unverifiedCandidates?: ReadonlySet<vscode.Terminal>
  ): void {
    const mappedOwner = this.idToTerm.get(envTermId);
    if (mappedOwner !== undefined) {
      if (this.termToId.get(mappedOwner) === envTermId) {
        this.termToId.delete(mappedOwner);
      }
      this.idToTerm.delete(envTermId);
    }
    for (const cand of candidates) {
      if (unverifiedCandidates?.has(cand)) {
        this.unverifiedEnvTerminals.add(cand);
      } else {
        this.unverifiedEnvTerminals.delete(cand);
        this.rejectedEnvTerminals.add(cand);
      }
      this.termBoundIdentity.delete(cand);
      if (this.termToId.get(cand) === envTermId) {
        this.termToId.delete(cand);
      }
    }
  }

  private buildCloseTerminalOpts(
    term: vscode.Terminal,
    termId: string,
    latestRec: TerminalRecord | undefined,
    boundPid: number | undefined,
    boundStartedAtMs: number | null | undefined
  ): CloseTerminalOptions | null {
    if (!latestRec) {
      return null;
    }
    if (
      latestRec.shell_pid === undefined ||
      latestRec.shell_pid === null
    ) {
      if (this.extractEnvTermId(term) === termId) {
        return { expectNoShellPid: true };
      }
      return null;
    }
    if (boundPid !== undefined && typeof latestRec.shell_pid === "number") {
      if (
        typeof latestRec.shell_pid_started_at_ms === "number" &&
        Number.isFinite(latestRec.shell_pid_started_at_ms)
      ) {
        if (boundStartedAtMs === null || boundStartedAtMs === undefined) {
          return null;
        }
        return {
          expectedShellPid: boundPid,
          expectedShellPidStartedAtMs: boundStartedAtMs,
        };
      }
      return {
        expectedShellPid: boundPid,
        expectEmptyShellPidStartedAt: true,
      };
    }
    return null;
  }

  private async executeGuardedCloseTerminal(
    term: vscode.Terminal,
    termId: string,
    latestRec: TerminalRecord | undefined,
    boundPid: number | undefined,
    boundStartedAtMs: number | null | undefined
  ): Promise<void> {
    const closeOpts = this.buildCloseTerminalOpts(
      term,
      termId,
      latestRec,
      boundPid,
      boundStartedAtMs
    );
    if (!closeOpts) {
      if (this.termToId.get(term) === termId) {
        this.termToId.delete(term);
      }
      this.termBoundIdentity.delete(term);
      if (this.idToTerm.get(termId) === term) {
        this.idToTerm.delete(termId);
      }
      this.closedTermIds.delete(termId);
      return;
    }
    try {
      const closeRes = await this.hubClient.closeTerminal(termId, closeOpts);
      if (
        closeRes?.ok &&
        (closeRes.skipped_ownership_mismatch ||
          closeRes.skipped_legacy_unsafe_close)
      ) {
        this.closedTermIds.delete(termId);
      }
    } catch {
      // Terminal might not have been registered in state.json.
    }
  }

  private classifyPersistedRecordPidStartMatch(
    rec: TerminalRecord | undefined,
    pid: number | undefined,
    osStartMs?: number | null
  ): "match" | "mismatch" | "unverified" {
    if (!rec || rec.closed) {
      return "mismatch";
    }
    if (
      rec.shell_pid !== undefined &&
      rec.shell_pid !== null &&
      pid !== undefined &&
      rec.shell_pid !== pid
    ) {
      return "mismatch";
    }
    if (
      typeof rec.shell_pid_started_at_ms === "number" &&
      Number.isFinite(rec.shell_pid_started_at_ms)
    ) {
      if (osStartMs === null || osStartMs === undefined) {
        return "unverified";
      }
      if (Math.abs(osStartMs - rec.shell_pid_started_at_ms) > 1000) {
        return "mismatch";
      }
    }
    return "match";
  }

  private async registerSelfOpenedTerminalIfAbsent(
    term: vscode.Terminal,
    termId: string,
    pid: number | undefined,
    startedAtMs: number | null
  ): Promise<void> {
    const postSnap = this.hubClient.readSnapshot();
    if (postSnap.corrupt) {
      return;
    }
    const postExisting = postSnap.state.terminals[termId];
    if (postExisting) {
      if (
        this.classifyPersistedRecordPidStartMatch(
          postExisting,
          pid,
          startedAtMs
        ) !== "match"
      ) {
        this.evictTerminalMapping(term, termId);
      }
      return;
    }
    try {
      const regRes = await this.hubClient.registerTerminal({
        termId,
        label: term.name || "pwsh（自开终端）",
        createdByHub: false,
        shellPid: pid,
        ...(startedAtMs !== null ? { shellPidStartedAtMs: startedAtMs } : {}),
        onlyIfAbsent: true,
      });
      if (regRes.ok && regRes.skipped_ownership_mismatch) {
        this.evictTerminalMapping(term, termId);
        return;
      }
      if (!(regRes.ok && regRes.skipped_legacy_unsafe_sync)) {
        this.recordRegisteredBoundIdentity(
          term,
          termId,
          pid,
          startedAtMs,
          regRes
        );
      }
    } catch {
      // Ignore registration errors for transient terminals.
    }
  }

  private async syncEnvTerminalRegistration(
    term: vscode.Terminal,
    envTermId: string,
    pid: number,
    startedAtMs: number | null,
    hadPreAwaitRec: boolean,
    supportsStartTime: boolean
  ): Promise<void> {
    const postLookupSnap = this.hubClient.readSnapshot();
    if (postLookupSnap.corrupt) {
      return;
    }
    const postLookupRec = postLookupSnap.state.terminals[envTermId];
    let postHasStartTime = false;
    if (postLookupRec) {
      const matchStatus = this.classifyPersistedRecordPidStartMatch(
        postLookupRec,
        pid,
        startedAtMs
      );
      if (matchStatus === "mismatch") {
        this.unverifiedEnvTerminals.delete(term);
        this.rejectedEnvTerminals.add(term);
        this.evictTerminalMapping(term, envTermId);
        return;
      }
      if (matchStatus === "unverified") {
        this.unverifiedEnvTerminals.add(term);
        this.evictTerminalMapping(term, envTermId);
        return;
      }
      postHasStartTime =
        typeof postLookupRec.shell_pid_started_at_ms === "number" &&
        Number.isFinite(postLookupRec.shell_pid_started_at_ms);
      if (
        postLookupRec.shell_pid === pid &&
        (postHasStartTime || startedAtMs === null || !supportsStartTime)
      ) {
        if (postHasStartTime && startedAtMs !== null) {
          this.recordVerifiedBoundIdentity(term, envTermId, pid, startedAtMs);
        }
        return;
      }
    } else if (hadPreAwaitRec) {
      this.evictTerminalMapping(term, envTermId);
      return;
    }

    try {
      const regRes = await this.hubClient.registerTerminal({
        termId: envTermId,
        shellPid: pid,
        ...(startedAtMs !== null ? { shellPidStartedAtMs: startedAtMs } : {}),
        ...(postLookupRec
          ? {
              requireExistingOpen: true,
              expectedCurrentShellPid: pid,
              allowEmptyCurrentShellPid: postLookupRec.shell_pid == null,
              ...(postHasStartTime
                ? startedAtMs !== null
                  ? { expectedCurrentShellPidStartedAtMs: startedAtMs }
                  : {}
                : { expectEmptyCurrentShellPidStartedAt: true }),
            }
          : { onlyIfAbsent: true }),
      });
      if (regRes.ok && regRes.skipped_ownership_mismatch) {
        this.rejectedEnvTerminals.add(term);
        this.evictTerminalMapping(term, envTermId);
        return;
      }
      if (!(regRes.ok && regRes.skipped_legacy_unsafe_sync)) {
        this.recordRegisteredBoundIdentity(
          term,
          envTermId,
          pid,
          startedAtMs,
          regRes
        );
      }
    } catch {
      // Ignore registration errors for transient terminals.
    }
  }

  private isPersistedRecordStillOwnedByTerminal(
    term: vscode.Terminal,
    termId: string,
    rec: TerminalRecord | undefined,
    overrideBound?: { pid?: number; startedAtMs?: number | null }
  ): boolean {
    if (!rec || rec.closed) {
      return false;
    }
    const storedBound = this.termBoundIdentity.get(term);
    const bound =
      overrideBound && overrideBound.pid !== undefined
        ? {
            termId,
            pid: overrideBound.pid,
            startedAtMs: overrideBound.startedAtMs ?? null,
          }
        : storedBound && storedBound.termId === termId
          ? storedBound
          : undefined;
    if (bound) {
      if (
        rec.shell_pid !== undefined &&
        rec.shell_pid !== null &&
        rec.shell_pid !== bound.pid
      ) {
        return false;
      }
      if (
        typeof rec.shell_pid_started_at_ms === "number" &&
        Number.isFinite(rec.shell_pid_started_at_ms)
      ) {
        if (
          bound.startedAtMs === null ||
          Math.abs(rec.shell_pid_started_at_ms - bound.startedAtMs) > 1000
        ) {
          return false;
        }
      }
      return true;
    }
    if (rec.shell_pid !== undefined && rec.shell_pid !== null) {
      return false;
    }
    return true;
  }

  private recordRegisteredBoundIdentity(
    term: vscode.Terminal,
    termId: string,
    pid: number | undefined,
    osMeasuredStartedAtMs: number | null,
    regRes: { ok: boolean; terminal?: TerminalRecord }
  ): void {
    if (
      pid !== undefined &&
      regRes.ok &&
      regRes.terminal &&
      regRes.terminal.shell_pid === pid &&
      this.termToId.get(term) === termId
    ) {
      this.termBoundIdentity.set(term, {
        termId,
        pid,
        startedAtMs: osMeasuredStartedAtMs,
      });
    }
  }

  private canProceedWithQueuedClose(
    term: vscode.Terminal,
    termId: string,
    boundForTerm?: { pid?: number; startedAtMs?: number | null }
  ): boolean {
    const queueOwner = this.idToTerm.get(termId);
    if (queueOwner && queueOwner !== term && this.isTerminalLive(queueOwner)) {
      this.closedTermIds.delete(termId);
      return false;
    }
    const snap = this.hubClient.readSnapshot();
    if (snap.corrupt) {
      return false;
    }
    const rec = snap.state.terminals[termId];
    if (
      rec &&
      !this.isPersistedRecordStillOwnedByTerminal(
        term,
        termId,
        rec,
        boundForTerm
      )
    ) {
      this.closedTermIds.delete(termId);
      return false;
    }
    return true;
  }

  async trackExistingTerminal(term: vscode.Terminal): Promise<string | null> {
    const existingId = this.termToId.get(term);
    if (existingId) {
      return this.closedTermIds.has(existingId) ? null : existingId;
    }
    const inflight = this.trackingPromises.get(term);
    if (inflight) {
      return inflight;
    }

    const promise = this.doTrackExistingTerminal(term).finally(() => {
      if (this.trackingPromises.get(term) === promise) {
        this.trackingPromises.delete(term);
      }
    });
    this.trackingPromises.set(term, promise);
    return promise;
  }

  private bindTerminalMapping(
    term: vscode.Terminal,
    termId: string,
    identity?: { pid: number; startedAtMs: number | null }
  ): void {
    const prevTermId = this.termToId.get(term);
    if (prevTermId && prevTermId !== termId && this.idToTerm.get(prevTermId) === term) {
      this.idToTerm.delete(prevTermId);
    }
    const prevTerm = this.idToTerm.get(termId);
    if (prevTerm && prevTerm !== term && this.termToId.get(prevTerm) === termId) {
      this.termToId.delete(prevTerm);
      this.termBoundIdentity.delete(prevTerm);
    }
    this.termToId.set(term, termId);
    this.idToTerm.set(termId, term);
    this.windowKnownTermIds.add(termId);
    this.unverifiedEnvTerminals.delete(term);
    if (identity) {
      this.termBoundIdentity.set(term, {
        termId,
        pid: identity.pid,
        startedAtMs: identity.startedAtMs,
      });
    } else if (prevTermId !== termId) {
      this.termBoundIdentity.delete(term);
    }
  }

  private isValidPidFallbackRecord(
    freshRec: TerminalRecord,
    pid: number,
    procStartMs: number | null
  ): boolean {
    if (freshRec.closed || freshRec.shell_pid !== pid) {
      return false;
    }
    if (
      freshRec.shell_pid_started_at_ms !== undefined &&
      freshRec.shell_pid_started_at_ms !== null
    ) {
      return (
        typeof freshRec.shell_pid_started_at_ms === "number" &&
        Number.isFinite(freshRec.shell_pid_started_at_ms) &&
        procStartMs !== null &&
        Math.abs(procStartMs - freshRec.shell_pid_started_at_ms) <= 1000
      );
    }

    // Legacy record predating shell_pid_started_at_ms: never auto-takeover Hub or locked sessions.
    if (freshRec.created_by_hub || freshRec.binding_state === "locked") {
      return false;
    }
    const recCreatedMs = freshRec.created_at
      ? Date.parse(freshRec.created_at)
      : NaN;
    return (
      procStartMs !== null &&
      !Number.isNaN(recCreatedMs) &&
      procStartMs <= recCreatedMs + 5000
    );
  }

  private evictTerminalMapping(term: vscode.Terminal, termId: string): void {
    if (this.idToTerm.get(termId) === term) {
      this.idToTerm.delete(termId);
    }
    if (this.termToId.get(term) === termId) {
      this.termToId.delete(term);
      this.termBoundIdentity.delete(term);
    }
  }

  private recordVerifiedBoundIdentity(
    term: vscode.Terminal,
    termId: string,
    pid: number | undefined,
    startedAtMs: number | null | undefined
  ): void {
    if (pid === undefined || this.termToId.get(term) !== termId) {
      return;
    }
    const existingBound = this.termBoundIdentity.get(term);
    const nextStartedAtMs =
      startedAtMs !== undefined && startedAtMs !== null
        ? startedAtMs
        : existingBound &&
            existingBound.termId === termId &&
            existingBound.pid === pid
          ? existingBound.startedAtMs
          : null;
    this.unverifiedEnvTerminals.delete(term);
    this.termBoundIdentity.set(term, {
      termId,
      pid,
      startedAtMs: nextStartedAtMs,
    });
  }

  private async verifyLiveTerminalForTermId(
    term: vscode.Terminal,
    termId: string
  ): Promise<{ ok: boolean; pid?: number; startedAtMs?: number | null }> {
    if (
      this.disposed ||
      !termId ||
      this.closedTermIds.has(termId) ||
      !this.isTerminalLive(term)
    ) {
      return { ok: false };
    }
    const pid = await term.processId;
    if (
      this.disposed ||
      this.closedTermIds.has(termId) ||
      !this.isTerminalLive(term)
    ) {
      return { ok: false };
    }
    const preStartSnap = this.hubClient.readFreshSnapshot();
    if (preStartSnap.corrupt) {
      return { ok: false };
    }
    const preStartEnvId = this.extractEnvTermId(term);
    const preStartRec = preStartSnap.state.terminals[termId];
    let procStartMs: number | null | undefined = undefined;
    if (
      pid !== undefined &&
      (preStartEnvId !== termId ||
        (preStartRec?.shell_pid !== undefined && preStartRec?.shell_pid !== null))
    ) {
      procStartMs = await this.getProcessStartTimeMs(pid);
    }

    let freshSnap = this.hubClient.readFreshSnapshot();
    for (let pass = 0; pass < 2; pass++) {
      if (
        this.disposed ||
        freshSnap.corrupt ||
        this.closedTermIds.has(termId) ||
        !this.isTerminalLive(term)
      ) {
        return { ok: false };
      }
      const freshRec = freshSnap.state.terminals[termId];
      if (!freshRec || freshRec.closed) {
        return { ok: false };
      }
      const envId = this.extractEnvTermId(term);
      if (
        pass === 0 &&
        procStartMs === undefined &&
        pid !== undefined &&
        freshRec.shell_pid !== undefined &&
        freshRec.shell_pid !== null &&
        (envId !== termId ||
          (typeof freshRec.shell_pid_started_at_ms === "number" &&
            Number.isFinite(freshRec.shell_pid_started_at_ms)))
      ) {
        procStartMs = await this.getProcessStartTimeMs(pid);
        freshSnap = this.hubClient.readFreshSnapshot();
        continue;
      }

      const curOwner = this.idToTerm.get(termId);
      if (curOwner && curOwner !== term && this.isTerminalLive(curOwner)) {
        return { ok: false };
      }
      const curMapped = this.termToId.get(term);
      if (curMapped && curMapped !== termId) {
        return { ok: false };
      }

      const resolvedStartMs: number | null = procStartMs ?? null;
      if (envId === termId) {
        if (this.rejectedEnvTerminals.has(term)) {
          return { ok: false };
        }
        if (this.getLiveTerminalsWithEnvTermId(termId).length > 1) {
          return { ok: false };
        }
        if (freshRec.shell_pid !== undefined && freshRec.shell_pid !== null) {
          if (pid === undefined) {
            return { ok: false };
          }
          const matchStatus = this.classifyPersistedRecordPidStartMatch(
            freshRec,
            pid,
            resolvedStartMs
          );
          if (matchStatus === "mismatch") {
            this.unverifiedEnvTerminals.delete(term);
            this.rejectedEnvTerminals.add(term);
            this.evictTerminalMapping(term, termId);
            return { ok: false };
          }
          if (matchStatus === "unverified") {
            this.unverifiedEnvTerminals.add(term);
            this.evictTerminalMapping(term, termId);
            return { ok: false };
          }
        }
        return { ok: true, pid, startedAtMs: resolvedStartMs };
      }

      if (envId !== null) {
        return { ok: false };
      }
      if (
        pid === undefined ||
        freshRec.shell_pid === undefined ||
        freshRec.shell_pid === null ||
        pid !== freshRec.shell_pid
      ) {
        return { ok: false };
      }
      const pidMatches = Object.values(freshSnap.state.terminals).filter(
        (r): r is TerminalRecord => Boolean(r && !r.closed && r.shell_pid === pid)
      );
      if (pidMatches.length !== 1 || pidMatches[0].term_id !== termId) {
        return { ok: false };
      }
      if (!this.isValidPidFallbackRecord(freshRec, pid, resolvedStartMs)) {
        return { ok: false };
      }
      return { ok: true, pid, startedAtMs: resolvedStartMs };
    }
    return { ok: false };
  }

  private async verifyUniqueShellPidFallback(
    terminals: Record<string, TerminalRecord>,
    pid: number,
    excludeTerm?: vscode.Terminal
  ): Promise<{
    matched: TerminalRecord | null;
    procStartMs: number | null;
    rejectedConflict: boolean;
  }> {
    const candidates = Object.values(terminals).filter(
      (rec): rec is TerminalRecord =>
        Boolean(
          rec &&
            !rec.closed &&
            !this.closedTermIds.has(rec.term_id) &&
            rec.shell_pid === pid
        )
    );
    if (candidates.length === 0) {
      return { matched: null, procStartMs: null, rejectedConflict: false };
    }
    if (candidates.length !== 1) {
      return { matched: null, procStartMs: null, rejectedConflict: true };
    }
    const preRec = candidates[0];
    const expectedTermId = preRec.term_id;
    const alreadyMapped = this.idToTerm.get(expectedTermId);
    if (
      alreadyMapped &&
      alreadyMapped !== excludeTerm &&
      this.isTerminalLive(alreadyMapped)
    ) {
      return { matched: null, procStartMs: null, rejectedConflict: true };
    }
    const procStartMs = await this.getProcessStartTimeMs(pid);
    if (this.disposed || this.closedTermIds.has(expectedTermId)) {
      return { matched: null, procStartMs, rejectedConflict: true };
    }
    if (excludeTerm) {
      if (
        excludeTerm.exitStatus !== undefined ||
        this.closedTerminals.has(excludeTerm)
      ) {
        return { matched: null, procStartMs, rejectedConflict: false };
      }
      if (this.extractEnvTermId(excludeTerm) !== null) {
        return { matched: null, procStartMs, rejectedConflict: true };
      }
      const mappedTo = this.termToId.get(excludeTerm);
      if (mappedTo && mappedTo !== expectedTermId) {
        return { matched: null, procStartMs, rejectedConflict: true };
      }
    }
    const postSnap = this.hubClient.readSnapshot();
    if (postSnap.corrupt) {
      return { matched: null, procStartMs, rejectedConflict: true };
    }
    const postCandidates = Object.values(postSnap.state.terminals).filter(
      (r): r is TerminalRecord =>
        Boolean(
          r &&
            !r.closed &&
            !this.closedTermIds.has(r.term_id) &&
            r.shell_pid === pid
        )
    );
    if (
      postCandidates.length !== 1 ||
      postCandidates[0].term_id !== expectedTermId
    ) {
      return { matched: null, procStartMs, rejectedConflict: true };
    }
    const freshRec = postCandidates[0];
    const currentOwner = this.idToTerm.get(freshRec.term_id);
    if (
      currentOwner &&
      currentOwner !== excludeTerm &&
      this.isTerminalLive(currentOwner)
    ) {
      return { matched: null, procStartMs, rejectedConflict: true };
    }
    if (!this.isValidPidFallbackRecord(freshRec, pid, procStartMs)) {
      return { matched: null, procStartMs, rejectedConflict: true };
    }
    return { matched: freshRec, procStartMs, rejectedConflict: false };
  }

  private allocateUnboundSelfTermId(
    pid: number | undefined,
    snapTerminals: Record<string, TerminalRecord>,
    rejectedConflict: boolean
  ): string {
    const isUsed = (cand: string): boolean =>
      Boolean(snapTerminals[cand]) ||
      this.closedTermIds.has(cand) ||
      this.idToTerm.has(cand);
    if (pid !== undefined && !rejectedConflict) {
      const simple = `vsc_pid_${pid}`;
      if (!isUsed(simple)) {
        return simple;
      }
    }
    const ts = Date.now();
    for (;;) {
      const seq = ++this.selfSeq;
      const cand =
        pid !== undefined ? `vsc_pid_${pid}_${ts}_${seq}` : `vsc_self_${seq}`;
      if (!isUsed(cand)) {
        return cand;
      }
    }
  }

  private emitMappedTerminalChange(term: vscode.Terminal, termId: string): void {
    if (this.closedTermIds.has(termId) || term.exitStatus !== undefined) {
      return;
    }
    this.onTerminalStateChangedEmitter.fire();
    if (vscode.window.activeTerminal === term && this.isTerminalLive(term)) {
      const snapResult = this.hubClient.readSnapshot();
      if (snapResult.corrupt) {
        this.activeTargetKey = null;
        this.onActiveTargetChangedEmitter.fire(null);
        return;
      }
      const snap = snapResult.state;
      const resolved = this.resolveTargetFromTermRec(snap, termId);
      this.activeTargetKey = reconcileTargetKey(snap, resolved);
      this.onActiveTargetChangedEmitter.fire(this.activeTargetKey);
    }
  }

  async waitForInitialTracking(): Promise<void> {
    const pending: Promise<unknown>[] = [...this.initialTrackingPromises];
    for (const term of vscode.window.terminals) {
      pending.push(this.trackExistingTerminal(term));
    }
    await Promise.allSettled(pending);
    if (this.reconcilePromise) {
      await this.reconcilePromise.catch(() => undefined);
    }
    if (this.termQueues.size > 0) {
      await Promise.allSettled(Array.from(this.termQueues.values()));
    }
  }

  async waitForCompatibilityReconcile(): Promise<void> {
    if (this.initialCompatFullPromise) {
      await this.initialCompatFullPromise.catch(() => undefined);
    }
    if (this.reconcilePromise) {
      await this.reconcilePromise.catch(() => undefined);
    }
    if (this.termQueues.size > 0) {
      await Promise.allSettled(Array.from(this.termQueues.values()));
    }
  }

  getTrackedTerminalSnapshot(): Array<{
    termId: string;
    hasEnvTermId: boolean;
    name: string;
  }> {
    const out: Array<{ termId: string; hasEnvTermId: boolean; name: string }> =
      [];
    for (const [term, termId] of this.termToId.entries()) {
      if (this.closedTermIds.has(termId) || term.exitStatus !== undefined) {
        continue;
      }
      out.push({
        termId,
        hasEnvTermId: this.extractEnvTermId(term) !== null,
        name: term.name,
      });
    }
    return out;
  }

  private async arbitrateDuplicateEnvTermId(
    envTermId: string,
    requestingTerm?: vscode.Terminal
  ): Promise<vscode.Terminal | null> {
    let winnerResult: vscode.Terminal | null = null;
    await this.enqueueTerminalOp(envTermId, async () => {
      if (this.closedTermIds.has(envTermId)) {
        const currentLive = this.getLiveTerminalsWithEnvTermId(
          envTermId,
          requestingTerm
        );
        this.clearUnverifiedEnvMappings(envTermId, currentLive);
        winnerResult = null;
        return;
      }

      let matchingTerms = this.getLiveTerminalsWithEnvTermId(
        envTermId,
        requestingTerm
      );
      if (matchingTerms.length === 0) {
        this.clearUnverifiedEnvMappings(envTermId, []);
        winnerResult = null;
        return;
      }

      const initialSnap = this.hubClient.readSnapshot();
      if (initialSnap.corrupt) {
        this.clearUnverifiedEnvMappings(envTermId, matchingTerms);
        winnerResult = null;
        return;
      }

      interface EnvCandidateInfo {
        term: vscode.Terminal;
        pid: number | undefined;
        procStartMs: number | null;
      }
      const resolvedCache = new Map<vscode.Terminal, EnvCandidateInfo>();
      for (let round = 0; round < 3; round++) {
        const toResolve = matchingTerms.filter((t) => !resolvedCache.has(t));
        if (toResolve.length > 0) {
          const batch = await Promise.all(
            toResolve.map(async (t): Promise<EnvCandidateInfo> => {
              const pid = await t.processId;
              const procStartMs =
                pid !== undefined &&
                !this.closedTerminals.has(t) &&
                t.exitStatus === undefined
                  ? await this.getProcessStartTimeMs(pid)
                  : null;
              return { term: t, pid, procStartMs };
            })
          );
          for (const info of batch) {
            resolvedCache.set(info.term, info);
          }
        }
        const nextTerms = this.getLiveTerminalsWithEnvTermId(
          envTermId,
          requestingTerm
        );
        const sameSet =
          nextTerms.length === matchingTerms.length &&
          nextTerms.every((t) => matchingTerms.includes(t));
        matchingTerms = nextTerms;
        if (sameSet) {
          break;
        }
      }

      if (this.closedTermIds.has(envTermId) || matchingTerms.length === 0) {
        this.clearUnverifiedEnvMappings(envTermId, matchingTerms);
        winnerResult = null;
        return;
      }

      const snap = this.hubClient.readSnapshot();
      if (snap.corrupt) {
        this.clearUnverifiedEnvMappings(envTermId, matchingTerms);
        winnerResult = null;
        return;
      }

      const rec = snap.state.terminals[envTermId];
      if (!rec || rec.closed || rec.shell_pid === undefined || rec.shell_pid === null) {
        this.clearUnverifiedEnvMappings(envTermId, matchingTerms);
        winnerResult = null;
        return;
      }

      const candidates = matchingTerms
        .map((t) => resolvedCache.get(t))
        .filter((info): info is EnvCandidateInfo => Boolean(info));
      const pidMatches = candidates.filter((c) => c.pid === rec.shell_pid);

      let matchedCandidates: EnvCandidateInfo[] = [];
      if (
        rec.shell_pid_started_at_ms !== undefined &&
        rec.shell_pid_started_at_ms !== null
      ) {
        if (
          typeof rec.shell_pid_started_at_ms === "number" &&
          Number.isFinite(rec.shell_pid_started_at_ms)
        ) {
          matchedCandidates = pidMatches.filter(
            (c) =>
              c.procStartMs !== null &&
              Math.abs(c.procStartMs - rec.shell_pid_started_at_ms!) <= 1000
          );
        }
      } else if (pidMatches.length === 1) {
        matchedCandidates = pidMatches;
      }

      if (matchedCandidates.length !== 1) {
        const unverifiedCands = new Set<vscode.Terminal>();
        if (
          typeof rec.shell_pid_started_at_ms === "number" &&
          Number.isFinite(rec.shell_pid_started_at_ms)
        ) {
          for (const c of pidMatches) {
            if (c.procStartMs === null) {
              unverifiedCands.add(c.term);
            }
          }
        }
        this.clearUnverifiedEnvMappings(
          envTermId,
          matchingTerms,
          unverifiedCands.size > 0 ? unverifiedCands : undefined
        );
        winnerResult = null;
        return;
      }

      const winnerInfo = matchedCandidates[0];
      const winner = winnerInfo.term;
      if (this.closedTerminals.has(winner) || winner.exitStatus !== undefined) {
        this.clearUnverifiedEnvMappings(envTermId, matchingTerms);
        winnerResult = null;
        return;
      }

      for (const cand of matchingTerms) {
        if (cand !== winner) {
          this.unverifiedEnvTerminals.delete(cand);
          this.rejectedEnvTerminals.add(cand);
          if (this.termToId.get(cand) === envTermId) {
            this.termToId.delete(cand);
          }
        } else {
          this.rejectedEnvTerminals.delete(winner);
          this.unverifiedEnvTerminals.delete(winner);
        }
      }
      this.bindTerminalMapping(
        winner,
        envTermId,
        winnerInfo.pid !== undefined
          ? { pid: winnerInfo.pid, startedAtMs: winnerInfo.procStartMs }
          : undefined
      );

      const supportsStartTime =
        typeof this.hubClient.getSupportsShellPidStartedAt !== "function" ||
        this.hubClient.getSupportsShellPidStartedAt();
      const hasRecordedStartTime =
        typeof rec.shell_pid_started_at_ms === "number" &&
        Number.isFinite(rec.shell_pid_started_at_ms);
      if (
        supportsStartTime &&
        !hasRecordedStartTime &&
        winnerInfo.pid !== undefined &&
        winnerInfo.procStartMs !== null
      ) {
        if (await this.canAutoWriteState()) {
          const postWriteSnap = this.hubClient.readSnapshot();
          const postWriteRec = postWriteSnap.state.terminals[envTermId];
          if (
            !postWriteSnap.corrupt &&
            !this.closedTermIds.has(envTermId) &&
            !this.closedTerminals.has(winner) &&
            winner.exitStatus === undefined &&
            this.idToTerm.get(envTermId) === winner &&
            postWriteRec &&
            !postWriteRec.closed &&
            postWriteRec.shell_pid === winnerInfo.pid &&
            (postWriteRec.shell_pid_started_at_ms === undefined ||
              postWriteRec.shell_pid_started_at_ms === null)
          ) {
            try {
              const regRes = await this.hubClient.registerTerminal({
                termId: envTermId,
                shellPid: winnerInfo.pid,
                shellPidStartedAtMs: winnerInfo.procStartMs,
                requireExistingOpen: true,
                expectedCurrentShellPid: winnerInfo.pid,
                expectEmptyCurrentShellPidStartedAt: true,
              });
              if (regRes.ok && regRes.skipped_ownership_mismatch) {
                this.rejectedEnvTerminals.add(winner);
                this.evictTerminalMapping(winner, envTermId);
                winnerResult = null;
                return;
              }
              if (!(regRes.ok && regRes.skipped_legacy_unsafe_sync)) {
                this.recordRegisteredBoundIdentity(
                  winner,
                  envTermId,
                  winnerInfo.pid,
                  winnerInfo.procStartMs,
                  regRes
                );
              }
            } catch {
              // Ignore registration errors for transient terminals.
            }
          }
        }
      }

      if (
        this.disposed ||
        this.closedTermIds.has(envTermId) ||
        !this.isTerminalLive(winner) ||
        this.idToTerm.get(envTermId) !== winner
      ) {
        winnerResult = null;
        return;
      }
      const postArbitrateSnap = this.hubClient.readSnapshot();
      const postArbitrateRec = postArbitrateSnap.state.terminals[envTermId];
      if (
        postArbitrateSnap.corrupt ||
        !postArbitrateRec ||
        postArbitrateRec.closed ||
        postArbitrateRec.shell_pid !== winnerInfo.pid
      ) {
        this.evictTerminalMapping(winner, envTermId);
        winnerResult = null;
        return;
      }

      this.emitMappedTerminalChange(winner, envTermId);
      winnerResult = winner;
    });
    return winnerResult;
  }

  private async doTrackExistingTerminal(
    term: vscode.Terminal
  ): Promise<string | null> {
    if (term.exitStatus !== undefined || this.closedTerminals.has(term)) {
      return null;
    }
    const envTermId = this.extractEnvTermId(term);
    if (envTermId) {
      if (this.pendingLegacyCreationTermIds.has(envTermId)) {
        return this.closedTermIds.has(envTermId) ? null : envTermId;
      }
      if (this.closedTermIds.has(envTermId)) {
        return null;
      }
      const initialEnvMatches = this.getLiveTerminalsWithEnvTermId(
        envTermId,
        term
      );
      if (initialEnvMatches.length > 1) {
        const winner = await this.arbitrateDuplicateEnvTermId(envTermId, term);
        return winner === term ? envTermId : null;
      }
      if (this.rejectedEnvTerminals.has(term)) {
        return null;
      }
      const existingOwner = this.idToTerm.get(envTermId);
      if (
        existingOwner &&
        existingOwner !== term &&
        this.isTerminalLive(existingOwner)
      ) {
        return null;
      }
      const pid = await term.processId;
      if (
        this.closedTermIds.has(envTermId) ||
        this.closedTerminals.has(term) ||
        term.exitStatus !== undefined ||
        this.rejectedEnvTerminals.has(term)
      ) {
        this.evictTerminalMapping(term, envTermId);
        return null;
      }
      if (this.pendingLegacyCreationTermIds.has(envTermId)) {
        return this.closedTermIds.has(envTermId) ? null : envTermId;
      }
      if (this.getLiveTerminalsWithEnvTermId(envTermId, term).length > 1) {
        const winner = await this.arbitrateDuplicateEnvTermId(envTermId, term);
        return winner === term ? envTermId : null;
      }
      const postPidOwner = this.idToTerm.get(envTermId);
      if (
        postPidOwner &&
        postPidOwner !== term &&
        this.isTerminalLive(postPidOwner)
      ) {
        if (this.termToId.get(term) === envTermId) {
          this.termToId.delete(term);
        }
        return null;
      }
      if (pid === undefined) {
        const snapNoPid = this.hubClient.readSnapshot();
        if (!snapNoPid.corrupt && this.coreCompatState !== "incompatible") {
          const recNoPid = snapNoPid.state.terminals[envTermId];
          if (
            recNoPid &&
            (recNoPid.closed ||
              (recNoPid.shell_pid !== undefined && recNoPid.shell_pid !== null))
          ) {
            this.rejectedEnvTerminals.add(term);
            this.evictTerminalMapping(term, envTermId);
            return null;
          }
        }
        this.bindTerminalMapping(term, envTermId);
        this.emitMappedTerminalChange(term, envTermId);
        return envTermId;
      }

      const snap = this.hubClient.readSnapshot();
      if (snap.corrupt || this.coreCompatState === "incompatible") {
        this.bindTerminalMapping(term, envTermId);
        this.emitMappedTerminalChange(term, envTermId);
        return envTermId;
      }
      const existingRec = snap.state.terminals[envTermId];
      if (
        existingRec &&
        this.classifyPersistedRecordPidStartMatch(existingRec, pid) ===
          "mismatch"
      ) {
        this.unverifiedEnvTerminals.delete(term);
        this.rejectedEnvTerminals.add(term);
        this.evictTerminalMapping(term, envTermId);
        return null;
      }
      const supportsStartTime =
        typeof this.hubClient.getSupportsShellPidStartedAt !== "function" ||
        this.hubClient.getSupportsShellPidStartedAt();
      const hasRecordedStartTime =
        typeof existingRec?.shell_pid_started_at_ms === "number" &&
        Number.isFinite(existingRec.shell_pid_started_at_ms);

      let preVerifiedOsStartMs: number | null | undefined = undefined;
      let alreadySynced = false;
      if (
        existingRec &&
        !existingRec.closed &&
        existingRec.shell_pid === pid &&
        hasRecordedStartTime
      ) {
        // Always measure OS start time before binding term -> envTermId or termBoundIdentity.
        const osStartMs = await this.getProcessStartTimeMs(pid);
        preVerifiedOsStartMs = osStartMs;
        if (
          this.closedTermIds.has(envTermId) ||
          this.closedTerminals.has(term) ||
          term.exitStatus !== undefined ||
          this.rejectedEnvTerminals.has(term)
        ) {
          this.evictTerminalMapping(term, envTermId);
          return null;
        }
        if (this.getLiveTerminalsWithEnvTermId(envTermId, term).length > 1) {
          const winner = await this.arbitrateDuplicateEnvTermId(envTermId, term);
          return winner === term ? envTermId : null;
        }
        const postStartOwner = this.idToTerm.get(envTermId);
        if (
          postStartOwner &&
          postStartOwner !== term &&
          this.isTerminalLive(postStartOwner)
        ) {
          if (this.termToId.get(term) === envTermId) {
            this.termToId.delete(term);
          }
          return null;
        }
        const postSnap = this.hubClient.readSnapshot();
        if (postSnap.corrupt || this.getCoreCompatState() === "incompatible") {
          this.bindTerminalMapping(term, envTermId);
          this.emitMappedTerminalChange(term, envTermId);
          return envTermId;
        }
        const freshRec = postSnap.state.terminals[envTermId];
        const matchStatus = this.classifyPersistedRecordPidStartMatch(
          freshRec,
          pid,
          osStartMs
        );
        if (!freshRec || matchStatus === "mismatch") {
          this.unverifiedEnvTerminals.delete(term);
          this.rejectedEnvTerminals.add(term);
          this.evictTerminalMapping(term, envTermId);
          return null;
        }
        if (matchStatus === "unverified") {
          this.unverifiedEnvTerminals.add(term);
          this.evictTerminalMapping(term, envTermId);
          return null;
        }
        const freshHasStartTime =
          typeof freshRec.shell_pid_started_at_ms === "number" &&
          Number.isFinite(freshRec.shell_pid_started_at_ms);
        if (
          freshRec.shell_pid === pid &&
          (freshHasStartTime || !supportsStartTime)
        ) {
          this.bindTerminalMapping(term, envTermId, {
            pid,
            startedAtMs: osStartMs,
          });
          alreadySynced = true;
        } else {
          this.bindTerminalMapping(term, envTermId, {
            pid,
            startedAtMs: osStartMs,
          });
        }
      } else {
        this.bindTerminalMapping(term, envTermId, {
          pid,
          startedAtMs: null,
        });
        alreadySynced = Boolean(
          existingRec &&
            !existingRec.closed &&
            existingRec.shell_pid === pid &&
            !supportsStartTime
        );
      }

      if (!alreadySynced) {
        let needDuplicateArbitration = false;
        await this.enqueueTerminalOp(envTermId, async () => {
          if (
            this.closedTermIds.has(envTermId) ||
            this.closedTerminals.has(term) ||
            term.exitStatus !== undefined ||
            this.rejectedEnvTerminals.has(term)
          ) {
            return;
          }
          if (this.getLiveTerminalsWithEnvTermId(envTermId, term).length > 1) {
            needDuplicateArbitration = true;
            return;
          }
          const preLookupOwner = this.idToTerm.get(envTermId);
          if (
            preLookupOwner &&
            preLookupOwner !== term &&
            this.isTerminalLive(preLookupOwner)
          ) {
            return;
          }
          const latestSnap = this.hubClient.readSnapshot();
          const compatNow = this.getCoreCompatState();
          if (latestSnap.corrupt || compatNow === "incompatible") {
            return;
          }
          const latestRec = latestSnap.state.terminals[envTermId];
          if (compatNow === "unknown") {
            if (
              (latestRec &&
                this.classifyPersistedRecordPidStartMatch(latestRec, pid) ===
                  "mismatch") ||
              (existingRec && !latestRec)
            ) {
              if (latestRec) {
                this.unverifiedEnvTerminals.delete(term);
                this.rejectedEnvTerminals.add(term);
              }
              this.evictTerminalMapping(term, envTermId);
            } else {
              this.markDeferredOpsPending();
            }
            return;
          }
          if (
            (latestRec && latestRec.closed) ||
            (existingRec && !latestRec)
          ) {
            if (latestRec?.closed) {
              this.unverifiedEnvTerminals.delete(term);
              this.rejectedEnvTerminals.add(term);
            }
            this.evictTerminalMapping(term, envTermId);
            return;
          }
          const latestSupportsStartTime =
            typeof this.hubClient.getSupportsShellPidStartedAt !== "function" ||
            this.hubClient.getSupportsShellPidStartedAt();
          const latestHasStartTime =
            typeof latestRec?.shell_pid_started_at_ms === "number" &&
            Number.isFinite(latestRec.shell_pid_started_at_ms);
          if (
            latestRec &&
            !latestRec.closed &&
            latestRec.shell_pid === pid &&
            !latestHasStartTime &&
            !latestSupportsStartTime
          ) {
            return;
          }
          const startedAtMs =
            preVerifiedOsStartMs !== undefined
              ? preVerifiedOsStartMs
              : await this.getProcessStartTimeMs(pid);
          if (
            this.closedTermIds.has(envTermId) ||
            this.closedTerminals.has(term) ||
            term.exitStatus !== undefined ||
            this.rejectedEnvTerminals.has(term)
          ) {
            return;
          }
          if (this.getLiveTerminalsWithEnvTermId(envTermId, term).length > 1) {
            needDuplicateArbitration = true;
            return;
          }
          const postLookupOwner = this.idToTerm.get(envTermId);
          if (
            (postLookupOwner &&
              postLookupOwner !== term &&
              this.isTerminalLive(postLookupOwner)) ||
            this.termToId.get(term) !== envTermId
          ) {
            return;
          }
          const postLookupSnap = this.hubClient.readSnapshot();
          if (
            postLookupSnap.corrupt ||
            this.getCoreCompatState() === "incompatible"
          ) {
            return;
          }
          const postLookupRec = postLookupSnap.state.terminals[envTermId];
          if (postLookupRec) {
            const postMatchStatus = this.classifyPersistedRecordPidStartMatch(
              postLookupRec,
              pid,
              startedAtMs
            );
            if (postMatchStatus === "mismatch") {
              this.unverifiedEnvTerminals.delete(term);
              this.rejectedEnvTerminals.add(term);
              this.evictTerminalMapping(term, envTermId);
              return;
            }
            if (postMatchStatus === "unverified") {
              this.unverifiedEnvTerminals.add(term);
              this.evictTerminalMapping(term, envTermId);
              return;
            }
          }
          if (!postLookupRec && (latestRec || existingRec)) {
            this.evictTerminalMapping(term, envTermId);
            return;
          }
          if (
            !postLookupRec ||
            (!postLookupRec.closed &&
              (postLookupRec.shell_pid === undefined ||
                postLookupRec.shell_pid === null ||
                postLookupRec.shell_pid === pid))
          ) {
            this.recordVerifiedBoundIdentity(term, envTermId, pid, startedAtMs);
          }
          if (!(await this.canAutoWriteState())) {
            return;
          }
          if (
            this.closedTermIds.has(envTermId) ||
            this.closedTerminals.has(term) ||
            term.exitStatus !== undefined ||
            this.rejectedEnvTerminals.has(term)
          ) {
            return;
          }
          if (this.getLiveTerminalsWithEnvTermId(envTermId, term).length > 1) {
            needDuplicateArbitration = true;
            return;
          }
          const postCompatOwner = this.idToTerm.get(envTermId);
          if (
            (postCompatOwner &&
              postCompatOwner !== term &&
              this.isTerminalLive(postCompatOwner)) ||
            this.termToId.get(term) !== envTermId
          ) {
            return;
          }
          await this.syncEnvTerminalRegistration(
            term,
            envTermId,
            pid,
            startedAtMs,
            Boolean(postLookupRec || latestRec || existingRec),
            latestSupportsStartTime
          );
        });
        if (needDuplicateArbitration) {
          const winner = await this.arbitrateDuplicateEnvTermId(
            envTermId,
            term
          );
          return winner === term ? envTermId : null;
        }
      }
      if (
        this.closedTermIds.has(envTermId) ||
        this.closedTerminals.has(term) ||
        term.exitStatus !== undefined ||
        this.rejectedEnvTerminals.has(term) ||
        this.termToId.get(term) !== envTermId
      ) {
        return null;
      }
      this.emitMappedTerminalChange(term, envTermId);
      return envTermId;
    }

    const pid = await term.processId;
    if (term.exitStatus !== undefined || this.closedTerminals.has(term)) {
      return null;
    }
    const mappedDuringPid = this.termToId.get(term);
    if (mappedDuringPid) {
      return this.closedTermIds.has(mappedDuringPid) ? null : mappedDuringPid;
    }
    const initialSnap = this.hubClient.readSnapshot();
    if (initialSnap.corrupt) {
      return null;
    }

    let rejectedConflict = false;
    if (pid !== undefined) {
      const { matched, procStartMs, rejectedConflict: conflict } =
        await this.verifyUniqueShellPidFallback(
          initialSnap.state.terminals,
          pid,
          term
        );
      if (
        this.disposed ||
        term.exitStatus !== undefined ||
        this.closedTerminals.has(term)
      ) {
        return null;
      }
      const mappedAfterStart = this.termToId.get(term);
      if (mappedAfterStart) {
        return this.closedTermIds.has(mappedAfterStart) ? null : mappedAfterStart;
      }
      if (matched && !this.closedTermIds.has(matched.term_id)) {
        const postMatchSnap = this.hubClient.readSnapshot();
        if (postMatchSnap.corrupt) {
          return null;
        }
        const freshRec = postMatchSnap.state.terminals[matched.term_id];
        const currentOwner = this.idToTerm.get(matched.term_id);
        if (
          !freshRec ||
          freshRec.closed ||
          freshRec.shell_pid !== pid ||
          this.extractEnvTermId(term) !== null ||
          (currentOwner &&
            currentOwner !== term &&
            this.isTerminalLive(currentOwner))
        ) {
          rejectedConflict = true;
        } else {
          this.bindTerminalMapping(term, matched.term_id, {
            pid,
            startedAtMs: procStartMs,
          });
          this.emitMappedTerminalChange(term, matched.term_id);
          return matched.term_id;
        }
      } else {
        rejectedConflict = conflict;
      }
    }

    const postSnap = this.hubClient.readSnapshot();
    if (postSnap.corrupt) {
      return null;
    }
    const termId = this.allocateUnboundSelfTermId(
      pid,
      postSnap.state.terminals,
      rejectedConflict
    );
    if (
      this.closedTermIds.has(termId) ||
      this.closedTerminals.has(term) ||
      term.exitStatus !== undefined
    ) {
      return null;
    }
    const mappedBeforeAllocBind = this.termToId.get(term);
    if (mappedBeforeAllocBind) {
      return this.closedTermIds.has(mappedBeforeAllocBind)
        ? null
        : mappedBeforeAllocBind;
    }
    this.bindTerminalMapping(
      term,
      termId,
      pid !== undefined ? { pid, startedAtMs: null } : undefined
    );

    if (!postSnap.state.terminals[termId] && this.coreCompatState !== "incompatible") {
      await this.enqueueTerminalOp(termId, async () => {
        if (
          this.closedTermIds.has(termId) ||
          this.closedTerminals.has(term) ||
          term.exitStatus !== undefined ||
          this.coreCompatState === "incompatible" ||
          this.termToId.get(term) !== termId
        ) {
          return;
        }
        if (this.coreCompatState === "unknown") {
          this.markDeferredOpsPending();
          return;
        }
        const latestSnap = this.hubClient.readSnapshot();
        if (latestSnap.corrupt || latestSnap.state.terminals[termId]) {
          return;
        }
        const startedAtMs =
          pid !== undefined ? await this.getProcessStartTimeMs(pid) : null;
        if (
          this.closedTermIds.has(termId) ||
          this.closedTerminals.has(term) ||
          term.exitStatus !== undefined ||
          this.termToId.get(term) !== termId
        ) {
          return;
        }
        this.recordVerifiedBoundIdentity(term, termId, pid, startedAtMs);
        if (!(await this.canAutoWriteState())) {
          return;
        }
        if (
          this.closedTermIds.has(termId) ||
          this.closedTerminals.has(term) ||
          term.exitStatus !== undefined ||
          this.termToId.get(term) !== termId
        ) {
          return;
        }
        await this.registerSelfOpenedTerminalIfAbsent(
          term,
          termId,
          pid,
          startedAtMs
        );
      });
    }
    if (this.closedTermIds.has(termId) || this.closedTerminals.has(term)) {
      return null;
    }
    this.emitMappedTerminalChange(term, termId);
    return termId;
  }

  private emitActiveTargetIfChanged(next: string | null): void {
    this.activeTargetKey = next;
    if (this.lastEmittedTargetKey === next) {
      return;
    }
    this.lastEmittedTargetKey = next;
    this.onActiveTargetChangedEmitter.fire(next);
  }

  private async prefetchTerminalPids(
    terminals: readonly vscode.Terminal[]
  ): Promise<void> {
    if (
      this.disposed ||
      typeof this.hubClient.procInfo !== "function"
    ) {
      return;
    }
    const pids: number[] = [];
    for (const t of terminals) {
      try {
        const pid = await Promise.resolve(t.processId);
        if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
          pids.push(pid);
        }
      } catch {
        // ignore
      }
    }
    if (pids.length === 0 || this.disposed) {
      return;
    }
    try {
      const res = await this.hubClient.procInfo(pids);
      if (res?.ok && res.processes) {
        const now = Date.now();
        for (const [pidStr, info] of Object.entries(res.processes)) {
          const p = Number(pidStr);
          if (Number.isInteger(p) && p > 0) {
            this.pidStartCache.set(p, {
              startedAtMs:
                info && typeof info.started_at_ms === "number"
                  ? info.started_at_ms
                  : null,
              cachedAtMs: now,
            });
          }
        }
      }
    } catch {
      // Fallback to individual lookup on error
    }
  }

  private async lookupProcessStartTimeCached(
    pid: number,
    fallbackFn: (pid: number) => Promise<number | null>
  ): Promise<number | null> {
    if (this.hasCustomStartTimeFn) {
      return fallbackFn(pid);
    }
    const now = Date.now();
    const cached = this.pidStartCache.get(pid);
    if (cached && now - cached.cachedAtMs < 30_000) {
      return cached.startedAtMs;
    }
    const inflight = this.pidStartInflight.get(pid);
    if (inflight) {
      return inflight;
    }
    const p = (async (): Promise<number | null> => {
      try {
        if (typeof this.hubClient.procInfo === "function") {
          const res = await this.hubClient.procInfo([pid]);
          const rec = res?.ok ? res.processes?.[String(pid)] : undefined;
          if (rec) {
            const val =
              typeof rec.started_at_ms === "number" ? rec.started_at_ms : null;
            this.pidStartCache.set(pid, { startedAtMs: val, cachedAtMs: Date.now() });
            return val;
          }
        }
        const val = await fallbackFn(pid);
        this.pidStartCache.set(pid, { startedAtMs: val, cachedAtMs: Date.now() });
        return val;
      } finally {
        this.pidStartInflight.delete(pid);
      }
    })();
    this.pidStartInflight.set(pid, p);
    return p;
  }

  async handleActiveTerminalChanged(
    term: vscode.Terminal | undefined
  ): Promise<void> {
    const myGen = ++this.focusGen;
    this.lastFocusChangedTerminal = term ?? null;
    if (!term) {
      this.emitActiveTargetIfChanged(null);
      return;
    }

    // Immediately clear or compute provisional target so unbound terminals never inherit a previous terminal's target.
    const knownTid = this.getTermIdForTerminal(term);
    const preSnapResult = this.hubClient.readSnapshot();
    const provisional =
      !preSnapResult.corrupt &&
      this.coreCompatState === "compatible" &&
      knownTid
        ? this.resolveTargetFromTermRec(preSnapResult.state, knownTid)
        : null;
    this.emitActiveTargetIfChanged(provisional);

    const termId = await this.trackExistingTerminal(term);
    if (
      myGen !== this.focusGen ||
      !this.isTerminalLive(term) ||
      (vscode.window.activeTerminal !== undefined &&
        vscode.window.activeTerminal !== term)
    ) {
      return;
    }
    if (!termId || this.closedTermIds.has(termId)) {
      this.emitActiveTargetIfChanged(null);
      return;
    }

    await (this.termQueues.get(termId) ?? Promise.resolve());
    if (
      myGen !== this.focusGen ||
      this.closedTermIds.has(termId) ||
      !this.isTerminalLive(term) ||
      (vscode.window.activeTerminal !== undefined &&
        vscode.window.activeTerminal !== term)
    ) {
      return;
    }

    const snapBeforeFocus = this.hubClient.readSnapshot();
    if (snapBeforeFocus.corrupt || this.coreCompatState === "incompatible") {
      this.emitActiveTargetIfChanged(null);
      return;
    }

    await this.enqueueFocusOp(async () => {
      if (
        myGen !== this.focusGen ||
        this.closedTermIds.has(termId) ||
        !this.isTerminalLive(term) ||
        (vscode.window.activeTerminal !== undefined &&
          vscode.window.activeTerminal !== term)
      ) {
        return;
      }
      // Audit §11.2: Check AFTER earlier focusQueue ops settle so out-of-order focus races are never skipped.
      const settledSnap = this.hubClient.readSnapshot();
      const termRecNow = !settledSnap.corrupt
        ? settledSnap.state.terminals?.[termId]
        : undefined;
      if (termRecNow && !termRecNow.closed && termRecNow.focused === true) {
        const anyOtherFocused = Object.entries(
          settledSnap.state.terminals ?? {}
        ).some(([tid, t]) => tid !== termId && Boolean(t?.focused));
        const boundSkey = termRecNow.session_key;
        const boundSess = boundSkey
          ? settledSnap.state.sessions?.[boundSkey]
          : undefined;
        const needsClear = Boolean(
          boundSess &&
            (boundSess.unseen_reply || boundSess.status === "your_turn")
        );
        if (!anyOtherFocused && !needsClear) {
          recordPerfCounter("focusStateWritesSkipped", 1);
          const resolved = this.resolveTargetFromTermRec(
            settledSnap.state,
            termId
          );
          this.emitActiveTargetIfChanged(resolved);
          return;
        }
      }
      if (!(await this.canAutoWriteState())) {
        if (myGen === this.focusGen) {
          this.emitActiveTargetIfChanged(null);
        }
        return;
      }
      if (
        myGen !== this.focusGen ||
        this.closedTermIds.has(termId) ||
        !this.isTerminalLive(term) ||
        (vscode.window.activeTerminal !== undefined &&
          vscode.window.activeTerminal !== term)
      ) {
        return;
      }
      try {
        const res = await this.hubClient.focusTerminal(termId);
        if (myGen !== this.focusGen || this.closedTermIds.has(termId)) {
          return;
        }
        const snap = this.hubClient.readSnapshot().state;
        let nextTarget: string | null = null;
        if (res.ok && res.session_key) {
          nextTarget = res.session_key;
        } else {
          nextTarget = this.resolveTargetFromTermRec(snap, termId);
        }
        this.emitActiveTargetIfChanged(nextTarget);
      } catch {
        if (myGen !== this.focusGen) {
          return;
        }
        const snap = this.hubClient.readSnapshot().state;
        const fallbackTarget = this.resolveTargetFromTermRec(snap, termId);
        this.emitActiveTargetIfChanged(fallbackTarget);
      }
    });
  }

  async handleTerminalClosed(term: vscode.Terminal): Promise<void> {
    this.closedTerminals.add(term);
    const trackedWinKey = this.cardWindowTracker.getWindowKeyForTerminal(term);
    this.cardWindowTracker.onTerminalClosed(term);
    if (trackedWinKey) {
      if (this.cardWindowTracker.getTrackedTerminals(trackedWinKey).length > 0) {
        this.persistCardWindowHint(trackedWinKey);
      } else {
        this.cardWindowTracker.forgetWindow(trackedWinKey);
        this.deleteCardWindowHint(trackedWinKey);
      }
    }
    const mappedId = this.termToId.get(term);
    const boundSnapshot = this.termBoundIdentity.get(term);
    this.termToId.delete(term);
    this.termBoundIdentity.delete(term);
    let termId: string | null = mappedId ?? null;
    if (!termId) {
      const envId = this.extractEnvTermId(term);
      if (
        envId &&
        !this.rejectedEnvTerminals.has(term) &&
        !this.closedTermIds.has(envId)
      ) {
        const envOwner = this.idToTerm.get(envId);
        const otherLiveWithEnv = this.getLiveTerminalsWithEnvTermId(envId).some(
          (t) => t !== term
        );
        if (
          !otherLiveWithEnv &&
          (!envOwner || envOwner === term || !this.isTerminalLive(envOwner))
        ) {
          termId = envId;
        }
      }
    }
    if (!termId || this.closedTermIds.has(termId)) {
      return;
    }
    const currentOwner = this.idToTerm.get(termId);
    if (
      currentOwner &&
      currentOwner !== term &&
      this.isTerminalLive(currentOwner)
    ) {
      return;
    }
    let boundForTerm:
      | { pid?: number; startedAtMs?: number | null }
      | undefined =
      boundSnapshot && boundSnapshot.termId === termId
        ? boundSnapshot
        : undefined;
    if (!boundForTerm && this.extractEnvTermId(term) === termId) {
      const settledPid = await Promise.race<number | undefined>([
        Promise.resolve(term.processId).catch(() => undefined),
        new Promise<undefined>((resolve) =>
          setTimeout(() => resolve(undefined), 50)
        ),
      ]);
      if (
        typeof settledPid === "number" &&
        Number.isInteger(settledPid) &&
        settledPid > 0
      ) {
        boundForTerm = { pid: settledPid, startedAtMs: null };
      }
      if (this.disposed || this.closedTermIds.has(termId)) {
        return;
      }
      const postPidOwner = this.idToTerm.get(termId);
      if (
        postPidOwner &&
        postPidOwner !== term &&
        this.isTerminalLive(postPidOwner)
      ) {
        return;
      }
    }
    const exitCode = term.exitStatus?.code;
    const preSnapResult = this.hubClient.readSnapshot();
    if (preSnapResult.corrupt || this.coreCompatState === "incompatible") {
      this.closedTermIds.add(termId);
      if (this.idToTerm.get(termId) === term) {
        this.idToTerm.delete(termId);
      }
      if (this.activeTargetKey === `term:${termId}`) {
        this.activeTargetKey = null;
        this.onActiveTargetChangedEmitter.fire(null);
      }
      this.onTerminalStateChangedEmitter.fire();
      return;
    }
    const preSnap = preSnapResult.state;
    const preTerm = preSnap.terminals[termId];
    if (
      preTerm &&
      !this.isPersistedRecordStillOwnedByTerminal(
        term,
        termId,
        preTerm,
        boundForTerm
      )
    ) {
      if (this.idToTerm.get(termId) === term) {
        this.idToTerm.delete(termId);
      }
      if (
        this.activeTargetKey === `term:${termId}` &&
        (!currentOwner || currentOwner === term)
      ) {
        this.activeTargetKey = null;
        this.onActiveTargetChangedEmitter.fire(null);
      }
      this.onTerminalStateChangedEmitter.fire();
      return;
    }
    const wasPendingReopen =
      preTerm?.binding_state === "pending_reopen" &&
      preTerm?.reopen_state === "pending";

    this.closedTermIds.add(termId);
    if (this.idToTerm.get(termId) === term) {
      this.idToTerm.delete(termId);
    }
    if (this.activeTargetKey === `term:${termId}`) {
      this.activeTargetKey = null;
      this.onActiveTargetChangedEmitter.fire(null);
    }
    await this.enqueueTerminalOp(termId, async () => {
      if (!this.canProceedWithQueuedClose(term, termId, boundForTerm)) {
        return;
      }
      if (!(await this.canAutoWriteState())) {
        if (
          !this.disposed &&
          (this.coreCompatState === "pending" ||
            this.coreCompatState === "unknown")
        ) {
          this.deferredCloseOps.set(termId, {
            term,
            boundPid: boundForTerm?.pid,
            boundStartedAtMs: boundForTerm?.startedAtMs ?? null,
          });
          this.markDeferredOpsPending();
        }
        return;
      }
      if (!this.canProceedWithQueuedClose(term, termId, boundForTerm)) {
        return;
      }
      const latestSnap = this.hubClient.readSnapshot();
      if (latestSnap.corrupt) {
        return;
      }
      const latestRec = latestSnap.state.terminals[termId];
      if (
        latestRec &&
        !this.isPersistedRecordStillOwnedByTerminal(
          term,
          termId,
          latestRec,
          boundForTerm
        )
      ) {
        this.closedTermIds.delete(termId);
        return;
      }
      await this.executeGuardedCloseTerminal(
        term,
        termId,
        latestRec,
        boundForTerm?.pid,
        boundForTerm?.startedAtMs ?? null
      );
    });

    const postSnap = this.hubClient.readSnapshot().state;
    const postTerm = postSnap.terminals[termId];
    const closedPendingReopen =
      wasPendingReopen ||
      (postTerm?.binding_state === "pending_reopen" &&
        postTerm?.reopen_state === "unconfirmed");
    if (closedPendingReopen) {
      const expKey = postTerm?.expected_session_key ?? preTerm?.expected_session_key;
      if (
        (expKey && this.activeTargetKey === expKey) ||
        this.activeTargetKey === `term:${termId}`
      ) {
        this.activeTargetKey = null;
        this.onActiveTargetChangedEmitter.fire(null);
      }
      if (exitCode !== undefined && exitCode !== 0) {
        const expSess = expKey ? postSnap.sessions[expKey] : undefined;
        const label =
          (expSess ? resolveSessionDisplayLabel(expSess) : undefined) ??
          postTerm?.label ??
          termId;
        void vscode.window.showWarningMessage(
          `「${label}」恢复未确认（终端进程异常退出，退出码 ${exitCode}）。原待附内容已保留，可重试或改用“定位终端…”。`
        );
      }
    }
    this.onTerminalStateChangedEmitter.fire();
  }

  getTermIdForTerminal(term: vscode.Terminal | undefined): string | null {
    if (!term || this.closedTerminals.has(term) || term.exitStatus !== undefined) {
      return null;
    }
    const mapped = this.termToId.get(term);
    if (mapped !== undefined) {
      return this.closedTermIds.has(mapped) ? null : mapped;
    }
    const envId = this.extractEnvTermId(term);
    if (
      !envId ||
      this.closedTermIds.has(envId) ||
      this.rejectedEnvTerminals.has(term) ||
      this.unverifiedEnvTerminals.has(term)
    ) {
      return null;
    }
    const owner = this.idToTerm.get(envId);
    if (owner && owner !== term && this.isTerminalLive(owner)) {
      return null;
    }
    if (this.getLiveTerminalsWithEnvTermId(envId, term).length > 1) {
      return null;
    }
    return envId;
  }

  getTerminalForTermId(termId: string): vscode.Terminal | null {
    if (this.closedTermIds.has(termId)) {
      return null;
    }
    return this.idToTerm.get(termId) ?? null;
  }

  getActiveTargetKey(state?: HubState): string | null {
    const snap = state ?? this.hubClient.readSnapshot().state;
    this.activeTargetKey = reconcileTargetKey(snap, this.activeTargetKey);
    const active = vscode.window.activeTerminal;
    if (active) {
      const tid = this.getTermIdForTerminal(active);
      return tid ? this.resolveTargetFromTermRec(snap, tid) : null;
    }
    return this.activeTargetKey;
  }

  async resolveCurrentTarget(): Promise<string | null> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const initialActive = vscode.window.activeTerminal;
      if (!initialActive) {
        const snap = this.hubClient.readSnapshot().state;
        this.activeTargetKey = reconcileTargetKey(snap, this.activeTargetKey);
        return this.activeTargetKey;
      }
      const tid = await this.trackExistingTerminal(initialActive);
      if (tid) {
        await (this.termQueues.get(tid) ?? Promise.resolve());
      }
      const currentActive = vscode.window.activeTerminal;
      if (!currentActive) {
        this.activeTargetKey = null;
        return null;
      }
      if (currentActive !== initialActive) {
        // Active terminal changed while awaiting registration/PID; resolve the newly active terminal instead.
        continue;
      }
      if (!this.isTerminalLive(currentActive)) {
        this.activeTargetKey = null;
        return null;
      }
      const snap = this.hubClient.readSnapshot().state;
      const resolved = tid ? this.resolveTargetFromTermRec(snap, tid) : null;
      this.activeTargetKey = resolved;
      return resolved;
    }

    const finalActive = vscode.window.activeTerminal;
    if (!finalActive || !this.isTerminalLive(finalActive)) {
      this.activeTargetKey = null;
      return null;
    }
    const snap = this.hubClient.readSnapshot().state;
    const tid = this.getTermIdForTerminal(finalActive);
    const resolved = tid ? this.resolveTargetFromTermRec(snap, tid) : null;
    this.activeTargetKey = resolved;
    return resolved;
  }

  setActiveTargetKey(targetKey: string | null): void {
    const snap = this.hubClient.readSnapshot().state;
    this.activeTargetKey = reconcileTargetKey(snap, targetKey);
    this.onActiveTargetChangedEmitter.fire(this.activeTargetKey);
  }

  getLastFloatingMoveResult(): FloatingMoveResult | null {
    return this.lastFloatingMoveResult
      ? { ...this.lastFloatingMoveResult }
      : null;
  }

  private async waitForActiveTerminal(
    term: vscode.Terminal,
    timeoutMs = 350
  ): Promise<boolean> {
    if (vscode.window.activeTerminal === term) {
      return true;
    }
    const onDidChange = vscode.window.onDidChangeActiveTerminal;
    if (typeof onDidChange !== "function") {
      await Promise.resolve();
      return vscode.window.activeTerminal === term;
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let sub: vscode.Disposable | undefined;
      const finish = (ok: boolean): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearTimeout(timer);
        }
        sub?.dispose();
        resolve(ok);
      };
      sub = onDidChange((active) => {
        if (active === term) {
          finish(true);
        } else if (active && active !== term) {
          finish(false);
        }
      });
      timer = setTimeout(() => {
        finish(vscode.window.activeTerminal === term);
      }, timeoutMs);
      if (vscode.window.activeTerminal === term) {
        finish(true);
      }
    });
  }

  private scheduleShellPidRegistration(params: {
    term: vscode.Terminal;
    termId: string;
    cli: CliKind;
    label: string;
    expectedSessionKey?: string;
  }): void {
    const { term, termId, cli, label, expectedSessionKey } = params;
    void term.processId.then((pid) => {
      if (
        pid === undefined ||
        this.disposed ||
        this.closedTermIds.has(termId) ||
        this.closedTerminals.has(term) ||
        term.exitStatus !== undefined
      ) {
        return;
      }
      if (
        this.termToId.get(term) === termId &&
        this.idToTerm.get(termId) === term &&
        !this.termBoundIdentity.has(term)
      ) {
        this.termBoundIdentity.set(term, {
          termId,
          pid,
          startedAtMs: null,
        });
      }
      // Start OS process start-time lookup immediately without delaying shell_pid registration
      // past CLI SessionStart hooks (for example `reopenSession` -> `pending_reopen`).
      const startTimePromise = this.getProcessStartTimeMs(pid)
        .then((startedAtMs) => {
          if (
            startedAtMs !== null &&
            !this.disposed &&
            !this.closedTermIds.has(termId) &&
            !this.closedTerminals.has(term) &&
            term.exitStatus === undefined &&
            this.idToTerm.get(termId) === term
          ) {
            this.recordVerifiedBoundIdentity(term, termId, pid, startedAtMs);
          }
          return startedAtMs;
        })
        .catch(() => null);
      void this.enqueueTerminalOp(termId, async () => {
        if (
          this.closedTermIds.has(termId) ||
          this.closedTerminals.has(term) ||
          term.exitStatus !== undefined ||
          this.coreCompatState === "incompatible" ||
          this.hubClient.readSnapshot().corrupt
        ) {
          return;
        }
        if (this.coreCompatState === "unknown") {
          this.markDeferredOpsPending();
          return;
        }
        const quickResult = await Promise.race<
          { done: true; startedAtMs: number | null } | { done: false }
        >([
          startTimePromise.then((startedAtMs) => ({
            done: true as const,
            startedAtMs,
          })),
          new Promise<{ done: false }>((resolve) =>
            setTimeout(() => resolve({ done: false }), 15)
          ),
        ]);
        if (!(await this.canAutoWriteState())) {
          return;
        }
        if (
          this.closedTermIds.has(termId) ||
          this.closedTerminals.has(term) ||
          term.exitStatus !== undefined
        ) {
          return;
        }
        const postCompatSnap = this.hubClient.readSnapshot();
        const postCompatRec = postCompatSnap.state.terminals[termId];
        const quickMatch = postCompatRec
          ? this.classifyPersistedRecordPidStartMatch(
              postCompatRec,
              pid,
              quickResult.done ? quickResult.startedAtMs : undefined
            )
          : "mismatch";
        if (
          postCompatSnap.corrupt ||
          !postCompatRec ||
          quickMatch !== "match" ||
          (typeof postCompatRec.shell_pid_started_at_ms === "number" &&
            Number.isFinite(postCompatRec.shell_pid_started_at_ms))
        ) {
          if (postCompatRec) {
            if (quickMatch === "unverified") {
              this.unverifiedEnvTerminals.add(term);
            } else {
              this.unverifiedEnvTerminals.delete(term);
              this.rejectedEnvTerminals.add(term);
            }
            this.evictTerminalMapping(term, termId);
          }
          return;
        }
        let warnedLegacyPidSync = false;
        try {
          const regRes = await this.hubClient.registerTerminal({
            termId,
            cli,
            label,
            createdByHub: true,
            shellPid: pid,
            ...(quickResult.done && quickResult.startedAtMs !== null
              ? { shellPidStartedAtMs: quickResult.startedAtMs }
              : {}),
            ...(expectedSessionKey ? { expectedSessionKey } : {}),
            requireExistingOpen: true,
            expectedCurrentShellPid: pid,
            allowEmptyCurrentShellPid: true,
            expectEmptyCurrentShellPidStartedAt: true,
          });
          if (regRes.ok && regRes.skipped_ownership_mismatch) {
            this.rejectedEnvTerminals.add(term);
            this.evictTerminalMapping(term, termId);
            return;
          }
          if (regRes.ok && regRes.skipped_legacy_unsafe_sync) {
            if (!this.disposed && !warnedLegacyPidSync) {
              warnedLegacyPidSync = true;
              void vscode.window.showWarningMessage(
                `旧版核心无法安全回填终端「${label}」的 shell PID，会话可能无法自动绑定；请先热更新核心或使用新开终端。`
              );
            }
            return;
          }
          this.recordRegisteredBoundIdentity(
            term,
            termId,
            pid,
            quickResult.done ? quickResult.startedAtMs : null,
            regRes
          );
        } catch {
          // Ignore late PID registration failures.
          return;
        }

        if (!quickResult.done) {
          void startTimePromise.then((startedAtMs) => {
            if (
              startedAtMs === null ||
              this.closedTermIds.has(termId) ||
              this.closedTerminals.has(term) ||
              term.exitStatus !== undefined
            ) {
              return;
            }
            void this.enqueueTerminalOp(termId, async () => {
              if (!(await this.canAutoWriteState())) {
                return;
              }
              if (
                this.closedTermIds.has(termId) ||
                this.closedTerminals.has(term) ||
                term.exitStatus !== undefined
              ) {
                return;
              }
              const latestSnap = this.hubClient.readSnapshot();
              const latestRec = latestSnap.state.terminals[termId];
              const lateMatch = latestRec
                ? this.classifyPersistedRecordPidStartMatch(
                    latestRec,
                    pid,
                    startedAtMs
                  )
                : "mismatch";
              if (latestSnap.corrupt || !latestRec || lateMatch !== "match") {
                if (latestRec && lateMatch !== "match") {
                  if (lateMatch === "unverified") {
                    this.unverifiedEnvTerminals.add(term);
                  } else {
                    this.unverifiedEnvTerminals.delete(term);
                    this.rejectedEnvTerminals.add(term);
                  }
                  this.evictTerminalMapping(term, termId);
                }
                return;
              }
              const latestHasStartTime =
                typeof latestRec.shell_pid_started_at_ms === "number" &&
                Number.isFinite(latestRec.shell_pid_started_at_ms);
              try {
                const regRes = await this.hubClient.registerTerminal({
                  termId,
                  shellPid: pid,
                  shellPidStartedAtMs: startedAtMs,
                  requireExistingOpen: true,
                  expectedCurrentShellPid: pid,
                  allowEmptyCurrentShellPid: true,
                  ...(latestHasStartTime
                    ? { expectedCurrentShellPidStartedAtMs: startedAtMs }
                    : { expectEmptyCurrentShellPidStartedAt: true }),
                });
                if (regRes.ok && regRes.skipped_ownership_mismatch) {
                  this.rejectedEnvTerminals.add(term);
                  this.evictTerminalMapping(term, termId);
                  return;
                }
                if (regRes.ok && regRes.skipped_legacy_unsafe_sync) {
                  if (!this.disposed && !warnedLegacyPidSync) {
                    warnedLegacyPidSync = true;
                    void vscode.window.showWarningMessage(
                      `旧版核心无法安全回填终端「${label}」的 shell PID，会话可能无法自动绑定；请先热更新核心或使用新开终端。`
                    );
                  }
                  return;
                }
                this.recordRegisteredBoundIdentity(
                  term,
                  termId,
                  pid,
                  startedAtMs,
                  regRes
                );
              } catch {
                // Ignore late backfill failures.
              }
            });
          });
        }
      });
    });
  }

  private static isTerminalTab(tab: vscode.Tab): boolean {
    const input = tab.input as
      | { constructor?: { name?: string }; isTerminal?: unknown }
      | undefined;
    if (
      typeof vscode.TabInputTerminal === "function" &&
      tab.input instanceof vscode.TabInputTerminal
    ) {
      return true;
    }
    return Boolean(
      input &&
        typeof input === "object" &&
        (input.isTerminal === true ||
          input.constructor?.name === "TabInputTerminal")
    );
  }

  private readonly cardWindowTracker = new CardWindowMembershipTracker<
    vscode.TabGroup,
    vscode.Tab,
    vscode.Terminal
  >({
    isTerminalTab: (tab) => TerminalManager.isTerminalTab(tab),
  });

  getCardWindowTracker(): CardWindowMembershipTracker<
    vscode.TabGroup,
    vscode.Tab,
    vscode.Terminal
  > {
    return this.cardWindowTracker;
  }

  getWindowCardIds(state: HubState): Set<string> {
    const out = new Set<string>();
    const liveTermIds = new Set<string>();
    for (const [tid, term] of this.idToTerm.entries()) {
      if (!this.closedTermIds.has(tid) && this.isTerminalLive(term)) {
        liveTermIds.add(tid);
      }
    }
    const groups = allTabGroups();
    for (const card of state.cards ?? []) {
      const grp = this.cardWindowTracker.getWindowGroup(card.card_id);
      if (grp && groups.includes(grp)) {
        out.add(card.card_id);
        continue;
      }
      for (const m of card.members ?? []) {
        if (m.startsWith("term:")) {
          const tid = m.slice(5);
          if (liveTermIds.has(tid)) {
            out.add(card.card_id);
            break;
          }
          continue;
        }
        const sess = state.sessions[m];
        if (sess?.term_id && liveTermIds.has(sess.term_id)) {
          out.add(card.card_id);
          break;
        }
        if (
          sess?.handover?.term_id &&
          this.windowKnownTermIds.has(sess.handover.term_id)
        ) {
          out.add(card.card_id);
          break;
        }
        let matchedLive = false;
        for (const tid of liveTermIds) {
          if (state.terminals[tid]?.session_key === m) {
            matchedLive = true;
            break;
          }
        }
        if (matchedLive) {
          out.add(card.card_id);
          break;
        }
      }
    }
    return out;
  }

  /**
   * Closing a floating window does not end its terminals: VS Code skips editors that need a
   * kill confirmation (a running CLI) and merges them into the main window. The user closed the
   * card window to end those sessions, so end the hub terminals it held unless a terminal's
   * tab already left the window or membership is uncertain.
   */
  private readCardWindowHints(): Record<string, CardWindowHintEntry> {
    if (!this.memento) {
      return {};
    }
    try {
      const raw = this.memento.get<unknown>(CARD_WINDOW_HINTS_KEY);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return {};
      }
      const out: Record<string, CardWindowHintEntry> = {};
      for (const [cardId, val] of Object.entries(raw as Record<string, unknown>)) {
        if (!val || typeof val !== "object" || Array.isArray(val)) {
          continue;
        }
        const rec = val as { viewColumn?: unknown; termIds?: unknown };
        if (!isFloatingCardViewColumn(rec.viewColumn)) {
          continue;
        }
        const termIds = Array.isArray(rec.termIds)
          ? rec.termIds.filter(
              (id): id is string => typeof id === "string" && id.trim().length > 0
            )
          : [];
        out[cardId] = { viewColumn: rec.viewColumn, termIds };
      }
      return out;
    } catch {
      return {};
    }
  }

  private writeCardWindowHints(
    nextHints: Record<string, CardWindowHintEntry>
  ): void {
    if (!this.memento) {
      return;
    }
    try {
      const res = this.memento.update(CARD_WINDOW_HINTS_KEY, nextHints);
      if (res && typeof (res as PromiseLike<void>).then === "function") {
        Promise.resolve(res).catch(() => undefined);
      }
    } catch {
      // Swallow memento persistence errors safely.
    }
  }

  private collectCardWindowTermIds(windowKey: string): string[] {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const term of this.cardWindowTracker.getTrackedTerminals(windowKey)) {
      const tid = this.getTermIdForTerminal(term);
      if (tid && !seen.has(tid)) {
        seen.add(tid);
        ids.push(tid);
      }
    }
    return ids;
  }

  private persistCardWindowHint(windowKey: string): void {
    if (!this.memento || !windowKey) {
      return;
    }
    const grp = this.cardWindowTracker.getWindowGroup(windowKey);
    if (!grp || !isFloatingCardViewColumn(grp.viewColumn)) {
      this.deleteCardWindowHint(windowKey);
      return;
    }
    const nextHints = this.readCardWindowHints();
    nextHints[windowKey] = {
      viewColumn: grp.viewColumn,
      termIds: this.collectCardWindowTermIds(windowKey),
    };
    this.writeCardWindowHints(nextHints);
  }

  private deleteCardWindowHint(windowKey: string): void {
    if (!this.memento || !windowKey) {
      return;
    }
    const nextHints = this.readCardWindowHints();
    if (!Object.prototype.hasOwnProperty.call(nextHints, windowKey)) {
      return;
    }
    delete nextHints[windowKey];
    this.writeCardWindowHints(nextHints);
  }

  private hasAnyUntrackedLiveTerminal(): boolean {
    for (const term of vscode.window.terminals) {
      if (
        this.isTerminalLive(term) &&
        !this.cardWindowTracker.isTerminalTracked(term)
      ) {
        return true;
      }
    }
    return false;
  }

  private handleCardWindowGroupsClosed(closed: readonly vscode.TabGroup[]): void {
    const prevKeys = this.cardWindowTracker.getAllWindowKeys();
    const toDispose = this.cardWindowTracker.onGroupsClosed(closed);
    const remainingKeys = new Set(this.cardWindowTracker.getAllWindowKeys());
    for (const key of prevKeys) {
      if (!remainingKeys.has(key)) {
        this.deleteCardWindowHint(key);
      }
    }
    let snap: HubState | null = null;
    const readSnapSafe = (): HubState | null => {
      if (snap) {
        return snap;
      }
      try {
        snap = this.hubClient.readSnapshot().state;
      } catch {
        snap = null;
      }
      return snap;
    };
    for (const term of toDispose) {
      const mappedTermId = this.termToId.get(term);
      if (mappedTermId) {
        const rec = readSnapSafe()?.terminals?.[mappedTermId];
        if (this.isExternalBackend(rec?.backend)) {
          continue;
        }
      }
      if (this.isTerminalLive(term)) {
        term.dispose();
      }
    }
  }

  private liveCardWindowGroup(windowKey?: string | null): vscode.TabGroup | null {
    if (!windowKey || this.disposed) {
      return null;
    }
    const groups = allTabGroups();
    let group = this.cardWindowTracker.getWindowGroup(windowKey);
    if (
      group &&
      groups.includes(group) &&
      isFloatingCardViewColumn(group.viewColumn) &&
      this.cardWindowTracker.getTrackedTerminals(windowKey).length > 0
    ) {
      return group;
    }
    if (group) {
      this.cardWindowTracker.forgetWindow(windowKey);
      this.deleteCardWindowHint(windowKey);
    }
    this.rebuildCardWindowMappings();
    group = this.cardWindowTracker.getWindowGroup(windowKey);
    if (
      !group ||
      !allTabGroups().includes(group) ||
      !isFloatingCardViewColumn(group.viewColumn) ||
      this.cardWindowTracker.getTrackedTerminals(windowKey).length === 0
    ) {
      if (group) {
        this.cardWindowTracker.forgetWindow(windowKey);
        this.deleteCardWindowHint(windowKey);
      }
      return null;
    }
    return group;
  }

  getCardWindowTabTitles(cardId: string): string[] {
    if (!cardId || this.disposed) {
      return [];
    }
    const group = this.liveCardWindowGroup(cardId);
    if (!group) {
      return [];
    }
    const titles: string[] = [];
    const seen = new Set<string>();
    const addLabel = (rawLabel: unknown): void => {
      const label = typeof rawLabel === "string" ? rawLabel.trim() : "";
      if (!label || seen.has(label)) {
        return;
      }
      seen.add(label);
      titles.push(label);
    };

    const activeTab = (group as { activeTab?: vscode.Tab }).activeTab;
    if (activeTab) {
      addLabel(activeTab.label);
    }
    for (const tab of group.tabs ?? []) {
      if (TerminalManager.isTerminalTab(tab)) {
        addLabel(tab.label);
      }
    }
    return titles;
  }

  private isExternalBackend(
    backend?: string | null
  ): backend is "windowsTerminal" | "iterm2" {
    return backend === "windowsTerminal" || backend === "iterm2";
  }

  private getExternalBackend(
    backend: "windowsTerminal" | "iterm2"
  ): TerminalBackend {
    return backend === "iterm2" ? this.iterm2Backend : this.wtBackend;
  }

  private warnHostFallbackOnce(dedupKey: string, message: string): void {
    if (this.disposed || this.hostFallbackWarned.has(dedupKey)) {
      return;
    }
    this.hostFallbackWarned.add(dedupKey);
    void vscode.window.showWarningMessage(message);
  }

  private isLaunchReceiptUnclearError(err: unknown): boolean {
    if (err instanceof ITerm2LaunchError) {
      return err.code === "launch_receipt_unclear";
    }
    return (
      Boolean(err) &&
      typeof err === "object" &&
      (err as { code?: unknown }).code === "launch_receipt_unclear"
    );
  }

  private resolveConfiguredTerminalHost(): string {
    const explicitHost = getApplicationStringSetting("terminalHost", "").trim();
    if (explicitHost) {
      return explicitHost;
    }
    const clientWithProfile = this.hubClient as {
      getProfileTerminalHost?: () => string | null | undefined;
      getCachedProfileTerminalHost?: () => string | null | undefined;
    };
    const resolver =
      this.getProfileTerminalHost ??
      clientWithProfile.getProfileTerminalHost ??
      clientWithProfile.getCachedProfileTerminalHost;
    if (typeof resolver === "function") {
      const fromProfile = resolver.call(this.hubClient);
      if (typeof fromProfile === "string" && fromProfile.trim()) {
        return fromProfile.trim();
      }
    }
    return "vscode";
  }

  resolveLaunchBackend(): TerminalBackendKind {
    // 0.9.2 user ruling: public build creates VS Code integrated terminals only.
    // Historical windowsTerminal/iterm2 records in state.json continue to be read and reaped naturally.
    return "vscode";
  }

  getCardWtTabTitles(
    cardId: string,
    state?: HubState
  ): { wtTabTitles: string[]; wtWindowName?: string } {
    if (!cardId || this.disposed) {
      return { wtTabTitles: [] };
    }
    const snap = state ?? this.hubClient.readSnapshot().state;
    const card = (snap.cards ?? []).find((c) => c.card_id === cardId);
    if (!card) {
      return { wtTabTitles: [] };
    }
    const wtTabTitles: string[] = [];
    const seen = new Set<string>();
    let wtWindowName: string | undefined;
    const addTitle = (raw: unknown): void => {
      const t = typeof raw === "string" ? raw.trim() : "";
      if (!t || seen.has(t)) {
        return;
      }
      seen.add(t);
      wtTabTitles.push(t);
    };

    for (const memberKey of card.members) {
      let termRec: TerminalRecord | undefined;
      if (memberKey.startsWith("term:")) {
        termRec = snap.terminals[memberKey.slice(5)];
      } else {
        const sess = snap.sessions[memberKey];
        if (sess?.term_id) {
          termRec = snap.terminals[sess.term_id];
        }
      }
      if (!termRec || termRec.closed || termRec.backend !== "windowsTerminal") {
        continue;
      }
      if (this.closedTermIds.has(termRec.term_id)) {
        continue;
      }
      if (!wtWindowName && termRec.wt_window_name?.trim()) {
        wtWindowName = termRec.wt_window_name.trim();
      }
      addTitle(termRec.wt_tab_title || termRec.label);
    }
    return {
      wtTabTitles,
      ...(wtWindowName ? { wtWindowName } : {}),
    };
  }

  private findCardIdForTermId(termId: string, state: HubState): string | null {
    if (!termId) {
      return null;
    }
    const candidateKeys = new Set<string>([`term:${termId}`]);
    const rec = state.terminals?.[termId];
    if (rec?.session_key) {
      candidateKeys.add(rec.session_key);
    }
    if (rec?.expected_session_key) {
      candidateKeys.add(rec.expected_session_key);
    }
    for (const sess of Object.values(state.sessions ?? {})) {
      if (!sess || !sess.session_key) {
        continue;
      }
      if (
        sess.term_id === termId ||
        sess.reopen_term_id === termId ||
        sess.handover?.term_id === termId
      ) {
        candidateKeys.add(sess.session_key);
      }
    }
    for (const card of state.cards ?? []) {
      if ((card.members ?? []).some((m) => candidateKeys.has(m))) {
        return card.card_id;
      }
    }
    return null;
  }

  private findSessionForTermId(
    termId: string,
    rec: TerminalRecord | undefined,
    state: HubState
  ): SessionRecord | undefined {
    const directKey = rec?.session_key ?? rec?.expected_session_key;
    if (directKey && state.sessions?.[directKey]) {
      return state.sessions[directKey];
    }
    for (const sess of Object.values(state.sessions ?? {})) {
      if (
        sess &&
        (sess.term_id === termId ||
          sess.reopen_term_id === termId ||
          sess.handover?.term_id === termId)
      ) {
        return sess;
      }
    }
    return undefined;
  }

  rebuildCardWindowMappings(stateOverride?: HubState): number {
    if (this.disposed) {
      return 0;
    }
    const groups = allTabGroups();
    if (groups.length === 0) {
      this.needsCardWindowRebuild = true;
      return 0;
    }
    const terminalGroups = groups.filter(
      (g) =>
        isFloatingCardViewColumn(g.viewColumn) &&
        (g.tabs ?? []).some((t) => TerminalManager.isTerminalTab(t))
    );
    if (terminalGroups.length === 0) {
      this.needsCardWindowRebuild = true;
      return 0;
    }

    let state: HubState;
    if (stateOverride) {
      state = stateOverride;
    } else {
      try {
        const snap = this.hubClient.readSnapshot();
        if (snap.corrupt) {
          return 0;
        }
        state = snap.state;
      } catch {
        return 0;
      }
    }

    for (const [winKey, grp] of this.cardWindowTracker.getAllTrackedGroups()) {
      if (!groups.includes(grp)) {
        this.cardWindowTracker.forgetWindow(winKey);
        this.deleteCardWindowHint(winKey);
      }
    }

    const alreadyTrackedCards = new Set<string>();
    const groupOwners = new Map<vscode.TabGroup, Set<string>>();
    const trackedTabsByGroup = new Map<vscode.TabGroup, Set<vscode.Tab>>();
    const trackedCountByCardGroup = new Map<string, Map<vscode.TabGroup, number>>();

    for (const [winKey, grp] of this.cardWindowTracker.getAllTrackedGroups()) {
      alreadyTrackedCards.add(winKey);
      let owners = groupOwners.get(grp);
      if (!owners) {
        owners = new Set<string>();
        groupOwners.set(grp, owners);
      }
      owners.add(winKey);

      let cardCounts = trackedCountByCardGroup.get(winKey);
      if (!cardCounts) {
        cardCounts = new Map<vscode.TabGroup, number>();
        trackedCountByCardGroup.set(winKey, cardCounts);
      }
      const trackedTerms = this.cardWindowTracker.getTrackedTerminals(winKey);
      cardCounts.set(grp, Math.max(1, trackedTerms.length));

      let tabSet = trackedTabsByGroup.get(grp);
      if (!tabSet) {
        tabSet = new Set<vscode.Tab>();
        trackedTabsByGroup.set(grp, tabSet);
      }
      for (const trackedTerm of trackedTerms) {
        const tab = this.cardWindowTracker.getTrackedTabForTerminal(
          winKey,
          trackedTerm
        );
        if (tab) {
          tabSet.add(tab);
        }
      }
    }

    const remainingTabsByGroup = new Map<vscode.TabGroup, vscode.Tab[]>();
    for (const g of terminalGroups) {
      const excluded = trackedTabsByGroup.get(g);
      const termTabs = (g.tabs ?? []).filter(
        (t) => TerminalManager.isTerminalTab(t) && (!excluded || !excluded.has(t))
      );
      remainingTabsByGroup.set(g, termTabs);
    }

    interface CandidateCardTerminal {
      term: vscode.Terminal;
      termId: string;
      cardId: string;
      rec: TerminalRecord | undefined;
      sess: SessionRecord | undefined;
    }

    const liveCardTerminals: CandidateCardTerminal[] = [];
    const seenTermIds = new Set<string>();
    for (const term of vscode.window.terminals) {
      if (!this.isTerminalLive(term)) {
        continue;
      }
      const termId = this.getTermIdForTerminal(term);
      if (!termId) {
        continue;
      }
      const rec = state.terminals?.[termId];
      if (rec?.closed || this.isExternalBackend(rec?.backend)) {
        continue;
      }
      const cardId = this.findCardIdForTermId(termId, state);
      if (!cardId || alreadyTrackedCards.has(cardId)) {
        continue;
      }
      if (seenTermIds.has(termId)) {
        continue;
      }
      seenTermIds.add(termId);
      const sess = this.findSessionForTermId(termId, rec, state);
      liveCardTerminals.push({ term, termId, cardId, rec, sess });
    }

    if (liveCardTerminals.length === 0) {
      this.needsCardWindowRebuild = false;
      return 0;
    }

    const hints = this.readCardWindowHints();
    const unattributed: CandidateCardTerminal[] = [...liveCardTerminals];
    const attributedByCardGroup = new Map<
      string,
      Map<
        vscode.TabGroup,
        Array<{ term: vscode.Terminal; exactTab: vscode.Tab | null }>
      >
    >();
    const ambiguousLabelsByGroup = new Map<vscode.TabGroup, Set<string>>();
    const anyAmbiguousGroups = new Set<vscode.TabGroup>();

    const isGroupOwnedByOtherCard = (
      group: vscode.TabGroup,
      cardId: string
    ): boolean => {
      const owners = groupOwners.get(group);
      if (!owners || owners.size === 0) {
        return false;
      }
      for (const owner of owners) {
        if (owner !== cardId) {
          return true;
        }
      }
      return false;
    };

    const isPureTerminalGroup = (group: vscode.TabGroup): boolean => {
      const tabs = group.tabs ?? [];
      return (
        tabs.length > 0 && tabs.every((t) => TerminalManager.isTerminalTab(t))
      );
    };

    const countMatchingRemainingTabs = (
      group: vscode.TabGroup,
      label: string
    ): number => {
      const rem = remainingTabsByGroup.get(group) ?? [];
      return rem.filter((t) => (t.label ?? "").trim() === label).length;
    };

    const tryResolveExactTab = (
      group: vscode.TabGroup,
      label: string
    ): vscode.Tab | null => {
      if (
        !label ||
        anyAmbiguousGroups.has(group) ||
        ambiguousLabelsByGroup.get(group)?.has(label)
      ) {
        return null;
      }
      const rem = remainingTabsByGroup.get(group) ?? [];
      const matches = rem.filter((t) => (t.label ?? "").trim() === label);
      return matches.length === 1 ? matches[0] : null;
    };

    const attribute = (
      candidate: CandidateCardTerminal,
      group: vscode.TabGroup,
      exactTab: vscode.Tab | null,
      matchedLabel?: string
    ): void => {
      const idx = unattributed.indexOf(candidate);
      if (idx >= 0) {
        unattributed.splice(idx, 1);
      }
      let byGroup = attributedByCardGroup.get(candidate.cardId);
      if (!byGroup) {
        byGroup = new Map();
        attributedByCardGroup.set(candidate.cardId, byGroup);
      }
      let items = byGroup.get(group);
      if (!items) {
        items = [];
        byGroup.set(group, items);
      }
      items.push({ term: candidate.term, exactTab });

      let owners = groupOwners.get(group);
      if (!owners) {
        owners = new Set<string>();
        groupOwners.set(group, owners);
      }
      owners.add(candidate.cardId);

      const rem = remainingTabsByGroup.get(group);
      if (rem && rem.length > 0) {
        if (exactTab) {
          const tabIdx = rem.indexOf(exactTab);
          if (tabIdx >= 0) {
            rem.splice(tabIdx, 1);
          }
        } else if (matchedLabel) {
          const matchIdx = rem.findIndex(
            (t) => (t.label ?? "").trim() === matchedLabel
          );
          if (matchIdx >= 0) {
            rem.splice(matchIdx, 1);
            let ambSet = ambiguousLabelsByGroup.get(group);
            if (!ambSet) {
              ambSet = new Set<string>();
              ambiguousLabelsByGroup.set(group, ambSet);
            }
            ambSet.add(matchedLabel);
          } else {
            rem.shift();
            anyAmbiguousGroups.add(group);
          }
        } else {
          rem.shift();
          anyAmbiguousGroups.add(group);
        }
      }
    };

    const findCandidateGroupsForTerminal = (
      candidate: CandidateCardTerminal
    ): { label: string; groups: vscode.TabGroup[] } => {
      const primary = (candidate.term.name ?? "").trim();
      if (primary) {
        const anyMatchPrimary = terminalGroups.some((g) =>
          (remainingTabsByGroup.get(g) ?? []).some(
            (t) => (t.label ?? "").trim() === primary
          )
        );
        if (anyMatchPrimary) {
          return {
            label: primary,
            groups: terminalGroups.filter(
              (g) =>
                !isGroupOwnedByOtherCard(g, candidate.cardId) &&
                (remainingTabsByGroup.get(g) ?? []).some(
                  (t) => (t.label ?? "").trim() === primary
                )
            ),
          };
        }
      }
      const fallbacks: string[] = [];
      for (const raw of [candidate.rec?.label, candidate.sess?.label]) {
        const trimmed = (raw ?? "").trim();
        if (trimmed && trimmed !== primary && !fallbacks.includes(trimmed)) {
          fallbacks.push(trimmed);
        }
      }
      for (const fb of fallbacks) {
        const anyMatchFb = terminalGroups.some((g) =>
          (remainingTabsByGroup.get(g) ?? []).some(
            (t) => (t.label ?? "").trim() === fb
          )
        );
        if (anyMatchFb) {
          return {
            label: fb,
            groups: terminalGroups.filter(
              (g) =>
                !isGroupOwnedByOtherCard(g, candidate.cardId) &&
                (remainingTabsByGroup.get(g) ?? []).some(
                  (t) => (t.label ?? "").trim() === fb
                )
            ),
          };
        }
      }
      return { label: primary, groups: [] };
    };

    const findHintedViewColumn = (
      termId: string,
      cardId: string
    ): number | undefined => {
      const cardHint = hints[cardId];
      if (cardHint && cardHint.termIds.includes(termId)) {
        return cardHint.viewColumn;
      }
      for (const hint of Object.values(hints)) {
        if (hint.termIds.includes(termId)) {
          return hint.viewColumn;
        }
      }
      return cardHint?.viewColumn;
    };

    const activeTerm = vscode.window.activeTerminal;
    const activeGrp = vscode.window.tabGroups?.activeTabGroup;
    const activeTab = activeGrp?.activeTab;

    // Pass 1a: creationOptions.location.viewColumn (protects against tabs dragged elsewhere)
    for (const candidate of [...unattributed]) {
      const loc = (
        candidate.term.creationOptions as vscode.TerminalOptions | undefined
      )?.location;
      const vc =
        loc &&
        typeof loc === "object" &&
        "viewColumn" in loc &&
        typeof loc.viewColumn === "number"
          ? loc.viewColumn
          : undefined;
      if (vc === undefined) {
        continue;
      }
      const g = terminalGroups.find((grp) => grp.viewColumn === vc);
      if (!g || (remainingTabsByGroup.get(g)?.length ?? 0) === 0) {
        continue;
      }
      const termName = (candidate.term.name ?? "").trim();
      if (
        activeTerm === candidate.term &&
        activeGrp &&
        activeGrp !== g &&
        terminalGroups.includes(activeGrp) &&
        activeTab &&
        TerminalManager.isTerminalTab(activeTab) &&
        (remainingTabsByGroup.get(activeGrp) ?? []).includes(activeTab)
      ) {
        const activeTabLabel = (activeTab.label ?? "").trim();
        if (!activeTabLabel || !termName || activeTabLabel === termName) {
          continue;
        }
      }
      if (termName) {
        const hasMatchInG = (remainingTabsByGroup.get(g) ?? []).some(
          (t) => (t.label ?? "").trim() === termName
        );
        if (!hasMatchInG) {
          const otherMatchingGroups = terminalGroups.filter(
            (og) =>
              og !== g &&
              !isGroupOwnedByOtherCard(og, candidate.cardId) &&
              (remainingTabsByGroup.get(og) ?? []).some(
                (t) => (t.label ?? "").trim() === termName
              )
          );
          if (otherMatchingGroups.length === 1) {
            continue;
          }
        }
      }
      let exactTab: vscode.Tab | null = null;
      if (
        activeTerm === candidate.term &&
        activeGrp === g &&
        activeTab &&
        TerminalManager.isTerminalTab(activeTab) &&
        (remainingTabsByGroup.get(g) ?? []).includes(activeTab)
      ) {
        const activeTabLabel = (activeTab.label ?? "").trim();
        if (!activeTabLabel || !termName || activeTabLabel === termName) {
          exactTab = activeTab;
        }
      }
      if (!exactTab && termName) {
        exactTab = tryResolveExactTab(g, termName);
      }
      attribute(candidate, g, exactTab, termName || undefined);
    }

    // Pass 1b: Active terminal correlation
    for (const candidate of [...unattributed]) {
      if (
        activeTerm === candidate.term &&
        activeGrp &&
        terminalGroups.includes(activeGrp) &&
        activeTab &&
        TerminalManager.isTerminalTab(activeTab) &&
        (remainingTabsByGroup.get(activeGrp) ?? []).includes(activeTab) &&
        !isGroupOwnedByOtherCard(activeGrp, candidate.cardId)
      ) {
        const termName = (candidate.term.name ?? "").trim();
        const tabLabel = (activeTab.label ?? "").trim();
        if (!tabLabel || !termName || tabLabel === termName) {
          attribute(
            candidate,
            activeGrp,
            activeTab,
            termName || tabLabel || undefined
          );
        }
      }
    }

    // Pass 2: Unique tab-label match (fixed point)
    let pass2Changed = true;
    while (pass2Changed) {
      pass2Changed = false;
      for (const candidate of [...unattributed]) {
        const { label, groups: eligible } =
          findCandidateGroupsForTerminal(candidate);
        if (eligible.length === 1) {
          const g = eligible[0];
          const exactTab = tryResolveExactTab(g, label);
          attribute(candidate, g, exactTab, label || undefined);
          pass2Changed = true;
        }
      }
    }

    // Pass 3: Multi-group label disambiguation (fixed point)
    let pass3Changed = true;
    while (pass3Changed) {
      pass3Changed = false;
      for (const candidate of [...unattributed]) {
        const { label, groups: eligible } =
          findCandidateGroupsForTerminal(candidate);
        if (eligible.length === 0) {
          continue;
        }
        if (eligible.length === 1) {
          const g = eligible[0];
          attribute(candidate, g, tryResolveExactTab(g, label), label || undefined);
          pass3Changed = true;
          continue;
        }
        const hintVc = findHintedViewColumn(candidate.termId, candidate.cardId);
        const hintedGroup =
          hintVc !== undefined
            ? eligible.find((g) => g.viewColumn === hintVc)
            : undefined;
        if (hintedGroup) {
          attribute(
            candidate,
            hintedGroup,
            tryResolveExactTab(hintedGroup, label),
            label || undefined
          );
          pass3Changed = true;
          continue;
        }
        const anchoredGroups = eligible.filter((g) =>
          attributedByCardGroup.get(candidate.cardId)?.has(g)
        );
        if (anchoredGroups.length === 1) {
          const g = anchoredGroups[0];
          attribute(candidate, g, tryResolveExactTab(g, label), label || undefined);
          pass3Changed = true;
        }
      }
      if (pass3Changed) {
        continue;
      }
      for (const candidate of [...unattributed]) {
        const { label, groups: eligible } =
          findCandidateGroupsForTerminal(candidate);
        if (eligible.length < 2) {
          continue;
        }
        const eligibleSet = new Set(eligible);
        const otherUnmappedMatches = unattributed.some((other) => {
          if (other === candidate || other.cardId === candidate.cardId) {
            return false;
          }
          const otherCands = findCandidateGroupsForTerminal(other);
          return otherCands.groups.some((g) => eligibleSet.has(g));
        });
        if (otherUnmappedMatches) {
          continue;
        }
        const sorted = [...eligible].sort((a, b) => {
          const countA = countMatchingRemainingTabs(a, label);
          const countB = countMatchingRemainingTabs(b, label);
          if (countB !== countA) {
            return countB - countA;
          }
          const pureA = isPureTerminalGroup(a) ? 1 : 0;
          const pureB = isPureTerminalGroup(b) ? 1 : 0;
          if (pureB !== pureA) {
            return pureB - pureA;
          }
          return (b.viewColumn ?? 0) - (a.viewColumn ?? 0);
        });
        const chosen = sorted[0];
        attribute(
          candidate,
          chosen,
          tryResolveExactTab(chosen, label),
          label || undefined
        );
        pass3Changed = true;
        break;
      }
    }

    // Pass 4a: Persisted memento hint fallback when tab.label differs from term.name
    for (const candidate of [...unattributed]) {
      const hintVc = findHintedViewColumn(candidate.termId, candidate.cardId);
      if (hintVc === undefined) {
        continue;
      }
      const g = terminalGroups.find(
        (grp) =>
          grp.viewColumn === hintVc &&
          !isGroupOwnedByOtherCard(grp, candidate.cardId) &&
          (remainingTabsByGroup.get(grp)?.length ?? 0) >= 1
      );
      if (g) {
        attribute(candidate, g, null);
      }
    }

    // Pass 4b: Sole unmapped card fallback when all live VS Code terminals live in tab groups
    if (unattributed.length > 0) {
      const remainingCardIds = new Set(unattributed.map((c) => c.cardId));
      if (remainingCardIds.size === 1) {
        const soleCardId = unattributed[0].cardId;
        const totalTermTabs = terminalGroups.reduce(
          (acc, g) =>
            acc + (g.tabs ?? []).filter((t) => TerminalManager.isTerminalTab(t)).length,
          0
        );
        const liveVscodeTerminals = vscode.window.terminals.filter((t) =>
          this.isTerminalLive(t)
        );
        if (totalTermTabs >= liveVscodeTerminals.length) {
          const availGroups = terminalGroups
            .filter(
              (g) =>
                !isGroupOwnedByOtherCard(g, soleCardId) &&
                (remainingTabsByGroup.get(g)?.length ?? 0) >= 1
            )
            .sort((a, b) => {
              const remA = remainingTabsByGroup.get(a)?.length ?? 0;
              const remB = remainingTabsByGroup.get(b)?.length ?? 0;
              if (remB !== remA) {
                return remB - remA;
              }
              const pureA = isPureTerminalGroup(a) ? 1 : 0;
              const pureB = isPureTerminalGroup(b) ? 1 : 0;
              if (pureB !== pureA) {
                return pureB - pureA;
              }
              return (b.viewColumn ?? 0) - (a.viewColumn ?? 0);
            });
          const isOneToOneUnique =
            unattributed.length === 1 &&
            availGroups.length === 1 &&
            (remainingTabsByGroup.get(availGroups[0])?.length ?? 0) === 1 &&
            (availGroups[0].tabs ?? []).filter((t) =>
              TerminalManager.isTerminalTab(t)
            ).length === 1 &&
            !anyAmbiguousGroups.has(availGroups[0]) &&
            totalTermTabs === liveVscodeTerminals.length;
          for (const candidate of [...unattributed]) {
            const targetGroup = availGroups.find(
              (g) => (remainingTabsByGroup.get(g)?.length ?? 0) >= 1
            );
            if (!targetGroup) {
              break;
            }
            const exactTab = isOneToOneUnique
              ? remainingTabsByGroup.get(targetGroup)![0]
              : null;
            attribute(candidate, targetGroup, exactTab);
          }
        }
      }
    }

    const isDominatedByOther = (
      group: vscode.TabGroup,
      cardId: string,
      myCount: number
    ): boolean => {
      for (const [otherCardId, otherCounts] of trackedCountByCardGroup.entries()) {
        if (otherCardId !== cardId && (otherCounts.get(group) ?? 0) > myCount) {
          return true;
        }
      }
      for (const [otherCardId, otherMap] of attributedByCardGroup.entries()) {
        if (otherCardId !== cardId && (otherMap.get(group)?.length ?? 0) > myCount) {
          return true;
        }
      }
      return false;
    };

    // Per-card split selection
    let restoredCount = 0;
    for (const [cardId, groupMap] of attributedByCardGroup.entries()) {
      const entries = Array.from(groupMap.entries()).filter(
        ([, items]) => items.length > 0
      );
      if (entries.length === 0) {
        continue;
      }
      const cardHintVc = hints[cardId]?.viewColumn;
      entries.sort(([gA, itemsA], [gB, itemsB]) => {
        if (itemsB.length !== itemsA.length) {
          return itemsB.length - itemsA.length;
        }
        const hintScoreA = cardHintVc !== undefined && gA.viewColumn === cardHintVc ? 1 : 0;
        const hintScoreB = cardHintVc !== undefined && gB.viewColumn === cardHintVc ? 1 : 0;
        if (hintScoreB !== hintScoreA) {
          return hintScoreB - hintScoreA;
        }
        const notDomA = !isDominatedByOther(gA, cardId, itemsA.length) ? 1 : 0;
        const notDomB = !isDominatedByOther(gB, cardId, itemsB.length) ? 1 : 0;
        if (notDomB !== notDomA) {
          return notDomB - notDomA;
        }
        const activeA = activeGrp && gA === activeGrp ? 1 : 0;
        const activeB = activeGrp && gB === activeGrp ? 1 : 0;
        if (activeB !== activeA) {
          return activeB - activeA;
        }
        const pureA = isPureTerminalGroup(gA) ? 1 : 0;
        const pureB = isPureTerminalGroup(gB) ? 1 : 0;
        if (pureB !== pureA) {
          return pureB - pureA;
        }
        return (gB.viewColumn ?? 0) - (gA.viewColumn ?? 0);
      });

      const [chosenGroup, chosenItems] = entries[0];
      const matchedTerms = chosenItems.map((x) => x.term);
      const exactTabPairs = chosenItems
        .filter(
          (x): x is { term: vscode.Terminal; exactTab: vscode.Tab } =>
            x.exactTab !== null
        )
        .map((x) => ({ term: x.term, tab: x.exactTab }));
      this.cardWindowTracker.restoreWindow(
        cardId,
        chosenGroup,
        matchedTerms,
        exactTabPairs.length > 0 ? exactTabPairs : undefined
      );
      this.persistCardWindowHint(cardId);
      restoredCount += 1;
    }

    this.needsCardWindowRebuild = unattributed.length > 0;
    return restoredCount;
  }

  private async rememberCardWindowGroup(
    windowKey: string | null | undefined,
    groupsBefore: Set<vscode.TabGroup>,
    term: vscode.Terminal
  ): Promise<boolean> {
    if (!windowKey) {
      return false;
    }
    const deadline = Date.now() + 2000;
    let firstAdded: vscode.TabGroup | undefined;
    while (Date.now() < deadline) {
      const added = allTabGroups().find(
        (g) => !groupsBefore.has(g) && isFloatingCardViewColumn(g.viewColumn)
      );
      if (added) {
        if (!firstAdded) {
          firstAdded = added;
        }
        if (added.tabs.some((t) => TerminalManager.isTerminalTab(t))) {
          this.cardWindowTracker.registerNewWindow(windowKey, added, term);
          this.persistCardWindowHint(windowKey);
          return true;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (firstAdded && allTabGroups().includes(firstAdded)) {
      this.cardWindowTracker.registerNewWindow(windowKey, firstAdded, term);
      this.persistCardWindowHint(windowKey);
      return true;
    }
    return false;
  }

  private async launchFloatingTerminal(spec: {
    termId: string;
    cli: CliKind;
    label: string;
    terminalName: string;
    cliCmd: string;
    cwd?: string;
    targetKeyAfterLaunch: string;
    expectedSessionKey?: string;
    noExit?: boolean;
    envOverrides?: Record<string, string | null | undefined>;
    beforeCreate?: () => boolean;
    registerAfterCreate?: (term: vscode.Terminal) => Promise<void>;
    /** Card id: terminals of one card share one floating window (as tabs). */
    windowKey?: string | null;
  }): Promise<vscode.Terminal> {
    let createdTerminal: vscode.Terminal | null = null;
    let registerPromise: Promise<void> | undefined;
    let deferredBarrier: PythonActivationBarrier | null = null;
    let deferredCommand: string | null = null;
    await this.enqueueFocusOp(async () => {
      if (this.closedTermIds.has(spec.termId)) {
        return;
      }
      if (spec.beforeCreate && !spec.beforeCreate()) {
        return;
      }
      const launchPlan = resolveIntegratedTerminalLaunchPlan(spec.cliCmd, {
        noExit: spec.noExit,
        cwd: spec.cwd,
        platform: getExtensionPlatform(),
      });
      const shellSpec = launchPlan.shellSpec;
      const createOpts: vscode.TerminalOptions = {
        iconPath: getCliIconUri(this.extensionUri, spec.cli),
        hideFromUser: launchPlan.hideFromUser,
        env: {
          CLI_HUB_TERM_ID: spec.termId,
          LORDOFAGENT_STATE_DIR: this.hubClient.getStateDir(),
          ...(spec.envOverrides ?? {}),
          LORDOFAGENT_UI_AUTH_URL: null,
          LORDOFAGENT_UI_AUTH_TOKEN: null,
        },
        shellPath: shellSpec.shellPath,
        shellArgs: shellSpec.shellArgs,
        ...(spec.cwd ? { cwd: spec.cwd } : {}),
      };
      const cardGroup = this.liveCardWindowGroup(spec.windowKey);
      const tabsBefore = cardGroup ? [...cardGroup.tabs] : [];
      if (cardGroup) {
        createOpts.location = { viewColumn: cardGroup.viewColumn, preserveFocus: false };
      }

      const term = vscode.window.createTerminal(createOpts);
      createdTerminal = term;
      if (launchPlan.deferredCommand) {
        deferredCommand = launchPlan.deferredCommand;
        deferredBarrier = createPythonActivationBarrier(term, {
          cwd: spec.cwd,
          isCancelled: () => this.disposed || this.closedTermIds.has(spec.termId),
        });
      }
      this.bindTerminalMapping(term, spec.termId);
      this.activeTargetKey = spec.targetKeyAfterLaunch;
      this.onActiveTargetChangedEmitter.fire(this.activeTargetKey);

      if (spec.registerAfterCreate) {
        registerPromise = spec.registerAfterCreate(term);
        registerPromise.catch(() => undefined);
      } else {
        this.scheduleShellPidRegistration({
          term,
          termId: spec.termId,
          cli: spec.cli,
          label: spec.label,
          expectedSessionKey: spec.expectedSessionKey,
        });
      }

      if (cardGroup && spec.windowKey) {
        this.cardWindowTracker.registerAddedTerminal(
          spec.windowKey,
          cardGroup,
          term,
          tabsBefore
        );
        // hideFromUser suppresses ms-python auto-activation; show() surfaces the tab immediately inside cardGroup.viewColumn.
        term.show(false);
        this.persistCardWindowHint(spec.windowKey);
        this.lastFloatingMoveResult = {
          termId: spec.termId,
          usedFloatingCommand: false,
          availableCommand: true,
          abortedByFocusChange: false,
          commandExecuted: false,
          windowVerified: true,
          fallback: "none",
          timestamp: new Date().toISOString(),
        };
        return;
      }

      let availableCommand = false;
      try {
        const commands = await vscode.commands.getCommands(true);
        availableCommand = commands.includes(
          "workbench.action.terminal.moveIntoNewWindow"
        );
      } catch {
        availableCommand = false;
      }

      if (this.closedTermIds.has(spec.termId) || !this.isTerminalLive(term)) {
        this.lastFloatingMoveResult = {
          termId: spec.termId,
          usedFloatingCommand: false,
          availableCommand,
          abortedByFocusChange: true,
          commandExecuted: false,
          windowVerified: false,
          fallback: "editor",
          timestamp: new Date().toISOString(),
        };
        return;
      }

      const genBeforeShow = ++this.focusGen;
      this.lastFocusChangedTerminal = null;
      term.show(false);
      await this.waitForActiveTerminal(term, 1200);
      // VS Code starts the shell only once the terminal has a laid-out container; let it
      // start in the panel first so moving it into a new window cannot stall the launch.
      await Promise.race([
        Promise.resolve(term.processId).catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ]);

      const focusStillMatches =
        this.focusGen === genBeforeShow ||
        (this.lastFocusChangedTerminal === term &&
          vscode.window.activeTerminal === term);
      const stillTarget =
        !this.closedTermIds.has(spec.termId) &&
        this.isTerminalLive(term) &&
        vscode.window.activeTerminal === term &&
        focusStillMatches;

      if (!availableCommand) {
        this.lastFloatingMoveResult = {
          termId: spec.termId,
          usedFloatingCommand: false,
          availableCommand: false,
          abortedByFocusChange: false,
          commandExecuted: false,
          windowVerified: false,
          fallback: "editor",
          timestamp: new Date().toISOString(),
        };
        return;
      }

      if (!stillTarget) {
        this.lastFloatingMoveResult = {
          termId: spec.termId,
          usedFloatingCommand: false,
          availableCommand: true,
          abortedByFocusChange: true,
          commandExecuted: false,
          windowVerified: false,
          fallback: "editor",
          timestamp: new Date().toISOString(),
        };
        return;
      }

      try {
        const groupsBefore = new Set(allTabGroups());
        await vscode.commands.executeCommand(
          "workbench.action.terminal.moveIntoNewWindow"
        );
        await this.rememberCardWindowGroup(spec.windowKey, groupsBefore, term);
        this.lastFloatingMoveResult = {
          termId: spec.termId,
          usedFloatingCommand: true,
          availableCommand: true,
          abortedByFocusChange: false,
          commandExecuted: true,
          windowVerified: false,
          fallback: "none",
          timestamp: new Date().toISOString(),
        };
      } catch (err) {
        this.lastFloatingMoveResult = {
          termId: spec.termId,
          usedFloatingCommand: true,
          availableCommand: true,
          abortedByFocusChange: false,
          commandExecuted: false,
          windowVerified: false,
          fallback: "editor",
          error: err instanceof Error ? err.message : String(err),
          timestamp: new Date().toISOString(),
        };
      }
    });
    if (deferredBarrier && deferredCommand) {
      const barrierRef: PythonActivationBarrier = deferredBarrier;
      const cmdToSend: string = deferredCommand;
      void barrierRef.waitAndSend(cmdToSend).catch(() => undefined);
    }
    if (registerPromise) {
      await registerPromise;
    }
    if (!createdTerminal) {
      if (deferredBarrier) {
        (deferredBarrier as PythonActivationBarrier).dispose();
      }
      throw new Error(`Terminal launch cancelled for ${spec.termId}`);
    }
    return createdTerminal;
  }

  private async resolveAllCliAccounts(): Promise<{
    accounts: Partial<Record<CliKind, CliAccountInfo>>;
    error?: string;
  }> {
    if (typeof this.hubClient.accountsResolve !== "function") {
      return { accounts: {} };
    }
    try {
      const res = await this.hubClient.accountsResolve();
      if (res && res.ok && res.accounts) {
        return { accounts: res.accounts };
      }
      if (res && !res.ok) {
        return {
          accounts: {},
          error: res.message || res.error || "Account resolution failed",
        };
      }
    } catch (err) {
      return {
        accounts: {},
        error: err instanceof Error ? err.message : String(err),
      };
    }
    return { accounts: {} };
  }

  private async resolveCliAccountLaunchSpec(
    cli: CliKind,
    explicitCliHome?: string | null
  ): Promise<{
    executable: string | null;
    executableSource: string | null;
    homeSource: string | null;
    envOverrides: Record<string, string | null | undefined>;
    codexNoDaemon: boolean;
    installed: boolean;
    resolutionError?: string;
  }> {
    let info: CliAccountInfo | undefined;
    let resolutionError: string | undefined;
    if (typeof this.hubClient.accountsResolve === "function") {
      try {
        const res = await this.hubClient.accountsResolve({
          cli,
          ...(explicitCliHome ? { homeOverride: explicitCliHome } : {}),
        });
        if (res && res.ok && res.accounts) {
          info = res.accounts[cli];
          if (!info) {
            resolutionError = `Malformed account resolution: missing entry for ${cli}`;
          }
        } else if (res && !res.ok) {
          resolutionError =
            res.message || res.error || `Failed to resolve account for ${cli}`;
        }
      } catch (err) {
        resolutionError = err instanceof Error ? err.message : String(err);
      }
    }
    if (resolutionError && !this.disposed) {
      void vscode.window.showWarningMessage(
        `解析 ${cli} 账户或可执行路径失败：${resolutionError}`
      );
    }
    const executable =
      info && typeof info.executable === "string" && info.executable.trim()
        ? info.executable.trim()
        : null;
    const executableSource =
      info && typeof info.executable_source === "string" && info.executable_source.trim()
        ? info.executable_source.trim()
        : null;
    const homeSource =
      info && typeof info.home_source === "string" && info.home_source.trim()
        ? info.home_source.trim()
        : null;
    const installed = info
      ? Boolean(info.executable_found)
      : !resolutionError;
    const envOverrides: Record<string, string | null | undefined> = {};
    if (info && info.env_overrides && typeof info.env_overrides === "object") {
      for (const [k, v] of Object.entries(info.env_overrides)) {
        if (typeof v === "string" && v.trim()) {
          envOverrides[k] = v;
        }
      }
    }
    let codexNoDaemon = true;
    if (cli === "codex" && info && info.executable_found && executable) {
      try {
        codexNoDaemon = await this.probeCodexNoDaemon(executable);
      } catch {
        codexNoDaemon = true;
      }
    }
    return {
      executable,
      executableSource,
      homeSource,
      envOverrides,
      codexNoDaemon,
      installed,
      ...(resolutionError ? { resolutionError } : {}),
    };
  }

  async createHubTerminalPrompt(options?: {
    cardName?: string | null;
    cardId?: string | null;
  }): Promise<string | null> {
    const resolvedAll = await this.resolveAllCliAccounts();
    if (resolvedAll.error && !this.disposed) {
      void vscode.window.showWarningMessage(
        `无法解析 CLI 安装状态：${resolvedAll.error}`
      );
    }
    const accounts = resolvedAll.accounts;
    const hasResolverData = Object.keys(accounts).length > 0;
    const baseItems: Array<{
      cli: CliKind;
      label: string;
      baseDescription: string;
    }> = [
      { cli: "claude", label: "Claude", baseDescription: "Claude Code CLI" },
      { cli: "codex", label: "Codex", baseDescription: "Codex CLI" },
      { cli: "agy", label: "agy", baseDescription: "Antigravity CLI" },
    ];
    const picks = baseItems
      .map((item) => {
        const acct = accounts[item.cli];
        const installed = acct
          ? Boolean(acct.executable_found)
          : !resolvedAll.error && !hasResolverData;
        return {
          label: item.label,
          description: installed
            ? acct?.home
              ? `${item.baseDescription} · ${acct.home}`
              : item.baseDescription
            : resolvedAll.error
            ? "无法解析"
            : "未安装",
          detail: installed
            ? undefined
            : resolvedAll.error
            ? `账户解析异常：${resolvedAll.error}`
            : `未检测到 ${item.label}，请先安装或在「LordOfAgent 设置」中配置路径`,
          cli: item.cli,
          installed,
          iconPath: getCliIconUri(this.extensionUri, item.cli, !installed),
        };
      })
      .sort((a, b) => Number(b.installed) - Number(a.installed));

    const cliPick = await vscode.window.showQuickPick(picks, {
      title: options?.cardName
        ? `在「${options.cardName}」新开终端 · 选择 CLI`
        : "＋ 新终端 · 选择要启动的 CLI",
      placeHolder: "在独立或编辑区终端启动，首问后自动入卡并锁定名号",
    });
    if (!cliPick) {
      return null;
    }
    if (!cliPick.installed) {
      const action = await vscode.window.showWarningMessage(
        `未检测到 ${cliPick.label} 可执行文件，请先安装或在设置中配置 CLI 路径后再打开。`,
        "打开设置"
      );
      if (action === "打开设置") {
        await vscode.commands.executeCommand("lordOfAgent.openSettings");
      }
      return null;
    }

    const defaultName = `${CLI_VISUALS[cliPick.cli].label} 会话`;
    return this.createHubTerminal(cliPick.cli, defaultName, {
      cardName: options?.cardName ?? null,
      cardId: options?.cardId ?? null,
    });
  }

  private async createLegacyHubTerminal(
    cli: CliKind,
    label: string,
    options?: {
      cardName?: string | null;
      cardId?: string | null;
      floating?: boolean;
      cwd?: string;
    }
  ): Promise<string> {
    const termId = `term_${crypto.randomBytes(6).toString("hex")}`;
    const launchSpec = await this.resolveCliAccountLaunchSpec(cli);
    const legacyPrelude = getApplicationStringSetting("terminalPrelude", "").trim();
    const cliCmd = withTerminalPrelude(
      buildCliLaunchCommand(cli, {
        executable: launchSpec.executable,
        executableSource: launchSpec.executableSource,
        homeSource: launchSpec.homeSource,
        hasPrelude: Boolean(legacyPrelude),
        codexNoDaemon: launchSpec.codexNoDaemon,
      }),
      legacyPrelude
    );
    const useFloating = options?.floating !== false;
    const terminalName = useFloating
      ? buildHubTerminalTitle(cli, label, options?.cardName)
      : label;
    const targetSnap: HubTargetConfigSnapshot | null =
      typeof this.hubClient.snapshotTargetConfig === "function"
        ? this.hubClient.snapshotTargetConfig()
        : null;
    const pinnedStateDir = targetSnap
      ? targetSnap.stateDir
      : this.hubClient.getStateDir();
    const matchesPinnedTarget = (): boolean =>
      !targetSnap ||
      typeof this.hubClient.matchesTargetConfig !== "function" ||
      this.hubClient.matchesTargetConfig(targetSnap);
    const abortForTargetConfigChange = (term?: vscode.Terminal): never => {
      this.closedTermIds.add(termId);
      if (term) {
        this.unverifiedEnvTerminals.delete(term);
        this.rejectedEnvTerminals.add(term);
        this.evictTerminalMapping(term, termId);
      }
      if (this.activeTargetKey === `term:${termId}`) {
        this.activeTargetKey = null;
        this.onActiveTargetChangedEmitter.fire(null);
      }
      if (!this.disposed) {
        void vscode.window.showWarningMessage(
          "终端启动期间状态目录或核心配置已切换，已取消登记以避免跨目录写入。"
        );
      }
      throw new Error(
        `Legacy terminal ${termId} aborted after target configuration changed`
      );
    };

    this.pendingLegacyCreationTermIds.add(termId);
    const registerAfterCreate = (term: vscode.Terminal): Promise<void> =>
      this.enqueueTerminalOp(termId, async () => {
        try {
          const pid = await term.processId;
          const osStartMs =
            pid !== undefined ? await this.getProcessStartTimeMs(pid) : null;
          if (
            pid === undefined ||
            this.disposed ||
            this.closedTermIds.has(termId) ||
            this.closedTerminals.has(term) ||
            term.exitStatus !== undefined
          ) {
            this.closedTermIds.add(termId);
            this.evictTerminalMapping(term, termId);
            if (this.activeTargetKey === `term:${termId}`) {
              this.activeTargetKey = null;
              this.onActiveTargetChangedEmitter.fire(null);
            }
            if (!this.disposed) {
              void vscode.window.showWarningMessage(
                `旧版核心创建终端「${label}」失败：未获取到有效 shell PID，未写入终端记录。`
              );
            }
            throw new Error(
              `Legacy terminal ${termId} closed or missing shell PID`
            );
          }

          if (!matchesPinnedTarget()) {
            abortForTargetConfigChange(term);
          }

          let regRes;
          try {
            regRes = await this.hubClient.registerTerminal({
              termId,
              cli,
              label,
              createdByHub: true,
              shellPid: pid,
              ...(targetSnap ? { expectedTargetConfig: targetSnap } : {}),
            });
          } catch (regErr) {
            if (!matchesPinnedTarget()) {
              abortForTargetConfigChange(term);
            }
            throw regErr;
          }
          if (!regRes.ok) {
            throw new Error(
              regRes.message || `registerTerminal failed for ${termId}`
            );
          }
          if (
            this.disposed ||
            this.closedTermIds.has(termId) ||
            this.closedTerminals.has(term) ||
            term.exitStatus !== undefined
          ) {
            return;
          }
          this.bindTerminalMapping(term, termId, {
            pid,
            startedAtMs: osStartMs,
          });

          if (options?.cardId) {
            if (!matchesPinnedTarget()) {
              this.closedTermIds.add(termId);
              this.unverifiedEnvTerminals.delete(term);
              this.rejectedEnvTerminals.add(term);
              this.evictTerminalMapping(term, termId);
              if (this.activeTargetKey === `term:${termId}`) {
                this.activeTargetKey = null;
                this.onActiveTargetChangedEmitter.fire(null);
              }
              if (!this.disposed) {
                void vscode.window.showWarningMessage(
                  "终端启动期间状态目录或核心配置已切换，已取消登记以避免跨目录写入。"
                );
              }
              return;
            }
            try {
              const addRes = await this.hubClient.cardAdd(
                options.cardId,
                `term:${termId}`
              );
              if (!addRes.ok) {
                void vscode.window.showWarningMessage(
                  `终端已登记，但加入卡片失败：${addRes.message}`
                );
              }
            } catch (cardErr) {
              const msg =
                cardErr instanceof Error ? cardErr.message : String(cardErr);
              void vscode.window.showWarningMessage(
                `终端已登记，但加入卡片失败：${msg}`
              );
            }
          }
        } finally {
          this.pendingLegacyCreationTermIds.delete(termId);
        }
      });

    try {
      if (useFloating) {
        try {
          await this.launchFloatingTerminal({
            termId,
            cli,
            label,
            terminalName,
            cliCmd,
            cwd: options?.cwd,
            targetKeyAfterLaunch: `term:${termId}`,
            windowKey: options?.cardId ?? null,
            envOverrides: {
              ...launchSpec.envOverrides,
              LORDOFAGENT_STATE_DIR: pinnedStateDir,
            },
            beforeCreate: () => {
              if (!matchesPinnedTarget()) {
                this.closedTermIds.add(termId);
                if (!this.disposed) {
                  void vscode.window.showWarningMessage(
                    "终端启动期间状态目录或核心配置已切换，已取消登记以避免跨目录写入。"
                  );
                }
                return false;
              }
              return true;
            },
            registerAfterCreate,
          });
        } catch (err) {
          this.closedTermIds.add(termId);
          throw err;
        }
        return termId;
      }

      let term: vscode.Terminal;
      const legacyLaunchPlan = resolveIntegratedTerminalLaunchPlan(cliCmd, {
        cwd: options?.cwd,
        platform: getExtensionPlatform(),
      });
      const legacyShellSpec = legacyLaunchPlan.shellSpec;
      try {
        term = vscode.window.createTerminal({
          iconPath: getCliIconUri(this.extensionUri, cli),
          hideFromUser: legacyLaunchPlan.hideFromUser,
          env: {
            CLI_HUB_TERM_ID: termId,
            LORDOFAGENT_STATE_DIR: pinnedStateDir,
            ...launchSpec.envOverrides,
            LORDOFAGENT_UI_AUTH_URL: null,
            LORDOFAGENT_UI_AUTH_TOKEN: null,
          },
          shellPath: legacyShellSpec.shellPath,
          shellArgs: legacyShellSpec.shellArgs,
          ...(options?.cwd ? { cwd: options.cwd } : {}),
        });
      } catch (err) {
        this.closedTermIds.add(termId);
        throw err;
      }

      const legacyBarrier = legacyLaunchPlan.deferredCommand
        ? createPythonActivationBarrier(term, {
            cwd: options?.cwd,
            isCancelled: () => this.disposed || this.closedTermIds.has(termId),
          })
        : null;

      ++this.focusGen;
      this.lastFocusChangedTerminal = null;
      this.bindTerminalMapping(term, termId);
      this.activeTargetKey = `term:${termId}`;
      this.onActiveTargetChangedEmitter.fire(this.activeTargetKey);
      const regPromise = registerAfterCreate(term);
      regPromise.catch(() => undefined);
      term.show(false);
      if (legacyBarrier && legacyLaunchPlan.deferredCommand) {
        void legacyBarrier
          .waitAndSend(legacyLaunchPlan.deferredCommand)
          .catch(() => undefined);
      }
      await regPromise;
      return termId;
    } finally {
      this.pendingLegacyCreationTermIds.delete(termId);
    }
  }

  async createHubTerminal(
    cli: CliKind,
    label: string,
    options?: {
      cardName?: string | null;
      cardId?: string | null;
      floating?: boolean;
      cwd?: string;
    }
  ): Promise<string> {
    const confirmed = await this.ensureCoreCapabilitiesConfirmed();
    if (!confirmed) {
      if (!this.disposed) {
        void vscode.window.showWarningMessage(
          "尚未确认核心运行时能力，无法安全创建/恢复终端，请稍后重试。"
        );
      }
      throw new Error("Core capabilities not confirmed");
    }
    const isLegacyCore = !this.hubClient.getSupportsConditionalRegisterTerminal();
    if (isLegacyCore) {
      return this.createLegacyHubTerminal(cli, label, options);
    }

    const effBackend = this.resolveLaunchBackend();
    const launchSpec = await this.resolveCliAccountLaunchSpec(cli);
    const useFloating = options?.floating !== false;
    const terminalName = useFloating
      ? buildHubTerminalTitle(cli, label, options?.cardName)
      : label;

    const termId = `term_${crypto.randomBytes(5).toString("hex")}`;
    await this.enqueueTerminalOp(termId, async () => {
      if (this.closedTermIds.has(termId)) {
        return;
      }
      await this.hubClient.registerTerminal({
        termId,
        cli,
        label,
        createdByHub: true,
        backend: effBackend,
        ...(effBackend === "windowsTerminal" ? { wtTabTitle: terminalName } : {}),
      });
      if (options?.cardId) {
        const addRes = await this.hubClient.cardAdd(
          options.cardId,
          `term:${termId}`
        );
        if (!addRes.ok) {
          void vscode.window.showWarningMessage(
            `终端已登记，但加入卡片失败：${addRes.message}`
          );
        }
      }
    });

    if (this.isExternalBackend(effBackend)) {
      const rawPrelude = getApplicationStringSetting("terminalPrelude", "").trim();
      const rawCmd = buildCliLaunchCommand(cli, {
        executable: launchSpec.executable,
        executableSource: launchSpec.executableSource,
        homeSource: launchSpec.homeSource,
        hasPrelude: Boolean(rawPrelude),
        codexNoDaemon: launchSpec.codexNoDaemon,
      });
      const launchCmd =
        effBackend === "iterm2" && rawPrelude
          ? withTerminalPrelude(rawCmd, rawPrelude)
          : rawCmd;
      const cwd =
        (options?.cwd && options.cwd.trim()) ||
        vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ||
        process.cwd();
      try {
        const backendImpl = this.getExternalBackend(effBackend);
        const handle = await backendImpl.launch(
          options?.cardId ?? null,
          launchCmd,
          cwd,
          terminalName,
          {
            cli,
            termId,
            prelude: rawPrelude,
            envOverrides: {
              ...launchSpec.envOverrides,
              LORDOFAGENT_UI_AUTH_URL: null,
              LORDOFAGENT_UI_AUTH_TOKEN: null,
            },
          }
        );
        if (handle.fallbackWarning) {
          const fwMsg =
            typeof handle.fallbackWarning === "string"
              ? handle.fallbackWarning
              : typeof handle.fallbackWarning.message === "string"
              ? handle.fallbackWarning.message
              : "外部终端不可用，已回退到 VS Code 集成终端。";
          this.warnHostFallbackOnce(`core_fallback:${effBackend}`, fwMsg);
        }
        if (handle.launchId || handle.wtWindowName || handle.wtTabTitle) {
          await this.hubClient
            .registerTerminal({
              termId,
              cli,
              label,
              createdByHub: true,
              backend: handle.backend,
              ...(handle.launchId ? { launchId: handle.launchId } : {}),
              ...(handle.wtWindowName
                ? { wtWindowName: handle.wtWindowName }
                : {}),
              ...(handle.wtTabTitle ? { wtTabTitle: handle.wtTabTitle } : {}),
            })
            .catch(() => undefined);
        }
        ++this.focusGen;
        this.lastFocusChangedTerminal = null;
        this.activeTargetKey = `term:${termId}`;
        this.onActiveTargetChangedEmitter.fire(this.activeTargetKey);
        this.onTerminalStateChangedEmitter.fire();
      } catch (err) {
        if (!this.isLaunchReceiptUnclearError(err)) {
          this.closedTermIds.add(termId);
          await this.hubClient.closeTerminal(termId).catch(() => undefined);
        }
        throw err;
      }
      return termId;
    }

    const inlinePrelude = getApplicationStringSetting("terminalPrelude", "").trim();
    const cliCmd = withTerminalPrelude(
      buildCliLaunchCommand(cli, {
        executable: launchSpec.executable,
        executableSource: launchSpec.executableSource,
        homeSource: launchSpec.homeSource,
        hasPrelude: Boolean(inlinePrelude),
        codexNoDaemon: launchSpec.codexNoDaemon,
      }),
      inlinePrelude
    );

    if (useFloating) {
      try {
        await this.launchFloatingTerminal({
          termId,
          cli,
          label,
          terminalName,
          cliCmd,
          cwd: options?.cwd,
          targetKeyAfterLaunch: `term:${termId}`,
          windowKey: options?.cardId ?? null,
          envOverrides: launchSpec.envOverrides,
        });
      } catch (err) {
        this.closedTermIds.add(termId);
        await this.hubClient.closeTerminal(termId).catch(() => undefined);
        throw err;
      }
      return termId;
    }

    let term: vscode.Terminal;
    const inlineLaunchPlan = resolveIntegratedTerminalLaunchPlan(cliCmd, {
      cwd: options?.cwd,
      platform: getExtensionPlatform(),
    });
    const inlineShellSpec = inlineLaunchPlan.shellSpec;
    try {
      term = vscode.window.createTerminal({
        iconPath: getCliIconUri(this.extensionUri, cli),
        hideFromUser: inlineLaunchPlan.hideFromUser,
        env: {
          CLI_HUB_TERM_ID: termId,
          LORDOFAGENT_STATE_DIR: this.hubClient.getStateDir(),
          ...launchSpec.envOverrides,
          LORDOFAGENT_UI_AUTH_URL: null,
          LORDOFAGENT_UI_AUTH_TOKEN: null,
        },
        shellPath: inlineShellSpec.shellPath,
        shellArgs: inlineShellSpec.shellArgs,
        ...(options?.cwd ? { cwd: options.cwd } : {}),
      });
    } catch (err) {
      this.closedTermIds.add(termId);
      await this.hubClient.closeTerminal(termId).catch(() => undefined);
      throw err;
    }

    const inlineBarrier = inlineLaunchPlan.deferredCommand
      ? createPythonActivationBarrier(term, {
          cwd: options?.cwd,
          isCancelled: () => this.disposed || this.closedTermIds.has(termId),
        })
      : null;

    ++this.focusGen;
    this.lastFocusChangedTerminal = null;
    this.bindTerminalMapping(term, termId);
    this.activeTargetKey = `term:${termId}`;
    this.onActiveTargetChangedEmitter.fire(this.activeTargetKey);
    term.show(false);
    if (inlineBarrier && inlineLaunchPlan.deferredCommand) {
      void inlineBarrier
        .waitAndSend(inlineLaunchPlan.deferredCommand)
        .catch(() => undefined);
    }

    this.scheduleShellPidRegistration({
      term,
      termId,
      cli,
      label,
    });

    return termId;
  }

  getLastReopenedTermId(sessionKey: string): string | null {
    return this.lastReopenTermIds.get(sessionKey) ?? null;
  }

  reopenSession(
    sessionKey: string,
    options?: ReopenSessionOptions
  ): Promise<boolean> {
    const inflight = this.inflightReopens.get(sessionKey);
    if (inflight) {
      return inflight;
    }
    const task = this.doReopenSession(sessionKey, options).finally(() => {
      if (this.inflightReopens.get(sessionKey) === task) {
        this.inflightReopens.delete(sessionKey);
      }
    });
    this.inflightReopens.set(sessionKey, task);
    return task;
  }

  private async doReopenSession(
    sessionKey: string,
    options?: ReopenSessionOptions
  ): Promise<boolean> {
    this.lastReopenTermIds.set(sessionKey, null);
    const earlyState = this.hubClient.readSnapshot().state;
    const earlyRunningTask = findRunningTaskForSession(earlyState, sessionKey);
    if (earlyRunningTask) {
      await openTaskOutputReadOnly(earlyRunningTask, earlyState, {
        provider: this.readonlyProvider,
      });
      void vscode.window.showInformationMessage(
        "该会话正由后台任务运行，已只读打开实时输出"
      );
      return false;
    }

    const confirmed = await this.ensureCoreCapabilitiesConfirmed();
    if (!confirmed) {
      if (!this.disposed) {
        void vscode.window.showWarningMessage(
          "尚未确认核心运行时能力，无法安全创建/恢复终端，请稍后重试。"
        );
      }
      return false;
    }
    const state = this.hubClient.readSnapshot().state;
    const runningTask = findRunningTaskForSession(state, sessionKey);
    if (runningTask) {
      await openTaskOutputReadOnly(runningTask, state, {
        provider: this.readonlyProvider,
      });
      void vscode.window.showInformationMessage(
        "该会话正由后台任务运行，已只读打开实时输出"
      );
      return false;
    }

    const sess = state.sessions[sessionKey];
    const fallback = options?.fallbackSession;
    if (!sess && !fallback) {
      void vscode.window.showErrorMessage(`找不到会话 ${sessionKey}。`);
      return false;
    }
    const effCli: CliKind = sess?.cli ?? fallback!.cli;
    const effLabel = (
      (sess ? resolveSessionDisplayLabel(sess) : undefined) ??
      fallback?.label ??
      fallback?.nativeSessionId ??
      sessionKey
    ).trim();
    const rawSessionId =
      typeof sess?.session_id === "string"
        ? sess.session_id
        : fallback?.nativeSessionId ?? "";
    const effCliHome = options?.cliHome ?? sess?.cli_home ?? null;

    if (!this.hubClient.getSupportsConditionalRegisterTerminal()) {
      void vscode.window.showWarningMessage(
        `当前旧版 0.1.0 核心不支持安全重新打开已关闭会话「${effLabel}」，请先热更新核心或新开终端后使用“定位终端…”。`
      );
      return false;
    }

    if (sess && sess.binding_state === "locked" && sess.term_id) {
      const lockedRec = state.terminals[sess.term_id];
      if (
        lockedRec &&
        !lockedRec.closed &&
        this.isExternalBackend(lockedRec.backend) &&
        !this.closedTermIds.has(sess.term_id)
      ) {
        const backendImpl = this.getExternalBackend(lockedRec.backend);
        const liveness = await backendImpl.liveness(
          terminalHandleFromRecord(lockedRec)
        );
        if (liveness === "alive" || liveness === "unknown") {
          this.lastReopenTermIds.set(sessionKey, sess.term_id);
          return this.focusSession(sessionKey);
        }
        await this.reapDeadTerminals();
        const postReap = this.hubClient.readSnapshot().state;
        if (!postReap.terminals[sess.term_id]?.closed) {
          await this.hubClient
            .closeTerminal(sess.term_id, {
              ...(typeof lockedRec.shell_pid === "number"
                ? { expectedShellPid: lockedRec.shell_pid }
                : {}),
            })
            .catch(() => undefined);
        }
      } else {
        const live = await this.resolveLiveTerminalForSession(sessionKey, state);
        if (live) {
          this.lastReopenTermIds.set(sessionKey, sess.term_id);
          return this.focusSession(sessionKey);
        }
      }
    }

    const livePendingReopen = sess
      ? resolveLivePendingReopenTerminal(state, sess)
      : null;
    if (
      sess &&
      ((sess.reopen_status === "pending" && sess.reopen_term_id) ||
        livePendingReopen !== null)
    ) {
      const pendingTermId = livePendingReopen?.term_id ?? sess.reopen_term_id!;
      const pendingTermRec = livePendingReopen ?? state.terminals[pendingTermId];
      if (pendingTermRec && !pendingTermRec.closed) {
        if (
          this.isExternalBackend(pendingTermRec.backend) &&
          !this.closedTermIds.has(pendingTermId)
        ) {
          const backendImpl = this.getExternalBackend(pendingTermRec.backend);
          const liveness = await backendImpl.liveness(
            terminalHandleFromRecord(pendingTermRec)
          );
          if (liveness === "alive" || liveness === "unknown") {
            this.lastReopenTermIds.set(sessionKey, pendingTermId);
            return this.focusTerminalById(pendingTermId);
          }
          await this.reapDeadTerminals();
          const postReap = this.hubClient.readSnapshot().state;
          if (!postReap.terminals[pendingTermId]?.closed) {
            await this.hubClient
              .closeTerminal(pendingTermId, {
                ...(typeof pendingTermRec.shell_pid === "number"
                  ? { expectedShellPid: pendingTermRec.shell_pid }
                  : {}),
              })
              .catch(() => undefined);
          }
        } else {
          const livePending = await this.findLiveTerminalByTermId(
            pendingTermId,
            state
          );
          if (livePending && this.isTerminalLive(livePending)) {
            this.lastReopenTermIds.set(sessionKey, pendingTermId);
            return this.focusTerminalById(pendingTermId);
          }
          void vscode.window.showInformationMessage(
            "该会话已有正在等待确认的恢复窗口，请在该窗口完成确认或关闭它后再重试"
          );
          return false;
        }
      }
    }

    let validatedId: string;
    try {
      validatedId = validateNativeSessionId(rawSessionId);
    } catch {
      const msg = `「${effLabel}」的 session_id 格式无效，已拒绝恢复（恢复未确认）；可改用“定位终端…”。`;
      if (sess) {
        await this.hubClient
          .markReopenFailed(sessionKey, undefined, "invalid_session_id")
          .catch(() => undefined);
      }
      void vscode.window.showWarningMessage(`恢复未确认：${msg}`);
      return false;
    }

    try {
      const wc = await this.hubClient.taskWriterCheck({
        cli: effCli,
        nativeSessionId: validatedId,
        cliHome: effCliHome,
      });
      if (wc.ok && wc.blocked) {
        if (wc.writerType === "task" || wc.blockedBy?.startsWith("task:")) {
          const blockingTaskId = wc.blockedBy?.startsWith("task:")
            ? wc.blockedBy.slice("task:".length)
            : null;
          const blockingTask =
            (blockingTaskId ? state.tasks?.[blockingTaskId] : undefined) ??
            findRunningTaskForSession(state, sessionKey);
          if (blockingTask) {
            await openTaskOutputReadOnly(blockingTask, state, {
              provider: this.readonlyProvider,
            });
          } else {
            const doc = await vscode.workspace.openTextDocument({
              language: "markdown",
              content: `# 会话正由后台任务占用\n\n- blockedBy: ${wc.blockedBy ?? "task"}\n- session_key: ${sessionKey}\n`,
            });
            await vscode.window.showTextDocument(doc, { preview: true });
          }
          void vscode.window.showInformationMessage(
            "该会话正由后台任务运行，已只读打开实时输出"
          );
          return false;
        }
        if (
          wc.writerType === "terminal" ||
          wc.blockedBy?.startsWith("terminal:")
        ) {
          const blockingTermId = wc.blockedBy?.startsWith("terminal:")
            ? wc.blockedBy.slice("terminal:".length)
            : null;
          if (blockingTermId) {
            const focused = await this.focusTerminalById(blockingTermId);
            if (focused) {
              this.lastReopenTermIds.set(sessionKey, blockingTermId);
              return true;
            }
          }
          void vscode.window.showWarningMessage(
            `该会话已由其他终端占用（${wc.blockedBy ?? "terminal"}），请先关闭原终端后再恢复。`
          );
          return false;
        }
      }
    } catch {
      // Legacy cores without `hub task writer-check` fall through safely.
    }

    const rawCwd = sess?.cwd ?? fallback?.cwd ?? "";
    const cwd = typeof rawCwd === "string" ? rawCwd.trim() : "";
    let cwdValid = false;
    if (cwd) {
      try {
        cwdValid = fs.existsSync(cwd) && fs.statSync(cwd).isDirectory();
      } catch {
        cwdValid = false;
      }
    }
    if (!cwdValid) {
      const msg = cwd
        ? `原工作目录不存在或不可访问：${cwd}`
        : `「${effLabel}」缺少原工作目录信息`;
      if (sess) {
        await this.hubClient
          .markReopenFailed(sessionKey, undefined, msg)
          .catch(() => undefined);
      }
      void vscode.window.showErrorMessage(
        `无法重新打开「${effLabel}」：${msg}。可改用“定位终端…”。`
      );
      return false;
    }

    const reopenLaunchSpec = await this.resolveCliAccountLaunchSpec(
      effCli,
      effCliHome
    );
    const reopenPrelude = getApplicationStringSetting("terminalPrelude", "").trim();
    let rawReopenCmd: string;
    let cliCmd: string;
    try {
      rawReopenCmd = buildCliReopenCommand(effCli, validatedId, {
        executable: reopenLaunchSpec.executable,
        executableSource: reopenLaunchSpec.executableSource,
        homeSource: reopenLaunchSpec.homeSource,
        hasPrelude: Boolean(reopenPrelude),
        codexNoDaemon: reopenLaunchSpec.codexNoDaemon,
      });
      cliCmd = withTerminalPrelude(rawReopenCmd, reopenPrelude);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (sess) {
        await this.hubClient
          .markReopenFailed(sessionKey, undefined, "invalid_session_id")
          .catch(() => undefined);
      }
      void vscode.window.showWarningMessage(`恢复未确认：无法构造恢复命令（${msg}）`);
      return false;
    }

    const effBackend = this.resolveLaunchBackend();
    const explicitCard = options?.cardId
      ? state.cards.find((c) => c.card_id === options.cardId) ?? null
      : null;
    const card = explicitCard ?? findCardForMember(state, sessionKey);
    const windowKey = options?.cardId ?? card?.card_id ?? null;
    const terminalName = buildHubTerminalTitle(
      effCli,
      effLabel,
      card?.name ?? null
    );

    const candidateTermId = `term_${crypto.randomBytes(5).toString("hex")}`;
    let regResult;
    try {
      regResult = await this.hubClient.registerTerminal({
        termId: candidateTermId,
        cli: effCli,
        label: effLabel,
        createdByHub: true,
        backend: effBackend,
        ...(effBackend === "windowsTerminal" ? { wtTabTitle: terminalName } : {}),
        ...(sess ? { expectedSessionKey: sessionKey } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (sess) {
        await this.hubClient
          .markReopenFailed(sessionKey, candidateTermId, msg)
          .catch(() => undefined);
      }
      void vscode.window.showErrorMessage(`无法登记恢复终端：${msg}`);
      return false;
    }

    if (!regResult.ok) {
      const msg = regResult.message || "登记恢复终端失败";
      if (sess) {
        await this.hubClient
          .markReopenFailed(sessionKey, candidateTermId, msg)
          .catch(() => undefined);
      }
      void vscode.window.showErrorMessage(`无法重新打开「${effLabel}」：${msg}`);
      return false;
    }

    if (regResult.already_pending && regResult.term_id) {
      if (this.isExternalBackend(regResult.terminal?.backend)) {
        const backendImpl = this.getExternalBackend(regResult.terminal.backend);
        const liveness = await backendImpl.liveness(
          terminalHandleFromRecord(regResult.terminal)
        );
        if (liveness === "alive" || liveness === "unknown") {
          this.lastReopenTermIds.set(sessionKey, regResult.term_id);
          return this.focusTerminalById(regResult.term_id);
        }
      } else {
        const existingTerm = await this.findLiveTerminalByTermId(regResult.term_id);
        if (existingTerm && this.isTerminalLive(existingTerm)) {
          this.lastReopenTermIds.set(sessionKey, regResult.term_id);
          return this.focusTerminalById(regResult.term_id);
        }
      }
      void vscode.window.showInformationMessage(
        "该会话已有正在等待确认的恢复窗口，请在该窗口完成确认或关闭它后再重试"
      );
      return false;
    }

    const envOverrides: Record<string, string | null | undefined> = {
      ...reopenLaunchSpec.envOverrides,
      CLI_HUB_REOPEN_ID: validatedId,
      LORDOFAGENT_UI_AUTH_URL: null,
      LORDOFAGENT_UI_AUTH_TOKEN: null,
    };
    if (Object.keys(reopenLaunchSpec.envOverrides).length === 0 && effCliHome) {
      if (effCli === "agy") {
        envOverrides.AGY_HOME = effCliHome;
        envOverrides.USERPROFILE = effCliHome;
        envOverrides.HOME = effCliHome;
      } else if (effCli === "codex") {
        envOverrides.CODEX_HOME = effCliHome;
      } else if (effCli === "claude") {
        const lowerBase = path.basename(effCliHome).toLowerCase();
        if (lowerBase === ".claude") {
          envOverrides.CLAUDE_CONFIG_DIR = effCliHome;
          envOverrides.CLAUDE_HOME = path.dirname(effCliHome);
        } else {
          envOverrides.CLAUDE_HOME = effCliHome;
          envOverrides.CLAUDE_CONFIG_DIR = path.join(effCliHome, ".claude");
        }
      }
    }

    if (this.isExternalBackend(effBackend)) {
      const rawPrelude = getApplicationStringSetting("terminalPrelude", "").trim();
      const launchCmd =
        effBackend === "iterm2" && rawPrelude
          ? withTerminalPrelude(rawReopenCmd, rawPrelude)
          : rawReopenCmd;
      try {
        const backendImpl = this.getExternalBackend(effBackend);
        const handle = await backendImpl.launch(
          windowKey,
          launchCmd,
          cwd,
          terminalName,
          {
            cli: effCli,
            termId: candidateTermId,
            prelude: rawPrelude,
            expectedSessionKey: sess ? sessionKey : undefined,
            envOverrides,
          }
        );
        if (handle.fallbackWarning) {
          const fwMsg =
            typeof handle.fallbackWarning === "string"
              ? handle.fallbackWarning
              : typeof handle.fallbackWarning.message === "string"
              ? handle.fallbackWarning.message
              : "外部终端不可用，已回退到 VS Code 集成终端。";
          this.warnHostFallbackOnce(`core_fallback:${effBackend}`, fwMsg);
        }
        if (handle.launchId || handle.wtWindowName || handle.wtTabTitle) {
          await this.hubClient
            .registerTerminal({
              termId: candidateTermId,
              cli: effCli,
              label: effLabel,
              createdByHub: true,
              backend: handle.backend,
              ...(sess ? { expectedSessionKey: sessionKey } : {}),
              ...(handle.launchId ? { launchId: handle.launchId } : {}),
              ...(handle.wtWindowName
                ? { wtWindowName: handle.wtWindowName }
                : {}),
              ...(handle.wtTabTitle ? { wtTabTitle: handle.wtTabTitle } : {}),
            })
            .catch(() => undefined);
        }
        ++this.focusGen;
        this.lastFocusChangedTerminal = null;
        this.setActiveTargetKey(sess ? sessionKey : `term:${candidateTermId}`);
        this.lastReopenTermIds.set(sessionKey, candidateTermId);
        this.onTerminalStateChangedEmitter.fire();
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (sess && !this.isLaunchReceiptUnclearError(err)) {
          await this.hubClient
            .markReopenFailed(sessionKey, candidateTermId, msg)
            .catch(() => undefined);
        }
        void vscode.window.showErrorMessage(
          `启动「${effLabel}」终端失败：${msg}。可改用“定位终端…”。`
        );
        return false;
      }
    }

    try {
      await this.launchFloatingTerminal({
        termId: candidateTermId,
        cli: effCli,
        label: effLabel,
        terminalName,
        cliCmd,
        cwd,
        targetKeyAfterLaunch: sess ? sessionKey : `term:${candidateTermId}`,
        expectedSessionKey: sess ? sessionKey : undefined,
        noExit: false,
        envOverrides,
        windowKey,
      });
      this.lastReopenTermIds.set(sessionKey, candidateTermId);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (sess) {
        await this.hubClient
          .markReopenFailed(sessionKey, candidateTermId, msg)
          .catch(() => undefined);
      }
      void vscode.window.showErrorMessage(
        `启动「${effLabel}」终端失败：${msg}。可改用“定位终端…”。`
      );
      return false;
    }
  }

  async findLiveTerminalByTermId(
    termId: string,
    state?: HubState
  ): Promise<vscode.Terminal | null> {
    if (this.disposed || !termId || this.closedTermIds.has(termId)) {
      return null;
    }
    const initialSnapResult = state
      ? { corrupt: false, state }
      : this.hubClient.readFreshSnapshot();
    if (initialSnapResult.corrupt) {
      return null;
    }
    const termRec = initialSnapResult.state.terminals[termId];
    if (termRec?.closed) {
      return null;
    }

    const liveEnvMatches = this.getLiveTerminalsWithEnvTermId(termId);
    if (liveEnvMatches.length > 1) {
      const winner = await this.arbitrateDuplicateEnvTermId(termId);
      return winner && this.isTerminalLive(winner) ? winner : null;
    }

    const tracked = this.idToTerm.get(termId);
    if (tracked) {
      const trackedRes = await this.verifyLiveTerminalForTermId(tracked, termId);
      if (trackedRes.ok) {
        this.recordVerifiedBoundIdentity(
          tracked,
          termId,
          trackedRes.pid,
          trackedRes.startedAtMs
        );
        return tracked;
      }
      this.evictTerminalMapping(tracked, termId);
      if (this.disposed || this.closedTermIds.has(termId)) {
        return null;
      }
    }

    const loopSnapResult = this.hubClient.readFreshSnapshot();
    if (loopSnapResult.corrupt) {
      return null;
    }
    const loopSnap = loopSnapResult.state;
    const loopRec = loopSnap.terminals[termId];
    if (!loopRec || loopRec.closed) {
      return null;
    }

    // Match strictly by tracked env termId or verified unique shell_pid (never by terminal name or hijacking mapped terminals).
    for (const t of vscode.window.terminals) {
      if (!this.isTerminalLive(t)) {
        continue;
      }
      const tEnvId = this.extractEnvTermId(t);
      const mappedId = this.termToId.get(t);
      if ((tEnvId && tEnvId !== termId) || (mappedId && mappedId !== termId)) {
        continue;
      }
      if (tEnvId === termId) {
        if (this.rejectedEnvTerminals.has(t) || this.closedTermIds.has(termId)) {
          continue;
        }
        if (this.getLiveTerminalsWithEnvTermId(termId).length > 1) {
          const winner = await this.arbitrateDuplicateEnvTermId(termId);
          return winner && this.isTerminalLive(winner) ? winner : null;
        }
        const envRes = await this.verifyLiveTerminalForTermId(t, termId);
        if (!envRes.ok) {
          if (this.disposed || this.closedTermIds.has(termId)) {
            return null;
          }
          continue;
        }
        const currentOwner = this.idToTerm.get(termId);
        if (
          currentOwner &&
          currentOwner !== t &&
          this.isTerminalLive(currentOwner)
        ) {
          continue;
        }
        this.bindTerminalMapping(
          t,
          termId,
          envRes.pid !== undefined
            ? { pid: envRes.pid, startedAtMs: envRes.startedAtMs ?? null }
            : undefined
        );
        return t;
      }
      if (
        !tEnvId &&
        loopRec.shell_pid !== undefined &&
        loopRec.shell_pid !== null
      ) {
        const pid = await t.processId;
        if (this.disposed || this.closedTermIds.has(termId) || !this.isTerminalLive(t)) {
          continue;
        }
        const mappedAfterPid = this.termToId.get(t);
        if (mappedAfterPid && mappedAfterPid !== termId) {
          continue;
        }
        if (pid === loopRec.shell_pid) {
          const { matched, procStartMs } = await this.verifyUniqueShellPidFallback(
            loopSnap.terminals,
            pid,
            t
          );
          if (this.disposed || this.closedTermIds.has(termId)) {
            return null;
          }
          const currentOwner = this.idToTerm.get(termId);
          if (
            currentOwner &&
            currentOwner !== t &&
            this.isTerminalLive(currentOwner)
          ) {
            continue;
          }
          const mappedAfterStart = this.termToId.get(t);
          if (mappedAfterStart && mappedAfterStart !== termId) {
            continue;
          }
          if (!this.isTerminalLive(t)) {
            continue;
          }
          const postSnap = this.hubClient.readSnapshot();
          if (postSnap.corrupt) {
            return null;
          }
          const freshRec = postSnap.state.terminals[termId];
          if (!freshRec || freshRec.closed) {
            return null;
          }
          if (
            matched &&
            matched.term_id === termId &&
            this.extractEnvTermId(t) === null &&
            this.isValidPidFallbackRecord(freshRec, pid, procStartMs)
          ) {
            this.bindTerminalMapping(t, termId, {
              pid,
              startedAtMs: procStartMs,
            });
            return t;
          }
        }
      }
    }
    const postLoopOwner = this.idToTerm.get(termId);
    if (postLoopOwner) {
      const postRes = await this.verifyLiveTerminalForTermId(
        postLoopOwner,
        termId
      );
      if (postRes.ok) {
        this.recordVerifiedBoundIdentity(
          postLoopOwner,
          termId,
          postRes.pid,
          postRes.startedAtMs
        );
        return postLoopOwner;
      }
      this.evictTerminalMapping(postLoopOwner, termId);
    }
    return null;
  }

  hasLiveTerminal(termId: string): boolean {
    if (!termId || this.disposed || this.closedTermIds.has(termId)) {
      return false;
    }
    const tracked = this.idToTerm.get(termId);
    if (tracked && this.isTerminalLive(tracked)) {
      return true;
    }
    for (const term of vscode.window.terminals) {
      if (!this.isTerminalLive(term)) {
        continue;
      }
      if (this.termToId.get(term) === termId) {
        return true;
      }
      if (
        this.extractEnvTermId(term) === termId &&
        !this.rejectedEnvTerminals.has(term) &&
        !this.termToId.has(term)
      ) {
        return true;
      }
    }
    try {
      const rec = this.hubClient.readSnapshot().state.terminals[termId];
      if (rec && !rec.closed && this.isExternalBackend(rec.backend)) {
        return true;
      }
    } catch {
      // Ignore snapshot read failures in live probe.
    }
    return false;
  }

  getLiveTerminalForTask(
    state: HubState,
    task: TaskRecord
  ): { sessionKey?: string; termId: string } | null {
    if (!task || isNoteTaskCli(task.cli)) {
      return null;
    }
    const isActiveTask =
      task.status === "queued" ||
      task.status === "running" ||
      task.status === "waiting_approval";
    if (task.writer === "task" && isActiveTask) {
      return null;
    }
    if (typeof task.writer === "string" && task.writer.startsWith("terminal:")) {
      const termId = task.writer.slice("terminal:".length).trim();
      if (
        termId &&
        !state.terminals[termId]?.closed &&
        this.hasLiveTerminal(termId)
      ) {
        return {
          sessionKey:
            task.session_key ?? state.terminals[termId]?.session_key ?? undefined,
          termId,
        };
      }
    }
    if (task.session_key) {
      const sess = state.sessions[task.session_key];
      if (
        sess &&
        isSessionBoundToLiveTerminal(state, sess) &&
        sess.term_id &&
        this.hasLiveTerminal(sess.term_id)
      ) {
        return {
          sessionKey: sess.session_key,
          termId: sess.term_id,
        };
      }
    }
    return null;
  }

  async resolveLiveTerminalForSession(
    sessionKey: string,
    state?: HubState
  ): Promise<{ terminal: vscode.Terminal; termId: string } | null> {
    const snap = state ?? this.hubClient.readSnapshot().state;
    const sess = snap.sessions[sessionKey];
    if (!sess || sess.binding_state !== "locked" || !sess.term_id) {
      return null;
    }
    const terminal = await this.findLiveTerminalByTermId(sess.term_id, snap);
    return terminal ? { terminal, termId: sess.term_id } : null;
  }

  private async focusExternalTerminalRecord(
    extRec: TerminalRecord,
    termId: string,
    state: HubState,
    myGen: number,
    explicitTargetKey?: string
  ): Promise<boolean> {
    if (!this.isExternalBackend(extRec.backend)) {
      return false;
    }
    const backendKind = extRec.backend;
    const backendImpl = this.getExternalBackend(backendKind);
    const handle = terminalHandleFromRecord(extRec);
    const liveness = await backendImpl.liveness(handle);
    if (myGen !== this.focusGen || this.closedTermIds.has(termId)) {
      return false;
    }
    if (liveness === "exited") {
      await this.reapDeadTerminals();
      return false;
    }
    const wtCriteria =
      backendKind === "windowsTerminal"
        ? (() => {
            const cardId = this.findCardIdForTermId(termId, state);
            return cardId
              ? this.getCardWtTabTitles(cardId, state)
              : { wtTabTitles: [] };
          })()
        : { wtTabTitles: [] };
    let succeeded = false;
    await this.enqueueFocusOp(async () => {
      if (myGen !== this.focusGen || this.closedTermIds.has(termId)) {
        return;
      }
      if (backendKind === "windowsTerminal") {
        await backendImpl
          .focus(handle, { cardTabTitles: wtCriteria.wtTabTitles })
          .catch(() => undefined);
      } else {
        const focusRes = await backendImpl.focus(handle).catch((err) => ({
          ok: false,
          reason: "focus_error",
          message: err instanceof Error ? err.message : String(err),
        }));
        if (myGen !== this.focusGen || this.closedTermIds.has(termId)) {
          return;
        }
        if (!focusRes.ok) {
          if (!this.disposed) {
            void vscode.window.showWarningMessage(
              focusRes.message || "终端未定位"
            );
          }
          return;
        }
      }
      const res = await this.hubClient.focusTerminal(termId);
      if (myGen !== this.focusGen || this.closedTermIds.has(termId)) {
        return;
      }
      if (explicitTargetKey) {
        this.setActiveTargetKey(explicitTargetKey);
      } else {
        const snap = this.hubClient.readSnapshot().state;
        const nextTarget =
          res.ok && res.session_key
            ? res.session_key
            : this.resolveTargetFromTermRec(snap, termId);
        this.setActiveTargetKey(nextTarget);
      }
      succeeded = true;
    });
    return succeeded;
  }

  async focusTerminalById(termId: string): Promise<boolean> {
    const myGen = ++this.focusGen;
    this.lastFocusChangedTerminal = null;
    const initialSnap = this.hubClient.readSnapshot().state;
    const extRec = initialSnap.terminals[termId];
    if (
      !this.closedTermIds.has(termId) &&
      extRec &&
      !extRec.closed &&
      this.isExternalBackend(extRec.backend)
    ) {
      return this.focusExternalTerminalRecord(extRec, termId, initialSnap, myGen);
    }

    const live = await this.findLiveTerminalByTermId(termId);
    if (myGen !== this.focusGen || !live || !this.isTerminalLive(live)) {
      return false;
    }
    const genBeforeShow = myGen;
    live.show(false);
    if (
      this.focusGen !== genBeforeShow &&
      vscode.window.activeTerminal === live
    ) {
      await this.focusQueue;
      return !this.closedTermIds.has(termId);
    }

    let succeeded = false;
    await this.enqueueFocusOp(async () => {
      const sameTerminalFocused =
        this.lastFocusChangedTerminal === live &&
        vscode.window.activeTerminal === live;
      if (
        (myGen !== this.focusGen && !sameTerminalFocused) ||
        this.closedTermIds.has(termId) ||
        !this.isTerminalLive(live)
      ) {
        return;
      }
      const res = await this.hubClient.focusTerminal(termId);
      const stillSameTerminalFocused =
        this.lastFocusChangedTerminal === live &&
        vscode.window.activeTerminal === live;
      if (
        (myGen !== this.focusGen && !stillSameTerminalFocused) ||
        this.closedTermIds.has(termId)
      ) {
        return;
      }
      const snap = this.hubClient.readSnapshot().state;
      const nextTarget =
        res.ok && res.session_key
          ? res.session_key
          : this.resolveTargetFromTermRec(snap, termId);
      this.setActiveTargetKey(nextTarget);
      succeeded = true;
    });
    return succeeded;
  }

  async focusSession(sessionKey: string): Promise<boolean> {
    const myGen = ++this.focusGen;
    this.lastFocusChangedTerminal = null;
    const state = this.hubClient.readSnapshot().state;
    const sess = state.sessions[sessionKey];
    if (!sess) {
      return false;
    }
    const livePendingReopen = resolveLivePendingReopenTerminal(state, sess);
    if (
      (sess.binding_state === "locked" && sess.term_id) ||
      (sess.reopen_status === "pending" && sess.reopen_term_id) ||
      livePendingReopen !== null
    ) {
      const isPendingReopen =
        livePendingReopen !== null ||
        (sess.reopen_status === "pending" && Boolean(sess.reopen_term_id));
      const targetTid = isPendingReopen
        ? livePendingReopen?.term_id ?? sess.reopen_term_id!
        : sess.term_id!;
      const extRec = state.terminals[targetTid];
      if (
        !this.closedTermIds.has(targetTid) &&
        extRec &&
        !extRec.closed &&
        this.isExternalBackend(extRec.backend)
      ) {
        return this.focusExternalTerminalRecord(
          extRec,
          targetTid,
          state,
          myGen,
          sessionKey
        );
      }

      const resolved = isPendingReopen
        ? await (async () => {
            const t = await this.findLiveTerminalByTermId(targetTid, state);
            return t ? { terminal: t, termId: targetTid } : null;
          })()
        : await this.resolveLiveTerminalForSession(sessionKey, state);
      if (myGen !== this.focusGen) {
        return false;
      }
      if (resolved && this.isTerminalLive(resolved.terminal)) {
        const genBeforeShow = myGen;
        resolved.terminal.show(false);
        if (
          this.focusGen !== genBeforeShow &&
          vscode.window.activeTerminal === resolved.terminal
        ) {
          await this.focusQueue;
          return !this.closedTermIds.has(resolved.termId);
        }
        let succeeded = false;
        await this.enqueueFocusOp(async () => {
          const sameTerminalFocused =
            this.lastFocusChangedTerminal === resolved.terminal &&
            vscode.window.activeTerminal === resolved.terminal;
          if (
            (myGen !== this.focusGen && !sameTerminalFocused) ||
            this.closedTermIds.has(resolved.termId) ||
            !this.isTerminalLive(resolved.terminal)
          ) {
            return;
          }
          await this.hubClient.focusTerminal(resolved.termId);
          const stillSameTerminalFocused =
            this.lastFocusChangedTerminal === resolved.terminal &&
            vscode.window.activeTerminal === resolved.terminal;
          if (
            (myGen !== this.focusGen && !stillSameTerminalFocused) ||
            this.closedTermIds.has(resolved.termId)
          ) {
            return;
          }
          this.setActiveTargetKey(sessionKey);
          succeeded = true;
        });
        return succeeded;
      }
      // Never clear unseen_reply or focus state-only without a matching live terminal.
      return false;
    }

    await this.bindPrompt({ sessionKey });
    return false;
  }

  async locateTerminalPrompt(sessionKey: string): Promise<boolean> {
    return this.bindPrompt({ sessionKey });
  }

  async bindPrompt(preselected?: {
    sessionKey?: string;
    termId?: string;
  }): Promise<boolean> {
    const state = this.hubClient.readSnapshot().state;
    let targetSessionKey = preselected?.sessionKey ?? null;
    let targetTermId = preselected?.termId ?? null;

    if (!targetSessionKey) {
      const sessions = Object.values(state.sessions).filter(
        (s) =>
          s &&
          !s.closed &&
          s.status !== "closed" &&
          !isTaskOrphanSession(state, s)
      );
      if (sessions.length === 0) {
        void vscode.window.showInformationMessage("当前没有可绑定的活跃会话。");
        return false;
      }
      sessions.sort((a, b) => {
        const aUnbound = a.binding_state === "unbound" ? 0 : 1;
        const bUnbound = b.binding_state === "unbound" ? 0 : 1;
        if (aUnbound !== bUnbound) {
          return aUnbound - bUnbound;
        }
        return resolveSessionDisplayLabel(a).localeCompare(
          resolveSessionDisplayLabel(b),
          "zh-CN"
        );
      });

      const pickedSess = await vscode.window.showQuickPick(
        sessions.map((s: SessionRecord) => ({
          label: resolveSessionDisplayLabel(s),
          description:
            s.binding_state === "unbound"
              ? `${getCliVisual(s.cli).label} · 未绑定`
              : `${getCliVisual(s.cli).label} · 已绑定`,
          detail: s.cwd ? path.basename(s.cwd) : s.session_key,
          iconPath: getCliIconUri(this.extensionUri, s.cli),
          sessionKey: s.session_key,
        })),
        {
          title: "绑定终端到会话 · 选择会话",
          placeHolder:
            "选择要建立对应关系的会话（仅建立映射，不代为审批或改动待附批次）",
        }
      );
      if (!pickedSess) {
        return false;
      }
      targetSessionKey = pickedSess.sessionKey;
    } else {
      const runningTask = findRunningTaskForSession(state, targetSessionKey);
      if (runningTask) {
        await openTaskOutputReadOnly(runningTask, state, {
          provider: this.readonlyProvider,
        });
        void vscode.window.showInformationMessage(
          "该会话正由后台任务运行，已只读打开实时输出"
        );
        return false;
      }
      const preSess = state.sessions[targetSessionKey];
      if (preSess && isTaskOrphanSession(state, preSess)) {
        void vscode.window.showInformationMessage(
          "该会话由后台任务管理，请在卡片“后台任务”中双击查看或接管。"
        );
        return false;
      }
    }

    if (!targetTermId) {
      for (const t of vscode.window.terminals) {
        await this.trackExistingTerminal(t);
      }
      const refreshedState = this.hubClient.readSnapshot().state;
      const openTerms = Object.values(refreshedState.terminals).filter(
        (t) =>
          t &&
          !t.closed &&
          !this.closedTermIds.has(t.term_id) &&
          t.binding_state !== "pending_reopen"
      );
      if (openTerms.length === 0) {
        void vscode.window.showInformationMessage(
          "当前没有可用的集成终端，请先打开终端或点“＋ 新终端”。"
        );
        return false;
      }
      const targetSess = refreshedState.sessions[targetSessionKey];
      const sessLabel = targetSess
        ? resolveSessionDisplayLabel(targetSess)
        : targetSessionKey;
      const pickedTerm = await vscode.window.showQuickPick(
        openTerms.map((t) => ({
          label: t.label,
          description: t.session_key
            ? `当前已绑 ${
                refreshedState.sessions[t.session_key]
                  ? resolveSessionDisplayLabel(
                      refreshedState.sessions[t.session_key]!
                    )
                  : t.session_key
              }`
            : t.cli === null
            ? "普通终端 · 未绑定"
            : t.created_by_hub
            ? "Hub 新建终端"
            : "自开终端 · 未绑定",
          iconPath: t.cli
            ? getCliIconUri(this.extensionUri, t.cli)
            : new vscode.ThemeIcon("terminal"),
          termId: t.term_id,
        })),
        {
          title: `为「${sessLabel}」选择终端`,
          placeHolder: "仅建立终端与会话的映射，不会代为审批或转移待附批次",
        }
      );
      if (!pickedTerm) {
        return false;
      }
      targetTermId = pickedTerm.termId;
    }

    const res = await this.hubClient.bindSession(targetTermId, targetSessionKey);
    if (!res.ok) {
      void vscode.window.showErrorMessage(`绑定失败：${res.message}`);
      return false;
    }
    const liveTerm = await this.findLiveTerminalByTermId(targetTermId);
    if (!liveTerm || !this.isTerminalLive(liveTerm) || this.closedTermIds.has(targetTermId)) {
      // Never focus or set activeTarget without a matching live terminal.
      return true;
    }

    const myGen = ++this.focusGen;
    this.lastFocusChangedTerminal = null;
    const genBeforeShow = myGen;
    liveTerm.show(false);
    if (
      this.focusGen !== genBeforeShow &&
      vscode.window.activeTerminal === liveTerm
    ) {
      await this.focusQueue;
      return true;
    }

    await this.enqueueFocusOp(async () => {
      if (
        myGen !== this.focusGen ||
        this.closedTermIds.has(targetTermId!) ||
        !this.isTerminalLive(liveTerm)
      ) {
        return;
      }
      await this.hubClient.focusTerminal(targetTermId!);
      if (myGen !== this.focusGen || this.closedTermIds.has(targetTermId!)) {
        return;
      }
      this.setActiveTargetKey(targetSessionKey!);
    });
    return true;
  }

  private handoverInFlight: Promise<void> | null = null;
  /** Last handover processing error (diagnostics only). */
  lastHandoverError: string | null = null;
  lastHandoverReopen: { sessionKey: string; result: boolean | string | null } | null = null;
  handoverRuns = 0;
  private static readonly HANDOVER_TTL_MS = 60_000;
  private static readonly HANDOVER_FALLBACK_REOPEN_MS = 180_000;

  /**
   * User rule (2026-12-19): when a delegated resume needs a thread that is open in the user's
   * idle hub terminal, close the terminal, let the delegated turn run, then reopen it in the card
   * window. Requests come from `hub task request-handover`; a session mid-turn is never closed.
   */
  processHandovers(): Promise<void> {
    if (this.handoverInFlight || this.disposed) {
      return this.handoverInFlight ?? Promise.resolve();
    }
    const client = this.hubClient as { handoverState?: HubClient["handoverState"] };
    if (typeof client.handoverState !== "function") {
      return Promise.resolve();
    }
    const run = (async () => {
      this.handoverRuns += 1;
      recordPerfCounter("handoverPollRuns", 1);
      let earliestDeadlineMs: number | null = null;
      const trackDeadline = (ms: number): void => {
        if (!Number.isFinite(ms)) {
          return;
        }
        if (earliestDeadlineMs === null || ms < earliestDeadlineMs) {
          earliestDeadlineMs = ms;
        }
      };
      try {
        const state = this.hubClient.readSnapshot().state;
        const now = Date.now();
        // 1. Release: close idle terminals with a fresh handover request.
        for (const [termId, rec] of Object.entries(state.terminals ?? {})) {
          const req = rec?.handover_request;
          if (!req || rec.closed) {
            continue;
          }
          const reqAt = req.requested_at_ms ?? 0;
          if (now - reqAt > TerminalManager.HANDOVER_TTL_MS) {
            continue;
          }
          trackDeadline(reqAt + TerminalManager.HANDOVER_TTL_MS);
          const sess = state.sessions[req.session_key];
          if (sess && (sess.status === "running" || sess.status === "waiting_for_approval")) {
            // Busy session: wake again soon to recheck when turn finishes or expires
            trackDeadline(now + 2000);
            continue;
          }
          if (this.isExternalBackend(rec.backend) || req.manual_exit_required) {
            const dedupKey = `${termId}:${req.requested_at_ms ?? 0}`;
            if (!this.promptedWtHandovers.has(dedupKey)) {
              this.promptedWtHandovers.add(dedupKey);
              const hostLabel =
                rec.backend === "iterm2" || req.backend === "iterm2"
                  ? "iTerm2"
                  : "Windows Terminal";
              void (async () => {
                const choice = await vscode.window.showInformationMessage(
                  `请先在 ${hostLabel} 里退出该对话`,
                  "切换到终端"
                );
                if (choice === "切换到终端" && !this.disposed) {
                  await this.focusTerminalById(termId);
                }
              })();
            }
            continue;
          }
          const term = this.idToTerm.get(termId);
          if (!term || !this.isTerminalLive(term)) {
            continue;
          }
          await client.handoverState!.call(this.hubClient, req.session_key, "released");
          term.dispose();
        }
        // 2. Reopen: once the delegated writer is done, resume the session in its card window.
        for (const [skey, sess] of Object.entries(state.sessions ?? {})) {
          const ho = sess?.handover;
          if (!ho) {
            continue;
          }
          if (ho.state === "requested") {
            const reqAt = ho.requested_at_ms ?? 0;
            if (now - reqAt > TerminalManager.HANDOVER_TTL_MS) {
              await client.handoverState!.call(this.hubClient, skey, null);
            } else {
              trackDeadline(reqAt + TerminalManager.HANDOVER_TTL_MS);
            }
            continue;
          }
          if (findRunningTaskForSession(state, skey)) {
            trackDeadline((ho.requested_at_ms ?? now) + TerminalManager.HANDOVER_FALLBACK_REOPEN_MS);
            continue;
          }
          const finishedAfter = Object.values(state.tasks ?? {}).some(
            (t) =>
              t &&
              (t.session_key === skey || t.native_session_id === sess.session_id) &&
              typeof t.created_at === "string" &&
              t.created_at >= ho.requested_at &&
              t.status !== "running" &&
              t.status !== "waiting_approval" &&
              t.status !== "queued"
          );
          const stale = now - (ho.requested_at_ms ?? 0) > TerminalManager.HANDOVER_FALLBACK_REOPEN_MS;
          if (!finishedAfter && !stale) {
            trackDeadline((ho.requested_at_ms ?? now) + TerminalManager.HANDOVER_FALLBACK_REOPEN_MS);
            continue;
          }
          const cleared = await client.handoverState!.call(this.hubClient, skey, null);
          if (cleared?.changed) {
            this.lastHandoverReopen = { sessionKey: skey, result: null };
            void this.reopenSession(skey).then(
              (ok) => {
                this.lastHandoverReopen = { sessionKey: skey, result: ok };
              },
              (err) => {
                this.lastHandoverReopen = { sessionKey: skey, result: String(err) };
              }
            );
          }
        }
      } catch (err) {
        // Older cores lack the handover commands; keep the reason for diagnostics.
        this.lastHandoverError = err instanceof Error ? err.message : String(err);
      } finally {
        if (this.handoverDeadlineTimer) {
          clearTimeout(this.handoverDeadlineTimer);
          this.handoverDeadlineTimer = null;
        }
        if (!this.disposed && earliestDeadlineMs !== null) {
          const delayMs = Math.max(
            500,
            Math.min(60_000, earliestDeadlineMs - Date.now() + 50)
          );
          this.handoverDeadlineTimer = setTimeout(() => {
            this.handoverDeadlineTimer = null;
            void this.processHandovers();
          }, delayMs);
          (this.handoverDeadlineTimer as { unref?: () => void }).unref?.();
        }
      }
    })();
    // Clear after assignment: a pass with no await completes synchronously.
    this.handoverInFlight = run;
    void run.finally(() => {
      if (this.handoverInFlight === run) {
        this.handoverInFlight = null;
      }
    });
    return run;
  }

  private reapInFlight: Promise<number> | null = null;

  /** Mark terminals whose shell died (e.g. after a VS Code restart) as closed. Never throws. */
  reapDeadTerminals(opts?: { useLease?: boolean }): Promise<number> {
    if (this.reapInFlight) {
      return this.reapInFlight;
    }
    const client = this.hubClient as { reapDeadTerminals?: HubClient["reapDeadTerminals"] };
    if (this.disposed || typeof client.reapDeadTerminals !== "function") {
      return Promise.resolve(0);
    }
    if (
      opts?.useLease &&
      typeof this.hubClient.getStateDir === "function" &&
      !tryAcquireMaintenanceLease(
        this.hubClient.getStateDir(),
        this.maintenanceOwnerId,
        25_000
      )
    ) {
      return Promise.resolve(0);
    }
    const run = (async () => {
      try {
        const res = await client.reapDeadTerminals!.call(this.hubClient);
        const closedCount = res?.closed?.length ?? 0;
        const reconciledCount = res?.reconciled_sessions?.length ?? 0;
        const refreshedTitlesCount = res?.refreshed_titles?.length ?? 0;
        if (
          (closedCount > 0 || reconciledCount > 0 || refreshedTitlesCount > 0) &&
          !this.disposed
        ) {
          this.onTerminalStateChangedEmitter.fire();
        }
        return closedCount + reconciledCount;
      } catch {
        return 0; // Older cores lack `bind reap-dead`.
      }
    })();
    this.reapInFlight = run;
    void run.finally(() => {
      if (this.reapInFlight === run) {
        this.reapInFlight = null;
      }
    });
    return run;
  }

  dispose(): void {
    this.disposed = true;
    this.deferredCloseOps.clear();
    this.cardWindowTracker.clear();
    this.pidStartCache.clear();
    this.pidStartInflight.clear();
    if (this.handoverDeadlineTimer) {
      clearTimeout(this.handoverDeadlineTimer);
      this.handoverDeadlineTimer = null;
    }
    if (this.initialCompatTimer !== undefined) {
      clearTimeout(this.initialCompatTimer);
      this.initialCompatTimer = undefined;
    }
    this.initialCompatTimerResolve?.();
    this.initialCompatTimerResolve = undefined;
    this.onActiveTargetChangedEmitter.dispose();
    this.onTerminalStateChangedEmitter.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

/**
 * Per-state-dir maintenance lease across VS Code windows (Audit §10.3).
 * Returns true if this window acquired/renewed the lease for ttlMs; false if another
 * live window currently holds an unexpired lease.
 */
export function tryAcquireMaintenanceLease(
  stateDir: string,
  ownerId: string,
  ttlMs = 25_000
): boolean {
  if (!stateDir || !stateDir.trim()) {
    return true;
  }
  const leasePath = path.join(stateDir, "maintenance.lease.json");
  const now = Date.now();
  try {
    if (fs.existsSync(leasePath)) {
      const raw = JSON.parse(fs.readFileSync(leasePath, "utf8")) as {
        owner_id?: string;
        expires_at_ms?: number;
      };
      if (
        raw &&
        typeof raw.expires_at_ms === "number" &&
        raw.expires_at_ms > now &&
        raw.owner_id !== ownerId
      ) {
        return false;
      }
    }
    fs.mkdirSync(stateDir, { recursive: true });
    const tmp = path.join(
      stateDir,
      `.maintenance.lease.${process.pid}.${now}.tmp`
    );
    fs.writeFileSync(
      tmp,
      JSON.stringify({
        owner_id: ownerId,
        pid: process.pid,
        updated_at_ms: now,
        expires_at_ms: now + ttlMs,
      }),
      "utf8"
    );
    fs.renameSync(tmp, leasePath);
    return true;
  } catch {
    return true;
  }
}
