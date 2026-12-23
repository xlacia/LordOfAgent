import * as vscode from "vscode";
import { HubClient } from "./hubClient";
import { getExtensionPlatform } from "./platform";
import {
  createPythonActivationBarrier,
  resolveIntegratedTerminalLaunchPlan,
} from "./pythonTerminalActivation";
import {
  CardRecord,
  CliKind,
  ProcessLivenessState,
  TerminalBackendHandleRecord,
  TerminalBackendKind,
  TerminalFocusResult,
  TerminalLaunchResult,
  TerminalLivenessResult,
  TerminalRecord,
} from "./types";

export interface TerminalBackendCapabilities {
  readonly prefill: boolean;
  readonly dispose: boolean;
}

export interface TerminalBackendHandle {
  termId: string;
  backend: TerminalBackendKind;
  cli?: CliKind | null;
  title: string;
  cwd?: string | null;
  cardId?: string | null;
  launchId?: string | null;
  shellPid?: number | null;
  shellPidStartedAtMs?: number | null;
  wrapperPid?: number | null;
  wrapperStartedAtMs?: number | null;
  cliPid?: number | null;
  cliPidStartedAtMs?: number | null;
  wtWindowName?: string | null;
  wtTabTitle?: string | null;
  windowIdHint?: string | null;
  itermSessionId?: string | null;
  pid?: number | null;
  processStartedAt?: number | null;
  expectedSessionKey?: string | null;
  specPath?: string | null;
  fallbackWarning?: string | Record<string, unknown> | null;
  extra?: Record<string, unknown>;
}

export interface TerminalBackendLaunchOptions {
  cli?: CliKind;
  termId?: string;
  prelude?: string;
  expectedSessionKey?: string;
  envOverrides?: Record<string, string | null | undefined>;
  dryRun?: boolean;
  terminalName?: string;
  noExit?: boolean;
}

export interface TerminalBackendFocusOptions {
  cardTabTitles?: readonly string[];
  tabIndex?: number;
}

export interface TerminalBackendFocusResult {
  ok: boolean;
  method?: string;
  reason?: string;
  message?: string;
  hwnd?: number;
  title?: string;
}

export interface TerminalBackend {
  readonly name: TerminalBackendKind;
  readonly capabilities: TerminalBackendCapabilities;
  launch(
    card: CardRecord | { card_id?: string | null } | string | null | undefined,
    cmd: string,
    cwd: string,
    title: string,
    options?: TerminalBackendLaunchOptions
  ): Promise<TerminalBackendHandle>;
  focus(
    handle: TerminalBackendHandle,
    options?: TerminalBackendFocusOptions
  ): Promise<TerminalBackendFocusResult>;
  liveness(handle: TerminalBackendHandle): Promise<ProcessLivenessState>;
  prefill?(handle: TerminalBackendHandle, text: string): Promise<boolean>;
  dispose?(handle: TerminalBackendHandle): Promise<boolean>;
}

export function resolveCardIdArg(
  card: CardRecord | { card_id?: string | null } | string | null | undefined
): string | null {
  if (typeof card === "string") {
    const clean = card.trim();
    return clean || null;
  }
  if (card && typeof card === "object" && typeof card.card_id === "string") {
    const clean = card.card_id.trim();
    return clean || null;
  }
  return null;
}

function normalizeBackendKind(raw: unknown): TerminalBackendKind {
  if (raw === "windowsTerminal" || raw === "iterm2" || raw === "vscode") {
    return raw;
  }
  return "vscode";
}

