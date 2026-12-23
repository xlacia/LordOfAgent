import * as os from "os";
import * as path from "path";
import { CliKind, TerminalBackendKind } from "../types";
import {
  applyCommandPrelude,
  baseCliLaunchCommand,
  CliLaunchCommandOptions,
  CodexHelpRunner,
  ExtensionPlatform,
  FocusOwnWindowOptions,
  IntegratedShellSpec,
  probeCodexNoDaemonSupport,
  resetCodexNoDaemonProbeCacheForTests,
  ToastInvocationSpec,
  validateNativeSessionId,
} from "./base";
import {
  DarwinExecFileFn,
  DarwinExecResult,
  DarwinExtensionPlatform,
  DarwinExtensionPlatformDeps,
  darwinQuoteShellArg,
  escapeAppleScriptString,
  parseDarwinPsLstartMs,
} from "./darwin";
import {
  selectMonitorWindowCandidate,
  WIN32_FOCUS_OWN_WINDOW_PY,
  Win32ExtensionPlatform,
  Win32TopWindowEntry,
  WINDOWS_TOAST_PS_SCRIPT,
  win32QuoteShellArg,
} from "./win32";

export {
  applyCommandPrelude,
  baseCliLaunchCommand,
  CliLaunchCommandOptions,
  CodexHelpRunner,
  DarwinExecFileFn,
  DarwinExecResult,
  DarwinExtensionPlatform,
  DarwinExtensionPlatformDeps,
  darwinQuoteShellArg,
  escapeAppleScriptString,
  ExtensionPlatform,
  FocusOwnWindowOptions,
  IntegratedShellSpec,
  parseDarwinPsLstartMs,
  probeCodexNoDaemonSupport,
  resetCodexNoDaemonProbeCacheForTests,
  selectMonitorWindowCandidate,
  ToastInvocationSpec,
  validateNativeSessionId,
  WIN32_FOCUS_OWN_WINDOW_PY,
  Win32ExtensionPlatform,
  Win32TopWindowEntry,
  WINDOWS_TOAST_PS_SCRIPT,
  win32QuoteShellArg,
};

class FallbackExtensionPlatform implements ExtensionPlatform {
  constructor(readonly kind: NodeJS.Platform) {}

  defaultStateDir(): string {
    return path.join(os.homedir(), ".local", "share", "LordOfAgent", "state");
  }

  defaultRuntimeDir(): string {
    return path.join(os.homedir(), ".local", "share", "LordOfAgent", "runtime");
  }

  defaultConfigDir(): string {
    return path.join(os.homedir(), ".config", "LordOfAgent");
  }

  getProcessStartTimeMs(_pid: number): Promise<number | null> {
    return Promise.resolve(null);
  }

  findExternalTerminalExe(_host?: TerminalBackendKind): string | null {
    return null;
  }

  findWindowsTerminalExe(): string | null {
    return null;
  }

  supportsExternalTerminal(host: TerminalBackendKind): boolean {
    return host === "vscode";
  }

  supportsBackgroundDelegation(): boolean {
    return false;
  }

  flashTaskbarAvailable(): boolean {
    return false;
  }

  buildIntegratedShellSpec(
    cmd: string,
    _options?: { noExit?: boolean }
  ): IntegratedShellSpec {
    return {
      shellPath: process.env.SHELL || "/bin/sh",
      shellArgs: ["-lc", cmd],
    };
  }

  quoteShellArg(value: string): string {
    return darwinQuoteShellArg(value);
  }

  buildLaunchCommand(
    cli: CliKind,
    prelude?: string,
    options?: CliLaunchCommandOptions
  ): string {
    return applyCommandPrelude(baseCliLaunchCommand(cli, options), prelude);
  }

  buildResumeCommand(
    cli: CliKind,
    sessionId: string,
    prelude?: string,
    options?: CliLaunchCommandOptions
  ): string {
    validateNativeSessionId(sessionId);
    const codexFlag = options?.codexNoDaemon === false ? "" : " --no-daemon";
    const baseCmd =
      cli === "codex"
        ? `codex${codexFlag} resume "$CLI_HUB_REOPEN_ID"`
        : cli === "agy"
        ? 'agy --conversation "$CLI_HUB_REOPEN_ID"'
        : 'claude --resume "$CLI_HUB_REOPEN_ID"';
    return applyCommandPrelude(baseCmd, prelude);
  }

  playApprovalSound(): void {
    // No-op on unsupported platforms.
  }

  buildToastInvocation(title: string, body: string): ToastInvocationSpec {
    return {
      command: "",
      args: [],
      envOverrides: {
        LOA_TOAST_TITLE: title,
        LOA_TOAST_BODY: body,
      },
    };
  }
}

const win32Platform = new Win32ExtensionPlatform();
const darwinPlatform = new DarwinExtensionPlatform();
let platformOverrideInstance: ExtensionPlatform | null = null;

/**
 * Inject or clear a test platform override (for testing darwin rules on Windows).
 */
export function setExtensionPlatformOverride(
  platform: ExtensionPlatform | null
): void {
  platformOverrideInstance = platform;
}

export function getExtensionPlatformOverrideForTests(): ExtensionPlatform | null {
  return platformOverrideInstance;
}

export function getExtensionPlatform(
  platformOverride?: NodeJS.Platform
): ExtensionPlatform {
  if (
    platformOverrideInstance !== null &&
    (platformOverride === undefined ||
      platformOverride === platformOverrideInstance.kind)
  ) {
    return platformOverrideInstance;
  }
  const effectiveKind = platformOverride ?? process.platform;
  if (effectiveKind === "win32") {
    return win32Platform;
  }
  if (effectiveKind === "darwin") {
    return darwinPlatform;
  }
  return new FallbackExtensionPlatform(effectiveKind);
}
