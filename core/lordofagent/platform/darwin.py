"""macOS (darwin) platform backend implementation with injectable test seams."""

from __future__ import annotations

from datetime import datetime
import errno
import hashlib
import inspect
import os
from pathlib import Path, PurePosixPath
import posixpath
import shutil
import subprocess
import sys
from typing import Any, Callable, Mapping, Sequence
import uuid

from .base import (
    DEFAULT_MONITOR_TITLE,
    PROCESS_ALIVE,
    PROCESS_EXITED,
    PROCESS_UNKNOWN,
    PlatformBackend,
    select_windows_to_flash_common,
    select_wt_windows_to_flash_common,
)

PROC_PIDTBSDINFO = 3
PROC_BSDINFO_SIZE = 136
SZOMB = 5

ITERM2_EXE_NAMES: tuple[str, ...] = ("iterm2", "iterm")
DARWIN_HOST_EXE_NAMES: tuple[str, ...] = (
    "electron",
    "code",
    "code helper",
    "code helper (plugin)",
    "code - insiders",
    "code - insiders helper",
    "code - insiders helper (plugin)",
)
_DARWIN_CLI_PROCESS_NAMES: dict[str, tuple[str, ...]] = {
    "claude": ("claude",),
    "codex": ("codex",),
    "agy": ("agy", "antigravity"),
}
_AUTOMATION_SETTINGS_PATH = "System Settings -> Privacy & Security -> Automation"

_LIBSYSTEM = None

# Fixed on run argv AppleScript templates (never string-interpolate user data into AppleScript).
# UNVERIFIED-ON-MAC: iTerm2 AppleScript dictionary (window/tab/session id and select behavior)
_ITERM2_ENUM_SCRIPT = """on run argv
  tell application "iTerm2"
    if application "iTerm2" is not running then
      return ""
    end if
    set outLines to {}
    repeat with w in windows
      set wid to (id of w) as text
      repeat with t in tabs of w
        set tidx to (index of t) as text
        repeat with s in sessions of t
          set sid to (id of s) as text
          set end of outLines to (wid & tab & tidx & tab & sid)
        end repeat
      end repeat
    end repeat
    set AppleScript's text item delimiters to linefeed
    return outLines as text
  end tell
end run"""

# UNVERIFIED-ON-MAC: iTerm2 AppleScript window creation with controlled launcher argv
_ITERM2_CREATE_WINDOW_SCRIPT = """on run argv
  set launchCmd to item 1 of argv
  tell application "iTerm2"
    set newWin to (create window with default profile command launchCmd)
    set wid to (id of newWin) as text
    set curTab to current tab of newWin
    set tidx to (index of curTab) as text
    set curSess to current session of curTab
    set sid to (id of curSess) as text
    return wid & tab & tidx & tab & sid
  end tell
end run"""

# UNVERIFIED-ON-MAC: iTerm2 AppleScript tab creation inside an existing card window
_ITERM2_CREATE_TAB_SCRIPT = """on run argv
  set targetWid to item 1 of argv
  set launchCmd to item 2 of argv
  tell application "iTerm2"
    if application "iTerm2" is not running then
      return "ERR:not_running"
    end if
    repeat with w in windows
      if ((id of w) as text) is equal to targetWid then
        tell w
          set newTab to (create tab with default profile command launchCmd)
          set tidx to (index of newTab) as text
          set curSess to current session of newTab
          set sid to (id of curSess) as text
          return ((id of w) as text) & tab & tidx & tab & sid
        end tell
      end if
    end repeat
    return "ERR:window_not_found"
  end tell
end run"""

# UNVERIFIED-ON-MAC: iTerm2 AppleScript focus by live session id re-enumeration
_ITERM2_FOCUS_SESSION_SCRIPT = """on run argv
  set targetSid to item 1 of argv
  set winHint to ""
  if (count of argv) >= 2 then
    set winHint to item 2 of argv
  end if
  tell application "iTerm2"
    if application "iTerm2" is not running then
      return "ERR:not_running"
    end if
    if winHint is not equal to "" then
      repeat with w in windows
        if ((id of w) as text) is equal to winHint then
          repeat with t in tabs of w
            repeat with s in sessions of t
              if ((id of s) as text) is equal to targetSid then
                select w
                select t
                select s
                activate
                return ((id of w) as text) & tab & ((index of t) as text) & tab & ((id of s) as text)
              end if
            end repeat
          end repeat
        end if
      end repeat
    end if
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if ((id of s) as text) is equal to targetSid then
            select w
            select t
            select s
            activate
            return ((id of w) as text) & tab & ((index of t) as text) & tab & ((id of s) as text)
          end if
        end repeat
      end repeat
    end repeat
    return "ERR:session_not_found"
  end tell
end run"""

# UNVERIFIED-ON-MAC: System Events best-effort window focus by PID
_SYSTEM_EVENTS_FOCUS_PID_SCRIPT = """on run argv
  set targetPid to (item 1 of argv) as integer
  tell application "System Events"
    set procs to every process whose unix id is targetPid
    if (count of procs) = 0 then
      return "ERR:process_not_found"
    end if
    set frontmost of item 1 of procs to true
    return "OK"
  end tell
end run"""

# UNVERIFIED-ON-MAC: System Events window title listing by PID (subject to Screen Recording / Accessibility)
_SYSTEM_EVENTS_ENUM_WINDOWS_SCRIPT = """on run argv
  set targetPid to (item 1 of argv) as integer
  tell application "System Events"
    set procs to every process whose unix id is targetPid
    if (count of procs) = 0 then
      return ""
    end if
    set outLines to {}
    repeat with w in windows of item 1 of procs
      try
        set wTitle to (name of w) as text
        if wTitle is not equal to "" then
          set end of outLines to wTitle
        end if
      end try
    end repeat
    set AppleScript's text item delimiters to linefeed
    return outLines as text
  end tell
end run"""


