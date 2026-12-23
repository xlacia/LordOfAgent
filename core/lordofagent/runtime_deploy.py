"""Atomic versioned runtime deployment, stable shims, and rollback for LordOfAgent."""

from __future__ import annotations

import ast
import base64
import contextlib
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import marshal
import os
from pathlib import Path
import re
import shutil
import stat
import struct
import sys
import time
from typing import Any, Sequence
import uuid
import zlib

from .platform import get_platform
from .schema import CORE_VERSION, SCHEMA_VERSION, utc_now_iso
from . import state as _state

KEEP_VERSIONS = 3
DEPLOY_RETRIES = 25
DEPLOY_LOCK_TIMEOUT = 15.0
_FILE_ATTRIBUTE_REPARSE_POINT = 0x400

DEPLOY_LOCK_FILENAME = "deploy.lock"
POINTER_FILENAME = "current.json"
COMMITTED_MARKER_FILENAME = ".committed"
FLAT_MIGRATION_SENTINEL = ".flat_migration_in_progress"
VERSIONS_DIRNAME = "versions"

ENTRY_SHIM_REL_PATHS: tuple[str, ...] = (
    "core/hub.py",
    "hooks/claude_hook.py",
    "hooks/codex_hook.py",
    "hooks/agy_hook.py",
    "executors/invoke_codex.ps1",
    "executors/invoke_codex.js",
    "executors/invoke_agy.ps1",
)

_BOOT_SHIM_NAME_RE = re.compile(r"^_boot_[0-9a-f]{16}\.py$")
_BOOT_SHIM_STEM_RE = re.compile(r"^_boot_[0-9a-f]{16}$")
_BOOT_SHIM_PYC_RE = re.compile(r"^_boot_[0-9a-f]{16}\..+\.pyc$")


def boot_shim_basename(
    boot_bytes: bytes | None = None, *, boot_sha256: str | None = None
) -> str:
    """Return immutable content-addressed stem '_boot_<sha16>' for bootstrap bytes."""
    if boot_sha256 is None:
        raw = build_hook_shim_boot() if boot_bytes is None else boot_bytes
        boot_sha256 = hashlib.sha256(raw).hexdigest()
    return f"_boot_{boot_sha256[:16]}"


def boot_shim_rel_path(
    boot_bytes: bytes | None = None, *, boot_sha256: str | None = None
) -> str:
    """Return relative runtime path 'hooks/_boot_<sha16>.py' for bootstrap bytes."""
    return f"hooks/{boot_shim_basename(boot_bytes, boot_sha256=boot_sha256)}.py"


def is_managed_boot_shim_name(name: str) -> bool:
    """Return True for canonical _boot_<hex16>.py and legacy _shim_boot.py names."""
    return name == "_shim_boot.py" or bool(_BOOT_SHIM_NAME_RE.match(name))


def is_managed_boot_shim_rel_path(rel_path: str) -> bool:
    """Return True for hooks/_boot_<hex16>.py and legacy hooks/_shim_boot.py."""
    return rel_path == "hooks/_shim_boot.py" or (
        rel_path.startswith("hooks/")
        and bool(_BOOT_SHIM_NAME_RE.match(rel_path[len("hooks/") :]))
    )


def is_managed_boot_pyc_name(name: str) -> bool:
    """Return True for precompiled _boot_<hex16>.<key>.pyc and legacy _shim_boot.<key>.pyc."""
    return (name.startswith("_shim_boot.") and name.endswith(".pyc")) or bool(
        _BOOT_SHIM_PYC_RE.match(name)
    )


def shim_rel_paths_for(boot_rel: str) -> tuple[str, ...]:
    """Return ordered canonical shim paths for a given bootstrap rel_path."""
    return (
        "core/hub.py",
        boot_rel,
        "hooks/claude_hook.py",
        "hooks/codex_hook.py",
        "hooks/agy_hook.py",
    )

LEGACY_REQUIRED_FILES: tuple[str, ...] = (
    "core/hub.py",
    "core/lordofagent/__init__.py",
    "core/lordofagent/cli.py",
    "core/lordofagent/state.py",
    "core/lordofagent/schema.py",
    "core/lordofagent/hook_runtime.py",
    "hooks/_fast_entry.py",
    "hooks/claude_hook.py",
    "hooks/codex_hook.py",
    "hooks/agy_hook.py",
)

DEPLOY_REQUIRED_FILES: tuple[str, ...] = (
    "core/hub.py",
    "core/_statusline_relay.py",
    "core/lordofagent/__init__.py",
    "core/lordofagent/accounts.py",
    "core/lordofagent/cli.py",
    "core/lordofagent/cleanup.py",
    "core/lordofagent/state.py",
    "core/lordofagent/schema.py",
    "core/lordofagent/hook_runtime.py",
    "core/lordofagent/hooks_manage.py",
    "core/lordofagent/binding.py",
    "core/lordofagent/batch.py",
    "core/lordofagent/cards.py",
    "core/lordofagent/config.py",
    "core/lordofagent/conversation.py",
    "core/lordofagent/doctor.py",
    "core/lordofagent/isolation.py",
    "core/lordofagent/legacy_import.py",
    "core/lordofagent/tasks.py",
    "core/lordofagent/roster.py",
    "core/lordofagent/roundtable.py",
    "core/lordofagent/roundtable_format.py",
    "core/lordofagent/delegate.py",
    "core/lordofagent/execution.py",
    "core/lordofagent/policy.py",
    "core/lordofagent/skills_install.py",
    "core/lordofagent/ledger.py",
    "core/lordofagent/packer.py",
    "core/lordofagent/budget.py",
    "core/lordofagent/transcripts.py",
    "core/lordofagent/proc_win.py",
    "core/lordofagent/titles.py",
    "core/lordofagent/terminal_backend.py",
    "core/lordofagent/usage.py",
    "core/lordofagent/platform/__init__.py",
    "core/lordofagent/platform/base.py",
    "core/lordofagent/platform/darwin.py",
    "core/lordofagent/platform/win32.py",
    "core/lordofagent/runtime_deploy.py",
    "hooks/_fast_entry.py",
    "hooks/claude_hook.py",
    "hooks/codex_hook.py",
    "hooks/agy_hook.py",
    "executors/invoke_codex.ps1",
    "executors/invoke_codex.js",
    "executors/invoke_agy.ps1",
)

_V092_NEW_FILES: tuple[str, ...] = (
    "core/lordofagent/conversation.py",
    "core/lordofagent/isolation.py",
    "core/lordofagent/roundtable.py",
    "core/lordofagent/roundtable_format.py",
)

_V080_REQUIRED_FILES: tuple[str, ...] = tuple(
    p
    for p in DEPLOY_REQUIRED_FILES
    if p not in (
        "core/_statusline_relay.py",
        "core/lordofagent/usage.py",
        "core/lordofagent/platform/darwin.py",
        "core/lordofagent/accounts.py",
        "core/lordofagent/cleanup.py",
        *_V092_NEW_FILES,
    )
)

_V081_V082_REQUIRED_FILES: tuple[str, ...] = tuple(
    p
    for p in DEPLOY_REQUIRED_FILES
    if p not in (
        "core/_statusline_relay.py",
        "core/lordofagent/accounts.py",
        "core/lordofagent/cleanup.py",
        *_V092_NEW_FILES,
    )
)

_V083_V085_REQUIRED_FILES: tuple[str, ...] = tuple(
    p
    for p in DEPLOY_REQUIRED_FILES
    if p not in (
        "core/lordofagent/accounts.py",
        "core/lordofagent/cleanup.py",
        *_V092_NEW_FILES,
    )
)

_V090_V091_REQUIRED_FILES: tuple[str, ...] = tuple(
    p for p in DEPLOY_REQUIRED_FILES if p not in _V092_NEW_FILES
)

REQUIRED_VERSION_FILES: tuple[str, ...] = DEPLOY_REQUIRED_FILES

_VERSION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


class DeploySourceRequiredError(ValueError):
    """Raised when --source is omitted while running inside a deployed runtime."""


class LiveRuntimeDeployBlockedError(ValueError):
    """Raised when a test harness attempts to mutate the live runtime directory."""

    error_code = "live_runtime_deploy_blocked_in_test"

    def __init__(
        self,
        message: str,
        *,
        dest_dir: Path | None = None,
        live_dir: Path | None = None,
    ) -> None:
        super().__init__(message)
        self.dest_dir = dest_dir
        self.live_dir = live_dir


class DeployRuntimeError(RuntimeError):
    """Runtime deployment error carrying verified rollback status and any residuals."""

    def __init__(
        self,
        message: str,
        *,
        rolled_back: bool,
        rollback_errors: list[dict[str, str]],
        residual_files: list[str],
        files_replaced: int = 0,
        prune_warnings: list[str] | None = None,
    ) -> None:
        super().__init__(message)
        self.rolled_back = rolled_back
        self.rollback_errors = rollback_errors
        self.residual_files = residual_files
        self.files_replaced = files_replaced
        self.prune_warnings = list(prune_warnings or [])


def is_valid_version_id(version_id: Any) -> bool:
    """Validate version_id against strict non-traversal character and length rules."""
    if not isinstance(version_id, str) or ".." in version_id:
        return False
    return bool(_VERSION_ID_RE.match(version_id))


def _split_safe_rel_path(rel_path: Any) -> list[str] | None:
    if not isinstance(rel_path, str) or not rel_path:
        return None
    if rel_path.startswith("/") or "\\" in rel_path or "\x00" in rel_path or ":" in rel_path:
        return None
    parts = rel_path.split("/")
    for part in parts:
        if not part or part in (".", ".."):
            return None
    return parts


def compute_tree_sha256(rel_sha_pairs: list[tuple[str, str]]) -> str:
    """Compute deterministic aggregate SHA-256 over sorted 'rel_path:sha256\\n' lines."""
    lines = [f"{rel_path}:{sha}\n" for rel_path, sha in sorted(rel_sha_pairs)]
    return hashlib.sha256("".join(lines).encode("utf-8")).hexdigest()


def compute_pyc_map_digest(pyc_map: dict[str, str]) -> str:
    """Compute deterministic SHA-256 over sorted '<key>:<sha256>\\n' lines of a pyc map."""
    lines = [f"{k}:{v}\n" for k, v in sorted(pyc_map.items())]
    return hashlib.sha256("".join(lines).encode("utf-8")).hexdigest()


def parse_core_version_bytes(
    raw: bytes,
    *,
    strict: bool = True,
    default: str = CORE_VERSION,
    filename: str = "<schema.py>",
) -> str:
    """Parse CORE_VERSION from in-memory schema.py bytes via AST."""
    try:
        tree = ast.parse(raw.decode("utf-8"), filename=filename)
    except (UnicodeDecodeError, SyntaxError, ValueError) as exc:
        if strict:
            raise ValueError(f"Failed to parse CORE_VERSION from {filename}: {exc}") from exc
        return default
    for node in tree.body:
        target_val: str | None = None
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if (
                    isinstance(target, ast.Name)
                    and target.id == "CORE_VERSION"
                    and isinstance(node.value, ast.Constant)
                    and isinstance(node.value.value, str)
                ):
                    target_val = node.value.value.strip()
        elif (
            isinstance(node, ast.AnnAssign)
            and isinstance(node.target, ast.Name)
            and node.target.id == "CORE_VERSION"
            and isinstance(node.value, ast.Constant)
            and isinstance(node.value.value, str)
        ):
            target_val = node.value.value.strip()
        if target_val and is_valid_version_id(target_val):
            return target_val
    if strict:
        raise ValueError(f"Missing or invalid CORE_VERSION in {filename}")
    return default


def read_source_core_version(
    source_root: Path, *, strict: bool = True, default: str = CORE_VERSION
) -> str:
    """Parse CORE_VERSION from source_root/core/lordofagent/schema.py via AST."""
    schema_path = source_root / "core" / "lordofagent" / "schema.py"
    try:
        raw = schema_path.read_bytes()
    except OSError as exc:
        if strict:
            raise ValueError(f"Unable to read {schema_path}: {exc}") from exc
        return default
    return parse_core_version_bytes(
        raw, strict=strict, default=default, filename=str(schema_path)
    )


def parse_schema_version_bytes(
    raw: bytes,
    *,
    strict: bool = True,
    default: int = 1,
    filename: str = "<schema.py>",
) -> int:
    """Parse integer SCHEMA_VERSION from in-memory schema.py bytes via AST."""
    try:
        tree = ast.parse(raw.decode("utf-8"), filename=filename)
    except (UnicodeDecodeError, SyntaxError, ValueError) as exc:
        if strict:
            raise ValueError(f"Failed to parse SCHEMA_VERSION from {filename}: {exc}") from exc
        return default
    for node in tree.body:
        target_val: Any = None
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if (
                    isinstance(target, ast.Name)
                    and target.id == "SCHEMA_VERSION"
                    and isinstance(node.value, ast.Constant)
                    and type(node.value.value) is int
                ):
                    target_val = node.value.value
        elif (
            isinstance(node, ast.AnnAssign)
            and isinstance(node.target, ast.Name)
            and node.target.id == "SCHEMA_VERSION"
            and isinstance(node.value, ast.Constant)
            and type(node.value.value) is int
        ):
            target_val = node.value.value
        if type(target_val) is int and target_val >= 1:
            return target_val
    if strict:
        raise ValueError(f"Missing or invalid integer SCHEMA_VERSION in {filename}")
    return default


def read_source_schema_version(
    source_root: Path, *, strict: bool = False, default: int = 1
) -> int:
    """Parse integer SCHEMA_VERSION from source_root/core/lordofagent/schema.py via AST."""
    schema_path = source_root / "core" / "lordofagent" / "schema.py"
    try:
        raw = schema_path.read_bytes()
    except OSError as exc:
        if strict:
            raise ValueError(f"Unable to read {schema_path}: {exc}") from exc
        return default
    return parse_schema_version_bytes(
        raw, strict=strict, default=default, filename=str(schema_path)
    )


def _detect_has_version_cmd_bytes(
    raw: bytes, *, filename: str = "<cli.py>"
) -> bool:
    """Return True if in-memory cli.py bytes register a 'version' subcommand."""
    try:
        tree = ast.parse(raw.decode("utf-8"), filename=filename)
    except (UnicodeDecodeError, SyntaxError, ValueError):
        return False
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "add_parser"
            and node.args
            and isinstance(node.args[0], ast.Constant)
            and node.args[0].value == "version"
        ):
            return True
    return False


def _detect_has_version_cmd(source_root: Path) -> bool:
    """Return True if source_root/core/lordofagent/cli.py registers a 'version' subcommand."""
    cli_path = source_root / "core" / "lordofagent" / "cli.py"
    try:
        raw = cli_path.read_bytes()
    except OSError:
        return False
    return _detect_has_version_cmd_bytes(raw, filename=str(cli_path))


def collect_runtime_sources(source_root: Path) -> list[tuple[str, Path]]:
    """Collect runtime Python files from a source checkout."""
    sources: list[tuple[str, Path]] = []
    hub_py = source_root / "core" / "hub.py"
    if not hub_py.is_file():
        raise ValueError(f"Missing core entrypoint: {hub_py}")
    sources.append(("core/hub.py", hub_py))
    slr_py = source_root / "core" / "_statusline_relay.py"
    if slr_py.is_file() and not _is_symlink_or_reparse(slr_py):
        sources.append(("core/_statusline_relay.py", slr_py))

    for sub_rel in ("core/lordofagent", "hooks"):
        sub_dir = source_root / Path(sub_rel)
        if not sub_dir.is_dir():
            raise ValueError(f"Missing source directory: {sub_dir}")
        for py_file in sorted(sub_dir.rglob("*.py")):
            rel_parts = py_file.relative_to(sub_dir).parts
            if any(part in ("__pycache__", "tests", "fixtures") for part in rel_parts):
                continue
            if not py_file.is_file():
                continue
            rel_path = py_file.relative_to(source_root).as_posix()
            if rel_path.startswith("hooks/") and is_managed_boot_shim_name(py_file.name):
                continue
            sources.append((rel_path, py_file))

    executors_dir = source_root / "executors"
    if executors_dir.is_dir() and not executors_dir.is_symlink():
        for exe_name in ("invoke_codex.ps1", "invoke_codex.js", "invoke_agy.ps1"):
            exe_path = executors_dir / exe_name
            if exe_path.is_file() and not _is_symlink_or_reparse(exe_path):
                sources.append((f"executors/{exe_name}", exe_path))

    collected = {rel for rel, _ in sources}
    req_set = DEPLOY_REQUIRED_FILES
    # Only archived/staged 0.8.0 source trees with a matching 0.8.0 manifest may omit
    # usage.py / darwin.py / _statusline_relay.py; archived 0.8.1/0.8.2 source trees
    # with matching manifests may omit _statusline_relay.py; 0.8.3+ enforces all files.
    if (
        "core/lordofagent/usage.py" not in collected
        or "core/lordofagent/platform/darwin.py" not in collected
        or "core/_statusline_relay.py" not in collected
        or "core/lordofagent/accounts.py" not in collected
        or "core/lordofagent/cleanup.py" not in collected
        or any(nf not in collected for nf in _V092_NEW_FILES)
    ):
        man_path = source_root / "manifest.json"
        if man_path.is_file():
            try:
                man = json.loads(man_path.read_bytes().decode("utf-8"))
            except (OSError, UnicodeDecodeError, ValueError):
                man = None
            src_ver = read_source_core_version(source_root, strict=False)
            if (
                isinstance(man, dict)
                and man.get("core_version") == "0.8.0"
                and isinstance(man.get("files"), dict)
                and all(
                    opt in collected or opt not in man["files"]
                    for opt in (
                        "core/_statusline_relay.py",
                        "core/lordofagent/usage.py",
                        "core/lordofagent/platform/darwin.py",
                    )
                )
                and src_ver == "0.8.0"
            ):
                req_set = _V080_REQUIRED_FILES
            elif (
                isinstance(man, dict)
                and man.get("core_version") in ("0.8.1", "0.8.2")
                and isinstance(man.get("files"), dict)
                and ("core/_statusline_relay.py" in collected or "core/_statusline_relay.py" not in man["files"])
                and src_ver == man.get("core_version")
            ):
                req_set = _V081_V082_REQUIRED_FILES
            elif (
                isinstance(man, dict)
                and man.get("core_version") in ("0.8.3", "0.8.4", "0.8.5")
                and isinstance(man.get("files"), dict)
                and all(
                    opt in collected or opt not in man["files"]
                    for opt in ("core/lordofagent/accounts.py", "core/lordofagent/cleanup.py")
                )
                and src_ver == man.get("core_version")
            ):
                req_set = _V083_V085_REQUIRED_FILES
            elif (
                isinstance(man, dict)
                and man.get("core_version") in ("0.9.0", "0.9.1")
                and isinstance(man.get("files"), dict)
                and all(opt in collected or opt not in man["files"] for opt in _V092_NEW_FILES)
                and src_ver == man.get("core_version")
            ):
                req_set = _V090_V091_REQUIRED_FILES
    missing = [req for req in req_set if req not in collected]
    if missing:
        raise ValueError(
            f"Incomplete runtime source tree under {source_root}; missing: {', '.join(missing)}"
        )
    return sources


def _collect_existing_flat_files(dest_dir: Path) -> list[tuple[str, Path]]:
    """Collect flat v1 runtime .py files inside dest_dir without failing on missing optional dirs."""
    files: list[tuple[str, Path]] = []
    hub_py = dest_dir / "core" / "hub.py"
    if hub_py.is_file() and not hub_py.is_symlink():
        files.append(("core/hub.py", hub_py))
    for sub_rel in ("core/lordofagent", "hooks"):
        sub_dir = dest_dir / Path(sub_rel)
        if not sub_dir.is_dir() or sub_dir.is_symlink():
            continue
        for py_file in sorted(sub_dir.rglob("*.py")):
            rel_parts = py_file.relative_to(sub_dir).parts
            if any(part in ("__pycache__", "tests", "fixtures") for part in rel_parts):
                continue
            if py_file.is_symlink() or not py_file.is_file():
                continue
            rel_path = py_file.relative_to(dest_dir).as_posix()
            if rel_path.startswith("hooks/") and is_managed_boot_shim_name(py_file.name):
                continue
            files.append((rel_path, py_file))
    return files


def _is_path_under_dir(path: Path, parent_dir: Path) -> bool:
    norm_child = os.path.normcase(os.path.abspath(str(path)))
    norm_parent = os.path.normcase(os.path.abspath(str(parent_dir)))
    prefix = norm_parent.rstrip("\\/") + os.sep
    return norm_child == norm_parent or norm_child.startswith(prefix)


def _is_symlink_or_reparse(path: Path) -> bool:
    """Detect symlinks and Windows junctions/reparse points without following them."""
    try:
        if path.is_symlink():
            return True
        st = os.lstat(str(path))
    except (FileNotFoundError, NotADirectoryError):
        return False
    attrs = getattr(st, "st_file_attributes", 0)
    return bool(attrs & _FILE_ATTRIBUTE_REPARSE_POINT)


def _check_source_dest_disjoint(
    source_root: Path,
    dest_dir: Path,
    *,
    lexical_dest: bool,
    raw_source: str | Path | None = None,
) -> None:
    """Refuse deploy when source_root and dest_dir are equal or nested."""
    dst_lex = Path(os.path.abspath(str(dest_dir)))
    src_candidates = [Path(os.path.abspath(str(source_root)))]
    if raw_source is not None and str(raw_source).strip():
        src_candidates.append(Path(os.path.abspath(os.path.expanduser(str(raw_source).strip()))))
    for src_lex in src_candidates:
        if _is_path_under_dir(dst_lex, src_lex) or _is_path_under_dir(src_lex, dst_lex):
            raise ValueError(
                f"Source and destination runtime directories must not overlap "
                f"(source={source_root}, dest={dest_dir})"
            )
    if not lexical_dest:
        src_real = Path(os.path.realpath(str(source_root)))
        dst_real = Path(os.path.realpath(str(dest_dir)))
        if _is_path_under_dir(dst_real, src_real) or _is_path_under_dir(src_real, dst_real):
            raise ValueError(
                f"Resolved source and destination runtime directories must not overlap "
                f"(source={src_real}, dest={dst_real})"
            )


_TEST_TRUTHY_VALUES = ("1", "true", "yes", "on")


def _is_test_mode_active() -> bool:
    """Return True when running under a test harness or unittest process."""
    if os.environ.get("LORDOFAGENT_TEST_MODE", "").strip().lower() in _TEST_TRUTHY_VALUES:
        return True
    if os.environ.get("LOA_TEST_HARNESS", "").strip().lower() in _TEST_TRUTHY_VALUES:
        return True
    if os.environ.get("PYTEST_CURRENT_TEST", "").strip():
        return True
    return "unittest" in sys.modules


def _resolve_live_runtime_dir_for_guard() -> Path:
    """Resolve the real live LordOfAgent runtime directory, immune to env rewrites."""
    try:
        return get_platform().known_local_app_data() / "LordOfAgent" / "runtime"
    except NotImplementedError:
        local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
        if local_app_data:
            return Path(local_app_data) / "LordOfAgent" / "runtime"
        if sys.platform == "darwin":
            return Path.home() / "Library" / "Application Support" / "LordOfAgent" / "runtime"
        return Path.home() / ".local" / "share" / "LordOfAgent" / "runtime"


def _norm_guard_path(raw_path: Path | str, *, resolve_real: bool) -> str:
    text = (
        os.path.realpath(str(raw_path))
        if resolve_real
        else os.path.abspath(os.path.expanduser(str(raw_path)))
    )
    if text.startswith("\\\\?\\UNC\\"):
        text = "\\\\" + text[8:]
    elif text.startswith("\\\\?\\"):
        text = text[4:]
    return os.path.normcase(os.path.normpath(text))


def _is_same_or_inside_norm(child: str, parent: str) -> bool:
    c = child.rstrip("\\/")
    p = parent.rstrip("\\/")
    if not p:
        return False
    return c == p or c.startswith(p + os.sep)


def _assert_not_live_runtime_in_test_mode(dest_dir: Path) -> None:
    """Fail loudly before disk writes if test mode targets the live runtime directory."""
    if not _is_test_mode_active():
        return
    live_rt = _resolve_live_runtime_dir_for_guard()
    dst_lex = _norm_guard_path(dest_dir, resolve_real=False)
    dst_real = _norm_guard_path(dest_dir, resolve_real=True)
    live_lex = _norm_guard_path(live_rt, resolve_real=False)
    live_real = _norm_guard_path(live_rt, resolve_real=True)
    if (
        _is_same_or_inside_norm(dst_lex, live_lex)
        or _is_same_or_inside_norm(dst_lex, live_real)
        or _is_same_or_inside_norm(dst_real, live_lex)
        or _is_same_or_inside_norm(dst_real, live_real)
    ):
        raise LiveRuntimeDeployBlockedError(
            (
                f"Refusing runtime mutation against live directory {live_rt} while test mode is active "
                f"(dest_dir={dest_dir}). Pass an isolated --dest or set LORDOFAGENT_RUNTIME_DIR."
            ),
            dest_dir=dest_dir,
            live_dir=live_rt,
        )


