import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CliKind, TerminalBackendKind } from "../types";
import {
  applyCommandPrelude,
  CliLaunchCommandOptions,
  ExtensionPlatform,
  IntegratedShellSpec,
  ToastInvocationSpec,
  validateNativeSessionId,
} from "./base";

export interface DarwinExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type DarwinExecFileFn = (
  cmd: string,
  args: string[],
  opts?: { input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }
) => Promise<DarwinExecResult>;

export interface DarwinExtensionPlatformDeps {
  homeDir?: string;
  fsExists?: (p: string) => boolean;
  execFile?: DarwinExecFileFn;
  env?: NodeJS.ProcessEnv;
  shellPath?: string;
}

const MONTH_INDEX: Record<string, number> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

/**
 * Quote an argument safely for POSIX shells using single-quote wrapping.
 */
export function darwinQuoteShellArg(value: string): string {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

/**
 * Escape a string as an AppleScript double-quoted string literal.
 */
export function escapeAppleScriptString(value: string): string {
  const raw = String(value).replace(/\0/g, "");
  const escaped = raw
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t");
  return `"${escaped}"`;
}

/**
 * Parse BSD `ps -p <pid> -o lstart=` output (under LC_ALL=C) into epoch milliseconds.
 */
export function parseDarwinPsLstartMs(raw: string): number | null {
  const firstLine = String(raw ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return null;
  }
  const match =
    /^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(
      firstLine
    );
  if (match) {
    const month = MONTH_INDEX[match[1]];
    const day = Number(match[2]);
    const hour = Number(match[3]);
    const minute = Number(match[4]);
    const second = Number(match[5]);
    const year = Number(match[6]);
    const dt = new Date(year, month, day, hour, minute, second, 0);
    if (
      dt.getFullYear() === year &&
      dt.getMonth() === month &&
      dt.getDate() === day &&
      dt.getHours() === hour &&
      dt.getMinutes() === minute &&
      dt.getSeconds() === second
    ) {
      return dt.getTime();
    }
    return null;
  }
  const parsed = Date.parse(firstLine);
  return Number.isNaN(parsed) ? null : parsed;
}

// UNVERIFIED-ON-MAC: child_process spawn wrapper for macOS CLI tools (ps, pbcopy)
function defaultDarwinExecFile(
  cmd: string,
  args: string[],
  opts?: { input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }
): Promise<DarwinExecResult> {
  return new Promise<DarwinExecResult>((resolve) => {
    const child = spawn(cmd, args, {
      env: opts?.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (exitCode: number): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      resolve({ stdout, stderr, exitCode });
    };

    if (typeof opts?.timeoutMs === "number" && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore kill errors on already-exited processes.
        }
        finish(124);
      }, opts.timeoutMs);
    }

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.on("error", (err) => {
      stderr = stderr ? `${stderr}\n${err.message}` : err.message;
      finish(127);
    });
    child.on("close", (code) => {
      finish(typeof code === "number" ? code : 1);
    });

    if (child.stdin) {
      child.stdin.on("error", () => undefined);
      if (opts?.input !== undefined) {
        child.stdin.end(opts.input, "utf8");
      } else {
        child.stdin.end();
      }
    }
  });
}

/**
 * macOS (darwin) implementation of ExtensionPlatform with injectable test seams.
 */

/** See WIN32_CODEX_TERM_ENV_OVERRIDE: pins CLI_HUB_TERM_ID into codex sandboxed shells. */
export const POSIX_CODEX_TERM_ENV_OVERRIDE =
  '-c "shell_environment_policy.set.CLI_HUB_TERM_ID=$CLI_HUB_TERM_ID"';

export class DarwinExtensionPlatform implements ExtensionPlatform {
  readonly kind: NodeJS.Platform = "darwin";
  private readonly homeDir: string;
  private readonly fsExistsFn: (p: string) => boolean;
  private readonly execFileFn: DarwinExecFileFn;
  private readonly hasCustomExecFile: boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly shellPathOverride?: string;

  constructor(deps: DarwinExtensionPlatformDeps = {}) {
    this.env = deps.env ?? process.env;
    const rawHome = (deps.homeDir ?? this.env.HOME ?? os.homedir()).trim();
    this.homeDir = rawHome || "/";
    this.fsExistsFn =
      deps.fsExists ??
      ((p: string) => {
        if (process.platform !== "darwin") {
          return false;
        }
        try {
          return fs.existsSync(p);
        } catch {
          return false;
        }
      });
    this.hasCustomExecFile = typeof deps.execFile === "function";
    this.execFileFn = deps.execFile ?? defaultDarwinExecFile;
    this.shellPathOverride = deps.shellPath;
  }

  private appSupportBase(): string {
    return path.posix.join(
      this.homeDir,
      "Library",
      "Application Support",
      "LordOfAgent"
    );
  }

  defaultStateDir(): string {
    return path.posix.join(this.appSupportBase(), "state");
  }

  defaultRuntimeDir(): string {
    return path.posix.join(this.appSupportBase(), "runtime");
  }

  defaultConfigDir(): string {
    return path.posix.join(this.appSupportBase(), "config");
  }