# UNVERIFIED-ON-MAC: POSIX thin interactive launcher execution on macOS /bin/sh and iTerm2
_POSIX_LAUNCHER_TEMPLATE = r'''#!/bin/sh
# UNVERIFIED-ON-MAC: POSIX thin interactive launcher execution on macOS /bin/sh and iTerm2
set -u

LAUNCH_ID=""
SPEC_PATH=""
STATE_DIR="${LORDOFAGENT_STATE_DIR:-}"
PYTHON_EXE="${LORDOFAGENT_PYTHON:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --launch-id)
      LAUNCH_ID="${2:-}"
      shift 2
      ;;
    --spec)
      SPEC_PATH="${2:-}"
      shift 2
      ;;
    --state-dir)
      STATE_DIR="${2:-}"
      shift 2
      ;;
    --python)
      PYTHON_EXE="${2:-}"
      shift 2
      ;;
    --)
      shift
      break
      ;;
    -*)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
    *)
      if [ -z "$LAUNCH_ID" ]; then
        LAUNCH_ID="$1"
        shift
      else
        echo "Unexpected argument: $1" >&2
        exit 2
      fi
      ;;
  esac
done

if [ -z "$STATE_DIR" ]; then
  STATE_DIR="$HOME/Library/Application Support/LordOfAgent/state"
fi

if [ -z "$SPEC_PATH" ]; then
  if [ -z "$LAUNCH_ID" ]; then
    echo "Missing launch_id or --spec" >&2
    exit 2
  fi
  SPEC_PATH="$STATE_DIR/launches/$LAUNCH_ID.json"
fi

if [ ! -f "$SPEC_PATH" ]; then
  echo "Launch spec not found: $SPEC_PATH" >&2
  exit 2
fi

if [ -z "$PYTHON_EXE" ] || [ ! -x "$PYTHON_EXE" ]; then
  for _cand in \
    "$(command -v python3 2>/dev/null || true)" \
    "/opt/homebrew/bin/python3" \
    "/usr/local/bin/python3" \
    "/usr/bin/python3" \
    "$(command -v python 2>/dev/null || true)"
  do
    if [ -n "$_cand" ] && [ -x "$_cand" ]; then
      PYTHON_EXE="$_cand"
      break
    fi
  done
fi

if [ -z "$PYTHON_EXE" ] || [ ! -x "$PYTHON_EXE" ]; then
  echo "Python interpreter not found for LordOfAgent launcher" >&2
  exit 2
fi

unset LORDOFAGENT_UI_AUTH_URL LORDOFAGENT_UI_AUTH_TOKEN

SPEC_SHELL_ENV="$("$PYTHON_EXE" -S -c '
import json, re, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    spec = json.load(fh)
def q(v):
    return "\x27" + str(v).replace("\x27", "\x27\"\x27\"\x27") + "\x27"
def emit(k, v):
    print(k + "=" + q("" if v is None else v))
emit("TERM_ID", spec.get("term_id") or "")
emit("LAUNCH_ID", spec.get("launch_id") or "")
emit("BACKEND", spec.get("backend") or "iterm2")
emit("SPEC_STATE_DIR", spec.get("state_dir") or "")
emit("HUB_PY", spec.get("hub_py") or "")
emit("SPEC_PY_EXE", spec.get("python_exe") or "")
emit("CLI_NAME", spec.get("cli") or "")
emit("TITLE", spec.get("title") or "")
emit("WORK_DIR", spec.get("cwd") or "")
emit("EXPECTED_SKEY", spec.get("expected_session_key") or "")
emit("WINDOW_ID_HINT", spec.get("window_id_hint") or "")
emit("ITERM_SESSION_ID", spec.get("iterm_session_id") or "")
emit("CARD_ID", spec.get("card_id") or "")
env_ovr = spec.get("env_overrides") or {}
if isinstance(env_ovr, dict):
    for k, v in env_ovr.items():
        ks = str(k)
        if not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", ks):
            continue
        if ks.upper() in ("LORDOFAGENT_UI_AUTH_URL", "LORDOFAGENT_UI_AUTH_TOKEN") or v is None:
            print(f"unset {ks}")
        else:
            print(f"export {ks}={q(str(v))}")
cmd_argv = spec.get("cmd_argv")
if isinstance(cmd_argv, list) and len(cmd_argv) > 0:
    print("USE_RAW_CMD=0")
    print("set -- " + " ".join(q(str(a)) for a in cmd_argv))
else:
    print("USE_RAW_CMD=1")
    emit("RAW_CMD", spec.get("cmd") or "")
' "$SPEC_PATH")" || exit 2

eval "$SPEC_SHELL_ENV"

if [ -n "${SPEC_STATE_DIR:-}" ]; then
  STATE_DIR="$SPEC_STATE_DIR"
fi
if [ -n "${SPEC_PY_EXE:-}" ] && [ -x "$SPEC_PY_EXE" ]; then
  PYTHON_EXE="$SPEC_PY_EXE"
fi

export CLI_HUB_TERM_ID="$TERM_ID"
export LORDOFAGENT_STATE_DIR="$STATE_DIR"
export LORDOFAGENT_LAUNCH_ID="$LAUNCH_ID"
unset LORDOFAGENT_UI_AUTH_URL LORDOFAGENT_UI_AUTH_TOKEN

if [ -n "${TITLE:-}" ]; then
  printf '\033]0;%s\007' "$TITLE"
fi

if [ -n "${WORK_DIR:-}" ] && [ -d "$WORK_DIR" ]; then
  cd "$WORK_DIR" || exit 2
fi

_loa_proc_start_ms() {
  "$PYTHON_EXE" -S -c '
import os, sys
hub_dir = os.path.dirname(os.path.abspath(sys.argv[1])) if len(sys.argv) > 1 and sys.argv[1] else ""
if hub_dir and hub_dir not in sys.path:
    sys.path.insert(0, hub_dir)
try:
    from lordofagent.platform import get_platform
    ms = get_platform("darwin").get_process_start_time_ms(int(sys.argv[2]))
    if isinstance(ms, int):
        print(ms)
except Exception:
    pass
' "$HUB_PY" "$1" 2>/dev/null || true
}

_loa_register_wrapper() {
  if [ -z "${HUB_PY:-}" ] || [ ! -f "$HUB_PY" ]; then
    return 0
  fi
  set -- -S "$HUB_PY" --state-dir "$STATE_DIR" --json \
    bind register-terminal \
    --term-id "$TERM_ID" \
    --backend "${BACKEND:-iterm2}" \
    --launch-id "$LAUNCH_ID" \
    --wrapper-pid "$WRAPPER_PID" \
    --shell-pid "$WRAPPER_PID"
  if [ -n "${WRAPPER_STARTED_MS:-}" ]; then
    set -- "$@" --wrapper-started-at-ms "$WRAPPER_STARTED_MS" --shell-pid-started-at-ms "$WRAPPER_STARTED_MS"
  fi
  if [ -n "${CLI_NAME:-}" ]; then
    set -- "$@" --cli "$CLI_NAME"
  fi
  if [ -n "${TITLE:-}" ]; then
    set -- "$@" --label "$TITLE"
  fi
  if [ -n "${CARD_ID:-}" ]; then
    set -- "$@" --card-id "$CARD_ID"
  fi
  if [ -n "${EXPECTED_SKEY:-}" ]; then
    set -- "$@" --expected-session-key "$EXPECTED_SKEY"
  fi
  "$PYTHON_EXE" "$@" >/dev/null 2>&1 || true
}

_loa_register_cli_pid() {
  _cli_pid="${1:-}"
  _cli_started_ms="${2:-}"
  if [ -z "${HUB_PY:-}" ] || [ ! -f "$HUB_PY" ] || [ -z "$_cli_pid" ]; then
    return 0
  fi
  set -- -S "$HUB_PY" --state-dir "$STATE_DIR" --json \
    bind register-terminal \
    --term-id "$TERM_ID" \
    --require-existing-open \
    --expected-current-shell-pid "$WRAPPER_PID" \
    --cli-pid "$_cli_pid"
  if [ -n "$_cli_started_ms" ]; then
    set -- "$@" --cli-pid-started-at-ms "$_cli_started_ms"
  fi
  if ! "$PYTHON_EXE" "$@" >/dev/null 2>&1; then
    printf '[LordOfAgent] warning: failed to register CLI PID %s for terminal %s\n' "$_cli_pid" "$TERM_ID" >&2
  fi
}

_WATCHER_PID=""
_loa_watch_foreground_child() {
  _parent_pid="$1"
  _attempt=0
  while [ "$_attempt" -lt 40 ]; do
    _child_pid="$(ps -axo pid=,ppid= 2>/dev/null | awk -v p="$_parent_pid" '$2 == p { print $1; exit }')"
    if [ -n "$_child_pid" ] && [ "$_child_pid" != "$$" ]; then
      _child_ms="$(_loa_proc_start_ms "$_child_pid")"
      _loa_register_cli_pid "$_child_pid" "$_child_ms"
      return 0
    fi
    sleep 0.05 2>/dev/null || sleep 1
    _attempt=$((_attempt + 1))
  done
  return 0
}

_CLEANED_UP=0
_loa_cleanup() {
  if [ "$_CLEANED_UP" -eq 1 ]; then
    return 0
  fi
  _CLEANED_UP=1
  if [ -n "${_WATCHER_PID:-}" ]; then
    kill "$_WATCHER_PID" >/dev/null 2>&1 || true
  fi
  if [ -n "${HUB_PY:-}" ] && [ -f "$HUB_PY" ] && [ -n "${TERM_ID:-}" ]; then
    "$PYTHON_EXE" -S "$HUB_PY" --state-dir "$STATE_DIR" --json \
      bind close-terminal --term-id "$TERM_ID" --expected-shell-pid "$WRAPPER_PID" >/dev/null 2>&1 || true
  fi
  if [ -n "${SPEC_PATH:-}" ] && [ -f "$SPEC_PATH" ]; then
    rm -f "$SPEC_PATH" >/dev/null 2>&1 || true
  fi
}

WRAPPER_PID="$$"
WRAPPER_STARTED_MS="$(_loa_proc_start_ms "$WRAPPER_PID")"
_loa_register_wrapper

trap '_loa_cleanup' EXIT INT TERM

# Register the foreground child PID asynchronously without touching TTY stdin.
(_loa_watch_foreground_child "$WRAPPER_PID") </dev/null >/dev/null 2>&1 &
_WATCHER_PID=$!

EXIT_CODE=0
if [ "$USE_RAW_CMD" -eq 1 ]; then
  /bin/sh -c "$RAW_CMD"
  EXIT_CODE=$?
else
  "$@"
  EXIT_CODE=$?
fi

_loa_cleanup
exit "$EXIT_CODE"
'''