def _validate_runtime_dir_boundaries(
    dest_dir: Path, *, boot_basename: str | None = None
) -> None:
    """Reject symlinks, Windows junctions/reparse points, and out-of-root managed paths."""
    if _is_symlink_or_reparse(dest_dir):
        raise ValueError(
            f"Destination runtime directory must not be a symlink or junction: {dest_dir}"
        )
    try:
        dest_st = os.lstat(str(dest_dir))
    except FileNotFoundError:
        dest_st = None
    if dest_st is not None and not stat.S_ISDIR(dest_st.st_mode):
        raise ValueError(
            f"Destination runtime path exists and is not a directory: {dest_dir}"
        )

    dest_real = os.path.normcase(os.path.realpath(str(dest_dir)))
    dest_prefix = dest_real.rstrip("\\/") + os.sep

    for rel_dir in ("core", "hooks", VERSIONS_DIRNAME, "core/lordofagent"):
        p = dest_dir / Path(rel_dir)
        if _is_symlink_or_reparse(p):
            raise ValueError(
                f"Runtime managed directory must not be a symlink or junction: {p}"
            )
        try:
            st = os.lstat(str(p))
        except (FileNotFoundError, NotADirectoryError):
            continue
        if not stat.S_ISDIR(st.st_mode):
            raise ValueError(
                f"Runtime managed directory path exists and is not a directory: {p}"
            )
        p_real = os.path.normcase(os.path.realpath(str(p)))
        if not p_real.startswith(dest_prefix):
            raise ValueError(
                f"Runtime managed directory resolves outside {dest_dir}: {p} -> {p_real}"
            )

    active_boot_name = boot_basename or BOOT_SHIM_BASENAME
    managed_rel_files: list[str] = [
        POINTER_FILENAME,
        DEPLOY_LOCK_FILENAME,
        FLAT_MIGRATION_SENTINEL,
        "core/hub.py",
        "hooks/_shim_boot.py",
        f"hooks/{active_boot_name}.py",
        "hooks/claude_hook.py",
        "hooks/codex_hook.py",
        "hooks/agy_hook.py",
        "hooks/_fast_entry.py",
    ]
    hooks_dir = dest_dir / "hooks"
    if hooks_dir.is_dir() and not _is_symlink_or_reparse(hooks_dir):
        try:
            for entry_name in os.listdir(str(hooks_dir)):
                if is_managed_boot_shim_name(entry_name) or entry_name.startswith("_boot_"):
                    rel_boot = f"hooks/{entry_name}"
                    if rel_boot not in managed_rel_files and entry_name.endswith(".py"):
                        managed_rel_files.append(rel_boot)
        except OSError as exc:
            raise ValueError(f"Unable to inspect runtime hooks directory {hooks_dir}: {exc}") from exc

    for rel_file in managed_rel_files:
        p = dest_dir / Path(rel_file)
        if _is_symlink_or_reparse(p):
            raise ValueError(
                f"Runtime managed file must not be a symlink or reparse point: {p}"
            )
        try:
            st = os.lstat(str(p))
        except (FileNotFoundError, NotADirectoryError):
            continue
        if not stat.S_ISREG(st.st_mode):
            raise ValueError(
                f"Runtime managed file path exists and is not a regular file: {p}"
            )
        p_real = os.path.normcase(os.path.realpath(str(p)))
        if not p_real.startswith(dest_prefix):
            raise ValueError(
                f"Runtime managed file resolves outside {dest_dir}: {p} -> {p_real}"
            )

    shadow_names: list[str] = ["_shim_boot", active_boot_name]
    if hooks_dir.is_dir() and not _is_symlink_or_reparse(hooks_dir):
        try:
            for entry_name in os.listdir(str(hooks_dir)):
                if _BOOT_SHIM_STEM_RE.match(entry_name) and entry_name not in shadow_names:
                    shadow_names.append(entry_name)
        except OSError:
            pass
    for s_name in shadow_names:
        sb_shadow = hooks_dir / s_name
        try:
            os.lstat(str(sb_shadow))
        except (FileNotFoundError, NotADirectoryError):
            pass
        except OSError as exc:
            raise ValueError(
                f"Unable to inspect hook bootstrap shadow path {sb_shadow}: {exc}"
            ) from exc
        else:
            raise ValueError(
                f"Hook bootstrap shadow path must not exist under hooks/: {sb_shadow}"
            )

    hooks_pycache = hooks_dir / "__pycache__"
    try:
        hpc_st = os.lstat(str(hooks_pycache))
    except (FileNotFoundError, NotADirectoryError):
        hpc_st = None
    except OSError as exc:
        raise ValueError(
            f"Unable to inspect hook bootstrap __pycache__ {hooks_pycache}: {exc}"
        ) from exc
    if hpc_st is not None:
        if _is_symlink_or_reparse(hooks_pycache) or not stat.S_ISDIR(hpc_st.st_mode):
            raise ValueError(
                f"Runtime managed __pycache__ must be a regular directory: {hooks_pycache}"
            )
        hooks_prefix = os.path.normcase(os.path.realpath(str(hooks_dir))).rstrip("\\/") + os.sep
        hpc_real = os.path.normcase(os.path.realpath(str(hooks_pycache)))
        if not (hpc_real.startswith(dest_prefix) and hpc_real.startswith(hooks_prefix)):
            raise ValueError(
                f"Runtime managed __pycache__ resolves outside {hooks_dir}: {hooks_pycache} -> {hpc_real}"
            )
        hpc_prefix = hpc_real.rstrip("\\/") + os.sep
        for entry_name in os.listdir(str(hooks_pycache)):
            if not is_managed_boot_pyc_name(entry_name):
                continue
            pyc_path = hooks_pycache / entry_name
            if _is_symlink_or_reparse(pyc_path):
                raise ValueError(
                    f"Runtime managed bootstrap bytecode must not be a symlink or reparse point: {pyc_path}"
                )
            try:
                pyc_st = os.lstat(str(pyc_path))
            except (FileNotFoundError, NotADirectoryError):
                continue
            if not stat.S_ISREG(pyc_st.st_mode):
                raise ValueError(
                    f"Runtime managed bootstrap bytecode must be a regular file: {pyc_path}"
                )
            pyc_real = os.path.normcase(os.path.realpath(str(pyc_path)))
            if not pyc_real.startswith(hpc_prefix):
                raise ValueError(
                    f"Runtime managed bootstrap bytecode resolves outside {hooks_pycache}: {pyc_path} -> {pyc_real}"
                )


def resolve_deploy_source_root(
    explicit_source: str | Path | None,
    dest_dir: Path,
    *,
    runtime_root_override: str | None = None,
) -> Path:
    """Resolve deployment source checkout, refusing implicit self-source from installed runtime."""
    if explicit_source is not None and str(explicit_source).strip():
        return Path(str(explicit_source).strip()).expanduser().resolve()
    if runtime_root_override and str(runtime_root_override).strip():
        raise DeploySourceRequiredError(
            "Pass --source <checkout_path> when running deploy-runtime from a deployed runtime."
        )
    default_root = Path(__file__).resolve().parent.parent.parent
    if _is_path_under_dir(default_root, dest_dir):
        raise DeploySourceRequiredError(
            "Pass --source <checkout_path>; implicit source resolves inside the target runtime directory."
        )
    return default_root


_SHIM_COMMON_HELPERS = '''\
def _valid_vid(v):
    if not isinstance(v, str) or not v or len(v) > 128:
        return False
    if v[0] in "._-" or "/" in v or "\\\\" in v or ".." in v or "\\x00" in v:
        return False
    for _c in v:
        if not (("a" <= _c <= "z") or ("A" <= _c <= "Z") or ("0" <= _c <= "9") or _c in "._-"):
            return False
    return True


def _lstat_ok(p, want_dir=None):
    try:
        _st = os.lstat(p)
    except (FileNotFoundError, NotADirectoryError):
        return None
    except OSError:
        return False
    if getattr(_st, "st_file_attributes", 0) & 0x400:
        return False
    _fmt = _st.st_mode & 0o170000
    if _fmt == 0o120000:
        return False
    if want_dir is True:
        return _fmt == 0o040000
    if want_dir is False:
        return _fmt == 0o100000
    return True


def _is_reparse_or_link(p):
    _res = _lstat_ok(p, None)
    return _res is False


def _validate_vdir_layout(vdir, require_core=True):
    if _lstat_ok(vdir, True) is not True:
        return None
    _vdir_real = os.path.realpath(vdir)
    _vdir_prefix = os.path.normcase(_vdir_real).rstrip("\\\\/") + os.sep
    _vhooks = os.path.join(vdir, "hooks")
    if _lstat_ok(_vhooks, True) is not True:
        return None
    if require_core and not os.path.normcase(os.path.realpath(_vhooks)).startswith(_vdir_prefix):
        return None
    _vcore = os.path.join(vdir, "core")
    _vpkg = os.path.join(_vcore, "lordofagent")
    for _d in (_vcore, _vpkg):
        _res = _lstat_ok(_d, True)
        if _res is None:
            if require_core:
                return None
            continue
        if not _res:
            return None
        if require_core and not os.path.normcase(os.path.realpath(_d)).startswith(_vdir_prefix):
            return None
    return _vdir_real


def _validate_runtime_version_dir(rt_root, vid, require_core=True):
    if not _valid_vid(vid):
        return None
    if _lstat_ok(rt_root, True) is not True:
        return None
    _vbase = os.path.join(rt_root, "versions")
    if _lstat_ok(_vbase, True) is not True:
        return None
    _rt_real = os.path.normcase(os.path.realpath(rt_root)).rstrip("\\\\/") + os.sep
    _vbase_real = os.path.normcase(os.path.realpath(_vbase)).rstrip("\\\\/") + os.sep
    if not _vbase_real.startswith(_rt_real):
        return None
    _vdir = os.path.join(_vbase, vid)
    _vdir_real = _validate_vdir_layout(_vdir, require_core=require_core)
    if not _vdir_real:
        return None
    _vdir_norm = os.path.normcase(_vdir_real)
    if not (_vdir_norm.startswith(_vbase_real) and _vdir_norm.startswith(_rt_real)):
        return None
    return _vdir_real


def _read_pointer_meta(ptr_path):
    _raw = None
    for _att in range(8):
        try:
            _st = os.lstat(ptr_path)
            if (getattr(_st, "st_file_attributes", 0) & 0x400) or (_st.st_mode & 0o170000) != 0o100000:
                return None, None, None, None
            with open(ptr_path, "rb") as _fh:
                _raw = _fh.read()
            break
        except FileNotFoundError:
            return None, None, None, None
        except OSError:
            if _att == 7:
                return None, None, None, None
            import time

            time.sleep(0.002 * (_att + 1))
    if not _raw:
        return None, None, None, None
    try:
        _text = _raw.decode("utf-8").strip(" \\t\\r\\n")
        if not _text:
            return None, None, None, None
        import _json

        class _Ctx:
            strict = True
            parse_float = float
            parse_int = int
            object_hook = None
            object_pairs_hook = None
            memo = {}

            @staticmethod
            def parse_constant(_tok):
                raise ValueError(_tok)

        _ctx = _Ctx()
        _scan = _json.make_scanner(_ctx)
        try:
            _obj, _end = _scan(_text, 0)
        finally:
            _ctx.memo.clear()
        if _end != len(_text) or not isinstance(_obj, dict):
            return None, None, None, None
        _vid = _obj.get("version_id")
        if not _valid_vid(_vid):
            return None, None, None, None
        _pvid = _obj.get("previous_version")
        _ptree = _obj.get("tree_sha256")
        _ppyc = _obj.get("fast_entry_pyc_digest")
        return (
            _vid,
            (_pvid if _valid_vid(_pvid) else None),
            (_ptree if isinstance(_ptree, str) and len(_ptree) == 64 else None),
            (_ppyc if isinstance(_ppyc, str) and len(_ppyc) == 64 else None),
        )
    except (ValueError, UnicodeDecodeError, StopIteration, RecursionError, TypeError):
        return None, None, None, None


def _read_pointer_details(ptr_path):
    return _read_pointer_meta(ptr_path)[:3]


def _read_pointer_info(ptr_path):
    _v, _p, _ = _read_pointer_details(ptr_path)
    return _v, _p


def _read_pointer_vid(ptr_path):
    return _read_pointer_info(ptr_path)[0]


def _pin_sys_path(keep_dirs, extra_drop, cwd):
    def _na(p):
        return os.path.normcase(os.path.abspath(p))

    keep_set = {_na(d) for d in keep_dirs}
    drop_set = {_na(d) for d in extra_drop}
    kept = []
    for _p in sys.path:
        _rp = _p if _p else cwd
        if _rp:
            _np = _na(_rp)
            if _np in keep_set or _np in drop_set:
                continue
            if os.path.isdir(os.path.join(_rp, "lordofagent")) or os.path.isfile(os.path.join(_rp, "_fast_entry.py")):
                continue
        elif not _p:
            continue
        kept.append(_p)
    sys.path[:] = list(keep_dirs) + kept


def _purge_lordofagent_modules():
    for _mod_name in list(sys.modules):
        if _mod_name == "lordofagent" or _mod_name.startswith("lordofagent."):
            sys.modules.pop(_mod_name, None)


def _verify_mod_under_vdir(mod, vdir_real):
    _mfile = getattr(mod, "__file__", None) if mod is not None else None
    if not _mfile or _lstat_ok(_mfile, False) is not True:
        return False
    _vdir_prefix = os.path.normcase(vdir_real).rstrip("\\\\/") + os.sep
    return os.path.normcase(os.path.realpath(_mfile)).startswith(_vdir_prefix)
'''


_SHIM_FALLBACK_HELPERS = (
    "_SHIM_CORE_VERSION = "
    + repr(CORE_VERSION)
    + "\n"
    + "_LEGACY_REQ = "
    + repr(LEGACY_REQUIRED_FILES)
    + "\n"
    + "_V080_REQ = "
    + repr(_V080_REQUIRED_FILES)
    + "\n"
    + "_V081_V082_REQ = "
    + repr(_V081_V082_REQUIRED_FILES)
    + "\n"
    + "_V083_V085_REQ = "
    + repr(_V083_V085_REQUIRED_FILES)
    + "\n"
    + "_V090_V091_REQ = "
    + repr(_V090_V091_REQUIRED_FILES)
    + "\n"
    + "_DEPLOY_REQ = "
    + repr(DEPLOY_REQUIRED_FILES)
    + "\n\n\n"
    + '''\
def _verify_rel_path(rel_path):
    if not isinstance(rel_path, str) or not rel_path:
        return None
    if rel_path.startswith("/") or "\\\\" in rel_path or "\\x00" in rel_path or ":" in rel_path:
        return None
    parts = rel_path.split("/")
    for part in parts:
        if not part or part in (".", ".."):
            return None
    return parts


def _find_newest_verified(rt_root, exclude=None, require_files=None):
    import hashlib
    import json

    if exclude is None:
        excl = set()
    elif isinstance(exclude, str):
        excl = {exclude}
    else:
        excl = {x for x in exclude if isinstance(x, str)}

    if _is_reparse_or_link(rt_root) or not os.path.isdir(rt_root):
        return None
    v_base = os.path.join(rt_root, "versions")
    if _is_reparse_or_link(v_base) or not os.path.isdir(v_base):
        return None
    rt_prefix = os.path.normcase(os.path.realpath(rt_root)).rstrip("\\\\/") + os.sep
    vbase_prefix = os.path.normcase(os.path.realpath(v_base)).rstrip("\\\\/") + os.sep
    if not vbase_prefix.startswith(rt_prefix):
        return None
    try:
        names = os.listdir(v_base)
    except OSError:
        return None

    candidates = []
    for name in names:
        if name.startswith(".") or name in excl or not _valid_vid(name):
            continue
        vdir = os.path.join(v_base, name)
        vdir_real_chk = _validate_vdir_layout(vdir)
        if not vdir_real_chk:
            continue
        if not os.path.normcase(vdir_real_chk).startswith(vbase_prefix):
            continue
        if _lstat_ok(os.path.join(vdir, "hooks", "_fast_entry"), None) is not None:
            continue
        _vhooks_chk = os.path.join(vdir, "hooks")
        _vhooks_prefix = os.path.normcase(os.path.realpath(_vhooks_chk)).rstrip("\\\\/") + os.sep
        _hpc_chk = os.path.join(_vhooks_chk, "__pycache__")
        _hpc_res = _lstat_ok(_hpc_chk, True)
        if _hpc_res is False:
            continue
        if _hpc_res is True:
            if not os.path.normcase(os.path.realpath(_hpc_chk)).startswith(_vhooks_prefix):
                continue
            _ct_chk = getattr(sys.implementation, "cache_tag", None)
            if _ct_chk:
                _opt_chk = getattr(sys.flags, "optimize", 0)
                _sfx_chk = "" if not _opt_chk else f".opt-{_opt_chk}"
                _yp_chk = os.path.join(_hpc_chk, f"_fast_entry.{_ct_chk}{_sfx_chk}.pyc")
                _yp_res = _lstat_ok(_yp_chk, False)
                if _yp_res is False:
                    continue
                if _yp_res is True and not os.path.normcase(os.path.realpath(_yp_chk)).startswith(_vhooks_prefix):
                    continue
        cpath = os.path.join(vdir, ".committed")
        if _is_reparse_or_link(cpath) or not os.path.isfile(cpath):
            continue
        try:
            with open(cpath, "rb") as cfh:
                cobj = json.loads(cfh.read().decode("utf-8"))
        except (OSError, UnicodeDecodeError, ValueError, RecursionError, TypeError):
            continue
        if not isinstance(cobj, dict) or cobj.get("version_id") != name:
            continue
        mpath = os.path.join(vdir, "manifest.json")
        if _is_reparse_or_link(mpath) or not os.path.isfile(mpath):
            continue
        try:
            with open(mpath, "rb") as mfh:
                man = json.loads(mfh.read().decode("utf-8"))
        except (OSError, UnicodeDecodeError, ValueError, RecursionError, TypeError):
            continue
        if not isinstance(man, dict) or man.get("version_id") != name:
            continue
        seq = man.get("deploy_seq")
        dat = man.get("deployed_at")
        if type(seq) is not int or seq < 0 or not isinstance(dat, str) or not dat.strip():
            continue
        files = man.get("files")
        if not isinstance(files, dict) or not files:
            continue
        co_tree = cobj.get("tree_sha256")
        if co_tree is not None and co_tree != man.get("tree_sha256"):
            continue
        co_fe = cobj.get("fast_entry_sha256")
        if co_fe is not None:
            fe_m = files.get("hooks/_fast_entry.py")
            fe_ms = fe_m.get("sha256") if isinstance(fe_m, dict) else fe_m
            if co_fe != fe_ms:
                continue
        man_pyc = man.get("fast_entry_pyc_sha256")
        co_pyc = cobj.get("fast_entry_pyc_sha256")
        if isinstance(man_pyc, dict):
            if not isinstance(co_pyc, dict) or co_pyc != man_pyc:
                continue
            if not all(isinstance(k, str) and isinstance(v, str) and len(v) == 64 for k, v in man_pyc.items()):
                continue
        elif man_pyc is not None or co_pyc is not None:
            continue
        man_pyc_dig = man.get("fast_entry_pyc_digest")
        co_pyc_dig = cobj.get("fast_entry_pyc_digest")
        if man_pyc_dig is not None:
            if not isinstance(man_pyc_dig, str) or len(man_pyc_dig) != 64:
                continue
            if isinstance(man_pyc, dict):
                _exp_pyc_dig = hashlib.sha256(
                    "".join(f"{k}:{v}\\n" for k, v in sorted(man_pyc.items())).encode("utf-8")
                ).hexdigest()
                if man_pyc_dig != _exp_pyc_dig:
                    continue
            if co_pyc_dig != man_pyc_dig:
                continue
        candidates.append((seq, dat, name, vdir, man, files))

    candidates.sort(key=lambda item: (item[0], item[1], item[2]), reverse=True)
    for _, _, name, vdir, man, files in candidates:
        if require_files is not None:
            req = require_files
        else:
            m_schema = man.get("schema_version")
            m_core = man.get("core_version")
            if name.startswith("legacy-v1-") or (type(m_schema) is int and m_schema < 2):
                req = _LEGACY_REQ
            elif m_core == "0.8.0":
                req = (
                    _V080_REQ
                    if (
                        "core/lordofagent/usage.py" not in files
                        or "core/lordofagent/platform/darwin.py" not in files
                    )
                    else _DEPLOY_REQ
                )
            elif m_core in ("0.8.1", "0.8.2"):
                req = (
                    _V081_V082_REQ
                    if "core/_statusline_relay.py" not in files
                    else _DEPLOY_REQ
                )
            elif m_core in ("0.8.3", "0.8.4", "0.8.5"):
                req = (
                    _V083_V085_REQ
                    if (
                        "core/lordofagent/accounts.py" not in files
                        or "core/lordofagent/cleanup.py" not in files
                    )
                    else _DEPLOY_REQ
                )
            elif m_core in ("0.9.0", "0.9.1"):
                req = (
                    _V090_V091_REQ
                    if (
                        "core/lordofagent/roundtable.py" not in files
                        or "core/lordofagent/conversation.py" not in files
                        or "core/lordofagent/isolation.py" not in files
                    )
                    else _DEPLOY_REQ
                )
            else:
                _parts = m_core.split("-", 1)[0].split(".") if isinstance(m_core, str) else []
                _is_083_plus = (
                    len(_parts) >= 3
                    and _parts[0].isdigit()
                    and _parts[1].isdigit()
                    and _parts[2].isdigit()
                    and (int(_parts[0]), int(_parts[1]), int(_parts[2])) >= (0, 8, 3)
                )
                req = (
                    _DEPLOY_REQ
                    if (m_core == _SHIM_CORE_VERSION or _is_083_plus)
                    else _LEGACY_REQ
                )
        if not all(r in files for r in req):
            continue
        vdir_real = os.path.normcase(os.path.realpath(vdir))
        vdir_prefix = vdir_real.rstrip("\\\\/") + os.sep
        checked_dirs = set()
        ok = True
        tree_lines = []
        for rel_path in sorted(files):
            parts = _verify_rel_path(rel_path)
            if parts is None:
                ok = False
                break
            cur_d = vdir
            for d_part in parts[:-1]:
                cur_d = os.path.join(cur_d, d_part)
                if cur_d not in checked_dirs:
                    if _is_reparse_or_link(cur_d) or not os.path.isdir(cur_d):
                        ok = False
                        break
                    if not os.path.normcase(os.path.realpath(cur_d)).startswith(vdir_prefix):
                        ok = False
                        break
                    checked_dirs.add(cur_d)
            if not ok:
                break
            meta = files[rel_path]
            if isinstance(meta, dict):
                exp_sha = meta.get("sha256")
                exp_size = meta.get("size_bytes")
            elif isinstance(meta, str):
                exp_sha = meta
                exp_size = None
            else:
                ok = False
                break
            if not isinstance(exp_sha, str) or len(exp_sha) != 64:
                ok = False
                break
            fpath = os.path.join(vdir, *parts)
            try:
                if _is_reparse_or_link(fpath) or not os.path.isfile(fpath):
                    ok = False
                    break
                f_real = os.path.normcase(os.path.realpath(fpath))
                if not f_real.startswith(vdir_prefix):
                    ok = False
                    break
                with open(fpath, "rb") as ffh:
                    data = ffh.read()
            except OSError:
                ok = False
                break
            if exp_size is not None and (type(exp_size) is not int or len(data) != exp_size):
                ok = False
                break
            actual_sha = hashlib.sha256(data).hexdigest()
            if actual_sha != exp_sha:
                ok = False
                break
            tree_lines.append(f"{rel_path}:{actual_sha}\\n")
        if not ok:
            continue
        exp_tree = man.get("tree_sha256")
        if exp_tree is not None:
            if not isinstance(exp_tree, str):
                continue
            actual_tree = hashlib.sha256("".join(tree_lines).encode("utf-8")).hexdigest()
            if actual_tree != exp_tree:
                continue
        return name
    return None
'''
)


_SHIM_CONFINEMENT_HELPERS = r'''
class _CoreContainmentError(ImportError):
    pass


_CONFINED_SOURCE_LOADER_CLS = None


def _confined_source_loader_cls():
    global _CONFINED_SOURCE_LOADER_CLS
    if _CONFINED_SOURCE_LOADER_CLS is None:
        import importlib.machinery

        class _ConfinedSourceLoader(importlib.machinery.SourceFileLoader):
            def __init__(self, fullname, path, finder):
                super().__init__(fullname, path)
                self._finder = finder

            def get_code(self, fullname):
                if fullname != self.name:
                    raise ImportError(
                        f"loader for {self.name} cannot handle {fullname}",
                        name=fullname,
                    )
                src_path = self.get_filename(fullname)
                try:
                    self._finder._verify_source_file(src_path, fullname)
                except _CoreContainmentError as exc:
                    self._finder.error = exc
                    raise
                source_bytes = self.get_data(src_path)
                return self.source_to_code(source_bytes, src_path)

        _CONFINED_SOURCE_LOADER_CLS = _ConfinedSourceLoader
    return _CONFINED_SOURCE_LOADER_CLS


class _LoaConfinementFinder:
    _is_loa_confinement_finder = True

    def __init__(self, core_dir_abs, core_dir_real, trusted_root_real=None):
        self.core_dir_abs = os.path.abspath(core_dir_abs)
        self.core_abs_norm = os.path.normcase(self.core_dir_abs)
        self.core_abs_prefix = self.core_abs_norm.rstrip("\\/") + os.sep
        self.core_dir_real = os.path.normcase(os.path.realpath(core_dir_real))
        self.core_real_prefix = self.core_dir_real.rstrip("\\/") + os.sep
        self.pkg_dir_abs = os.path.join(self.core_dir_abs, "lordofagent")
        self.pkg_abs_norm = os.path.normcase(self.pkg_dir_abs)
        self.pkg_abs_prefix = self.pkg_abs_norm.rstrip("\\/") + os.sep
        self.pkg_dir_real = os.path.normcase(os.path.realpath(self.pkg_dir_abs))
        self.pkg_real_prefix = self.pkg_dir_real.rstrip("\\/") + os.sep
        self.trusted_prefix = (
            os.path.normcase(os.path.realpath(trusted_root_real)).rstrip("\\/") + os.sep
            if trusted_root_real
            else None
        )
        self._in_find = False
        self.error = None

    def _check_real_prefix(self, real_path, *, require_pkg=False):
        norm_real = os.path.normcase(os.path.realpath(real_path))
        if self.trusted_prefix and not norm_real.startswith(self.trusted_prefix):
            raise _CoreContainmentError(f"Path resolved outside trusted root: {real_path}")
        if not (norm_real == self.core_dir_real or norm_real.startswith(self.core_real_prefix)):
            raise _CoreContainmentError(f"Path resolved outside core root: {real_path}")
        if require_pkg and not (norm_real == self.pkg_dir_real or norm_real.startswith(self.pkg_real_prefix)):
            raise _CoreContainmentError(f"Path resolved outside lordofagent package: {real_path}")
        return norm_real

    def _verify_dir_path(self, d_path, *, require_pkg=False):
        d_abs = os.path.abspath(d_path)
        d_norm = os.path.normcase(d_abs)
        if require_pkg:
            if not (d_norm == self.pkg_abs_norm or d_norm.startswith(self.pkg_abs_prefix)):
                raise _CoreContainmentError(f"Directory escaped lordofagent package: {d_path}")
        elif not (d_norm == self.core_abs_norm or d_norm.startswith(self.core_abs_prefix)):
            raise _CoreContainmentError(f"Directory escaped core root: {d_path}")
        cur = d_abs
        while True:
            cur_norm = os.path.normcase(cur)
            if not (cur_norm == self.core_abs_norm or cur_norm.startswith(self.core_abs_prefix)):
                raise _CoreContainmentError(f"Directory escaped core root: {d_path}")
            if _lstat_ok(cur, True) is not True:
                raise _CoreContainmentError(f"Directory is missing, symlink, or reparse point: {cur}")
            if cur_norm == self.core_abs_norm:
                break
            parent = os.path.dirname(cur)
            if parent == cur:
                raise _CoreContainmentError(f"Directory did not reach core root: {d_path}")
            cur = parent
        self._check_real_prefix(d_abs, require_pkg=require_pkg)

    def _verify_source_file(self, src_path, fullname):
        if not isinstance(src_path, str) or not src_path:
            raise _CoreContainmentError(f"Module {fullname} missing valid source path: {src_path!r}")
        if _lstat_ok(src_path, False) is not True:
            raise _CoreContainmentError(f"Module {fullname} origin is missing, symlink, or reparse point: {src_path}")
        src_abs = os.path.abspath(src_path)
        if not src_abs.lower().endswith(".py"):
            raise _CoreContainmentError(f"Module {fullname} origin must be .py source: {src_path}")
        src_dir_abs = os.path.dirname(src_abs)
        self._verify_dir_path(src_dir_abs, require_pkg=True)
        src_real = self._check_real_prefix(src_abs, require_pkg=True)
        if not (src_real.startswith(self.core_real_prefix) and src_real.startswith(self.pkg_real_prefix)):
            raise _CoreContainmentError(f"Module {fullname} resolved outside package root: {src_path}")
        return src_abs

    def find_spec(self, fullname, path, target=None):
        if fullname != "lordofagent" and not fullname.startswith("lordofagent."):
            return None
        if self._in_find:
            exc = _CoreContainmentError(f"Re-entrant import blocked for {fullname}")
            self.error = exc
            raise exc
        self._in_find = True
        try:
            import importlib.machinery

            self._verify_dir_path(self.core_dir_abs, require_pkg=False)
            self._verify_dir_path(self.pkg_dir_abs, require_pkg=True)

            if fullname == "lordofagent":
                search_path = [self.core_dir_abs]
            else:
                if path is None:
                    parts = fullname.split(".")[:-1]
                    cand_dir = os.path.join(self.core_dir_abs, *parts)
                    self._verify_dir_path(cand_dir, require_pkg=True)
                    search_path = [cand_dir]
                else:
                    search_path = []
                    for _entry in path:
                        if not isinstance(_entry, str) or not _entry:
                            raise _CoreContainmentError(f"Invalid search path entry for {fullname}")
                        self._verify_dir_path(_entry, require_pkg=True)
                        search_path.append(_entry)
                    if not search_path:
                        raise _CoreContainmentError(f"Empty search path for {fullname}")

            spec = importlib.machinery.PathFinder.find_spec(fullname, search_path, target)
            if spec is None:
                raise ModuleNotFoundError(f"No module named {fullname!r}", name=fullname)

            origin = getattr(spec, "origin", None)
            if (
                not getattr(spec, "has_location", False)
                or not isinstance(origin, str)
                or not origin
                or origin in ("built-in", "frozen", "namespace")
            ):
                raise _CoreContainmentError(f"Module {fullname} missing valid file origin: {origin!r}")
            origin_abs = self._verify_source_file(origin, fullname)

            locs = spec.submodule_search_locations
            if locs is not None:
                loc_list = list(locs)
                if not loc_list:
                    raise _CoreContainmentError(f"Package {fullname} has empty submodule_search_locations")
                for _loc in loc_list:
                    if not isinstance(_loc, str) or not _loc:
                        raise _CoreContainmentError(f"Invalid submodule_search_location for {fullname}")
                    self._verify_dir_path(_loc, require_pkg=True)

            loader_cls = _confined_source_loader_cls()
            spec.loader = loader_cls(fullname, origin_abs, finder=self)
            spec.cached = None
            return spec
        except _CoreContainmentError as exc:
            self.error = exc
            raise
        finally:
            self._in_find = False


def _remove_confinement_finders():
    sys.meta_path[:] = [
        _f
        for _f in sys.meta_path
        if not (
            getattr(_f, "_is_loa_confinement_finder", False)
            or getattr(_f, "_is_loa_shim_guard", False)
        )
    ]
'''