export function terminalHandleFromRecord(
  rec: TerminalRecord
): TerminalBackendHandle {
  const backend = normalizeBackendKind(rec.backend);
  const pid =
    rec.pid ??
    (backend === "iterm2" ? rec.wrapper_pid ?? rec.shell_pid ?? null : null);
  const processStartedAt =
    rec.process_started_at ??
    (backend === "iterm2"
      ? rec.wrapper_started_at_ms ?? rec.shell_pid_started_at_ms ?? null
      : null);
  return {
    termId: rec.term_id,
    backend,
    cli: rec.cli ?? null,
    title: (rec.wt_tab_title ?? rec.label ?? "").trim(),
    cwd: null,
    cardId: rec.card_id ?? null,
    launchId: rec.launch_id ?? null,
    shellPid: rec.shell_pid ?? null,
    shellPidStartedAtMs: rec.shell_pid_started_at_ms ?? null,
    wrapperPid: rec.wrapper_pid ?? null,
    wrapperStartedAtMs: rec.wrapper_started_at_ms ?? null,
    cliPid: rec.cli_pid ?? null,
    cliPidStartedAtMs: rec.cli_pid_started_at_ms ?? null,
    wtWindowName: rec.wt_window_name ?? null,
    wtTabTitle: rec.wt_tab_title ?? null,
    windowIdHint: rec.window_id_hint ?? null,
    itermSessionId: rec.iterm_session_id ?? null,
    pid,
    processStartedAt,
    expectedSessionKey: rec.expected_session_key ?? null,
  };
}

function handleFromCoreRecord(
  rec: TerminalBackendHandleRecord
): TerminalBackendHandle {
  return {
    termId: rec.term_id,
    backend: normalizeBackendKind(rec.backend),
    cli: rec.cli ?? null,
    title: rec.title,
    cwd: rec.cwd ?? null,
    cardId: rec.card_id ?? null,
    launchId: rec.launch_id ?? null,
    shellPid: rec.shell_pid ?? null,
    shellPidStartedAtMs: rec.shell_pid_started_at_ms ?? null,
    wrapperPid: rec.wrapper_pid ?? null,
    wrapperStartedAtMs: rec.wrapper_started_at_ms ?? null,
    cliPid: rec.cli_pid ?? null,
    cliPidStartedAtMs: rec.cli_pid_started_at_ms ?? null,
    wtWindowName: rec.wt_window_name ?? null,
    wtTabTitle: rec.wt_tab_title ?? null,
    windowIdHint: rec.window_id_hint ?? null,
    itermSessionId: rec.iterm_session_id ?? null,
    pid: rec.pid ?? null,
    processStartedAt: rec.process_started_at ?? null,
    expectedSessionKey: rec.expected_session_key ?? null,
    specPath: rec.spec_path ?? null,
    extra: rec.extra,
  };
}

export interface VscodeTerminalBackendDeps {
  getTerminal?: (termId: string) => vscode.Terminal | undefined;
  getProcessStartTimeMs?: (pid: number) => Promise<number | null>;
}

/**
 * VS Code integrated terminal backend wrapping existing VS Code terminal behavior.
 */
export class VscodeTerminalBackend implements TerminalBackend {
  readonly name: TerminalBackendKind = "vscode";
  readonly capabilities: TerminalBackendCapabilities = {
    prefill: false,
    dispose: true,
  };

  private readonly deps: VscodeTerminalBackendDeps;

  constructor(deps: VscodeTerminalBackendDeps = {}) {
    this.deps = deps;
  }

  async launch(
    card: CardRecord | { card_id?: string | null } | string | null | undefined,
    cmd: string,
    cwd: string,
    title: string,
    options?: TerminalBackendLaunchOptions
  ): Promise<TerminalBackendHandle> {
    const termId = options?.termId ?? "";
    const launchPlan = resolveIntegratedTerminalLaunchPlan(cmd, {
      noExit: options?.noExit,
      cwd,
      platform: getExtensionPlatform(),
    });
    const shellSpec = launchPlan.shellSpec;
    const env: Record<string, string | null | undefined> = {
      ...(options?.envOverrides ?? {}),
      LORDOFAGENT_UI_AUTH_URL: null,
      LORDOFAGENT_UI_AUTH_TOKEN: null,
    };
    if (termId) {
      env.CLI_HUB_TERM_ID = termId;
    }
    const term = vscode.window.createTerminal({
      name: options?.terminalName ?? title,
      hideFromUser: launchPlan.hideFromUser,
      env,
      shellPath: shellSpec.shellPath,
      shellArgs: shellSpec.shellArgs,
      ...(cwd ? { cwd } : {}),
    });
    term.show(false);
    if (launchPlan.deferredCommand) {
      const barrier = createPythonActivationBarrier(term, { cwd });
      void barrier.waitAndSend(launchPlan.deferredCommand).catch(() => undefined);
    }
    const pid = await term.processId;
    return {
      termId,
      backend: "vscode",
      cli: options?.cli ?? null,
      title,
      cwd: cwd || null,
      cardId: resolveCardIdArg(card),
      shellPid: typeof pid === "number" ? pid : null,
    };
  }

