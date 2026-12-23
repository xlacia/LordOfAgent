"""Platform backend abstraction and OS-neutral constants for LordOfAgent."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Mapping as _Mapping
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

PROCESS_ALIVE = "alive"
PROCESS_EXITED = "exited"
PROCESS_UNKNOWN = "unknown"

DEFAULT_MONITOR_TITLE = "LordOfAgent 监视"
WT_EXE_NAMES: tuple[str, ...] = ("windowsterminal.exe",)


def dedupe_windows(windows: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    """Deduplicate window descriptor dicts by integer hwnd preserving order."""
    seen: set[int] = set()
    out: list[dict[str, Any]] = []
    for win in windows:
        hwnd = int(win["hwnd"])
        if hwnd not in seen:
            seen.add(hwnd)
            out.append(win)
    return out


def select_windows_to_flash_common(
    windows: Sequence[Mapping[str, Any]],
    *,
    target_pid: int,
    workspace_name: str | None = None,
    card_tab_titles: Sequence[str] | None = None,
    monitor_title: str | None = DEFAULT_MONITOR_TITLE,
    monitor_only: bool = False,
) -> dict[str, Any]:
    """Deterministically choose which windows of target_pid to flash, never crossing PIDs."""
    owned_windows: list[dict[str, Any]] = []
    excluded_other_pid_count = 0
    seen_hwnds: set[int] = set()

    for w in windows:
        if not isinstance(w, _Mapping):
            continue
        wpid = w.get("pid")
        if (
            isinstance(wpid, bool)
            or not isinstance(wpid, int)
            or int(wpid) != int(target_pid)
        ):
            excluded_other_pid_count += 1
            continue
        hwnd = w.get("hwnd")
        if isinstance(hwnd, bool) or not isinstance(hwnd, int):
            continue
        title = w.get("title")
        if not isinstance(title, str) or not title.strip():
            continue
        if hwnd in seen_hwnds:
            continue
        seen_hwnds.add(hwnd)
        owned_windows.append({"hwnd": int(hwnd), "pid": int(target_pid), "title": title})

    clean_monitor = (
        monitor_title.strip()
        if isinstance(monitor_title, str) and monitor_title.strip()
        else None
    )
    monitor_candidates: list[dict[str, Any]] = []
    non_monitor: list[dict[str, Any]] = []
    for win in owned_windows:
        if clean_monitor and clean_monitor in win["title"]:
            monitor_candidates.append(win)
        else:
            non_monitor.append(win)

    monitor_hwnds = [int(w["hwnd"]) for w in monitor_candidates]

    if monitor_only:
        return {
            "selected": list(monitor_candidates),
            "primary_hwnds": [],
            "monitor_hwnds": monitor_hwnds,
            "fallback_used": False,
            "match_reason": "monitor_only",
            "excluded_other_pid_count": excluded_other_pid_count,
        }

    clean_ws = (
        workspace_name.strip()
        if isinstance(workspace_name, str) and workspace_name.strip()
        else None
    )
    primary_matches: list[dict[str, Any]] = []
    match_reason: str | None = None

    if card_tab_titles:
        for raw_tab in card_tab_titles:
            tab = raw_tab.strip() if isinstance(raw_tab, str) else ""
            if not tab:
                continue
            matches = [
                w
                for w in non_monitor
                if w["title"].startswith(tab) or tab in w["title"]
            ]
            if clean_ws:
                ws_matches = [w for w in matches if clean_ws in w["title"]]
                if ws_matches:
                    matches = ws_matches
            if len(matches) > 1:
                starts = [w for w in matches if w["title"].startswith(tab)]
                if len(starts) == 1:
                    matches = starts
            if len(matches) == 1:
                primary_matches = matches
                match_reason = "card_tab"
                break

    if not primary_matches and clean_ws:
        strict_ws = [
            w
            for w in non_monitor
            if f" - {clean_ws} - " in w["title"]
            or w["title"].startswith(f"{clean_ws} - ")
            or w["title"] == clean_ws
        ]
        ws_candidates = (
            strict_ws
            if strict_ws
            else [w for w in non_monitor if clean_ws in w["title"]]
        )
        if len(ws_candidates) == 1:
            primary_matches = ws_candidates
            match_reason = "workspace_title"

    if len(primary_matches) == 1 and match_reason is not None:
        selected = dedupe_windows([*primary_matches, *monitor_candidates])
        return {
            "selected": selected,
            "primary_hwnds": [int(primary_matches[0]["hwnd"])],
            "monitor_hwnds": monitor_hwnds,
            "fallback_used": False,
            "match_reason": match_reason,
            "excluded_other_pid_count": excluded_other_pid_count,
        }

    selected = dedupe_windows([*non_monitor, *monitor_candidates])
    return {
        "selected": selected,
        "primary_hwnds": [int(w["hwnd"]) for w in non_monitor],
        "monitor_hwnds": monitor_hwnds,
        "fallback_used": True,
        "match_reason": "fallback_all_process_windows",
        "excluded_other_pid_count": excluded_other_pid_count,
    }


def select_wt_windows_to_flash_common(
    windows: Sequence[Mapping[str, Any]],
    *,
    card_tab_titles: Sequence[str] | None = None,
    wt_window_name: str | None = None,
    allowed_exe_names: Sequence[str] = WT_EXE_NAMES,
) -> dict[str, Any]:
    """Select WindowsTerminal.exe windows matching card tab titles or WT window name."""
    allowed = {
        str(name).strip().lower() for name in allowed_exe_names if str(name).strip()
    }
    valid_windows: list[dict[str, Any]] = []
    excluded_other_exe_count = 0
    seen_hwnds: set[int] = set()

    for w in windows:
        if not isinstance(w, _Mapping):
            continue
        hwnd = w.get("hwnd")
        if isinstance(hwnd, bool) or not isinstance(hwnd, int) or hwnd <= 0:
            continue
        title = w.get("title")
        if not isinstance(title, str) or not title.strip():
            continue
        exe_raw = w.get("exe")
        if exe_raw is not None:
            exe_low = str(exe_raw).strip().lower()
            if exe_low not in allowed:
                excluded_other_exe_count += 1
                continue
        if hwnd in seen_hwnds:
            continue
        seen_hwnds.add(hwnd)
        entry: dict[str, Any] = {"hwnd": int(hwnd), "title": title}
        if isinstance(w.get("pid"), int) and not isinstance(w.get("pid"), bool):
            entry["pid"] = int(w["pid"])
        if exe_raw is not None:
            entry["exe"] = str(exe_raw).strip().lower()
        valid_windows.append(entry)

    clean_tabs: list[str] = []
    seen_tabs: set[str] = set()
    for raw_tab in card_tab_titles or ():
        tab = raw_tab.strip() if isinstance(raw_tab, str) else ""
        if tab and tab not in seen_tabs:
            seen_tabs.add(tab)
            clean_tabs.append(tab)

    clean_wname = (
        wt_window_name.strip()
        if isinstance(wt_window_name, str) and wt_window_name.strip()
        else None
    )

    matched: list[dict[str, Any]] = []
    match_reason = "no_wt_match"

    if clean_tabs:
        exact = [
            w for w in valid_windows if any(w["title"] == t for t in clean_tabs)
        ]
        if exact:
            matched = exact
            match_reason = "wt_tab_title"
        else:
            starts = [
                w
                for w in valid_windows
                if any(w["title"].startswith(t) for t in clean_tabs)
            ]
            if starts:
                matched = starts
                match_reason = "wt_tab_title"
            else:
                contains = [
                    w for w in valid_windows if any(t in w["title"] for t in clean_tabs)
                ]
                if contains:
                    matched = contains
                    match_reason = "wt_tab_title"

    if not matched and clean_wname:
        by_name = [w for w in valid_windows if clean_wname in w["title"]]
        if by_name:
            matched = by_name
            match_reason = "wt_window_name"

    selected = dedupe_windows(matched)
    return {
        "selected": selected,
        "matched_hwnds": [int(w["hwnd"]) for w in selected],
        "matched_titles": [str(w["title"]) for w in selected],
        "match_reason": match_reason,
        "excluded_other_exe_count": excluded_other_exe_count,
    }


class PlatformBackend(ABC):
    """OS platform interface isolating process, window, terminal, path, and shell seams."""

    platform_name: str = "unknown"

    # 1. Process liveness & ancestor walk
    @abstractmethod
    def inspect_process_liveness(
        self, pid: int, expected_started_at_ms: int | None = None
    ) -> tuple[str, int | None]:
        """Return (PROCESS_ALIVE|PROCESS_EXITED|PROCESS_UNKNOWN, start_time_ms)."""

    @abstractmethod
    def get_process_start_time_ms(self, pid: int) -> int | None:
        """Return process start timestamp in UTC epoch milliseconds, or None."""

    @abstractmethod
    def parent_pid_chain(self, start_pid: int | None = None) -> list[int]:
        """Return [start_pid, ppid, ...] failing open to []."""

    @abstractmethod
    def cli_running_under_shell(self, shell_pid: int, cli: str) -> bool | None:
        """Return True/False if a CLI process runs under shell_pid, or None when unknown."""

    @abstractmethod
    def snapshot_process_map(self) -> dict[int, tuple[int, str]]:
        """Build {pid: (ppid, exe_name_lower)} snapshot."""

    @abstractmethod
    def find_root_same_exe_pid(
        self,
        start_pid: int,
        *,
        proc_map: dict[int, tuple[int, str]] | None = None,
    ) -> int | None:
        """Walk upward while parent exists and shares exact executable name."""

    @abstractmethod
    def find_ancestor_exe_pid(
        self,
        start_pid: int | None = None,
        exe_names: Sequence[str] = (),
        *,
        proc_map: dict[int, tuple[int, str]] | None = None,
    ) -> int | None:
        """Walk upward to first matching exe_name, then return root of that same exe."""

    # 2. Window enumeration, taskbar flash & focus
    @abstractmethod
    def enum_visible_top_windows(self, target_pid: int) -> list[dict[str, Any]]:
        """Enumerate visible unowned top-level windows owned strictly by target_pid."""

    @abstractmethod
    def enum_windows_by_exe_names(
        self,
        exe_names: Sequence[str],
        *,
        proc_map: dict[int, tuple[int, str]] | None = None,
    ) -> list[dict[str, Any]]:
        """Enumerate visible unowned top-level windows owned by exe_names."""

    @abstractmethod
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
        """Select host app + monitor windows to flash without crossing PIDs."""

    @abstractmethod
    def select_wt_windows_to_flash(
        self,
        windows: Sequence[Mapping[str, Any]],
        *,
        card_tab_titles: Sequence[str] | None = None,
        wt_window_name: str | None = None,
    ) -> dict[str, Any]:
        """Select external terminal windows matching card tab titles or window name."""

    @abstractmethod
    def flash_hwnd_taskbar(self, hwnd: int) -> bool:
        """Flash taskbar button for hwnd without stealing foreground focus."""

    @abstractmethod
    def focus_window_best_effort(self, hwnd: int) -> dict[str, Any]:
        """Explicit user-action focus helper; never invoked from background timers."""

    # 3. Terminal launch
    @abstractmethod
    def find_external_terminal_exe(
        self, *, env: Mapping[str, str] | None = None
    ) -> str | None:
        """Locate external terminal executable (such as wt.exe on Windows)."""

    @abstractmethod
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
        """Build argument vector to open a new external terminal tab hosting the wrapper."""

    @abstractmethod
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
        """Spawn the external terminal process detached/non-blocking."""

    @abstractmethod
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
        """Best-effort focus of external terminal window/tab on explicit user action."""

    # 4. State, runtime, and config directories
    @abstractmethod
    def default_state_dir(self, *, lexical: bool = False) -> Path:
        """Return default persistent state directory for this OS."""

    @abstractmethod
    def default_runtime_dir(self, *, lexical: bool = False) -> Path:
        """Return default deployed runtime directory for this OS."""

    @abstractmethod
    def known_local_app_data(self) -> Path:
        """Return OS-resolved local app data directory, immune to env rewrites."""

    @abstractmethod
    def known_roaming_app_data(self) -> Path:
        """Return OS-resolved roaming app data directory, immune to env rewrites."""

    @abstractmethod
    def known_user_profile(self) -> Path:
        """Return OS-resolved user profile directory, immune to env rewrites."""

    @abstractmethod
    def default_config_dir(self, *, lexical: bool = False) -> Path:
        """Return default persistent user-level configuration directory."""

    # 5. Wrapper script language & hook command formatting
    @property
    @abstractmethod
    def wrapper_script_ext(self) -> str:
        """Return file extension for generated terminal wrapper scripts."""

    @abstractmethod
    def quote_shell_arg(self, value: str) -> str:
        """Escape one literal argument for this platform's hook/wrapper shell."""

    @abstractmethod
    def format_hook_command(
        self, cli: str, py_exe: str, script_path: str | Path
    ) -> str:
        """Format CLI hook invocation command string for this OS."""

    @abstractmethod
    def build_wt_wrapper_script(self) -> str:
        """Return the deterministic wrapper script source run inside external terminal tabs."""

    @abstractmethod
    def materialize_wt_wrapper(self, state_dir: str | Path) -> Path:
        """Write content-addressed wrapper script under <state_dir>/bin/ if missing."""

    def build_interactive_wrapper_script(self) -> str:
        """Cross-platform alias returning the deterministic interactive wrapper script."""
        return self.build_wt_wrapper_script()

    def materialize_interactive_wrapper(self, state_dir: str | Path) -> Path:
        """Cross-platform alias writing the deterministic interactive wrapper under <state_dir>/bin/."""
        return self.materialize_wt_wrapper(state_dir)

    def copy_to_clipboard(self, text: str) -> dict[str, Any]:
        """Copy text to the OS clipboard best-effort when supported."""
        del text
        return {
            "ok": False,
            "unsupported": True,
            "platform": self.platform_name,
            "error": "clipboard_unsupported",
            "message": f"Clipboard copy is not implemented for platform {self.platform_name!r}",
        }