def _build_shared_boot_cold_src() -> str:
    _common_cold = (
        "def _valid_vid"
        + _SHIM_COMMON_HELPERS.split("def _lstat_ok", 1)[0].split("def _valid_vid", 1)[1]
        + "def _is_reparse_or_link"
        + _SHIM_COMMON_HELPERS.split("def _is_reparse_or_link", 1)[1]
    )
    _conf_cold = _SHIM_CONFINEMENT_HELPERS.replace(
        "class _CoreContainmentError(ImportError):\n    pass\n\n\n", "", 1
    )
    return (
        _common_cold
        + "\n"
        + _SHIM_FALLBACK_HELPERS
        + "\n"
        + _conf_cold
        + '''\


def _get_s256():
    try:
        from _sha2 import sha256
        return sha256
    except ImportError:
        from hashlib import sha256
        return sha256


class _TeeBuffer:
    __slots__ = ("_orig", "_rec")

    def __init__(self, orig_buf, rec):
        self._orig = orig_buf
        self._rec = rec

    def read(self, *args):
        data = self._orig.read(*args)
        if data:
            self._rec.extend(data)
        return data

    def readline(self, *args):
        data = self._orig.readline(*args)
        if data:
            self._rec.extend(data)
        return data

    def __getattr__(self, name):
        return getattr(self._orig, name)


class _TeeStdin:
    __slots__ = ("_orig", "_rec", "buffer")

    def __init__(self, orig_stdin):
        self._orig = orig_stdin
        self._rec = bytearray()
        _ob = getattr(orig_stdin, "buffer", None)
        self.buffer = _TeeBuffer(_ob, self._rec) if _ob is not None else None

    def read(self, *args):
        data = self._orig.read(*args)
        if data:
            self._rec.extend(data.encode("utf-8"))
        return data

    def readline(self, *args):
        data = self._orig.readline(*args)
        if data:
            self._rec.extend(data.encode("utf-8"))
        return data

    def recorded_bytes(self):
        return bytes(self._rec)

    def __getattr__(self, name):
        return getattr(self._orig, name)


def _resolve_state_dir_and_pause():
    _ev = os.environ.get
    _op = os.path
    _ed = _ev("LORDOFAGENT_STATE_DIR", "").strip()
    if _ed:
        _sd = _ed if _op.isabs(_ed) and "~" not in _ed and ".." not in _ed else _op.abspath(_op.expanduser(_ed))
    else:
        _default_base = (
            _op.join(_op.expanduser("~"), "Library", "Application Support")
            if sys.platform == "darwin"
            else _op.join(_op.expanduser("~"), ".local", "share")
        )
        _base = _ev("LOCALAPPDATA", "").strip() or _default_base
        _sd = _op.join(_base, "LordOfAgent", "state")
    if not _op.isdir(_sd):
        return None, False
    _sep = os.sep
    try:
        _ps = os.stat(_sd + _sep + "paused.flag")
    except FileNotFoundError:
        return _sd, True
    except OSError:
        return None, False
    try:
        if _ps.st_mtime_ns >= os.stat(_sd + _sep + "state.json").st_mtime_ns:
            return None, False
    except OSError:
        return None, False
    return _sd, False


def _validate_secondary_vh(vdir, vdir_real):
    _sep = os.sep
    _nc = os.path.normcase
    _vh_prefix = _nc(vdir_real).rstrip("\\\\/") + _sep + "hooks" + _sep
    _vdir_prefix = _nc(vdir_real).rstrip("\\\\/") + _sep
    _cf = vdir + _sep + ".committed"
    _fe = vdir + _sep + "hooks" + _sep + "_fast_entry.py"
    _cf_res = _lstat_ok(_cf, False)
    if _cf_res is None:
        return "missing_or_pending", None, None, None
    if _cf_res is not True:
        return "bad", None, None, None
    _fe_res = _lstat_ok(_fe, False)
    if _fe_res is None:
        if _lstat_ok(vdir, True) is None or _lstat_ok(_cf, False) is None:
            return "missing_or_pending", None, None, None
        return "bad", None, None, None
    if _fe_res is not True:
        return "bad", None, None, None
    _fe_real = _fast_rp(_fe)
    if not _nc(_fe_real).startswith(_vh_prefix):
        return "bad", None, None, None
    return "ok", _vh_prefix, _vdir_prefix, _fe_real


def _read_manifest_meta(vdir, _vdir_prefix, vid=None):
    _mpath = vdir + os.sep + "manifest.json"
    if _lstat_ok(_mpath, False) is not True or not os.path.normcase(_fast_rp(_mpath)).startswith(_vdir_prefix):
        raise ImportError("manifest.json missing or invalid")
    with open(_mpath, "rb") as _mfh:
        _man = _fast_json_obj(_mfh.read())
    if not isinstance(_man, dict):
        raise ImportError("manifest.json invalid root")
    if vid is not None and _man.get("version_id") != vid:
        raise ImportError("manifest version_id mismatch")
    _mfiles = _man.get("files")
    _fmeta = _mfiles.get("hooks/_fast_entry.py") if isinstance(_mfiles, dict) else None
    _fe_sha = _fmeta.get("sha256") if isinstance(_fmeta, dict) else (_fmeta if isinstance(_fmeta, str) else None)
    _tree_sha = _man.get("tree_sha256")
    _fe_top = _man.get("fast_entry_sha256")
    _fe_pyc = _man.get("fast_entry_pyc_sha256")
    _fe_pyc_dig = _man.get("fast_entry_pyc_digest")
    return (
        _fe_sha,
        (_tree_sha if isinstance(_tree_sha, str) else None),
        (_fe_top if isinstance(_fe_top, str) else None),
        (_fe_pyc if isinstance(_fe_pyc, dict) else None),
        (_fe_pyc_dig if isinstance(_fe_pyc_dig, str) else None),
    )


def _read_legacy_manifest_fe_sha(vdir, _vdir_prefix, vid=None):
    return _read_manifest_meta(vdir, _vdir_prefix, vid)[0]


def _read_manifest_tree_sha(vdir, _vdir_prefix, vid=None):
    return _read_manifest_meta(vdir, _vdir_prefix, vid)[1]


def _run_fallback(
    cli, sdir, hooks_dir, rt_root, rt_real, _rt_prefix, _core_dir, _cwd, no_pf, _excl, _miss_or_pend, _vid, _pvid
):
    _cp = rt_root + os.sep + "current.json"

    def _try_candidate(_cand_v, _exp_tree=None, _exp_pyc_dig=None):
        if not _cand_v or _cand_v in _excl or not _valid_vid(_cand_v):
            return False
        _vd = os.path.join(rt_root, "versions", _cand_v)
        _vdr = _validate_runtime_version_dir(rt_root, _cand_v, require_core=True)
        if not _vdr:
            _excl.add(_cand_v)
            return False
        _r = _exec_version_hook(
            cli,
            sdir,
            hooks_dir,
            _core_dir,
            _cwd,
            _vd,
            _vdr,
            no_pf,
            expected_tree_sha256=_exp_tree,
            expected_pyc_digest=_exp_pyc_dig,
        )
        if _r == "ok":
            return True
        _excl.add(_cand_v)
        return False

    if _miss_or_pend:
        _vid2, _pvid2, _ptree2, _ppyc2 = _read_pointer_meta(_cp)
        if _vid2 and _vid2 != _vid and _try_candidate(_vid2, _ptree2, _ppyc2):
            return
        for _pv in (_pvid, _pvid2):
            if _try_candidate(_pv):
                return

    for _ in range(4):
        _cand = _find_newest_verified(rt_root, exclude=_excl)
        if not _cand:
            break
        if _try_candidate(_cand):
            return

    _try_flat_v1_fallback(cli, sdir, hooks_dir, _core_dir, rt_root, rt_real, _rt_prefix, _cwd, no_pf)


def _try_flat_v1_fallback(cli, sdir, hooks_dir, core_dir, rt_root, rt_real, rt_prefix, cwd, no_pf):
    _sep = os.sep
    _nc = os.path.normcase
    _cp = rt_root + _sep + "current.json"
    _cp_res = _lstat_ok(_cp, False)
    if _cp_res is False:
        return False
    _ptr_exists = _cp_res is True
    _sent = rt_root + _sep + ".flat_migration_in_progress"
    _sent_res = _lstat_ok(_sent, False)
    if _sent_res is False:
        return False
    _sentinel_ok = (
        _sent_res is True
        and _nc(_fast_rp(_sent)) == rt_prefix + ".flat_migration_in_progress"
    )
    if _ptr_exists and not _sentinel_ok:
        return False
    _vbase = rt_root + _sep + "versions"
    _vbres = _lstat_ok(_vbase, None)
    if _vbres is not None:
        if _vbres is False or _lstat_ok(_vbase, True) is not True:
            return False
        if not _nc(_fast_rp(_vbase)).startswith(rt_prefix):
            return False
        try:
            for _vn in os.listdir(_vbase):
                if _lstat_ok(_vbase + _sep + _vn + _sep + ".committed", None) is not None:
                    return False
        except OSError:
            return False
    _flat_fe = hooks_dir + _sep + "_fast_entry.py"
    if _lstat_ok(_flat_fe, False) is not True:
        return False
    if _lstat_ok(hooks_dir + _sep + "_fast_entry", None) is not None:
        return False
    _hk_prefix = rt_prefix + "hooks" + _sep
    if _nc(_fast_rp(_flat_fe)) != _hk_prefix + "_fast_entry.py":
        return False
    _pkg_dir = core_dir + _sep + "lordofagent"
    if _lstat_ok(core_dir, True) is not True or _lstat_ok(_pkg_dir, True) is not True:
        return False
    if not (_nc(_fast_rp(core_dir)).startswith(rt_prefix) and _nc(_fast_rp(_pkg_dir)).startswith(rt_prefix)):
        return False

    if getattr(sys, "pycache_prefix", None) is not None:
        sys.pycache_prefix = None
        sys.dont_write_bytecode = True
    _fast_pin_sys_path(hooks_dir, core_dir, hooks_dir, core_dir, cwd)
    _mods = sys.modules
    _mods.pop("_fast_entry", None)
    _purge_lordofagent_modules()
    _remove_confinement_finders()
    try:
        with open(_flat_fe, "rb") as _ffh:
            _fsrc = _ffh.read()
        _fcode = compile(_fsrc, _flat_fe, "exec", dont_inherit=True)
        _fm = type(sys)("_fast_entry")
        _fm.__file__ = _flat_fe
        _mods["_fast_entry"] = _fm
        exec(_fcode, _fm.__dict__)
        _fm._TRUSTED_VERSION_ROOT = rt_real
        if no_pf:
            _fm._SHIM_NO_PAUSED_FLAG = True
        _rh = getattr(_fm, "run_hook", None)
        if not callable(_rh):
            return False
        _gd = _LoaShimGuard(core_dir, rt_real)
        sys.meta_path.insert(0, _gd)
        try:
            _rh(cli, sdir)
            if _gd.error is not None:
                raise _gd.error
            if _gd._finder is not None and _gd._finder.error is not None:
                raise _gd._finder.error
        finally:
            _remove_confinement_finders()
        return True
    except (ImportError, SyntaxError, OSError):
        _mods.pop("_fast_entry", None)
        _purge_lordofagent_modules()
        return False


def _norm_vid(v):
    return (
        isinstance(v, str)
        and bool(v)
        and len(v) <= 128
        and v[0] not in "._-"
        and ".." not in v
        and not v.strip(_VCH_SET)
    )


def _shim_guard_find_spec(gd, fullname, path, target):
    try:
        finder = _LoaConfinementFinder(gd._vcore, _fast_rp(gd._vcore), gd._vdir_real)
        gd._finder = finder
        for idx, item in enumerate(sys.meta_path):
            if item is gd:
                sys.meta_path[idx] = finder
                break
        else:
            sys.meta_path.insert(0, finder)
        return finder.find_spec(fullname, path, target)
    except BaseException as exc:
        gd.error = exc
        raise


def _call_legacy_hook(_rh, cli, sdir, _gd, _mp):
    _orig_stdin = sys.stdin
    _tee_stdin = _TeeStdin(_orig_stdin)
    sys.stdin = _tee_stdin
    try:
        _rh(cli, sdir)
        if _gd.error is not None:
            raise _gd.error
        if _gd._finder is not None and _gd._finder.error is not None:
            raise _gd._finder.error
        sys.stdin = _orig_stdin
    except _CoreContainmentError:
        _rec_b = _tee_stdin.recorded_bytes()
        if _rec_b:
            import io

            sys.stdin = io.TextIOWrapper(io.BytesIO(_rec_b), encoding="utf-8")
        else:
            sys.stdin = _orig_stdin
        raise
    except BaseException:
        sys.stdin = _orig_stdin
        raise


def _classify_missing_vh(_p, _fe, vdir, _cf):
    if _p != _fe or _lstat_ok(vdir, True) is None or _lstat_ok(_cf, False) is None:
        return "missing_or_pending"
    return "bad"


def _exec_bad_cleanup(_mods):
    if any(_mn == "lordofagent" or _mn.startswith("lordofagent.") for _mn in _mods):
        _purge_lordofagent_modules()


def _fast_pin_sys_path(k0, k1, d0, d1, cwd):
    _op = os.path
    _nc = _op.normcase
    _ab = _op.abspath
    _ia = _op.isabs
    _id = _op.isdir
    _if = _op.isfile
    _jn = _op.join
    _bs = {_nc(x if _ia(x) and ".." not in x else _ab(x)) for x in (k0, k1, d0, d1)}
    kept = []
    for _p in sys.path:
        _rp = _p if _p else cwd
        if _rp:
            _np = _nc(_rp if _ia(_rp) and ".." not in _rp else _ab(_rp))
            if _np in _bs or (not _np.endswith(".zip") and (_id(_jn(_rp, "lordofagent")) or _if(_jn(_rp, "_fast_entry.py")))):
                continue
        elif not _p:
            continue
        kept.append(_p)
    sys.path[:] = [k0, k1] + kept


def _fast_read_ptr_info(ptr_path):
    return _read_pointer_info(ptr_path)


def _exec_version_hook(
    cli, sdir, hooks_dir, core_dir, cwd, vdir, vdir_real, no_pf, primary_vh_prefix=None, vbase=None, expected_tree_sha256=None, expected_pyc_digest=None
):
    global _LOA_VERSION_LEASE_FH
    _sep = os.sep
    _ls = os.lstat
    _ga = getattr
    _nc = os.path.normcase
    _vhooks = vdir + _sep + "hooks"
    _vcore = vdir + _sep + "core"
    _fe = _vhooks + _sep + "_fast_entry.py"
    _cf = vdir + _sep + ".committed"
    if primary_vh_prefix is not None:
        for _p, _m in ((vbase, 0o040000), (vdir, 0o040000), (_vhooks, 0o040000), (_vcore, 0o040000), (_vcore + _sep + "lordofagent", -0o040000), (_cf, 0o100000), (_fe, 0o100000)):
            _mm = _m if _m > 0 else -_m
            try:
                _st = _ls(_p)
                if (_ga(_st, "st_file_attributes", 0) & 0x400) or (_st.st_mode & 0o170000) != _mm:
                    return "bad"
            except (FileNotFoundError, NotADirectoryError):
                if _m < 0:
                    continue
                return _classify_missing_vh(_p, _fe, vdir, _cf)
            except OSError:
                return "bad"
        _vh_prefix = primary_vh_prefix
        _fe_real = _fast_rp(_fe)
        if not _nc(_fe_real).startswith(_vh_prefix):
            return "bad"
        _dn = os.path.dirname
        vdir_real = _dn(_dn(_fe_real))
        _vdir_prefix = _nc(vdir_real).rstrip("\\\\/") + _sep
    else:
        _st_sec, _vh_prefix, _vdir_prefix, _fe_real = _validate_secondary_vh(vdir, vdir_real)
        if _st_sec != "ok":
            return _st_sec
    try:
        _ls(_vhooks + _sep + "_fast_entry")
        return "bad"
    except (FileNotFoundError, NotADirectoryError):
        pass
    except OSError:
        return "bad"
    _hpc = _vhooks + _sep + "__pycache__"
    _chk = None
    _yp = ""
    _yp_ok = False
    try:
        _st = _ls(_hpc)
        if (_ga(_st, "st_file_attributes", 0) & 0x400) or (_st.st_mode & 0o170000) != 0o040000:
            return "bad"
        _chk = _hpc
        if _FE_PYC_NAME:
            _yp = _hpc + _sep + _FE_PYC_NAME
            _yst = _ls(_yp)
            if (_ga(_yst, "st_file_attributes", 0) & 0x400) or (_yst.st_mode & 0o170000) != 0o100000:
                return "bad"
            _chk = _yp
            _yp_ok = True
    except (FileNotFoundError, NotADirectoryError):
        pass
    except OSError:
        return "bad"
    if _chk is not None and not _nc(_fast_rp(_chk)).startswith(_vh_prefix):
        return "bad"
    try:
        _fh = open(_cf, "rb")
    except (FileNotFoundError, NotADirectoryError):
        return "missing_or_pending"
    except OSError:
        return "bad"
    _LOA_VERSION_LEASE_FH = _fh
    if _ga(sys, "pycache_prefix", None) is not None:
        sys.pycache_prefix = None
        sys.dont_write_bytecode = True
    _fast_pin_sys_path(_vhooks, _vcore, hooks_dir, core_dir, cwd)
    _mods = sys.modules
    _mods.pop("_fast_entry", None)
    _exec_bad_cleanup(_mods)
    _remove_confinement_finders()
    try:
        _s256 = _get_s256()
        _vname = os.path.basename(vdir)
        _cobj = _fast_json_obj(_fh.read())
        if not isinstance(_cobj, dict) or _cobj.get("version_id") != _vname:
            raise ImportError(".committed version_id mismatch")
        _co_tree = _cobj.get("tree_sha256")
        _man_fe_sha, _man_tree, _man_fe_top, _man_fe_pyc, _man_fe_pyc_dig = _read_manifest_meta(vdir, _vdir_prefix, _vname)
        if not isinstance(_man_fe_sha, str) or len(_man_fe_sha) != 64:
            raise ImportError("manifest _fast_entry sha256 missing")
        if _man_fe_top is not None and _man_fe_top != _man_fe_sha:
            raise ImportError("manifest fast_entry_sha256 mismatch")
        if _man_fe_pyc is not None:
            if not all(isinstance(_pk, str) and isinstance(_pv, str) and len(_pv) == 64 for _pk, _pv in _man_fe_pyc.items()):
                raise ImportError("manifest fast_entry_pyc_sha256 invalid")
            if _man_fe_pyc_dig is not None:
                _exp_man_dig = _s256("".join(f"{_pk}:{_pv}\\n" for _pk, _pv in sorted(_man_fe_pyc.items())).encode("utf-8")).hexdigest()
                if _man_fe_pyc_dig != _exp_man_dig:
                    raise ImportError("manifest fast_entry_pyc_digest mismatch")
        elif _man_fe_pyc_dig is not None:
            raise ImportError("manifest fast_entry_pyc_digest without map")
        if isinstance(_co_tree, str):
            if not isinstance(_man_tree, str) or _co_tree != _man_tree:
                raise ImportError(".committed tree_sha256 mismatch")
        if isinstance(expected_tree_sha256, str) and len(expected_tree_sha256) == 64:
            if _man_tree != expected_tree_sha256:
                raise ImportError("pointer tree_sha256 mismatch")
        if isinstance(expected_pyc_digest, str) and len(expected_pyc_digest) == 64:
            if _man_fe_pyc_dig is not None and _man_fe_pyc_dig != expected_pyc_digest:
                raise ImportError("pointer fast_entry_pyc_digest mismatch")
        _exp_fe_sha = _cobj.get("fast_entry_sha256")
        _exp_fe_pyc = _cobj.get("fast_entry_pyc_sha256")
        _co_pyc_dig = _cobj.get("fast_entry_pyc_digest")
        if isinstance(_man_fe_pyc, dict):
            if not isinstance(_exp_fe_pyc, dict) or _exp_fe_pyc != _man_fe_pyc:
                raise ImportError(".committed fast_entry_pyc_sha256 mismatch")
        elif _exp_fe_pyc is not None:
            raise ImportError(".committed unexpected fast_entry_pyc_sha256")
        if _man_fe_pyc_dig is not None and _co_pyc_dig != _man_fe_pyc_dig:
            raise ImportError(".committed fast_entry_pyc_digest mismatch")
        _exp_pyc_sha = None
        if isinstance(_exp_fe_sha, str) and len(_exp_fe_sha) == 64:
            if _exp_fe_sha != _man_fe_sha:
                raise ImportError(".committed fast_entry_sha256 mismatch")
            if isinstance(_exp_fe_pyc, dict) and _FE_KEY:
                _cand_psha = _exp_fe_pyc.get(_FE_KEY)
                if isinstance(_cand_psha, str) and len(_cand_psha) == 64:
                    _exp_pyc_sha = _cand_psha
        else:
            _exp_fe_sha = _man_fe_sha
        _rd_res = _lstat_ok(_vcore + _sep + "lordofagent" + _sep + "runtime_deploy.py", False)
        if _rd_res is False:
            raise ImportError("runtime_deploy.py invalid")
        with open(_fe, "rb") as _fefh:
            _fe_src = _fefh.read()
        if _s256(_fe_src).hexdigest() != _exp_fe_sha:
            raise ImportError("_fast_entry.py sha256 mismatch")
        _code = None
        if _yp_ok and _exp_pyc_sha:
            try:
                with open(_yp, "rb") as _pfh:
                    _pb = _pfh.read()
                if len(_pb) > 16 and _s256(_pb).hexdigest() == _exp_pyc_sha:
                    import marshal

                    _code = marshal.loads(_pb[16:])
            except (OSError, EOFError, ValueError, TypeError):
                _code = None
        if _code is None:
            _code = compile(_fe_src, _fe, "exec", dont_inherit=True)
        _fm = type(sys)("_fast_entry")
        _fm.__file__ = _fe
        _mods["_fast_entry"] = _fm
        exec(_code, _fm.__dict__)
        _fm._TRUSTED_VERSION_ROOT = vdir_real
        if no_pf:
            _fm._SHIM_NO_PAUSED_FLAG = True
        _rh = _ga(_fm, "run_hook", None)
        if not callable(_rh):
            raise ImportError("_fast_entry.run_hook missing")
        _gd = _LoaShimGuard(_vcore, vdir_real)
        _mp = sys.meta_path
        _mp.insert(0, _gd)
        if _rd_res is None:
            _call_legacy_hook(_rh, cli, sdir, _gd, _mp)
        else:
            try:
                _rh(cli, sdir)
                if _gd.error is not None:
                    raise _gd.error
                if _gd._finder is not None and _gd._finder.error is not None:
                    raise _gd._finder.error
            finally:
                if _gd._finder is None and _mp and _mp[0] is _gd:
                    del _mp[0]
                else:
                    _remove_confinement_finders()
        return "ok"
    except (ImportError, SyntaxError, OSError, EOFError, ValueError, TypeError):
        _mods.pop("_fast_entry", None)
        _exec_bad_cleanup(_mods)
        return "bad"
    finally:
        _lf = _LOA_VERSION_LEASE_FH
        if _lf is not None:
            try:
                _lf.close()
            except OSError:
                pass
            _LOA_VERSION_LEASE_FH = None
'''
    )


def _build_shim_boot_cold_b85() -> str:
    return base64.b85encode(
        zlib.compress(_build_shared_boot_cold_src().encode("utf-8"), 9)
    ).decode("ascii")


def _build_hook_cold_fb_b85() -> str:
    preamble = (
        "_LOA_VERSION_LEASE_FH=None\n"
        '_VCH_SET="abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-"\n'
        "_ORIG_REALPATH=os.path.realpath\n"
        "_GFP_FN=getattr(os.path,'_getfinalpathname',None)if getattr(_ORIG_REALPATH,'__module__','')=='ntpath'and getattr(_ORIG_REALPATH,'__name__','')=='realpath'else None\n"
        "_CACHE_TAG=getattr(sys.implementation,'cache_tag',None)\n"
        "_OPT_LEVEL=getattr(sys.flags,'optimize',0)\n"
        "_FE_KEY=f'{_CACHE_TAG}.opt-{_OPT_LEVEL}'if(_CACHE_TAG and _OPT_LEVEL)else(_CACHE_TAG or'')\n"
        "_FE_PYC_NAME=f'_fast_entry.{_FE_KEY}.pyc'if _FE_KEY else''\n"
        "_CUR_SCANNER=None;_CUR_SCANNER_MEMO=None\n"
        "class _CoreContainmentError(ImportError):pass\n"
        "def _ensure_cold():pass\n"
        + '''\
def _lstat_ok(p,want_dir=None):
 try:_st=os.lstat(p)
 except(FileNotFoundError,NotADirectoryError):return None
 except OSError:return False
 if getattr(_st,"st_file_attributes",0)&0x400:return False
 _fmt=_st.st_mode&0o170000
 return False if _fmt==0o120000 else((_fmt==0o040000)if want_dir is True else((_fmt==0o100000)if want_dir is False else True))
def _fast_rp(p):
 if _GFP_FN is not None and os.path.realpath is _ORIG_REALPATH:
  try:_q=_GFP_FN(p);return("\\\\\\\\"+_q[8:]if _q[4:8]=="UNC\\\\" else(_q[4:]if len(_q)<264 else _q))if _q.startswith("\\\\\\\\?\\\\")else _q
  except OSError:pass
 return os.path.realpath(p)
def _fast_json_obj(raw_bytes):
 global _CUR_SCANNER,_CUR_SCANNER_MEMO
 if not raw_bytes:return None
 try:
  _t=raw_bytes.decode("utf-8").strip(" \\t\\r\\n")
  if not _t:return None
  if _CUR_SCANNER is None:
   import _json
   def _pc(_tok):raise ValueError(_tok)
   class _C:strict=True;parse_float=float;parse_int=int;object_hook=None;object_pairs_hook=None;memo={};parse_constant=staticmethod(_pc)
   _c=_C();_CUR_SCANNER_MEMO=_c.memo;_CUR_SCANNER=_json.make_scanner(_c)
  try:_obj,_end=_CUR_SCANNER(_t,0)
  finally:_CUR_SCANNER_MEMO.clear()
  return _obj if _end==len(_t)and isinstance(_obj,dict)else None
 except(ValueError,UnicodeDecodeError,StopIteration,RecursionError,TypeError):return None
class _LoaShimGuard:
 __slots__=("_vcore","_vdir_real","_finder","error");_is_loa_shim_guard=True
 def __init__(self,vcore,vdir_real):self._vcore=vcore;self._vdir_real=vdir_real;self._finder=None;self.error=None
 def find_spec(self,fullname,path,target=None):
  if fullname=="lordofagent"or fullname.startswith("lordofagent."):return _shim_guard_find_spec(self,fullname,path,target)
  return None
'''
    )
    cold_entry = r'''


def _cold_fb(cli, hooks_dir, rt_root):
    _s = os.sep
    _nc = os.path.normcase
    if _lstat_ok(rt_root, True) is not True or _lstat_ok(hooks_dir, True) is not True:
        return
    rt_real = _fast_rp(rt_root)
    if rt_real.startswith("\\\\?\\"):
        rt_real = ("\\\\" + rt_real[8:]) if rt_real[4:8] == "UNC\\" else (rt_real[4:] if len(rt_real) < 264 else rt_real)
    _rp = _nc(rt_real).rstrip("\\/") + _s
    sdir, no_pf = _resolve_state_dir_and_pause()
    if sdir is None:
        return
    _core_dir = rt_root + _s + "core"
    _cwd = ""
    if "" in sys.path:
        try:
            _cwd = os.getcwd()
        except OSError:
            _cwd = ""
    _cp = rt_root + _s + "current.json"
    _vid, _pvid, _ptree, _ppyc = _read_pointer_meta(_cp)
    _excl = set()
    _miss_or_pend = False
    if _vid:
        _vdr = _validate_runtime_version_dir(rt_root, _vid, require_core=True)
        if _vdr:
            _vd = os.path.join(rt_root, "versions", _vid)
            _r = _exec_version_hook(
                cli,
                sdir,
                hooks_dir,
                _core_dir,
                _cwd,
                _vd,
                _vdr,
                no_pf,
                expected_tree_sha256=_ptree,
                expected_pyc_digest=_ppyc,
            )
            if _r == "ok":
                return
            if _r == "missing_or_pending":
                _miss_or_pend = True
        else:
            _miss_or_pend = True
        _excl.add(_vid)
    _run_fallback(cli, sdir, hooks_dir, rt_root, rt_real, _rp, _core_dir, _cwd, no_pf, _excl, _miss_or_pend, _vid, _pvid)
'''
    full_src = preamble + "\n" + _build_shared_boot_cold_src() + "\n" + cold_entry
    return base64.b85encode(zlib.compress(full_src.encode("utf-8"), 9)).decode("ascii")


