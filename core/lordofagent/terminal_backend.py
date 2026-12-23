"""Cross-host TerminalBackend interface, Windows Terminal, and macOS iTerm2 implementations."""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
import hashlib
import os
from pathlib import Path
import re
import sys
import threading
from typing import Any, Callable, Mapping, Sequence
import uuid

from . import proc_win
from .binding import close_terminal, focus_terminal, mark_reopen_failed, register_terminal
from .platform import PROCESS_UNKNOWN, PlatformBackend, get_platform
from .platform.darwin import (
    DarwinPlatform,
    escape_applescript_string,
    posix_single_quote,
)
from .policy import (
    PolicyDeniedError,
    ReviewerEscalationError,
    STRIPPED_UI_AUTH_ENV_VARS,
    check_reviewer_non_escalation,
    compute_content_digest,
    compute_operation_digest,
    resolve_caller,
    strip_ui_auth_env,
)
from .schema import TERMINAL_BACKENDS, validate_cli, validate_terminal_backend
from .state import StateStore, atomic_remove, atomic_write_json, resolve_state_dir

_SHELL_META_RE = re.compile(r"[;|&><$`\r\n{}]")
_WT_CARD_SAFE_RE = re.compile(r"[^A-Za-z0-9._-]+")
_ITERM2_CARD_LOCKS_GUARD = threading.Lock()
_ITERM2_CARD_LOCKS: dict[tuple[str, str], threading.RLock] = {}


class TerminalLaunchError(RuntimeError):
    """Structured base error for external terminal launch failures."""

    code: str = "terminal_launch_failed"

    def __init__(
        self,
        message: str,
        *,
        code: str | None = None,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        if code is not None:
            self.code = code
        self.details = dict(details or {})


class WtMissingError(TerminalLaunchError):
    """Raised when wt.exe is missing on Windows."""

    code = "wt_missing"


class ITerm2MissingError(TerminalLaunchError):
    """Raised when iTerm2 is confirmed missing on macOS and fallback is disabled."""

    code = "iterm2_missing"


class AutomationPermissionDeniedError(TerminalLaunchError):
    """Raised when macOS denies Apple Events (-1743) to iTerm2."""

    code = "automation_permission_denied"


class LaunchReceiptUnclearError(TerminalLaunchError):
    """Raised when osascript times out or returns unclear output after launch started."""

    code = "launch_receipt_unclear"


def _get_iterm2_card_lock(state_dir: str | Path, card_id: str | None) -> threading.RLock:
    key = (str(state_dir), str(card_id or "__default__"))
    with _ITERM2_CARD_LOCKS_GUARD:
        lock = _ITERM2_CARD_LOCKS.get(key)
        if lock is None:
            lock = threading.RLock()
            _ITERM2_CARD_LOCKS[key] = lock
        return lock


def sanitize_wt_window_name(card_id: str | None) -> str:
    """Compute per-card Windows Terminal named window ('loa-<sanitized_card_id>')."""
    if isinstance(card_id, str) and card_id.strip():
        cleaned = _WT_CARD_SAFE_RE.sub("_", card_id.strip()).strip("_")
        if cleaned:
            return f"loa-{cleaned}"
    return "loa-default"


def _extract_card_id(card: Any) -> str | None:
    if isinstance(card, str):
        return card.strip() or None
    if isinstance(card, Mapping):
        cid = card.get("card_id")
        if isinstance(cid, str) and cid.strip():
            return cid.strip()
    return None


def _split_simple_command_argv(
    cmd: str | Sequence[str],
) -> tuple[str, list[str] | None]:
    """Parse simple command strings into argv without stripping Windows backslashes."""
    if isinstance(cmd, (list, tuple)):
        argv = [str(part) for part in cmd if part is not None and str(part) != ""]
        if not argv:
            raise ValueError("cmd sequence must not be empty")
        cmd_str = " ".join(
            f'"{a}"' if any(c.isspace() for c in a) else a for a in argv
        )
        return cmd_str, argv

    if not isinstance(cmd, str) or not cmd.strip():
        raise ValueError("cmd must not be empty")
    raw = cmd.strip()
    if _SHELL_META_RE.search(raw):
        return raw, None

    tokens: list[str] = []
    cur: list[str] = []
    quote: str | None = None
    in_token = False
    i = 0
    n = len(raw)
    while i < n:
        ch = raw[i]
        if quote is not None:
            if ch == "\\" and quote == '"' and i + 1 < n and raw[i + 1] == '"':
                cur.append('"')
                i += 2
                continue
            if ch == quote:
                quote = None
            else:
                cur.append(ch)
            in_token = True
        else:
            if ch.isspace():
                if in_token:
                    tokens.append("".join(cur))
                    cur = []
                    in_token = False
            elif ch in ('"', "'"):
                quote = ch
                in_token = True
            else:
                cur.append(ch)
                in_token = True
        i += 1

    if quote is not None:
        return raw, None
    if in_token:
        tokens.append("".join(cur))
    if not tokens:
        return raw, None
    return raw, tokens


def _default_hub_py_path() -> str:
    env_hub = os.environ.get("LORDOFAGENT_CORE_HUB_PATH", "").strip()
    if env_hub:
        return env_hub
    env_rt = os.environ.get("LORDOFAGENT_RUNTIME_DIR", "").strip()
    if env_rt:
        rt_hub = Path(env_rt) / "core" / "hub.py"
        if rt_hub.is_file():
            return str(rt_hub)
    return str(Path(__file__).resolve().parent.parent / "hub.py")


@dataclass
class TerminalHandle:
    """Backend-agnostic terminal handle."""

    term_id: str
    backend: str
    cli: str | None = None
    title: str = ""
    cwd: str | None = None
    card_id: str | None = None
    launch_id: str | None = None
    shell_pid: int | None = None
    shell_pid_started_at_ms: int | None = None
    wrapper_pid: int | None = None
    wrapper_started_at_ms: int | None = None
    cli_pid: int | None = None
    cli_pid_started_at_ms: int | None = None
    wt_window_name: str | None = None
    wt_tab_title: str | None = None
    window_id_hint: str | None = None
    iterm_session_id: str | None = None
    pid: int | None = None
    process_started_at: int | str | None = None
    expected_session_key: str | None = None
    spec_path: str | None = None
    extra: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "term_id": self.term_id,
            "backend": self.backend,
            "cli": self.cli,
            "title": self.title,
            "cwd": self.cwd,
            "card_id": self.card_id,
            "launch_id": self.launch_id,
            "shell_pid": self.shell_pid,
            "shell_pid_started_at_ms": self.shell_pid_started_at_ms,
            "wrapper_pid": self.wrapper_pid,
            "wrapper_started_at_ms": self.wrapper_started_at_ms,
            "cli_pid": self.cli_pid,
            "cli_pid_started_at_ms": self.cli_pid_started_at_ms,
            "wt_window_name": self.wt_window_name,
            "wt_tab_title": self.wt_tab_title,
            "spec_path": self.spec_path,
            "extra": dict(self.extra),
        }
        if self.backend == "iterm2":
            out["window_id_hint"] = self.window_id_hint
            out["iterm_session_id"] = self.iterm_session_id
            out["pid"] = self.pid
            out["process_started_at"] = self.process_started_at
            out["expected_session_key"] = self.expected_session_key
        return out

    @classmethod
    def from_terminal_record(cls, rec: Mapping[str, Any]) -> TerminalHandle:
        backend = str(rec.get("backend") or "vscode")
        if backend not in TERMINAL_BACKENDS:
            backend = "vscode"
        raw_pid = rec.get("pid") if type(rec.get("pid")) is int else None
        if raw_pid is None and backend == "iterm2":
            if type(rec.get("wrapper_pid")) is int:
                raw_pid = rec.get("wrapper_pid")
            elif type(rec.get("shell_pid")) is int:
                raw_pid = rec.get("shell_pid")
        raw_proc_started = rec.get("process_started_at")
        if raw_proc_started is None and backend == "iterm2":
            if type(rec.get("wrapper_started_at_ms")) is int:
                raw_proc_started = rec.get("wrapper_started_at_ms")
            elif type(rec.get("shell_pid_started_at_ms")) is int:
                raw_proc_started = rec.get("shell_pid_started_at_ms")
        return cls(
            term_id=str(rec.get("term_id") or ""),
            backend=backend,
            cli=str(rec["cli"]) if isinstance(rec.get("cli"), str) else None,
            title=str(rec.get("wt_tab_title") or rec.get("label") or ""),
            card_id=str(rec["card_id"])
            if isinstance(rec.get("card_id"), str) and backend == "iterm2"
            else None,
            launch_id=str(rec["launch_id"])
            if isinstance(rec.get("launch_id"), str)
            else None,
            shell_pid=rec.get("shell_pid")
            if type(rec.get("shell_pid")) is int
            else None,
            shell_pid_started_at_ms=rec.get("shell_pid_started_at_ms")
            if type(rec.get("shell_pid_started_at_ms")) is int
            else None,
            wrapper_pid=rec.get("wrapper_pid")
            if type(rec.get("wrapper_pid")) is int
            else None,
            wrapper_started_at_ms=rec.get("wrapper_started_at_ms")
            if type(rec.get("wrapper_started_at_ms")) is int
            else None,
            cli_pid=rec.get("cli_pid") if type(rec.get("cli_pid")) is int else None,
            cli_pid_started_at_ms=rec.get("cli_pid_started_at_ms")
            if type(rec.get("cli_pid_started_at_ms")) is int
            else None,
            wt_window_name=str(rec["wt_window_name"])
            if isinstance(rec.get("wt_window_name"), str)
            else None,
            wt_tab_title=str(rec["wt_tab_title"])
            if isinstance(rec.get("wt_tab_title"), str)
            else None,
            window_id_hint=str(rec["window_id_hint"])
            if isinstance(rec.get("window_id_hint"), str)
            else None,
            iterm_session_id=str(rec["iterm_session_id"])
            if isinstance(rec.get("iterm_session_id"), str)
            else None,
            pid=raw_pid if backend == "iterm2" else None,
            process_started_at=raw_proc_started
            if (backend == "iterm2" and isinstance(raw_proc_started, (int, str)))
            else None,
            expected_session_key=str(rec["expected_session_key"])
            if isinstance(rec.get("expected_session_key"), str) and backend == "iterm2"
            else None,
        )