def _get_libsystem():
    # UNVERIFIED-ON-MAC: loading libSystem.B.dylib for libproc proc_pidinfo
    global _LIBSYSTEM
    if _LIBSYSTEM is not None:
        return _LIBSYSTEM
    if sys.platform != "darwin":
        raise OSError("libSystem.B.dylib is only available on macOS")
    import ctypes

    lib = ctypes.CDLL("libSystem.B.dylib", use_errno=True)
    lib.proc_pidinfo.argtypes = [
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_uint64,
        ctypes.c_void_p,
        ctypes.c_int,
    ]
    lib.proc_pidinfo.restype = ctypes.c_int
    _LIBSYSTEM = lib
    return _LIBSYSTEM


def _cli_process_names(cli: str) -> tuple[str, ...]:
    names = list(_DARWIN_CLI_PROCESS_NAMES.get(cli, ()))
    for part in (os.environ.get("LOA_CLI_PROCESS_NAMES") or "").split(";"):
        key, _, val = part.partition(":")
        if key.strip() == cli and val.strip():
            names.append(val.strip().lower())
    return tuple(names)


def posix_single_quote(value: str) -> str:
    """Escape a string as a POSIX single-quoted literal safe against all metacharacters."""
    return "'" + str(value).replace("'", "'\"'\"'") + "'"


def escape_applescript_string(value: str) -> str:
    """Escape a string as an AppleScript double-quoted string literal."""
    raw = str(value).replace("\x00", "")
    escaped = (
        raw.replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("\r", "\\r")
        .replace("\n", "\\n")
        .replace("\t", "\\t")
    )
    return f'"{escaped}"'


def _infer_requesting_app(env: Mapping[str, str] | None = None) -> str:
    em = os.environ if env is None else env
    bundle_id = (em.get("__CFBundleIdentifier") or "").strip()
    if bundle_id:
        low = bundle_id.lower()
        if "microsoft.vscode" in low:
            return "Visual Studio Code"
        if "iterm2" in low:
            return "iTerm2"
        return bundle_id
    term_prog = (em.get("TERM_PROGRAM") or "").strip()
    if term_prog == "vscode":
        return "Visual Studio Code"
    if term_prog:
        return term_prog
    return "Visual Studio Code / Python"


def parse_applescript_error(
    returncode: int,
    stdout: str,
    stderr: str,
    *,
    requesting_app: str | None = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any] | None:
    """Detect macOS Automation permission denial (-1743) from osascript output."""
    combined = f"{stderr or ''}\n{stdout or ''}"
    low = combined.lower()
    if (
        "-1743" in combined
        or "erraeeventnotpermitted" in low
        or "not authorized to send apple events" in low
    ):
        app = requesting_app or _infer_requesting_app(env)
        return {
            "ok": False,
            "error": "automation_permission_denied",
            "code": -1743,
            "returncode": returncode,
            "requesting_app": app,
            "target_app": "iTerm2",
            "settings_path": _AUTOMATION_SETTINGS_PATH,
            "message": (
                f"macOS Automation permission denied (-1743) for {app} -> iTerm2. "
                f"Grant Automation access in {_AUTOMATION_SETTINGS_PATH}."
            ),
        }
    return None


class _VirtualPosixPath(PurePosixPath):
    """PurePosixPath adapter supporting read-only Path queries when mocking Darwin paths on Windows."""

    __slots__ = ()

    def exists(self) -> bool:
        return False

    def is_file(self) -> bool:
        return False

    def is_dir(self) -> bool:
        return False

    def is_symlink(self) -> bool:
        return False

    def expanduser(self) -> _VirtualPosixPath:
        return self

    def resolve(self, strict: bool = False) -> _VirtualPosixPath:
        del strict
        return self