def build_hook_shim_boot() -> bytes:
    """Build deterministic stdlib-only .pyc-cached boot helper for immutable hooks/_boot_<sha16>.py."""
    _cold_b85 = _build_shim_boot_cold_b85()
    src = (
        '"""Shared .pyc-cached boot helper for LordOfAgent deployed hook shims."""\n'
        "import os\n"
        "import sys\n"
        "_LOA_VERSION_LEASE_FH=None;_SB_COLD_LOADED=False\n"
        f"_SB_COLD_B85={_cold_b85!r}\n"
        "_SB_COLD_NAMES=frozenset(('_get_s256','_exec_version_hook','_fast_pin_sys_path','_fast_read_ptr_info','_classify_missing_vh','_exec_bad_cleanup','_norm_vid','_shim_guard_find_spec','_call_legacy_hook','_valid_vid','_is_reparse_or_link','_validate_vdir_layout','_validate_runtime_version_dir','_read_pointer_meta','_read_pointer_details','_read_pointer_info','_read_pointer_vid','_pin_sys_path','_purge_lordofagent_modules','_verify_mod_under_vdir','_SHIM_CORE_VERSION','_LEGACY_REQ','_V080_REQ','_V081_V082_REQ','_V083_V085_REQ','_V090_V091_REQ','_DEPLOY_REQ','_verify_rel_path','_find_newest_verified','_CONFINED_SOURCE_LOADER_CLS','_confined_source_loader_cls','_LoaConfinementFinder','_remove_confinement_finders','_TeeBuffer','_TeeStdin','_resolve_state_dir_and_pause','_validate_secondary_vh','_read_manifest_meta','_read_legacy_manifest_fe_sha','_read_manifest_tree_sha','_run_fallback','_try_flat_v1_fallback'))\n"
        '_VCH_SET="abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-"\n'
        "_ORIG_REALPATH=os.path.realpath;_GFP_FN=getattr(os.path,'_getfinalpathname',None)if getattr(_ORIG_REALPATH,'__module__','')=='ntpath'and getattr(_ORIG_REALPATH,'__name__','')=='realpath'else None\n"
        "_CACHE_TAG=getattr(sys.implementation,'cache_tag',None);_OPT_LEVEL=getattr(sys.flags,'optimize',0);_FE_KEY=f'{_CACHE_TAG}.opt-{_OPT_LEVEL}'if(_CACHE_TAG and _OPT_LEVEL)else(_CACHE_TAG or'');_FE_PYC_NAME=f'_fast_entry.{_FE_KEY}.pyc'if _FE_KEY else''\n"
        "_CUR_SCANNER=None;_CUR_SCANNER_MEMO=None\n"
        "class _CoreContainmentError(ImportError):pass\n"
        "def _ensure_cold():\n"
        " global _SB_COLD_LOADED\n"
        " if not _SB_COLD_LOADED:import base64,zlib;exec(compile(zlib.decompress(base64.b85decode(_SB_COLD_B85)).decode('utf-8'),__file__,'exec',dont_inherit=True),globals());_SB_COLD_LOADED=True\n"
        "def __getattr__(name):\n"
        " if name in _SB_COLD_NAMES:_ensure_cold();return globals()[name]\n"
        " raise AttributeError(name)\n"
        + '''\
def _lstat_ok(p,want_dir=None):
 try:_st=os.lstat(p)
 except(FileNotFoundError,NotADirectoryError):return None
 except OSError:return False
 if getattr(_st,"st_file_attributes",0)&0x400:return False
 _fmt=_st.st_mode&0o170000
 return False if _fmt==0o120000 else((_fmt==0o040000)if want_dir is True else((_fmt==0o100000)if want_dir is False else True))
def _fast_rp(p):
 if _GFP_FN is not None and os.path.realpath is _ORIG_REALPATH:
  try:_q=_GFP_FN(p);return("\\\\\\\\"+_q[8:]if _q[4:8]=="UNC\\\\" else(_q[4:]if len(_q)<264 else _q))if _q.startswith("\\\\\\\\?\\\\")else _q
  except OSError:pass
 return os.path.realpath(p)
def _fast_json_obj(raw_bytes):
 global _CUR_SCANNER,_CUR_SCANNER_MEMO
 if not raw_bytes:return None
 try:
  _t=raw_bytes.decode("utf-8").strip(" \\t\\r\\n")
  if not _t:return None
  if _CUR_SCANNER is None:
   import _json
   def _pc(_tok):raise ValueError(_tok)
   class _C:strict=True;parse_float=float;parse_int=int;object_hook=None;object_pairs_hook=None;memo={};parse_constant=staticmethod(_pc)
   _c=_C();_CUR_SCANNER_MEMO=_c.memo;_CUR_SCANNER=_json.make_scanner(_c)
  try:_obj,_end=_CUR_SCANNER(_t,0)
  finally:_CUR_SCANNER_MEMO.clear()
  return _obj if _end==len(_t)and isinstance(_obj,dict)else None
 except(ValueError,UnicodeDecodeError,StopIteration,RecursionError,TypeError):return None
class _LoaShimGuard:
 __slots__=("_vcore","_vdir_real","_finder","error");_is_loa_shim_guard=True
 def __init__(self,vcore,vdir_real):self._vcore=vcore;self._vdir_real=vdir_real;self._finder=None;self.error=None
 def find_spec(self,fullname,path,target=None):
  if fullname=="lordofagent"or fullname.startswith("lordofagent."):_ensure_cold();return _shim_guard_find_spec(self,fullname,path,target)
  return None
def run(cli,sdir,hooks_dir,rt_root,rt_real,no_pf=False,chk_p=0):
 global _LOA_VERSION_LEASE_FH
 _s=os.sep;_ls=os.lstat;_ga=getattr;_op=os.path;_nc=_op.normcase;_ab=_op.abspath;_ia=_op.isabs
 if rt_real is None:
  try:
   if((_ga(_t:=_ls(rt_root),"st_file_attributes",0)|_ga(_u:=_ls(hooks_dir),"st_file_attributes",0))&0x400)or(_t.st_mode&0o170000)!=0o040000 or(_u.st_mode&0o170000)!=0o040000:return
  except OSError:return
  _sb_file=__file__ if __file__ else(hooks_dir+_s+"_shim_boot.py")
  try:_st_sb=_ls(_sb_file)
  except(FileNotFoundError,NotADirectoryError):pass
  except OSError:return
  else:
   if(_ga(_st_sb,"st_file_attributes",0)&0x400)or(_st_sb.st_mode&0o170000)!=0o100000:return
  rt_real=_fast_rp(rt_root)
  if rt_real.startswith("\\\\\\\\?\\\\"):rt_real=("\\\\\\\\"+rt_real[8:])if rt_real[4:8]=="UNC\\\\" else(rt_real[4:]if len(rt_real)<264 else rt_real)
  _rp=_nc(rt_real).rstrip("\\\\/")+_s
  _sb_stem=_sb_file[:-3]if _sb_file.endswith(".py")else""
  if _sb_stem:
   try:_ls(_sb_stem);return
   except(FileNotFoundError,NotADirectoryError):pass
   except OSError:return
  try:_ls(hooks_dir+_s+"_shim_boot");return
  except(FileNotFoundError,NotADirectoryError):pass
  except OSError:return
  if chk_p and not _nc(_fast_rp(chk_p)).startswith(_rp+"hooks"+_s):return
 else:
  if rt_real.startswith("\\\\\\\\?\\\\"):rt_real=("\\\\\\\\"+rt_real[8:])if rt_real[4:8]=="UNC\\\\" else(rt_real[4:]if len(rt_real)<264 else rt_real)
  _rp=_nc(rt_real).rstrip("\\\\/")+_s
 if sdir is None and "--self-test" not in sys.argv[1:]:
  _ev=os.environ.get;_ed=_ev("LORDOFAGENT_STATE_DIR","").strip()
  sdir=(_ed if _ia(_ed)and"~"not in _ed and".."not in _ed else _ab(_op.expanduser(_ed)))if _ed else _op.join(_ev("LOCALAPPDATA","").strip()or(_op.join(_op.expanduser("~"),"Library","Application Support")if sys.platform=="darwin"else _op.join(_op.expanduser("~"),".local","share")),"LordOfAgent","state")
  try:
   if os.stat(sdir+_s+"paused.flag").st_mtime_ns>=os.stat(sdir+_s+"state.json").st_mtime_ns:return
   no_pf=False
  except FileNotFoundError:
   if not _op.isdir(sdir):return
   no_pf=True
  except OSError:return
 _is_self_test="--self-test"in sys.argv[1:]
 _cd=rt_root+_s+"core";_cw=""
 if""in sys.path:
  try:_cw=os.getcwd()
  except OSError:_cw=""
 _cp=rt_root+_s+"current.json";_vb=rt_root+_s+"versions";_vid=_pvid=_ptree=_ppycd=None
 try:
  _st=_ls(_cp)
  if not(_ga(_st,"st_file_attributes",0)&0x400)and(_st.st_mode&0o170000)==0o100000:
   with open(_cp,"rb")as _fh:_po=_fast_json_obj(_fh.read())
   if isinstance(_po,dict):
    _v=_po.get("version_id")
    if isinstance(_v,str)and 0<len(_v)<=128 and _v[0]not in"._-"and".."not in _v and not _v.strip(_VCH_SET):
     _vid=_v;_pv=_po.get("previous_version");_pt=_po.get("tree_sha256");_pd=_po.get("fast_entry_pyc_digest")
     _pvid=_pv if isinstance(_pv,str)and 0<len(_pv)<=128 and _pv[0]not in"._-"and".."not in _pv and not _pv.strip(_VCH_SET)else None
     _ptree=_pt if isinstance(_pt,str)and len(_pt)==64 else None
     _ppycd=_pd if isinstance(_pd,str)and len(_pd)==64 else None
 except FileNotFoundError:pass
 except OSError:_ensure_cold();_vid,_pvid,_ptree,_ppycd=_read_pointer_meta(_cp)
 _ex=set();_mp_flag=False
 if _vid:
  _vd=_vb+_s+_vid;_vhp=_rp+"versions"+_s+_nc(_vid)+_s+"hooks"+_s;_vh=_vd+_s+"hooks";_vc=_vd+_s+"core";_fe=_vh+_s+"_fast_entry.py";_cf=_vd+_s+".committed"
  for _ in(1,):
   for _p,_m in((_vb,0o040000),(_vd,0o040000),(_vh,0o040000),(_vc,0o040000),(_vc+_s+"lordofagent",-0o040000),(_cf,0o100000),(_fe,0o100000)):
    _mm=_m if _m>0 else-_m
    try:
     _st=_ls(_p)
     if(_ga(_st,"st_file_attributes",0)&0x400)or(_st.st_mode&0o170000)!=_mm:break
    except(FileNotFoundError,NotADirectoryError):
     if _m<0:continue
     _ensure_cold()
     if _classify_missing_vh(_p,_fe,_vd,_cf)=="missing_or_pending":_mp_flag=True
     break
    except OSError:break
   else:
    _fer=_fast_rp(_fe)
    if not _nc(_fer).startswith(_vhp):break
    _dn=_op.dirname;vr=_dn(_dn(_fer));_vdp=_nc(vr).rstrip("\\\\/")+_s
    try:_ls(_vh+_s+"_fast_entry");break
    except(FileNotFoundError,NotADirectoryError):pass
    except OSError:break
    _hpc=_vh+_s+"__pycache__";_chk=None;_yp="";_yp_ok=False
    try:
     _st=_ls(_hpc)
     if(_ga(_st,"st_file_attributes",0)&0x400)or(_st.st_mode&0o170000)!=0o040000:break
     _chk=_hpc
     if _FE_PYC_NAME:
      _yp=_hpc+_s+_FE_PYC_NAME;_yst=_ls(_yp)
      if(_ga(_yst,"st_file_attributes",0)&0x400)or(_yst.st_mode&0o170000)!=0o100000:break
      _chk=_yp;_yp_ok=True
    except(FileNotFoundError,NotADirectoryError):pass
    except OSError:break
    if _chk is not None and not _nc(_fast_rp(_chk)).startswith(_vhp):break
    try:_fh=open(_cf,"rb")
    except(FileNotFoundError,NotADirectoryError):_mp_flag=True;break
    except OSError:break
    _LOA_VERSION_LEASE_FH=_fh
    if _ga(sys,"pycache_prefix",None)is not None:sys.pycache_prefix=None;sys.dont_write_bytecode=True
    _bs=(_nc(_vh),_nc(_vc),_nc(hooks_dir),_nc(_cd));_dlls=_nc(sys.base_exec_prefix+_s+"DLLs");_front=[];_kept=[]
    for _p in sys.path:
     _rpp=_p if _p else _cw
     if _rpp:
      _np=_nc(_rpp if _ia(_rpp)and".."not in _rpp else _ab(_rpp))
      if _np in _bs:continue
      if not _np.endswith(".zip"):
       _rpps=_rpp.rstrip("\\\\/")+_s
       try:_ls(_rpps+"lordofagent");continue
       except OSError:pass
       try:_ls(_rpps+"_fast_entry.py");continue
       except OSError:pass
       if _np==_dlls:_front.append(_p);continue
     elif not _p:continue
     _kept.append(_p)
    sys.path[:]=_front+[_vh,_vc]+_kept;_mods=sys.modules;_mods.pop("_fast_entry",None)
    for _mn in _mods:
     if _mn=="lordofagent"or _mn.startswith("lordofagent."):_ensure_cold();_purge_lordofagent_modules();break
    if len(sys.meta_path)>3 or any(_ga(_f,"_is_loa_confinement_finder",False)or _ga(_f,"_is_loa_shim_guard",False)for _f in sys.meta_path):_ensure_cold();_remove_confinement_finders()
    try:
     try:from _sha2 import sha256 as _s256
     except ImportError:from hashlib import sha256 as _s256
     _co=_fast_json_obj(_fh.read())
     if not isinstance(_co,dict)or _co.get("version_id")!=_vid:raise ImportError
     _cot=_co.get("tree_sha256")
     if _ptree:
      if isinstance(_cot,str):
       if _cot!=_ptree:raise ImportError
      else:
       _ensure_cold()
       if _read_manifest_tree_sha(_vd,_vdp,_vid)!=_ptree:raise ImportError
     _efs=_co.get("fast_entry_sha256");_efp=_co.get("fast_entry_pyc_sha256");_eps=None
     if isinstance(_efs,str)and len(_efs)==64:
      if isinstance(_efp,dict)and _FE_KEY and _ppycd:
       _cs=_efp.get(_FE_KEY);_copd=_co.get("fast_entry_pyc_digest")
       if isinstance(_cs,str)and len(_cs)==64 and(_copd is None or _copd==_ppycd):
        try:
         _pl=[]
         for _pk,_pv in sorted(_efp.items()):
          if not(isinstance(_pk,str)and isinstance(_pv,str)and len(_pv)==64):_pl=None;break
          _pl.append(f"{_pk}:{_pv}\\n")
         if _pl is not None and _s256("".join(_pl).encode("utf-8")).hexdigest()==_ppycd:_eps=_cs
        except TypeError:pass
     else:_ensure_cold();_efs=_read_legacy_manifest_fe_sha(_vd,_vdp,_vid)
     if not isinstance(_efs,str)or len(_efs)!=64:raise ImportError
     _rdr=_lstat_ok(_vc+_s+"lordofagent"+_s+"runtime_deploy.py",False)
     if _rdr is False:raise ImportError
     with open(_fe,"rb")as _ff:_fes=_ff.read()
     if _s256(_fes).hexdigest()!=_efs:raise ImportError
     _code=None
     if _yp_ok and _eps:
      try:
       with open(_yp,"rb")as _pf:_pb=_pf.read()
       if len(_pb)>16 and _s256(_pb).hexdigest()==_eps:import marshal;_code=marshal.loads(_pb[16:])
      except(OSError,EOFError,ValueError,TypeError):_code=None
     if _code is None:_code=compile(_fes,_fe,"exec",dont_inherit=True)
     _fm=type(sys)("_fast_entry");_fm.__file__=_fe;_mods["_fast_entry"]=_fm;exec(_code,_fm.__dict__);_fm._TRUSTED_VERSION_ROOT=vr
     if no_pf:_fm._SHIM_NO_PAUSED_FLAG=True
     if _is_self_test:
      _rst=_ga(_fm,"run_self_test",None)
      if not callable(_rst):raise ImportError
      _gd=_LoaShimGuard(_vc,vr);_mp=sys.meta_path;_mp.insert(0,_gd)
      try:
       _rc=_rst(cli,version_id=_vid)
       if _gd.error is not None:raise _gd.error
       if _gd._finder is not None and _gd._finder.error is not None:raise _gd._finder.error
      finally:
       if _gd._finder is None and _mp and _mp[0]is _gd:del _mp[0]
       else:_ensure_cold();_remove_confinement_finders()
      sys.exit(int(_rc)if isinstance(_rc,int)else 0)
     _rh=_ga(_fm,"run_hook",None)
     if not callable(_rh):raise ImportError
     _gd=_LoaShimGuard(_vc,vr);_mp=sys.meta_path;_mp.insert(0,_gd)
     if _rdr is None:_ensure_cold();_call_legacy_hook(_rh,cli,sdir,_gd,_mp)
     else:
      try:
       _rh(cli,sdir)
       if _gd.error is not None:raise _gd.error
       if _gd._finder is not None and _gd._finder.error is not None:raise _gd._finder.error
      finally:
       if _gd._finder is None and _mp and _mp[0]is _gd:del _mp[0]
       else:_ensure_cold();_remove_confinement_finders()
     return
    except(ImportError,SyntaxError,OSError,EOFError,ValueError,TypeError):
     _mods.pop("_fast_entry",None);_ensure_cold();_exec_bad_cleanup(_mods)
    finally:
     _lf=_LOA_VERSION_LEASE_FH
     if _lf is not None:
      try:_lf.close()
      except OSError:pass
      _LOA_VERSION_LEASE_FH=None
  _ex.add(_vid)
 if _is_self_test:
  import json as _stj
  sys.stdout.write(_stj.dumps({"ok":False,"self_test":True,"cli":cli,"python":sys.executable,"error":"deployed_version_unavailable"})+"\\n")
  sys.stdout.flush()
  sys.exit(1)
 _ensure_cold();_run_fallback(cli,sdir,hooks_dir,rt_root,rt_real,_rp,_cd,_cw,no_pf,_ex,_mp_flag,_vid,_pvid)
'''
    )
    return src.encode("utf-8")


BOOT_SHIM_BASENAME: str = boot_shim_basename(build_hook_shim_boot())
BOOT_SHIM_REL_PATH: str = f"hooks/{BOOT_SHIM_BASENAME}.py"
SHIM_REL_PATHS: tuple[str, ...] = shim_rel_paths_for(BOOT_SHIM_REL_PATH)


def _compile_checked_pyc_bytes(
    source_bytes: bytes, logical_dfile: str, optimize: int = 0
) -> bytes:
    """Compile source_bytes into deterministic PEP 552 CHECKED_HASH .pyc bytes."""
    code = compile(source_bytes, logical_dfile, "exec", dont_inherit=True, optimize=optimize)
    return (
        importlib.util.MAGIC_NUMBER
        + struct.pack("<I", 3)
        + importlib.util.source_hash(source_bytes)
        + marshal.dumps(code)
    )


def _precompile_checked_pyc_map(
    source_bytes: bytes, logical_dfile: str
) -> tuple[dict[str, bytes], dict[str, str]]:
    """Precompile PEP 552 CHECKED_HASH .pyc payloads and SHA-256 digests for opt 0/1/2."""
    cache_tag = getattr(sys.implementation, "cache_tag", None)
    if not isinstance(cache_tag, str) or not cache_tag:
        return {}, {}
    pyc_bytes_by_key: dict[str, bytes] = {}
    pyc_shas_by_key: dict[str, str] = {}
    for opt in (0, 1, 2):
        key = cache_tag if opt == 0 else f"{cache_tag}.opt-{opt}"
        pyc_bytes = _compile_checked_pyc_bytes(source_bytes, logical_dfile, optimize=opt)
        pyc_bytes_by_key[key] = pyc_bytes
        pyc_shas_by_key[key] = hashlib.sha256(pyc_bytes).hexdigest()
    return pyc_bytes_by_key, pyc_shas_by_key


def _build_shim_boot_artifacts() -> tuple[bytes, dict[str, bytes], str, dict[str, str], str, str]:
    sb_bytes = build_hook_shim_boot()
    sb_sha = hashlib.sha256(sb_bytes).hexdigest()
    boot_basename = boot_shim_basename(boot_sha256=sb_sha)
    boot_rel = f"hooks/{boot_basename}.py"
    pyc_by_key, pyc_shas = _precompile_checked_pyc_map(sb_bytes, f"{boot_basename}.py")
    shim_boot_pycs = {
        f"hooks/__pycache__/{boot_basename}.{key}.pyc": raw
        for key, raw in pyc_by_key.items()
    }
    return sb_bytes, shim_boot_pycs, sb_sha, pyc_shas, boot_basename, boot_rel


def build_hook_shim(
    cli: str,
    *,
    shim_boot_sha256: str | None = None,
    shim_boot_pyc_sha256: dict[str, str] | None = None,
    boot_shim_name: str | None = None,
) -> bytes:
    """Build ultra-thin stdlib entrypoint script for hooks/<cli>_hook.py."""
    if cli not in ("claude", "codex", "agy"):
        raise ValueError(f"Unsupported hook shim CLI: {cli!r}")
    if shim_boot_sha256 is None or shim_boot_pyc_sha256 is None:
        _, _, shim_boot_sha256, shim_boot_pyc_sha256, auto_bn, _ = _build_shim_boot_artifacts()
        if boot_shim_name is None:
            boot_shim_name = auto_bn
    elif boot_shim_name is None:
        boot_shim_name = boot_shim_basename(boot_sha256=shim_boot_sha256)
    fb_b85 = _build_hook_cold_fb_b85()
    src = (
        f'"""LOA {cli}."""\n'
        "import os,sys\n"
        f"_BN={boot_shim_name!r};_SB_SHA={shim_boot_sha256!r};_SB_PYC={shim_boot_pyc_sha256!r};_FB_Z={fb_b85!r}\n"
        "try:\n"
        " import marshal\n"
        " try:from _sha2 import sha256 as _s256\n"
        " except ImportError:from hashlib import sha256 as _s256\n"
        " _p=os.path;_l=os.lstat;_g=os.sep;_a=getattr;_E=(FileNotFoundError,NotADirectoryError)\n"
        " _hd=_p.dirname(__file__ if _p.isabs(__file__)else _p.abspath(__file__));_rt=_p.dirname(_hd);_sb=_hd+_g+_BN+'.py';_pc=_hd+_g+'__pycache__'\n"
        " _of=sys.flags.optimize;_ch=_c=0\n"
        " try:\n"
        "  if(_a(_t:=_l(_pc),'st_file_attributes',0)&0x400)or _t.st_mode&0o170000!=0o040000:sys.exit(0)\n"
        "  _ch=_pc\n"
        "  if(_ct:=_a(sys.implementation,'cache_tag',0)):\n"
        "   _k=f'{_ct}.opt-{_of}'if _of else _ct;_t=_l(_yp:=_pc+_g+f'{_BN}.{_k}.pyc');_ch=_yp\n"
        "   if(_a(_t,'st_file_attributes',0)&0x400)or _t.st_mode&0o170000!=0o100000:sys.exit(0)\n"
        "   if(_ek:=_SB_PYC.get(_k)):\n"
        "    with open(_yp,'rb')as _f:_pb=_f.read()\n"
        "    if len(_pb)>16 and _s256(_pb).hexdigest()==_ek:_c=marshal.loads(_pb[16:]);_ch=0\n"
        " except _E:pass\n"
        " if not _c:\n"
        "  if((_a(_t:=_l(_rt),'st_file_attributes',0)|_a(_u:=_l(_hd),'st_file_attributes',0))&0x400)or _t.st_mode&0o170000!=0o040000 or _u.st_mode&0o170000!=0o040000:sys.exit(0)\n"
        "  try:\n"
        "   _t=_l(_sb)\n"
        "   if(_a(_t,'st_file_attributes',0)&0x400)or _t.st_mode&0o170000!=0o100000:sys.exit(0)\n"
        "   with open(_sb,'rb')as _f:_src=_f.read()\n"
        f"  except _E:import base64,zlib;exec(compile(zlib.decompress(base64.b85decode(_FB_Z)),'<f>','exec',dont_inherit=True),_n:=globals());_n['_cold_fb']('{cli}',_hd,_rt);sys.exit(0)\n"
        "  if _s256(_src).hexdigest()!=_SB_SHA:sys.exit(0)\n"
        "  _c=compile(_src,_sb,'exec',dont_inherit=True)\n"
        f" _m=type(sys)(_BN);_m.__file__=_sb;sys.modules[_BN]=_m;exec(_c,_m.__dict__);_m.run('{cli}',None,_hd,_rt,None,False,_ch)\n"
        "except SystemExit:raise\n"
        "except BaseException:sys.exit(0)\n"
    )
    return src.encode("utf-8")


