"""Unified execution planning, path discovery, permission clamping, and CLI arg builder."""

from __future__ import annotations

import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from typing import Any, Mapping

from .config import ConfigError, load_config_bundle, resolve_auto_handover
from .platform import get_platform
from .policy import (
    PRESET_TASK_ID_ENV,
    CallerIdentity,
    PolicyDeniedError,
    PolicyNoteOnlyError,
    canonical_policy_cli,
    canonicalize_target_entry,
    check_reviewer_non_escalation,
    compute_content_digest,
    evaluate_policy,
    resolve_bound_target_entry,
    resolve_caller,
)
from .roster import (
    ClaudeForbiddenError,
    _load_roster_state,
    is_claude_forbidden_name,
    resolve_model_for_entry,
    resolve_target,
)
from .schema import is_note_task_cli, validate_task_role

CODEX_SANDBOX_RANK: dict[str, int] = {
    "read-only": 0,
    "workspace-write": 1,
    "danger-full-access": 2,
}
CODEX_SANDBOX_ALIASES: dict[str, str] = {
    "yolo": "danger-full-access",
}

STRIPPED_DRYRUN_ENV_VARS: tuple[str, ...] = (
    "CLI_HUB_TERM_ID",
    "CLI_HUB_REOPEN_ID",
    "LORDOFAGENT_TERM_ID",
)
STRIPPED_CHILD_ENV_UPPER: frozenset[str] = frozenset(
    {
        "CLI_HUB_TERM_ID",
        "CLI_HUB_REOPEN_ID",
        "LORDOFAGENT_TERM_ID",
        "LORDOFAGENT_TASK_ID",
    }
)

DEFAULT_COMMANDER_DIRECTIVE = (
    "Act as an autonomous Commander. Plan stages, delegate work according to "
    "the active roster and policy, verify results, and return one verified final report."
)
DEFAULT_REVIEWER_DIRECTIVE = (
    "Act as an independent read-only reviewer. Inspect files and outputs "
    "without modifying repository code."
)

_EXEC_EXTS: frozenset[str] = frozenset({".exe", ".cmd", ".bat", ".ps1", ".com"})
_SHARED_TOOL_NAMES: frozenset[str] = frozenset({"python", "agy", "codex", "node"})
_CLAUDE_MODEL_RE = re.compile(
    r"(?i)(claude|anthropic|\bopus\b|\bsonnet\b|\bhaiku\b)"
)


class PermissionWideningError(ValueError):
    """Raised when an execution request attempts to widen profile role permissions."""

    error_code = "permission_widening_forbidden"


class ForbiddenModelError(ValueError):
    """Raised when a model violates profile forbiddenModelPatterns or provider rules."""

    error_code = "forbidden_model"


def get_env_ci(env_map: Mapping[str, str], name: str) -> str | None:
    """Case-insensitive environment lookup."""
    target = name.upper()
    for k, v in env_map.items():
        if k.upper() == target:
            return v
    return None


def pop_env_ci(env_dict: dict[str, str], name: str) -> None:
    """Case-insensitive environment removal."""
    target = name.upper()
    for k in [key for key in env_dict if key.upper() == target]:
        env_dict.pop(k, None)


def set_env_ci(env_dict: dict[str, str], name: str, value: str) -> None:
    """Case-insensitive environment assignment."""
    pop_env_ci(env_dict, name)
    env_dict[name] = value


def resolve_caller_path(path_value: str | Path) -> str:
    """Normalize caller path cleanly while preserving drive letter / segment casing."""
    raw = str(path_value).strip()
    if "~" in raw:
        raw = os.path.expanduser(raw)
    full = os.path.abspath(raw)
    if len(full) > 3:
        full = full.rstrip("\\/")
    return full


def is_dedicated_claude_path_dir(dir_entry: str) -> bool:
    """Return True if PATH directory entry is dedicated to Claude executables."""
    clean = dir_entry.strip().strip('"')
    if not clean:
        return False
    norm = clean.replace("/", "\\")
    if len(norm) > 3:
        norm = norm.rstrip("\\")
    if re.search(r"(?i)(^|[\\/])\.claude-native-home([\\/]|$)", norm):
        return True
    if re.search(r"(?i)[\\/]\.claude([\\/]|$)", norm):
        return True
    if re.search(r"(?i)[\\/]\.local[\\/]bin([\\/]|$)", norm):
        return True
    try:
        p = Path(norm)
        if not p.is_dir():
            return False
        exec_names: list[str] = []
        for child in p.iterdir():
            try:
                if not (child.is_file() or child.is_symlink()):
                    continue
            except OSError:
                continue
            lower = child.name.lower()
            ext = child.suffix.lower()
            stem = child.stem.lower()
            if (
                ext in _EXEC_EXTS
                or lower in _SHARED_TOOL_NAMES
                or stem == "claude"
            ):
                exec_names.append(lower)
        if not exec_names:
            return False
        return all(name.startswith("claude") for name in exec_names)
    except OSError:
        return False


def analyze_stripped_path(raw_path: str) -> tuple[str, list[str]]:
    """Strip dedicated Claude directories from PATH and return (clean_path, removed_dirs)."""
    kept: list[str] = []
    removed: list[str] = []
    if not raw_path:
        return "", []
    for entry in raw_path.split(os.pathsep):
        if not entry.strip():
            continue
        if is_dedicated_claude_path_dir(entry):
            removed.append(entry.strip())
        else:
            kept.append(entry)
    return os.pathsep.join(kept), removed


def strip_claude_from_path(raw_path: str) -> str:
    """Return PATH with dedicated Claude directories removed."""
    cleaned, _ = analyze_stripped_path(raw_path)
    return cleaned


def is_claude_executable_path(path: str | Path) -> bool:
    """Return True if path or its symlink/realpath targets Claude Code."""
    p_str = str(path).strip().strip('"')
    if not p_str:
        return False
    candidates = [p_str]
    try:
        candidates.append(os.path.realpath(p_str))
    except OSError:
        pass
    try:
        p_obj = Path(p_str)
        if p_obj.is_symlink():
            candidates.append(os.readlink(p_str))
    except OSError:
        pass
    for cand in candidates:
        low = str(cand).strip().strip('"').lower()
        if re.search(r"(^|[\\/])claude(\.(exe|cmd|bat|ps1))?$", low):
            return True
        if ".claude-native-home" in low:
            return True
    return False


def assert_not_claude_executable(executable_path: str | Path | None) -> None:
    """Raise ClaudeForbiddenError if executable_path targets Claude Code."""
    if executable_path is None or not str(executable_path).strip():
        return
    if is_claude_executable_path(executable_path):
        raise ClaudeForbiddenError(
            f"Refusing forbidden Claude executable path: {executable_path}"
        )


def resolve_real_home(env_map: Mapping[str, str] | None = None) -> Path:
    """Resolve real user profile directory, immune to USERPROFILE/HOME rewrites on Windows."""
    em = os.environ if env_map is None else env_map
    explicit = (get_env_ci(em, "LORDOFAGENT_REAL_HOME") or "").strip()
    if explicit:
        return Path(explicit).expanduser().resolve()
    if os.name == "nt":
        try:
            return get_platform().known_user_profile().resolve()
        except (NotImplementedError, OSError):
            pass
        hd = (get_env_ci(em, "HOMEDRIVE") or "").strip()
        hp = (get_env_ci(em, "HOMEPATH") or "").strip()
        if hd and hp:
            return Path(f"{hd}{hp}").expanduser().resolve()
        up = (get_env_ci(em, "USERPROFILE") or "").strip()
        if up:
            return Path(up).expanduser().resolve()
    home = (get_env_ci(em, "HOME") or "").strip()
    if home:
        return Path(home).expanduser().resolve()
    return Path.home().resolve()


def resolve_executors_dir(env_map: Mapping[str, str] | None = None) -> Path:
    """Resolve runtime-owned executors directory (<runtime_root>/executors or test override)."""
    em = os.environ if env_map is None else env_map
    for key in ("LORDOFAGENT_EXECUTORS_DIR", "LORDOFAGENT_WRAPPER_DIR"):
        explicit = (get_env_ci(em, key) or "").strip()
        if explicit:
            return Path(explicit).expanduser().resolve()
    rt_dir = (get_env_ci(em, "LORDOFAGENT_RUNTIME_DIR") or "").strip()
    sibling = Path(__file__).resolve().parent.parent.parent / "executors"
    if rt_dir:
        rt_exec = Path(rt_dir).expanduser().resolve() / "executors"
        if rt_exec.is_dir():
            return rt_exec
        if sibling.is_dir():
            return sibling
        return rt_exec
    return sibling