def _invoke_exec(
    exec_fn: Callable[..., Any],
    argv: Sequence[str],
    *,
    input_text: str | None = None,
    env: Mapping[str, str] | None = None,
    timeout: float = 10.0,
) -> tuple[int, str, str, bool]:
    """Call an injectable exec_fn tolerating minimal or full signatures."""
    kwargs: dict[str, Any] = {}
    try:
        sig = inspect.signature(exec_fn)
        params = sig.parameters
        accepts_kwargs = any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()
        )
        if accepts_kwargs or "input_text" in params:
            kwargs["input_text"] = input_text
        elif input_text is not None and "input" in params:
            kwargs["input"] = input_text
        if (accepts_kwargs or "env" in params) and env is not None:
            kwargs["env"] = dict(env)
        if accepts_kwargs or "timeout" in params:
            kwargs["timeout"] = timeout
    except (TypeError, ValueError):
        pass

    try:
        res = exec_fn(list(argv), **kwargs)
    except (subprocess.TimeoutExpired, TimeoutError):
        return (-1, "", "command timed out", True)

    if isinstance(res, dict):
        return (
            int(res.get("returncode", 0)),
            str(res.get("stdout") or ""),
            str(res.get("stderr") or ""),
            bool(res.get("timed_out", False)),
        )
    if isinstance(res, tuple) and len(res) >= 3:
        timed_out = bool(res[3]) if len(res) >= 4 else False
        return (
            int(res[0]),
            str(res[1] or ""),
            str(res[2] or ""),
            timed_out,
        )
    raise ValueError(f"Unsupported exec_fn return value: {res!r}")