class TerminalBackend(ABC):
    """Abstract terminal host backend shared by VS Code, Windows Terminal, and iTerm2."""

    backend_name: str = ""
    capabilities: dict[str, bool] = {}
    fallback_warning: dict[str, Any] | None = None

    @abstractmethod
    def launch(
        self,
        card: Any,
        cmd: str | Sequence[str],
        cwd: str | Path,
        title: str,
        **kwargs: Any,
    ) -> TerminalHandle:
        """Launch a terminal session and return its TerminalHandle."""

    @abstractmethod
    def focus(self, handle: TerminalHandle, **kwargs: Any) -> dict[str, Any]:
        """Focus the terminal best-effort when requested by an explicit user action."""

    @abstractmethod
    def liveness(self, handle: TerminalHandle) -> tuple[str, int | None]:
        """Return tri-state process liveness (alive|exited|unknown, start_ms)."""

    def prefill(self, handle: TerminalHandle, text: str) -> dict[str, Any]:
        """Optional prompt prefill helper (returns unsupported descriptor by default)."""
        del handle, text
        return {
            "ok": False,
            "unsupported": True,
            "backend": self.backend_name,
            "error": "prefill_unsupported",
            "message": f"Prefill is not supported by backend {self.backend_name!r}",
        }

    def dispose(self, handle: TerminalHandle, **kwargs: Any) -> dict[str, Any]:
        """Optional programmatic close helper (returns unsupported descriptor by default)."""
        del handle, kwargs
        return {
            "ok": False,
            "unsupported": True,
            "backend": self.backend_name,
            "error": "dispose_unsupported",
            "message": f"Programmatic dispose is not supported by backend {self.backend_name!r}",
        }


