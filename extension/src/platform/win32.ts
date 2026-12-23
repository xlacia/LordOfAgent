import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CliKind, TerminalBackendKind } from "../types";
import {
  applyCommandPrelude,
  CliLaunchCommandOptions,
  ExtensionPlatform,
  FocusOwnWindowOptions,
  IntegratedShellSpec,
  ToastInvocationSpec,
  validateNativeSessionId,
} from "./base";

export interface Win32TopWindowEntry {
  hwnd: number;
  pid: number;
  title: string;
}

export function selectMonitorWindowCandidate(
  windows: readonly Win32TopWindowEntry[],
  titleContains: string,
  workspaceName?: string
): Win32TopWindowEntry | null {
  const needle = String(titleContains ?? "").trim().toLowerCase();
  if (!needle) {
    return null;
  }
  const matches = windows.filter(
    (w) =>
      Number.isInteger(w.hwnd) &&
      w.hwnd > 0 &&
      typeof w.title === "string" &&
      w.title.toLowerCase().includes(needle)
  );
  if (matches.length === 0) {
    return null;
  }
  const wsNeedle = String(workspaceName ?? "").trim().toLowerCase();
  if (wsNeedle) {
    const exactWs = matches.find((w) => {
      const rest = w.title.toLowerCase().replace(needle, " ");
      return (
        rest.includes(` - ${wsNeedle} `) ||
        rest.includes(` - ${wsNeedle}-`) ||
        rest.endsWith(` - ${wsNeedle}`) ||
        rest.includes(wsNeedle)
      );
    });
    if (exactWs) {
      return exactWs;
    }
  }
  return matches[0];
}

