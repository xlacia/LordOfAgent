"""Windows platform backend implementation using lazy stdlib ctypes/subprocess."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path
import re
import sys
from typing import Any, Callable, Mapping, Sequence
import uuid

from .base import (
    DEFAULT_MONITOR_TITLE,
    PROCESS_ALIVE,
    PROCESS_EXITED,
    PROCESS_UNKNOWN,
    WT_EXE_NAMES,
    PlatformBackend,
    select_windows_to_flash_common,
    select_wt_windows_to_flash_common,
)

TH32CS_SNAPPROCESS = 0x00000002
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
INVALID_HANDLE_VALUE = (1 << 64) - 1 if sys.maxsize > 2**32 else (1 << 32) - 1

ERROR_ACCESS_DENIED = 5
ERROR_INVALID_PARAMETER = 87

FLASHW_STOP = 0x00000000
FLASHW_CAPTION = 0x00000001
FLASHW_TRAY = 0x00000002
FLASHW_ALL = 0x00000003
FLASHW_TIMER = 0x00000004
FLASHW_TIMERNOFG = 0x0000000C
GW_OWNER = 4
SW_RESTORE = 9

_CLI_PROCESS_NAMES = {
    "claude": ("claude.exe",),
    "codex": ("codex.exe",),
    "agy": ("agy.exe",),
}
_PS_SINGLE_QUOTES = ("'", "\u2018", "\u2019", "\u201a", "\u201b")
_PORTABLE_ARG = re.compile(r"^[A-Za-z0-9_.:/\\-]+$")

_FOLDERID_LOCAL_APP_DATA = "{F1B32785-6FBA-4FCF-9D55-7B8E7F157091}"
_FOLDERID_ROAMING_APP_DATA = "{3EB685DB-65F9-4CF6-A03A-E3EF65729F3D}"
_FOLDERID_PROFILE = "{5E6C858F-0E22-4760-9AFE-EA3317B67173}"
KF_FLAG_DEFAULT_PATH = 0x00000400
KF_FLAG_DONT_VERIFY = 0x00004000

_PROCESSENTRY32W_CLS = None
_FLASHWINFO_CLS = None
_WNDENUMPROC_TYPE = None
_GUID_CLS = None
_K32 = None
_U32 = None
_U32_FOCUS_BOUND = False
_SHELL32 = None
_OLE32 = None


def _get_processentry32w_type():
    global _PROCESSENTRY32W_CLS
    if _PROCESSENTRY32W_CLS is not None:
        return _PROCESSENTRY32W_CLS
    import ctypes
    from ctypes import wintypes

    class _PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD),
            ("cntUsage", wintypes.DWORD),
            ("th32ProcessID", wintypes.DWORD),
            ("th32DefaultHeapID", ctypes.c_size_t),
            ("th32ModuleID", wintypes.DWORD),
            ("cntThreads", wintypes.DWORD),
            ("th32ParentProcessID", wintypes.DWORD),
            ("pcPriClassBase", wintypes.LONG),
            ("dwFlags", wintypes.DWORD),
            ("szExeFile", wintypes.WCHAR * 260),
        ]

    _PROCESSENTRY32W_CLS = _PROCESSENTRY32W
    return _PROCESSENTRY32W_CLS


def _get_flashwinfo_type():
    global _FLASHWINFO_CLS
    if _FLASHWINFO_CLS is not None:
        return _FLASHWINFO_CLS
    import ctypes
    from ctypes import wintypes

    class FLASHWINFO(ctypes.Structure):
        _fields_ = [
            ("cbSize", wintypes.UINT),
            ("hwnd", wintypes.HWND),
            ("dwFlags", wintypes.DWORD),
            ("uCount", wintypes.UINT),
            ("dwTimeout", wintypes.DWORD),
        ]

    _FLASHWINFO_CLS = FLASHWINFO
    return _FLASHWINFO_CLS


def _get_wndenumproc_type():
    global _WNDENUMPROC_TYPE
    if _WNDENUMPROC_TYPE is not None:
        return _WNDENUMPROC_TYPE
    import ctypes
    from ctypes import wintypes

    _WNDENUMPROC_TYPE = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    return _WNDENUMPROC_TYPE


def _get_kernel32():
    global _K32
    if _K32 is not None:
        return _K32
    import ctypes
    from ctypes import wintypes

    pe_cls = _get_processentry32w_type()
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    k32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(pe_cls)]
    k32.Process32FirstW.restype = wintypes.BOOL
    k32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(pe_cls)]
    k32.Process32NextW.restype = wintypes.BOOL
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    k32.CloseHandle.restype = wintypes.BOOL
    k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k32.OpenProcess.restype = wintypes.HANDLE
    k32.GetProcessTimes.argtypes = [
        wintypes.HANDLE,
        ctypes.POINTER(wintypes.FILETIME),
        ctypes.POINTER(wintypes.FILETIME),
        ctypes.POINTER(wintypes.FILETIME),
        ctypes.POINTER(wintypes.FILETIME),
    ]
    k32.GetProcessTimes.restype = wintypes.BOOL
    _K32 = k32
    return _K32


def _get_user32(*, with_focus: bool = False):
    global _U32, _U32_FOCUS_BOUND
    if _U32 is None:
        import ctypes
        from ctypes import wintypes

        wnd_cb_t = _get_wndenumproc_type()
        flashwinfo_cls = _get_flashwinfo_type()
        u32 = ctypes.WinDLL("user32", use_last_error=True)
        u32.EnumWindows.argtypes = [wnd_cb_t, wintypes.LPARAM]
        u32.EnumWindows.restype = wintypes.BOOL
        u32.GetWindowThreadProcessId.argtypes = [
            wintypes.HWND,
            ctypes.POINTER(wintypes.DWORD),
        ]
        u32.GetWindowThreadProcessId.restype = wintypes.DWORD
        u32.IsWindowVisible.argtypes = [wintypes.HWND]
        u32.IsWindowVisible.restype = wintypes.BOOL
        u32.GetWindow.argtypes = [wintypes.HWND, wintypes.UINT]
        u32.GetWindow.restype = wintypes.HWND
        u32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
        u32.GetWindowTextLengthW.restype = ctypes.c_int
        u32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        u32.GetWindowTextW.restype = ctypes.c_int
        u32.FlashWindowEx.argtypes = [ctypes.POINTER(flashwinfo_cls)]
        u32.FlashWindowEx.restype = wintypes.BOOL
        _U32 = u32
    if with_focus and not _U32_FOCUS_BOUND:
        import ctypes
        from ctypes import wintypes

        _U32.IsWindow.argtypes = [wintypes.HWND]
        _U32.IsWindow.restype = wintypes.BOOL
        _U32.IsIconic.argtypes = [wintypes.HWND]
        _U32.IsIconic.restype = wintypes.BOOL
        _U32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
        _U32.ShowWindow.restype = wintypes.BOOL
        _U32.SetForegroundWindow.argtypes = [wintypes.HWND]
        _U32.SetForegroundWindow.restype = wintypes.BOOL
        _U32_FOCUS_BOUND = True
    return _U32


def _get_guid_type():
    global _GUID_CLS
    if _GUID_CLS is not None:
        return _GUID_CLS
    import ctypes
    from ctypes import wintypes

    class _GUID(ctypes.Structure):
        _fields_ = [
            ("Data1", wintypes.DWORD),
            ("Data2", wintypes.WORD),
            ("Data3", wintypes.WORD),
            ("Data4", ctypes.c_ubyte * 8),
        ]

    _GUID_CLS = _GUID
    return _GUID_CLS


def _get_known_folder_apis():
    global _SHELL32, _OLE32
    if _SHELL32 is not None and _OLE32 is not None:
        return _SHELL32, _OLE32
    import ctypes
    from ctypes import wintypes

    guid_cls = _get_guid_type()
    shell32 = ctypes.WinDLL("shell32", use_last_error=True)
    ole32 = ctypes.WinDLL("ole32", use_last_error=True)
    shell32.SHGetKnownFolderPath.argtypes = [
        ctypes.POINTER(guid_cls),
        wintypes.DWORD,
        wintypes.HANDLE,
        ctypes.POINTER(ctypes.c_void_p),
    ]
    shell32.SHGetKnownFolderPath.restype = ctypes.c_long
    ole32.CoTaskMemFree.argtypes = [ctypes.c_void_p]
    ole32.CoTaskMemFree.restype = None
    _SHELL32 = shell32
    _OLE32 = ole32
    return _SHELL32, _OLE32


def _known_folder_path(folder_guid: str, *, flags: int = KF_FLAG_DEFAULT_PATH | KF_FLAG_DONT_VERIFY) -> Path:
    if os.name != "nt":
        raise OSError("SHGetKnownFolderPath is only supported on Windows")
    import ctypes

    guid_cls = _get_guid_type()
    shell32, ole32 = _get_known_folder_apis()
    parsed = uuid.UUID(folder_guid)
    guid_struct = guid_cls(
        parsed.time_low,
        parsed.time_mid,
        parsed.time_hi_version,
        (ctypes.c_ubyte * 8)(*parsed.bytes[8:]),
    )
    ptr = ctypes.c_void_p()
    hr = shell32.SHGetKnownFolderPath(ctypes.byref(guid_struct), int(flags), None, ctypes.byref(ptr))
    try:
        if hr != 0 or not ptr.value:
            raise OSError(f"SHGetKnownFolderPath({folder_guid}) failed with HRESULT {hr:#x}")
        raw_path = ctypes.wstring_at(ptr.value)
        return Path(raw_path)
    finally:
        if ptr.value:
            ole32.CoTaskMemFree(ptr)


def _cli_process_names(cli: str) -> tuple[str, ...]:
    """Executable names of a CLI; LOA_CLI_PROCESS_NAMES extends it in tests."""
    names = list(_CLI_PROCESS_NAMES.get(cli, ()))
    for part in (os.environ.get("LOA_CLI_PROCESS_NAMES") or "").split(";"):
        key, _, val = part.partition(":")
        if key.strip() == cli and val.strip():
            names.append(val.strip().lower())
    return tuple(names)


def _lexical_path(raw: str) -> Path:
    return Path(os.path.abspath(os.path.expanduser(raw)))


def ps_single_quote(value: str) -> str:
    """Escape a string as a PowerShell single-quoted literal including typographic quotes."""
    escaped = value
    for q in _PS_SINGLE_QUOTES:
        escaped = escaped.replace(q, q + q)
    return "'" + escaped + "'"


_WT_WRAPPER_TEMPLATE = r'''param(
    [Parameter(Mandatory=$true)]
    [string]$SpecPath
)

$ErrorActionPreference = 'Stop'
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
try { $OutputEncoding = $utf8NoBom } catch { }

function Format-WinArg {
    param([string]$Arg)
    if ($null -eq $Arg -or $Arg.Length -eq 0) { return '""' }
    if ($Arg -notmatch '[\s"]') { return $Arg }
    $sb = [System.Text.StringBuilder]::new()
    $null = $sb.Append('"')
    $bs = 0
    for ($i = 0; $i -lt $Arg.Length; $i++) {
        $ch = $Arg[$i]
        if ($ch -eq '\') {
            $bs++
        } elseif ($ch -eq '"') {
            $null = $sb.Append('\', $bs * 2 + 1)
            $null = $sb.Append('"')
            $bs = 0
        } else {
            if ($bs -gt 0) { $null = $sb.Append('\', $bs); $bs = 0 }
            $null = $sb.Append($ch)
        }
    }
    if ($bs -gt 0) { $null = $sb.Append('\', $bs * 2) }
    $null = $sb.Append('"')
    return $sb.ToString()
}

function ConvertTo-UnixMs {
    param([datetime]$Timestamp)
    $utcEpoch = [datetime]::new(1970, 1, 1, 0, 0, 0, [System.DateTimeKind]::Utc)
    return [int64][Math]::Floor(($Timestamp.ToUniversalTime() - $utcEpoch).TotalMilliseconds)
}

function Get-ProcStartMs {
    param([int]$TargetPid)
    try {
        $p = Get-Process -Id $TargetPid -ErrorAction Stop
        return ConvertTo-UnixMs -Timestamp $p.StartTime
    } catch {
        return $null
    }
}

$spec = Get-Content -LiteralPath $SpecPath -Raw -Encoding UTF8 | ConvertFrom-Json
$termId = [string]$spec.term_id
$launchId = [string]$spec.launch_id
$stateDir = [string]$spec.state_dir
$hubPy = [string]$spec.hub_py
$pyExe = if ($spec.python_exe) { [string]$spec.python_exe } else { 'python.exe' }

$env:CLI_HUB_TERM_ID = $termId
$env:LORDOFAGENT_STATE_DIR = $stateDir
$env:LORDOFAGENT_LAUNCH_ID = $launchId

if ($null -ne $spec.env_overrides) {
    foreach ($prop in $spec.env_overrides.PSObject.Properties) {
        if ($null -eq $prop.Value) {
            [Environment]::SetEnvironmentVariable($prop.Name, $null, 'Process')
        } else {
            [Environment]::SetEnvironmentVariable($prop.Name, [string]$prop.Value, 'Process')
        }
    }
}

if ($spec.title -and -not [string]::IsNullOrWhiteSpace([string]$spec.title)) {
    try { $Host.UI.RawUI.WindowTitle = [string]$spec.title } catch { }
}

$wrapperPid = $PID
$wrapperStartedAtMs = Get-ProcStartMs -TargetPid $wrapperPid

$regArgs = @(
    '-S', $hubPy,
    '--state-dir', $stateDir,
    '--json',
    'bind', 'register-terminal',
    '--term-id', $termId,
    '--backend', 'windowsTerminal',
    '--launch-id', $launchId,
    '--wrapper-pid', "$wrapperPid",
    '--shell-pid', "$wrapperPid"
)
if ($null -ne $wrapperStartedAtMs) {
    $regArgs += @('--wrapper-started-at-ms', "$wrapperStartedAtMs", '--shell-pid-started-at-ms', "$wrapperStartedAtMs")
}
if ($spec.cli) { $regArgs += @('--cli', [string]$spec.cli) }
if ($spec.title) { $regArgs += @('--label', [string]$spec.title, '--wt-tab-title', [string]$spec.title) }
if ($spec.wt_window_name) { $regArgs += @('--wt-window-name', [string]$spec.wt_window_name) }
if ($spec.expected_session_key) { $regArgs += @('--expected-session-key', [string]$spec.expected_session_key) }
try { & $pyExe @regArgs | Out-Null } catch { }

$workDir = if ($spec.cwd -and (Test-Path -LiteralPath ([string]$spec.cwd))) { [string]$spec.cwd } else { (Get-Location).Path }
Set-Location -LiteralPath $workDir

if ($spec.prelude -and -not [string]::IsNullOrWhiteSpace([string]$spec.prelude)) {
    Invoke-Expression ([string]$spec.prelude)
}

$exitCode = 0
try {
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.UseShellExecute = $false
    $psi.WorkingDirectory = $workDir

    $cmdArgv = @()
    if ($null -ne $spec.cmd_argv) {
        foreach ($item in $spec.cmd_argv) {
            if ($null -ne $item) { $cmdArgv += [string]$item }
        }
    }

    if ($cmdArgv.Count -gt 0) {
        $exeRaw = $cmdArgv[0]
        $restArgs = if ($cmdArgv.Count -gt 1) { @($cmdArgv[1..($cmdArgv.Count - 1)]) } else { @() }
        $resolvedExe = $exeRaw
        $cmdInfo = Get-Command -Name $exeRaw -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($cmdInfo -and $cmdInfo.Source) {
            $resolvedExe = [string]$cmdInfo.Source
        }
        $ext = [System.IO.Path]::GetExtension($resolvedExe).ToLowerInvariant()
        if ($ext -in @('.cmd', '.bat')) {
            $psi.FileName = 'cmd.exe'
            $inner = ((@($resolvedExe) + $restArgs) | ForEach-Object { Format-WinArg $_ }) -join ' '
            $psi.Arguments = "/d /s /c `"$inner`""
        } elseif ($ext -eq '.ps1') {
            $psi.FileName = 'powershell.exe'
            $psArgs = @('-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $resolvedExe) + $restArgs
            $psi.Arguments = ($psArgs | ForEach-Object { Format-WinArg $_ }) -join ' '
        } else {
            $psi.FileName = $resolvedExe
            $psi.Arguments = ($restArgs | ForEach-Object { Format-WinArg $_ }) -join ' '
        }
    } else {
        $rawCmd = [string]$spec.cmd
        $psi.FileName = 'powershell.exe'
        $psArgs = @('-NoLogo', '-NoProfile', '-Command', $rawCmd)
        $psi.Arguments = ($psArgs | ForEach-Object { Format-WinArg $_ }) -join ' '
    }

    $child = [System.Diagnostics.Process]::Start($psi)
    if ($null -ne $child) {
        try {
            $cliPid = [int]$child.Id
            $cliStartedAtMs = $null
            try {
                $cliStartedAtMs = ConvertTo-UnixMs -Timestamp $child.StartTime
            } catch {
                $cliStartedAtMs = Get-ProcStartMs -TargetPid $cliPid
            }
            $cliArgs = @(
                '-S', $hubPy,
                '--state-dir', $stateDir,
                '--json',
                'bind', 'register-terminal',
                '--term-id', $termId,
                '--require-existing-open',
                '--expected-current-shell-pid', "$wrapperPid",
                '--cli-pid', "$cliPid"
            )
            if ($null -ne $cliStartedAtMs) {
                $cliArgs += @('--cli-pid-started-at-ms', "$cliStartedAtMs")
            }
            try { & $pyExe @cliArgs | Out-Null } catch { }
            $child.WaitForExit()
            $exitCode = [int]$child.ExitCode
        } finally {
            $child.Dispose()
        }
    }
} finally {
    $closeArgs = @(
        '-S', $hubPy,
        '--state-dir', $stateDir,
        '--json',
        'bind', 'close-terminal',
        '--term-id', $termId,
        '--expected-shell-pid', "$wrapperPid"
    )
    try { & $pyExe @closeArgs | Out-Null } catch { }
    try {
        if ($SpecPath -and (Test-Path -LiteralPath $SpecPath)) {
            Remove-Item -LiteralPath $SpecPath -Force -ErrorAction SilentlyContinue
        }
    } catch { }
}

exit $exitCode
'''


class Win32Platform(PlatformBackend):
    """Windows implementation of PlatformBackend using stdlib ctypes/subprocess."""

    platform_name = "win32"

    # 1. Process liveness & ancestor walk
    def inspect_process_liveness(
        self,
        pid: int,
        expected_started_at_ms: int | None = None,
        *,
        _kernel32_fn: Callable[[], Any] | None = None,
    ) -> tuple[str, int | None]:
        if os.name != "nt":
            return (PROCESS_UNKNOWN, None)
        if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0:
            return (PROCESS_UNKNOWN, None)
        try:
            import ctypes
            from ctypes import wintypes

            k32 = (_kernel32_fn or _get_kernel32)()
            ctypes.set_last_error(0)
            handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not handle or handle == INVALID_HANDLE_VALUE:
                err = ctypes.get_last_error()
                if err == ERROR_INVALID_PARAMETER:
                    return (PROCESS_EXITED, None)
                if err == ERROR_ACCESS_DENIED:
                    return (PROCESS_UNKNOWN, None)
                return (PROCESS_UNKNOWN, None)
            try:
                creation_ft = wintypes.FILETIME()
                exit_ft = wintypes.FILETIME()
                kernel_ft = wintypes.FILETIME()
                user_ft = wintypes.FILETIME()
                ok = k32.GetProcessTimes(
                    handle,
                    ctypes.byref(creation_ft),
                    ctypes.byref(exit_ft),
                    ctypes.byref(kernel_ft),
                    ctypes.byref(user_ft),
                )
            finally:
                k32.CloseHandle(handle)
            if not ok:
                return (PROCESS_UNKNOWN, None)
            exit_val = (int(exit_ft.dwHighDateTime) << 32) | int(exit_ft.dwLowDateTime)
            creation_val = (int(creation_ft.dwHighDateTime) << 32) | int(
                creation_ft.dwLowDateTime
            )
            if exit_val != 0:
                return (PROCESS_EXITED, None)
            if creation_val == 0:
                return (PROCESS_UNKNOWN, None)
            actual_ms = (creation_val // 10000) - 11644473600000
            if (
                expected_started_at_ms is not None
                and type(expected_started_at_ms) is int
                and abs(actual_ms - expected_started_at_ms) > 1000
            ):
                return (PROCESS_EXITED, actual_ms)
            return (PROCESS_ALIVE, actual_ms)
        except Exception:
            return (PROCESS_UNKNOWN, None)

    def get_process_cpu_time_ms(
        self,
        pid: int,
        *,
        include_children: bool = False,
        _kernel32_fn: Callable[[], Any] | None = None,
    ) -> int | None:
        """Return total kernel+user CPU time in ms for a live Windows process (optionally + descendants)."""
        if os.name != "nt" or isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0:
            return None
        try:
            import ctypes
            from ctypes import wintypes

            k32 = (_kernel32_fn or _get_kernel32)()

            def _single_cpu_ms(target_pid: int) -> int | None:
                handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, target_pid)
                if not handle or handle == INVALID_HANDLE_VALUE:
                    return None
                try:
                    c_ft = wintypes.FILETIME()
                    e_ft = wintypes.FILETIME()
                    k_ft = wintypes.FILETIME()
                    u_ft = wintypes.FILETIME()
                    if not k32.GetProcessTimes(
                        handle,
                        ctypes.byref(c_ft),
                        ctypes.byref(e_ft),
                        ctypes.byref(k_ft),
                        ctypes.byref(u_ft),
                    ):
                        return None
                    exit_val = (int(e_ft.dwHighDateTime) << 32) | int(e_ft.dwLowDateTime)
                    if exit_val != 0:
                        return None
                    k_100ns = (int(k_ft.dwHighDateTime) << 32) | int(k_ft.dwLowDateTime)
                    u_100ns = (int(u_ft.dwHighDateTime) << 32) | int(u_ft.dwLowDateTime)
                    return (k_100ns + u_100ns) // 10000
                finally:
                    k32.CloseHandle(handle)

            root_cpu = _single_cpu_ms(pid)
            if root_cpu is None or not include_children:
                return root_cpu
            total = root_cpu
            pmap = self.snapshot_process_map(_kernel32_fn=_kernel32_fn)
            children_by_ppid: dict[int, list[int]] = {}
            for cpid, (ppid, _) in pmap.items():
                children_by_ppid.setdefault(ppid, []).append(cpid)
            stack = list(children_by_ppid.get(pid, ()))
            seen = {pid}
            while stack:
                cpid = stack.pop()
                if cpid in seen:
                    continue
                seen.add(cpid)
                c_cpu = _single_cpu_ms(cpid)
                if c_cpu is not None:
                    total += c_cpu
                stack.extend(children_by_ppid.get(cpid, ()))
            return total
        except Exception:
            return None

    def batch_inspect_processes(
        self,
        pids: Sequence[int],
        *,
        _kernel32_fn: Callable[[], Any] | None = None,
    ) -> dict[int, dict[str, Any]]:
        """Inspect liveness and creation start_time_ms for a batch of PIDs in one native call."""
        out: dict[int, dict[str, Any]] = {}
        seen: set[int] = set()
        for raw in pids:
            if isinstance(raw, bool) or not isinstance(raw, int) or raw <= 0 or raw in seen:
                continue
            seen.add(raw)
            lstate, start_ms = self.inspect_process_liveness(raw, _kernel32_fn=_kernel32_fn)
            out[raw] = {
                "pid": raw,
                "state": lstate,
                "alive": lstate == PROCESS_ALIVE,
                "started_at_ms": start_ms if lstate == PROCESS_ALIVE else None,
            }
        return out

    def get_process_start_time_ms(
        self,
        pid: int,
        *,
        _kernel32_fn: Callable[[], Any] | None = None,
    ) -> int | None:
        state, ms = self.inspect_process_liveness(pid, _kernel32_fn=_kernel32_fn)
        return ms if state == PROCESS_ALIVE else None

    def parent_pid_chain(
        self,
        start_pid: int | None = None,
        *,
        _kernel32_fn: Callable[[], Any] | None = None,
    ) -> list[int]:
        if os.name != "nt":
            return []
        try:
            import ctypes

            pid = os.getpid() if start_pid is None else int(start_pid)
            if pid <= 0:
                return []

            k32 = (_kernel32_fn or _get_kernel32)()
            snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
            if not snap or snap == INVALID_HANDLE_VALUE:
                return []

            pe_cls = _get_processentry32w_type()
            ppid_map: dict[int, int] = {}
            try:
                pe = pe_cls()
                pe.dwSize = ctypes.sizeof(pe_cls)
                ok = k32.Process32FirstW(snap, ctypes.byref(pe))
                while ok:
                    ppid_map[int(pe.th32ProcessID)] = int(pe.th32ParentProcessID)
                    ok = k32.Process32NextW(snap, ctypes.byref(pe))
            finally:
                k32.CloseHandle(snap)

            if pid not in ppid_map:
                return []

            chain: list[int] = []
            seen: set[int] = set()
            cur = pid
            while cur > 0 and cur not in seen:
                seen.add(cur)
                chain.append(cur)
                nxt = ppid_map.get(cur)
                if nxt is None or nxt <= 0 or nxt == cur or nxt not in ppid_map:
                    break
                cur = nxt
            return chain
        except Exception:
            return []

    def cli_running_under_shell(
        self,
        shell_pid: int,
        cli: str,
        *,
        _kernel32_fn: Callable[[], Any] | None = None,
    ) -> bool | None:
        if os.name != "nt":
            return None
        try:
            import ctypes

            root = int(shell_pid)
            if root <= 0:
                return None
            k32 = (_kernel32_fn or _get_kernel32)()
            snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
            if not snap or snap == INVALID_HANDLE_VALUE:
                return None
            pe_cls = _get_processentry32w_type()
            children: dict[int, list[tuple[int, str]]] = {}
            alive: set[int] = set()
            try:
                pe = pe_cls()
                pe.dwSize = ctypes.sizeof(pe_cls)
                ok = k32.Process32FirstW(snap, ctypes.byref(pe))
                while ok:
                    pid = int(pe.th32ProcessID)
                    alive.add(pid)
                    children.setdefault(int(pe.th32ParentProcessID), []).append(
                        (pid, str(pe.szExeFile).lower())
                    )
                    ok = k32.Process32NextW(snap, ctypes.byref(pe))
            finally:
                k32.CloseHandle(snap)
            if root not in alive:
                return None
            names = _cli_process_names(cli)
            stack, seen = [root], {root}
            while stack:
                for pid, exe in children.get(stack.pop(), ()):
                    if pid in seen:
                        continue
                    seen.add(pid)
                    if exe in names:
                        return True
                    stack.append(pid)
            return False
        except Exception:
            return None

    def snapshot_process_map(
        self,
        *,
        _kernel32_fn: Callable[[], Any] | None = None,
    ) -> dict[int, tuple[int, str]]:
        if os.name != "nt":
            return {}
        try:
            import ctypes

            k32 = (_kernel32_fn or _get_kernel32)()
            snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
            if not snap or snap == INVALID_HANDLE_VALUE:
                return {}
            pe_cls = _get_processentry32w_type()
            proc_map: dict[int, tuple[int, str]] = {}
            try:
                pe = pe_cls()
                pe.dwSize = ctypes.sizeof(pe_cls)
                ok = k32.Process32FirstW(snap, ctypes.byref(pe))
                while ok:
                    proc_map[int(pe.th32ProcessID)] = (
                        int(pe.th32ParentProcessID),
                        str(pe.szExeFile).lower(),
                    )
                    ok = k32.Process32NextW(snap, ctypes.byref(pe))
            finally:
                k32.CloseHandle(snap)
            return proc_map
        except Exception:
            return {}

    def find_root_same_exe_pid(
        self,
        start_pid: int,
        *,
        proc_map: dict[int, tuple[int, str]] | None = None,
        _kernel32_fn: Callable[[], Any] | None = None,
    ) -> int | None:
        if isinstance(start_pid, bool) or not isinstance(start_pid, int) or start_pid <= 0:
            return None
        pmap = (
            self.snapshot_process_map(_kernel32_fn=_kernel32_fn)
            if proc_map is None
            else proc_map
        )
        start_entry = pmap.get(start_pid)
        if start_entry is None:
            return None
        start_exe_lower = str(start_entry[1]).lower()
        cur = start_pid
        seen: set[int] = {cur}
        while True:
            entry = pmap.get(cur)
            if entry is None:
                break
            ppid = entry[0]
            if (
                isinstance(ppid, bool)
                or not isinstance(ppid, int)
                or ppid <= 0
                or ppid == cur
                or ppid in seen
            ):
                break
            parent_entry = pmap.get(ppid)
            if parent_entry is None:
                break
            if str(parent_entry[1]).lower() != start_exe_lower:
                break
            seen.add(ppid)
            cur = ppid
        return cur

    def find_ancestor_exe_pid(
        self,
        start_pid: int | None = None,
        exe_names: Sequence[str] = ("code.exe", "code - insiders.exe"),
        *,
        proc_map: dict[int, tuple[int, str]] | None = None,
        _kernel32_fn: Callable[[], Any] | None = None,
    ) -> int | None:
        pid = os.getpid() if start_pid is None else start_pid
        if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0:
            return None
        pmap = (
            self.snapshot_process_map(_kernel32_fn=_kernel32_fn)
            if proc_map is None
            else proc_map
        )
        if pid not in pmap:
            return None
        targets = {
            str(name).strip().lower() for name in exe_names if str(name).strip()
        }
        if not targets:
            return None
        cur = pid
        seen: set[int] = set()
        matched_pid: int | None = None
        while cur > 0 and cur not in seen:
            seen.add(cur)
            entry = pmap.get(cur)
            if entry is None:
                break
            ppid, exe = entry
            if str(exe).lower() in targets:
                matched_pid = cur
                break
            if (
                isinstance(ppid, bool)
                or not isinstance(ppid, int)
                or ppid <= 0
                or ppid == cur
            ):
                break
            cur = ppid
        if matched_pid is None:
            return None
        return self.find_root_same_exe_pid(matched_pid, proc_map=pmap)

    # 2. Window enumeration, taskbar flash & focus
    def enum_visible_top_windows(
        self,
        target_pid: int,
        *,
        _user32_fn: Callable[[], Any] | None = None,
    ) -> list[dict[str, Any]]:
        if os.name != "nt":
            return []
        if (
            isinstance(target_pid, bool)
            or not isinstance(target_pid, int)
            or target_pid <= 0
        ):
            return []
        try:
            import ctypes
            from ctypes import wintypes

            u32 = (_user32_fn or _get_user32)()
            wnd_cb_t = _get_wndenumproc_type()
            results: list[dict[str, Any]] = []

            def _cb(hwnd, _lparam) -> bool:
                try:
                    if not hwnd:
                        return True
                    win_pid = wintypes.DWORD(0)
                    u32.GetWindowThreadProcessId(hwnd, ctypes.byref(win_pid))
                    if int(win_pid.value) != target_pid:
                        return True
                    if not u32.IsWindowVisible(hwnd):
                        return True
                    owner = u32.GetWindow(hwnd, GW_OWNER)
                    if owner:
                        return True
                    length = u32.GetWindowTextLengthW(hwnd)
                    if length <= 0:
                        return True
                    buf = ctypes.create_unicode_buffer(length + 1)
                    copied = u32.GetWindowTextW(hwnd, buf, length + 1)
                    if copied <= 0:
                        return True
                    title = buf.value
                    if not title or not title.strip():
                        return True
                    results.append(
                        {"hwnd": int(hwnd), "pid": target_pid, "title": title}
                    )
                except Exception:
                    pass
                return True

            cb_ref = wnd_cb_t(_cb)
            u32.EnumWindows(cb_ref, 0)
            return results
        except Exception:
            return []

    def enum_windows_by_exe_names(
        self,
        exe_names: Sequence[str],
        *,
        proc_map: dict[int, tuple[int, str]] | None = None,
        _kernel32_fn: Callable[[], Any] | None = None,
        _user32_fn: Callable[[], Any] | None = None,
    ) -> list[dict[str, Any]]:
        if os.name != "nt":
            return []
        targets = {str(n).strip().lower() for n in exe_names if str(n).strip()}
        if not targets:
            return []
        pmap = (
            self.snapshot_process_map(_kernel32_fn=_kernel32_fn)
            if proc_map is None
            else proc_map
        )
        pid_to_exe = {
            int(pid): str(exe).lower()
            for pid, (_ppid, exe) in pmap.items()
            if str(exe).lower() in targets
        }
        if not pid_to_exe:
            return []
        try:
            import ctypes
            from ctypes import wintypes

            u32 = (_user32_fn or _get_user32)()
            wnd_cb_t = _get_wndenumproc_type()
            results: list[dict[str, Any]] = []

            def _cb(hwnd, _lparam) -> bool:
                try:
                    if not hwnd:
                        return True
                    win_pid = wintypes.DWORD(0)
                    u32.GetWindowThreadProcessId(hwnd, ctypes.byref(win_pid))
                    pid_val = int(win_pid.value)
                    exe_name = pid_to_exe.get(pid_val)
                    if exe_name is None:
                        return True
                    if not u32.IsWindowVisible(hwnd):
                        return True
                    owner = u32.GetWindow(hwnd, GW_OWNER)
                    if owner:
                        return True
                    length = u32.GetWindowTextLengthW(hwnd)
                    if length <= 0:
                        return True
                    buf = ctypes.create_unicode_buffer(length + 1)
                    copied = u32.GetWindowTextW(hwnd, buf, length + 1)
                    if copied <= 0:
                        return True
                    title = buf.value
                    if not title or not title.strip():
                        return True
                    results.append(
                        {
                            "hwnd": int(hwnd),
                            "pid": pid_val,
                            "exe": exe_name,
                            "title": title,
                        }
                    )
                except Exception:
                    pass
                return True

            cb_ref = wnd_cb_t(_cb)
            u32.EnumWindows(cb_ref, 0)
            return results
        except Exception:
            return []

    def select_windows_to_flash(
        self,
        windows: Sequence[Mapping[str, Any]],
        *,
        target_pid: int,
        workspace_name: str | None = None,
        card_tab_titles: Sequence[str] | None = None,
        monitor_title: str | None = DEFAULT_MONITOR_TITLE,
        monitor_only: bool = False,
    ) -> dict[str, Any]:
        return select_windows_to_flash_common(
            windows,
            target_pid=target_pid,
            workspace_name=workspace_name,
            card_tab_titles=card_tab_titles,
            monitor_title=monitor_title,
            monitor_only=monitor_only,
        )

    def select_wt_windows_to_flash(
        self,
        windows: Sequence[Mapping[str, Any]],
        *,
        card_tab_titles: Sequence[str] | None = None,
        wt_window_name: str | None = None,
    ) -> dict[str, Any]:
        return select_wt_windows_to_flash_common(
            windows,
            card_tab_titles=card_tab_titles,
            wt_window_name=wt_window_name,
            allowed_exe_names=WT_EXE_NAMES,
        )

    def flash_hwnd_taskbar(
        self,
        hwnd: int,
        *,
        _user32_fn: Callable[[], Any] | None = None,
        _flashwinfo_fn: Callable[[], Any] | None = None,
    ) -> bool:
        if os.name != "nt":
            return False
        if isinstance(hwnd, bool) or not isinstance(hwnd, int) or hwnd <= 0:
            return False
        try:
            import ctypes
            from ctypes import wintypes

            u32 = (_user32_fn or _get_user32)()
            flashwinfo_cls = (_flashwinfo_fn or _get_flashwinfo_type)()
            info = flashwinfo_cls()
            info.cbSize = ctypes.sizeof(flashwinfo_cls)
            info.hwnd = wintypes.HWND(hwnd)
            info.dwFlags = FLASHW_TRAY | FLASHW_TIMERNOFG
            info.uCount = 0
            info.dwTimeout = 0
            u32.FlashWindowEx(ctypes.byref(info))
            return True
        except Exception:
            return False

    def focus_window_best_effort(
        self,
        hwnd: int,
        *,
        _user32_fn: Callable[..., Any] | None = None,
    ) -> dict[str, Any]:
        """Restore if minimized and attempt SetForegroundWindow on explicit user double-click."""
        if os.name != "nt":
            return {
                "ok": False,
                "focused": False,
                "hwnd": int(hwnd) if isinstance(hwnd, int) and not isinstance(hwnd, bool) else 0,
                "restored": False,
                "error": "unsupported_os",
            }
        if isinstance(hwnd, bool) or not isinstance(hwnd, int) or hwnd <= 0:
            return {
                "ok": False,
                "focused": False,
                "hwnd": 0,
                "restored": False,
                "error": "invalid_hwnd",
            }
        try:
            u32 = _user32_fn() if _user32_fn is not None else _get_user32(with_focus=True)
            if not u32.IsWindow(hwnd):
                return {
                    "ok": False,
                    "focused": False,
                    "hwnd": int(hwnd),
                    "restored": False,
                    "error": "window_not_found",
                }
            restored = False
            if u32.IsIconic(hwnd):
                u32.ShowWindow(hwnd, SW_RESTORE)
                restored = True
            focused = bool(u32.SetForegroundWindow(hwnd))
            return {
                "ok": bool(focused or restored),
                "focused": focused,
                "hwnd": int(hwnd),
                "restored": restored,
            }
        except Exception as exc:
            return {
                "ok": False,
                "focused": False,
                "hwnd": int(hwnd),
                "restored": False,
                "error": str(exc),
            }

    # 3. Terminal launch
    def find_external_terminal_exe(
        self, *, env: Mapping[str, str] | None = None
    ) -> str | None:
        import shutil

        em = os.environ if env is None else env
        path_val = em.get("PATH")
        found = shutil.which("wt.exe", path=path_val)
        if found and not os.path.isdir(found):
            return str(found)
        lad = (em.get("LOCALAPPDATA") or "").strip()
        if lad:
            cand = Path(lad) / "Microsoft" / "WindowsApps" / "wt.exe"
            if (cand.exists() or os.path.lexists(str(cand))) and not cand.is_dir():
                return str(cand)
        return None

    def build_external_terminal_args(
        self,
        *,
        wt_window_name: str,
        title: str,
        cwd: str,
        wrapper_script_path: str | Path,
        spec_path: str | Path,
        wt_exe: str | None = None,
        powershell_exe: str = "powershell.exe",
    ) -> list[str]:
        exe = wt_exe or self.find_external_terminal_exe() or "wt.exe"
        return [
            str(exe),
            "-w",
            str(wt_window_name),
            "new-tab",
            "--title",
            str(title),
            "-d",
            str(cwd),
            str(powershell_exe),
            "-NoLogo",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            str(wrapper_script_path),
            "-SpecPath",
            str(spec_path),
        ]

    def launch_external_terminal(
        self,
        *,
        wt_window_name: str,
        title: str,
        cwd: str,
        wrapper_script_path: str | Path,
        spec_path: str | Path,
        env: Mapping[str, str] | None = None,
        wt_exe: str | None = None,
    ) -> dict[str, Any]:
        import subprocess

        resolved_wt = wt_exe or self.find_external_terminal_exe(env=env)
        if not resolved_wt:
            return {
                "ok": False,
                "error": "wt_missing",
                "message": "Windows Terminal (wt.exe) was not found on PATH or in %LOCALAPPDATA%\\Microsoft\\WindowsApps\\wt.exe",
            }
        args = self.build_external_terminal_args(
            wt_window_name=wt_window_name,
            title=title,
            cwd=cwd,
            wrapper_script_path=wrapper_script_path,
            spec_path=spec_path,
            wt_exe=resolved_wt,
        )
        child_env = dict(os.environ if env is None else env)
        for env_key in list(child_env.keys()):
            if env_key.upper() in {"LORDOFAGENT_UI_AUTH_URL", "LORDOFAGENT_UI_AUTH_TOKEN"}:
                child_env.pop(env_key, None)
        creationflags = (
            getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
            | getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        )
        try:
            proc = subprocess.Popen(
                args,
                cwd=str(cwd),
                env=child_env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                close_fds=True,
                creationflags=creationflags,
            )
            return {
                "ok": True,
                "wt_exe": resolved_wt,
                "args": args,
                "launcher_pid": proc.pid,
            }
        except OSError as exc:
            return {
                "ok": False,
                "error": "wt_launch_failed",
                "wt_exe": resolved_wt,
                "args": args,
                "message": f"Failed to start Windows Terminal: {exc}",
            }

    def focus_external_terminal_best_effort(
        self,
        *,
        wt_window_name: str | None = None,
        wt_tab_title: str | None = None,
        title: str | None = None,
        card_tab_titles: Sequence[str] | None = None,
        tab_index: int | None = None,
        env: Mapping[str, str] | None = None,
        proc_map: dict[int, tuple[int, str]] | None = None,
        enum_wt_windows_fn: Callable[[], list[dict[str, Any]]] | None = None,
        focus_hwnd_fn: Callable[[int], dict[str, Any]] | None = None,
        run_wt_fn: Callable[[list[str]], tuple[int, str, str]] | None = None,
    ) -> dict[str, Any]:
        search_titles: list[str] = []
        seen_titles: set[str] = set()
        for raw_t in (wt_tab_title, title, *(card_tab_titles or ())):
            clean = raw_t.strip() if isinstance(raw_t, str) else ""
            if clean and clean not in seen_titles:
                seen_titles.add(clean)
                search_titles.append(clean)

        wt_windows = (
            enum_wt_windows_fn()
            if enum_wt_windows_fn is not None
            else self.enum_windows_by_exe_names(WT_EXE_NAMES, proc_map=proc_map)
        )
        sel = self.select_wt_windows_to_flash(
            wt_windows,
            card_tab_titles=search_titles,
            wt_window_name=wt_window_name,
        )
        matched_hwnds: list[int] = list(sel["matched_hwnds"])
        matched_titles: list[str] = list(sel["matched_titles"])

        wt_focus_tab_attempted = False
        wt_focus_tab_ok = False
        clean_wname = (
            wt_window_name.strip()
            if isinstance(wt_window_name, str) and wt_window_name.strip()
            else None
        )
        if clean_wname and matched_hwnds and tab_index is not None:
            wt_exe = self.find_external_terminal_exe(env=env)
            if wt_exe:
                wt_focus_tab_attempted = True
                wt_cmd = [wt_exe, "-w", clean_wname, "focus-tab", "-t", str(int(tab_index))]
                try:
                    if run_wt_fn is not None:
                        rc, _out, _err = run_wt_fn(wt_cmd)
                        wt_focus_tab_ok = rc == 0
                    else:
                        import subprocess

                        proc = subprocess.run(
                            wt_cmd,
                            capture_output=True,
                            text=True,
                            encoding="utf-8",
                            errors="replace",
                            timeout=3.0,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                        )
                        wt_focus_tab_ok = proc.returncode == 0
                except Exception:
                    wt_focus_tab_ok = False

        focused = False
        restored = False
        target_hwnd: int | None = matched_hwnds[0] if matched_hwnds else None
        focus_detail: dict[str, Any] | None = None
        if target_hwnd is not None:
            do_focus = self.focus_window_best_effort if focus_hwnd_fn is None else focus_hwnd_fn
            focus_detail = do_focus(target_hwnd)
            focused = bool(focus_detail.get("focused"))
            restored = bool(focus_detail.get("restored"))

        ok = bool(focused or restored or wt_focus_tab_ok)
        res: dict[str, Any] = {
            "ok": ok,
            "backend": "windowsTerminal",
            "wt_window_name": clean_wname,
            "matched_hwnds": matched_hwnds,
            "matched_titles": matched_titles,
            "match_reason": sel["match_reason"],
            "hwnd": target_hwnd,
            "focused": focused,
            "restored": restored,
            "wt_focus_tab_attempted": wt_focus_tab_attempted,
            "wt_focus_tab_ok": wt_focus_tab_ok,
        }
        if focus_detail and focus_detail.get("error"):
            res["error"] = focus_detail["error"]
        elif target_hwnd is None:
            res["reason"] = "no_matching_wt_window"
        return res

    # 4. State, runtime, and config directories
    def default_state_dir(self, *, lexical: bool = False) -> Path:
        local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
        if local_app_data:
            if lexical:
                return _lexical_path(
                    os.path.join(local_app_data, "LordOfAgent", "state")
                )
            return Path(local_app_data) / "LordOfAgent" / "state"
        if lexical:
            return _lexical_path("~/.local/share/LordOfAgent/state")
        return Path.home() / ".local" / "share" / "LordOfAgent" / "state"

    def default_runtime_dir(self, *, lexical: bool = False) -> Path:
        local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
        if local_app_data:
            if lexical:
                return _lexical_path(
                    os.path.join(local_app_data, "LordOfAgent", "runtime")
                )
            return Path(local_app_data) / "LordOfAgent" / "runtime"
        if lexical:
            return _lexical_path("~/.local/share/LordOfAgent/runtime")
        return Path.home() / ".local" / "share" / "LordOfAgent" / "runtime"

    def known_local_app_data(self) -> Path:
        return _known_folder_path(_FOLDERID_LOCAL_APP_DATA)

    def known_roaming_app_data(self) -> Path:
        return _known_folder_path(_FOLDERID_ROAMING_APP_DATA)

    def known_user_profile(self) -> Path:
        return _known_folder_path(_FOLDERID_PROFILE)

    def default_config_dir(self, *, lexical: bool = False) -> Path:
        if lexical:
            local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
            if local_app_data:
                return _lexical_path(
                    os.path.join(local_app_data, "LordOfAgent", "config")
                )
            return _lexical_path(str(self.known_local_app_data() / "LordOfAgent" / "config"))
        return self.known_local_app_data() / "LordOfAgent" / "config"

    # 5. Wrapper script language & hook command formatting
    @property
    def wrapper_script_ext(self) -> str:
        return ".ps1"

    def quote_shell_arg(self, value: str) -> str:
        return ps_single_quote(value)

    def format_hook_command(
        self, cli: str, py_exe: str, script_path: str | Path
    ) -> str:
        exe = str(py_exe)
        script = str(script_path)
        if os.name != "nt":
            return f'"{exe}" -S "{script}"'
        if cli == "codex":
            return f"& {self.quote_shell_arg(exe)} -S {self.quote_shell_arg(script)}"
        if cli == "claude":
            if _PORTABLE_ARG.match(exe) and _PORTABLE_ARG.match(script):
                return f"{exe.replace(chr(92), '/')} -S {script.replace(chr(92), '/')}"
            return f"& {self.quote_shell_arg(exe)} -S {self.quote_shell_arg(script)}"
        return f'"{exe}" -S "{script}"'

    def build_wt_wrapper_script(self) -> str:
        return _WT_WRAPPER_TEMPLATE

    def materialize_wt_wrapper(self, state_dir: str | Path) -> Path:
        script_text = self.build_wt_wrapper_script()
        payload = script_text.encode("utf-8")
        sha8 = hashlib.sha256(payload).hexdigest()[:8]
        bin_dir = Path(state_dir) / "bin"
        target_path = bin_dir / f"wt_wrapper_{sha8}.ps1"
        try:
            if target_path.is_file() and target_path.read_bytes() == payload:
                return target_path
        except OSError:
            pass
        bin_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = bin_dir / f".wt_wrapper_{sha8}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
        try:
            with open(tmp_path, "wb") as fh:
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_path, target_path)
        finally:
            try:
                if tmp_path.exists():
                    tmp_path.unlink()
            except OSError:
                pass
        return target_path