def build_hub_shim() -> bytes:
    """Build deterministic stdlib-only stable shim script for core/hub.py."""
    cold_src = (
        "_LOA_VERSION_LEASE_FH = None\n\n\n"
        + _SHIM_COMMON_HELPERS
        + "\n"
        + _SHIM_FALLBACK_HELPERS
        + "\n"
        + _SHIM_CONFINEMENT_HELPERS
        + '''


def _install_confinement_finder(core_dir_abs, trusted_root_real):
    _remove_confinement_finders()
    _finder = _LoaConfinementFinder(core_dir_abs, core_dir_abs, trusted_root_real)
    sys.meta_path.insert(0, _finder)
    return _finder


def _verify_loaded_package_tree(trusted_core_real, trusted_root_real=None, core_dir_abs=None):
    _core_real = os.path.normcase(os.path.realpath(trusted_core_real))
    if trusted_root_real is not None:
        _root_prefix = os.path.normcase(os.path.realpath(trusted_root_real)).rstrip("\\\\/") + os.sep
        if not _core_real.startswith(_root_prefix):
            _purge_lordofagent_modules()
            raise ImportError(
                f"Core directory {trusted_core_real} resolved outside trusted root {trusted_root_real}"
            )
    _core_prefix = _core_real.rstrip("\\\\/") + os.sep
    _pkg_prefix = os.path.normcase(os.path.realpath(os.path.join(_core_real, "lordofagent"))).rstrip("\\\\/") + os.sep
    _core_abs_prefix = (
        os.path.normcase(os.path.abspath(core_dir_abs)).rstrip("\\\\/") + os.sep
        if core_dir_abs
        else None
    )
    _loaded = [
        (_name, _mod)
        for _name, _mod in list(sys.modules.items())
        if _name == "lordofagent" or _name.startswith("lordofagent.")
    ]
    if not _loaded:
        _purge_lordofagent_modules()
        raise ImportError(f"lordofagent package missing from sys.modules under {_core_real}")
    for _mod_name, _mod in _loaded:
        _mfile = getattr(_mod, "__file__", None) if _mod is not None else None
        if not isinstance(_mfile, str) or not _mfile or _lstat_ok(_mfile, False) is not True:
            _purge_lordofagent_modules()
            raise ImportError(
                f"Module {_mod_name} missing __file__ or is a reparse point under {_core_real}"
            )
        if _core_abs_prefix is not None:
            _cur_dir = os.path.dirname(os.path.abspath(_mfile))
            while os.path.normcase(_cur_dir).startswith(_core_abs_prefix):
                if _lstat_ok(_cur_dir, True) is not True:
                    _purge_lordofagent_modules()
                    raise ImportError(
                        f"Module {_mod_name} directory {_cur_dir} is a symlink or reparse point"
                    )
                _parent_dir = os.path.dirname(_cur_dir)
                if _parent_dir == _cur_dir:
                    break
                _cur_dir = _parent_dir
        _mfile_real = os.path.normcase(os.path.realpath(_mfile))
        if not (_mfile_real.startswith(_core_prefix) and _mfile_real.startswith(_pkg_prefix)):
            _purge_lordofagent_modules()
            raise ImportError(
                f"Module {_mod_name} resolved outside trusted core {_core_real}: {_mfile}"
            )


def _fail_exit(msg):
    if "--json" in sys.argv[1:]:
        import json

        sys.stdout.write(
            json.dumps(
                {"ok": False, "error": "runtime_unavailable", "message": msg},
                ensure_ascii=False,
                indent=2,
            )
            + "\\n"
        )
    else:
        sys.stderr.write(msg + "\\n")
    raise SystemExit(2)


def _peek_hub_command(argv):
    _i = 0
    _n = len(argv)
    while _i < _n:
        _tok = argv[_i]
        if _tok == "--json":
            _i += 1
            continue
        if _tok in ("--state-dir", "--config-dir"):
            _i += 2
            continue
        if _tok.startswith("--state-dir=") or _tok.startswith("--config-dir="):
            _i += 1
            continue
        if _tok.startswith("-"):
            return None
        return _tok
    return None


def _is_statusline_relay_argv(argv):
    _i = 0
    _n = len(argv)
    _pos = []
    while _i < _n:
        _tok = argv[_i]
        if _tok in ("--state-dir", "--config-dir", "--chain-cmd", "--chain-timeout"):
            _i += 2
            continue
        if _tok == "--json":
            _i += 1
            continue
        if (
            _tok.startswith("--state-dir=")
            or _tok.startswith("--config-dir=")
            or _tok.startswith("--chain-cmd=")
            or _tok.startswith("--chain-timeout=")
        ):
            _i += 1
            continue
        if _tok.startswith("-"):
            return False
        _pos.append(_tok)
        _i += 1
        if len(_pos) >= 2:
            break
    return _pos == ["usage", "statusline-relay"] or _pos == ["statusline-relay"]


def _build_legacy_version_text(vid, vdir, rt_root):
    import json

    _mpath = os.path.join(vdir, "manifest.json")
    if _is_reparse_or_link(_mpath) or not os.path.isfile(_mpath):
        raise OSError("manifest.json missing or reparse point")
    with open(_mpath, "rb") as _mfh:
        man = json.loads(_mfh.read().decode("utf-8"))
    core_ver = man.get("core_version") if isinstance(man.get("core_version"), str) else "legacy-v1"
    schema_ver = man.get("schema_version") if type(man.get("schema_version")) is int else 1
    payload = {
        "ok": True,
        "core_version": core_ver,
        "schema_version": schema_ver,
        "protocol_version": 1,
        "min_extension_version": None,
        "runtime_version_id": vid,
        "runtime_root": rt_root,
        "core_path": os.path.realpath(os.path.join(vdir, "core", "lordofagent", "cli.py")),
        "legacy_shim_metadata": True,
    }
    if "--json" in sys.argv[1:]:
        return json.dumps(payload, ensure_ascii=False, indent=2) + "\\n"
    return f"LordOfAgent core {core_ver} (schema={schema_ver}, protocol=1, runtime_version_id={vid})\\n"


def _main():
    global _LOA_VERSION_LEASE_FH
    if getattr(sys, "pycache_prefix", None) is not None:
        sys.pycache_prefix = None
        sys.dont_write_bytecode = True
    _core_dir = os.path.dirname(os.path.abspath(__file__))
    _rt_root = os.path.dirname(_core_dir)
    _hooks_dir = os.path.join(_rt_root, "hooks")
    try:
        _cwd = os.getcwd()
    except OSError:
        _cwd = ""

    _cmd = _peek_hub_command(sys.argv[1:])

    def _try_lease_vid_status(_v, expected_tree=None, expected_pyc_digest=None):
        if not _valid_vid(_v):
            return None, "bad"
        if _lstat_ok(_rt_root, True) is not True:
            return None, "bad"
        _rt_real_p = os.path.normcase(os.path.realpath(_rt_root)).rstrip("\\\\/") + os.sep
        _vbase = os.path.join(_rt_root, "versions")
        _vbres = _lstat_ok(_vbase, True)
        if _vbres is None:
            return None, "missing_or_pending"
        if _vbres is not True:
            return None, "bad"
        _vbase_real_p = os.path.normcase(os.path.realpath(_vbase)).rstrip("\\\\/") + os.sep
        if not _vbase_real_p.startswith(_rt_real_p):
            return None, "bad"
        _cdir = os.path.join(_vbase, _v)
        _vdres = _lstat_ok(_cdir, True)
        if _vdres is None:
            return None, "missing_or_pending"
        if _vdres is not True:
            return None, "bad"
        _cdir_real = os.path.realpath(_cdir)
        _cdir_norm = os.path.normcase(_cdir_real)
        if not (_cdir_norm.startswith(_vbase_real_p) and _cdir_norm.startswith(_rt_real_p)):
            return None, "bad"
        _cdir_prefix = _cdir_norm.rstrip("\\\\/") + os.sep
        for _d in (
            os.path.join(_cdir, "hooks"),
            os.path.join(_cdir, "core"),
            os.path.join(_cdir, "core", "lordofagent"),
        ):
            _dres = _lstat_ok(_d, True)
            if _dres is None:
                return None, "missing_or_pending"
            if _dres is not True:
                return None, "bad"
            if not os.path.normcase(os.path.realpath(_d)).startswith(_cdir_prefix):
                return None, "bad"
        for _f in (
            os.path.join(_cdir, "core", "hub.py"),
            os.path.join(_cdir, "core", "lordofagent", "__init__.py"),
        ):
            _fres = _lstat_ok(_f, False)
            if _fres is None:
                return None, "missing_or_pending"
            if _fres is not True:
                return None, "bad"
        _cpath = os.path.join(_cdir, ".committed")
        _cres = _lstat_ok(_cpath, False)
        if _cres is None:
            return None, "missing_or_pending"
        if _cres is not True:
            return None, "bad"
        try:
            _fh = open(_cpath, "rb")
            _cbytes = _fh.read()
        except (FileNotFoundError, NotADirectoryError):
            return None, "missing_or_pending"
        except OSError:
            return None, "bad"
        try:
            import json as _hjson

            _cobj = _hjson.loads(_cbytes.decode("utf-8"))
            if not isinstance(_cobj, dict) or _cobj.get("version_id") != _v:
                raise ValueError(".committed version_id mismatch")
            _mpath = os.path.join(_cdir, "manifest.json")
            if _lstat_ok(_mpath, False) is not True or not os.path.normcase(os.path.realpath(_mpath)).startswith(_cdir_prefix):
                raise ValueError("manifest.json invalid")
            with open(_mpath, "rb") as _mfh:
                _man = _hjson.loads(_mfh.read().decode("utf-8"))
            if not isinstance(_man, dict) or _man.get("version_id") != _v:
                raise ValueError("manifest version_id mismatch")
            _co_tree = _cobj.get("tree_sha256")
            _man_tree = _man.get("tree_sha256")
            if isinstance(_co_tree, str) and _co_tree != _man_tree:
                raise ValueError(".committed tree_sha256 mismatch")
            if isinstance(expected_tree, str) and len(expected_tree) == 64 and _man_tree != expected_tree:
                raise ValueError("pointer tree_sha256 mismatch")
            _man_pyc = _man.get("fast_entry_pyc_sha256")
            _co_pyc = _cobj.get("fast_entry_pyc_sha256")
            if isinstance(_man_pyc, dict):
                if not isinstance(_co_pyc, dict) or _co_pyc != _man_pyc:
                    raise ValueError(".committed fast_entry_pyc_sha256 mismatch")
                if not all(isinstance(_pk, str) and isinstance(_pv, str) and len(_pv) == 64 for _pk, _pv in _man_pyc.items()):
                    raise ValueError("manifest fast_entry_pyc_sha256 invalid")
            elif _man_pyc is not None or _co_pyc is not None:
                raise ValueError("fast_entry_pyc_sha256 mismatch")
            _man_pyc_dig = _man.get("fast_entry_pyc_digest")
            _co_pyc_dig = _cobj.get("fast_entry_pyc_digest")
            if _man_pyc_dig is not None:
                if not isinstance(_man_pyc_dig, str) or len(_man_pyc_dig) != 64:
                    raise ValueError("manifest fast_entry_pyc_digest invalid")
                if isinstance(_man_pyc, dict):
                    import hashlib as _hlib

                    _exp_dig = _hlib.sha256(
                        "".join(f"{_pk}:{_pv}\\n" for _pk, _pv in sorted(_man_pyc.items())).encode("utf-8")
                    ).hexdigest()
                    if _man_pyc_dig != _exp_dig:
                        raise ValueError("manifest fast_entry_pyc_digest mismatch")
                if _co_pyc_dig != _man_pyc_dig:
                    raise ValueError(".committed fast_entry_pyc_digest mismatch")
            if isinstance(expected_pyc_digest, str) and len(expected_pyc_digest) == 64:
                if _man_pyc_dig != expected_pyc_digest:
                    raise ValueError("pointer fast_entry_pyc_digest mismatch")
            return (_v, _cdir, _fh), "ok"
        except (OSError, UnicodeDecodeError, ValueError, RecursionError, TypeError):
            try:
                _fh.close()
            except OSError:
                pass
            return None, "bad"

    def _select_and_lease(exclude_vids):
        _cand, _prev_cand, _cand_tree, _cand_pyc_dig = (
            _read_pointer_meta(os.path.join(_rt_root, "current.json"))
            if not exclude_vids
            else (None, None, None, None)
        )
        _excl = set(exclude_vids)
        if _cand and _cand not in _excl:
            _leased, _cand_status = _try_lease_vid_status(
                _cand, expected_tree=_cand_tree, expected_pyc_digest=_cand_pyc_dig
            )
            if _leased is not None:
                return _leased
            _excl.add(_cand)
            if _cand_status == "missing_or_pending":
                # Step 1: Re-read current.json ONCE if initial target disappeared or was pending
                _cand2, _prev_cand2, _cand_tree2, _cand_pyc_dig2 = _read_pointer_meta(os.path.join(_rt_root, "current.json"))
                if _cand2 and _cand2 != _cand and _cand2 not in _excl:
                    _leased2, _ = _try_lease_vid_status(
                        _cand2, expected_tree=_cand_tree2, expected_pyc_digest=_cand_pyc_dig2
                    )
                    if _leased2 is not None:
                        return _leased2
                    _excl.add(_cand2)
                # Step 2: Honor previous_version from snapshot(s) before scanning versions/
                for _pv in (_prev_cand, _prev_cand2):
                    if _pv and _pv not in _excl:
                        _prev_leased, _ = _try_lease_vid_status(_pv)
                        if _prev_leased is not None:
                            return _prev_leased
                        _excl.add(_pv)
        # Step 3: Fall back to newest verified committed version
        for _ in range(4):
            _fb = _find_newest_verified(_rt_root, exclude=_excl)
            if not _fb:
                break
            _fb_leased, _ = _try_lease_vid_status(_fb)
            if _fb_leased is not None:
                return _fb_leased
            _excl.add(_fb)
        return None, None, None

    _excluded = set()
    _vid, _vdir, _fh = _select_and_lease(_excluded)
    if not _vid:
        _fail_exit("No verified LordOfAgent runtime version is available.")
    _LOA_VERSION_LEASE_FH = _fh

    for _attempt in range(2):
        _vdir_real_cur = _validate_runtime_version_dir(_rt_root, _vid)
        _cpath_cur = os.path.join(_vdir, ".committed")
        _has_valid_cur = (
            bool(_vdir_real_cur)
            and not _is_reparse_or_link(_cpath_cur)
            and os.path.isfile(_cpath_cur)
        )
        _has_rd = (
            _has_valid_cur
            and not _is_reparse_or_link(os.path.join(_vdir, "core", "lordofagent", "runtime_deploy.py"))
            and os.path.isfile(os.path.join(_vdir, "core", "lordofagent", "runtime_deploy.py"))
        )
        if not _has_rd and _cmd == "version":
            _ver_out = None
            try:
                if _has_valid_cur:
                    _ver_out = _build_legacy_version_text(_vid, _vdir, _rt_root)
            except (OSError, UnicodeDecodeError, ValueError, RecursionError, TypeError):
                _ver_out = None
            if _ver_out is not None:
                sys.stdout.write(_ver_out)
                return 0
        elif not _has_rd and _cmd in ("deploy-runtime", "install-hooks"):
            _helper_vid = _find_newest_verified(_rt_root, require_files=_DEPLOY_REQ)
            if not _helper_vid:
                _fail_exit(
                    f"No verified LordOfAgent runtime version with {_cmd} support is available."
                )
            _hdir = os.path.join(_rt_root, "versions", _helper_vid)
            _loaded_helper = None
            try:
                _hdir_real = _validate_runtime_version_dir(_rt_root, _helper_vid)
                _hcpath = os.path.join(_hdir, ".committed")
                if not _hdir_real or _is_reparse_or_link(_hcpath) or not os.path.isfile(_hcpath):
                    raise ImportError("Helper runtime layout failed verification")
                _hfh = open(_hcpath, "rb")
                _LOA_VERSION_LEASE_FH = (_fh, _hfh)
                _hvcore = os.path.join(_hdir, "core")
                _pin_sys_path((_hvcore,), (_core_dir, _hooks_dir), _cwd)
                _purge_lordofagent_modules()
                _install_confinement_finder(_hvcore, _hdir_real)
                import lordofagent.cli as _cli

                _verify_loaded_package_tree(
                    _hvcore,
                    trusted_root_real=_hdir_real,
                    core_dir_abs=_hvcore,
                )
                if not (
                    _verify_mod_under_vdir(sys.modules.get("lordofagent"), _hdir_real)
                    and _verify_mod_under_vdir(_cli, _hdir_real)
                ):
                    raise ImportError("Helper runtime resolved outside selected version.")
                _loaded_helper = _cli
            except (ImportError, SyntaxError, OSError):
                _remove_confinement_finders()
                _purge_lordofagent_modules()
                _fail_exit(
                    f"No verified LordOfAgent runtime version with {_cmd} support is available."
                )
            _loaded_helper._RUNTIME_ROOT_OVERRIDE = _rt_root
            _loaded_helper._RUNTIME_VERSION_ID = _vid
            try:
                return _loaded_helper.main(sys.argv[1:])
            except _CoreContainmentError:
                _purge_lordofagent_modules()
                _fail_exit(
                    f"No verified LordOfAgent runtime version with {_cmd} support is available."
                )
            finally:
                _remove_confinement_finders()
        else:
            if _has_valid_cur and _is_statusline_relay_argv(sys.argv[1:]):
                _slr_path = os.path.join(_vdir, "core", "_statusline_relay.py")
                _vdir_prefix_slr = os.path.normcase(_vdir_real_cur).rstrip("\\\\/") + os.sep
                if (
                    _lstat_ok(_slr_path, False) is True
                    and os.path.normcase(os.path.realpath(_slr_path)).startswith(_vdir_prefix_slr)
                ):
                    try:
                        with open(_slr_path, "rb") as _sfh:
                            _slr_src = _sfh.read()
                        _slr_ns = {"__name__": "_statusline_relay", "__file__": _slr_path}
                        exec(compile(_slr_src, _slr_path, "exec"), _slr_ns)
                        return _slr_ns["main"](sys.argv[1:])
                    except (SyntaxError, OSError):
                        pass
            _loaded_cli = None
            try:
                if not _has_valid_cur:
                    raise ImportError("Runtime version layout failed verification")
                if _is_reparse_or_link(os.path.join(_vdir, "core", "lordofagent", "cli.py")):
                    raise ImportError("cli.py must not be a symlink or reparse point")
                _vcore = os.path.join(_vdir, "core")
                _pin_sys_path((_vcore,), (_core_dir, _hooks_dir), _cwd)
                _purge_lordofagent_modules()
                _install_confinement_finder(_vcore, _vdir_real_cur)
                import lordofagent.cli as _cli

                _verify_loaded_package_tree(
                    _vcore,
                    trusted_root_real=_vdir_real_cur,
                    core_dir_abs=_vcore,
                )
                if not (
                    _verify_mod_under_vdir(sys.modules.get("lordofagent"), _vdir_real_cur)
                    and _verify_mod_under_vdir(_cli, _vdir_real_cur)
                ):
                    raise ImportError("lordofagent.cli resolved outside selected version")
                _loaded_cli = _cli
            except (ImportError, SyntaxError, OSError):
                _remove_confinement_finders()
                _purge_lordofagent_modules()
                _loaded_cli = None
            if _loaded_cli is not None:
                _loaded_cli._RUNTIME_ROOT_OVERRIDE = _rt_root
                _loaded_cli._RUNTIME_VERSION_ID = _vid
                try:
                    return _loaded_cli.main(sys.argv[1:])
                except _CoreContainmentError:
                    _purge_lordofagent_modules()
                finally:
                    _remove_confinement_finders()

        if _attempt == 1:
            break
        try:
            _fh.close()
        except OSError:
            pass
        _LOA_VERSION_LEASE_FH = None
        _excluded.add(_vid)
        _vid, _vdir, _fh = _select_and_lease(_excluded)
        if not _vid:
            break
        _LOA_VERSION_LEASE_FH = _fh

    _fail_exit("No verified LordOfAgent runtime version is available.")
'''
    )
    cold_b85 = base64.b85encode(zlib.compress(cold_src.encode("utf-8"), 9)).decode("ascii")
    hot_src = (
        '"""Stable stdlib shim for LordOfAgent core CLI (runtime/core/hub.py)."""\n\n'
        "import os\n"
        "import sys\n\n"
        f"_HUB_COLD_B85 = {cold_b85!r}\n"
        "_LOA_VERSION_LEASE_FH = None\n\n"
        + r'''
def _hot_is_statusline_relay(argv):
    i = 0
    n = len(argv)
    pos = []
    while i < n:
        t = argv[i]
        if t in ("--state-dir", "--config-dir", "--chain-cmd", "--chain-timeout"):
            i += 2
            continue
        if t == "--json":
            i += 1
            continue
        if (
            t.startswith("--state-dir=")
            or t.startswith("--config-dir=")
            or t.startswith("--chain-cmd=")
            or t.startswith("--chain-timeout=")
        ):
            i += 1
            continue
        if t.startswith("-"):
            return False
        pos.append(t)
        i += 1
        if len(pos) >= 2:
            break
    return pos == ["usage", "statusline-relay"] or pos == ["statusline-relay"]


def _hot_lstat_ok(path, want_dir):
    try:
        st = os.lstat(path)
    except OSError:
        return False
    if getattr(st, "st_file_attributes", 0) & 0x400:
        return False
    fmt = st.st_mode & 0o170000
    return (fmt == 0o040000) if want_dir else (fmt == 0o100000)


def _hot_valid_vid(vid):
    if not isinstance(vid, str) or not vid or len(vid) > 128:
        return False
    if vid[0] == "." or vid in (".", ".."):
        return False
    for ch in vid:
        if not (ch.isalnum() or ch in "._-"):
            return False
    return True


def _hot_try_statusline_relay(argv):
    global _LOA_VERSION_LEASE_FH
    if getattr(sys, "pycache_prefix", None) is not None:
        sys.pycache_prefix = None
        sys.dont_write_bytecode = True
    core_dir = os.path.dirname(os.path.abspath(__file__))
    rt_root = os.path.dirname(core_dir)
    ptr_path = os.path.join(rt_root, "current.json")
    if not (_hot_lstat_ok(rt_root, True) and _hot_lstat_ok(ptr_path, False)):
        return None
    try:
        import json as _j

        with open(ptr_path, "rb") as _pf:
            ptr = _j.loads(_pf.read().decode("utf-8"))
        vid = ptr.get("version_id") if isinstance(ptr, dict) else None
        if not _hot_valid_vid(vid):
            return None
        rt_real_p = os.path.normcase(os.path.realpath(rt_root)).rstrip("\\/") + os.sep
        vbase = os.path.join(rt_root, "versions")
        vdir = os.path.join(vbase, vid)
        vcore = os.path.join(vdir, "core")
        cpath = os.path.join(vdir, ".committed")
        slr_path = os.path.join(vcore, "_statusline_relay.py")
        if not (
            _hot_lstat_ok(vbase, True)
            and _hot_lstat_ok(vdir, True)
            and _hot_lstat_ok(vcore, True)
            and _hot_lstat_ok(cpath, False)
            and _hot_lstat_ok(slr_path, False)
        ):
            return None
        vdir_real = os.path.realpath(vdir)
        vdir_norm = os.path.normcase(vdir_real)
        if not vdir_norm.startswith(rt_real_p):
            return None
        vdir_prefix = vdir_norm.rstrip("\\/") + os.sep
        if not os.path.normcase(os.path.realpath(slr_path)).startswith(vdir_prefix):
            return None
        fh = open(cpath, "rb")
        try:
            cobj = _j.loads(fh.read().decode("utf-8"))
        except Exception:
            fh.close()
            return None
        if not isinstance(cobj, dict) or cobj.get("version_id") != vid:
            fh.close()
            return None
        _LOA_VERSION_LEASE_FH = fh
        drop = {
            os.path.normcase(os.path.abspath(core_dir)),
            os.path.normcase(os.path.abspath(os.path.join(rt_root, "hooks"))),
        }
        try:
            drop.add(os.path.normcase(os.path.abspath(os.getcwd())))
        except OSError:
            pass
        new_path = [vcore]
        for entry in sys.path:
            if not entry:
                continue
            if os.path.normcase(os.path.abspath(entry)) in drop:
                continue
            new_path.append(entry)
        sys.path[:] = new_path
        sys.modules.pop("_statusline_relay", None)
        import _statusline_relay as _slr

        mfile = getattr(_slr, "__file__", None)
        if not isinstance(mfile, str) or not _hot_lstat_ok(mfile, False):
            return None
        if not os.path.normcase(os.path.realpath(mfile)).startswith(vdir_prefix):
            return None
        return _slr.main(argv)
    except Exception:
        return None


def _load_cold():
    ns = globals()
    if "_main" not in ns:
        import base64
        import zlib

        exec(compile(zlib.decompress(base64.b85decode(_HUB_COLD_B85)), ns.get("__file__", "<hub_shim>"), "exec"), ns)
    return ns


def _find_newest_verified(*args, **kwargs):
    return _load_cold()["_find_newest_verified"](*args, **kwargs)


def _run_cold():
    return _load_cold()["_main"]()


if __name__ == "__main__":
    _argv = sys.argv[1:]
    if _hot_is_statusline_relay(_argv):
        _rc = _hot_try_statusline_relay(_argv)
        if _rc is not None:
            raise SystemExit(_rc)
    raise SystemExit(_run_cold())
'''
    )
    return hot_src.encode("utf-8")


def _build_canonical_shim_bundle() -> tuple[dict[str, bytes], dict[str, bytes]]:
    sb_bytes, shim_boot_pycs, sb_sha, sb_pyc_shas, boot_basename, boot_rel = _build_shim_boot_artifacts()
    shims = {
        "core/hub.py": build_hub_shim(),
        boot_rel: sb_bytes,
        "hooks/claude_hook.py": build_hook_shim(
            "claude",
            shim_boot_sha256=sb_sha,
            shim_boot_pyc_sha256=sb_pyc_shas,
            boot_shim_name=boot_basename,
        ),
        "hooks/codex_hook.py": build_hook_shim(
            "codex",
            shim_boot_sha256=sb_sha,
            shim_boot_pyc_sha256=sb_pyc_shas,
            boot_shim_name=boot_basename,
        ),
        "hooks/agy_hook.py": build_hook_shim(
            "agy",
            shim_boot_sha256=sb_sha,
            shim_boot_pyc_sha256=sb_pyc_shas,
            boot_shim_name=boot_basename,
        ),
    }
    return shims, shim_boot_pycs


def build_canonical_shims() -> dict[str, bytes]:
    """Return mapping of relative shim paths to canonical UTF-8 script bytes."""
    return _build_canonical_shim_bundle()[0]


def _shim_entries(dest_dir: Path, shims: dict[str, bytes]) -> list[dict[str, Any]]:
    entries: list[dict[str, Any]] = []
    for rel_path, raw in shims.items():
        entries.append(
            {
                "rel_path": rel_path,
                "dest": str(dest_dir / Path(rel_path)),
                "size_bytes": len(raw),
                "sha256": hashlib.sha256(raw).hexdigest(),
            }
        )
    return entries


def _compact_utc_ts() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%f") + "Z"


def _make_unique_version_id(
    prefix: str, versions_dir: Path, *, check_disk: bool
) -> str:
    base = f"{prefix}-{_compact_utc_ts()}"
    cand = base
    if check_disk:
        suffix = 2
        while (versions_dir / cand).exists():
            cand = f"{base}-{suffix}"
            suffix += 1
    if not is_valid_version_id(cand):
        raise ValueError(f"Generated invalid version_id: {cand!r}")
    return cand


def _is_v081_or_newer_version(core_version: Any) -> bool:
    """Return True if core_version parses as semver >= 0.8.1 (enforcing 39-file layout)."""
    if not isinstance(core_version, str):
        return False
    parts = core_version.split("-", 1)[0].split(".")
    if len(parts) < 3 or not all(p.isdigit() for p in parts[:3]):
        return False
    return (int(parts[0]), int(parts[1]), int(parts[2])) >= (0, 8, 1)


