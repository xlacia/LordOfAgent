import { execFile } from "child_process";
import { CliKind, TerminalBackendKind } from "../types";

export interface IntegratedShellSpec {
  shellPath: string;
  shellArgs: string[];
}

export interface ToastInvocationSpec {
  command: string;
  args: string[];
  envOverrides: Record<string, string>;
}

export interface FocusOwnWindowOptions {
  titleContains: string;
  workspaceName?: string;
  pythonPath?: string;
  pid?: number;
}

export interface CliLaunchCommandOptions {
  executable?: string | null;
  executableSource?: string | null;
  homeSource?: string | null;
  hasPrelude?: boolean;
  codexNoDaemon?: boolean;
}

export type CodexHelpRunner = (
  exe: string,
  args: string[]
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

const codexNoDaemonSupportCache = new Map<string, boolean>();

export function clearCodexNoDaemonProbeCache(): void {
  codexNoDaemonSupportCache.clear();
}

export function resetCodexNoDaemonProbeCacheForTests(): void {
  codexNoDaemonSupportCache.clear();
}

function defaultRunCodexHelp(
  exe: string,
  args: string[]
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const lower = exe.toLowerCase();
    const isWinBatch =
      process.platform === "win32" &&
      (lower.endsWith(".cmd") || lower.endsWith(".bat"));
    const cmd = isWinBatch ? "cmd.exe" : exe;
    const cmdArgs = isWinBatch
      ? ["/d", "/s", "/c", `""${exe}" ${args.join(" ")}"`]
      : args;
    execFile(
      cmd,
      cmdArgs,
      {
        windowsHide: true,
        timeout: 4000,
        ...(isWinBatch ? { windowsVerbatimArguments: true } : {}),
      },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as NodeJS.ErrnoException).code === "number"
            ? Number((err as NodeJS.ErrnoException).code)
            : err
            ? 1
            : 0;
        resolve({
          exitCode: code,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      }
    );
  });
}

/**
 * Probe once per Codex executable path whether `--no-daemon` is supported.
 * Falls back to omitting `--no-daemon` when help text does not list the flag.
 */
export async function probeCodexNoDaemonSupport(
  codexExe: string,
  runner?: CodexHelpRunner
): Promise<boolean> {
  const key = (codexExe || "codex").trim();
  if (!key) {
    return true;
  }
  const cached = codexNoDaemonSupportCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const execFn = runner ?? defaultRunCodexHelp;
  try {
    const res = await execFn(key, ["--help"]);
    const combined = `${res.stdout}\n${res.stderr}`;
    if (/\B--no-daemon\b/.test(combined)) {
      codexNoDaemonSupportCache.set(key, true);
      return true;
    }
    if (combined.trim().length > 0 && res.exitCode === 0) {
      codexNoDaemonSupportCache.set(key, false);
      return false;
    }
    if (
      /\b(?:usage|options)\s*:/i.test(combined) &&
      !/is not recognized as an internal or external command/i.test(combined)
    ) {
      codexNoDaemonSupportCache.set(key, false);
      return false;
    }
  } catch {
    // Do not poison cache on transient spawn failure.
  }
  return true;
}

const NATIVE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/**
 * Validate a native CLI session/conversation ID before placing it into CLI_HUB_REOPEN_ID.
 * Rejects leading dashes, whitespace, quotes, control chars, shell metacharacters, and >128 chars.
 */
export function validateNativeSessionId(sessionId: string): string {
  if (typeof sessionId !== "string") {
    throw new Error("invalid_session_id");
  }
  const trimmed = sessionId.trim();
  if (
    !trimmed ||
    trimmed !== sessionId ||
    trimmed.length > 128 ||
    !NATIVE_SESSION_ID_RE.test(trimmed)
  ) {
    throw new Error(`invalid_session_id: ${JSON.stringify(sessionId)}`);
  }
  return trimmed;
}

/** Return the base interactive CLI launch command before any prelude is applied. */
export function baseCliLaunchCommand(
  cli: CliKind,
  options?: CliLaunchCommandOptions
): string {
  if (cli === "codex") {
    return options?.codexNoDaemon === false ? "codex" : "codex --no-daemon";
  }
  if (cli === "agy") {
    return "agy";
  }
  return "claude";
}

/** Prefix a CLI command with an optional shell prelude snippet. */
export function applyCommandPrelude(cmd: string, prelude?: string): string {
  const cleanPrelude = (prelude ?? "").trim();
  return cleanPrelude ? `${cleanPrelude}; ${cmd}` : cmd;
}

/**
 * OS-specific seam for the VS Code extension host.
 */
export interface ExtensionPlatform {
  readonly kind: NodeJS.Platform;
  defaultStateDir(): string;
  defaultRuntimeDir(): string;
  defaultConfigDir(): string;
  getProcessStartTimeMs(pid: number): Promise<number | null>;
  findExternalTerminalExe(host?: TerminalBackendKind): string | null;
  findWindowsTerminalExe(): string | null;
  supportsExternalTerminal(host: TerminalBackendKind): boolean;
  supportsBackgroundDelegation(): boolean;
  copyToClipboard?(text: string): Promise<boolean>;
  flashTaskbarAvailable(): boolean;
  buildIntegratedShellSpec(
    cmd: string,
    options?: { noExit?: boolean }
  ): IntegratedShellSpec;
  buildInteractiveShellSpec?(): IntegratedShellSpec;
  formatInteractiveShellCommand?(
    cmd: string,
    options?: { noExit?: boolean }
  ): string;
  quoteShellArg(value: string): string;
  buildLaunchCommand(
    cli: CliKind,
    prelude?: string,
    options?: CliLaunchCommandOptions
  ): string;
  buildResumeCommand(
    cli: CliKind,
    sessionId: string,
    prelude?: string,
    options?: CliLaunchCommandOptions
  ): string;
  playApprovalSound(): void;
  buildToastInvocation(title: string, body: string): ToastInvocationSpec;
  focusOwnWindowByTitle?(options: FocusOwnWindowOptions): Promise<boolean>;
}