  async focus(
    handle: TerminalBackendHandle
  ): Promise<TerminalBackendFocusResult> {
    const term = this.deps.getTerminal?.(handle.termId);
    if (!term || term.exitStatus !== undefined) {
      return {
        ok: false,
        method: "vscode",
        reason: "terminal_not_open",
        message: `VS Code terminal is not open: ${handle.termId}`,
      };
    }
    term.show(false);
    return {
      ok: true,
      method: "vscode",
      title: handle.title,
    };
  }

  async liveness(handle: TerminalBackendHandle): Promise<ProcessLivenessState> {
    const term = this.deps.getTerminal?.(handle.termId);
    if (term) {
      return term.exitStatus === undefined ? "alive" : "exited";
    }
    const pid = handle.shellPid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
      return "unknown";
    }
    const getStartMs =
      this.deps.getProcessStartTimeMs ??
      ((p: number) => getExtensionPlatform().getProcessStartTimeMs(p));
    try {
      const actualStartedAtMs = await getStartMs(pid);
      if (actualStartedAtMs === null) {
        return "unknown";
      }
      if (
        typeof handle.shellPidStartedAtMs === "number" &&
        Math.abs(actualStartedAtMs - handle.shellPidStartedAtMs) > 1000
      ) {
        return "exited";
      }
      return "alive";
    } catch {
      return "unknown";
    }
  }

  async dispose(handle: TerminalBackendHandle): Promise<boolean> {
    const term = this.deps.getTerminal?.(handle.termId);
    if (!term) {
      return false;
    }
    term.dispose();
    return true;
  }
}

export type WtHubClientLike = Pick<
  HubClient,
  "terminalLaunch" | "terminalFocus" | "terminalLiveness"
>;

/**
 * Windows Terminal backend backed by Core `hub terminal launch|focus|liveness`.
 */
export class WindowsTerminalBackend implements TerminalBackend {
  readonly name: TerminalBackendKind = "windowsTerminal";
  readonly capabilities: TerminalBackendCapabilities = {
    prefill: false,
    dispose: false,
  };

  private readonly hubClient: WtHubClientLike;

  constructor(hubClient: WtHubClientLike) {
    this.hubClient = hubClient;
  }

  async launch(
    card: CardRecord | { card_id?: string | null } | string | null | undefined,
    cmd: string,
    cwd: string,
    title: string,
    options?: TerminalBackendLaunchOptions
  ): Promise<TerminalBackendHandle> {
    const cardId = resolveCardIdArg(card);
    const res: TerminalLaunchResult = await this.hubClient.terminalLaunch({
      backend: "windowsTerminal",
      cardId,
      cmd,
      cwd,
      title,
      cli: options?.cli,
      termId: options?.termId,
      prelude: options?.prelude,
      expectedSessionKey: options?.expectedSessionKey,
      envOverrides: options?.envOverrides,
      dryRun: options?.dryRun,
    });
    if (!res.ok) {
      throw new Error(res.message || res.error || "Failed to launch Windows Terminal");
    }
    return handleFromCoreRecord(res.handle);
  }