class VscodeTerminalBackend(TerminalBackend):
    """VS Code integrated terminal backend (host execution handled by Extension Host)."""

    backend_name = "vscode"
    capabilities = {"prefill": False, "dispose": True}

    def launch(
        self,
        card: Any,
        cmd: str | Sequence[str],
        cwd: str | Path,
        title: str,
        **kwargs: Any,
    ) -> TerminalHandle:
        del cmd
        card_id = _extract_card_id(card)
        cli = kwargs.get("cli")
        if cli is not None:
            validate_cli(str(cli))
        clean_tid = str(kwargs.get("term_id") or f"term_{uuid.uuid4().hex[:10]}").strip()
        clean_title = str(title or clean_tid).strip() or clean_tid
        clean_cwd = str(cwd) if cwd is not None else os.getcwd()
        store: StateStore | None = kwargs.get("store")
        shell_pid = kwargs.get("shell_pid")
        shell_started = kwargs.get("shell_pid_started_at_ms")
        expected_session_key = kwargs.get("expected_session_key")
        created_by_hub = bool(kwargs.get("created_by_hub", True))
        dry_run = bool(kwargs.get("dry_run", False))

        if store is not None and not dry_run:
            reg = register_terminal(
                store,
                term_id=clean_tid,
                cli=cli,
                label=clean_title,
                created_by_hub=created_by_hub,
                shell_pid=shell_pid,
                shell_pid_started_at_ms=shell_started,
                expected_session_key=expected_session_key,
                backend="vscode",
            )
            if not reg.get("ok"):
                raise RuntimeError(reg.get("message") or "Failed to register VS Code terminal")

        return TerminalHandle(
            term_id=clean_tid,
            backend="vscode",
            cli=cli,
            title=clean_title,
            cwd=clean_cwd,
            card_id=card_id,
            shell_pid=shell_pid,
            shell_pid_started_at_ms=shell_started,
        )

    def focus(self, handle: TerminalHandle, **kwargs: Any) -> dict[str, Any]:
        store: StateStore | None = kwargs.get("store")
        if store is not None and handle.term_id:
            focus_terminal(store, term_id=handle.term_id)
        return {
            "ok": True,
            "backend": "vscode",
            "term_id": handle.term_id,
            "delegated_to_extension": True,
            "focused": False,
        }

    def liveness(self, handle: TerminalHandle) -> tuple[str, int | None]:
        pid = handle.shell_pid
        if type(pid) is not int or pid <= 0:
            return (PROCESS_UNKNOWN, None)
        try:
            plat = get_platform()
            if plat.platform_name != "win32":
                return plat.inspect_process_liveness(pid, handle.shell_pid_started_at_ms)
        except NotImplementedError:
            pass
        return proc_win.inspect_process_liveness(pid, handle.shell_pid_started_at_ms)

    def dispose(self, handle: TerminalHandle, **kwargs: Any) -> dict[str, Any]:
        store: StateStore | None = kwargs.get("store")
        expected_shell_pid = kwargs.get("expected_shell_pid")
        if store is not None and handle.term_id:
            res = close_terminal(
                store,
                term_id=handle.term_id,
                expected_shell_pid=expected_shell_pid,
            )
            return {"backend": "vscode", "disposed": bool(res.get("closed")), **res}
        return {
            "ok": True,
            "backend": "vscode",
            "disposed": True,
            "term_id": handle.term_id,
        }