def verify_version_dir(
    version_dir: Path,
    *,
    expected_version_id: str | None = None,
    require_committed: bool = True,
) -> dict[str, Any] | None:
    """Verify manifest.json and every listed file SHA-256 inside a version directory."""
    try:
        if _is_symlink_or_reparse(version_dir) or not version_dir.is_dir():
            return None
    except OSError:
        return None

    vid = expected_version_id if expected_version_id is not None else version_dir.name
    if not is_valid_version_id(vid):
        return None

    committed_obj: dict[str, Any] | None = None
    if require_committed:
        committed_path = version_dir / COMMITTED_MARKER_FILENAME
        try:
            if _is_symlink_or_reparse(committed_path) or not committed_path.is_file():
                return None
            committed_obj = json.loads(committed_path.read_bytes().decode("utf-8"))
        except (OSError, UnicodeDecodeError, ValueError, RecursionError, TypeError):
            return None
        if not isinstance(committed_obj, dict) or committed_obj.get("version_id") != vid:
            return None

    manifest_path = version_dir / "manifest.json"
    try:
        if _is_symlink_or_reparse(manifest_path) or not manifest_path.is_file():
            return None
        manifest = json.loads(manifest_path.read_bytes().decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError, RecursionError, TypeError):
        return None

    if not isinstance(manifest, dict) or manifest.get("version_id") != vid:
        return None
    seq = manifest.get("deploy_seq")
    deployed_at = manifest.get("deployed_at")
    if type(seq) is not int or seq < 0 or not isinstance(deployed_at, str) or not deployed_at.strip():
        return None
    files = manifest.get("files")
    if not isinstance(files, dict) or not files:
        return None
    man_schema = manifest.get("schema_version")
    man_core_version = manifest.get("core_version")
    if vid.startswith("legacy-v1-") or (type(man_schema) is int and man_schema < 2):
        req_files = LEGACY_REQUIRED_FILES
    elif man_core_version == "0.8.0":
        req_files = (
            _V080_REQUIRED_FILES
            if (
                "core/lordofagent/usage.py" not in files
                or "core/lordofagent/platform/darwin.py" not in files
            )
            else DEPLOY_REQUIRED_FILES
        )
    elif man_core_version in ("0.8.1", "0.8.2"):
        req_files = (
            _V081_V082_REQUIRED_FILES
            if "core/_statusline_relay.py" not in files
            else DEPLOY_REQUIRED_FILES
        )
    elif man_core_version in ("0.8.3", "0.8.4", "0.8.5"):
        req_files = (
            _V083_V085_REQUIRED_FILES
            if (
                "core/lordofagent/accounts.py" not in files
                or "core/lordofagent/cleanup.py" not in files
            )
            else DEPLOY_REQUIRED_FILES
        )
    elif man_core_version in ("0.9.0", "0.9.1"):
        req_files = (
            _V090_V091_REQUIRED_FILES
            if any(nf not in files for nf in _V092_NEW_FILES)
            else DEPLOY_REQUIRED_FILES
        )
    elif man_core_version == CORE_VERSION or _is_v081_or_newer_version(man_core_version):
        req_files = DEPLOY_REQUIRED_FILES
    else:
        req_files = LEGACY_REQUIRED_FILES
    if not all(req in files for req in req_files):
        return None

    vdir_real = os.path.normcase(os.path.realpath(str(version_dir)))
    vdir_prefix = vdir_real.rstrip("\\/") + os.sep
    checked_dirs: set[Path] = set()
    tree_pairs: list[tuple[str, str]] = []

    for rel_path in sorted(files):
        parts = _split_safe_rel_path(rel_path)
        if parts is None:
            return None
        cur_dir = version_dir
        for d_part in parts[:-1]:
            cur_dir = cur_dir / d_part
            if cur_dir not in checked_dirs:
                try:
                    if _is_symlink_or_reparse(cur_dir) or not cur_dir.is_dir():
                        return None
                    d_real = os.path.normcase(os.path.realpath(str(cur_dir)))
                    if not d_real.startswith(vdir_prefix):
                        return None
                except OSError:
                    return None
                checked_dirs.add(cur_dir)
        meta = files[rel_path]
        if isinstance(meta, dict):
            exp_sha = meta.get("sha256")
            exp_size = meta.get("size_bytes")
        elif isinstance(meta, str):
            exp_sha = meta
            exp_size = None
        else:
            return None
        if not isinstance(exp_sha, str) or len(exp_sha) != 64:
            return None

        fpath = version_dir.joinpath(*parts)
        try:
            if _is_symlink_or_reparse(fpath) or not fpath.is_file():
                return None
            f_real = os.path.normcase(os.path.realpath(str(fpath)))
            if not f_real.startswith(vdir_prefix):
                return None
            raw = fpath.read_bytes()
        except OSError:
            return None
        if exp_size is not None and (type(exp_size) is not int or len(raw) != exp_size):
            return None
        actual_sha = hashlib.sha256(raw).hexdigest()
        if actual_sha != exp_sha:
            return None
        tree_pairs.append((rel_path, actual_sha))

    actual_tree = compute_tree_sha256(tree_pairs)
    exp_tree = manifest.get("tree_sha256")
    if not isinstance(exp_tree, str) or len(exp_tree) != 64 or exp_tree != actual_tree:
        return None
    fe_file_meta = files.get("hooks/_fast_entry.py")
    fe_file_sha = (
        fe_file_meta.get("sha256")
        if isinstance(fe_file_meta, dict)
        else fe_file_meta
    )
    exp_fe_meta = manifest.get("fast_entry_sha256")
    if exp_fe_meta is not None and exp_fe_meta != fe_file_sha:
        return None
    man_fe_pyc = manifest.get("fast_entry_pyc_sha256")
    man_fe_pyc_digest = manifest.get("fast_entry_pyc_digest")
    if man_fe_pyc is not None:
        if not isinstance(man_fe_pyc, dict) or not all(
            isinstance(k, str) and isinstance(v, str) and len(v) == 64
            for k, v in man_fe_pyc.items()
        ):
            return None
        exp_pyc_digest = compute_pyc_map_digest(man_fe_pyc)
        if man_fe_pyc_digest is not None and man_fe_pyc_digest != exp_pyc_digest:
            return None
    elif man_fe_pyc_digest is not None:
        return None
    if committed_obj is not None:
        co_tree = committed_obj.get("tree_sha256")
        if co_tree is not None and co_tree != exp_tree:
            return None
        co_fe_sha = committed_obj.get("fast_entry_sha256")
        if co_fe_sha is not None and co_fe_sha != fe_file_sha:
            return None
        co_fe_pyc = committed_obj.get("fast_entry_pyc_sha256")
        if man_fe_pyc is not None:
            if not isinstance(co_fe_pyc, dict) or co_fe_pyc != man_fe_pyc:
                return None
        elif co_fe_pyc is not None:
            return None
        co_fe_pyc_digest = committed_obj.get("fast_entry_pyc_digest")
        if man_fe_pyc_digest is not None and co_fe_pyc_digest != man_fe_pyc_digest:
            return None
    return manifest


def _scan_valid_versions(
    versions_dir: Path,
    *,
    require_committed: bool = True,
) -> list[tuple[tuple[int, str, str], str, Path, dict[str, Any]]]:
    """Return verified version entries sorted descending by (deploy_seq, deployed_at, name)."""
    try:
        if _is_symlink_or_reparse(versions_dir):
            return []
        entries = list(versions_dir.iterdir())
    except OSError:
        return []
    verified: list[tuple[tuple[int, str, str], str, Path, dict[str, Any]]] = []
    for entry in entries:
        name = entry.name
        if name.startswith(".") or not is_valid_version_id(name):
            continue
        manifest = verify_version_dir(entry, require_committed=require_committed)
        if manifest is None:
            continue
        sort_key = (int(manifest["deploy_seq"]), str(manifest["deployed_at"]), name)
        verified.append((sort_key, name, entry, manifest))
    verified.sort(key=lambda item: item[0], reverse=True)
    return verified


def _scan_max_deploy_seq(
    versions_dir: Path,
    *,
    prev_ptr: dict[str, Any] | None = None,
) -> int:
    max_seq = 0
    if isinstance(prev_ptr, dict):
        ptr_seq = prev_ptr.get("deploy_seq")
        if type(ptr_seq) is int and ptr_seq > max_seq:
            max_seq = ptr_seq
    if _is_symlink_or_reparse(versions_dir) or not versions_dir.exists():
        return max_seq
    entries = list(versions_dir.iterdir())
    attempts = 10
    for entry in entries:
        if entry.name.startswith("."):
            continue
        if _is_symlink_or_reparse(entry) or not entry.is_dir():
            continue
        mpath = entry / "manifest.json"
        if _is_symlink_or_reparse(mpath) or not mpath.exists() or not mpath.is_file():
            continue
        raw: bytes | None = None
        for attempt in range(attempts):
            try:
                raw = mpath.read_bytes()
                break
            except FileNotFoundError:
                raw = None
                break
            except OSError as exc:
                if not _state._is_retryable_win_replace(exc) or attempt == attempts - 1:
                    raise
                time.sleep(min(0.05, 0.005 * (2 ** min(attempt, 4))))
        if raw is None:
            continue
        try:
            man = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError, RecursionError, TypeError):
            continue
        if isinstance(man, dict):
            seq = man.get("deploy_seq")
            if type(seq) is int and seq > max_seq:
                max_seq = seq
    return max_seq


def _read_pointer(pointer_path: Path) -> tuple[bool, bytes | None, dict[str, Any] | None]:
    """Read current.json with Windows sharing retries; distinguish missing vs unreadable."""
    attempts = max(1, int(DEPLOY_RETRIES))
    raw: bytes | None = None
    for attempt in range(attempts):
        try:
            if _is_symlink_or_reparse(pointer_path):
                raise ValueError(f"Pointer path must not be a symlink or reparse point: {pointer_path}")
            if not pointer_path.exists():
                return False, None, None
            if not pointer_path.is_file():
                raise ValueError(
                    f"Pointer path exists and is not a regular file: {pointer_path}"
                )
            raw = pointer_path.read_bytes()
            break
        except FileNotFoundError:
            return False, None, None
        except OSError as exc:
            if not _state._is_retryable_win_replace(exc) or attempt == attempts - 1:
                raise
            time.sleep(min(0.05, 0.005 * (2 ** min(attempt, 4))))
    assert raw is not None
    try:
        obj = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError, TypeError):
        return True, raw, None
    if not isinstance(obj, dict):
        return True, raw, None
    return True, raw, obj


def _write_fsync_file(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "wb") as fh:
        fh.write(data)
        fh.flush()
        os.fsync(fh.fileno())


def _rmtree_with_retry(path: Path, retries: int = 5) -> str | None:
    """Remove a directory tree with short Windows sharing retry; return warning string on failure."""
    for attempt in range(max(1, retries)):
        try:
            if path.is_symlink() or path.is_file():
                path.unlink()
            elif path.exists():
                shutil.rmtree(path)
            return None
        except FileNotFoundError:
            return None
        except OSError as exc:
            winerr = getattr(exc, "winerror", None)
            retryable = isinstance(exc, PermissionError) or winerr in (5, 32, 145)
            if not retryable or attempt == retries - 1:
                return f"Failed to remove {path}: {exc}"
            time.sleep(min(0.05, 0.01 * (attempt + 1)))
    return None


def _quarantine_and_delete_dir(vpath: Path, versions_dir: Path) -> tuple[bool, str | None]:
    """Atomically quarantine vpath to .trash-* before deletion; leave untouched if in use."""
    try:
        if _is_symlink_or_reparse(vpath) or vpath.is_file():
            _state.atomic_remove(vpath, retries=3)
            return True, None
        if not vpath.exists():
            return True, None
    except FileNotFoundError:
        return True, None
    except OSError as exc:
        return False, f"deferred_in_use: {vpath.name} ({exc})"

    versions_dir.mkdir(parents=True, exist_ok=True)
    trash_dir = versions_dir / f".trash-{vpath.name}-{uuid.uuid4().hex[:8]}"
    renamed = False
    for attempt in range(2):
        try:
            os.replace(vpath, trash_dir)
            renamed = True
            break
        except FileNotFoundError:
            return True, None
        except OSError as exc:
            winerr = getattr(exc, "winerror", None)
            retryable = isinstance(exc, PermissionError) or winerr in (5, 32, 145)
            if retryable and attempt == 0:
                time.sleep(0.01)
                continue
            return False, f"deferred_in_use: {vpath.name} ({exc})"

    if not renamed:
        return False, f"deferred_in_use: {vpath.name}"
    warn = _rmtree_with_retry(trash_dir, retries=5)
    return True, warn


def _clean_stale_staging(versions_dir: Path) -> list[str]:
    warnings: list[str] = []
    try:
        entries = list(versions_dir.iterdir())
    except OSError:
        return warnings
    for entry in entries:
        if entry.name.startswith((".staging-", ".trash-")):
            warn = _rmtree_with_retry(entry, retries=3)
            if warn:
                warnings.append(warn)
    return warnings


def _has_legacy_flat_files(dest_dir: Path) -> bool:
    candidates = (
        dest_dir / "hooks" / "_fast_entry.py",
        dest_dir / "core" / "lordofagent",
        dest_dir / "core" / "__pycache__",
    )
    for p in candidates:
        try:
            if _is_symlink_or_reparse(p) or p.is_symlink() or p.exists():
                return True
        except OSError:
            return True
    hooks_pycache = dest_dir / "hooks" / "__pycache__"
    try:
        if _is_symlink_or_reparse(hooks_pycache) or hooks_pycache.is_symlink():
            return True
        if hooks_pycache.exists():
            if not hooks_pycache.is_dir():
                return True
            has_boot_pyc = False
            for child in hooks_pycache.iterdir():
                if _is_symlink_or_reparse(child) or child.is_symlink() or not child.is_file():
                    return True
                cname = child.name
                if not is_managed_boot_pyc_name(cname):
                    return True
                has_boot_pyc = True
            if not has_boot_pyc:
                return True
    except OSError:
        return True
    return False