export const WIN32_FOCUS_OWN_WINDOW_PY = [
  "import ctypes, json, os, sys, time",
  "from ctypes import wintypes",
  "TH32CS_SNAPPROCESS = 0x00000002",
  "INVALID_HANDLE = (1 << 64) - 1 if sys.maxsize > 2**32 else (1 << 32) - 1",
  "GW_OWNER = 4",
  "SW_RESTORE = 9",
  "SWP_NOSIZE = 0x0001",
  "SWP_NOMOVE = 0x0002",
  "CODE_EXES = {'code.exe', 'code - insiders.exe', 'code - exploration.exe', 'vscodium.exe'}",
  "class PE32W(ctypes.Structure):",
  "    _fields_ = [",
  "        ('dwSize', wintypes.DWORD), ('cntUsage', wintypes.DWORD),",
  "        ('th32ProcessID', wintypes.DWORD), ('th32DefaultHeapID', ctypes.c_size_t),",
  "        ('th32ModuleID', wintypes.DWORD), ('cntThreads', wintypes.DWORD),",
  "        ('th32ParentProcessID', wintypes.DWORD), ('pcPriClassBase', wintypes.LONG),",
  "        ('dwFlags', wintypes.DWORD), ('szExeFile', wintypes.WCHAR * 260),",
  "    ]",
  "k32 = ctypes.WinDLL('kernel32', use_last_error=True)",
  "k32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]",
  "k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE",
  "k32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PE32W)]",
  "k32.Process32FirstW.restype = wintypes.BOOL",
  "k32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PE32W)]",
  "k32.Process32NextW.restype = wintypes.BOOL",
  "k32.CloseHandle.argtypes = [wintypes.HANDLE]",
  "k32.CloseHandle.restype = wintypes.BOOL",
  "k32.GetCurrentThreadId.argtypes = []",
  "k32.GetCurrentThreadId.restype = wintypes.DWORD",
  "WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)",
  "u32 = ctypes.WinDLL('user32', use_last_error=True)",
  "u32.EnumWindows.argtypes = [WNDENUMPROC, wintypes.LPARAM]",
  "u32.EnumWindows.restype = wintypes.BOOL",
  "u32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]",
  "u32.GetWindowThreadProcessId.restype = wintypes.DWORD",
  "u32.IsWindow.argtypes = [wintypes.HWND]",
  "u32.IsWindow.restype = wintypes.BOOL",
  "u32.IsWindowVisible.argtypes = [wintypes.HWND]",
  "u32.IsWindowVisible.restype = wintypes.BOOL",
  "u32.IsIconic.argtypes = [wintypes.HWND]",
  "u32.IsIconic.restype = wintypes.BOOL",
  "u32.GetWindow.argtypes = [wintypes.HWND, wintypes.UINT]",
  "u32.GetWindow.restype = wintypes.HWND",
  "u32.GetWindowTextLengthW.argtypes = [wintypes.HWND]",
  "u32.GetWindowTextLengthW.restype = ctypes.c_int",
  "u32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]",
  "u32.GetWindowTextW.restype = ctypes.c_int",
  "u32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]",
  "u32.ShowWindow.restype = wintypes.BOOL",
  "u32.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.UINT]",
  "u32.SetWindowPos.restype = wintypes.BOOL",
  "u32.BringWindowToTop.argtypes = [wintypes.HWND]",
  "u32.BringWindowToTop.restype = wintypes.BOOL",
  "u32.SetForegroundWindow.argtypes = [wintypes.HWND]",
  "u32.SetForegroundWindow.restype = wintypes.BOOL",
  "u32.GetForegroundWindow.argtypes = []",
  "u32.GetForegroundWindow.restype = wintypes.HWND",
  "u32.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.BOOL]",
  "u32.AttachThreadInput.restype = wintypes.BOOL",
  "def snap_procs():",
  "    h = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)",
  "    if not h or h == INVALID_HANDLE: return {}",
  "    pmap = {}",
  "    try:",
  "        pe = PE32W(); pe.dwSize = ctypes.sizeof(PE32W)",
  "        ok = k32.Process32FirstW(h, ctypes.byref(pe))",
  "        while ok:",
  "            pmap[int(pe.th32ProcessID)] = (int(pe.th32ParentProcessID), str(pe.szExeFile).lower())",
  "            ok = k32.Process32NextW(h, ctypes.byref(pe))",
  "    finally:",
  "        k32.CloseHandle(h)",
  "    return pmap",
  "def find_code_root(start_pid):",
  "    pmap = snap_procs()",
  "    cur = start_pid; seen = set(); matched = None",
  "    while cur > 0 and cur not in seen and cur in pmap:",
  "        seen.add(cur); ppid, exe = pmap[cur]",
  "        if exe in CODE_EXES: matched = cur; break",
  "        if ppid <= 0 or ppid == cur: break",
  "        cur = ppid",
  "    if matched is None: return None",
  "    exe_target = pmap[matched][1]; cur = matched; seen = {cur}",
  "    while True:",
  "        ppid = pmap[cur][0]",
  "        if ppid <= 0 or ppid == cur or ppid in seen or ppid not in pmap: break",
  "        if pmap[ppid][1] != exe_target: break",
  "        seen.add(ppid); cur = ppid",
  "    return cur",
  "def find_target(root_pid, needle, ws_needle):",
  "    wins = []",
  "    def cb(hwnd, _lp):",
  "        if not hwnd: return True",
  "        wpid = wintypes.DWORD(0)",
  "        u32.GetWindowThreadProcessId(hwnd, ctypes.byref(wpid))",
  "        if int(wpid.value) != root_pid: return True",
  "        if not u32.IsWindowVisible(hwnd) or u32.GetWindow(hwnd, GW_OWNER): return True",
  "        ln = u32.GetWindowTextLengthW(hwnd)",
  "        if ln <= 0: return True",
  "        buf = ctypes.create_unicode_buffer(ln + 1)",
  "        if u32.GetWindowTextW(hwnd, buf, ln + 1) <= 0: return True",
  "        t = buf.value",
  "        if needle in t.lower(): wins.append((int(hwnd), t))",
  "        return True",
  "    ref = WNDENUMPROC(cb)",
  "    u32.EnumWindows(ref, 0)",
  "    if not wins: return None",
  "    if ws_needle:",
  "        for hw, t in wins:",
  "            rest = t.lower().replace(needle, ' ', 1)",
  "            if f' - {ws_needle} ' in rest or rest.endswith(f' - {ws_needle}') or ws_needle in rest:",
  "                return (hw, t)",
  "    return wins[0]",
  "start_pid = int(os.environ.get('LOA_FOCUS_PID') or os.getpid())",
  "needle = (os.environ.get('LOA_FOCUS_TITLE') or '').strip().lower()",
  "ws_needle = (os.environ.get('LOA_FOCUS_WORKSPACE') or '').strip().lower()",
  "if not needle:",
  "    print(json.dumps({'ok': False, 'reason': 'empty_title'})); sys.exit(0)",
  "root_pid = find_code_root(start_pid)",
  "if not root_pid:",
  "    print(json.dumps({'ok': False, 'reason': 'no_code_ancestor'})); sys.exit(0)",
  "found = None",
  "for attempt in range(4):",
  "    found = find_target(root_pid, needle, ws_needle)",
  "    if found is not None: break",
  "    if attempt < 3: time.sleep(0.06)",
  "if found is None:",
  "    print(json.dumps({'ok': False, 'reason': 'window_not_found', 'root_pid': root_pid})); sys.exit(0)",
  "hwnd_int, title = found",
  "hwnd = wintypes.HWND(hwnd_int)",
  "restored = False",
  "if u32.IsIconic(hwnd):",
  "    u32.ShowWindow(hwnd, SW_RESTORE)",
  "    restored = True",
  "u32.SetWindowPos(hwnd, wintypes.HWND(0), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE)",
  "u32.BringWindowToTop(hwnd)",
  "focused = bool(u32.SetForegroundWindow(hwnd))",
  "if not focused:",
  "    fg = u32.GetForegroundWindow()",
  "    if fg:",
  "        fg_pid = wintypes.DWORD(0)",
  "        fg_tid = int(u32.GetWindowThreadProcessId(fg, ctypes.byref(fg_pid)))",
  "        if int(fg_pid.value) == root_pid:",
  "            cur_tid = int(k32.GetCurrentThreadId())",
  "            tgt_tid = int(u32.GetWindowThreadProcessId(hwnd, None))",
  "            a_fg = bool(fg_tid and fg_tid != cur_tid and u32.AttachThreadInput(cur_tid, fg_tid, True))",
  "            a_tgt = bool(tgt_tid and tgt_tid != cur_tid and tgt_tid != fg_tid and u32.AttachThreadInput(cur_tid, tgt_tid, True))",
  "            try:",
  "                u32.SetWindowPos(hwnd, wintypes.HWND(0), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE)",
  "                u32.BringWindowToTop(hwnd)",
  "                focused = bool(u32.SetForegroundWindow(hwnd))",
  "            finally:",
  "                if a_tgt: u32.AttachThreadInput(cur_tid, tgt_tid, False)",
  "                if a_fg: u32.AttachThreadInput(cur_tid, fg_tid, False)",
  "print(json.dumps({'ok': True, 'hwnd': hwnd_int, 'root_pid': root_pid, 'focused': focused, 'restored': restored}))",
].join("\n");