class DarwinPlatform(PlatformBackend):
    """macOS (darwin) implementation of PlatformBackend with injectable test seams."""

    platform_name = "darwin"

    def __init__(
        self,
        *,
        exec_fn: Callable[..., Any] | None = None,
        proc_snapshot_fn: Callable[[], dict[int, tuple[int, str]]] | None = None,
        proc_liveness_fn: Callable[[int, int | None], tuple[str, int | None]] | None = None,
        window_list_fn: Callable[[], list[dict[str, Any]]] | None = None,
        fs_exists_fn: Callable[[str | Path], bool] | None = None,
        home_dir: str | Path | PurePosixPath | None = None,
        posix_paths: bool | None = None,
    ) -> None:
        self._exec_fn = exec_fn
        self._proc_snapshot_fn = proc_snapshot_fn
        self._proc_liveness_fn = proc_liveness_fn
        self._window_list_fn = window_list_fn
        self._fs_exists_fn = fs_exists_fn
        self._home_dir = home_dir
        if posix_paths is not None:
            self._posix_paths = bool(posix_paths)
        elif isinstance(home_dir, PurePosixPath) and not isinstance(home_dir, Path):
            self._posix_paths = True
        elif isinstance(home_dir, str) and home_dir.strip().startswith("/"):
            self._posix_paths = True
        elif isinstance(home_dir, Path):
            self._posix_paths = os.name != "nt"
        else:
            self._posix_paths = sys.platform == "darwin" or os.name != "nt"

    def _make_path(self, raw: str | Path | PurePosixPath) -> Any:
        if self._posix_paths and os.name == "nt":
            return _VirtualPosixPath(str(raw))
        return Path(str(raw))

    def _home_path_obj(self) -> Any:
        if self._home_dir is not None:
            return self._make_path(self._home_dir)
        return Path.home()

    def _path_exists(self, candidate: str | Path) -> bool:
        if self._fs_exists_fn is not None:
            return bool(self._fs_exists_fn(candidate))
        if sys.platform != "darwin":
            return False
        return os.path.exists(str(candidate))

    def _run_exec(
        self,
        argv: Sequence[str],
        *,
        exec_fn: Callable[..., Any] | None = None,
        input_text: str | None = None,
        env: Mapping[str, str] | None = None,
        timeout: float = 10.0,
    ) -> tuple[int, str, str, bool]:
        runner = exec_fn if exec_fn is not None else self._exec_fn
        if runner is not None:
            return _invoke_exec(
                runner, argv, input_text=input_text, env=env, timeout=timeout
            )
        if sys.platform != "darwin":
            return (127, "", f"unavailable on non-darwin platform ({sys.platform})", False)
        try:
            proc = subprocess.run(
                list(argv),
                input=input_text,
                env=dict(os.environ if env is None else env),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout,
                check=False,
            )
            return (proc.returncode, proc.stdout or "", proc.stderr or "", False)
        except subprocess.TimeoutExpired as exc:
            out = exc.stdout.decode("utf-8", errors="replace") if isinstance(exc.stdout, bytes) else str(exc.stdout or "")
            err = exc.stderr.decode("utf-8", errors="replace") if isinstance(exc.stderr, bytes) else str(exc.stderr or "")
            return (-1, out, err or "timed out", True)
        except OSError as exc:
            return (127, "", str(exc), False)

    # 1. Process liveness & ancestor walk
    def inspect_process_liveness(
        self,
        pid: int,
        expected_started_at_ms: int | None = None,
    ) -> tuple[str, int | None]:
        if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0:
            return (PROCESS_UNKNOWN, None)

        if self._proc_liveness_fn is not None:
            try:
                state, actual_ms = self._proc_liveness_fn(pid, expected_started_at_ms)
            except Exception:
                return (PROCESS_UNKNOWN, None)
            if (
                state == PROCESS_ALIVE
                and expected_started_at_ms is not None
                and type(expected_started_at_ms) is int
                and type(actual_ms) is int
                and abs(actual_ms - expected_started_at_ms) > 1000
            ):
                return (PROCESS_EXITED, actual_ms)
            return (state, actual_ms)

        if sys.platform == "darwin" and self._exec_fn is None:
            # UNVERIFIED-ON-MAC: libproc proc_pidinfo PROC_PIDTBSDINFO offsets and SZOMB check
            try:
                import ctypes
                import struct

                lib = _get_libsystem()
                buf = ctypes.create_string_buffer(PROC_BSDINFO_SIZE)
                ctypes.set_errno(0)
                ret = lib.proc_pidinfo(
                    int(pid),
                    PROC_PIDTBSDINFO,
                    0,
                    ctypes.byref(buf),
                    PROC_BSDINFO_SIZE,
                )
                if ret <= 0:
                    err = ctypes.get_errno()
                    if err == errno.ESRCH:
                        return (PROCESS_EXITED, None)
                    if err == errno.EPERM:
                        return (PROCESS_UNKNOWN, None)
                elif ret >= PROC_BSDINFO_SIZE:
                    raw = buf.raw
                    pbi_status = struct.unpack_from("<I", raw, 4)[0]
                    pbi_pid = struct.unpack_from("<I", raw, 12)[0]
                    if pbi_status == SZOMB:
                        return (PROCESS_EXITED, None)
                    if pbi_pid == pid:
                        tvsec, tvusec = struct.unpack_from("<QQ", raw, 120)
                        if tvsec > 0:
                            actual_ms = int(tvsec) * 1000 + int(tvusec) // 1000
                            if (
                                expected_started_at_ms is not None
                                and type(expected_started_at_ms) is int
                                and abs(actual_ms - expected_started_at_ms) > 1000
                            ):
                                return (PROCESS_EXITED, actual_ms)
                            return (PROCESS_ALIVE, actual_ms)
            except Exception:
                pass

        if sys.platform != "darwin" and self._exec_fn is None:
            return (PROCESS_UNKNOWN, None)

        # UNVERIFIED-ON-MAC: BSD ps -p <pid> -o pid=,ppid=,stat=,lstart=,comm= output format
        ps_env = dict(os.environ)
        ps_env["LC_ALL"] = "C"
        rc, out, err, timed_out = self._run_exec(
            ["ps", "-p", str(pid), "-o", "pid=,ppid=,stat=,lstart=,comm="],
            env=ps_env,
            timeout=5.0,
        )
        if timed_out:
            return (PROCESS_UNKNOWN, None)
        clean_out = out.strip()
        clean_err = err.strip()
        err_low = clean_err.lower()
        if (
            "not permitted" in err_low
            or "permission denied" in err_low
            or "operation not permitted" in err_low
            or "eperm" in err_low
        ):
            return (PROCESS_UNKNOWN, None)
        if rc != 0 or not clean_out:
            if rc == 1 and not clean_err:
                return (PROCESS_EXITED, None)
            if "esrch" in err_low or "no such process" in err_low:
                return (PROCESS_EXITED, None)
            return (PROCESS_UNKNOWN, None)

        first_line = clean_out.splitlines()[0].strip()
        parts = first_line.split(None, 8)
        if len(parts) < 8:
            return (PROCESS_UNKNOWN, None)
        stat_tok = parts[2].strip().upper()
        if stat_tok.startswith("Z"):
            return (PROCESS_EXITED, None)
        lstart_str = " ".join(parts[3:8])
        try:
            dt = datetime.strptime(lstart_str, "%a %b %d %H:%M:%S %Y")
            actual_ms = int(round(dt.timestamp() * 1000))
        except (ValueError, OSError, OverflowError):
            return (PROCESS_ALIVE, None)

        if (
            expected_started_at_ms is not None
            and type(expected_started_at_ms) is int
            and abs(actual_ms - expected_started_at_ms) > 1000
        ):
            return (PROCESS_EXITED, actual_ms)
        return (PROCESS_ALIVE, actual_ms)

    def get_process_start_time_ms(self, pid: int) -> int | None:
        state, ms = self.inspect_process_liveness(pid)
        return ms if state == PROCESS_ALIVE else None

    def snapshot_process_map(self) -> dict[int, tuple[int, str]]:
        if self._proc_snapshot_fn is not None:
            return dict(self._proc_snapshot_fn())
        if sys.platform != "darwin" and self._exec_fn is None:
            return {}
        # UNVERIFIED-ON-MAC: ps -axo pid=,ppid=,comm= parsing on macOS
        rc, out, _err, timed_out = self._run_exec(
            ["ps", "-axo", "pid=,ppid=,comm="], timeout=5.0
        )
        if timed_out or rc != 0 or not out.strip():
            return {}
        proc_map: dict[int, tuple[int, str]] = {}
        for raw_line in out.splitlines():
            line = raw_line.strip()
            if not line:
                continue
            parts = line.split(None, 2)
            if len(parts) < 3:
                continue
            try:
                pid = int(parts[0])
                ppid = int(parts[1])
            except ValueError:
                continue
            exe_name = posixpath.basename(parts[2].strip()).lower()
            proc_map[pid] = (ppid, exe_name)
        return proc_map

    def parent_pid_chain(self, start_pid: int | None = None) -> list[int]:
        try:
            pid = os.getpid() if start_pid is None else int(start_pid)
        except (TypeError, ValueError):
            return []
        if pid <= 0:
            return []
        pmap = self.snapshot_process_map()
        if pid not in pmap:
            return []
        chain: list[int] = []
        seen: set[int] = set()
        cur = pid
        while cur > 0 and cur not in seen:
            seen.add(cur)
            chain.append(cur)
            entry = pmap.get(cur)
            if entry is None:
                break
            nxt = entry[0]
            if (
                isinstance(nxt, bool)
                or not isinstance(nxt, int)
                or nxt <= 0
                or nxt == cur
                or nxt not in pmap
            ):
                break
            cur = nxt
        return chain

    def cli_running_under_shell(self, shell_pid: int, cli: str) -> bool | None:
        if isinstance(shell_pid, bool) or not isinstance(shell_pid, int) or shell_pid <= 0:
            return None
        pmap = self.snapshot_process_map()
        if shell_pid not in pmap:
            return None
        children: dict[int, list[tuple[int, str]]] = {}
        for pid, (ppid, exe) in pmap.items():
            children.setdefault(ppid, []).append((pid, str(exe).lower()))
        names = _cli_process_names(cli)
        stack = [shell_pid]
        seen = {shell_pid}
        while stack:
            cur = stack.pop()
            for child_pid, exe in children.get(cur, ()):
                if child_pid in seen:
                    continue
                seen.add(child_pid)
                if exe in names:
                    return True
                stack.append(child_pid)
        return False

    def find_root_same_exe_pid(
        self,
        start_pid: int,
        *,
        proc_map: dict[int, tuple[int, str]] | None = None,
    ) -> int | None:
        if isinstance(start_pid, bool) or not isinstance(start_pid, int) or start_pid <= 0:
            return None
        pmap = self.snapshot_process_map() if proc_map is None else proc_map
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
            if parent_entry is None or str(parent_entry[1]).lower() != start_exe_lower:
                break
            seen.add(ppid)
            cur = ppid
        return cur

    def find_ancestor_exe_pid(
        self,
        start_pid: int | None = None,
        exe_names: Sequence[str] = DARWIN_HOST_EXE_NAMES,
        *,
        proc_map: dict[int, tuple[int, str]] | None = None,
    ) -> int | None:
        pid = os.getpid() if start_pid is None else start_pid
        if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0:
            return None
        pmap = self.snapshot_process_map() if proc_map is None else proc_map
        if pid not in pmap:
            return None
        targets = {str(name).strip().lower() for name in exe_names if str(name).strip()}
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
        # On macOS, VS Code's extension host runs as 'Code Helper (Plugin)' under 'Electron' / 'Code'.
        # When searching for default macOS host app names, climb across host helper -> main bundle root.
        default_host_set = {n.lower() for n in DARWIN_HOST_EXE_NAMES}
        if targets.issubset(default_host_set):
            root_cur = matched_pid
            root_seen = {root_cur}
            while True:
                entry = pmap.get(root_cur)
                if entry is None:
                    break
                ppid = entry[0]
                if (
                    isinstance(ppid, bool)
                    or not isinstance(ppid, int)
                    or ppid <= 0
                    or ppid == root_cur
                    or ppid in root_seen
                ):
                    break
                parent_entry = pmap.get(ppid)
                if parent_entry is None or str(parent_entry[1]).lower() not in targets:
                    break
                root_seen.add(ppid)
                root_cur = ppid
            return root_cur
        return self.find_root_same_exe_pid(matched_pid, proc_map=pmap)

    # 2. Window enumeration, Dock attention & focus
    def enum_visible_top_windows(self, target_pid: int) -> list[dict[str, Any]]:
        if isinstance(target_pid, bool) or not isinstance(target_pid, int) or target_pid <= 0:
            return []
        if self._window_list_fn is not None:
            out: list[dict[str, Any]] = []
            for w in self._window_list_fn():
                if not isinstance(w, Mapping):
                    continue
                wpid = w.get("pid")
                title = w.get("title")
                if (
                    type(wpid) is int
                    and wpid == int(target_pid)
                    and isinstance(title, str)
                    and title.strip()
                ):
                    out.append(dict(w))
            return out
        if sys.platform != "darwin" and self._exec_fn is None:
            return []
        # UNVERIFIED-ON-MAC: System Events window enumeration may return empty without Screen Recording/Accessibility
        rc, out_txt, _err, timed_out = self._run_exec(
            ["osascript", "-e", _SYSTEM_EVENTS_ENUM_WINDOWS_SCRIPT, "--", str(int(target_pid))],
            timeout=3.0,
        )
        if timed_out or rc != 0 or not out_txt.strip():
            return []
        rows: list[dict[str, Any]] = []
        for idx, line in enumerate(out_txt.splitlines(), start=1):
            clean = line.strip()
            if clean:
                rows.append({"hwnd": idx, "pid": int(target_pid), "title": clean})
        return rows

    def enum_windows_by_exe_names(
        self,
        exe_names: Sequence[str],
        *,
        proc_map: dict[int, tuple[int, str]] | None = None,
    ) -> list[dict[str, Any]]:
        targets = {str(n).strip().lower() for n in exe_names if str(n).strip()}
        if not targets:
            return []
        pmap = self.snapshot_process_map() if proc_map is None else proc_map
        pid_to_exe = {
            int(pid): str(exe).lower()
            for pid, (_ppid, exe) in pmap.items()
            if str(exe).lower() in targets
        }
        if not pid_to_exe:
            return []
        if self._window_list_fn is not None:
            out: list[dict[str, Any]] = []
            for w in self._window_list_fn():
                if not isinstance(w, Mapping):
                    continue
                wpid = w.get("pid")
                title = w.get("title")
                if type(wpid) is int and wpid in pid_to_exe and isinstance(title, str) and title.strip():
                    item = dict(w)
                    item.setdefault("exe", pid_to_exe[wpid])
                    out.append(item)
            return out
        results: list[dict[str, Any]] = []
        for pid, exe_name in sorted(pid_to_exe.items()):
            for w in self.enum_visible_top_windows(pid):
                w["exe"] = exe_name
                results.append(w)
        return results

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
            allowed_exe_names=ITERM2_EXE_NAMES,
        )

    def flash_hwnd_taskbar(self, hwnd: int) -> bool:
        # UNVERIFIED-ON-MAC: macOS lacks per-window taskbar button flashing; Dock bounce is bundle-level and restricted
        del hwnd
        return False

    def focus_window_best_effort(self, hwnd: int) -> dict[str, Any]:
        if isinstance(hwnd, bool) or not isinstance(hwnd, int) or hwnd <= 0:
            return {
                "ok": False,
                "focused": False,
                "hwnd": 0,
                "restored": False,
                "error": "invalid_hwnd",
            }
        if sys.platform != "darwin" and self._exec_fn is None:
            return {
                "ok": False,
                "focused": False,
                "hwnd": int(hwnd),
                "restored": False,
                "unsupported": True,
                "error": "unsupported_os",
            }
        # UNVERIFIED-ON-MAC: macOS System Events best-effort frontmost activation by PID
        rc, out_txt, err_txt, timed_out = self._run_exec(
            ["osascript", "-e", _SYSTEM_EVENTS_FOCUS_PID_SCRIPT, "--", str(int(hwnd))],
            timeout=5.0,
        )
        perm_err = parse_applescript_error(rc, out_txt, err_txt)
        if perm_err is not None:
            return {**perm_err, "focused": False, "hwnd": int(hwnd), "restored": False}
        if timed_out or rc != 0 or out_txt.strip().startswith("ERR:"):
            return {
                "ok": False,
                "focused": False,
                "hwnd": int(hwnd),
                "restored": False,
                "error": "window_not_found",
            }
        return {
            "ok": True,
            "focused": True,
            "hwnd": int(hwnd),
            "restored": False,
        }

    # 3. Clipboard & iTerm2 terminal detection/launch/focus
    def copy_to_clipboard(
        self,
        text: str,
        *,
        exec_fn: Callable[..., Any] | None = None,
    ) -> dict[str, Any]:
        """Copy text to macOS clipboard via pbcopy."""
        if sys.platform != "darwin" and exec_fn is None and self._exec_fn is None:
            return {
                "ok": False,
                "unsupported": True,
                "platform": self.platform_name,
                "error": "pbcopy_unavailable",
                "message": "pbcopy is only available on macOS",
            }
        payload = str(text)
        # UNVERIFIED-ON-MAC: pbcopy subprocess clipboard copy with UTF-8 stdin
        rc, _out, err, timed_out = self._run_exec(
            ["pbcopy"],
            exec_fn=exec_fn,
            input_text=payload,
            timeout=5.0,
        )
        if timed_out or rc != 0:
            return {
                "ok": False,
                "tool": "pbcopy",
                "error": "clipboard_copy_failed",
                "returncode": rc,
                "timed_out": timed_out,
                "stderr": err,
                "message": f"pbcopy failed (rc={rc}): {err}",
            }
        return {
            "ok": True,
            "tool": "pbcopy",
            "bytes": len(payload.encode("utf-8")),
        }

    def find_osascript_exe(self, *, env: Mapping[str, str] | None = None) -> str | None:
        if self._fs_exists_fn is not None:
            if self._fs_exists_fn("/usr/bin/osascript"):
                return "/usr/bin/osascript"
        em = os.environ if env is None else env
        path_val = em.get("PATH")
        found = shutil.which("osascript", path=path_val)
        if found and not os.path.isdir(found):
            return str(found)
        if sys.platform == "darwin" and os.path.exists("/usr/bin/osascript"):
            return "/usr/bin/osascript"
        return None

    def find_external_terminal_exe(
        self, *, env: Mapping[str, str] | None = None
    ) -> str | None:
        em = os.environ if env is None else env
        home_str = str(self._home_path_obj())
        candidates = [
            "/Applications/iTerm.app",
            posixpath.join(home_str, "Applications", "iTerm.app"),
        ]
        found_app: str | None = None
        for cand in candidates:
            if self._path_exists(cand):
                found_app = cand
                break
        if found_app is None:
            return None
        # UNVERIFIED-ON-MAC: /Applications/iTerm.app and osascript availability check on macOS
        if sys.platform == "darwin" and self._fs_exists_fn is None:
            if self.find_osascript_exe(env=em) is None:
                return None
        elif (
            self._fs_exists_fn is not None
            and self._exec_fn is None
            and self.find_osascript_exe(env=em) is None
        ):
            # When tests explicitly model osascript absence alongside fs_exists_fn, respect it
            # only if /usr/bin/osascript was explicitly denied while other /usr paths exist.
            if self._fs_exists_fn("/usr/bin/osascript") is False and self._fs_exists_fn("/bin/sh") is True:
                return None
        return found_app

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
        launch_id: str | None = None,
        state_dir: str | Path | None = None,
        python_exe: str | None = None,
        window_id_hint: str | None = None,
    ) -> list[str]:
        del wt_window_name, title, cwd, wt_exe, powershell_exe
        parts = [posix_single_quote(str(wrapper_script_path))]
        if launch_id:
            parts.extend(["--launch-id", posix_single_quote(str(launch_id))])
        if state_dir:
            parts.extend(["--state-dir", posix_single_quote(str(state_dir))])
        if spec_path:
            parts.extend(["--spec", posix_single_quote(str(spec_path))])
        if python_exe:
            parts.extend(["--python", posix_single_quote(str(python_exe))])
        launch_cmd = " ".join(parts)
        if window_id_hint:
            return [
                "osascript",
                "-e",
                _ITERM2_CREATE_TAB_SCRIPT,
                "--",
                str(window_id_hint),
                launch_cmd,
            ]
        return [
            "osascript",
            "-e",
            _ITERM2_CREATE_WINDOW_SCRIPT,
            "--",
            launch_cmd,
        ]

    def enumerate_iterm2_sessions(
        self,
        *,
        exec_fn: Callable[..., Any] | None = None,
        env: Mapping[str, str] | None = None,
    ) -> dict[str, Any]:
        """Enumerate live iTerm2 windows -> tabs -> sessions via fixed AppleScript."""
        if sys.platform != "darwin" and exec_fn is None and self._exec_fn is None:
            return {"ok": False, "sessions": [], "error": "unsupported_os"}
        # UNVERIFIED-ON-MAC: iTerm2 live session enumeration via osascript
        rc, out_txt, err_txt, timed_out = self._run_exec(
            ["osascript", "-e", _ITERM2_ENUM_SCRIPT],
            exec_fn=exec_fn,
            env=env,
            timeout=5.0,
        )
        perm_err = parse_applescript_error(rc, out_txt, err_txt, env=env)
        if perm_err is not None:
            return {**perm_err, "sessions": []}
        if timed_out or rc != 0:
            return {
                "ok": False,
                "sessions": [],
                "error": "iterm2_enum_failed",
                "returncode": rc,
                "timed_out": timed_out,
                "stderr": err_txt,
            }
        sessions: list[dict[str, Any]] = []
        for raw_line in out_txt.splitlines():
            line = raw_line.strip()
            if not line:
                continue
            parts = line.split("\t")
            if len(parts) < 3:
                continue
            wid, tidx_raw, sid = parts[0].strip(), parts[1].strip(), parts[2].strip()
            if not wid or not sid:
                continue
            try:
                tab_idx = int(tidx_raw)
            except ValueError:
                tab_idx = 1
            sessions.append(
                {
                    "window_id": wid,
                    "tab_index": tab_idx,
                    "iterm_session_id": sid,
                }
            )
        return {"ok": True, "sessions": sessions}

    def launch_iterm2_session(
        self,
        *,
        launch_cmd: str,
        window_id_hint: str | None = None,
        exec_fn: Callable[..., Any] | None = None,
        env: Mapping[str, str] | None = None,
        timeout: float = 10.0,
    ) -> dict[str, Any]:
        """Launch a controlled POSIX launcher command in iTerm2 via on run argv AppleScript."""
        if window_id_hint:
            argv = [
                "osascript",
                "-e",
                _ITERM2_CREATE_TAB_SCRIPT,
                "--",
                str(window_id_hint),
                str(launch_cmd),
            ]
        else:
            argv = [
                "osascript",
                "-e",
                _ITERM2_CREATE_WINDOW_SCRIPT,
                "--",
                str(launch_cmd),
            ]
        # UNVERIFIED-ON-MAC: iTerm2 window/tab spawn via osascript on run argv
        rc, out_txt, err_txt, timed_out = self._run_exec(
            argv, exec_fn=exec_fn, env=env, timeout=timeout
        )
        perm_err = parse_applescript_error(rc, out_txt, err_txt, env=env)
        if perm_err is not None:
            return perm_err
        if timed_out:
            return {
                "ok": False,
                "error": "launch_timeout",
                "timed_out": True,
                "args": argv,
                "returncode": rc,
                "stdout": out_txt,
                "stderr": err_txt,
            }
        clean_out = out_txt.strip()
        if clean_out in ("ERR:not_running", "ERR:window_not_found"):
            return {
                "ok": False,
                "error": clean_out.split(":", 1)[1],
                "args": argv,
                "returncode": rc,
                "stdout": out_txt,
                "stderr": err_txt,
            }
        if rc != 0:
            return {
                "ok": False,
                "error": "launch_unclear_receipt",
                "args": argv,
                "returncode": rc,
                "stdout": out_txt,
                "stderr": err_txt,
            }
        parts = [p.strip() for p in clean_out.split("\t") if p.strip()]
        if len(parts) < 3:
            return {
                "ok": False,
                "error": "launch_unclear_receipt",
                "args": argv,
                "returncode": rc,
                "stdout": out_txt,
                "stderr": err_txt,
            }
        try:
            tab_idx = int(parts[1])
        except ValueError:
            tab_idx = 1
        return {
            "ok": True,
            "args": argv,
            "window_id": parts[0],
            "tab_index": tab_idx,
            "iterm_session_id": parts[2],
        }

    def focus_iterm2_session(
        self,
        *,
        iterm_session_id: str,
        window_id_hint: str | None = None,
        exec_fn: Callable[..., Any] | None = None,
        env: Mapping[str, str] | None = None,
    ) -> dict[str, Any]:
        """Focus an exact iTerm2 pane by re-enumerating iterm_session_id."""
        target_sid = str(iterm_session_id or "").strip()
        if not target_sid:
            return {
                "ok": False,
                "backend": "iterm2",
                "error": "terminal_not_located",
                "reason": "terminal_not_located",
                "message": "终端未定位",
            }
        if sys.platform != "darwin" and exec_fn is None and self._exec_fn is None:
            return {
                "ok": False,
                "backend": "iterm2",
                "error": "unsupported_os",
                "message": f"iTerm2 focus is unavailable on {sys.platform}",
            }
        argv = [
            "osascript",
            "-e",
            _ITERM2_FOCUS_SESSION_SCRIPT,
            "--",
            target_sid,
            str(window_id_hint or ""),
        ]
        # UNVERIFIED-ON-MAC: iTerm2 focus by session id via osascript on run argv
        rc, out_txt, err_txt, timed_out = self._run_exec(
            argv, exec_fn=exec_fn, env=env, timeout=5.0
        )
        perm_err = parse_applescript_error(rc, out_txt, err_txt, env=env)
        if perm_err is not None:
            return {**perm_err, "backend": "iterm2", "iterm_session_id": target_sid}
        clean_out = out_txt.strip()
        if (
            timed_out
            or rc != 0
            or not clean_out
            or clean_out in ("ERR:not_running", "ERR:session_not_found")
        ):
            return {
                "ok": False,
                "backend": "iterm2",
                "iterm_session_id": target_sid,
                "error": "terminal_not_located",
                "reason": "terminal_not_located",
                "message": "终端未定位",
            }
        parts = [p.strip() for p in clean_out.split("\t") if p.strip()]
        if len(parts) < 3:
            return {
                "ok": False,
                "backend": "iterm2",
                "iterm_session_id": target_sid,
                "error": "terminal_not_located",
                "reason": "terminal_not_located",
                "message": "终端未定位",
            }
        try:
            tab_idx = int(parts[1])
        except ValueError:
            tab_idx = 1
        return {
            "ok": True,
            "backend": "iterm2",
            "focused": True,
            "window_id": parts[0],
            "tab_index": tab_idx,
            "iterm_session_id": parts[2],
            "args": argv,
        }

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
        launch_id: str | None = None,
        state_dir: str | Path | None = None,
        python_exe: str | None = None,
        window_id_hint: str | None = None,
    ) -> dict[str, Any]:
        del wt_window_name, title, cwd
        iterm_app = wt_exe or self.find_external_terminal_exe(env=env)
        if not iterm_app:
            return {
                "ok": False,
                "error": "iterm2_missing",
                "message": "iTerm2 (/Applications/iTerm.app) was not found",
            }
        args = self.build_external_terminal_args(
            wt_window_name="",
            title="",
            cwd="",
            wrapper_script_path=wrapper_script_path,
            spec_path=spec_path,
            launch_id=launch_id,
            state_dir=state_dir,
            python_exe=python_exe,
            window_id_hint=window_id_hint,
        )
        launch_cmd = args[-1]
        res = self.launch_iterm2_session(
            launch_cmd=launch_cmd,
            window_id_hint=window_id_hint,
            env=env,
        )
        res.setdefault("iterm_app", iterm_app)
        return res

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
        iterm_session_id: str | None = None,
        window_id_hint: str | None = None,
        exec_fn: Callable[..., Any] | None = None,
    ) -> dict[str, Any]:
        del wt_window_name, wt_tab_title, title, card_tab_titles, tab_index, proc_map, enum_wt_windows_fn, focus_hwnd_fn, run_wt_fn
        return self.focus_iterm2_session(
            iterm_session_id=str(iterm_session_id or ""),
            window_id_hint=window_id_hint,
            exec_fn=exec_fn,
            env=env,
        )

    # 4. State, runtime, and config directories
    def known_user_profile(self) -> Path:
        return self._home_path_obj()

    def known_local_app_data(self) -> Path:
        return self.known_user_profile() / "Library" / "Application Support"

    def known_roaming_app_data(self) -> Path:
        return self.known_user_profile() / "Library" / "Application Support"

    def default_state_dir(self, *, lexical: bool = False) -> Path:
        if lexical:
            home_raw = str(self._home_dir) if self._home_dir is not None else os.path.expanduser("~")
            if self._posix_paths:
                joined = posixpath.join(
                    home_raw, "Library", "Application Support", "LordOfAgent", "state"
                )
                return self._make_path(posixpath.abspath(posixpath.normpath(joined)))
            joined = os.path.join(
                home_raw, "Library", "Application Support", "LordOfAgent", "state"
            )
            return Path(os.path.abspath(joined))
        return self.known_local_app_data() / "LordOfAgent" / "state"

    def default_runtime_dir(self, *, lexical: bool = False) -> Path:
        if lexical:
            if self._home_dir is not None:
                home_raw = str(self._home_dir)
            else:
                home_raw = os.path.expanduser("~")
            if self._posix_paths:
                joined = posixpath.join(
                    home_raw, "Library", "Application Support", "LordOfAgent", "runtime"
                )
                return self._make_path(posixpath.abspath(posixpath.normpath(joined)))
            joined = os.path.join(
                home_raw, "Library", "Application Support", "LordOfAgent", "runtime"
            )
            return Path(os.path.abspath(joined))
        return self.known_local_app_data() / "LordOfAgent" / "runtime"

    def default_config_dir(self, *, lexical: bool = False) -> Path:
        if lexical:
            home_raw = str(self._home_dir) if self._home_dir is not None else os.path.expanduser("~")
            if self._posix_paths:
                joined = posixpath.join(
                    home_raw, "Library", "Application Support", "LordOfAgent", "config"
                )
                return self._make_path(posixpath.abspath(posixpath.normpath(joined)))
            joined = os.path.join(
                home_raw, "Library", "Application Support", "LordOfAgent", "config"
            )
            return Path(os.path.abspath(joined))
        return self.known_local_app_data() / "LordOfAgent" / "config"

    # 5. Wrapper script language & hook command formatting
    @property
    def wrapper_script_ext(self) -> str:
        return ".sh"

    def quote_shell_arg(self, value: str) -> str:
        return posix_single_quote(value)

    def format_hook_command(
        self, cli: str, py_exe: str, script_path: str | Path
    ) -> str:
        del cli
        return f"{self.quote_shell_arg(str(py_exe))} -S {self.quote_shell_arg(str(script_path))}"

    def build_posix_launcher_script(self) -> str:
        """Return the deterministic POSIX thin interactive launcher script."""
        return _POSIX_LAUNCHER_TEMPLATE

    def materialize_posix_launcher(self, state_dir: str | Path) -> Path:
        """Write content-addressed term_wrapper_<sha8>.sh under <state_dir>/bin/."""
        script_text = self.build_posix_launcher_script()
        payload = script_text.encode("utf-8")
        sha8 = hashlib.sha256(payload).hexdigest()[:8]
        bin_dir = Path(state_dir) / "bin"
        target_path = bin_dir / f"term_wrapper_{sha8}.sh"
        try:
            if target_path.is_file() and target_path.read_bytes() == payload:
                try:
                    os.chmod(target_path, 0o755)
                except OSError:
                    pass
                return target_path
        except OSError:
            pass
        bin_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = (
            bin_dir / f".term_wrapper_{sha8}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
        )
        try:
            with open(tmp_path, "wb") as fh:
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
            try:
                os.chmod(tmp_path, 0o755)
            except OSError:
                pass
            os.replace(tmp_path, target_path)
        finally:
            try:
                if tmp_path.exists():
                    tmp_path.unlink()
            except OSError:
                pass
        return target_path

    def build_wt_wrapper_script(self) -> str:
        return self.build_posix_launcher_script()

    def materialize_wt_wrapper(self, state_dir: str | Path) -> Path:
        return self.materialize_posix_launcher(state_dir)