  async focus(
    handle: TerminalBackendHandle,
    options?: TerminalBackendFocusOptions
  ): Promise<TerminalBackendFocusResult> {
    try {
      const res: TerminalFocusResult = await this.hubClient.terminalFocus({
        termId: handle.termId || undefined,
        backend: "windowsTerminal",
        wtWindowName: handle.wtWindowName ?? undefined,
        wtTabTitle: handle.wtTabTitle ?? undefined,
        title: handle.title || undefined,
        cardTabTitles: options?.cardTabTitles,
        tabIndex: options?.tabIndex,
      });
      return {
        ok: Boolean(res.ok),
        method: res.method,
        reason: res.reason,
        message: res.message,
        hwnd: typeof res.hwnd === "number" ? res.hwnd : undefined,
        title: typeof res.title === "string" ? res.title : undefined,
      };
    } catch (err) {
      return {
        ok: false,
        method: "windowsTerminal",
        reason: "focus_error",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async liveness(handle: TerminalBackendHandle): Promise<ProcessLivenessState> {
    try {
      const pid = handle.wrapperPid ?? handle.shellPid ?? undefined;
      const startedAtMs =
        handle.wrapperPid !== undefined && handle.wrapperPid !== null
          ? handle.wrapperStartedAtMs ?? handle.shellPidStartedAtMs ?? undefined
          : handle.shellPidStartedAtMs ?? undefined;
      const res: TerminalLivenessResult = await this.hubClient.terminalLiveness({
        termId: handle.termId || undefined,
        backend: "windowsTerminal",
        pid: pid ?? undefined,
        startedAtMs: startedAtMs ?? undefined,
      });
      if (!res.ok) {
        return "unknown";
      }
      return res.liveness;
    } catch {
      return "unknown";
    }
  }
}

export const MACOS_AUTOMATION_SETTINGS_PATH =
  "System Settings -> Privacy & Security -> Automation";

export class ITerm2LaunchError extends Error {
  readonly code: string;
  readonly statusCode?: number;
  readonly requestingApp?: string;
  readonly settingsPath?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    opts?: {
      code?: string;
      statusCode?: number;
      requestingApp?: string;
      settingsPath?: string;
      details?: Record<string, unknown>;
    }
  ) {
    super(message);
    this.name = "ITerm2LaunchError";
    this.code = opts?.code ?? "iterm2_launch_failed";
    this.statusCode = opts?.statusCode;
    this.requestingApp = opts?.requestingApp;
    this.settingsPath = opts?.settingsPath;
    this.details = opts?.details;
  }
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object"
    ? (val as Record<string, unknown>)
    : null;
}

export function isAutomationPermissionDenied(payloadOrErr: unknown): boolean {
  const rec = asRecord(payloadOrErr);
  if (rec) {
    if (rec.error === "automation_permission_denied" || rec.reason === "automation_permission_denied") {
      return true;
    }
    if (rec.code === -1743 || rec.statusCode === -1743) {
      return true;
    }
  }
  const msg =
    payloadOrErr instanceof Error
      ? payloadOrErr.message
      : typeof rec?.message === "string"
      ? rec.message
      : typeof payloadOrErr === "string"
      ? payloadOrErr
      : "";
  const low = msg.toLowerCase();
  return (
    msg.includes("-1743") ||
    low.includes("erraeeventnotpermitted") ||
    low.includes("not authorized to send apple events")
  );
}

export function formatAutomationPermissionDeniedMessage(
  payloadOrErr: unknown
): string {
  const rec = asRecord(payloadOrErr);
  const rawMsg =
    payloadOrErr instanceof Error
      ? payloadOrErr.message
      : typeof rec?.message === "string"
      ? rec.message
      : "";
  const reqApp =
    typeof rec?.requesting_app === "string" && rec.requesting_app.trim()
      ? rec.requesting_app.trim()
      : typeof rec?.requestingApp === "string" && rec.requestingApp.trim()
      ? rec.requestingApp.trim()
      : "";
  const settingsPath =
    typeof rec?.settings_path === "string" && rec.settings_path.trim()
      ? rec.settings_path.trim()
      : typeof rec?.settingsPath === "string" && rec.settingsPath.trim()
      ? rec.settingsPath.trim()
      : MACOS_AUTOMATION_SETTINGS_PATH;
  if (
    rawMsg &&
    rawMsg.includes("-1743") &&
    rawMsg.includes(MACOS_AUTOMATION_SETTINGS_PATH)
  ) {
    return rawMsg;
  }
  const appLabel = reqApp ? `${reqApp} -> iTerm2` : "iTerm2";
  return `macOS Automation permission denied (-1743) for ${appLabel}. Grant Automation access in ${settingsPath}.`;
}

function isTimeoutOrUnclearReceiptError(err: unknown): boolean {
  const rec = asRecord(err);
  if (rec && (rec.code === "launch_receipt_unclear" || rec.error === "launch_receipt_unclear")) {
    return true;
  }
  const msg =
    err instanceof Error
      ? err.message
      : typeof rec?.message === "string"
      ? rec.message
      : typeof err === "string"
      ? err
      : "";
  const low = msg.toLowerCase();
  return (
    low.includes("launch_receipt_unclear") ||
    low.includes("timed out") ||
    low.includes("etimedout") ||
    low.includes("unclear receipt")
  );
}

/**
 * macOS iTerm2 backend backed by Core `hub terminal launch|focus|liveness`.
 */
export class ITerm2TerminalBackend implements TerminalBackend {
  readonly name: TerminalBackendKind = "iterm2";
  readonly capabilities: TerminalBackendCapabilities = {
    prefill: false,
    dispose: false,
  };

  private readonly hubClient: WtHubClientLike;

  constructor(hubClient: WtHubClientLike) {
    this.hubClient = hubClient;
  }

  async launch(
    card: CardRecord | { card_id?: string | null } | string | null | undefined,
    cmd: string,
    cwd: string,
    title: string,
    options?: TerminalBackendLaunchOptions
  ): Promise<TerminalBackendHandle> {
    const cardId = resolveCardIdArg(card);
    let res: TerminalLaunchResult;
    try {
      // UNVERIFIED-ON-MAC: Core osascript iTerm2 window/tab launch and POSIX launcher handoff
      res = await this.hubClient.terminalLaunch({
        backend: "iterm2",
        cardId,
        cmd,
        cwd,
        title,
        cli: options?.cli,
        termId: options?.termId,
        prelude: options?.prelude,
        expectedSessionKey: options?.expectedSessionKey,
        envOverrides: options?.envOverrides,
        dryRun: options?.dryRun,
      });
    } catch (err) {
      if (err instanceof ITerm2LaunchError) {
        throw err;
      }
      if (isAutomationPermissionDenied(err)) {
        throw new ITerm2LaunchError(formatAutomationPermissionDeniedMessage(err), {
          code: "automation_permission_denied",
          statusCode: -1743,
          settingsPath: MACOS_AUTOMATION_SETTINGS_PATH,
        });
      }
      if (isTimeoutOrUnclearReceiptError(err)) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new ITerm2LaunchError(msg, {
          code: "launch_receipt_unclear",
        });
      }
      throw err;
    }

    if (!res.ok) {
      const errRec = res as unknown as Record<string, unknown>;
      if (isAutomationPermissionDenied(errRec)) {
        throw new ITerm2LaunchError(formatAutomationPermissionDeniedMessage(errRec), {
          code: "automation_permission_denied",
          statusCode: -1743,
          requestingApp:
            typeof errRec.requesting_app === "string"
              ? errRec.requesting_app
              : undefined,
          settingsPath:
            typeof errRec.settings_path === "string"
              ? errRec.settings_path
              : MACOS_AUTOMATION_SETTINGS_PATH,
          details: errRec,
        });
      }
      if (res.error === "launch_receipt_unclear") {
        throw new ITerm2LaunchError(
          res.message ||
            "iTerm2 launch timed out or returned an unclear receipt; refused retry/fallback.",
          {
            code: "launch_receipt_unclear",
            details: errRec,
          }
        );
      }
      throw new ITerm2LaunchError(
        res.message || res.error || "Failed to launch iTerm2",
        {
          code: res.error || "iterm2_launch_failed",
          details: errRec,
        }
      );
    }

    const handle = handleFromCoreRecord(res.handle);
    if (!handle.termId && options?.termId) {
      handle.termId = options.termId;
    }
    if (handle.cardId == null && cardId !== null) {
      handle.cardId = cardId;
    }
    if (handle.expectedSessionKey == null && options?.expectedSessionKey) {
      handle.expectedSessionKey = options.expectedSessionKey;
    }
    const rawWarning = (res as { fallback_warning?: unknown }).fallback_warning;
    if (rawWarning) {
      handle.fallbackWarning = rawWarning as string | Record<string, unknown>;
      handle.extra = {
        ...(handle.extra ?? {}),
        fallback_warning: rawWarning,
      };
    }
    return handle;
  }

  async focus(
    handle: TerminalBackendHandle,
    _options?: TerminalBackendFocusOptions
  ): Promise<TerminalBackendFocusResult> {
    if (!handle.termId && !handle.itermSessionId) {
      return {
        ok: false,
        method: "iterm2",
        reason: "terminal_not_located",
        message: "终端未定位",
      };
    }
    try {
      // UNVERIFIED-ON-MAC: Core osascript iTerm2 session re-enumeration focus
      const res: TerminalFocusResult = await this.hubClient.terminalFocus({
        termId: handle.termId || undefined,
        backend: "iterm2",
        windowIdHint: handle.windowIdHint ?? undefined,
        itermSessionId: handle.itermSessionId ?? undefined,
        title: handle.title || undefined,
      });
      if (res.ok) {
        return {
          ok: true,
          method: res.method ?? "iterm2",
          title: typeof res.title === "string" ? res.title : handle.title || undefined,
        };
      }
      if (isAutomationPermissionDenied(res)) {
        return {
          ok: false,
          method: "iterm2",
          reason: "automation_permission_denied",
          message: formatAutomationPermissionDeniedMessage(res),
        };
      }
      const isNotLocated =
        res.reason === "terminal_not_located" ||
        res.error === "terminal_not_located" ||
        res.error === "terminal_not_found" ||
        res.reason === "session_not_found" ||
        (!res.reason && !res.error);
      if (isNotLocated) {
        return {
          ok: false,
          method: res.method ?? "iterm2",
          reason: "terminal_not_located",
          message: "终端未定位",
        };
      }
      return {
        ok: false,
        method: res.method ?? "iterm2",
        reason: res.reason ?? res.error ?? "focus_error",
        message: res.message || "终端未定位",
      };
    } catch (err) {
      if (isAutomationPermissionDenied(err)) {
        return {
          ok: false,
          method: "iterm2",
          reason: "automation_permission_denied",
          message: formatAutomationPermissionDeniedMessage(err),
        };
      }
      return {
        ok: false,
        method: "iterm2",
        reason: "focus_error",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async liveness(handle: TerminalBackendHandle): Promise<ProcessLivenessState> {
    try {
      const pid =
        handle.pid ?? handle.wrapperPid ?? handle.shellPid ?? undefined;
      const startedAtMs =
        handle.processStartedAt ??
        handle.wrapperStartedAtMs ??
        handle.shellPidStartedAtMs ??
        undefined;
      // UNVERIFIED-ON-MAC: Core Darwin libproc / BSD ps terminal process liveness check
      const res: TerminalLivenessResult = await this.hubClient.terminalLiveness({
        termId: handle.termId || undefined,
        backend: "iterm2",
        pid: pid ?? undefined,
        startedAtMs: startedAtMs ?? undefined,
      });
      if (!res.ok) {
        return "unknown";
      }
      return res.liveness;
    } catch {
      return "unknown";
    }
  }
}

export interface CreateTerminalBackendDeps extends VscodeTerminalBackendDeps {
  hubClient?: WtHubClientLike;
}

/**
 * Create a TerminalBackend implementation for the requested host kind.
 */
export function createTerminalBackend(
  host: TerminalBackendKind,
  deps: CreateTerminalBackendDeps = {}
): TerminalBackend {
  if (host === "windowsTerminal") {
    if (!deps.hubClient) {
      throw new Error("hubClient is required for windowsTerminal backend");
    }
    return new WindowsTerminalBackend(deps.hubClient);
  }
  if (host === "iterm2") {
    if (!deps.hubClient) {
      throw new Error("hubClient is required for iterm2 backend");
    }
    return new ITerm2TerminalBackend(deps.hubClient);
  }
  return new VscodeTerminalBackend({
    getTerminal: deps.getTerminal,
    getProcessStartTimeMs: deps.getProcessStartTimeMs,
  });
}