export const WINDOWS_TOAST_PS_SCRIPT =
  "Add-Type -AssemblyName System.Windows.Forms; " +
  "$n = New-Object System.Windows.Forms.NotifyIcon; " +
  "$n.Icon = [System.Drawing.SystemIcons]::Information; " +
  "$n.Visible = $true; " +
  "$n.ShowBalloonTip(4000, [string]$env:LOA_TOAST_TITLE, [string]$env:LOA_TOAST_BODY, [System.Windows.Forms.ToolTipIcon]::Warning); " +
  "Start-Sleep -Milliseconds 500; $n.Dispose()";

function isExistingExecutableOrAlias(candidate: string): boolean {
  try {
    const stat = fs.lstatSync(candidate);
    return !stat.isDirectory();
  } catch {
    return false;
  }
}

export function win32QuoteShellArg(value: string): string {
  return (
    "'" +
    value.replace(/['\u2018\u2019\u201a\u201b]/g, (ch) => ch + ch) +
    "'"
  );
}

/**
 * Windows implementation of ExtensionPlatform.
 */

/**
 * Codex builds sandboxed shell environments from shell_environment_policy; with
 * inherit="core" or the elevated Windows sandbox, CLI_HUB_TERM_ID never reaches
 * hub commands the model runs (conversation read then cannot find the card).
 * Pin it per launch; a bare term_<hex> value is taken by codex as a string.
 */
export const WIN32_CODEX_TERM_ENV_OVERRIDE =
  '-c "shell_environment_policy.set.CLI_HUB_TERM_ID=$env:CLI_HUB_TERM_ID"';

export class Win32ExtensionPlatform implements ExtensionPlatform {
  readonly kind: NodeJS.Platform = "win32";

  defaultStateDir(): string {
    const localAppData = (process.env.LOCALAPPDATA ?? "").trim();
    if (localAppData) {
      return path.join(localAppData, "LordOfAgent", "state");
    }
    return path.join(os.homedir(), ".local", "share", "LordOfAgent", "state");
  }

  defaultRuntimeDir(): string {
    const localAppData = (process.env.LOCALAPPDATA ?? "").trim();
    if (localAppData) {
      return path.join(localAppData, "LordOfAgent", "runtime");
    }
    return path.join(os.homedir(), ".local", "share", "LordOfAgent", "runtime");
  }

  defaultConfigDir(): string {
    const localAppData = (process.env.LOCALAPPDATA ?? "").trim();
    if (localAppData) {
      return path.join(localAppData, "LordOfAgent", "config");
    }
    const home = os.homedir();
    if (process.platform === "win32" && home) {
      return path.join(home, "AppData", "Local", "LordOfAgent", "config");
    }
    return path.join(home, ".config", "LordOfAgent");
  }

  getProcessStartTimeMs(pid: number): Promise<number | null> {
    if (!Number.isInteger(pid) || pid <= 0 || process.platform !== "win32") {
      return Promise.resolve(null);
    }
    return new Promise<number | null>((resolve) => {
      execFile(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `[System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToUniversalTime().ToString('o')`,
        ],
        { windowsHide: true, timeout: 3000 },
        (err, stdout) => {
          if (err) {
            resolve(null);
            return;
          }
          const trimmed = (stdout ?? "").trim();
          if (!trimmed) {
            resolve(null);
            return;
          }
          const ms = Date.parse(trimmed);
          resolve(Number.isNaN(ms) ? null : ms);
        }
      );
    });
  }

  findExternalTerminalExe(host?: TerminalBackendKind): string | null {
    if (host !== undefined && host !== "windowsTerminal") {
      return null;
    }
    return this.findWindowsTerminalExe();
  }

  findWindowsTerminalExe(): string | null {
    const rawPath = process.env.PATH ?? process.env.Path ?? "";
    const candidates: string[] = [];
    for (const entry of rawPath.split(path.delimiter)) {
      const clean = entry.trim().replace(/^"(.*)"$/, "$1");
      if (clean) {
        candidates.push(path.join(clean, "wt.exe"));
      }
    }
    const localAppData = (process.env.LOCALAPPDATA ?? "").trim();
    if (localAppData) {
      candidates.push(
        path.join(localAppData, "Microsoft", "WindowsApps", "wt.exe")
      );
    }
    candidates.push(
      path.join(
        os.homedir(),
        "AppData",
        "Local",
        "Microsoft",
        "WindowsApps",
        "wt.exe"
      )
    );
    for (const candidate of candidates) {
      if (isExistingExecutableOrAlias(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  supportsExternalTerminal(host: TerminalBackendKind): boolean {
    return host === "vscode" || host === "windowsTerminal";
  }

  supportsBackgroundDelegation(): boolean {
    return true;
  }

  flashTaskbarAvailable(): boolean {
    return true;
  }

  buildIntegratedShellSpec(
    cmd: string,
    options?: { noExit?: boolean }
  ): IntegratedShellSpec {
    const shellArgs =
      options?.noExit === false
        ? [
            "-NoLogo",
            "-Command",
            `${cmd}; if ($LASTEXITCODE -ne $null -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`,
          ]
        : ["-NoLogo", "-NoExit", "-Command", cmd];
    return {
      shellPath: "powershell.exe",
      shellArgs,
    };
  }

  buildInteractiveShellSpec(): IntegratedShellSpec {
    return {
      shellPath: "powershell.exe",
      shellArgs: ["-NoLogo"],
    };
  }

  formatInteractiveShellCommand(
    cmd: string,
    options?: { noExit?: boolean }
  ): string {
    if (options?.noExit === false) {
      return `${cmd}; if ($LASTEXITCODE -ne $null -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; exit 0`;
    }
    return cmd;
  }

  quoteShellArg(value: string): string {
    return win32QuoteShellArg(value);
  }

  private formatPsCliExecutable(cli: CliKind, executable?: string | null): string {
    const clean = (executable ?? "").trim();
    if (!clean || clean.toLowerCase() === cli) {
      return cli;
    }
    return `& ${win32QuoteShellArg(clean)}`;
  }

  private shouldPreferPostPreludePath(
    prelude?: string,
    options?: CliLaunchCommandOptions
  ): boolean {
    const exeSrc = (options?.executableSource ?? "").trim().toLowerCase();
    const homeSrc = (options?.homeSource ?? "").trim().toLowerCase();
    if (exeSrc === "path" && homeSrc !== "explicit") {
      return true;
    }
    if (!(prelude && prelude.trim()) && !options?.hasPrelude) {
      return false;
    }
    return exeSrc === "profile_home" && homeSrc !== "explicit";
  }

  private formatPostPreludeOrFallback(
    cli: CliKind,
    argSuffix: string,
    executable?: string | null
  ): string {
    const fallbackExe = this.formatPsCliExecutable(cli, executable);
    const bareCmd = argSuffix ? `${cli} ${argSuffix}` : cli;
    const fallbackCmd = argSuffix ? `${fallbackExe} ${argSuffix}` : fallbackExe;
    if (fallbackCmd === bareCmd) {
      return bareCmd;
    }
    return `if (Get-Command ${cli} -ErrorAction SilentlyContinue) { ${bareCmd} } else { ${fallbackCmd} }`;
  }

  buildLaunchCommand(
    cli: CliKind,
    prelude?: string,
    options?: CliLaunchCommandOptions
  ): string {
    const argSuffix =
      cli === "codex"
        ? options?.codexNoDaemon !== false
          ? `${WIN32_CODEX_TERM_ENV_OVERRIDE} --no-daemon`
          : WIN32_CODEX_TERM_ENV_OVERRIDE
        : "";
    let baseCmd: string;
    if (this.shouldPreferPostPreludePath(prelude, options)) {
      baseCmd = this.formatPostPreludeOrFallback(
        cli,
        argSuffix,
        options?.executable
      );
    } else {
      const exe = this.formatPsCliExecutable(cli, options?.executable);
      baseCmd = argSuffix ? `${exe} ${argSuffix}` : exe;
    }
    return applyCommandPrelude(baseCmd, prelude);
  }

  buildResumeCommand(
    cli: CliKind,
    sessionId: string,
    prelude?: string,
    options?: CliLaunchCommandOptions
  ): string {
    validateNativeSessionId(sessionId);
    const codexFlag = options?.codexNoDaemon === false ? "" : "--no-daemon ";
    const argSuffix =
      cli === "codex"
        ? `${WIN32_CODEX_TERM_ENV_OVERRIDE} ${codexFlag}resume $env:CLI_HUB_REOPEN_ID`
        : cli === "agy"
        ? `--conversation $env:CLI_HUB_REOPEN_ID`
        : `--resume $env:CLI_HUB_REOPEN_ID`;
    let baseCmd: string;
    if (this.shouldPreferPostPreludePath(prelude, options)) {
      baseCmd = this.formatPostPreludeOrFallback(
        cli,
        argSuffix,
        options?.executable
      );
    } else {
      const exe = this.formatPsCliExecutable(cli, options?.executable);
      baseCmd = `${exe} ${argSuffix}`;
    }
    return applyCommandPrelude(baseCmd, prelude);
  }

  playApprovalSound(): void {
    if (process.platform !== "win32") {
      return;
    }
    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        "[System.Media.SystemSounds]::Exclamation.Play()",
      ],
      { windowsHide: true },
      () => undefined
    );
  }

  buildToastInvocation(title: string, body: string): ToastInvocationSpec {
    return {
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        WINDOWS_TOAST_PS_SCRIPT,
      ],
      envOverrides: {
        LOA_TOAST_TITLE: title,
        LOA_TOAST_BODY: body,
      },
    };
  }

  focusOwnWindowByTitle(options: FocusOwnWindowOptions): Promise<boolean> {
    if (process.platform !== "win32") {
      return Promise.resolve(false);
    }
    const titleContains = String(options.titleContains ?? "").trim();
    if (!titleContains) {
      return Promise.resolve(false);
    }
    const pythonExe = String(options.pythonPath ?? "").trim() || "python";
    const pid =
      Number.isInteger(options.pid) && (options.pid ?? 0) > 0
        ? options.pid!
        : process.pid;
    const workspaceName = String(options.workspaceName ?? "").trim();
    return new Promise<boolean>((resolve) => {
      execFile(
        pythonExe,
        ["-S", "-c", WIN32_FOCUS_OWN_WINDOW_PY],
        {
          windowsHide: true,
          timeout: 3000,
          env: {
            ...process.env,
            PYTHONUTF8: "1",
            LOA_FOCUS_PID: String(pid),
            LOA_FOCUS_TITLE: titleContains,
            LOA_FOCUS_WORKSPACE: workspaceName,
          },
        },
        (err, stdout) => {
          if (err) {
            resolve(false);
            return;
          }
          try {
            const parsed = JSON.parse(String(stdout ?? "").trim()) as {
              ok?: boolean;
            };
            resolve(Boolean(parsed && parsed.ok));
          } catch {
            resolve(false);
          }
        }
      );
    });
  }
}
