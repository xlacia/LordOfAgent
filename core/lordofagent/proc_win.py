"""Backward-compatible facade over platform process liveness and taskbar flash helpers."""

from __future__ import annotations

import os
import sys
from typing import Any, Mapping, Sequence

from .platform.base import (
    DEFAULT_MONITOR_TITLE,
    PROCESS_ALIVE,
    PROCESS_EXITED,
    PROCESS_UNKNOWN,
    dedupe_windows as _dedupe_windows,
    select_windows_to_flash_common,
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

_WIN32_SINGLETON = None


def _win32():
    global _WIN32_SINGLETON
    if _WIN32_SINGLETON is None:
        from .platform.win32 import Win32Platform

        _WIN32_SINGLETON = Win32Platform()
    return _WIN32_SINGLETON


def _get_flashwinfo_type():
    from .platform import win32 as _w32

    return _w32._get_flashwinfo_type()


def _get_kernel32():
    from .platform import win32 as _w32

    return _w32._get_kernel32()


def _get_user32():
    from .platform import win32 as _w32

    return _w32._get_user32(with_focus=False)


def _cli_process_names(cli: str) -> tuple[str, ...]:
    from .platform import win32 as _w32

    return _w32._cli_process_names(cli)


def inspect_process_liveness(
    pid: int, expected_started_at_ms: int | None = None
) -> tuple[str, int | None]:
    """Return tri-state (PROCESS_ALIVE|PROCESS_EXITED|PROCESS_UNKNOWN, start_ms)."""
    if os.name != "nt":
        return (PROCESS_UNKNOWN, None)
    return _win32().inspect_process_liveness(
        pid, expected_started_at_ms, _kernel32_fn=_get_kernel32
    )


def get_process_start_time_ms(pid: int) -> int | None:
    """Return Unix epoch creation time in ms for a live Windows process, or None."""
    state, ms = inspect_process_liveness(pid)
    return ms if state == PROCESS_ALIVE else None


def get_process_cpu_time_ms(pid: int, *, include_children: bool = False) -> int | None:
    """Return cumulative kernel+user CPU time in ms for a live Windows process."""
    if os.name != "nt":
        return None
    return _win32().get_process_cpu_time_ms(
        pid, include_children=include_children, _kernel32_fn=_get_kernel32
    )


def batch_inspect_processes(pids: Sequence[int]) -> dict[int, dict[str, Any]]:
    """Inspect liveness and creation start_time_ms for a batch of PIDs in one call."""
    if os.name == "nt":
        return _win32().batch_inspect_processes(pids, _kernel32_fn=_get_kernel32)
    from .platform import get_platform

    plat = get_platform()
    out: dict[int, dict[str, Any]] = {}
    for raw in pids:
        if isinstance(raw, bool) or not isinstance(raw, int) or raw <= 0 or raw in out:
            continue
        lstate, start_ms = plat.inspect_process_liveness(raw)
        out[raw] = {
            "pid": raw,
            "state": lstate,
            "alive": lstate == PROCESS_ALIVE,
            "started_at_ms": start_ms if lstate == PROCESS_ALIVE else None,
        }
    return out


def toolhelp32_parent_chain(start_pid: int | None = None) -> list[int]:
    """Return [start_pid, ppid, ...] via Win32 Toolhelp32, failing open to []."""
    if os.name != "nt":
        return []
    return _win32().parent_pid_chain(start_pid, _kernel32_fn=_get_kernel32)


def cli_running_under_shell(shell_pid: int, cli: str) -> bool | None:
    """True/False if a `cli` process does/doesn't run below `shell_pid`; None when unknown."""
    if os.name != "nt":
        return None
    return _win32().cli_running_under_shell(
        shell_pid, cli, _kernel32_fn=_get_kernel32
    )


def _snapshot_process_map() -> dict[int, tuple[int, str]]:
    """Build {pid: (ppid, exe_name_lower)} via Toolhelp32 snapshot."""
    if os.name != "nt":
        return {}
    return _win32().snapshot_process_map(_kernel32_fn=_get_kernel32)


def find_root_same_exe_pid(
    start_pid: int,
    *,
    proc_map: dict[int, tuple[int, str]] | None = None,
) -> int | None:
    """Walk upward from start_pid only while parent exists and shares the exact same exe name."""
    pmap = _snapshot_process_map() if proc_map is None else proc_map
    return _win32().find_root_same_exe_pid(start_pid, proc_map=pmap)


def find_ancestor_exe_pid(
    start_pid: int | None = None,
    exe_names: Sequence[str] = ("code.exe", "code - insiders.exe"),
    *,
    proc_map: dict[int, tuple[int, str]] | None = None,
) -> int | None:
    """Walk upward from start_pid to first matching exe name, then find root of that same exe."""
    pmap = _snapshot_process_map() if proc_map is None else proc_map
    return _win32().find_ancestor_exe_pid(
        start_pid, exe_names=exe_names, proc_map=pmap
    )


def enum_visible_top_windows(target_pid: int) -> list[dict[str, Any]]:
    """Enumerate visible unowned top-level windows with non-empty titles owned strictly by target_pid."""
    if os.name != "nt":
        return []
    return _win32().enum_visible_top_windows(target_pid, _user32_fn=_get_user32)


def select_windows_to_flash(
    windows: Sequence[Mapping[str, Any]],
    *,
    target_pid: int,
    workspace_name: str | None = None,
    card_tab_titles: Sequence[str] | None = None,
    monitor_title: str | None = DEFAULT_MONITOR_TITLE,
    monitor_only: bool = False,
) -> dict[str, Any]:
    """Deterministically choose which windows of target_pid to flash, never crossing PIDs."""
    return select_windows_to_flash_common(
        windows,
        target_pid=target_pid,
        workspace_name=workspace_name,
        card_tab_titles=card_tab_titles,
        monitor_title=monitor_title,
        monitor_only=monitor_only,
    )


def flash_hwnd_taskbar(hwnd: int) -> bool:
    """Flash the taskbar button for hwnd using FLASHW_TRAY | FLASHW_TIMERNOFG without focus changes."""
    if os.name != "nt":
        return False
    return _win32().flash_hwnd_taskbar(
        hwnd,
        _user32_fn=_get_user32,
        _flashwinfo_fn=_get_flashwinfo_type,
    )