class WindowsTerminalBackend(TerminalBackend):
    """External Windows Terminal backend hosting one named WT window per card."""

    backend_name = "windowsTerminal"
    capabilities = {"prefill": False, "dispose": False}

    def launch(
        self,
        card: Any,
        cmd: str | Sequence[str],
        cwd: str | Path,
        title: str,
        **kwargs: Any,
    ) -> TerminalHandle:
        raise TerminalLaunchError(
            "External terminal backend 'windowsTerminal' was removed in LordOfAgent 0.9.2; "
            "use VS Code integrated terminals instead.",
            code="external_terminal_removed",
            details={"backend": "windowsTerminal"},
        )

    def _legacy_launch_removed(
        self,
        card: Any,
        cmd: str | Sequence[str],
        cwd: str | Path,
        title: str,
        **kwargs: Any,
    ) -> TerminalHandle:
        plat = get_platform()
        env: Mapping[str, str] | None = kwargs.get("env")
        env_map = dict(os.environ if env is None else env)
        store: StateStore | None = kwargs.get("store")
        pre_state = store.load() if store is not None else None
        cli = kwargs.get("cli")
        card_id = _extract_card_id(card)
        cmd_str, cmd_argv = _split_simple_command_argv(cmd)

        wt_dig = compute_content_digest(cmd_str)
        wt_op_dig = compute_operation_digest(
            action="wt_launch",
            destination=str(cli or ""),
            resources={
                "cmd_digest": wt_dig,
                "backend": "windowsTerminal",
                "card_id": str(card_id or ""),
                "expected_session_key": str(kwargs.get("expected_session_key") or ""),
            },
        )
        caller_ident = resolve_caller(
            action="wt_launch",
            target=str(cli or ""),
            content_digest=wt_dig,
            operation_digest=wt_op_dig,
            env=env_map,
            state=pre_state,
            proc_map=kwargs.get("proc_map"),
            get_ancestors=kwargs.get("get_ancestors"),
            cmdline_fn=kwargs.get("cmdline_fn"),
            ui_verify_fn=kwargs.get("ui_verify_fn"),
            requested_by=kwargs.get("requested_by"),
        )
        check_reviewer_non_escalation(
            caller_ident.caller_role,
            action="wt_launch",
            caller_task_id=caller_ident.caller_task_id,
        )
        if caller_ident.caller != "human":
            raise PolicyDeniedError(
                "wt_launch denied: only human callers may launch Windows Terminal sessions "
                f"(caller={caller_ident.caller!r}, source={caller_ident.source!r})",
                details={"caller_identity": caller_ident.to_dict()},
            )

        wt_exe = kwargs.get("wt_exe") or plat.find_external_terminal_exe(env=env)
        if not wt_exe:
            raise WtMissingError(
                "Windows Terminal (wt.exe) was not found on PATH or in %LOCALAPPDATA%\\Microsoft\\WindowsApps\\wt.exe"
            )

        if cli is not None:
            validate_cli(str(cli))
        clean_tid = str(kwargs.get("term_id") or f"term_{uuid.uuid4().hex[:10]}").strip()
        if not clean_tid:
            raise ValueError("term_id must not be empty")
        clean_launch_id = str(
            kwargs.get("launch_id") or f"lnch_{uuid.uuid4().hex[:12]}"
        ).strip()
        clean_title = str(title or clean_tid).strip() or clean_tid
        clean_cwd = str(Path(str(cwd)).expanduser()) if cwd is not None else os.getcwd()
        wt_window_name = str(
            kwargs.get("wt_window_name") or sanitize_wt_window_name(card_id)
        ).strip()

        prelude = str(kwargs.get("prelude") or "")
        expected_session_key = kwargs.get("expected_session_key")
        if isinstance(expected_session_key, str):
            expected_session_key = expected_session_key.strip() or None
        created_by_hub = bool(kwargs.get("created_by_hub", True))
        dry_run = bool(kwargs.get("dry_run", False))

        state_dir = (
            store.state_dir
            if store is not None
            else resolve_state_dir(kwargs.get("state_dir"))
        )
        hub_py = str(kwargs.get("hub_py") or _default_hub_py_path())
        python_exe = str(kwargs.get("python_exe") or sys.executable)

        env_overrides: dict[str, Any] = {}
        raw_overrides = kwargs.get("env_overrides")
        stripped_upper = {k.upper() for k in STRIPPED_UI_AUTH_ENV_VARS}
        if isinstance(raw_overrides, Mapping):
            for k, v in raw_overrides.items():
                key_str = str(k)
                if key_str.upper() in stripped_upper:
                    if v is None:
                        env_overrides[key_str] = None
                    continue
                env_overrides[key_str] = None if v is None else str(v)

        if dry_run:
            import hashlib

            wrapper_sha8 = hashlib.sha256(
                plat.build_wt_wrapper_script().encode("utf-8")
            ).hexdigest()[:8]
            wrapper_path = state_dir / "bin" / f"wt_wrapper_{wrapper_sha8}.ps1"
        else:
            wrapper_path = plat.materialize_wt_wrapper(state_dir)
        launches_dir = state_dir / "launches"
        if not dry_run:
            launches_dir.mkdir(parents=True, exist_ok=True)
        spec_path = launches_dir / f"{clean_launch_id}.json"

        spec_payload: dict[str, Any] = {
            "term_id": clean_tid,
            "launch_id": clean_launch_id,
            "backend": "windowsTerminal",
            "card_id": card_id,
            "cli": cli,
            "cmd": cmd_str,
            "cmd_argv": cmd_argv,
            "prelude": prelude,
            "cwd": clean_cwd,
            "title": clean_title,
            "wt_window_name": wt_window_name,
            "hub_py": hub_py,
            "python_exe": python_exe,
            "state_dir": str(state_dir),
            "env_overrides": env_overrides,
            "expected_session_key": expected_session_key,
        }

        if store is not None and not dry_run:
            reg = register_terminal(
                store,
                term_id=clean_tid,
                cli=cli,
                label=clean_title,
                created_by_hub=created_by_hub,
                expected_session_key=expected_session_key,
                backend="windowsTerminal",
                launch_id=clean_launch_id,
                wt_window_name=wt_window_name,
                wt_tab_title=clean_title,
            )
            if not reg.get("ok"):
                raise RuntimeError(
                    reg.get("message") or f"Failed to pre-register terminal {clean_tid}"
                )

        args = plat.build_external_terminal_args(
            wt_window_name=wt_window_name,
            title=clean_title,
            cwd=clean_cwd,
            wrapper_script_path=wrapper_path,
            spec_path=spec_path,
            wt_exe=wt_exe,
        )

        launch_res: dict[str, Any] = {"ok": True, "dry_run": dry_run, "args": args}
        if not dry_run:
            for ui_var in STRIPPED_UI_AUTH_ENV_VARS:
                env_overrides.setdefault(ui_var, None)
            atomic_write_json(spec_path, spec_payload)
            safe_env = strip_ui_auth_env(dict(env_map))
            launch_res = plat.launch_external_terminal(
                wt_window_name=wt_window_name,
                title=clean_title,
                cwd=clean_cwd,
                wrapper_script_path=wrapper_path,
                spec_path=spec_path,
                env=safe_env,
                wt_exe=wt_exe,
            )
            if not launch_res.get("ok"):
                atomic_remove(spec_path)
                if store is not None:
                    if expected_session_key:
                        mark_reopen_failed(
                            store,
                            session_key=expected_session_key,
                            term_id=clean_tid,
                            reason="launch_failed",
                        )
                    else:
                        close_terminal(store, term_id=clean_tid)
                raise RuntimeError(
                    launch_res.get("message") or "Failed to launch Windows Terminal"
                )

        return TerminalHandle(
            term_id=clean_tid,
            backend="windowsTerminal",
            cli=cli,
            title=clean_title,
            cwd=clean_cwd,
            card_id=card_id,
            launch_id=clean_launch_id,
            wt_window_name=wt_window_name,
            wt_tab_title=clean_title,
            spec_path=str(spec_path),
            extra={
                "args": args,
                "wt_exe": wt_exe,
                "wrapper_path": str(wrapper_path),
                "launch_result": launch_res,
            },
        )

    def focus(
        self,
        handle: TerminalHandle,
        *,
        card_tab_titles: Sequence[str] | None = None,
        tab_index: int | None = None,
        env: Mapping[str, str] | None = None,
        proc_map: dict[int, tuple[int, str]] | None = None,
        enum_wt_windows_fn: Callable[[], list[dict[str, Any]]] | None = None,
        focus_hwnd_fn: Callable[[int], dict[str, Any]] | None = None,
        run_wt_fn: Callable[[list[str]], tuple[int, str, str]] | None = None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        store: StateStore | None = kwargs.get("store")
        if store is not None and handle.term_id:
            focus_terminal(store, term_id=handle.term_id)
        return get_platform().focus_external_terminal_best_effort(
            wt_window_name=handle.wt_window_name,
            wt_tab_title=handle.wt_tab_title,
            title=handle.title,
            card_tab_titles=card_tab_titles,
            tab_index=tab_index,
            env=env,
            proc_map=proc_map,
            enum_wt_windows_fn=enum_wt_windows_fn,
            focus_hwnd_fn=focus_hwnd_fn,
            run_wt_fn=run_wt_fn,
        )

    def liveness(self, handle: TerminalHandle) -> tuple[str, int | None]:
        if handle.wrapper_pid is not None:
            pid = handle.wrapper_pid
            started = (
                handle.wrapper_started_at_ms
                if handle.wrapper_started_at_ms is not None
                else handle.shell_pid_started_at_ms
            )
        else:
            pid = handle.shell_pid
            started = handle.shell_pid_started_at_ms
        if type(pid) is not int or pid <= 0:
            return (PROCESS_UNKNOWN, None)
        return proc_win.inspect_process_liveness(pid, started)


def check_launch_id_registered(
    store: StateStore | None, launch_id: str
) -> dict[str, Any]:
    """Inspect Hub state for an existing terminal holding launch_id before any retry."""
    clean_lid = str(launch_id or "").strip()
    if store is None or not clean_lid:
        return {
            "checked": store is not None,
            "registered": False,
            "process_registered": False,
            "term_id": None,
            "terminal": None,
        }
    state = store.load()
    terminals = state.get("terminals", {})
    if isinstance(terminals, Mapping):
        for tid, trec in sorted(terminals.items()):
            if not isinstance(trec, Mapping):
                continue
            if trec.get("launch_id") == clean_lid and not trec.get("closed"):
                has_proc = any(
                    type(trec.get(k)) is int and trec.get(k) > 0
                    for k in ("wrapper_pid", "shell_pid", "cli_pid", "pid")
                ) or bool(trec.get("session_key")) or bool(trec.get("iterm_session_id"))
                return {
                    "checked": True,
                    "registered": True,
                    "process_registered": has_proc,
                    "term_id": str(tid),
                    "terminal": dict(trec),
                }
    return {
        "checked": True,
        "registered": False,
        "process_registered": False,
        "term_id": None,
        "terminal": None,
    }


def _find_card_iterm2_candidates(
    state: Mapping[str, Any], card_id: str | None
) -> list[dict[str, str]]:
    """Collect open iterm2 terminals belonging to card_id that have an iterm_session_id."""
    if not isinstance(card_id, str) or not card_id.strip():
        return []
    clean_cid = card_id.strip()
    terminals = state.get("terminals", {})
    if not isinstance(terminals, Mapping):
        return []

    card_term_ids: set[str] = set()
    card_skeys: set[str] = set()
    cards = state.get("cards", [])
    if isinstance(cards, list):
        for card in cards:
            if isinstance(card, Mapping) and card.get("card_id") == clean_cid:
                for m in card.get("members") or ():
                    if isinstance(m, str):
                        if m.startswith("term:"):
                            card_term_ids.add(m[5:])
                        else:
                            card_skeys.add(m)
                break

    sessions = state.get("sessions", {})
    if isinstance(sessions, Mapping):
        for skey in card_skeys:
            srec = sessions.get(skey)
            if isinstance(srec, Mapping) and isinstance(srec.get("term_id"), str):
                card_term_ids.add(srec["term_id"])

    out: list[dict[str, str]] = []
    for tid, trec in sorted(terminals.items()):
        if not isinstance(trec, Mapping) or trec.get("closed"):
            continue
        if trec.get("backend") != "iterm2":
            continue
        belongs = (
            trec.get("card_id") == clean_cid
            or tid in card_term_ids
            or (isinstance(trec.get("session_key"), str) and trec["session_key"] in card_skeys)
        )
        if not belongs:
            continue
        iterm_sid = trec.get("iterm_session_id")
        if isinstance(iterm_sid, str) and iterm_sid.strip():
            out.append(
                {
                    "term_id": str(tid),
                    "iterm_session_id": iterm_sid.strip(),
                    "window_id_hint": str(trec.get("window_id_hint") or "").strip(),
                }
            )
    return out


class ITerm2TerminalBackend(TerminalBackend):
    """macOS iTerm2 terminal backend using fixed on run argv AppleScript + POSIX launcher."""

    backend_name = "iterm2"
    capabilities = {"prefill": False, "dispose": False, "auto_yield": False}

    def __init__(self, *, platform: PlatformBackend | None = None) -> None:
        self._platform = platform

    def _resolve_darwin_platform(self, override: PlatformBackend | None = None) -> PlatformBackend:
        if override is not None:
            return override
        if self._platform is not None:
            return self._platform
        return get_platform()

    def launch(
        self,
        card: Any,
        cmd: str | Sequence[str],
        cwd: str | Path,
        title: str,
        **kwargs: Any,
    ) -> TerminalHandle:
        raise TerminalLaunchError(
            "External terminal backend 'iterm2' was removed in LordOfAgent 0.9.2; "
            "use VS Code integrated terminals instead.",
            code="external_terminal_removed",
            details={"backend": "iterm2"},
        )

    def _legacy_launch_removed(
        self,
        card: Any,
        cmd: str | Sequence[str],
        cwd: str | Path,
        title: str,
        **kwargs: Any,
    ) -> TerminalHandle:
        plat = self._resolve_darwin_platform(kwargs.get("platform"))
        env: Mapping[str, str] | None = kwargs.get("env")
        env_map = dict(os.environ if env is None else env)
        store: StateStore | None = kwargs.get("store")
        pre_state = store.load() if store is not None else None
        cli = kwargs.get("cli")
        card_id = _extract_card_id(card)
        cmd_str, cmd_argv = _split_simple_command_argv(cmd)

        eff_proc_map = kwargs.get("proc_map")
        eff_get_ancestors = kwargs.get("get_ancestors")
        has_token_or_task = bool(
            (env_map.get("LORDOFAGENT_UI_AUTH_URL") and env_map.get("LORDOFAGENT_UI_AUTH_TOKEN"))
            or env_map.get("LORDOFAGENT_TASK_ID")
        )
        if plat.platform_name != "win32" and not has_token_or_task:
            if eff_proc_map is None:
                eff_proc_map = plat.snapshot_process_map()
            if eff_get_ancestors is None:
                eff_get_ancestors = lambda: plat.parent_pid_chain()

        it_dig = compute_content_digest(cmd_str)
        it_op_dig = compute_operation_digest(
            action="wt_launch",
            destination=str(cli or ""),
            resources={
                "cmd_digest": it_dig,
                "backend": "iterm2",
                "card_id": str(card_id or ""),
                "expected_session_key": str(kwargs.get("expected_session_key") or ""),
            },
        )
        caller_ident = resolve_caller(
            action="wt_launch",
            target=str(cli or ""),
            content_digest=it_dig,
            operation_digest=it_op_dig,
            env=env_map,
            state=pre_state,
            proc_map=eff_proc_map,
            get_ancestors=eff_get_ancestors,
            cmdline_fn=kwargs.get("cmdline_fn"),
            ui_verify_fn=kwargs.get("ui_verify_fn"),
            requested_by=kwargs.get("requested_by"),
        )
        check_reviewer_non_escalation(
            caller_ident.caller_role,
            action="wt_launch",
            caller_task_id=caller_ident.caller_task_id,
        )
        if caller_ident.caller != "human":
            raise PolicyDeniedError(
                "iterm2_launch denied: only human callers may launch iTerm2 sessions "
                f"(caller={caller_ident.caller!r}, source={caller_ident.source!r})",
                details={"caller_identity": caller_ident.to_dict()},
            )

        if plat.platform_name != "darwin":
            fb_warn = {
                "code": "unsupported_platform_terminal_host",
                "requested_host": "iterm2",
                "resolved_host": "vscode",
                "platform": plat.platform_name,
                "message": f"Terminal host 'iterm2' is macOS-only (active platform={plat.platform_name}); falling back to 'vscode'.",
            }
            if kwargs.get("fallback_on_missing", True):
                vs_handle = VscodeTerminalBackend().launch(
                    card, cmd, cwd, title, **kwargs
                )
                vs_handle.extra["fallback_warning"] = fb_warn
                return vs_handle
            raise TerminalLaunchError(
                fb_warn["message"], code=fb_warn["code"], details=fb_warn
            )

        iterm_app = kwargs.get("iterm_app") or plat.find_external_terminal_exe(env=env)
        if not iterm_app:
            miss_warn = {
                "code": "iterm2_missing",
                "requested_host": "iterm2",
                "resolved_host": "vscode",
                "platform": "darwin",
                "message": "iTerm2 (/Applications/iTerm.app) was not found; falling back to 'vscode'.",
            }
            if kwargs.get("fallback_on_missing", True):
                vs_handle = VscodeTerminalBackend().launch(
                    card, cmd, cwd, title, **kwargs
                )
                vs_handle.extra["fallback_warning"] = miss_warn
                return vs_handle
            raise ITerm2MissingError(miss_warn["message"], details=miss_warn)

        if cli is not None:
            validate_cli(str(cli))
        clean_tid = str(kwargs.get("term_id") or f"term_{uuid.uuid4().hex[:10]}").strip()
        if not clean_tid:
            raise ValueError("term_id must not be empty")
        clean_launch_id = str(
            kwargs.get("launch_id") or f"lnch_{uuid.uuid4().hex[:12]}"
        ).strip()
        clean_title = str(title or clean_tid).strip() or clean_tid
        clean_cwd = str(cwd) if cwd is not None else os.getcwd()
        expected_session_key = kwargs.get("expected_session_key")
        if isinstance(expected_session_key, str):
            expected_session_key = expected_session_key.strip() or None
        created_by_hub = bool(kwargs.get("created_by_hub", True))
        dry_run = bool(kwargs.get("dry_run", False))

        state_dir = (
            store.state_dir
            if store is not None
            else resolve_state_dir(kwargs.get("state_dir"))
        )
        hub_py = str(kwargs.get("hub_py") or _default_hub_py_path())
        python_exe = str(kwargs.get("python_exe") or sys.executable)

        env_overrides: dict[str, Any] = {}
        raw_overrides = kwargs.get("env_overrides")
        stripped_upper = {k.upper() for k in STRIPPED_UI_AUTH_ENV_VARS}
        if isinstance(raw_overrides, Mapping):
            for k, v in raw_overrides.items():
                key_str = str(k)
                if key_str.upper() in stripped_upper:
                    if v is None:
                        env_overrides[key_str] = None
                    continue
                env_overrides[key_str] = None if v is None else str(v)

        exec_fn = kwargs.get("exec_fn")
        enum_sessions_fn = kwargs.get("enum_sessions_fn")
        timeout = float(kwargs.get("timeout", 10.0))

        card_lock = _get_iterm2_card_lock(state_dir, card_id)
        with card_lock:
            if dry_run:
                launcher_src = (
                    plat.build_posix_launcher_script()
                    if isinstance(plat, DarwinPlatform)
                    else plat.build_interactive_wrapper_script()
                )
                wrapper_sha8 = hashlib.sha256(launcher_src.encode("utf-8")).hexdigest()[:8]
                wrapper_path = Path(state_dir) / "bin" / f"term_wrapper_{wrapper_sha8}.sh"
            else:
                wrapper_path = (
                    plat.materialize_posix_launcher(state_dir)
                    if isinstance(plat, DarwinPlatform)
                    else plat.materialize_interactive_wrapper(state_dir)
                )

            launches_dir = Path(state_dir) / "launches"
            if not dry_run:
                launches_dir.mkdir(parents=True, exist_ok=True)
            spec_path = launches_dir / f"{clean_launch_id}.json"

            spec_payload: dict[str, Any] = {
                "term_id": clean_tid,
                "launch_id": clean_launch_id,
                "backend": "iterm2",
                "card_id": card_id,
                "cli": cli,
                "cmd": cmd_str,
                "cmd_argv": cmd_argv,
                "cwd": clean_cwd,
                "title": clean_title,
                "hub_py": hub_py,
                "python_exe": python_exe,
                "state_dir": str(state_dir),
                "env_overrides": env_overrides,
                "expected_session_key": expected_session_key,
            }

            reuse_window_id: str | None = None
            if not dry_run and store is not None and card_id is not None:
                cur_state = store.load()
                candidates = _find_card_iterm2_candidates(cur_state, card_id)
                if candidates:
                    if enum_sessions_fn is not None:
                        live_list = list(enum_sessions_fn())
                        enum_res = {"ok": True, "sessions": live_list}
                    elif isinstance(plat, DarwinPlatform):
                        enum_res = plat.enumerate_iterm2_sessions(
                            exec_fn=exec_fn, env=strip_ui_auth_env(dict(env_map))
                        )
                    else:
                        enum_res = {"ok": False, "sessions": []}
                    if enum_res.get("error") == "automation_permission_denied":
                        raise AutomationPermissionDeniedError(
                            enum_res.get("message") or "Automation permission denied (-1743)",
                            details=enum_res,
                        )
                    live_by_sid = {
                        str(s.get("iterm_session_id") or ""): str(s.get("window_id") or "")
                        for s in (enum_res.get("sessions") or ())
                        if isinstance(s, Mapping)
                    }
                    for cand in candidates:
                        live_wid = live_by_sid.get(cand["iterm_session_id"])
                        if live_wid:
                            reuse_window_id = live_wid
                            break

            args = plat.build_external_terminal_args(
                wt_window_name="",
                title=clean_title,
                cwd=clean_cwd,
                wrapper_script_path=wrapper_path,
                spec_path=spec_path,
                wt_exe=iterm_app,
                **(
                    {
                        "launch_id": clean_launch_id,
                        "state_dir": str(state_dir),
                        "python_exe": python_exe,
                        "window_id_hint": reuse_window_id,
                    }
                    if isinstance(plat, DarwinPlatform)
                    else {}
                ),
            )

            window_id_hint: str | None = reuse_window_id
            iterm_session_id: str | None = None
            launch_res: dict[str, Any] = {"ok": True, "dry_run": dry_run, "args": args}

            if not dry_run:
                if store is not None:
                    reg = register_terminal(
                        store,
                        term_id=clean_tid,
                        cli=cli,
                        label=clean_title,
                        created_by_hub=created_by_hub,
                        expected_session_key=expected_session_key,
                        backend="iterm2",
                        launch_id=clean_launch_id,
                        card_id=card_id,
                        window_id_hint=reuse_window_id,
                    )
                    if not reg.get("ok"):
                        raise RuntimeError(
                            reg.get("message") or f"Failed to pre-register terminal {clean_tid}"
                        )

                for ui_var in STRIPPED_UI_AUTH_ENV_VARS:
                    env_overrides.setdefault(ui_var, None)
                atomic_write_json(spec_path, spec_payload)
                safe_env = strip_ui_auth_env(dict(env_map))

                launch_cmd = args[-1] if args else ""
                # UNVERIFIED-ON-MAC: iTerm2 session spawn and launch receipt handling via osascript
                if isinstance(plat, DarwinPlatform):
                    launch_res = plat.launch_iterm2_session(
                        launch_cmd=launch_cmd,
                        window_id_hint=reuse_window_id,
                        exec_fn=exec_fn,
                        env=safe_env,
                        timeout=timeout,
                    )
                    if (
                        not launch_res.get("ok")
                        and reuse_window_id is not None
                        and launch_res.get("error") == "window_not_found"
                    ):
                        # Confirmed window closed between enumeration and tab creation; open fresh window once.
                        launch_res = plat.launch_iterm2_session(
                            launch_cmd=launch_cmd,
                            window_id_hint=None,
                            exec_fn=exec_fn,
                            env=safe_env,
                            timeout=timeout,
                        )
                else:
                    launch_res = plat.launch_external_terminal(
                        wt_window_name="",
                        title=clean_title,
                        cwd=clean_cwd,
                        wrapper_script_path=wrapper_path,
                        spec_path=spec_path,
                        env=safe_env,
                        wt_exe=iterm_app,
                    )

                if not launch_res.get("ok"):
                    err_code = str(launch_res.get("error") or "")
                    if err_code == "automation_permission_denied":
                        atomic_remove(spec_path)
                        if store is not None:
                            if expected_session_key:
                                mark_reopen_failed(
                                    store,
                                    session_key=expected_session_key,
                                    term_id=clean_tid,
                                    reason="automation_permission_denied",
                                )
                            else:
                                close_terminal(store, term_id=clean_tid)
                        raise AutomationPermissionDeniedError(
                            launch_res.get("message")
                            or "macOS Automation permission denied (-1743)",
                            details=launch_res,
                        )

                    # Timeout or unclear receipt: ALWAYS inspect launch_id in Hub state first;
                    # NEVER retry launch and NEVER fall back to vscode (no second writer!).
                    lid_status = check_launch_id_registered(store, clean_launch_id)
                    raise LaunchReceiptUnclearError(
                        "iTerm2 launch timed out or returned an unclear receipt; "
                        f"checked launch_id={clean_launch_id!r} (registered={lid_status['registered']}, "
                        f"process_registered={lid_status['process_registered']}) and refused retry/fallback.",
                        details={
                            "launch_id": clean_launch_id,
                            "term_id": clean_tid,
                            "launch_id_checked": True,
                            "launch_registered": lid_status["registered"],
                            "process_registered": lid_status["process_registered"],
                            "retry_blocked": True,
                            "fallback_blocked": True,
                            "launch_result": launch_res,
                        },
                    )

                window_id_hint = str(launch_res.get("window_id") or "") or None
                iterm_session_id = str(launch_res.get("iterm_session_id") or "") or None
                if store is not None:
                    register_terminal(
                        store,
                        term_id=clean_tid,
                        backend="iterm2",
                        launch_id=clean_launch_id,
                        card_id=card_id,
                        window_id_hint=window_id_hint,
                        iterm_session_id=iterm_session_id,
                    )

        persisted_pid: int | None = None
        persisted_started: int | str | None = None
        persisted_wrapper_pid: int | None = None
        persisted_wrapper_started: int | None = None
        if not dry_run and store is not None:
            final_trec = store.load().get("terminals", {}).get(clean_tid)
            if isinstance(final_trec, Mapping):
                if type(final_trec.get("wrapper_pid")) is int:
                    persisted_wrapper_pid = final_trec["wrapper_pid"]
                if type(final_trec.get("wrapper_started_at_ms")) is int:
                    persisted_wrapper_started = final_trec["wrapper_started_at_ms"]
                if type(final_trec.get("pid")) is int:
                    persisted_pid = final_trec["pid"]
                elif persisted_wrapper_pid is not None:
                    persisted_pid = persisted_wrapper_pid
                if isinstance(final_trec.get("process_started_at"), (int, str)):
                    persisted_started = final_trec["process_started_at"]
                elif persisted_wrapper_started is not None:
                    persisted_started = persisted_wrapper_started

        return TerminalHandle(
            term_id=clean_tid,
            backend="iterm2",
            cli=cli,
            title=clean_title,
            cwd=clean_cwd,
            card_id=card_id,
            launch_id=clean_launch_id,
            shell_pid=persisted_wrapper_pid,
            shell_pid_started_at_ms=persisted_wrapper_started,
            wrapper_pid=persisted_wrapper_pid,
            wrapper_started_at_ms=persisted_wrapper_started,
            window_id_hint=window_id_hint,
            iterm_session_id=iterm_session_id,
            pid=persisted_pid,
            process_started_at=persisted_started,
            expected_session_key=expected_session_key,
            spec_path=str(spec_path),
            extra={
                "args": launch_res.get("args", args),
                "iterm_app": iterm_app,
                "wrapper_path": str(wrapper_path),
                "tab_index": launch_res.get("tab_index"),
                "launch_result": launch_res,
            },
        )

    def focus(
        self,
        handle: TerminalHandle,
        *,
        env: Mapping[str, str] | None = None,
        exec_fn: Callable[..., Any] | None = None,
        enum_sessions_fn: Callable[[], list[dict[str, Any]]] | None = None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        store: StateStore | None = kwargs.get("store")
        if store is not None and handle.term_id:
            focus_terminal(store, term_id=handle.term_id)

        target_sid = (
            kwargs.get("iterm_session_id") or handle.iterm_session_id or ""
        ).strip()
        win_hint = handle.window_id_hint
        if not target_sid and store is not None and handle.term_id:
            trec = store.load().get("terminals", {}).get(handle.term_id)
            if isinstance(trec, Mapping):
                target_sid = str(trec.get("iterm_session_id") or "").strip()
                if not win_hint and isinstance(trec.get("window_id_hint"), str):
                    win_hint = trec["window_id_hint"]

        if not target_sid:
            return {
                "ok": False,
                "backend": "iterm2",
                "term_id": handle.term_id,
                "error": "terminal_not_located",
                "reason": "terminal_not_located",
                "message": "终端未定位",
            }

        if enum_sessions_fn is not None:
            live = [
                s
                for s in enum_sessions_fn()
                if isinstance(s, Mapping)
                and str(s.get("iterm_session_id") or "").strip() == target_sid
            ]
            if not live:
                return {
                    "ok": False,
                    "backend": "iterm2",
                    "term_id": handle.term_id,
                    "iterm_session_id": target_sid,
                    "error": "terminal_not_located",
                    "reason": "terminal_not_located",
                    "message": "终端未定位",
                }
            win_hint = str(live[0].get("window_id") or win_hint or "").strip() or None

        plat = self._resolve_darwin_platform(kwargs.get("platform"))
        if isinstance(plat, DarwinPlatform):
            # UNVERIFIED-ON-MAC: iTerm2 focus by re-enumerated iterm_session_id
            res = plat.focus_iterm2_session(
                iterm_session_id=target_sid,
                window_id_hint=win_hint,
                exec_fn=exec_fn,
                env=env,
            )
        else:
            res = plat.focus_external_terminal_best_effort(
                env=env,
            )

        res.setdefault("term_id", handle.term_id)
        if res.get("ok") and store is not None and handle.term_id:
            new_wid = str(res.get("window_id") or "").strip()
            if new_wid and new_wid != (handle.window_id_hint or ""):
                register_terminal(
                    store,
                    term_id=handle.term_id,
                    window_id_hint=new_wid,
                )
        return res

    def liveness(self, handle: TerminalHandle) -> tuple[str, int | None]:
        pid = (
            handle.wrapper_pid
            if handle.wrapper_pid is not None
            else (handle.pid if handle.pid is not None else handle.shell_pid)
        )
        started: int | None = None
        if type(handle.wrapper_started_at_ms) is int:
            started = handle.wrapper_started_at_ms
        elif type(handle.process_started_at) is int:
            started = handle.process_started_at
        elif type(handle.shell_pid_started_at_ms) is int:
            started = handle.shell_pid_started_at_ms
        if type(pid) is not int or pid <= 0:
            return (PROCESS_UNKNOWN, None)
        plat = self._resolve_darwin_platform()
        return plat.inspect_process_liveness(pid, started)


def get_terminal_backend(
    backend_name: str | None = None,
    *,
    platform: PlatformBackend | None = None,
    env: Mapping[str, str] | None = None,
    check_available: bool = True,
) -> TerminalBackend:
    """Return a TerminalBackend for 'vscode', 'windowsTerminal', or 'iterm2' with platform fallback."""
    name = "vscode" if backend_name is None else validate_terminal_backend(backend_name)
    if name == "vscode":
        return VscodeTerminalBackend()

    plat = platform
    if plat is None:
        try:
            plat = get_platform()
        except NotImplementedError:
            plat = None
    plat_name = plat.platform_name if plat is not None else sys.platform

    if name == "windowsTerminal":
        if plat_name != "win32":
            fb = VscodeTerminalBackend()
            fb.fallback_warning = {
                "code": "unsupported_platform_terminal_host",
                "requested_host": "windowsTerminal",
                "resolved_host": "vscode",
                "platform": plat_name,
                "message": (
                    f"Terminal host 'windowsTerminal' is Windows-only "
                    f"(active platform={plat_name}); falling back to 'vscode'."
                ),
            }
            return fb
        return WindowsTerminalBackend()

    if name == "iterm2":
        if plat_name != "darwin":
            fb = VscodeTerminalBackend()
            fb.fallback_warning = {
                "code": "unsupported_platform_terminal_host",
                "requested_host": "iterm2",
                "resolved_host": "vscode",
                "platform": plat_name,
                "message": (
                    f"Terminal host 'iterm2' is macOS-only "
                    f"(active platform={plat_name}); falling back to 'vscode'."
                ),
            }
            return fb
        if check_available and plat is not None:
            iterm_app = plat.find_external_terminal_exe(env=env)
            if not iterm_app:
                fb = VscodeTerminalBackend()
                fb.fallback_warning = {
                    "code": "iterm2_missing",
                    "requested_host": "iterm2",
                    "resolved_host": "vscode",
                    "platform": "darwin",
                    "message": "iTerm2 (/Applications/iTerm.app) was not found; falling back to 'vscode'.",
                }
                return fb
        return ITerm2TerminalBackend(platform=plat)

    return VscodeTerminalBackend()
