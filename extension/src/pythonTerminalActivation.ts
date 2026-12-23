import * as vscode from "vscode";
import {
  ExtensionPlatform,
  getExtensionPlatform,
  IntegratedShellSpec,
} from "./platform";

export const PYTHON_EXTENSION_ID = "ms-python.python";
export const PYTHON_ENVS_EXTENSION_ID = "ms-python.vscode-python-envs";

export interface PythonActivationBarrierOptions {
  cwd?: string;
  isCancelled?: () => boolean;
  /** Quiet duration after observed shell execution ends (must exceed ms-python's 500 ms inter-command sleep). */
  postExecQuietMs?: number;
  /** Fallback quiet wait when shell integration does not emit execution events (exceeds ms-python's 2-command ~1.15 s sequence). */
  fallbackQuietMs?: number;
  /** Hard upper bound so CLI launch can never hang. */
  maxWaitMs?: number;
  /** Bounded wait for ms-python exports.ready when active. */
  extensionReadyTimeoutMs?: number;
}

export interface PythonActivationBarrier {
  waitAndSend(cmd: string): Promise<boolean>;
  dispose(): void;
}

interface PythonExtensionExportsLike {
  ready?: Promise<unknown>;
}

/**
 * Determine whether an installed Python extension may auto-send activation commands (`sendText`)
 * into a newly created VS Code integrated terminal.
 *
 * Confirmed in real VS Code 1.151.1 + ms-python.python 2026.14.0 (`out/client/extension.js`):
 * - `TerminalAutoActivation.activateTerminal` returns early immediately when
 *   `terminal.creationOptions.hideFromUser` is `true`, never typing `Scripts/activate` or
 *   `conda activate` and eliminating the flashing conda console window.
 * - Calling `terminal.show(false)` right after `createTerminal({ hideFromUser: true, ... })`
 *   surfaces the terminal normally in the panel, editor area (`location.viewColumn`), or
 *   floating card window while launching the CLI cleanly via `shellArgs` (`-NoExit -Command`).
 * - We only defer CLI launch via the barrier when `hideFromUser` is explicitly `false`, or when
 *   the separate `ms-python.vscode-python-envs` extension is installed with `commandPrompt` mode.
 */
export function shouldDeferCliLaunchForPythonActivation(
  cwd?: string,
  options?: { hideFromUser?: boolean }
): boolean {
  const extensionsApi = vscode.extensions;
  if (!extensionsApi || typeof extensionsApi.getExtension !== "function") {
    return false;
  }
  const pyExt = extensionsApi.getExtension(PYTHON_EXTENSION_ID);
  const pyEnvsExt = extensionsApi.getExtension(PYTHON_ENVS_EXTENSION_ID);
  if (!pyExt && !pyEnvsExt) {
    return false;
  }

  const resource = cwd ? vscode.Uri.file(cwd) : undefined;
  const workspaceApi = vscode.workspace;
  if (pyEnvsExt && workspaceApi && typeof workspaceApi.getConfiguration === "function") {
    try {
      const envsCfg = workspaceApi.getConfiguration("python-envs", resource);
      const actType = envsCfg.get<string>("terminal.autoActivationType", "commandPrompt");
      if (actType === "commandPrompt") {
        return true;
      }
    } catch {
      return true;
    }
  }

  // With hideFromUser: true, ms-python.python skips auto-activation completely.
  if (options?.hideFromUser) {
    return false;
  }

  if (pyExt) {
    if (!workspaceApi || typeof workspaceApi.getConfiguration !== "function") {
      return true;
    }
    try {
      const pyCfg = workspaceApi.getConfiguration("python", resource);
      const activateEnv = pyCfg.get<boolean>("terminal.activateEnvironment", true);
      if (activateEnv !== false) {
        return true;
      }
    } catch {
      return true;
    }
  }

  return false;
}

/**
 * Build the shell spec for launching a CLI in a VS Code integrated terminal.
 * By default (`hideFromUser: true`), creates the terminal hidden from ms-python auto-activation,
 * launches the CLI directly via `shellArgs` (`-NoLogo -NoExit -Command <prelude>; <cli>`), and
 * the caller calls `terminal.show(false)` right away so zero activation lines are typed.
 */