MIN_PYTHON_VERSION: tuple[int, int] = (3, 11)
_PY_VERSIONED_FLAGS: tuple[str, ...] = ("-3.14", "-3.13", "-3.12", "-3.11")
_PY_0P_LINE_RE = re.compile(
    r"^\s*-(?:V:)?(\d+)\.(\d+)(?:-[^\s*]+)?(?:\s+\*)?\s+(.+?)\s*$"
)
_PY_VERSION_AND_EXE_SNIPPET = (
    "import sys; "
    "print(f'{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}'); "
    "print(sys.executable)"
)


def _is_windows_store_python_stub(candidate: str) -> bool:
    low = os.path.normcase(os.path.abspath(candidate))
    return "\\microsoft\\windowsapps\\" in low


def _parse_py_0p_candidates(output: str) -> list[tuple[tuple[int, int], str]]:
    """Parse `py -0p` output and return >= MIN_PYTHON_VERSION (version, exe_path) sorted newest first."""
    candidates: list[tuple[tuple[int, int], str]] = []
    seen: set[str] = set()
    for raw_line in (output or "").splitlines():
        m = _PY_0P_LINE_RE.match(raw_line)
        if not m:
            continue
        major, minor = int(m.group(1)), int(m.group(2))
        if (major, minor) < MIN_PYTHON_VERSION:
            continue
        exe = m.group(3).strip().strip('"').strip("'")
        if not exe:
            continue
        # Strip trailing store/note annotations if present on non-path lines
        if exe.lower().endswith("(store)"):
            continue
        norm = os.path.normcase(os.path.abspath(exe))
        if norm in seen:
            continue
        if is_claude_executable_path(exe) or _is_windows_store_python_stub(exe):
            continue
        seen.add(norm)
        candidates.append(((major, minor), exe))
    candidates.sort(key=lambda item: item[0], reverse=True)
    return candidates


def _parse_python_version_and_exe(stdout: str) -> tuple[tuple[int, int, int] | None, str | None]:
    """Parse `<major>.<minor>.<micro>\\n<executable>` (or legacy single-line `<executable>`)."""
    lines = [line.strip() for line in (stdout or "").splitlines() if line.strip()]
    if not lines:
        return None, None
    m = re.match(r"^(\d+)\.(\d+)(?:\.(\d+))?$", lines[0])
    if m and len(lines) >= 2:
        vt = (int(m.group(1)), int(m.group(2)), int(m.group(3) or 0))
        return vt, lines[1]
    if m:
        vt = (int(m.group(1)), int(m.group(2)), int(m.group(3) or 0))
        return vt, None
    return None, lines[0]