  async getProcessStartTimeMs(pid: number): Promise<number | null> {
    if (!Number.isInteger(pid) || pid <= 0) {
      return null;
    }
    if (process.platform !== "darwin" && !this.hasCustomExecFile) {
      return null;
    }
    try {
      // UNVERIFIED-ON-MAC: BSD ps -p <pid> -o lstart= output parsing under LC_ALL=C on macOS
      const res = await this.execFileFn(
        "ps",
        ["-p", String(pid), "-o", "lstart="],
        {
          timeoutMs: 3000,
          env: {
            ...this.env,
            LC_ALL: "C",
          },
        }
      );
      if (res.exitCode !== 0) {
        return null;
      }
      return parseDarwinPsLstartMs(res.stdout);
    } catch {
      return null;
    }
  }

  findExternalTerminalExe(host?: TerminalBackendKind): string | null {
    if (host !== undefined && host !== "iterm2") {
      return null;
    }
    // UNVERIFIED-ON-MAC: /Applications/iTerm.app and ~/Applications/iTerm.app bundle lookup on macOS
    const candidates = [
      "/Applications/iTerm.app",
      path.posix.join(this.homeDir, "Applications", "iTerm.app"),
    ];
    for (const candidate of candidates) {
      if (this.fsExistsFn(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  findWindowsTerminalExe(): string | null {
    return null;
  }

  supportsExternalTerminal(host: TerminalBackendKind): boolean {
    return host === "vscode" || host === "iterm2";
  }

  supportsBackgroundDelegation(): boolean {
    return false;
  }

  async copyToClipboard(text: string): Promise<boolean> {
    if (process.platform !== "darwin" && !this.hasCustomExecFile) {
      return false;
    }
    try {
      // UNVERIFIED-ON-MAC: pbcopy UTF-8 stdin clipboard write on macOS
      const res = await this.execFileFn("pbcopy", [], {
        input: String(text),
        timeoutMs: 5000,
        env: this.env,
      });
      return res.exitCode === 0;
    } catch {
      return false;
    }
  }

  flashTaskbarAvailable(): boolean {
    // UNVERIFIED-ON-MAC: macOS lacks per-window taskbar flashing; Dock bounce is unavailable from extension
    return false;
  }

  buildIntegratedShellSpec(
    cmd: string,
    _options?: { noExit?: boolean }
  ): IntegratedShellSpec {
    // UNVERIFIED-ON-MAC: POSIX login shell (-lc) execution in VS Code macOS integrated terminal
    const shellPath =
      (this.shellPathOverride ?? this.env.SHELL ?? "").trim() || "/bin/zsh";
    return {
      shellPath,
      shellArgs: ["-lc", cmd],
    };
  }

  buildInteractiveShellSpec(): IntegratedShellSpec {
    const shellPath =
      (this.shellPathOverride ?? this.env.SHELL ?? "").trim() || "/bin/zsh";
    return {
      shellPath,
      shellArgs: ["-l"],
    };
  }

  formatInteractiveShellCommand(
    cmd: string,
    options?: { noExit?: boolean }
  ): string {
    if (options?.noExit === false) {
      return `${cmd}; exit $?`;
    }
    return cmd;
  }

  quoteShellArg(value: string): string {
    return darwinQuoteShellArg(value);
  }

  private formatPosixCliExecutable(
    cli: CliKind,
    executable?: string | null
  ): string {
    const clean = (executable ?? "").trim();
    if (!clean || clean === cli) {
      return cli;
    }
    return darwinQuoteShellArg(clean);
  }

  buildLaunchCommand(
    cli: CliKind,
    prelude?: string,
    options?: CliLaunchCommandOptions
  ): string {
    // UNVERIFIED-ON-MAC: POSIX interactive CLI launch command formatting on macOS
    const exe = this.formatPosixCliExecutable(cli, options?.executable);
    const baseCmd =
      cli === "codex"
        ? options?.codexNoDaemon === false
          ? `${exe} ${POSIX_CODEX_TERM_ENV_OVERRIDE}`
          : `${exe} ${POSIX_CODEX_TERM_ENV_OVERRIDE} --no-daemon`
        : exe;
    return applyCommandPrelude(baseCmd, prelude);
  }

  buildResumeCommand(
    cli: CliKind,
    sessionId: string,
    prelude?: string,
    options?: CliLaunchCommandOptions
  ): string {
    validateNativeSessionId(sessionId);
    // UNVERIFIED-ON-MAC: POSIX interactive CLI resume command using $CLI_HUB_REOPEN_ID on macOS
    const exe = this.formatPosixCliExecutable(cli, options?.executable);
    const codexFlag = options?.codexNoDaemon === false ? "" : " --no-daemon";
    const baseCmd =
      cli === "codex"
        ? `${exe} ${POSIX_CODEX_TERM_ENV_OVERRIDE}${codexFlag} resume "$CLI_HUB_REOPEN_ID"`
        : cli === "agy"
        ? `${exe} --conversation "$CLI_HUB_REOPEN_ID"`
        : `${exe} --resume "$CLI_HUB_REOPEN_ID"`;
    return applyCommandPrelude(baseCmd, prelude);
  }

  playApprovalSound(): void {
    // Approval sound playback is not implemented on macOS.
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