export function resolveIntegratedTerminalLaunchPlan(
  cliCmd: string,
  options?: {
    noExit?: boolean;
    cwd?: string;
    platform?: ExtensionPlatform;
    hideFromUser?: boolean;
  }
): {
  shellSpec: IntegratedShellSpec;
  deferredCommand: string | null;
  hideFromUser: boolean;
} {
  const platform = options?.platform ?? getExtensionPlatform();
  const hideFromUser = options?.hideFromUser !== false;
  if (
    shouldDeferCliLaunchForPythonActivation(options?.cwd, { hideFromUser }) &&
    typeof platform.buildInteractiveShellSpec === "function" &&
    typeof platform.formatInteractiveShellCommand === "function"
  ) {
    return {
      shellSpec: platform.buildInteractiveShellSpec(),
      deferredCommand: platform.formatInteractiveShellCommand(cliCmd, {
        noExit: options?.noExit,
      }),
      hideFromUser,
    };
  }
  return {
    shellSpec: platform.buildIntegratedShellSpec(cliCmd, {
      noExit: options?.noExit,
    }),
    deferredCommand: null,
    hideFromUser,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/**
 * Attach shell-execution listeners synchronously at terminal creation time so no
 * ms-python activation commands are missed, then send `cmd` only after activation
 * commands have been queued/consumed by the interactive shell.
 */
export function createPythonActivationBarrier(
  term: vscode.Terminal,
  options?: PythonActivationBarrierOptions
): PythonActivationBarrier {
  const postExecQuietMs = options?.postExecQuietMs ?? 850;
  const fallbackQuietMs = options?.fallbackQuietMs ?? 1800;
  const maxWaitMs = options?.maxWaitMs ?? 5500;
  const readyTimeoutMs = options?.extensionReadyTimeoutMs ?? 4000;

  let activeExecutions = 0;
  let sawExecution = false;
  let lastActivityMs = Date.now();
  let disposed = false;
  let notifyChange: (() => void) | null = null;
  const disposables: vscode.Disposable[] = [];

  const winAny = vscode.window as unknown as {
    onDidStartTerminalShellExecution?: (
      cb: (e: { terminal: vscode.Terminal }) => void
    ) => vscode.Disposable;
    onDidEndTerminalShellExecution?: (
      cb: (e: { terminal: vscode.Terminal }) => void
    ) => vscode.Disposable;
    onDidCloseTerminal?: (cb: (t: vscode.Terminal) => void) => vscode.Disposable;
  };

  if (typeof winAny.onDidStartTerminalShellExecution === "function") {
    disposables.push(
      winAny.onDidStartTerminalShellExecution((ev) => {
        if (ev.terminal !== term) {
          return;
        }
        sawExecution = true;
        activeExecutions += 1;
        lastActivityMs = Date.now();
        notifyChange?.();
      })
    );
  }
  if (typeof winAny.onDidEndTerminalShellExecution === "function") {
    disposables.push(
      winAny.onDidEndTerminalShellExecution((ev) => {
        if (ev.terminal !== term) {
          return;
        }
        sawExecution = true;
        activeExecutions = Math.max(0, activeExecutions - 1);
        lastActivityMs = Date.now();
        notifyChange?.();
      })
    );
  }
  if (typeof winAny.onDidCloseTerminal === "function") {
    disposables.push(
      winAny.onDidCloseTerminal((closed) => {
        if (closed === term) {
          notifyChange?.();
        }
      })
    );
  }

  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    notifyChange = null;
    for (const d of disposables.splice(0, disposables.length)) {
      try {
        d.dispose();
      } catch {
        // Ignore teardown errors.
      }
    }
  };

  const isAborted = (): boolean =>
    disposed ||
    term.exitStatus !== undefined ||
    Boolean(options?.isCancelled && options.isCancelled());

  const waitAndSend = async (cmd: string): Promise<boolean> => {
    const startMs = Date.now();
    try {
      // 1. Wait until the interactive shell process has actually spawned.
      await Promise.race([
        Promise.resolve(term.processId).catch(() => undefined),
        sleep(Math.min(5000, maxWaitMs)),
      ]);
      if (isAborted()) {
        return false;
      }

      // 2. If ms-python is already active, wait for its official `ready` promise (bounded).
      const pyExt = vscode.extensions?.getExtension<PythonExtensionExportsLike>(
        PYTHON_EXTENSION_ID
      );
      if (pyExt?.isActive && pyExt.exports?.ready) {
        const remReady = Math.max(0, Math.min(readyTimeoutMs, maxWaitMs - (Date.now() - startMs)));
        if (remReady > 0) {
          await Promise.race([
            Promise.resolve(pyExt.exports.ready).catch(() => undefined),
            sleep(remReady),
          ]);
        }
      }
      if (isAborted()) {
        return false;
      }

      // 3. Wait for activation commands to finish or quiet window to elapse.
      const barrierStartMs = Date.now();
      const hardDeadlineMs = startMs + maxWaitMs;
      while (!isAborted()) {
        const now = Date.now();
        if (now >= hardDeadlineMs) {
          break;
        }
        let targetMs: number;
        if (sawExecution) {
          if (activeExecutions > 0) {
            targetMs = hardDeadlineMs;
          } else {
            targetMs = Math.min(hardDeadlineMs, lastActivityMs + postExecQuietMs);
          }
        } else {
          targetMs = Math.min(hardDeadlineMs, barrierStartMs + fallbackQuietMs);
        }
        const waitMs = targetMs - now;
        if (waitMs <= 0) {
          break;
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            notifyChange = null;
            resolve();
          }, waitMs);
          notifyChange = () => {
            clearTimeout(timer);
            notifyChange = null;
            resolve();
          };
        });
      }

      if (isAborted()) {
        return false;
      }
      term.sendText(cmd, true);
      return true;
    } finally {
      dispose();
    }
  };

  return { waitAndSend, dispose };
}