def _probe_py_launcher_flag(
    py_launcher: str,
    flag: str,
    *,
    utf8_env: dict[str, str],
    creationflags: int,
) -> str | None:
    """Probe `py <flag>` and return its validated executable path iff >= MIN_PYTHON_VERSION."""
    try:
        proc = subprocess.run(
            [py_launcher, flag, "-S", "-c", _PY_VERSION_AND_EXE_SNIPPET],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5,
            env=utf8_env,
            creationflags=creationflags,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    vt, cand = _parse_python_version_and_exe(proc.stdout)
    if vt is not None and (vt[0], vt[1]) < MIN_PYTHON_VERSION:
        return None
    if (
        cand
        and Path(cand).is_file()
        and not is_claude_executable_path(cand)
        and not _is_windows_store_python_stub(cand)
    ):
        return cand
    return None


def _discover_python_via_py_launcher(
    py_launcher: str,
    *,
    utf8_env: dict[str, str],
    creationflags: int,
) -> str | None:
    """Probe `py -3`, then `py -0p`, then versioned `py -3.x` (>= 3.11) on Windows."""
    cand = _probe_py_launcher_flag(
        py_launcher, "-3", utf8_env=utf8_env, creationflags=creationflags
    )
    if cand:
        return cand

    # Default `py -3` was missing or < 3.11: inspect installed runtimes via `py -0p`
    try:
        list_proc = subprocess.run(
            [py_launcher, "-0p"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5,
            env=utf8_env,
            creationflags=creationflags,
        )
        if list_proc.returncode == 0 and list_proc.stdout:
            for _ver, exe_path in _parse_py_0p_candidates(list_proc.stdout):
                if Path(exe_path).is_file() and probe_python_version(exe_path).get("ok"):
                    return exe_path
    except (OSError, subprocess.SubprocessError):
        pass

    # Fallback: explicitly probe versioned `py -3.x` launchers (newest first)
    for flag in _PY_VERSIONED_FLAGS:
        cand = _probe_py_launcher_flag(
            py_launcher, flag, utf8_env=utf8_env, creationflags=creationflags
        )
        if cand:
            return cand
    return None


def _iter_path_python_candidates(path_val: str | None) -> list[str]:
    """Enumerate candidate python executables along PATH directories (beyond the first match)."""
    if not path_val:
        return []
    names = (
        ("python3.exe", "python.exe")
        if os.name == "nt"
        else ("python3.14", "python3.13", "python3.12", "python3.11", "python3", "python")
    )
    out: list[str] = []
    seen: set[str] = set()
    for raw_dir in path_val.split(os.pathsep):
        d = raw_dir.strip().strip('"')
        if not d:
            continue
        dp = Path(d)
        if not dp.is_dir():
            continue
        for name in names:
            cand = dp / name
            if not cand.is_file():
                continue
            cand_str = str(cand)
            norm = os.path.normcase(os.path.abspath(cand_str))
            if norm in seen:
                continue
            if is_claude_executable_path(cand_str) or _is_windows_store_python_stub(cand_str):
                continue
            seen.add(norm)
            out.append(cand_str)
    return out


def format_python_requirement_help(
    *,
    candidate: str | None,
    source: str,
    explicit: bool,
    probe: Mapping[str, Any],
    profile_path: str | Path | None = None,
) -> str:
    """Build an actionable error explaining what is wrong, where it is set, and how to fix it."""
    ver = probe.get("version")
    err = str(probe.get("error") or "").strip()
    if ver:
        problem = f"found Python {ver} (< 3.11)"
    elif err == "python_not_found":
        problem = "executable not found"
    elif err == "missing_python_path":
        problem = "no interpreter path configured or discovered"
    elif err:
        problem = f"interpreter check failed ({err})"
    else:
        problem = "interpreter is unusable"

    if source == "env":
        where = "environment variable LORDOFAGENT_PYTHON"
        fix = (
            "Update LORDOFAGENT_PYTHON to a Python >= 3.11 executable, "
            "or unset it to enable auto-discovery, or configure lordOfAgent.pythonPath in VS Code Settings."
        )
    elif source == "profile":
        loc = f"{profile_path} (paths.python)" if profile_path else "profile.json (paths.python)"
        where = loc
        fix = (
            f"Update paths.python in {loc} to a Python >= 3.11 executable, "
            "or clear it to enable auto-discovery, or set lordOfAgent.pythonPath in VS Code Settings."
        )
    else:
        where = "auto-discovery (py -3 / py -0p / py -3.x / PATH)"
        fix = (
            "Install Python 3.11+ and set lordOfAgent.pythonPath in VS Code Settings "
            "(or set LORDOFAGENT_PYTHON or profile.json paths.python)."
        )

    if explicit:
        return (
            f"Configured Python interpreter is invalid ({where}): {candidate!r} — {problem}. "
            f"LordOfAgent will not silently replace an explicitly configured interpreter. {fix}"
        )
    return (
        f"LordOfAgent requires Python >= 3.11 ({where}): "
        f"{(repr(candidate) + ' — ') if candidate else ''}{problem}. {fix}"
    )


def resolve_python_details(
    profile: Mapping[str, Any],
    env: Mapping[str, str] | None = None,
    *,
    config_dir: str | Path | None = None,
) -> dict[str, Any]:
    """Resolve and validate Python >= 3.11 without ever silently replacing explicit invalid config."""
    em = os.environ if env is None else env
    profile_path = (
        Path(config_dir) / "profile.json" if config_dir is not None else None
    )

    env_py = (get_env_ci(em, "LORDOFAGENT_PYTHON") or "").strip()
    if env_py:
        assert_not_claude_executable(env_py)
        probe = probe_python_version(env_py)
        ok = bool(probe.get("ok"))
        return {
            "ok": ok,
            "path": probe.get("path") if ok else env_py,
            "configured_path": env_py,
            "source": "env",
            "explicit": True,
            "version": probe.get("version"),
            "version_tuple": probe.get("version_tuple"),
            "meets_minimum": bool(probe.get("meets_minimum")),
            "error": None if ok else (probe.get("error") or "invalid_configured_python"),
            "help_message": None
            if ok
            else format_python_requirement_help(
                candidate=env_py,
                source="env",
                explicit=True,
                probe=probe,
                profile_path=profile_path,
            ),
            "probe": probe,
        }

    paths_cfg = profile.get("paths") or {}
    cfg_py = paths_cfg.get("python")
    if isinstance(cfg_py, str) and cfg_py.strip():
        clean_cfg = cfg_py.strip()
        assert_not_claude_executable(clean_cfg)
        probe = probe_python_version(clean_cfg)
        ok = bool(probe.get("ok"))
        return {
            "ok": ok,
            "path": probe.get("path") if ok else clean_cfg,
            "configured_path": clean_cfg,
            "source": "profile",
            "explicit": True,
            "version": probe.get("version"),
            "version_tuple": probe.get("version_tuple"),
            "meets_minimum": bool(probe.get("meets_minimum")),
            "error": None if ok else (probe.get("error") or "invalid_configured_python"),
            "help_message": None
            if ok
            else format_python_requirement_help(
                candidate=clean_cfg,
                source="profile",
                explicit=True,
                probe=probe,
                profile_path=profile_path,
            ),
            "probe": probe,
        }

    discovered = resolve_python_executable(profile, env=em)
    if discovered:
        probe = probe_python_version(discovered)
        ok = bool(probe.get("ok"))
        return {
            "ok": ok,
            "path": probe.get("path") or discovered,
            "configured_path": None,
            "source": "auto",
            "explicit": False,
            "version": probe.get("version"),
            "version_tuple": probe.get("version_tuple"),
            "meets_minimum": bool(probe.get("meets_minimum")),
            "error": None if ok else (probe.get("error") or "python_incompatible"),
            "help_message": None
            if ok
            else format_python_requirement_help(
                candidate=discovered,
                source="auto",
                explicit=False,
                probe=probe,
                profile_path=profile_path,
            ),
            "probe": probe,
        }

    empty_probe = {
        "ok": False,
        "exists": False,
        "path": None,
        "version": None,
        "version_tuple": None,
        "meets_minimum": False,
        "error": "python_not_found",
    }
    return {
        "ok": False,
        "path": None,
        "configured_path": None,
        "source": "auto",
        "explicit": False,
        "version": None,
        "version_tuple": None,
        "meets_minimum": False,
        "error": "python_not_found",
        "help_message": format_python_requirement_help(
            candidate=None,
            source="auto",
            explicit=False,
            probe=empty_probe,
            profile_path=profile_path,
        ),
        "probe": empty_probe,
    }


def _ps_single_quote_arg(value: str) -> str:
    return "'" + str(value).replace("'", "''") + "'"


def format_powershell_hub_command(
    python_exe: str | Path,
    hub_path: str | Path,
    subcommand: str = "",
) -> str:
    """Build a copyable PowerShell command using validated python_exe and hub_path (safe with spaces)."""
    py_str = str(python_exe).strip()
    hub_str = str(hub_path).strip()
    cmd = f"& {_ps_single_quote_arg(py_str)} -S {_ps_single_quote_arg(hub_str)}"
    sub = str(subcommand or "").strip()
    return f"{cmd} {sub}" if sub else cmd


def resolve_python_executable(
    profile: Mapping[str, Any],
    env: Mapping[str, str] | None = None,
) -> str | None:
    """Discover compatible Python (>=3.11): LORDOFAGENT_PYTHON -> profile.paths.python -> py -3/-0p/-3.x -> PATH -> sys.executable.

    Explicitly configured interpreters (LORDOFAGENT_PYTHON / profile.paths.python) are returned
    without silent fallback so callers can surface an actionable error when invalid.
    """
    em = os.environ if env is None else env
    env_py = (get_env_ci(em, "LORDOFAGENT_PYTHON") or "").strip()
    if env_py:
        assert_not_claude_executable(env_py)
        return env_py

    paths_cfg = profile.get("paths") or {}
    cfg_py = paths_cfg.get("python")
    if isinstance(cfg_py, str) and cfg_py.strip():
        assert_not_claude_executable(cfg_py.strip())
        return cfg_py.strip()

    utf8_env = {**dict(os.environ), **{str(k): str(v) for k, v in em.items()}}
    utf8_env["PYTHONUTF8"] = "1"
    utf8_env["PYTHONIOENCODING"] = "utf-8"

    path_val = get_env_ci(em, "PATH")
    py_launcher = shutil.which("py", path=path_val)
    if py_launcher and not is_claude_executable_path(py_launcher):
        creationflags = (
            getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
            if os.name == "nt"
            else 0
        )
        found_launcher = _discover_python_via_py_launcher(
            py_launcher, utf8_env=utf8_env, creationflags=creationflags
        )
        if found_launcher:
            return found_launcher

    tried_paths: set[str] = set()
    for name in ("python3", "python"):
        on_path = shutil.which(name, path=path_val)
        if (
            on_path
            and not is_claude_executable_path(on_path)
            and not _is_windows_store_python_stub(on_path)
        ):
            tried_paths.add(os.path.normcase(os.path.abspath(on_path)))
            if not Path(on_path).is_file() or probe_python_version(on_path).get("ok"):
                return on_path

    for cand_path in _iter_path_python_candidates(path_val):
        norm = os.path.normcase(os.path.abspath(cand_path))
        if norm in tried_paths:
            continue
        tried_paths.add(norm)
        if probe_python_version(cand_path).get("ok"):
            return cand_path

    if (
        sys.version_info >= MIN_PYTHON_VERSION
        and sys.executable
        and Path(sys.executable).is_file()
        and not is_claude_executable_path(sys.executable)
        and not _is_windows_store_python_stub(sys.executable)
    ):
        return sys.executable
    return None


def probe_python_version(
    python_exe: str | Path,
    *,
    timeout: float = 5.0,
) -> dict[str, Any]:
    """Probe a Python interpreter's version without loading LordOfAgent core."""
    raw = str(python_exe or "").strip()
    if not raw:
        return {
            "ok": False,
            "exists": False,
            "path": None,
            "version": None,
            "version_tuple": None,
            "meets_minimum": False,
            "error": "missing_python_path",
        }
    p = Path(raw).expanduser()
    resolved_exe = str(p) if p.is_file() else shutil.which(raw)
    if not resolved_exe or not Path(resolved_exe).is_file():
        return {
            "ok": False,
            "exists": False,
            "path": raw,
            "version": None,
            "version_tuple": None,
            "meets_minimum": False,
            "error": "python_not_found",
        }
    creationflags = (
        getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        if os.name == "nt"
        else 0
    )
    try:
        probe_env = dict(os.environ)
        probe_env["PYTHONUTF8"] = "1"
        probe_env["PYTHONIOENCODING"] = "utf-8"
        proc = subprocess.run(
            [
                resolved_exe,
                "-S",
                "-c",
                "import sys; print(f'{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}')",
            ],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            env=probe_env,
            creationflags=creationflags,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return {
            "ok": False,
            "exists": True,
            "path": resolved_exe,
            "version": None,
            "version_tuple": None,
            "meets_minimum": False,
            "error": f"python_probe_failed: {exc}",
        }
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()[:200]
        return {
            "ok": False,
            "exists": True,
            "path": resolved_exe,
            "version": None,
            "version_tuple": None,
            "meets_minimum": False,
            "error": f"python_exit_{proc.returncode}: {detail}" if detail else f"python_exit_{proc.returncode}",
        }
    ver_line = ""
    for line in (proc.stdout or "").splitlines():
        if line.strip():
            ver_line = line.strip()
            break
    m = re.match(r"^(\d+)\.(\d+)(?:\.(\d+))?", ver_line)
    if not m:
        return {
            "ok": False,
            "exists": True,
            "path": resolved_exe,
            "version": ver_line or None,
            "version_tuple": None,
            "meets_minimum": False,
            "error": f"unparseable_python_version: {ver_line!r}",
        }
    vt = (int(m.group(1)), int(m.group(2)), int(m.group(3) or 0))
    meets = (vt[0], vt[1]) >= MIN_PYTHON_VERSION
    return {
        "ok": meets,
        "exists": True,
        "path": resolved_exe,
        "version": f"{vt[0]}.{vt[1]}.{vt[2]}",
        "version_tuple": list(vt),
        "meets_minimum": meets,
        "error": None if meets else f"python_version_too_old: {vt[0]}.{vt[1]}.{vt[2]} < 3.11",
    }


def resolve_node_executable(
    profile: Mapping[str, Any],
    env: Mapping[str, str] | None = None,
) -> str | None:
    """Discover Node executable: LORDOFAGENT_NODE_EXE -> profile.paths.node -> node on PATH."""
    em = os.environ if env is None else env
    env_node = (get_env_ci(em, "LORDOFAGENT_NODE_EXE") or "").strip()
    if env_node:
        assert_not_claude_executable(env_node)
        return env_node

    paths_cfg = profile.get("paths") or {}
    cfg_node = paths_cfg.get("node")
    if isinstance(cfg_node, str) and cfg_node.strip():
        assert_not_claude_executable(cfg_node.strip())
        return cfg_node.strip()

    on_path = shutil.which("node", path=get_env_ci(em, "PATH"))
    if on_path and not is_claude_executable_path(on_path):
        return on_path
    return None


def resolve_claude_executable(
    profile: Mapping[str, Any],
    env: Mapping[str, str] | None = None,
) -> str | None:
    """Resolve Claude executable via the unified account resolver."""
    from .accounts import resolve_cli_account

    acct = resolve_cli_account("claude", profile=profile, env=env)
    return acct.get("executable")


def resolve_agy_executable(
    profile: Mapping[str, Any],
    env: Mapping[str, str] | None = None,
) -> str | None:
    """Discover agy executable via the unified account resolver."""
    from .accounts import resolve_cli_account

    acct = resolve_cli_account("agy", profile=profile, env=env)
    exe = acct.get("executable")
    if exe:
        assert_not_claude_executable(exe)
    return exe


def resolve_codex_launcher(
    profile: Mapping[str, Any],
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Resolve Codex launcher strategy via the unified account resolver."""
    from .accounts import resolve_cli_account

    acct = resolve_cli_account("codex", profile=profile, env=env)
    mode = str(acct.get("codex_mode") or "official_cli")
    exe = acct.get("executable")
    if mode == "runtime_module":
        return {
            "mode": "runtime_module",
            "executable": None,
            "runtimeModule": acct.get("runtime_module"),
            "useProxyCheck": bool(acct.get("use_proxy_check", False)),
        }
    if exe:
        assert_not_claude_executable(exe)
    return {
        "mode": mode,
        "executable": exe,
        "runtimeModule": None,
        "useProxyCheck": False,
    }


def resolve_task_dir(
    task_id: str,
    *,
    cwd: str | Path,
    state_dir: str | Path,
    profile: Mapping[str, Any],
) -> Path:
    """Resolve task artifact directory according to profile.taskDirMode ('state' vs 'cwd_tmp')."""
    clean_tid = str(task_id or "").strip()
    if (
        not clean_tid
        or "/" in clean_tid
        or "\\" in clean_tid
        or ".." in clean_tid
    ):
        raise ValueError(f"Invalid task_id for task directory: {task_id!r}")
    mode = str(profile.get("taskDirMode") or "state").strip()
    if mode == "cwd_tmp":
        return Path(cwd).expanduser().resolve() / "tmp" / "loa_tasks" / clean_tid
    return Path(state_dir).expanduser().resolve().parent / "tasks" / clean_tid


def resolve_codex_home(
    profile: Mapping[str, Any],
    env: Mapping[str, str] | None = None,
    *,
    explicit_cli_home: str | Path | None = None,
) -> str:
    """Resolve effective CODEX_HOME directory via the unified account resolver (profile -> env -> default)."""
    from .accounts import resolve_cli_account

    acct = resolve_cli_account(
        "codex",
        profile=profile,
        env=env,
        explicit_home=explicit_cli_home,
    )
    return str(acct["home"])


def _is_same_or_inside(candidate: Path, parent: Path) -> bool:
    cand_norm = os.path.normcase(os.path.abspath(str(candidate))).rstrip("\\/")
    par_norm = os.path.normcase(os.path.abspath(str(parent))).rstrip("\\/")
    if not cand_norm or not par_norm:
        return False
    return cand_norm == par_norm or cand_norm.startswith(par_norm + os.sep)


def resolve_agy_home_and_isolation(
    profile: Mapping[str, Any],
    env: Mapping[str, str] | None = None,
    *,
    resume_sid: str | None = None,
    requested_agy_home: str | Path | None = None,
    explicit_cli_home: str | Path | None = None,
) -> tuple[str, dict[str, Any]]:
    """Resolve effective agy CLI home and strictly gated isolation plan via the unified account resolver."""
    from .accounts import resolve_cli_account

    explicit_arg: str | Path | None = None
    if explicit_cli_home is not None and str(explicit_cli_home).strip():
        explicit_arg = explicit_cli_home
    elif requested_agy_home is not None and str(requested_agy_home).strip():
        explicit_arg = requested_agy_home

    acct = resolve_cli_account(
        "agy",
        profile=profile,
        env=env,
        explicit_home=explicit_arg,
        for_delegation=True,
        resume_sid=resume_sid,
    )
    return str(acct["home"]), dict(acct["isolation"])


def _check_forbidden_model_patterns(
    model_value: str | None,
    forbidden_patterns: list[str] | tuple[str, ...],
) -> None:
    if not model_value or not forbidden_patterns:
        return
    for pat in forbidden_patterns:
        if not isinstance(pat, str) or not pat:
            continue
        try:
            matched = bool(re.search(pat, model_value, re.IGNORECASE))
        except re.error:
            matched = pat.lower() in model_value.lower()
        if matched:
            raise ForbiddenModelError(
                f"Model {model_value!r} is forbidden by profile pattern {pat!r}"
            )


def _normalize_codex_model_input(raw_model: str | None) -> str | None:
    if raw_model is None:
        return None
    clean = str(raw_model).strip()
    if not clean:
        return None
    if re.match(r"(?i)^openai-codex/", clean):
        raise ForbiddenModelError(
            "Provider prefix 'openai-codex/' is forbidden. Pass bare Codex model slug or family."
        )
    m = re.match(r"(?i)^openai/(.+)$", clean)
    if m:
        clean = m.group(1).strip()
    return clean or None


def build_codex_arguments(
    *,
    mode: str,
    working_directory: str,
    sandbox: str,
    approval: str,
    resolved_model: str | None,
    effort: str | None,
    resume_sid: str | None = None,
    fork_sid: str | None = None,
) -> list[str]:
    """Build exact Codex CLI argument vector matching 0.7/v8 contract."""
    args: list[str] = ["exec"]
    if mode == "resume":
        if not resume_sid:
            raise ValueError("resume_sid is required for mode='resume'")
        args.extend(["resume", "--json", "--skip-git-repo-check"])
    elif mode == "fork":
        if not fork_sid:
            raise ValueError("fork_sid is required for mode='fork'")
        args.extend(["fork", "--json", "--skip-git-repo-check"])
    else:
        args.extend(
            [
                "--json",
                "--skip-git-repo-check",
                "-C",
                working_directory,
                "--sandbox",
                sandbox,
            ]
        )

    if resolved_model:
        args.extend(["-m", resolved_model])
    if effort:
        args.extend(["-c", f'model_reasoning_effort="{effort}"'])

    if mode in ("resume", "fork"):
        args.extend(["-c", f'sandbox_mode="{sandbox}"'])
    args.extend(["-c", f'approval_policy="{approval}"'])

    if mode == "resume" and resume_sid:
        args.append(resume_sid)
    elif mode == "fork" and fork_sid:
        args.append(fork_sid)
    args.append("-")
    return args


def build_agy_prompt(
    *,
    profile: Mapping[str, Any],
    role: str,
    task_text: str | None = None,
    task_file: str | Path | None = None,
) -> str:
    """Build agy --print prompt body with role directive and optional profile hardRulePreamble."""
    if task_file is not None and str(task_file).strip():
        resolved_tf = resolve_caller_path(task_file)
        prompt_body = (
            f'Read and execute the full brief in "{resolved_tf}". '
            "Follow every requirement and standing rule in that file."
        )
    elif task_text is not None and str(task_text).strip():
        prompt_body = str(task_text).strip()
    else:
        raise ValueError("Task content must be non-empty.")

    agy_cfg = (profile.get("execution") or {}).get("agy") or {}
    if role == "commander":
        raw_dir = agy_cfg.get("commanderDirective")
        directive = (
            raw_dir.strip()
            if isinstance(raw_dir, str) and raw_dir.strip()
            else DEFAULT_COMMANDER_DIRECTIVE
        )
        prompt = f"{directive} {prompt_body}"
    elif role == "reviewer":
        prompt = f"{DEFAULT_REVIEWER_DIRECTIVE} {prompt_body}"
    else:
        prompt = prompt_body

    preamble = agy_cfg.get("hardRulePreamble")
    if isinstance(preamble, str) and preamble.strip():
        prompt = f"{preamble.strip()} {prompt}"
    return prompt


def build_agy_arguments(
    *,
    mode: str,
    resolved_model: str | None,
    timeout_seconds: int,
    read_only: bool,
    agy_mode: str,
    skip_permissions: bool,
    resume_sid: str | None,
    prompt_text: str,
) -> list[str]:
    """Build exact agy CLI argument vector."""
    args: list[str] = []
    if resolved_model:
        args.extend(["--model", resolved_model])
    args.extend(["--output-format", "json", "--print-timeout", f"{int(timeout_seconds)}s"])

    if read_only or agy_mode == "plan":
        args.extend(["--mode", "plan"])
    elif skip_permissions:
        args.append("--dangerously-skip-permissions")

    if mode == "resume":
        if not resume_sid:
            raise ValueError("resume_sid is required for mode='resume'")
        args.extend(["--resume", resume_sid])

    args.append(f"--print={prompt_text}")
    return args


def _read_task_file_exact(path_val: str | Path) -> tuple[str, str]:
    resolved = resolve_caller_path(path_val)
    p = Path(resolved)
    if not p.is_file():
        raise ValueError(f"TaskFile does not exist: {resolved}")
    raw = p.read_bytes().decode("utf-8-sig", errors="replace")
    if not raw.strip():
        raise ValueError(f"TaskFile is empty: {resolved}")
    return raw, resolved


def _resolve_default_log_and_result(
    *,
    cli: str,
    log_path: str | Path | None,
    result_path: str | Path | None,
    state_dir: str | Path | None,
    env_map: Mapping[str, str],
) -> tuple[str, str]:
    if log_path is not None and str(log_path).strip():
        eff_log = resolve_caller_path(log_path)
    else:
        env_sd = (get_env_ci(env_map, "LORDOFAGENT_STATE_DIR") or "").strip()
        env_rt = (get_env_ci(env_map, "LORDOFAGENT_RUNTIME_DIR") or "").strip()
        lad = (get_env_ci(env_map, "LOCALAPPDATA") or "").strip()
        if state_dir is not None and str(state_dir).strip():
            default_log_dir = Path(resolve_caller_path(state_dir)) / "task_logs"
        elif env_sd:
            default_log_dir = Path(resolve_caller_path(env_sd)) / "task_logs"
        elif env_rt or not lad:
            import tempfile

            default_log_dir = Path(tempfile.gettempdir()) / "lordofagent_task_logs"
        else:
            default_log_dir = Path(lad) / "LordOfAgent" / "state" / "task_logs"
        import datetime
        import uuid

        stem = (
            f"{cli}_{datetime.datetime.now().strftime('%Y%m%d_%H%M%S')}"
            f"_{os.getpid()}_{uuid.uuid4().hex[:8]}"
        )
        eff_log = resolve_caller_path(default_log_dir / f"{stem}.log")

    if result_path is not None and str(result_path).strip():
        eff_res = resolve_caller_path(result_path)
    elif log_path is not None and str(log_path).strip():
        lp = Path(eff_log)
        eff_res = resolve_caller_path(lp.parent / f"{lp.stem}.result.md")
    else:
        lp = Path(eff_log)
        eff_res = resolve_caller_path(lp.parent / f"{lp.stem}.result.md")
    return eff_log, eff_res


def _pick_target_and_entry(
    *,
    cli: str | None,
    to: str | None,
    model: str | None,
    effort: str | None,
    role: str,
    caller_role: str | None = None,
    target_snapshot: Mapping[str, Any] | None,
    config_dir: str | Path | None,
) -> tuple[dict[str, Any], Any | None]:
    entries, by_alias, defaults = _load_roster_state(config_dir=config_dir)

    if target_snapshot is not None:
        snap_cli = str(target_snapshot.get("cli") or "").strip().lower()
        if snap_cli == "claude" or is_note_task_cli(snap_cli):
            raise ClaudeForbiddenError(
                f"Target snapshot CLI {snap_cli!r} is forbidden"
            )
        if snap_cli in ("codex", "agy"):
            snap_nick = str(target_snapshot.get("nickname") or "").strip() or snap_cli
            raw_m = target_snapshot.get("resolvedModel")
            snap_model = (
                str(raw_m).strip()
                if isinstance(raw_m, str) and raw_m.strip()
                else None
            )
            if snap_model and (
                _CLAUDE_MODEL_RE.search(snap_model)
                or is_claude_forbidden_name(snap_model, config_dir=config_dir)
            ):
                raise ClaudeForbiddenError(
                    f"Target model {snap_model!r} is forbidden: Claude execution targets are disallowed"
                )
            raw_e = target_snapshot.get("effort")
            snap_effort = (
                str(raw_e).strip().lower()
                if isinstance(raw_e, str) and raw_e.strip()
                else None
            )
            target = {
                "canonical": snap_nick,
                "nickname": snap_nick,
                "aliases": [snap_nick],
                "kind": "launch",
                "cli": snap_cli,
                "model": snap_model,
                "effort": snap_effort,
                "default_effort": snap_effort,
                "allowed_efforts": [snap_effort] if snap_effort else [],
                "never_launch": False,
            }
            return target, by_alias.get(snap_nick.lower())

    if to is not None and str(to).strip():
        target = resolve_target(
            str(to),
            role=role,
            caller_role=caller_role,
            model=model,
            config_dir=config_dir,
            warn_deprecated=False,
        )
        entry = by_alias.get(str(target["canonical"]).lower())
        return target, entry

    clean_cli = str(cli).strip().lower() if isinstance(cli, str) and cli.strip() else None
    if clean_cli == "claude":
        raise ClaudeForbiddenError(
            "Target CLI 'claude' is forbidden for direct execution"
        )

    if clean_cli is None:
        # Fallback when neither --cli nor --to is supplied
        for cand_cli in ("codex", "agy"):
            if cand_cli in defaults:
                target = resolve_target(
                    cand_cli,
                    role=role,
                    caller_role=caller_role,
                    model=model,
                    config_dir=config_dir,
                    warn_deprecated=False,
                )
                return target, by_alias.get(str(target["canonical"]).lower())
        raise ValueError("Specify --cli or --to")

    if clean_cli not in ("codex", "agy"):
        raise ValueError(f"Unsupported CLI {cli!r}; expected 'codex' or 'agy'")

    norm_model = _normalize_codex_model_input(model) if clean_cli == "codex" else (
        model.strip() if isinstance(model, str) and model.strip() else None
    )
    if norm_model is not None:
        if _CLAUDE_MODEL_RE.search(norm_model) or is_claude_forbidden_name(
            norm_model, config_dir=config_dir
        ):
            raise ClaudeForbiddenError(
                f"Model {norm_model!r} is forbidden: Claude/Anthropic models are disallowed"
            )
        cand_entry = by_alias.get(norm_model.lower())
        if (
            cand_entry is not None
            and cand_entry.kind == "launch"
            and cand_entry.cli == clean_cli
        ):
            eff_arg = effort.strip().lower() if isinstance(effort, str) and effort.strip() else None
            if eff_arg and eff_arg in cand_entry.allowed_efforts:
                target = resolve_target(
                    f"{cand_entry.canonical}-{eff_arg}",
                    config_dir=config_dir,
                    warn_deprecated=False,
                )
            else:
                target = resolve_target(
                    cand_entry.canonical,
                    config_dir=config_dir,
                    warn_deprecated=False,
                )
            return target, cand_entry

        eff_val = effort.strip().lower() if isinstance(effort, str) and effort.strip() else None
        target = {
            "canonical": clean_cli,
            "nickname": clean_cli,
            "aliases": [clean_cli],
            "kind": "launch",
            "cli": clean_cli,
            "model": norm_model,
            "effort": eff_val,
            "default_effort": eff_val,
            "allowed_efforts": [eff_val] if eff_val else [],
            "never_launch": False,
        }
        return target, None

    # No explicit --to and no --model: resolve via CLI x role defaults
    eff_arg = effort.strip().lower() if isinstance(effort, str) and effort.strip() else None
    raw_sel = f"{clean_cli}-{eff_arg}" if eff_arg else clean_cli
    try:
        target = resolve_target(
            raw_sel,
            role=role,
            caller_role=caller_role,
            config_dir=config_dir,
            warn_deprecated=False,
        )
    except ValueError:
        target = resolve_target(
            clean_cli,
            role=role,
            caller_role=caller_role,
            config_dir=config_dir,
            warn_deprecated=False,
        )
        if eff_arg:
            target = dict(target)
            target["effort"] = eff_arg
    picked_entry = by_alias.get(str(target["canonical"]).lower())
    return target, picked_entry


def build_execution_plan(
    *,
    cli: str | None = None,
    to: str | None = None,
    role: str = "worker",
    caller_role: str | None = None,
    mode: str = "new",
    cwd: str | Path | None = None,
    model: str | None = None,
    effort: str | None = None,
    sandbox: str | None = None,
    read_only: bool = False,
    resume_sid: str | None = None,
    fork_sid: str | None = None,
    agy_home: str | Path | None = None,
    codex_home: str | Path | None = None,
    task_text: str | None = None,
    task_file: str | Path | None = None,
    timeout_seconds: int = 43200,
    log_path: str | Path | None = None,
    result_path: str | Path | None = None,
    state_dir: str | Path | None = None,
    config_dir: str | Path | None = None,
    target_snapshot: Mapping[str, Any] | None = None,
    env: Mapping[str, str] | None = None,
    _bundle: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute a complete, validated execution plan from profile, roster, and inputs."""
    em = os.environ if env is None else env
    clean_role = str(role or "worker").strip().lower()
    validate_task_role(clean_role)

    clean_resume = (
        resume_sid.strip() if isinstance(resume_sid, str) and resume_sid.strip() else None
    )
    clean_fork = (
        fork_sid.strip() if isinstance(fork_sid, str) and fork_sid.strip() else None
    )
    if clean_resume and clean_fork:
        raise ValueError("Specify at most one of resume_sid or fork_sid")

    clean_mode = str(mode or "new").strip().lower()
    if clean_mode not in ("new", "resume", "fork"):
        raise ValueError(f"Unsupported execution mode {mode!r}; expected new, resume, or fork")
    if clean_mode == "new":
        if clean_resume:
            clean_mode = "resume"
        elif clean_fork:
            clean_mode = "fork"
    elif clean_mode == "resume" and not clean_resume:
        raise ValueError("resume_sid is required when mode is 'resume'")
    elif clean_mode == "fork" and not clean_fork:
        raise ValueError("fork_sid is required when mode is 'fork'")

    if isinstance(model, str) and model.strip():
        if _CLAUDE_MODEL_RE.search(model) or is_claude_forbidden_name(
            model, config_dir=config_dir
        ):
            raise ClaudeForbiddenError(
                f"Model {model!r} is forbidden: Claude/Anthropic models are disallowed"
            )

    bundle = _bundle if _bundle is not None else load_config_bundle(config_dir=config_dir)
    profile = bundle["profile"]
    working_dir = resolve_caller_path(
        str(cwd).strip() if cwd is not None and str(cwd).strip() else os.getcwd()
    )

    target, roster_entry = _pick_target_and_entry(
        cli=cli,
        to=to,
        model=model,
        effort=effort,
        role=clean_role,
        caller_role=caller_role,
        target_snapshot=target_snapshot,
        config_dir=config_dir,
    )

    priv_cfg = profile.get("privacy") if isinstance(profile.get("privacy"), Mapping) else {}
    privacy_plan = {
        "readAccountUsageFiles": bool(priv_cfg.get("readAccountUsageFiles", False)),
        "autoAgyUsageProbes": bool(priv_cfg.get("autoAgyUsageProbes", False)),
    }

    if target["kind"] in ("copy_for_user", "note_only"):
        if clean_fork or clean_resume:
            raise ClaudeForbiddenError(
                f"{target['nickname']} target never launches or resumes {target.get('target_cli') or target['cli']}"
            )
        return {
            "ok": True,
            "kind": target["kind"],
            "cli": target["cli"],
            "engine": target["cli"],
            "mode": clean_mode,
            "role": clean_role,
            "target": target,
            "workingDirectory": working_dir,
            "model": target.get("model"),
            "targetModel": target.get("model"),
            "effort": None,
            "reasoningEffort": None,
            "sandbox": None,
            "approval": None,
            "readOnly": False,
            "agyMode": None,
            "skipPermissions": False,
            "modeLabel": None,
            "cliHome": None,
            "agyHome": None,
            "privacy": privacy_plan,
            "isolation": {
                "enabled": False,
                "targetDir": None,
                "realHome": resolve_caller_path(resolve_real_home(em)),
                "syncJunctions": [],
                "syncLoginFiles": False,
                "pruneTopLevelFiles": False,
            },
            "launcher": None,
            "executable": None,
            "codexRuntimeModule": None,
            "useProxyCheck": False,
            "pythonExecutable": resolve_python_executable(profile, em),
            "forbiddenModelPatterns": list(
                (profile.get("codex") or {}).get("forbiddenModelPatterns") or []
            ),
            "resumeSessionId": None,
            "forkSessionId": None,
            "timeoutSeconds": int(timeout_seconds),
            "claudeBanChecked": True,
            "strippedEnvVars": list(STRIPPED_DRYRUN_ENV_VARS),
            "strippedPathDirs": [],
            "cleanPath": strip_claude_from_path(get_env_ci(em, "PATH") or ""),
            "logPath": None,
            "resultPath": None,
            "arguments": [],
            "task": task_text or "",
            "taskDirMode": profile.get("taskDirMode", "state"),
        }

    eff_cli = str(target["cli"]).strip().lower()
    if isinstance(cli, str) and cli.strip() and cli.strip().lower() != eff_cli:
        raise ValueError(
            f"Target {target['nickname']!r} uses CLI {eff_cli!r}, which does not match --cli {cli!r}"
        )
    if eff_cli == "agy" and clean_mode == "fork":
        raise ValueError("--fork is only supported for Codex targets, not agy")

    if eff_cli == "agy":
        eff_cli_home, isolation = resolve_agy_home_and_isolation(
            profile,
            em,
            resume_sid=clean_resume,
            requested_agy_home=agy_home,
            explicit_cli_home=None,
        )
        if isinstance(isolation, Mapping) and isolation.get("valid") is False:
            raise ValueError(
                f"agy_isolation_unavailable ({isolation.get('error') or 'invalid'}): "
                f"{isolation.get('message') or 'Requested agy isolation could not be established.'}"
            )
    else:
        eff_cli_home = resolve_codex_home(
            profile,
            em,
            explicit_cli_home=codex_home,
        )
        isolation = {
            "enabled": False,
            "targetDir": None,
            "realHome": resolve_caller_path(resolve_real_home(em)),
            "syncJunctions": [],
            "syncLoginFiles": False,
            "pruneTopLevelFiles": False,
        }

    eff_effort = (
        effort.strip().lower()
        if isinstance(effort, str) and effort.strip()
        else target.get("effort")
    )

    forbidden_patterns: list[str] = list(
        (profile.get("codex") or {}).get("forbiddenModelPatterns") or []
    )
    has_explicit_model = isinstance(model, str) and bool(model.strip())
    explicit_alias_resolved = False
    raw_model_val = (
        model.strip()
        if has_explicit_model
        else target.get("model")
    )
    if eff_cli == "codex":
        raw_model_val = _normalize_codex_model_input(raw_model_val)
        _check_forbidden_model_patterns(raw_model_val, forbidden_patterns)

        if target_snapshot is not None and not has_explicit_model:
            resolved_model = raw_model_val
        elif has_explicit_model:
            _, by_alias_mod, _ = _load_roster_state(config_dir=config_dir)
            m_entry = by_alias_mod.get(str(raw_model_val or "").strip().lower())
            if m_entry is not None and m_entry.kind == "launch" and m_entry.cli == "codex":
                resolved_model = resolve_model_for_entry(
                    m_entry,
                    effort=eff_effort,
                    codex_home=eff_cli_home,
                ) or raw_model_val
            else:
                resolved_model = raw_model_val
        elif roster_entry is not None:
            resolved_model = resolve_model_for_entry(
                roster_entry,
                effort=eff_effort,
                codex_home=eff_cli_home,
            )
            if not resolved_model and raw_model_val:
                resolved_model = raw_model_val
        else:
            resolved_model = raw_model_val
        _check_forbidden_model_patterns(resolved_model, forbidden_patterns)
    else:
        if target_snapshot is not None and not has_explicit_model:
            resolved_model = raw_model_val
        elif has_explicit_model:
            # A roster alias passed as --model resolves to that entry's model id.
            _, by_alias_mod, _ = _load_roster_state(config_dir=config_dir)
            m_entry = by_alias_mod.get(str(raw_model_val or "").strip().lower())
            if m_entry is not None and m_entry.kind == "launch" and m_entry.cli == eff_cli:
                resolved_model = resolve_model_for_entry(
                    m_entry,
                    effort=eff_effort,
                    codex_home=None,
                ) or raw_model_val
                explicit_alias_resolved = True
            else:
                resolved_model = raw_model_val
        elif not has_explicit_model and roster_entry is not None:
            resolved_model = resolve_model_for_entry(
                roster_entry,
                effort=eff_effort,
                codex_home=None,
            )
            if not resolved_model and raw_model_val:
                resolved_model = raw_model_val
        else:
            resolved_model = raw_model_val

    if (eff_cli == "agy" and resolved_model and clean_mode == "new"
            and (not has_explicit_model or explicit_alias_resolved) and target_snapshot is None):
        from .usage import resolve_agy_default_model

        resolved_model = resolve_agy_default_model(bundle["config_dir"], eff_cli_home, resolved_model)

    if resolved_model and (
        _CLAUDE_MODEL_RE.search(resolved_model)
        or is_claude_forbidden_name(resolved_model, config_dir=config_dir)
    ):
        raise ClaudeForbiddenError(
            f"Resolved model {resolved_model!r} is forbidden: Claude/Anthropic models are disallowed"
        )

    # Permissions (D6: requests can ONLY tighten, NEVER widen)
    eff_sandbox: str | None = None
    eff_approval: str | None = None
    eff_agy_mode: str | None = None
    eff_skip_permissions = False
    eff_mode_label: str | None = None
    eff_read_only = bool(read_only) or (clean_role == "reviewer")

    if eff_cli == "codex":
        cx_exec = ((profile.get("execution") or {}).get("codex") or {}).get(clean_role) or {}
        ceiling_sb = str(cx_exec.get("sandbox") or "workspace-write")
        eff_approval = str(cx_exec.get("approval") or "never")
        if sandbox is not None and str(sandbox).strip():
            req_sb = str(sandbox).strip().lower()
            req_sb = CODEX_SANDBOX_ALIASES.get(req_sb, req_sb)
            if req_sb not in CODEX_SANDBOX_RANK:
                raise ValueError(
                    f"Unsupported Codex sandbox {sandbox!r}; expected one of {tuple(CODEX_SANDBOX_RANK.keys())}"
                )
            if CODEX_SANDBOX_RANK[req_sb] > CODEX_SANDBOX_RANK[ceiling_sb]:
                raise PermissionWideningError(
                    f"Requested sandbox {req_sb!r} widens {clean_role} ceiling {ceiling_sb!r}"
                )
            eff_sandbox = req_sb
        else:
            eff_sandbox = ceiling_sb
        eff_read_only = eff_sandbox == "read-only"
    else:
        agy_exec = (profile.get("execution") or {}).get("agy") or {}
        role_agy = agy_exec.get(clean_role) or {}
        if eff_read_only:
            eff_agy_mode = "plan"
            eff_skip_permissions = False
            rev_label = (agy_exec.get("reviewer") or {}).get("modeLabel")
            eff_mode_label = (
                str(rev_label)
                if isinstance(rev_label, str) and rev_label.strip()
                else "CLI planning mode (no OS sandbox)"
            )
        else:
            eff_agy_mode = str(role_agy.get("mode") or "normal")
            eff_skip_permissions = (
                bool(role_agy.get("skipPermissions", False))
                and eff_agy_mode != "plan"
            )
            ml = role_agy.get("modeLabel")
            eff_mode_label = str(ml) if isinstance(ml, str) and ml.strip() else None

    python_exe = resolve_python_executable(profile, em)
    if eff_cli == "codex":
        launcher = resolve_codex_launcher(profile, em)
    else:
        agy_exe = resolve_agy_executable(profile, em)
        if agy_exe:
            assert_not_claude_executable(agy_exe)
        launcher = {
            "mode": "override"
            if (get_env_ci(em, "LORDOFAGENT_AGY_EXE") or "").strip()
            else "agy_cli",
            "executable": agy_exe,
            "runtimeModule": None,
            "useProxyCheck": False,
        }

    resolved_task_file: str | None = None
    loaded_task_text: str
    if task_file is not None and str(task_file).strip():
        loaded_task_text, resolved_task_file = _read_task_file_exact(task_file)
    elif task_text is not None:
        loaded_task_text = str(task_text)
        if not loaded_task_text.strip():
            raise ValueError("Task content must be non-empty.")
    else:
        loaded_task_text = ""

    if eff_cli == "codex":
        arguments = build_codex_arguments(
            mode=clean_mode,
            working_directory=working_dir,
            sandbox=eff_sandbox or "workspace-write",
            approval=eff_approval or "never",
            resolved_model=resolved_model,
            effort=eff_effort,
            resume_sid=clean_resume,
            fork_sid=clean_fork,
        )
        eff_task_payload = loaded_task_text
    else:
        if resolved_task_file is not None or (loaded_task_text and loaded_task_text.strip()):
            prompt_text = build_agy_prompt(
                profile=profile,
                role=clean_role,
                task_text=loaded_task_text if resolved_task_file is None else None,
                task_file=resolved_task_file,
            )
            arguments = build_agy_arguments(
                mode=clean_mode,
                resolved_model=resolved_model,
                timeout_seconds=timeout_seconds,
                read_only=eff_read_only,
                agy_mode=eff_agy_mode or "normal",
                skip_permissions=eff_skip_permissions,
                resume_sid=clean_resume,
                prompt_text=prompt_text,
            )
            eff_task_payload = prompt_text
        else:
            arguments = []
            eff_task_payload = ""

    raw_path = get_env_ci(em, "PATH") or ""
    clean_path, removed_path_dirs = analyze_stripped_path(raw_path)
    eff_log_path, eff_result_path = _resolve_default_log_and_result(
        cli=eff_cli,
        log_path=log_path,
        result_path=result_path,
        state_dir=state_dir,
        env_map=em,
    )

    node_exe = resolve_node_executable(profile, env=em) if eff_cli == "codex" else None

    return {
        "ok": True,
        "kind": "launch",
        "cli": eff_cli,
        "engine": eff_cli,
        "mode": clean_mode,
        "role": clean_role,
        "target": target,
        "targetEntry": roster_entry.canonical if roster_entry is not None else None,
        "workingDirectory": working_dir,
        "model": resolved_model,
        "targetModel": target.get("model"),
        "effort": eff_effort,
        "reasoningEffort": eff_effort,
        "sandbox": eff_sandbox,
        "approval": eff_approval,
        "readOnly": eff_read_only,
        "agyMode": eff_agy_mode,
        "skipPermissions": eff_skip_permissions,
        "modeLabel": eff_mode_label,
        "cliHome": eff_cli_home,
        "agyHome": eff_cli_home if eff_cli == "agy" else None,
        "privacy": privacy_plan,
        "isolation": isolation,
        "launcher": launcher,
        "executable": launcher.get("executable"),
        "codexRuntimeModule": launcher.get("runtimeModule"),
        "useProxyCheck": bool(launcher.get("useProxyCheck", False)),
        "pythonExecutable": python_exe,
        "nodeExecutable": node_exe,
        "forbiddenModelPatterns": forbidden_patterns,
        "resumeSessionId": clean_resume,
        "forkSessionId": clean_fork,
        "timeoutSeconds": int(timeout_seconds),
        "claudeBanChecked": True,
        "strippedEnvVars": list(STRIPPED_DRYRUN_ENV_VARS),
        "strippedPathDirs": removed_path_dirs,
        "cleanPath": clean_path,
        "logPath": eff_log_path,
        "resultPath": eff_result_path,
        "arguments": arguments,
        "task": eff_task_payload,
        "taskDirMode": profile.get("taskDirMode", "state"),
    }


def _find_task_id_for_sid(
    state: Mapping[str, Any] | None,
    *,
    cli: str,
    sid: str | None,
) -> tuple[str | None, str | None]:
    if not isinstance(state, Mapping) or not isinstance(sid, str) or not sid.strip():
        return None, None
    clean_sid = sid.strip()
    skey = clean_sid if ":" in clean_sid else f"{cli}:{clean_sid}"
    tasks = state.get("tasks")
    if isinstance(tasks, Mapping):
        matches = [
            t
            for t in tasks.values()
            if isinstance(t, Mapping)
            and (
                t.get("native_session_id") == clean_sid
                or t.get("session_key") == skey
                or t.get("session_key") == clean_sid
            )
        ]
        if matches:
            matches.sort(
                key=lambda t: (
                    1 if t.get("status") in {"queued", "running"} else 0,
                    str(t.get("updated_at") or t.get("created_at") or ""),
                ),
                reverse=True,
            )
            tid = matches[0].get("task_id")
            if isinstance(tid, str) and tid:
                return tid, skey
    return None, skey


def apply_exec_plan_policy(
    plan: dict[str, Any],
    *,
    to: str | None = None,
    task_text: str | None = None,
    state_dir: str | Path | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    state: Mapping[str, Any] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Any = None,
    cmdline_fn: Any = None,
    ui_verify_fn: Any = None,
) -> dict[str, Any]:
    """Enforce caller policy on a computed execution plan and verify LORDOFAGENT_PRESET_TASK_ID."""
    from .state import StateStore, resolve_state_dir

    em = dict(os.environ if env is None else env)
    eff_cli = canonical_policy_cli(plan.get("cli"))
    eff_mode = str(plan.get("mode") or "new")
    eff_role = str(plan.get("role") or "worker")
    is_fork = eff_mode == "fork"
    policy_action = "resume" if eff_mode in ("resume", "fork") else "launch_new"
    sid = plan.get("forkSessionId") or plan.get("resumeSessionId")

    loaded_state = dict(state) if isinstance(state, Mapping) else None
    preset_tid = (get_env_ci(em, PRESET_TASK_ID_ENV) or "").strip()

    if loaded_state is None:
        resolved_sdir = resolve_state_dir(state_dir)
        store = StateStore(resolved_sdir)
        if preset_tid:
            if not store.state_path.is_file():
                raise PolicyDeniedError(
                    f"{PRESET_TASK_ID_ENV}={preset_tid!r} requires an existing state.json",
                )
            loaded_state = store.load()
        elif store.state_path.is_file():
            loaded_state = store.load()
        else:
            loaded_state = {"tasks": {}, "sessions": {}, "terminals": {}}

    tasks = loaded_state.get("tasks", {}) if isinstance(loaded_state, Mapping) else {}
    target_tid_hint, target_skey_hint = _find_task_id_for_sid(
        loaded_state, cli=eff_cli, sid=sid if isinstance(sid, str) else None
    )

    if preset_tid:
        task_rec = tasks.get(preset_tid) if isinstance(tasks, Mapping) else None
        if not isinstance(task_rec, Mapping):
            raise PolicyDeniedError(
                f"forged or missing preset task {preset_tid!r} in state",
                details={"preset_task_id": preset_tid},
            )
        rec_cli = canonical_policy_cli(task_rec.get("cli"))
        if rec_cli != eff_cli:
            raise PolicyDeniedError(
                f"preset task {preset_tid!r} CLI mismatch: state={rec_cli!r}, plan={eff_cli!r}",
                details={"preset_task_id": preset_tid, "state_cli": rec_cli, "plan_cli": eff_cli},
            )
        rec_role = str(task_rec.get("role") or "worker")
        if rec_role != eff_role:
            raise PolicyDeniedError(
                f"preset task {preset_tid!r} role mismatch: state={rec_role!r}, plan={eff_role!r}",
                details={"preset_task_id": preset_tid, "state_role": rec_role, "plan_role": eff_role},
            )
        rec_status = str(task_rec.get("status") or "")
        if rec_status in ("cancelled", "failed", "completed", "taken_over"):
            raise PolicyDeniedError(
                f"preset task {preset_tid!r} already ended with status={rec_status!r}",
                details={"preset_task_id": preset_tid, "status": rec_status},
            )

        auth_caller = str(task_rec.get("authorized_caller") or "").strip().lower()
        if not auth_caller or auth_caller == "unknown":
            raise PolicyDeniedError(
                f"preset task {preset_tid!r} lacks a valid authorized_caller",
                details={"preset_task_id": preset_tid},
            )
        auth_source = str(task_rec.get("authorized_caller_source") or "preset_task")
        auth_ctid = task_rec.get("authorized_caller_task_id")
        auth_ctid_str = str(auth_ctid).strip() if isinstance(auth_ctid, str) and auth_ctid.strip() else None
        auth_role: str | None = None
        if auth_ctid_str and isinstance(tasks, Mapping):
            parent_rec = tasks.get(auth_ctid_str)
            if isinstance(parent_rec, Mapping):
                raw_pr = parent_rec.get("role")
                auth_role = str(raw_pr).strip().lower() if raw_pr else None

        caller_ident = CallerIdentity(
            caller=auth_caller,
            source=auth_source,
            caller_task_id=auth_ctid_str,
            caller_role=auth_role,
        )
    else:
        raw_plan_task = plan.get("task")
        if task_text is not None:
            prompt_text = task_text
        elif isinstance(raw_plan_task, str):
            prompt_text = raw_plan_task
        elif isinstance(raw_plan_task, Mapping):
            prompt_text = str(raw_plan_task.get("rawText") or "")
        else:
            prompt_text = ""
        caller_ident = resolve_caller(
            action="exec_plan",
            target=str(to or eff_cli),
            content_digest=compute_content_digest(prompt_text),
            env=em,
            state=loaded_state,
            proc_map=proc_map,
            get_ancestors=get_ancestors,
            cmdline_fn=cmdline_fn,
            ui_verify_fn=ui_verify_fn,
        )

    check_reviewer_non_escalation(
        caller_ident.caller_role,
        action=eff_mode,
        target_role=eff_role,
        caller_task_id=caller_ident.caller_task_id,
    )

    raw_plan_te = plan.get("targetEntry")
    plan_te = (
        raw_plan_te.strip()
        if isinstance(raw_plan_te, str) and raw_plan_te.strip()
        else None
    )
    if plan_te is None and isinstance(to, str) and to.strip():
        cand_te, cand_cli = canonicalize_target_entry(to, config_dir=config_dir)
        if cand_te is not None and cand_cli == eff_cli:
            plan_te = cand_te
    if plan_te is None and preset_tid:
        plan_te = resolve_bound_target_entry(
            state=loaded_state,
            target_cli=eff_cli,
            target_task_id=preset_tid,
            config_dir=config_dir,
        )

    bound_te = (
        resolve_bound_target_entry(
            state=loaded_state,
            target_cli=eff_cli,
            target_task_id=target_tid_hint,
            target_session_key=target_skey_hint,
            config_dir=config_dir,
        )
        if eff_mode in ("resume", "fork")
        else None
    )
    if is_fork:
        eval_target_entry = plan_te
        eval_source_entry = bound_te if bound_te is not None else plan_te
    elif eff_mode == "resume":
        eval_target_entry = bound_te if bound_te is not None else plan_te
        eval_source_entry = None
    else:
        eval_target_entry = plan_te
        eval_source_entry = None

    decision = evaluate_policy(
        caller_ident.caller,
        eff_cli,
        policy_action,
        config_dir=config_dir,
        state=loaded_state,
        caller_task_id=caller_ident.caller_task_id,
        caller_role=caller_ident.caller_role,
        target_task_id=target_tid_hint,
        target_session_key=target_skey_hint,
        target_entry=eval_target_entry,
        source_target_entry=eval_source_entry,
        is_fork=is_fork,
        caller_identity=caller_ident,
    )
    if not decision.config_valid or decision.effect == "deny":
        raise PolicyDeniedError(
            f"exec plan denied ({caller_ident.caller}, {eff_cli}, {eff_mode}): {decision.reason}",
            decision=decision,
        )
    if decision.effect == "note_only":
        raise PolicyNoteOnlyError(
            f"exec plan refused: policy resolved to note_only ({caller_ident.caller}, {eff_cli}, {eff_mode})",
            decision=decision,
        )

    profile: Mapping[str, Any] | None = None
    try:
        profile = load_config_bundle(config_dir=config_dir).get("profile")
    except ConfigError:
        profile = None

    out = dict(plan)
    out["authorizedCaller"] = caller_ident.caller
    out["authorizedCallerSource"] = caller_ident.source
    out["allowHandover"] = resolve_auto_handover(decision, profile)
    out["policyDecision"] = decision.to_dict()
    return out