def _stage_and_promote_version(
    *,
    versions_dir: Path,
    version_id: str,
    core_version: str,
    schema_version: int,
    has_runtime_deploy: bool,
    has_version_cmd: bool,
    deploy_seq: int,
    file_records: list[tuple[str, Path, bytes, str]],
    tree_sha256: str,
    deployed_at: str | None = None,
    staging_prefix: str = ".staging-",
) -> Path:
    versions_dir.mkdir(parents=True, exist_ok=True)
    staging_dir = versions_dir / f"{staging_prefix}{os.getpid()}-{uuid.uuid4().hex[:8]}"
    final_dir = versions_dir / version_id
    promoted = False
    try:
        staging_dir.mkdir(parents=True, exist_ok=True)
        fe_raw: bytes | None = None
        fe_sha: str | None = None
        for rel_path, _, raw, exp_sha in file_records:
            parts = _split_safe_rel_path(rel_path)
            if parts is None:
                raise ValueError(f"Unsafe relative path in runtime tree: {rel_path!r}")
            _write_fsync_file(staging_dir.joinpath(*parts), raw)
            if rel_path == "hooks/_fast_entry.py":
                fe_raw = raw
                fe_sha = exp_sha

        fe_pyc_shas: dict[str, str] = {}
        fe_pyc_records: list[tuple[str, bytes, str]] = []
        if fe_raw is not None:
            try:
                fe_pyc_by_key, fe_pyc_shas = _precompile_checked_pyc_map(
                    fe_raw, "_fast_entry.py"
                )
            except (SyntaxError, ValueError):
                if schema_version >= 2:
                    raise
                fe_pyc_by_key, fe_pyc_shas = {}, {}
            for key, pyc_bytes in fe_pyc_by_key.items():
                rel_pyc = f"hooks/__pycache__/_fast_entry.{key}.pyc"
                _write_fsync_file(staging_dir.joinpath(*rel_pyc.split("/")), pyc_bytes)
                fe_pyc_records.append((rel_pyc, pyc_bytes, fe_pyc_shas[key]))

        manifest: dict[str, Any] = {
            "manifest_version": 1,
            "version_id": version_id,
            "core_version": core_version,
            "schema_version": schema_version,
            "has_runtime_deploy": has_runtime_deploy,
            "has_version_cmd": has_version_cmd,
            "deploy_seq": deploy_seq,
            "deployed_at": deployed_at or utc_now_iso(),
            "tree_sha256": tree_sha256,
            "files": {
                rel_path: {"sha256": sha, "size_bytes": len(raw)}
                for rel_path, _, raw, sha in file_records
            },
        }
        if fe_sha is not None:
            manifest["fast_entry_sha256"] = fe_sha
            manifest["fast_entry_pyc_sha256"] = fe_pyc_shas
            manifest["fast_entry_pyc_digest"] = compute_pyc_map_digest(fe_pyc_shas)
        man_bytes = (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
        _write_fsync_file(staging_dir / "manifest.json", man_bytes)

        for rel_path, _, _, exp_sha in file_records:
            staged_file = staging_dir.joinpath(*rel_path.split("/"))
            actual_sha = hashlib.sha256(staged_file.read_bytes()).hexdigest()
            if actual_sha != exp_sha:
                raise RuntimeError(
                    f"Staged SHA-256 verification failed for {rel_path}: "
                    f"expected {exp_sha}, got {actual_sha}"
                )
        for rel_pyc, _, exp_pyc_sha in fe_pyc_records:
            staged_pyc = staging_dir.joinpath(*rel_pyc.split("/"))
            actual_pyc_sha = hashlib.sha256(staged_pyc.read_bytes()).hexdigest()
            if actual_pyc_sha != exp_pyc_sha:
                raise RuntimeError(
                    f"Staged SHA-256 verification failed for {rel_pyc}: "
                    f"expected {exp_pyc_sha}, got {actual_pyc_sha}"
                )
        if verify_version_dir(staging_dir, expected_version_id=version_id, require_committed=False) is None:
            raise RuntimeError(f"Staged manifest verification failed for {version_id}")

        _state.replace_with_retry(staging_dir, final_dir, retries=DEPLOY_RETRIES)
        promoted = True
        if verify_version_dir(final_dir, require_committed=False) is None:
            raise RuntimeError(f"Post-promote SHA-256 verification failed for {final_dir}")
        return final_dir
    except BaseException as exc:
        cleanup_warnings: list[str] = []
        st_warn = _rmtree_with_retry(staging_dir, retries=3)
        if st_warn:
            cleanup_warnings.append(st_warn)
        if promoted:
            ok_q, q_warn = _quarantine_and_delete_dir(final_dir, versions_dir)
            if ok_q:
                if q_warn:
                    cleanup_warnings.append(q_warn)
                raise DeployRuntimeError(
                    f"Post-promote verification failed and version directory was removed: {exc}",
                    rolled_back=True,
                    rollback_errors=[],
                    residual_files=[],
                    files_replaced=0,
                    prune_warnings=cleanup_warnings,
                ) from exc
            rel_ver = f"{VERSIONS_DIRNAME}/{version_id}"
            raise DeployRuntimeError(
                f"Post-promote verification failed and failed to quarantine {rel_ver}: {exc}",
                rolled_back=False,
                rollback_errors=[
                    {
                        "rel_path": rel_ver,
                        "dest": str(final_dir),
                        "error": q_warn or "Failed to quarantine unverified promoted directory",
                    }
                ],
                residual_files=[rel_ver],
                files_replaced=1,
                prune_warnings=cleanup_warnings,
            ) from exc
        raise


def _check_safe_exists(path: Path, rel_label: str, rollback_errors: list[dict[str, str]], residual_files: list[str]) -> bool | None:
    try:
        return path.exists()
    except OSError as exc:
        rollback_errors.append(
            {
                "rel_path": rel_label,
                "dest": str(path),
                "error": f"post-rollback existence check failed: {exc}",
            }
        )
        residual_files.append(rel_label)
        return None


def _restore_file_backup(
    path: Path,
    rel_label: str,
    orig_bytes: bytes | None,
    rollback_errors: list[dict[str, str]],
    residual_files: list[str],
) -> None:
    if orig_bytes is None:
        try:
            _state.atomic_remove(path, retries=DEPLOY_RETRIES)
        except OSError as exc:
            rollback_errors.append({"rel_path": rel_label, "dest": str(path), "error": str(exc)})
        exists = _check_safe_exists(path, rel_label, rollback_errors, residual_files)
        if exists:
            residual_files.append(rel_label)
        return

    orig_sha = hashlib.sha256(orig_bytes).hexdigest()
    try:
        _state.atomic_write_bytes(path, orig_bytes, retries=DEPLOY_RETRIES)
    except OSError as exc:
        rollback_errors.append({"rel_path": rel_label, "dest": str(path), "error": str(exc)})
    try:
        if not path.is_file():
            residual_files.append(rel_label)
        else:
            restored_sha = hashlib.sha256(path.read_bytes()).hexdigest()
            if restored_sha != orig_sha:
                residual_files.append(rel_label)
    except OSError as exc:
        rollback_errors.append(
            {
                "rel_path": rel_label,
                "dest": str(path),
                "error": f"post-rollback verification failed: {exc}",
            }
        )
        residual_files.append(rel_label)


def _cleanup_stale_flat_sentinel(dest_dir: Path) -> str | None:
    """Remove leftover .flat_migration_in_progress sentinel best-effort; return warning on lock."""
    sentinel_path = dest_dir / FLAT_MIGRATION_SENTINEL
    try:
        if not _is_symlink_or_reparse(sentinel_path) and not sentinel_path.exists():
            return None
    except OSError:
        pass
    try:
        _state.atomic_remove(sentinel_path, retries=3)
        return None
    except OSError as exc:
        return f"Failed to remove {FLAT_MIGRATION_SENTINEL}: {exc}"


def _commit_pointer_and_shims(
    *,
    dest_dir: Path,
    pointer_path: Path,
    pointer_payload: dict[str, Any],
    prev_pointer_bytes: bytes | None,
    shims: dict[str, bytes],
    shim_backups: dict[Path, bytes | None],
    cleanup_dirs_on_failure: list[Path],
    commit_version_dirs: Sequence[Path] = (),
    shim_boot_pycs: dict[str, bytes] | None = None,
    is_flat_migration: bool = False,
    write_stats: dict[str, int] | None = None,
) -> int:
    """Atomically write current.json, update shims & checked .pyc caches, then write .committed markers."""
    ptr_bytes = (json.dumps(pointer_payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    target_vid = pointer_payload["version_id"]
    boot_rel = next(
        (rel_p for rel_p in shims if is_managed_boot_shim_rel_path(rel_p)),
        BOOT_SHIM_REL_PATH,
    )
    boot_dfile = Path(boot_rel).name
    shim_order = tuple(shims.keys()) if shims else shim_rel_paths_for(boot_rel)
    if shim_boot_pycs is None:
        sb_raw = shims.get(boot_rel)
        if sb_raw is not None:
            pyc_by_key, _ = _precompile_checked_pyc_map(sb_raw, boot_dfile)
            boot_stem = boot_dfile[:-3] if boot_dfile.endswith(".py") else boot_dfile
            shim_boot_pycs = {
                f"hooks/__pycache__/{boot_stem}.{key}.pyc": raw
                for key, raw in pyc_by_key.items()
            }
        else:
            shim_boot_pycs = {}
    hooks_pycache_dir = dest_dir / "hooks" / "__pycache__"
    had_hooks_pycache = hooks_pycache_dir.exists()
    sentinel_path = dest_dir / FLAT_MIGRATION_SENTINEL
    sentinel_written = False
    pointer_written = False
    replaced_entries: list[tuple[Path, str, bool]] = []
    written_committed: list[Path] = []

    try:
        if is_flat_migration:
            sentinel_bytes = (
                json.dumps(
                    {
                        "migrating_to": target_vid,
                        "started_at": utc_now_iso(),
                    },
                    ensure_ascii=False,
                    indent=2,
                )
                + "\n"
            ).encode("utf-8")
            _state.atomic_write_bytes(sentinel_path, sentinel_bytes, retries=DEPLOY_RETRIES)
            sentinel_written = True

        _state.atomic_write_bytes(pointer_path, ptr_bytes, retries=DEPLOY_RETRIES)
        pointer_written = True
        readback = json.loads(pointer_path.read_bytes().decode("utf-8"))
        if not isinstance(readback, dict) or readback.get("version_id") != target_vid:
            raise RuntimeError("Pointer verification failed after write")

        committed_at = utc_now_iso()
        pre_shim_dirs = [v for v in commit_version_dirs if v.name != target_vid]
        target_dirs = [v for v in commit_version_dirs if v.name == target_vid]

        def _write_committed_marker(vdir: Path) -> None:
            cpath = vdir / COMMITTED_MARKER_FILENAME
            marker_obj: dict[str, Any] = {
                "version_id": vdir.name,
                "committed_at": committed_at,
            }
            man_path = vdir / "manifest.json"
            try:
                if man_path.is_file() and not _is_symlink_or_reparse(man_path):
                    man_obj = json.loads(man_path.read_bytes().decode("utf-8"))
                    if isinstance(man_obj, dict):
                        man_tree = man_obj.get("tree_sha256")
                        if isinstance(man_tree, str) and len(man_tree) == 64:
                            marker_obj["tree_sha256"] = man_tree
                        fe_sha = man_obj.get("fast_entry_sha256")
                        fe_pyc = man_obj.get("fast_entry_pyc_sha256")
                        fe_pyc_digest = man_obj.get("fast_entry_pyc_digest")
                        fe_files = man_obj.get("files")
                        fe_file_entry = (
                            fe_files.get("hooks/_fast_entry.py")
                            if isinstance(fe_files, dict)
                            else None
                        )
                        if not (isinstance(fe_sha, str) and len(fe_sha) == 64):
                            fe_sha = (
                                fe_file_entry.get("sha256")
                                if isinstance(fe_file_entry, dict)
                                else (fe_file_entry if isinstance(fe_file_entry, str) else None)
                            )
                        if isinstance(fe_sha, str) and len(fe_sha) == 64:
                            marker_obj["fast_entry_sha256"] = fe_sha
                        if isinstance(fe_pyc, dict):
                            marker_obj["fast_entry_pyc_sha256"] = fe_pyc
                            if isinstance(fe_pyc_digest, str) and len(fe_pyc_digest) == 64:
                                marker_obj["fast_entry_pyc_digest"] = fe_pyc_digest
                            elif all(isinstance(k, str) and isinstance(v, str) for k, v in fe_pyc.items()):
                                marker_obj["fast_entry_pyc_digest"] = compute_pyc_map_digest(fe_pyc)
                        if isinstance(fe_file_entry, dict):
                            fe_sz = fe_file_entry.get("size_bytes")
                            if type(fe_sz) is int:
                                marker_obj["fast_entry_size"] = fe_sz
            except (OSError, UnicodeDecodeError, ValueError, TypeError):
                pass
            cbytes = (json.dumps(marker_obj, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
            _state.atomic_write_bytes(cpath, cbytes, retries=DEPLOY_RETRIES)
            written_committed.append(cpath)

        for vdir in pre_shim_dirs:
            _write_committed_marker(vdir)

        def _write_verified_target(rel_path: str, canonical: bytes, is_shim: bool) -> None:
            tpath = dest_dir / Path(rel_path)
            if tpath in shim_backups and shim_backups[tpath] == canonical:
                return
            if tpath not in shim_backups:
                try:
                    if not _is_symlink_or_reparse(tpath) and tpath.is_file() and tpath.read_bytes() == canonical:
                        return
                except OSError:
                    pass
            exp_sha = hashlib.sha256(canonical).hexdigest()
            _state.atomic_write_bytes(tpath, canonical, retries=DEPLOY_RETRIES)
            replaced_entries.append((tpath, rel_path, is_shim))
            actual_sha = hashlib.sha256(tpath.read_bytes()).hexdigest()
            if actual_sha != exp_sha:
                raise RuntimeError(
                    f"Post-write SHA-256 verification failed for {tpath}: "
                    f"expected {exp_sha}, got {actual_sha}"
                )

        for rel_path in shim_order:
            _write_verified_target(rel_path, shims[rel_path], True)
            if rel_path == boot_rel:
                for pyc_rel, pyc_bytes in shim_boot_pycs.items():
                    _write_verified_target(pyc_rel, pyc_bytes, False)

        # Single atomic activation point written LAST after pointer and shims succeed
        for vdir in target_dirs:
            _write_committed_marker(vdir)

        if sentinel_written:
            try:
                _state.atomic_remove(sentinel_path, retries=DEPLOY_RETRIES)
            except OSError:
                pass

        shims_count = sum(1 for _, _, is_shim in replaced_entries if is_shim)
        boot_pycs_count = sum(1 for _, _, is_shim in replaced_entries if not is_shim)
        if write_stats is not None:
            write_stats["shims_written"] = shims_count
            write_stats["boot_pycs_written"] = boot_pycs_count
            write_stats["metadata_written"] = 1 + len(written_committed)
        return shims_count
    except BaseException as exc:
        rollback_errors: list[dict[str, str]] = []
        residual_files: list[str] = []
        cleanup_warnings: list[str] = []

        entry_replaced = [
            item
            for item in replaced_entries
            if not (
                is_managed_boot_shim_rel_path(item[1])
                or item[1].startswith("hooks/__pycache__/")
            )
        ]
        boot_replaced = [
            item
            for item in replaced_entries
            if is_managed_boot_shim_rel_path(item[1])
            or item[1].startswith("hooks/__pycache__/")
        ]

        # Step 1: Restore entry shims (hooks and core/hub.py) FIRST, leaving newly
        # written _boot_<sha16>.py and its .pyc files on disk for in-flight readers.
        for rpath, rel_path, _ in reversed(entry_replaced):
            _restore_file_backup(
                rpath,
                rel_path,
                shim_backups.get(rpath),
                rollback_errors,
                residual_files,
            )

        # Step 2: Restore/remove current.json
        if pointer_written:
            _restore_file_backup(
                pointer_path,
                POINTER_FILENAME,
                prev_pointer_bytes,
                rollback_errors,
                residual_files,
            )

        # Step 3: ONLY AFTER entry shims and pointer are restored, remove .committed markers
        # (target first, legacy_vid last) and quarantine uncommitted version dirs.
        if (not pointer_written) or (POINTER_FILENAME not in residual_files):
            for cpath in reversed(written_committed):
                try:
                    _state.atomic_remove(cpath, retries=DEPLOY_RETRIES)
                except OSError as rm_exc:
                    cleanup_warnings.append(f"Failed to remove {cpath}: {rm_exc}")
            versions_dir = dest_dir / VERSIONS_DIRNAME
            for orphan in reversed(cleanup_dirs_on_failure):
                ok_q, q_warn = _quarantine_and_delete_dir(orphan, versions_dir)
                if ok_q:
                    if q_warn:
                        cleanup_warnings.append(q_warn)
                else:
                    rel_orphan = f"{VERSIONS_DIRNAME}/{orphan.name}"
                    rollback_errors.append(
                        {
                            "rel_path": rel_orphan,
                            "dest": str(orphan),
                            "error": q_warn or f"Failed to quarantine uncommitted version {orphan}",
                        }
                    )
                    residual_files.append(rel_orphan)

        # Step 4: Restore/remove newly written _boot_<sha16>.py and its .pyc files.
        for rpath, rel_path, _ in reversed(boot_replaced):
            _restore_file_backup(
                rpath,
                rel_path,
                shim_backups.get(rpath),
                rollback_errors,
                residual_files,
            )
        if not had_hooks_pycache and hooks_pycache_dir.is_dir():
            try:
                if not any(hooks_pycache_dir.iterdir()):
                    hooks_pycache_dir.rmdir()
            except OSError:
                pass

        # Step 5 (VERY LAST): Remove first-time flat migration sentinel after all residuals are cleared.
        if sentinel_written or is_flat_migration:
            _restore_file_backup(
                sentinel_path,
                FLAT_MIGRATION_SENTINEL,
                None,
                rollback_errors,
                residual_files,
            )

        unique_residuals = list(dict.fromkeys(residual_files))
        rolled_back = len(rollback_errors) == 0 and len(unique_residuals) == 0
        files_replaced = len(replaced_entries) + (1 if pointer_written else 0)
        if rolled_back:
            msg = f"Runtime deployment failed and rolled back: {exc}"
        else:
            msg = (
                f"Runtime deployment failed with incomplete rollback "
                f"({len(unique_residuals)} residual file(s)): {exc}"
            )
        raise DeployRuntimeError(
            msg,
            rolled_back=rolled_back,
            rollback_errors=rollback_errors,
            residual_files=unique_residuals,
            files_replaced=files_replaced,
            prune_warnings=cleanup_warnings,
        ) from exc


def _inspect_shim_backups(
    dest_dir: Path,
    shim_rel_paths: Sequence[str] | None = None,
    extra_rel_paths: Sequence[str] = (),
) -> dict[Path, bytes | None]:
    backups: dict[Path, bytes | None] = {}
    attempts = max(1, int(DEPLOY_RETRIES))
    base_rels = tuple(SHIM_REL_PATHS if shim_rel_paths is None else shim_rel_paths)
    for rel_path in base_rels + tuple(extra_rel_paths):
        shim_path = dest_dir / Path(rel_path)
        for attempt in range(attempts):
            try:
                if _is_symlink_or_reparse(shim_path):
                    raise ValueError(
                        f"Destination shim path must not be a symlink or reparse point: {shim_path}"
                    )
                if not shim_path.exists():
                    backups[shim_path] = None
                    break
                if not shim_path.is_file():
                    raise ValueError(
                        f"Destination shim path exists and is not a regular file: {shim_path}"
                    )
                backups[shim_path] = shim_path.read_bytes()
                break
            except FileNotFoundError:
                backups[shim_path] = None
                break
            except OSError as exc:
                if not _state._is_retryable_win_replace(exc) or attempt == attempts - 1:
                    raise
                time.sleep(min(0.05, 0.005 * (2 ** min(attempt, 4))))
    return backups


def _read_and_validate_source_tree(
    source_root: Path,
) -> tuple[list[tuple[str, Path, bytes, str]], dict[str, bytes], str, str, int, bool, bool]:
    """Read, syntax-compile, hash, and strictly parse metadata for all source runtime files."""
    sources = collect_runtime_sources(source_root)
    file_records: list[tuple[str, Path, bytes, str]] = []
    rel_sha: list[tuple[str, str]] = []
    records_by_rel: dict[str, bytes] = {}
    for rel_path, src_path in sources:
        raw = src_path.read_bytes()
        if rel_path.endswith(".py"):
            try:
                compile(raw, rel_path, "exec")
            except (SyntaxError, ValueError) as exc:
                raise ValueError(
                    f"Syntax or encoding validation failed for {rel_path}: {exc}"
                ) from exc
        sha = hashlib.sha256(raw).hexdigest()
        file_records.append((rel_path, src_path, raw, sha))
        rel_sha.append((rel_path, sha))
        records_by_rel[rel_path] = raw
    tree_sha256 = compute_tree_sha256(rel_sha)

    schema_raw = records_by_rel["core/lordofagent/schema.py"]
    cli_raw = records_by_rel["core/lordofagent/cli.py"]
    schema_fname = str(source_root / "core" / "lordofagent" / "schema.py")
    core_version = parse_core_version_bytes(
        schema_raw,
        strict=True,
        filename=schema_fname,
    )
    schema_version = parse_schema_version_bytes(
        schema_raw,
        strict=True,
        filename=schema_fname,
    )
    has_rd = "core/lordofagent/runtime_deploy.py" in records_by_rel
    has_ver = _detect_has_version_cmd_bytes(
        cli_raw,
        filename=str(source_root / "core" / "lordofagent" / "cli.py"),
    )
    return (
        file_records,
        records_by_rel,
        tree_sha256,
        core_version,
        schema_version,
        has_rd,
        has_ver,
    )


def _build_plan_from_source(
    source_root: Path, version_dir: Path
) -> tuple[list[tuple[str, Path, bytes, str]], list[dict[str, Any]], str]:
    sources = collect_runtime_sources(source_root)
    records: list[tuple[str, Path, bytes, str]] = []
    plan: list[dict[str, Any]] = []
    rel_sha: list[tuple[str, str]] = []
    for rel_path, src_path in sources:
        raw = src_path.read_bytes()
        sha = hashlib.sha256(raw).hexdigest()
        records.append((rel_path, src_path, raw, sha))
        rel_sha.append((rel_path, sha))
        plan.append(
            {
                "source": str(src_path),
                "dest": str(version_dir / Path(rel_path)),
                "rel_path": rel_path,
                "size_bytes": len(raw),
                "sha256": sha,
            }
        )
    return records, plan, compute_tree_sha256(rel_sha)


def _compute_retain_set(
    active_vid: str,
    previous_vid: Any,
    valid_entries: list[tuple[tuple[int, str, str], str, Path, dict[str, Any]]],
    *,
    pending_commit_ids: set[str] | None = None,
    pinned_versions: set[str] | None = None,
) -> set[str]:
    valid_names = {name for _, name, _, _ in valid_entries}
    if pending_commit_ids:
        valid_names |= {vid for vid in pending_commit_ids if is_valid_version_id(vid)}
    retain_set: set[str] = {active_vid}
    if is_valid_version_id(previous_vid) and previous_vid in valid_names:
        retain_set.add(previous_vid)
    for _, name, _, _ in valid_entries:
        if len(retain_set) >= KEEP_VERSIONS:
            break
        retain_set.add(name)
    # F0: Always retain versions still used by live running wrappers/tasks
    if pinned_versions:
        for pv in pinned_versions:
            if is_valid_version_id(pv) and pv in valid_names:
                retain_set.add(pv)
    return retain_set


def _compute_boot_shim_history(
    dest_dir: Path,
    active_boot_rel: str,
    prev_ptr: dict[str, Any] | None,
) -> list[str]:
    """Return bounded list (most recent first) of retained older _boot_<sha16>.py paths."""
    candidates: list[str] = []
    if isinstance(prev_ptr, dict):
        prev_cur = prev_ptr.get("boot_shim")
        if (
            isinstance(prev_cur, str)
            and is_managed_boot_shim_rel_path(prev_cur)
            and prev_cur != "hooks/_shim_boot.py"
            and prev_cur != active_boot_rel
        ):
            candidates.append(prev_cur)
        prev_list = prev_ptr.get("previous_boot_shims")
        if isinstance(prev_list, list):
            for item in prev_list:
                if (
                    isinstance(item, str)
                    and is_managed_boot_shim_rel_path(item)
                    and item != "hooks/_shim_boot.py"
                    and item != active_boot_rel
                ):
                    candidates.append(item)
    hooks_dir = dest_dir / "hooks"
    if hooks_dir.is_dir() and not _is_symlink_or_reparse(hooks_dir):
        disk_boots: list[tuple[int, str]] = []
        try:
            for entry in hooks_dir.iterdir():
                if _BOOT_SHIM_NAME_RE.match(entry.name) and not _is_symlink_or_reparse(entry):
                    rel = f"hooks/{entry.name}"
                    if rel != active_boot_rel and entry.is_file():
                        try:
                            st = entry.stat()
                            disk_boots.append((int(st.st_mtime_ns), rel))
                        except OSError:
                            disk_boots.append((0, rel))
        except OSError:
            disk_boots = []
        disk_boots.sort(reverse=True)
        for _, rel in disk_boots:
            if rel not in candidates:
                candidates.append(rel)

    result: list[str] = []
    seen: set[str] = set()
    for rel in candidates:
        if rel in seen or rel == active_boot_rel:
            continue
        p = dest_dir / Path(rel)
        try:
            if _is_symlink_or_reparse(p) or not p.is_file():
                continue
        except OSError:
            continue
        result.append(rel)
        seen.add(rel)
        if len(result) >= KEEP_VERSIONS:
            break
    return result


def _prune_old_boot_shims(
    dest_dir: Path,
    active_boot_rel: str,
    previous_boot_shims: Sequence[str],
) -> list[str]:
    """Prune _boot_*.py older than active + previous KEEP_VERSIONS, plus orphaned .pyc files."""
    warnings: list[str] = []
    hooks_dir = dest_dir / "hooks"
    if not hooks_dir.is_dir() or _is_symlink_or_reparse(hooks_dir):
        return warnings
    retain_rels = {active_boot_rel} | {
        item for item in previous_boot_shims[:KEEP_VERSIONS] if isinstance(item, str)
    }
    try:
        entries = list(hooks_dir.iterdir())
    except OSError as exc:
        return [f"Failed to list hooks dir for bootstrap prune: {exc}"]

    for entry in entries:
        if not _BOOT_SHIM_NAME_RE.match(entry.name):
            continue
        rel = f"hooks/{entry.name}"
        if rel in retain_rels:
            continue
        try:
            if _is_symlink_or_reparse(entry) or not entry.is_file():
                continue
            _state.atomic_remove(entry, retries=3)
        except OSError as exc:
            warnings.append(f"Failed to prune old bootstrap {rel}: {exc}")

    hooks_pycache = hooks_dir / "__pycache__"
    if hooks_pycache.is_dir() and not _is_symlink_or_reparse(hooks_pycache):
        try:
            pyc_entries = list(hooks_pycache.iterdir())
        except OSError as exc:
            warnings.append(f"Failed to list hooks __pycache__ for prune: {exc}")
            return warnings
        for pyc_entry in pyc_entries:
            if not _BOOT_SHIM_PYC_RE.match(pyc_entry.name):
                continue
            stem = pyc_entry.name.split(".", 1)[0]
            rel_py = f"hooks/{stem}.py"
            py_path = hooks_dir / f"{stem}.py"
            if rel_py in retain_rels:
                continue
            try:
                if py_path.exists():
                    continue
                if _is_symlink_or_reparse(pyc_entry) or not pyc_entry.is_file():
                    continue
                _state.atomic_remove(pyc_entry, retries=3)
            except OSError as exc:
                warnings.append(f"Failed to prune orphaned bootstrap pyc {pyc_entry.name}: {exc}")
    return warnings


def _prune_unretained_versions(
    versions_dir: Path,
    retain_set: set[str],
    valid_entries: list[tuple[tuple[int, str, str], str, Path, dict[str, Any]]],
) -> tuple[list[str], list[str]]:
    pruned_versions: list[str] = []
    prune_warnings: list[str] = []
    for _, name, vpath, _ in valid_entries:
        if name in retain_set:
            continue
        ok_del, warn = _quarantine_and_delete_dir(vpath, versions_dir)
        if ok_del:
            pruned_versions.append(name)
        if warn:
            prune_warnings.append(warn)
    return pruned_versions, prune_warnings


def build_dry_run_payload(
    dest_dir: Path,
    *,
    explicit_source: str | Path | None = None,
    runtime_root_override: str | None = None,
) -> dict[str, Any]:
    """Build lexical dry-run deployment plan without touching dest_dir on disk."""
    source_root = resolve_deploy_source_root(
        explicit_source, dest_dir, runtime_root_override=runtime_root_override
    )
    _check_source_dest_disjoint(
        source_root, dest_dir, lexical_dest=True, raw_source=explicit_source
    )
    (
        file_records,
        _,
        tree_sha256,
        core_version,
        _,
        _,
        _,
    ) = _read_and_validate_source_tree(source_root)
    versions_dir = dest_dir / VERSIONS_DIRNAME
    version_id = _make_unique_version_id(core_version, versions_dir, check_disk=False)
    version_dir = versions_dir / version_id
    plan = [
        {
            "source": str(src_path),
            "dest": str(version_dir / Path(rel_path)),
            "rel_path": rel_path,
            "size_bytes": len(raw),
            "sha256": sha,
        }
        for rel_path, src_path, raw, sha in file_records
    ]
    shims = build_canonical_shims()
    boot_rel = next(
        (k for k in shims if is_managed_boot_shim_rel_path(k)),
        BOOT_SHIM_REL_PATH,
    )
    return {
        "ok": True,
        "dry_run": True,
        "apply": False,
        "files_written": 0,
        "layout": "versioned_shim",
        "source_root": str(source_root),
        "dest_dir": str(dest_dir),
        "core_version": core_version,
        "version_id": version_id,
        "version_dir": str(version_dir),
        "pointer_path": str(dest_dir / POINTER_FILENAME),
        "boot_shim": boot_rel,
        "shims": _shim_entries(dest_dir, shims),
        "keep_versions": KEEP_VERSIONS,
        "tree_sha256": tree_sha256,
        "file_count": len(plan),
        "plan": plan,
    }


def _parse_semver_triple(ver: Any) -> tuple[int, int, int] | None:
    if not isinstance(ver, str) or not ver.strip():
        return None
    base = ver.strip().split("-", 1)[0].split("+", 1)[0]
    parts = base.split(".")
    if len(parts) < 3 or not all(p.isdigit() for p in parts[:3]):
        return None
    return (int(parts[0]), int(parts[1]), int(parts[2]))


def _extract_version_id_from_text(text: str | None, dest_dir: Path) -> str | None:
    if not isinstance(text, str) or not text.strip():
        return None
    norm_text = text.replace("\\", "/")
    norm_versions = str((dest_dir / VERSIONS_DIRNAME)).replace("\\", "/").rstrip("/")
    low_text = norm_text.lower()
    low_prefix = norm_versions.lower() + "/"
    idx = low_text.find(low_prefix)
    if idx >= 0:
        rest = norm_text[idx + len(low_prefix) :]
        cand = rest.split("/", 1)[0].strip().strip("\"'")
        if is_valid_version_id(cand):
            return cand
    m = re.search(r"/versions/([A-Za-z0-9][A-Za-z0-9._-]{0,127})/", norm_text)
    if m and is_valid_version_id(m.group(1)):
        return m.group(1)
    return None


def _find_active_task_runtime_versions(
    dest_dir: Path,
    state_dir: str | Path | None = None,
) -> set[str]:
    """Return runtime version IDs still referenced by active tasks or live wrapper PIDs (F0)."""
    from . import proc_win
    from .schema import ACTIVE_TASK_STATUSES, is_note_task_cli

    pinned: set[str] = set()
    try:
        store = _state.StateStore(state_dir)
        if not store.state_path.is_file():
            return pinned
        st = store.load(fail_open=True)
    except Exception:
        return pinned
    tasks = st.get("tasks")
    if not isinstance(tasks, dict):
        return pinned

    for _tid, rec in tasks.items():
        if not isinstance(rec, dict):
            continue
        if is_note_task_cli(rec.get("cli")):
            continue
        status = str(rec.get("status") or "").strip().lower()
        if status not in ACTIVE_TASK_STATUSES:
            continue

        # Check live liveness when a wrapper PID is recorded
        wpid = rec.get("wrapper_pid")
        wstart = rec.get("wrapper_started_at_ms")
        pid_alive = True
        if type(wpid) is int and wpid > 0:
            try:
                lstate, _ams = proc_win.inspect_process_liveness(
                    wpid, wstart if type(wstart) is int else None
                )
                if lstate == proc_win.PROCESS_EXITED:
                    pid_alive = False
                else:
                    cmd = proc_win.get_process_cmdline(wpid)
                    v_cmd = _extract_version_id_from_text(cmd, dest_dir)
                    if v_cmd:
                        pinned.add(v_cmd)
            except Exception:
                pid_alive = True

        # Also inspect launcher_pid on pending start_receipt
        receipt = rec.get("start_receipt")
        if isinstance(receipt, dict) and receipt.get("status") == "pending":
            lpid = receipt.get("launcher_pid")
            if type(lpid) is int and lpid > 0:
                try:
                    lcmd = proc_win.get_process_cmdline(lpid)
                    v_lcmd = _extract_version_id_from_text(lcmd, dest_dir)
                    if v_lcmd:
                        pinned.add(v_lcmd)
                except Exception:
                    pass

        if pid_alive:
            raw_vid = rec.get("runtime_version_id")
            if isinstance(raw_vid, str) and is_valid_version_id(raw_vid.strip()):
                pinned.add(raw_vid.strip())
            raw_exec_path = rec.get("wrapper_script_path")
            v_ep = _extract_version_id_from_text(
                str(raw_exec_path) if raw_exec_path else None, dest_dir
            )
            if v_ep:
                pinned.add(v_ep)

    return pinned


def _find_running_hub_tasks(state_dir: str | Path | None = None) -> list[str]:
    from .schema import ACTIVE_TASK_STATUSES, is_note_task_cli

    try:
        store = _state.StateStore(state_dir)
        if not store.state_path.is_file():
            return []
        st = store.load(fail_open=True)
    except Exception:
        return []
    tasks = st.get("tasks")
    if not isinstance(tasks, dict):
        return []
    running: list[str] = []
    for tid, rec in tasks.items():
        if not isinstance(rec, dict):
            continue
        if is_note_task_cli(rec.get("cli")):
            continue
        if str(rec.get("status") or "").strip().lower() in ACTIVE_TASK_STATUSES:
            running.append(str(tid))
    return sorted(running)


def apply_runtime_deploy(
    dest_dir: Path,
    *,
    explicit_source: str | Path | None = None,
    runtime_root_override: str | None = None,
    no_downgrade: bool = False,
    defer_if_running: bool = False,
    state_dir: str | Path | None = None,
) -> dict[str, Any]:
    """Atomically stage, verify, promote, pointer-switch, shim-install, and prune runtime."""
    _assert_not_live_runtime_in_test_mode(dest_dir)
    shims, shim_boot_pycs = _build_canonical_shim_bundle()
    boot_rel = next(
        (k for k in shims if is_managed_boot_shim_rel_path(k)),
        BOOT_SHIM_REL_PATH,
    )
    boot_basename = Path(boot_rel).stem
    _validate_runtime_dir_boundaries(dest_dir, boot_basename=boot_basename)
    source_root = resolve_deploy_source_root(
        explicit_source, dest_dir, runtime_root_override=runtime_root_override
    )
    _check_source_dest_disjoint(
        source_root, dest_dir, lexical_dest=False, raw_source=explicit_source
    )

    versions_dir = dest_dir / VERSIONS_DIRNAME
    pointer_path = dest_dir / POINTER_FILENAME
    shim_order = tuple(shims.keys())

    with _state.StateLock(dest_dir / DEPLOY_LOCK_FILENAME, timeout=DEPLOY_LOCK_TIMEOUT):
        (
            file_records,
            records_by_rel,
            source_tree_sha256,
            source_core_version,
            source_schema_version,
            source_has_rd,
            source_has_ver,
        ) = _read_and_validate_source_tree(source_root)
        source_fe_raw = records_by_rel.get("hooks/_fast_entry.py")
        source_fe_pyc_shas: dict[str, str] = {}
        if source_fe_raw is not None:
            _, source_fe_pyc_shas = _precompile_checked_pyc_map(
                source_fe_raw, "_fast_entry.py"
            )
        source_fe_pyc_digest = compute_pyc_map_digest(source_fe_pyc_shas)

        prev_ptr_exists, prev_ptr_bytes, prev_ptr = _read_pointer(pointer_path)
        prev_vid: str | None = None
        prev_manifest: dict[str, Any] | None = None
        if isinstance(prev_ptr, dict):
            cand_vid = prev_ptr.get("version_id")
            if is_valid_version_id(cand_vid):
                prev_manifest = verify_version_dir(
                    versions_dir / cand_vid, require_committed=True
                )
                if prev_manifest is not None:
                    prev_vid = cand_vid

        # R1 no-downgrade guard: never replace a newer committed runtime with an older bundled one
        if no_downgrade and isinstance(prev_manifest, dict):
            prev_ver = prev_manifest.get("core_version")
            prev_triple = _parse_semver_triple(prev_ver)
            src_triple = _parse_semver_triple(source_core_version)
            if prev_triple is not None and src_triple is not None and prev_triple > src_triple:
                return {
                    "ok": True,
                    "dry_run": False,
                    "apply": True,
                    "noop": True,
                    "skipped": True,
                    "skipped_downgrade": True,
                    "reason": "newer_runtime_deployed",
                    "dest_dir": str(dest_dir),
                    "version_id": prev_vid,
                    "deployed_core_version": prev_ver,
                    "source_core_version": source_core_version,
                    "files_written": 0,
                    "message": (
                        f"Skipped deploy: deployed runtime ({prev_ver}) is newer than "
                        f"source ({source_core_version})."
                    ),
                }

        # R1 running-task guard: defer deployment when hub tasks are actively running
        if defer_if_running:
            running_tids = _find_running_hub_tasks(state_dir)
            if running_tids:
                return {
                    "ok": True,
                    "dry_run": False,
                    "apply": True,
                    "noop": True,
                    "deferred": True,
                    "reason": "hub_tasks_running",
                    "running_task_ids": running_tids,
                    "active_task_ids": running_tids,
                    "dest_dir": str(dest_dir),
                    "version_id": prev_vid,
                    "deployed_core_version": (
                        prev_manifest.get("core_version") if isinstance(prev_manifest, dict) else None
                    ),
                    "source_core_version": source_core_version,
                    "files_written": 0,
                    "message": (
                        f"Deferred runtime deploy because {len(running_tids)} hub task(s) are running: "
                        f"{', '.join(running_tids)}"
                    ),
                }
        prev_migrated_at = (
            prev_ptr.get("migrated_from_flat_at")
            if isinstance(prev_ptr, dict) and isinstance(prev_ptr.get("migrated_from_flat_at"), str)
            else None
        )
        raw_prev_prev = prev_ptr.get("previous_version") if isinstance(prev_ptr, dict) else None
        safe_prev_prev = raw_prev_prev if is_valid_version_id(raw_prev_prev) else None

        shim_backups = _inspect_shim_backups(
            dest_dir,
            shim_rel_paths=shim_order,
            extra_rel_paths=tuple(shim_boot_pycs.keys()),
        )

        # Idempotent no-op check (must enforce every invariant checked by Hub & hook readers)
        if prev_ptr_exists and isinstance(prev_ptr, dict) and prev_vid is not None:
            active_dir = versions_dir / prev_vid
            active_manifest = prev_manifest
            shims_match = all(
                shim_backups.get(dest_dir / Path(rel_p)) == shims[rel_p]
                for rel_p in shim_order
            )
            if (
                active_manifest is not None
                and active_manifest.get("tree_sha256") == source_tree_sha256
                and prev_ptr.get("version_id") == prev_vid
                and prev_ptr.get("tree_sha256") == source_tree_sha256
                and type(prev_ptr.get("schema_version")) is int
                and prev_ptr.get("schema_version") == int(source_schema_version)
                and type(active_manifest.get("schema_version")) is int
                and active_manifest.get("schema_version") == int(source_schema_version)
                and prev_ptr.get("core_version") == source_core_version
                and active_manifest.get("core_version") == source_core_version
                and prev_ptr.get("boot_shim") == boot_rel
                and isinstance(prev_ptr.get("fast_entry_pyc_digest"), str)
                and prev_ptr.get("fast_entry_pyc_digest") == active_manifest.get("fast_entry_pyc_digest")
                and prev_ptr.get("fast_entry_pyc_digest") == source_fe_pyc_digest
                and active_manifest.get("fast_entry_pyc_sha256") == source_fe_pyc_shas
                and shims_match
            ):
                refreshed_pycs = 0
                hooks_pycache_dir = dest_dir / "hooks" / "__pycache__"
                had_hooks_pycache = hooks_pycache_dir.exists()
                replaced_pycs: list[tuple[Path, str]] = []
                try:
                    for pyc_rel, pyc_bytes in shim_boot_pycs.items():
                        pyc_path = dest_dir / Path(pyc_rel)
                        if shim_backups.get(pyc_path) == pyc_bytes:
                            continue
                        exp_pyc_sha = hashlib.sha256(pyc_bytes).hexdigest()
                        _state.atomic_write_bytes(pyc_path, pyc_bytes, retries=DEPLOY_RETRIES)
                        replaced_pycs.append((pyc_path, pyc_rel))
                        actual_pyc_sha = hashlib.sha256(pyc_path.read_bytes()).hexdigest()
                        if actual_pyc_sha != exp_pyc_sha:
                            raise RuntimeError(
                                f"Post-write SHA-256 verification failed for {pyc_path}: "
                                f"expected {exp_pyc_sha}, got {actual_pyc_sha}"
                            )
                        refreshed_pycs += 1
                except BaseException as exc:
                    rollback_errors: list[dict[str, str]] = []
                    residual_files: list[str] = []
                    for rpath, rrel in reversed(replaced_pycs):
                        _restore_file_backup(
                            rpath,
                            rrel,
                            shim_backups.get(rpath),
                            rollback_errors,
                            residual_files,
                        )
                    if not had_hooks_pycache and hooks_pycache_dir.is_dir():
                        try:
                            if not any(hooks_pycache_dir.iterdir()):
                                hooks_pycache_dir.rmdir()
                        except OSError:
                            pass
                    unique_residuals = list(dict.fromkeys(residual_files))
                    rolled_back = len(rollback_errors) == 0 and len(unique_residuals) == 0
                    raise DeployRuntimeError(
                        (
                            f"Shared bootstrap .pyc cache refresh failed and rolled back: {exc}"
                            if rolled_back
                            else f"Shared bootstrap .pyc cache refresh failed with incomplete rollback ({len(unique_residuals)} residual file(s)): {exc}"
                        ),
                        rolled_back=rolled_back,
                        rollback_errors=rollback_errors,
                        residual_files=unique_residuals,
                        files_replaced=len(replaced_pycs),
                    ) from exc

                prune_warnings = _clean_stale_staging(versions_dir)
                sent_warn_noop = _cleanup_stale_flat_sentinel(dest_dir)
                if sent_warn_noop:
                    prune_warnings.append(sent_warn_noop)
                has_flat_noop = _has_legacy_flat_files(dest_dir)

                valid_entries_noop = _scan_valid_versions(versions_dir)
                live_pinned_noop = _find_active_task_runtime_versions(dest_dir, state_dir=state_dir)
                retain_noop = _compute_retain_set(
                    prev_vid,
                    safe_prev_prev,
                    valid_entries_noop,
                    pinned_versions=live_pinned_noop,
                )
                pruned_noop, prune_warns_noop = _prune_unretained_versions(
                    versions_dir, retain_noop, valid_entries_noop
                )
                prune_warnings.extend(prune_warns_noop)
                noop_prev_boots = _compute_boot_shim_history(dest_dir, boot_rel, prev_ptr)
                prune_warnings.extend(
                    _prune_old_boot_shims(dest_dir, boot_rel, noop_prev_boots)
                )
                plan = [
                    {
                        "source": str(src_path),
                        "dest": str(active_dir / Path(rel_path)),
                        "rel_path": rel_path,
                        "size_bytes": len(raw),
                        "sha256": sha,
                    }
                    for rel_path, src_path, raw, sha in file_records
                ]
                return {
                    "ok": True,
                    "dry_run": False,
                    "apply": True,
                    "changed": False,
                    "reused_version": True,
                    "source_files_written": 0,
                    "metadata_files_written": 0,
                    "shims_written": 0,
                    "pyc_files_written": refreshed_pycs,
                    "files_written": refreshed_pycs,
                    "verified_sha256": True,
                    "layout": "versioned_shim",
                    "source_root": str(source_root),
                    "dest_dir": str(dest_dir),
                    "core_version": active_manifest.get("core_version", source_core_version),
                    "version_id": prev_vid,
                    "version_dir": str(active_dir),
                    "pointer_path": str(pointer_path),
                    "previous_version": safe_prev_prev,
                    "boot_shim": boot_rel,
                    "shims": _shim_entries(dest_dir, shims),
                    "keep_versions": KEEP_VERSIONS,
                    "tree_sha256": source_tree_sha256,
                    "migrated_from_flat": False,
                    "legacy_flat_retained": has_flat_noop,
                    "legacy_flat_deferred_cleanup": has_flat_noop,
                    "migrated_from_flat_at": prev_migrated_at,
                    "pruned_versions": pruned_noop,
                    "prune_warnings": prune_warnings,
                    "file_count": len(plan),
                    "plan": plan,
                }

        existing_committed = _scan_valid_versions(versions_dir, require_committed=True)
        all_shims_canonical = all(
            shim_backups.get(dest_dir / Path(rel_p)) == shims[rel_p]
            for rel_p in shim_order
        )
        has_flat_files_present = (
            (dest_dir / "hooks" / "_fast_entry.py").is_file()
            or (dest_dir / "core" / "lordofagent" / "__init__.py").is_file()
        )
        was_flat_layout = (
            (not prev_ptr_exists)
            and (not existing_committed)
            and (not all_shims_canonical)
            and has_flat_files_present
        )
        recovering_flat_migration = (
            not existing_committed
            and (dest_dir / FLAT_MIGRATION_SENTINEL).is_file()
            and has_flat_files_present
        )
        if prev_vid is None and existing_committed:
            if safe_prev_prev and any(
                name == safe_prev_prev for _, name, _, _ in existing_committed
            ):
                prev_vid = safe_prev_prev
            else:
                prev_vid = existing_committed[0][1]

        created_dirs: list[Path] = []
        legacy_vid: str | None = None
        legacy_seq = 0
        legacy_sources_written = 0
        legacy_meta_written = 0
        legacy_pycs_written = 0
        max_seq = _scan_max_deploy_seq(versions_dir, prev_ptr=prev_ptr)
        version_deployed_at = utc_now_iso()

        try:
            if was_flat_layout:
                flat_files = _collect_existing_flat_files(dest_dir)
                flat_rel_set = {rel for rel, _ in flat_files}
                if all(req in flat_rel_set for req in LEGACY_REQUIRED_FILES):
                    flat_records: list[tuple[str, Path, bytes, str]] = []
                    flat_rel_sha: list[tuple[str, str]] = []
                    flat_by_rel: dict[str, bytes] = {}
                    for rel_path, fpath in flat_files:
                        raw = fpath.read_bytes()
                        sha = hashlib.sha256(raw).hexdigest()
                        flat_records.append((rel_path, fpath, raw, sha))
                        flat_rel_sha.append((rel_path, sha))
                        flat_by_rel[rel_path] = raw
                    flat_tree_sha = compute_tree_sha256(flat_rel_sha)
                    flat_schema_raw = flat_by_rel["core/lordofagent/schema.py"]
                    flat_cli_raw = flat_by_rel["core/lordofagent/cli.py"]
                    flat_core_ver = parse_core_version_bytes(
                        flat_schema_raw,
                        strict=False,
                        default="legacy-v1",
                        filename=str(dest_dir / "core" / "lordofagent" / "schema.py"),
                    )
                    flat_schema_ver = parse_schema_version_bytes(
                        flat_schema_raw,
                        strict=False,
                        default=1,
                        filename=str(dest_dir / "core" / "lordofagent" / "schema.py"),
                    )
                    flat_has_rd = "core/lordofagent/runtime_deploy.py" in flat_by_rel
                    flat_has_ver = _detect_has_version_cmd_bytes(
                        flat_cli_raw,
                        filename=str(dest_dir / "core" / "lordofagent" / "cli.py"),
                    )
                    legacy_vid = _make_unique_version_id(
                        "legacy-v1", versions_dir, check_disk=True
                    )
                    legacy_seq = max_seq + 1
                    legacy_dir = _stage_and_promote_version(
                        versions_dir=versions_dir,
                        version_id=legacy_vid,
                        core_version=flat_core_ver,
                        schema_version=flat_schema_ver,
                        has_runtime_deploy=flat_has_rd,
                        has_version_cmd=flat_has_ver,
                        deploy_seq=legacy_seq,
                        file_records=flat_records,
                        tree_sha256=flat_tree_sha,
                        staging_prefix=".staging-legacy-",
                    )
                    created_dirs.append(legacy_dir)
                    legacy_sources_written = len(flat_records)
                    legacy_meta_written = 1
                    try:
                        leg_man = json.loads((legacy_dir / "manifest.json").read_bytes().decode("utf-8"))
                        leg_pyc_map = leg_man.get("fast_entry_pyc_sha256")
                        if isinstance(leg_pyc_map, dict):
                            legacy_pycs_written = len(leg_pyc_map)
                    except (OSError, UnicodeDecodeError, ValueError, TypeError):
                        pass
                    max_seq = legacy_seq

            version_id = _make_unique_version_id(
                source_core_version, versions_dir, check_disk=True
            )
            deploy_seq = max_seq + 1
            final_dir = _stage_and_promote_version(
                versions_dir=versions_dir,
                version_id=version_id,
                core_version=source_core_version,
                schema_version=source_schema_version,
                has_runtime_deploy=source_has_rd,
                has_version_cmd=source_has_ver,
                deploy_seq=deploy_seq,
                file_records=file_records,
                tree_sha256=source_tree_sha256,
                deployed_at=version_deployed_at,
            )
            created_dirs.append(final_dir)
        except DeployRuntimeError as exc:
            rb_errors = list(exc.rollback_errors)
            res_files = list(exc.residual_files)
            err_warns = list(exc.prune_warnings)
            for cdir in reversed(created_dirs):
                ok_q, q_warn = _quarantine_and_delete_dir(cdir, versions_dir)
                if ok_q:
                    if q_warn:
                        err_warns.append(q_warn)
                else:
                    rel_c = f"{VERSIONS_DIRNAME}/{cdir.name}"
                    rb_errors.append(
                        {
                            "rel_path": rel_c,
                            "dest": str(cdir),
                            "error": q_warn or f"Failed to quarantine staged version {cdir}",
                        }
                    )
                    res_files.append(rel_c)
            err_warns.extend(_clean_stale_staging(versions_dir))
            unique_res = list(dict.fromkeys(res_files))
            rolled_back = exc.rolled_back and len(rb_errors) == 0 and len(unique_res) == 0
            raise DeployRuntimeError(
                str(exc),
                rolled_back=rolled_back,
                rollback_errors=rb_errors,
                residual_files=unique_res,
                files_replaced=exc.files_replaced if not rolled_back else 0,
                prune_warnings=err_warns,
            ) from exc
        except BaseException as exc:
            rb_errors_b: list[dict[str, str]] = []
            res_files_b: list[str] = []
            err_warns_b: list[str] = []
            for cdir in reversed(created_dirs):
                ok_q, q_warn = _quarantine_and_delete_dir(cdir, versions_dir)
                if ok_q:
                    if q_warn:
                        err_warns_b.append(q_warn)
                else:
                    rel_c = f"{VERSIONS_DIRNAME}/{cdir.name}"
                    rb_errors_b.append(
                        {
                            "rel_path": rel_c,
                            "dest": str(cdir),
                            "error": q_warn or f"Failed to quarantine staged version {cdir}",
                        }
                    )
                    res_files_b.append(rel_c)
            err_warns_b.extend(_clean_stale_staging(versions_dir))
            unique_res_b = list(dict.fromkeys(res_files_b))
            rolled_back_b = len(rb_errors_b) == 0 and len(unique_res_b) == 0
            raise DeployRuntimeError(
                f"Runtime staging failed before pointer switch: {exc}",
                rolled_back=rolled_back_b,
                rollback_errors=rb_errors_b,
                residual_files=unique_res_b,
                files_replaced=1 if not rolled_back_b else 0,
                prune_warnings=err_warns_b,
            ) from exc

        # Compute retain set & history before writing current.json
        previous_version = prev_vid if prev_vid is not None else legacy_vid
        pending_commit_ids = {version_id} | ({legacy_vid} if legacy_vid else set())
        valid_entries = _scan_valid_versions(versions_dir)
        live_pinned_versions = _find_active_task_runtime_versions(dest_dir, state_dir=state_dir)
        retain_set = _compute_retain_set(
            version_id,
            previous_version,
            valid_entries,
            pending_commit_ids=pending_commit_ids,
            pinned_versions=live_pinned_versions,
        )

        if isinstance(prev_ptr, dict) and isinstance(prev_ptr.get("history"), list):
            prev_hist_raw = prev_ptr["history"]
        elif existing_committed:
            prev_hist_raw = [name for _, name, _, _ in reversed(existing_committed)]
        elif legacy_vid:
            prev_hist_raw = [legacy_vid]
        else:
            prev_hist_raw = []
        history: list[str] = []
        seen_hist: set[str] = set()
        for item in prev_hist_raw:
            if (
                is_valid_version_id(item)
                and item in retain_set
                and item != version_id
                and item not in seen_hist
            ):
                history.append(item)
                seen_hist.add(item)
        if (
            previous_version
            and is_valid_version_id(previous_version)
            and previous_version in retain_set
            and previous_version != version_id
            and previous_version not in seen_hist
        ):
            history.append(previous_version)
            seen_hist.add(previous_version)
        history.append(version_id)

        has_flat_before = _has_legacy_flat_files(dest_dir)
        if was_flat_layout:
            carried_migrated_at: str | None = utc_now_iso()
        elif has_flat_before:
            carried_migrated_at = prev_migrated_at or utc_now_iso()
        else:
            carried_migrated_at = None

        prev_boot_shims = _compute_boot_shim_history(dest_dir, boot_rel, prev_ptr)
        target_pycs_written = len(source_fe_pyc_shas)
        pointer_payload: dict[str, Any] = {
            "pointer_version": 1,
            "version_id": version_id,
            "core_version": source_core_version,
            "schema_version": int(source_schema_version),
            "tree_sha256": source_tree_sha256,
            "fast_entry_pyc_digest": source_fe_pyc_digest,
            "deploy_seq": deploy_seq,
            "deployed_at": version_deployed_at,
            "switched_at": utc_now_iso(),
            "previous_version": previous_version,
            "boot_shim": boot_rel,
            "previous_boot_shims": prev_boot_shims,
            "history": history,
        }
        if carried_migrated_at is not None:
            pointer_payload["migrated_from_flat_at"] = carried_migrated_at

        commit_stats: dict[str, int] = {}
        shims_written = _commit_pointer_and_shims(
            dest_dir=dest_dir,
            pointer_path=pointer_path,
            pointer_payload=pointer_payload,
            prev_pointer_bytes=prev_ptr_bytes,
            shims=shims,
            shim_backups=shim_backups,
            cleanup_dirs_on_failure=created_dirs,
            commit_version_dirs=created_dirs,
            shim_boot_pycs=shim_boot_pycs,
            is_flat_migration=(was_flat_layout or recovering_flat_migration),
            write_stats=commit_stats,
        )

        # Post-commit cleanup & pruning (never fail an already-committed deploy; never delete flat-v1 files)
        prune_warnings = _clean_stale_staging(versions_dir)
        sent_warn = _cleanup_stale_flat_sentinel(dest_dir)
        if sent_warn:
            prune_warnings.append(sent_warn)
        has_flat_after = _has_legacy_flat_files(dest_dir)

        pruned_versions, prune_warns = _prune_unretained_versions(
            versions_dir, retain_set, valid_entries
        )
        prune_warnings.extend(prune_warns)
        prune_warnings.extend(_prune_old_boot_shims(dest_dir, boot_rel, prev_boot_shims))

        plan = [
            {
                "source": str(src_path),
                "dest": str(final_dir / Path(rel_path)),
                "rel_path": rel_path,
                "size_bytes": len(raw),
                "sha256": sha,
            }
            for rel_path, src_path, raw, sha in file_records
        ]
        source_files_written = len(file_records) + legacy_sources_written
        metadata_files_written = 1 + legacy_meta_written + commit_stats.get("metadata_written", 1 + len(created_dirs))
        pyc_files_written = target_pycs_written + legacy_pycs_written + commit_stats.get("boot_pycs_written", 0)
        files_written = (
            source_files_written
            + metadata_files_written
            + shims_written
            + pyc_files_written
        )
        return {
            "ok": True,
            "dry_run": False,
            "apply": True,
            "changed": True,
            "reused_version": False,
            "source_files_written": source_files_written,
            "metadata_files_written": metadata_files_written,
            "shims_written": shims_written,
            "pyc_files_written": pyc_files_written,
            "files_written": files_written,
            "verified_sha256": True,
            "layout": "versioned_shim",
            "source_root": str(source_root),
            "dest_dir": str(dest_dir),
            "core_version": source_core_version,
            "schema_version": int(source_schema_version),
            "version_id": version_id,
            "version_dir": str(final_dir),
            "pointer_path": str(pointer_path),
            "previous_version": previous_version,
            "boot_shim": boot_rel,
            "shims": _shim_entries(dest_dir, shims),
            "keep_versions": KEEP_VERSIONS,
            "tree_sha256": source_tree_sha256,
            "migrated_from_flat": was_flat_layout,
            "legacy_flat_retained": has_flat_after,
            "legacy_flat_deferred_cleanup": has_flat_after,
            "migrated_from_flat_at": carried_migrated_at,
            "legacy_version_id": legacy_vid,
            "pruned_versions": pruned_versions,
            "prune_warnings": prune_warnings,
            "file_count": len(plan),
            "plan": plan,
        }


def _read_state_schema_version(state_dir: Path | None = None) -> tuple[str, int | str | None]:
    """Read schema_version from state.json strictly read-only without creating state_dir."""
    sdir = _state.resolve_state_dir(state_dir)
    spath = sdir / _state.STATE_FILENAME
    raw: bytes | None = None
    for attempt in range(10):
        try:
            if _is_symlink_or_reparse(spath):
                return ("unreadable", "state.json must not be a symlink or reparse point")
            raw = spath.read_bytes()
            break
        except FileNotFoundError:
            return ("absent", None)
        except OSError as exc:
            if not _state._is_retryable_win_replace(exc) or attempt == 9:
                return ("unreadable", f"{type(exc).__name__}: {exc}")
            time.sleep(min(0.05, 0.005 * (attempt + 1)))
    if raw is None:
        return ("unreadable", "Failed to read state.json")
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError) as exc:
        return ("unreadable", f"{type(exc).__name__}: {exc}")
    if not isinstance(parsed, dict):
        return ("unreadable", "state.json root must be a JSON object")
    ver = parsed.get("schema_version")
    if type(ver) is not int:
        return ("unreadable", f"invalid schema_version: {ver!r}")
    return ("ok", ver)


def rollback_runtime_deploy(
    dest_dir: Path,
    *,
    state_dir: Path | None = None,
) -> dict[str, Any]:
    """Roll back current.json to the newest older verified, schema-compatible runtime version."""
    _assert_not_live_runtime_in_test_mode(dest_dir)
    shims, shim_boot_pycs = _build_canonical_shim_bundle()
    boot_rel = next(
        (k for k in shims if is_managed_boot_shim_rel_path(k)),
        BOOT_SHIM_REL_PATH,
    )
    boot_basename = Path(boot_rel).stem
    _validate_runtime_dir_boundaries(dest_dir, boot_basename=boot_basename)
    resolved_state_dir = _state.resolve_state_dir(state_dir)
    versions_dir = dest_dir / VERSIONS_DIRNAME
    pointer_path = dest_dir / POINTER_FILENAME
    shim_order = tuple(shims.keys())

    with _state.StateLock(dest_dir / DEPLOY_LOCK_FILENAME, timeout=DEPLOY_LOCK_TIMEOUT):
        prev_ptr_exists, prev_ptr_bytes, prev_ptr = _read_pointer(pointer_path)
        current_vid: str | None = None
        raw_history: list[Any] = []
        raw_prev_vid: str | None = None
        prev_migrated_at: str | None = None
        if isinstance(prev_ptr, dict):
            cand = prev_ptr.get("version_id")
            if is_valid_version_id(cand):
                current_vid = cand
            if isinstance(prev_ptr.get("history"), list):
                raw_history = prev_ptr["history"]
            if is_valid_version_id(prev_ptr.get("previous_version")):
                raw_prev_vid = prev_ptr["previous_version"]
            if isinstance(prev_ptr.get("migrated_from_flat_at"), str):
                prev_migrated_at = prev_ptr["migrated_from_flat_at"]

        current_sort_key: tuple[int, str, str] | None = None
        current_schema: int = SCHEMA_VERSION
        if prev_ptr_exists and current_vid is not None:
            current_manifest = verify_version_dir(
                versions_dir / current_vid, require_committed=False
            )
            if current_manifest is not None:
                current_sort_key = (
                    int(current_manifest["deploy_seq"]),
                    str(current_manifest["deployed_at"]),
                    current_vid,
                )
                c_sch = current_manifest.get("schema_version")
                current_schema = (
                    c_sch
                    if type(c_sch) is int
                    else read_source_schema_version(versions_dir / current_vid, default=SCHEMA_VERSION)
                )
            elif (
                isinstance(prev_ptr, dict)
                and type(prev_ptr.get("deploy_seq")) is int
                and prev_ptr["deploy_seq"] >= 0
                and isinstance(prev_ptr.get("deployed_at"), str)
                and prev_ptr["deployed_at"].strip()
            ):
                current_sort_key = (
                    prev_ptr["deploy_seq"],
                    prev_ptr["deployed_at"],
                    current_vid,
                )
                p_sch = prev_ptr.get("schema_version")
                current_schema = p_sch if type(p_sch) is int else SCHEMA_VERSION
            else:
                return {
                    "ok": False,
                    "error": "rollback_current_version_unreadable",
                    "message": (
                        f"Current runtime version {current_vid} is unreadable and current.json "
                        "lacks a valid deploy_seq or deployed_at; refusing rollback."
                    ),
                    "version_id": current_vid,
                    "dest_dir": str(dest_dir),
                }
        else:
            # Missing pointer or corrupt/invalid-version_id pointer: allow recovery to newest committed version
            current_vid = None

        # Build ordered candidate list from previous_version + backwards history
        candidate_ids: list[str] = []
        if raw_prev_vid and raw_prev_vid != current_vid:
            candidate_ids.append(raw_prev_vid)
        hist_str = [h for h in raw_history if is_valid_version_id(h)]
        if current_vid is not None and current_vid in hist_str:
            idx = hist_str.index(current_vid)
            older_slice = hist_str[:idx]
        else:
            older_slice = hist_str
        for h in reversed(older_slice):
            if h != current_vid and h not in candidate_ids:
                candidate_ids.append(h)

        incompatible_skipped: list[dict[str, Any]] = []
        seen_incompatible: set[str] = set()
        state_unreadable_reason: str | None = None
        observed_state_schema: int | None = None

        with contextlib.ExitStack() as state_lock_stack:
            state_lock_checked = False
            state_status = "absent"
            state_val: int | str | None = None

            def _ensure_state_checked_under_lock() -> tuple[str, int | str | None]:
                nonlocal state_lock_checked, state_status, state_val, observed_state_schema
                if not state_lock_checked:
                    state_lock_stack.enter_context(
                        _state.StateLock(
                            resolved_state_dir / _state.LOCK_FILENAME,
                            timeout=DEPLOY_LOCK_TIMEOUT,
                        )
                    )
                    state_status, state_val = _read_state_schema_version(resolved_state_dir)
                    if state_status == "ok" and type(state_val) is int:
                        observed_state_schema = state_val
                    state_lock_checked = True
                return state_status, state_val

            def _is_eligible_candidate(
                cand_id: str,
                man: dict[str, Any],
                sort_key: tuple[int, str, str],
            ) -> tuple[bool, int]:
                nonlocal state_unreadable_reason
                if current_vid is not None:
                    if cand_id == current_vid:
                        return False, 0
                    if current_sort_key is None or sort_key >= current_sort_key:
                        return False, 0
                cand_schema = man.get("schema_version")
                if type(cand_schema) is not int:
                    cand_schema = read_source_schema_version(versions_dir / cand_id, default=1)
                if cand_schema < current_schema or cand_schema < SCHEMA_VERSION:
                    st_status, st_val = _ensure_state_checked_under_lock()
                    if st_status == "unreadable":
                        state_unreadable_reason = str(st_val or "unreadable state.json")
                        return False, cand_schema
                    if st_status == "ok" and type(st_val) is int and st_val > cand_schema:
                        if cand_id not in seen_incompatible:
                            seen_incompatible.add(cand_id)
                            incompatible_skipped.append(
                                {"version_id": cand_id, "schema_version": cand_schema}
                            )
                        return False, cand_schema
                return True, cand_schema

            target_vid: str | None = None
            target_manifest: dict[str, Any] | None = None
            target_schema: int = SCHEMA_VERSION
            for cand in candidate_ids:
                man = verify_version_dir(versions_dir / cand, require_committed=True)
                if man is None:
                    continue
                cand_sort_key = (int(man["deploy_seq"]), str(man["deployed_at"]), cand)
                ok_cand, cand_sch = _is_eligible_candidate(cand, man, cand_sort_key)
                if ok_cand:
                    target_vid = cand
                    target_manifest = man
                    target_schema = cand_sch
                    break

            valid_entries = _scan_valid_versions(versions_dir)
            if target_vid is None:
                for sort_key, name, _, man in valid_entries:
                    ok_cand, cand_sch = _is_eligible_candidate(name, man, sort_key)
                    if ok_cand:
                        target_vid = name
                        target_manifest = man
                        target_schema = cand_sch
                        break

            if target_vid is None or target_manifest is None:
                if state_unreadable_reason is not None:
                    return {
                        "ok": False,
                        "error": "rollback_state_unreadable",
                        "message": (
                            "Cannot roll back to an older schema version because state.json "
                            f"is unreadable: {state_unreadable_reason}"
                        ),
                        "state_error": state_unreadable_reason,
                        "dest_dir": str(dest_dir),
                    }
                if incompatible_skipped:
                    return {
                        "ok": False,
                        "error": "rollback_incompatible_state_schema",
                        "message": (
                            f"Cannot roll back: state.json uses schema_version={observed_state_schema}, "
                            f"which is newer than older candidate(s): "
                            f"{', '.join(item['version_id'] for item in incompatible_skipped)}"
                        ),
                        "state_schema_version": observed_state_schema,
                        "skipped_versions": incompatible_skipped,
                        "dest_dir": str(dest_dir),
                    }
                return {
                    "ok": False,
                    "error": "no_rollback_target",
                    "message": "No older verified runtime version available for rollback",
                    "dest_dir": str(dest_dir),
                }

            target_key = (
                int(target_manifest["deploy_seq"]),
                str(target_manifest["deployed_at"]),
                target_vid,
            )
            new_history: list[str] = []
            seen_new_hist: set[str] = set()
            for sort_key, name, _, _ in sorted(valid_entries, key=lambda item: item[0]):
                if sort_key <= target_key and name != current_vid and name not in seen_new_hist:
                    new_history.append(name)
                    seen_new_hist.add(name)
            if target_vid not in seen_new_hist:
                new_history.append(target_vid)

            next_prev = new_history[-2] if len(new_history) >= 2 else None
            shim_backups = _inspect_shim_backups(
                dest_dir,
                shim_rel_paths=shim_order,
                extra_rel_paths=tuple(shim_boot_pycs.keys()),
            )
            rb_prev_boots = _compute_boot_shim_history(dest_dir, boot_rel, prev_ptr)
            target_pyc_digest = target_manifest.get("fast_entry_pyc_digest")
            if not isinstance(target_pyc_digest, str) and isinstance(
                target_manifest.get("fast_entry_pyc_sha256"), dict
            ):
                target_pyc_digest = compute_pyc_map_digest(
                    target_manifest["fast_entry_pyc_sha256"]
                )
            pointer_payload: dict[str, Any] = {
                "pointer_version": 1,
                "version_id": target_vid,
                "core_version": target_manifest.get("core_version", CORE_VERSION),
                "schema_version": int(target_schema),
                "tree_sha256": target_manifest.get("tree_sha256"),
                "deploy_seq": target_manifest["deploy_seq"],
                "deployed_at": str(target_manifest["deployed_at"]),
                "switched_at": utc_now_iso(),
                "previous_version": next_prev,
                "boot_shim": boot_rel,
                "previous_boot_shims": rb_prev_boots,
                "rolled_back_from": current_vid,
                "history": new_history,
            }
            if isinstance(target_pyc_digest, str) and len(target_pyc_digest) == 64:
                pointer_payload["fast_entry_pyc_digest"] = target_pyc_digest
            if prev_migrated_at and _has_legacy_flat_files(dest_dir):
                pointer_payload["migrated_from_flat_at"] = prev_migrated_at
            shims_written = _commit_pointer_and_shims(
                dest_dir=dest_dir,
                pointer_path=pointer_path,
                pointer_payload=pointer_payload,
                prev_pointer_bytes=prev_ptr_bytes,
                shims=shims,
                shim_backups=shim_backups,
                cleanup_dirs_on_failure=[],
                shim_boot_pycs=shim_boot_pycs,
            )
            _cleanup_stale_flat_sentinel(dest_dir)
            return {
                "ok": True,
                "dry_run": False,
                "apply": False,
                "rollback": True,
                "from_version": current_vid,
                "version_id": target_vid,
                "schema_version": int(target_schema),
                "previous_version": next_prev,
                "boot_shim": boot_rel,
                "verified_sha256": True,
                "shims_written": shims_written,
                "pointer_path": str(pointer_path),
                "version_dir": str(versions_dir / target_vid),
                "dest_dir": str(dest_dir),
            }
