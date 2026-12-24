"""Consolidated integration inventory and safe ownership-based uninstall/cleanup (F2/F4/F6/Phase C/v0.9.3).

Inventories and selectively removes LordOfAgent integrations across current and
previously recorded CLI homes:
- hooks (hooks-install.json + current resolved CLI configs)
- statusline (statusline-install.json per-path records)
- skills (skills-install.json unmodified owned templates)
- runtime (strictly verified manifest files + explicitly generated shims under runtime_dir)
- data (strictly ownership-validated LoA cache/manifest/state/inbox/usage files only;
        explicitly excludes user config files profile.json/roster.json/policy.json/pricing.json
        and config/.backups/, state/roundtables/, tasks/, sibling backups/, and unknown files)
- roundtables (separately previewed, ownership-validated purge for closed state/roundtables/<rt_id>/
               archives; active roundtables and unknown/modified files are preserved)
- config (separately previewed, opt-in removal of user settings profile.json, roster.json,
          policy.json, pricing.json and their timestamped backups under config/.backups/;
          never included in "all" or default selections)

Also callable standalone via a PowerShell command invoking the validated Python >= 3.11
executable and resolved hub.py after the VS Code extension has already been uninstalled.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import struct
import sys
import time
from typing import Any, Callable, Mapping, Sequence

if os.name == "nt":
    import ctypes
else:  # pragma: no cover - POSIX
    ctypes = None  # type: ignore[assignment]

from .config import (
    CONFIG_BACKUPS_DIRNAME,
    CONFIG_LOCK_FILENAME,
    POLICY_FILENAME,
    PRICING_FILENAME,
    PROFILE_FILENAME,
    ROSTER_FILENAME,
    resolve_config_dir,
)
from .execution import format_powershell_hub_command, resolve_python_details
from .hooks_manage import (
    HOOKS_INSTALL_FILENAME,
    _plan_remove_targets,
    remove_hooks,
)
from .policy import (
    PolicyMutationForbiddenError,
    build_cleanup_apply_digests,
    compute_operation_digest,
    normalize_digest_path,
    resolve_caller,
)
from .runtime_deploy import (
    COMMITTED_MARKER_FILENAME,
    DEPLOY_LOCK_FILENAME,
    DEPLOY_REQUIRED_FILES,
    FLAT_MIGRATION_SENTINEL,
    LEGACY_REQUIRED_FILES,
    POINTER_FILENAME,
    VERSIONS_DIRNAME,
    _V080_REQUIRED_FILES,
    _V081_V082_REQUIRED_FILES,
    _V083_V085_REQUIRED_FILES,
    _V090_V091_REQUIRED_FILES,
    _assert_not_live_runtime_in_test_mode,
    _build_canonical_shim_bundle,
    _is_v081_or_newer_version,
    _precompile_checked_pyc_map,
    _split_safe_rel_path,
    build_hook_shim,
    build_hub_shim,
    compute_tree_sha256,
    is_managed_boot_pyc_name,
    is_managed_boot_shim_name,
    is_valid_version_id,
)
from .schema import ACTIVE_TASK_STATUSES, CORE_VERSION, is_note_task_cli
from .skills_install import SKILLS_INSTALL_FILENAME, list_installed_skills, remove_skills
from .state import StateStore, atomic_remove, resolve_runtime_dir, resolve_state_dir
from .usage import (
    AGY_REFRESH_LOCK_FILENAME,
    AGY_REFRESH_STATUS_FILENAME,
    AGY_USAGE_CACHE_FILENAME,
    CLAUDE_STATUSLINE_CACHE_FILENAME,
    CODEX_QUOTA_CACHE_FILENAME,
    LAST_SNAPSHOT_FILENAME,
    LITELLM_PRICING_CACHE_FILENAME,
    QUOTA_HISTORY_FILENAME,
    RATES_SUBDIR,
    STATUSLINE_INSTALL_FILENAME,
    TASK_BACKFILL_FILENAME,
    TASK_BACKFILL_LOCK_FILENAME,
    TASK_USAGE_NEG_CACHE_FILENAME,
    claude_statusline_remove,
    claude_statusline_status,
)

CLEANUP_CATEGORIES: tuple[str, ...] = (
    "hooks",
    "statusline",
    "skills",
    "runtime",
    "data",
    "roundtables",
    "config",
)

# "all" expands the five standard uninstall categories; "roundtables" and "config" stay
# explicitly opt-in and separately previewed so user settings and roundtable archives are
# never deleted implicitly.
_CLEANUP_ALL_CATEGORIES: tuple[str, ...] = (
    "hooks",
    "statusline",
    "skills",
    "runtime",
    "data",
)

_TERMINAL_ROUNDTABLE_STATUSES: frozenset[str] = frozenset({"finished", "stopped"})
_FILE_ATTRIBUTE_REPARSE_POINT = 0x400

_CONFIG_BACKUP_STAMP_RE = re.compile(r"^\d{8}T\d{6}\d{6}Z$")
_USER_CONFIG_FILES: frozenset[str] = frozenset(
    {PROFILE_FILENAME, ROSTER_FILENAME, POLICY_FILENAME, PRICING_FILENAME}
)
_CONFIG_BACKUP_FILES: frozenset[str] = _USER_CONFIG_FILES
_CONFIG_LOCK_FILES: frozenset[str] = frozenset(
    {
        CONFIG_LOCK_FILENAME,
        ".litellm_pricing_refresh.lock",
        ".claude_models_refresh.lock",
        ".codex_models_refresh.lock",
        ".agy_models_refresh.lock",
    }
)
_STATE_LOCK_OR_FLAG_FILES: frozenset[str] = frozenset(
    {"state.lock", "maintenance.lock", "paused.flag"}
)
_HEX16_RE = re.compile(r"^[0-9a-f]{16}$")
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_BOOT_SHIM_HASH_RE = re.compile(r"^_boot_([0-9a-f]{16})\.py$")
_USAGE_CLAUDE_SL_RE = re.compile(r"^claude_statusline(?:_[0-9a-f]{16})?\.json$")
_USAGE_CODEX_QUOTA_RE = re.compile(r"^codex_quota(?:_[0-9a-f]{16})?\.json$")
_USAGE_AGY_USAGE_RE = re.compile(r"^agy_usage(?:_[0-9a-f]{16})?\.json$")
_USAGE_AGY_STATUS_RE = re.compile(r"^agy_refresh_status(?:_[0-9a-f]{16})?\.json$")
_USAGE_AGY_LOCK_RE = re.compile(r"^agy_refresh(?:_[0-9a-f]{16})?\.lock$")
_ROUND_NUM_DIR_RE = re.compile(r"^\d{3}$")
_RT_ID_DIR_RE = re.compile(r"^rt_[0-9a-f]{12}$")
_RT_ANSWER_META_RE = re.compile(r"^([A-Za-z0-9][A-Za-z0-9._-]{0,47}(?:\.att\d+)?)\.meta\.json$")
_RT_EXP_RESULT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:_att\d+)?_result\.md$")

_MAX_SMALL_LOCK_BYTES = 4096
_DARWIN_SYSTEM_ANCESTOR_SYMLINKS: frozenset[str] = frozenset({"/var", "/tmp", "/etc"})


def _norm_key(p: str | Path) -> str:
    return os.path.normcase(os.path.abspath(str(p)))


def _sha256_bytes(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _is_reparse_or_symlink(path: Path) -> bool:
    try:
        if path.is_symlink():
            return True
        st = os.lstat(str(path))
    except OSError:
        return False
    return bool(getattr(st, "st_file_attributes", 0) & _FILE_ATTRIBUTE_REPARSE_POINT)


def _find_reparse_in_path_or_ancestors(path: Path) -> Path | None:
    """Inspect lexical path AND every existing ancestor for symlinks or Windows reparse points."""
    try:
        cur = Path(os.path.abspath(str(path)))
    except OSError:
        return path
    is_root_target = True
    seen: set[str] = set()
    while True:
        key = _norm_key(cur)
        if key in seen:
            break
        seen.add(key)
        skip_darwin_sys = (
            not is_root_target
            and sys.platform == "darwin"
            and str(cur) in _DARWIN_SYSTEM_ANCESTOR_SYMLINKS
        )
        if not skip_darwin_sys and _is_reparse_or_symlink(cur):
            return cur
        if cur.parent == cur:
            break
        cur = cur.parent
        is_root_target = False
    return None


def _has_reparse_between(target: Path, root: Path) -> bool:
    """Return True if target or any parent down to root is a symlink/reparse point."""
    try:
        cur = Path(os.path.abspath(str(target)))
        root_key = _norm_key(root)
    except OSError:
        return True
    while True:
        if _is_reparse_or_symlink(cur):
            return True
        if _norm_key(cur) == root_key or cur.parent == cur:
            break
        cur = cur.parent
    return False


def _validate_cleanup_root(
    path: Path,
    label: str,
    *,
    env: Mapping[str, str],
) -> tuple[bool, str | None]:
    """Reject symlinks/reparse points (root or ancestor), filesystem roots, and user home roots."""
    reparse_hit = _find_reparse_in_path_or_ancestors(path)
    if reparse_hit is not None:
        return (
            False,
            f"Refusing {label} cleanup on symlink/reparse point path or ancestor: "
            f"{reparse_hit} (target={path})",
        )
    try:
        abs_p = Path(os.path.abspath(str(path)))
    except OSError as exc:
        return False, f"Invalid {label} path {path}: {exc}"
    if abs_p.parent == abs_p:
        return False, f"Refusing {label} cleanup on filesystem root: {abs_p}"
    home_candidates: set[str] = set()
    try:
        home_candidates.add(_norm_key(Path.home()))
    except OSError:
        pass
    for k in ("USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP"):
        v = str(env.get(k) or "").strip()
        if v:
            home_candidates.add(_norm_key(v))
    if _norm_key(abs_p) in home_candidates:
        return False, f"Refusing {label} cleanup on shared/home root directory: {abs_p}"
    return True, None


def _read_regular_bytes(path: Path) -> tuple[bytes | None, str | None]:
    """Read a regular non-reparse file and return (bytes, sha256) or (None, None)."""
    if _is_reparse_or_symlink(path) or not path.is_file():
        return None, None
    try:
        raw = path.read_bytes()
    except OSError:
        return None, None
    return raw, _sha256_bytes(raw)


def _read_regular_json(path: Path) -> tuple[Any, bytes | None, str | None]:
    """Read and parse a regular non-reparse JSON file; return (obj, raw, sha256)."""
    raw, sha = _read_regular_bytes(path)
    if raw is None or sha is None:
        return None, None, None
    try:
        text = raw.decode("utf-8-sig")
        obj = json.loads(text)
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError):
        return None, raw, sha
    return obj, raw, sha


def _is_small_lock_file(path: Path) -> tuple[bool, str | None]:
    raw, sha = _read_regular_bytes(path)
    if raw is None or sha is None:
        return False, None
    if len(raw) > _MAX_SMALL_LOCK_BYTES:
        return False, None
    return True, sha


def _is_valid_loa_runtime_dir(rt_dir: Path) -> bool:
    """Require valid current.json (pointer_version == 1) and versions/ before runtime cleanup."""
    if _find_reparse_in_path_or_ancestors(rt_dir) is not None or not rt_dir.is_dir():
        return False
    cur_json = rt_dir / POINTER_FILENAME
    versions_dir = rt_dir / VERSIONS_DIRNAME
    if (
        _is_reparse_or_symlink(cur_json)
        or not cur_json.is_file()
        or _is_reparse_or_symlink(versions_dir)
        or not versions_dir.is_dir()
    ):
        return False
    obj, _, _ = _read_regular_json(cur_json)
    return isinstance(obj, dict) and obj.get("pointer_version") == 1


def _file_size_bytes(path: Path) -> int:
    if _is_reparse_or_symlink(path) or not path.is_file():
        return 0
    try:
        return int(path.stat().st_size)
    except OSError:
        return 0


def _required_files_for_manifest(vid: str, manifest: Mapping[str, Any]) -> tuple[str, ...]:
    files = manifest.get("files") if isinstance(manifest.get("files"), Mapping) else {}
    man_schema = manifest.get("schema_version")
    man_core_version = manifest.get("core_version")
    if vid.startswith("legacy-v1-") or (type(man_schema) is int and man_schema < 2):
        return LEGACY_REQUIRED_FILES
    if man_core_version == "0.8.0":
        return (
            _V080_REQUIRED_FILES
            if (
                "core/lordofagent/usage.py" not in files
                or "core/lordofagent/platform/darwin.py" not in files
            )
            else DEPLOY_REQUIRED_FILES
        )
    if man_core_version in ("0.8.1", "0.8.2"):
        return (
            _V081_V082_REQUIRED_FILES
            if "core/_statusline_relay.py" not in files
            else DEPLOY_REQUIRED_FILES
        )
    if man_core_version in ("0.8.3", "0.8.4", "0.8.5"):
        return (
            _V083_V085_REQUIRED_FILES
            if (
                "core/lordofagent/accounts.py" not in files
                or "core/lordofagent/cleanup.py" not in files
            )
            else DEPLOY_REQUIRED_FILES
        )
    if man_core_version in ("0.9.0", "0.9.1"):
        return (
            _V090_V091_REQUIRED_FILES
            if any(nf not in files for nf in (
                "core/lordofagent/conversation.py",
                "core/lordofagent/isolation.py",
                "core/lordofagent/roundtable.py",
                "core/lordofagent/roundtable_format.py",
            ))
            else DEPLOY_REQUIRED_FILES
        )
    if man_core_version == CORE_VERSION or _is_v081_or_newer_version(man_core_version):
        return DEPLOY_REQUIRED_FILES
    return LEGACY_REQUIRED_FILES


def _is_verified_pyc_for_source(pyc_bytes: bytes, source_bytes: bytes) -> bool:
    """Verify PEP 552 .pyc header matches verified source_bytes (hash-based or timestamp/size)."""
    if len(pyc_bytes) < 16:
        return False
    # bytes 0..4 magic, bytes 4..8 bitfield, bytes 8..16 hash OR (mtime, size)
    flags = struct.unpack("<I", pyc_bytes[4:8])[0]
    if flags & 0x01:
        # Hash-based .pyc (independent of Python minor version)
        expected_hash = importlib.util.source_hash(source_bytes)
        return pyc_bytes[8:16] == expected_hash
    if flags == 0:
        # Timestamp-based .pyc: verify 32-bit source size matches exactly
        src_size = struct.unpack("<I", pyc_bytes[12:16])[0]
        return src_size == (len(source_bytes) & 0xFFFFFFFF)
    return False


def _validate_version_manifest_header(
    vdir: Path,
    *,
    referenced_versions: set[str],
) -> tuple[dict[str, Any] | None, str | None, str | None]:
    """Validate version manifest.json & .committed integrity without failing on a single modified child.

    Returns (manifest_dict, manifest_sha256, committed_sha256) or (None, None, None).
    """
    vid = vdir.name
    if not is_valid_version_id(vid) or _is_reparse_or_symlink(vdir) or not vdir.is_dir():
        return None, None, None

    mpath = vdir / "manifest.json"
    manifest, _, man_sha = _read_regular_json(mpath)
    if not isinstance(manifest, dict) or man_sha is None:
        return None, None, None
    if manifest.get("version_id") != vid:
        return None, None, None
    seq = manifest.get("deploy_seq")
    deployed_at = manifest.get("deployed_at")
    if type(seq) is not int or seq < 0 or not isinstance(deployed_at, str) or not deployed_at.strip():
        return None, None, None
    files = manifest.get("files")
    if not isinstance(files, dict) or not files:
        return None, None, None

    req_files = _required_files_for_manifest(vid, manifest)
    if not all(req in files for req in req_files):
        return None, None, None

    # Verify manifest.json is internally consistent: tree_sha256 must match manifest["files"]
    tree_pairs: list[tuple[str, str]] = []
    for rel_path in sorted(files):
        if _split_safe_rel_path(rel_path) is None:
            return None, None, None
        meta = files[rel_path]
        exp_sha = meta.get("sha256") if isinstance(meta, dict) else meta
        if not isinstance(exp_sha, str) or not _HEX64_RE.match(exp_sha):
            return None, None, None
        tree_pairs.append((rel_path, exp_sha))
    exp_tree = manifest.get("tree_sha256")
    if not isinstance(exp_tree, str) or exp_tree != compute_tree_sha256(tree_pairs):
        return None, None, None

    # Require either valid .committed marker OR explicit reference from verified current.json
    cpath = vdir / COMMITTED_MARKER_FILENAME
    committed_sha: str | None = None
    if cpath.exists():
        cobj, _, c_sha = _read_regular_json(cpath)
        if not isinstance(cobj, dict) or c_sha is None or cobj.get("version_id") != vid:
            return None, None, None
        co_tree = cobj.get("tree_sha256")
        if co_tree is not None and co_tree != exp_tree:
            return None, None, None
        committed_sha = c_sha
    elif vid not in referenced_versions:
        return None, None, None

    return manifest, man_sha, committed_sha


def _collect_owned_runtime_files(
    rt_dir: Path,
) -> tuple[list[tuple[Path, str]], list[Path], list[Path]]:
    """Enumerate strictly owned files under a verified LoA runtime_dir.

    Returns (owned_files_with_sha256, unowned_or_modified_paths, candidate_owned_dirs).
    Only files backed by verified version manifests or explicitly generated LoA shims are owned.
    """
    owned_map: dict[str, tuple[Path, str]] = {}
    unowned_map: dict[str, Path] = {}
    owned_dirs_map: dict[str, Path] = {}

    def _add_owned(p: Path, sha: str) -> None:
        owned_map[_norm_key(p)] = (p, sha)

    def _add_unowned(p: Path) -> None:
        k = _norm_key(p)
        if k not in owned_map:
            unowned_map[k] = p

    def _add_owned_dir(d: Path) -> None:
        owned_dirs_map[_norm_key(d)] = d

    if not _is_valid_loa_runtime_dir(rt_dir):
        return [], [], []

    # 1. Verified pointer & top-level runtime lock/marker files
    ptr_path = rt_dir / POINTER_FILENAME
    ptr_obj, _, ptr_sha = _read_regular_json(ptr_path)
    if not isinstance(ptr_obj, dict) or ptr_sha is None or ptr_obj.get("pointer_version") != 1:
        return [], [], []
    _add_owned(ptr_path, ptr_sha)

    referenced_versions: set[str] = set()
    for vk in ("version_id", "previous_version"):
        vv = ptr_obj.get(vk)
        if isinstance(vv, str) and is_valid_version_id(vv):
            referenced_versions.add(vv)
    if isinstance(ptr_obj.get("history"), list):
        for vv in ptr_obj["history"]:
            if isinstance(vv, str) and is_valid_version_id(vv):
                referenced_versions.add(vv)

    deploy_lock = rt_dir / DEPLOY_LOCK_FILENAME
    if deploy_lock.exists():
        ok_lk, lk_sha = _is_small_lock_file(deploy_lock)
        if ok_lk and lk_sha is not None:
            _add_owned(deploy_lock, lk_sha)

    flat_sent = rt_dir / FLAT_MIGRATION_SENTINEL
    if flat_sent.exists():
        ok_fs, fs_sha = _is_small_lock_file(flat_sent)
        if ok_fs and fs_sha is not None:
            _add_owned(flat_sent, fs_sha)

    root_manifest = rt_dir / "manifest.json"
    if root_manifest.exists():
        rm_obj, _, rm_sha = _read_regular_json(root_manifest)
        if (
            isinstance(rm_obj, dict)
            and rm_sha is not None
            and isinstance(rm_obj.get("files"), dict)
            and isinstance(rm_obj.get("tree_sha256"), str)
        ):
            _add_owned(root_manifest, rm_sha)

    # 2. Explicitly generated shims at runtime root (core/hub.py, hooks/_boot_*.py, hooks/*_hook.py, pycs)
    canonical_shims, canonical_pycs = _build_canonical_shim_bundle()
    canonical_hub_bytes = build_hub_shim()

    core_dir = rt_dir / "core"
    if core_dir.is_dir() and not _is_reparse_or_symlink(core_dir):
        _add_owned_dir(core_dir)
        hub_shim = core_dir / "hub.py"
        hub_raw, hub_sha = _read_regular_bytes(hub_shim)
        if hub_raw is not None and hub_sha is not None and hub_raw == canonical_hub_bytes:
            _add_owned(hub_shim, hub_sha)
            # Also allow verified Python bytecode for core/hub.py if present
            core_pc = core_dir / "__pycache__"
            if core_pc.is_dir() and not _is_reparse_or_symlink(core_pc):
                _add_owned_dir(core_pc)
                for pchild in sorted(core_pc.iterdir(), key=lambda p: p.name.lower()):
                    if pchild.name.startswith("hub.") and pchild.name.endswith(".pyc"):
                        pc_raw, pc_sha = _read_regular_bytes(pchild)
                        if (
                            pc_raw is not None
                            and pc_sha is not None
                            and _is_verified_pyc_for_source(pc_raw, hub_raw)
                        ):
                            _add_owned(pchild, pc_sha)

    hooks_dir = rt_dir / "hooks"
    verified_boots: dict[str, bytes] = {}  # stem -> raw bytes
    if hooks_dir.is_dir() and not _is_reparse_or_symlink(hooks_dir):
        _add_owned_dir(hooks_dir)
        # First pass: verify content-addressed boot shims hooks/_boot_<sha16>.py
        for child in sorted(hooks_dir.iterdir(), key=lambda p: p.name.lower()):
            if not child.is_file() or _is_reparse_or_symlink(child):
                continue
            name = child.name
            raw, sha = _read_regular_bytes(child)
            if raw is None or sha is None:
                continue
            rel = f"hooks/{name}"
            if rel in canonical_shims and raw == canonical_shims[rel]:
                _add_owned(child, sha)
                if is_managed_boot_shim_name(name):
                    verified_boots[child.stem] = raw
                continue
            m_boot = _BOOT_SHIM_HASH_RE.match(name)
            if m_boot and sha[:16] == m_boot.group(1) and b"current.json" in raw and b"_fast_entry" in raw:
                _add_owned(child, sha)
                verified_boots[child.stem] = raw

        # Build allowed hook shim byte sets from canonical bundle + any verified on-disk boot shim
        allowed_hook_bytes: dict[str, set[bytes]] = {
            cli: {canonical_shims[f"hooks/{cli}_hook.py"]}
            for cli in ("claude", "codex", "agy")
        }
        for boot_stem, boot_raw in verified_boots.items():
            b_sha = _sha256_bytes(boot_raw)
            try:
                _, b_pyc_shas = _precompile_checked_pyc_map(boot_raw, f"{boot_stem}.py")
            except Exception:
                b_pyc_shas = {}
            for cli in ("claude", "codex", "agy"):
                try:
                    allowed_hook_bytes[cli].add(
                        build_hook_shim(
                            cli,
                            shim_boot_sha256=b_sha,
                            shim_boot_pyc_sha256=b_pyc_shas,
                            boot_shim_name=boot_stem,
                        )
                    )
                except Exception:
                    pass

        for cli in ("claude", "codex", "agy"):
            h_path = hooks_dir / f"{cli}_hook.py"
            h_raw, h_sha = _read_regular_bytes(h_path)
            if h_raw is not None and h_sha is not None and h_raw in allowed_hook_bytes[cli]:
                _add_owned(h_path, h_sha)

        hooks_pc = hooks_dir / "__pycache__"
        if hooks_pc.is_dir() and not _is_reparse_or_symlink(hooks_pc):
            _add_owned_dir(hooks_pc)
            for pchild in sorted(hooks_pc.iterdir(), key=lambda p: p.name.lower()):
                if not pchild.is_file() or _is_reparse_or_symlink(pchild):
                    continue
                if not is_managed_boot_pyc_name(pchild.name):
                    continue
                pc_raw, pc_sha = _read_regular_bytes(pchild)
                if pc_raw is None or pc_sha is None:
                    continue
                rel_pc = f"hooks/__pycache__/{pchild.name}"
                if rel_pc in canonical_pycs and pc_raw == canonical_pycs[rel_pc]:
                    _add_owned(pchild, pc_sha)
                    continue
                stem = pchild.name.split(".", 1)[0]
                if stem in verified_boots and _is_verified_pyc_for_source(pc_raw, verified_boots[stem]):
                    _add_owned(pchild, pc_sha)

    # 3. Verified version directories under versions/<vid>/
    versions_dir = rt_dir / VERSIONS_DIRNAME
    if versions_dir.is_dir() and not _is_reparse_or_symlink(versions_dir):
        _add_owned_dir(versions_dir)
        for vdir in sorted(versions_dir.iterdir(), key=lambda p: p.name.lower()):
            if _is_reparse_or_symlink(vdir) or not vdir.is_dir():
                _add_unowned(vdir)
                continue
            manifest, man_sha, committed_sha = _validate_version_manifest_header(
                vdir, referenced_versions=referenced_versions
            )
            if manifest is None or man_sha is None:
                # Entire unverified version dir is preserved (report it / its files)
                _add_unowned(vdir)
                continue

            _add_owned_dir(vdir)
            _add_owned(vdir / "manifest.json", man_sha)
            if committed_sha is not None:
                _add_owned(vdir / COMMITTED_MARKER_FILENAME, committed_sha)

            files_map: dict[str, Any] = manifest["files"]
            verified_py_sources: dict[tuple[str, str], bytes] = {}  # (norm_parent_dir, stem) -> bytes
            verified_py_dirs: dict[str, Path] = {}
            for rel_path in sorted(files_map):
                parts = _split_safe_rel_path(rel_path)
                if parts is None:
                    continue
                meta = files_map[rel_path]
                exp_sha = meta.get("sha256") if isinstance(meta, dict) else meta
                exp_size = meta.get("size_bytes") if isinstance(meta, dict) else None
                cur_d = vdir
                dir_reparse = False
                for d_part in parts[:-1]:
                    cur_d = cur_d / d_part
                    if _is_reparse_or_symlink(cur_d) or not cur_d.is_dir():
                        dir_reparse = True
                        break
                    _add_owned_dir(cur_d)
                if dir_reparse:
                    continue
                fpath = vdir.joinpath(*parts)
                raw, actual_sha = _read_regular_bytes(fpath)
                if raw is None or actual_sha is None:
                    continue
                if exp_size is not None and (type(exp_size) is not int or len(raw) != exp_size):
                    _add_unowned(fpath)
                    continue
                if actual_sha != exp_sha:
                    # Modified file: preserve and report!
                    _add_unowned(fpath)
                    continue
                _add_owned(fpath, actual_sha)
                if fpath.suffix.lower() == ".py":
                    dkey = _norm_key(fpath.parent)
                    verified_py_sources[(dkey, fpath.stem)] = raw
                    verified_py_dirs.setdefault(dkey, fpath.parent)

            # Verified precompiled fast_entry .pyc entries recorded in manifest
            man_fe_pyc = manifest.get("fast_entry_pyc_sha256")
            if isinstance(man_fe_pyc, dict):
                v_hooks_pc = vdir / "hooks" / "__pycache__"
                if v_hooks_pc.is_dir() and not _is_reparse_or_symlink(v_hooks_pc):
                    _add_owned_dir(v_hooks_pc)
                    for pyc_key, exp_pyc_sha in man_fe_pyc.items():
                        if not isinstance(pyc_key, str) or not isinstance(exp_pyc_sha, str):
                            continue
                        pyc_p = v_hooks_pc / f"_fast_entry.{pyc_key}.pyc"
                        _, act_pyc_sha = _read_regular_bytes(pyc_p)
                        if act_pyc_sha is not None and act_pyc_sha == exp_pyc_sha:
                            _add_owned(pyc_p, act_pyc_sha)

            # Standard Python-generated __pycache__/*.pyc ONLY for verified manifest .py sources
            for dir_key, parent_dir in verified_py_dirs.items():
                pc_dir = parent_dir / "__pycache__"
                if not pc_dir.is_dir() or _is_reparse_or_symlink(pc_dir):
                    continue
                _add_owned_dir(pc_dir)
                for pchild in sorted(pc_dir.iterdir(), key=lambda p: p.name.lower()):
                    if not pchild.is_file() or _is_reparse_or_symlink(pchild):
                        continue
                    if not pchild.name.endswith(".pyc") or "." not in pchild.name[:-4]:
                        continue
                    stem = pchild.name.split(".", 1)[0]
                    src_raw = verified_py_sources.get((dir_key, stem))
                    if src_raw is None:
                        continue
                    pc_raw, pc_sha = _read_regular_bytes(pchild)
                    if (
                        pc_raw is not None
                        and pc_sha is not None
                        and _is_verified_pyc_for_source(pc_raw, src_raw)
                    ):
                        _add_owned(pchild, pc_sha)

    # 4. Walk entire rt_dir (without following links) to record EVERY unknown/modified descendant
    unowned_vdir_prefixes = [
        _norm_key(u) + os.sep for u in unowned_map.values() if u.is_dir() and not _is_reparse_or_symlink(u)
    ]

    def _walk_unknowns(cur_dir: Path) -> None:
        try:
            entries = sorted(cur_dir.iterdir(), key=lambda p: p.name.lower())
        except OSError:
            return
        for child in entries:
            ck = _norm_key(child)
            if any(ck.startswith(pref) for pref in unowned_vdir_prefixes):
                continue
            if _is_reparse_or_symlink(child):
                _add_unowned(child)
                continue
            if child.is_dir():
                if ck in unowned_map:
                    continue
                if ck not in owned_dirs_map:
                    _add_unowned(child)
                    continue
                _walk_unknowns(child)
            else:
                if ck not in owned_map:
                    _add_unowned(child)

    _walk_unknowns(rt_dir)

    owned_list = sorted(owned_map.values(), key=lambda item: _norm_key(item[0]))
    unowned_list = sorted(unowned_map.values(), key=_norm_key)
    owned_dirs_list = sorted(
        owned_dirs_map.values(), key=lambda p: len(p.parts), reverse=True
    )
    return owned_list, unowned_list, owned_dirs_list


def _is_valid_config_json(fname: str, obj: Any) -> bool:
    if not isinstance(obj, dict):
        return False
    if fname == PROFILE_FILENAME:
        return bool(
            obj.get("schemaVersion") is not None
            or any(
                k in obj
                for k in (
                    "capture",
                    "paths",
                    "privacy",
                    "retention",
                    "pricing",
                    "handover",
                    "agyIsolation",
                    "execution",
                    "roles",
                )
            )
        )
    if fname == ROSTER_FILENAME:
        return bool(
            obj.get("schemaVersion") is not None
            or "targets" in obj
            or "defaults" in obj
            or "entries" in obj
        )
    if fname == POLICY_FILENAME:
        return bool(
            obj.get("schemaVersion") is not None
            or "rules" in obj
            or "default" in obj
        )
    if fname == PRICING_FILENAME:
        return bool(
            obj.get("schemaVersion") is not None
            or "providers" in obj
            or "currency" in obj
            or "relativeWeights" in obj
        )
    if fname == LITELLM_PRICING_CACHE_FILENAME:
        return bool(
            obj.get("schemaVersion") is not None
            or "providers" in obj
            or "fetched_at" in obj
            or "negative_cache" in obj
        )
    if fname in ("claude_models_cache.json", "codex_public_models_cache.json"):
        return bool(
            obj.get("schemaVersion") == 1
            and obj.get("source") == "LiteLLM"
            and isinstance(obj.get("models"), list)
        )
    if fname == HOOKS_INSTALL_FILENAME:
        return bool(
            "targets" in obj
            or "schema_version" in obj
            or "schemaVersion" in obj
        )
    if fname == STATUSLINE_INSTALL_FILENAME:
        return bool(
            "records" in obj
            or "resolved_settings_path" in obj
            or "schema_version" in obj
            or "schemaVersion" in obj
        )
    if fname == SKILLS_INSTALL_FILENAME:
        return bool(
            "skills" in obj
            or "installed" in obj
            or "schema_version" in obj
            or "schemaVersion" in obj
        )
    return False


def _is_valid_state_json_file(fname: str, obj: Any) -> bool:
    if not isinstance(obj, dict):
        return False
    if fname == "state.json":
        return bool(
            obj.get("schema_version") in (1, 2)
            and any(k in obj for k in ("sessions", "terminals", "tasks", "cards"))
        )
    if fname == "staged_active.json":
        return bool(
            any(k in obj for k in ("schema_version", "batches", "active", "updated_at", "targets"))
        )
    if fname == "cleanup_journal.json":
        return bool(
            any(k in obj for k in ("schema_version", "schemaVersion", "pending", "entries", "retryable_paths"))
        )
    return False


def _is_valid_inbox_json(stem: str, obj: Any) -> bool:
    if not isinstance(obj, dict):
        return False
    return (
        obj.get("schemaVersion") == 1
        and isinstance(obj.get("task_id"), str)
        and obj.get("task_id").strip() == stem
        and isinstance(obj.get("messages"), list)
        and isinstance(obj.get("notified_message_ids"), list)
    )


def _is_valid_usage_json(fname: str, obj: Any) -> bool:
    if not isinstance(obj, dict):
        return False
    if _USAGE_CLAUDE_SL_RE.match(fname):
        return bool(
            any(
                k in obj
                for k in (
                    "schema_version",
                    "schemaVersion",
                    "five_hour",
                    "seven_day",
                    "captured_at",
                    "home_key",
                    "updated_at",
                )
            )
            or obj.get("provider") == "claude"
        )
    if _USAGE_CODEX_QUOTA_RE.match(fname):
        return bool(
            any(
                k in obj
                for k in (
                    "schema_version",
                    "schemaVersion",
                    "primary",
                    "secondary",
                    "weekly",
                    "five_hour",
                    "home_key",
                    "snapshot_at",
                    "captured_at",
                )
            )
            or obj.get("provider") == "codex"
        )
    if _USAGE_AGY_USAGE_RE.match(fname):
        return bool(
            any(
                k in obj
                for k in (
                    "schema_version",
                    "schemaVersion",
                    "groups",
                    "pools",
                    "models",
                    "captured_at",
                    "home_key",
                )
            )
            or obj.get("provider") == "agy"
        )
    if _USAGE_AGY_STATUS_RE.match(fname):
        return bool(
            any(k in obj for k in ("last_error", "updated_at", "last_attempt_at", "status"))
        )
    if fname == LAST_SNAPSHOT_FILENAME:
        return bool(
            isinstance(obj.get("generated_at"), str)
            and any(k in obj for k in ("providers", "tasks", "schema_version", "schemaVersion"))
        )
    if fname == QUOTA_HISTORY_FILENAME:
        return bool(
            isinstance(obj.get("buckets"), dict)
            and any(k in obj for k in ("schema_version", "schemaVersion"))
        )
    if fname == TASK_USAGE_NEG_CACHE_FILENAME:
        return bool(
            isinstance(obj.get("entries"), dict)
            or any(k in obj for k in ("schema_version", "schemaVersion"))
        )
    if fname == TASK_BACKFILL_FILENAME:
        return bool(
            (obj.get("schemaVersion") == 1 or obj.get("schema_version") == 1)
            and isinstance(obj.get("records"), dict)
            and isinstance(obj.get("negative"), dict)
        )
    return False


def _is_valid_claude_rate_jsonl(raw: bytes) -> bool:
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        return False
    saw_line = False
    for line in text.splitlines():
        s = line.strip()
        if not s:
            continue
        saw_line = True
        try:
            rec = json.loads(s)
        except json.JSONDecodeError:
            return False
        if not isinstance(rec, dict):
            return False
        if not (
            "ts" in rec
            and any(k in rec for k in ("session_id", "model", "cost_usd", "tokens", "total_cost_usd"))
        ):
            return False
        return True
    return not saw_line


def _collect_owned_config_files(
    cfg_dir: Path,
) -> tuple[list[tuple[Path, str]], list[Path], list[Path]]:
    """Return (owned_files_with_sha, unowned_entries, owned_dirs_bottom_up) for user settings.

    Targets strictly profile.json, roster.json, policy.json, pricing.json and their
    timestamped backups under config/.backups/<timestamp>/.
    """
    owned: list[tuple[Path, str]] = []
    unowned: list[Path] = []
    owned_dirs: list[Path] = []

    if cfg_dir.is_dir() and _find_reparse_in_path_or_ancestors(cfg_dir) is None:
        owned_dirs.append(cfg_dir)
        for child in sorted(cfg_dir.iterdir(), key=lambda p: p.name.lower()):
            name = child.name
            if name in _USER_CONFIG_FILES:
                if _is_reparse_or_symlink(child) or not child.is_file():
                    unowned.append(child)
                    continue
                obj, _, sha = _read_regular_json(child)
                if sha is not None and _is_valid_config_json(name, obj):
                    owned.append((child, sha))
                else:
                    unowned.append(child)
            elif name == CONFIG_BACKUPS_DIRNAME:
                if _is_reparse_or_symlink(child) or not child.is_dir():
                    unowned.append(child)
                    continue
                owned_dirs.append(child)
                for bchild in sorted(child.iterdir(), key=lambda p: p.name.lower()):
                    if _is_reparse_or_symlink(bchild):
                        unowned.append(bchild)
                        continue
                    if bchild.is_dir() and _CONFIG_BACKUP_STAMP_RE.match(bchild.name):
                        owned_dirs.append(bchild)
                        for bfile in sorted(bchild.iterdir(), key=lambda p: p.name.lower()):
                            if _is_reparse_or_symlink(bfile) or not bfile.is_file():
                                unowned.append(bfile)
                                continue
                            if bfile.name in _CONFIG_BACKUP_FILES:
                                bobj, _, bsha = _read_regular_json(bfile)
                                if bsha is not None and _is_valid_config_json(bfile.name, bobj):
                                    owned.append((bfile, bsha))
                                else:
                                    unowned.append(bfile)
                            else:
                                unowned.append(bfile)
                    else:
                        unowned.append(bchild)

    owned.sort(key=lambda item: _norm_key(item[0]))
    unowned.sort(key=_norm_key)
    owned_dirs_unique = sorted(
        {_norm_key(d): d for d in owned_dirs}.values(),
        key=lambda p: len(p.parts),
        reverse=True,
    )
    return owned, unowned, owned_dirs_unique


def _collect_owned_data_files(
    cfg_dir: Path,
    state_dir: Path,
) -> tuple[list[tuple[Path, str]], list[Path], list[Path], list[Path]]:
    """Return (owned_files_with_sha, unowned_entries, excluded_entries, owned_dirs_bottom_up).

    Strictly validates file names AND content/schema ownership. Never deletes user config files
    (profile/roster/policy/pricing + config/.backups/), arbitrary JSON/lock/tmp files,
    sibling tasks/backups, or state/roundtables/.
    """
    owned: list[tuple[Path, str]] = []
    unowned: list[Path] = []
    excluded: list[Path] = []
    owned_dirs: list[Path] = []

    if cfg_dir.is_dir() and _find_reparse_in_path_or_ancestors(cfg_dir) is None:
        owned_dirs.append(cfg_dir)
        for child in sorted(cfg_dir.iterdir(), key=lambda p: p.name.lower()):
            if _is_reparse_or_symlink(child):
                unowned.append(child)
                continue
            name = child.name
            if name in _USER_CONFIG_FILES or name == CONFIG_BACKUPS_DIRNAME:
                # User settings and config backups are kept by "data"; removed only via opt-in "config"
                excluded.append(child)
                unowned.append(child)
                continue
            if child.is_file():
                if name in _CONFIG_LOCK_FILES:
                    ok_lk, sha = _is_small_lock_file(child)
                    if ok_lk and sha is not None:
                        owned.append((child, sha))
                    else:
                        unowned.append(child)
                else:
                    obj, _, sha = _read_regular_json(child)
                    if sha is not None and _is_valid_config_json(name, obj):
                        owned.append((child, sha))
                    else:
                        unowned.append(child)
            else:
                unowned.append(child)

    if state_dir.is_dir() and _find_reparse_in_path_or_ancestors(state_dir) is None:
        owned_dirs.append(state_dir)
        for child in sorted(state_dir.iterdir(), key=lambda p: p.name.lower()):
            if _is_reparse_or_symlink(child):
                unowned.append(child)
                continue
            name = child.name
            if child.is_file():
                if name in _STATE_LOCK_OR_FLAG_FILES:
                    ok_lk, sha = _is_small_lock_file(child)
                    if ok_lk and sha is not None:
                        owned.append((child, sha))
                    else:
                        unowned.append(child)
                else:
                    obj, _, sha = _read_regular_json(child)
                    if sha is not None and _is_valid_state_json_file(name, obj):
                        owned.append((child, sha))
                    else:
                        unowned.append(child)
            elif name == "inbox" and child.is_dir():
                owned_dirs.append(child)
                for sub in sorted(child.iterdir(), key=lambda p: p.name.lower()):
                    if _is_reparse_or_symlink(sub) or not sub.is_file() or sub.suffix.lower() != ".json":
                        unowned.append(sub)
                        continue
                    iobj, _, isha = _read_regular_json(sub)
                    if isha is not None and _is_valid_inbox_json(sub.stem, iobj):
                        owned.append((sub, isha))
                    else:
                        unowned.append(sub)
            elif name == "usage" and child.is_dir():
                owned_dirs.append(child)
                for sub in sorted(child.iterdir(), key=lambda p: p.name.lower()):
                    if _is_reparse_or_symlink(sub):
                        unowned.append(sub)
                        continue
                    sname = sub.name
                    if sub.is_file():
                        if sname == TASK_BACKFILL_LOCK_FILENAME or _USAGE_AGY_LOCK_RE.match(sname):
                            ok_lk, sha = _is_small_lock_file(sub)
                            if ok_lk and sha is not None:
                                owned.append((sub, sha))
                            else:
                                unowned.append(sub)
                        elif sub.suffix.lower() == ".json":
                            uobj, _, usha = _read_regular_json(sub)
                            if usha is not None and _is_valid_usage_json(sname, uobj):
                                owned.append((sub, usha))
                            else:
                                unowned.append(sub)
                        else:
                            unowned.append(sub)
                    elif sname == RATES_SUBDIR and sub.is_dir():
                        owned_dirs.append(sub)
                        for cli_dir in sorted(sub.iterdir(), key=lambda p: p.name.lower()):
                            if _is_reparse_or_symlink(cli_dir) or not cli_dir.is_dir():
                                unowned.append(cli_dir)
                                continue
                            if cli_dir.name not in ("claude", "codex", "agy"):
                                unowned.append(cli_dir)
                                continue
                            owned_dirs.append(cli_dir)
                            for hdir in sorted(cli_dir.iterdir(), key=lambda p: p.name.lower()):
                                if (
                                    _is_reparse_or_symlink(hdir)
                                    or not hdir.is_dir()
                                    or not _HEX16_RE.match(hdir.name)
                                ):
                                    unowned.append(hdir)
                                    continue
                                owned_dirs.append(hdir)
                                for rfile in sorted(hdir.iterdir(), key=lambda p: p.name.lower()):
                                    if _is_reparse_or_symlink(rfile) or not rfile.is_file():
                                        unowned.append(rfile)
                                        continue
                                    if cli_dir.name == "claude" and rfile.suffix.lower() == ".jsonl":
                                        rraw, rsha = _read_regular_bytes(rfile)
                                        if (
                                            rraw is not None
                                            and rsha is not None
                                            and _is_valid_claude_rate_jsonl(rraw)
                                        ):
                                            owned.append((rfile, rsha))
                                        else:
                                            unowned.append(rfile)
                                    elif cli_dir.name in ("codex", "agy") and rfile.name == "cursors.json":
                                        cobj, _, csha = _read_regular_json(rfile)
                                        if (
                                            csha is not None
                                            and isinstance(cobj, dict)
                                            and cobj.get("schemaVersion") == 1
                                            and isinstance(cobj.get("sessions"), dict)
                                        ):
                                            owned.append((rfile, csha))
                                        else:
                                            unowned.append(rfile)
                                    elif cli_dir.name in ("codex", "agy") and rfile.name == "ingest.lock":
                                        ok_lk, lsha = _is_small_lock_file(rfile)
                                        if ok_lk and lsha is not None:
                                            owned.append((rfile, lsha))
                                        else:
                                            unowned.append(rfile)
                                    else:
                                        unowned.append(rfile)
                    else:
                        unowned.append(sub)
            elif name == "roundtables":
                # Explicitly excluded from generic "data" cleanup; requires separate "roundtables" purge
                excluded.append(child)
                unowned.append(child)
            else:
                unowned.append(child)

    owned.sort(key=lambda item: _norm_key(item[0]))
    unowned.sort(key=_norm_key)
    excluded.sort(key=_norm_key)
    owned_dirs_unique = sorted(
        {_norm_key(d): d for d in owned_dirs}.values(),
        key=lambda p: len(p.parts),
        reverse=True,
    )
    return owned, unowned, excluded, owned_dirs_unique


def _collect_owned_roundtables_files(
    state_dir: Path,
    state_obj: Mapping[str, Any] | None,
) -> dict[str, Any]:
    """Enumerate strictly owned files for closed/orphaned state/roundtables/<rt_id>/ archives.

    Active roundtables (status not in finished/stopped) are protected and excluded from deletion.
    Unknown or modified files inside any roundtable directory are preserved and reported.
    """
    rt_root = state_dir / "roundtables"
    owned_map: dict[str, tuple[Path, str]] = {}
    unowned_map: dict[str, Path] = {}
    owned_dirs_map: dict[str, Path] = {}
    tables_meta: list[dict[str, Any]] = []
    active_rt_ids: list[str] = []
    purgeable_rt_ids: list[str] = []

    def _add_owned(p: Path, sha: str) -> None:
        owned_map[_norm_key(p)] = (p, sha)

    def _add_unowned(p: Path) -> None:
        k = _norm_key(p)
        if k not in owned_map:
            unowned_map[k] = p

    def _add_owned_dir(d: Path) -> None:
        owned_dirs_map[_norm_key(d)] = d

    rts_index = (
        state_obj.get("roundtables")
        if isinstance(state_obj, Mapping) and isinstance(state_obj.get("roundtables"), Mapping)
        else {}
    )
    for rid, rec in sorted(rts_index.items()):
        if not isinstance(rec, Mapping):
            continue
        status = str(rec.get("status") or "").strip().lower()
        if status and status not in _TERMINAL_ROUNDTABLE_STATUSES:
            active_rt_ids.append(str(rid))

    if not rt_root.exists() or _find_reparse_in_path_or_ancestors(rt_root) is not None or not rt_root.is_dir():
        return {
            "root": str(rt_root),
            "exists": rt_root.is_dir() and _find_reparse_in_path_or_ancestors(rt_root) is None,
            "owned": [],
            "unowned": [],
            "owned_dirs": [],
            "tables": [],
            "active_roundtable_ids": active_rt_ids,
            "purgeable_roundtable_ids": [],
        }

    _add_owned_dir(rt_root)
    active_set = set(active_rt_ids)

    for child in sorted(rt_root.iterdir(), key=lambda p: p.name.lower()):
        if _is_reparse_or_symlink(child) or not child.is_dir():
            _add_unowned(child)
            continue
        rt_id = child.name
        if rt_id in active_set:
            tables_meta.append(
                {
                    "roundtable_id": rt_id,
                    "title": str((rts_index.get(rt_id) or {}).get("title") or rt_id),
                    "status": str((rts_index.get(rt_id) or {}).get("status") or "active"),
                    "active": True,
                    "purgeable": False,
                    "owned_file_count": 0,
                    "unowned_count": 0,
                    "bytes": 0,
                }
            )
            continue

        # Validate ownership anchor: charter_meta.json with matching roundtable_id + 64-hex sha256
        cm_path = child / "charter_meta.json"
        cm_obj, _, cm_sha = _read_regular_json(cm_path)
        if (
            not isinstance(cm_obj, dict)
            or cm_sha is None
            or cm_obj.get("roundtable_id") != rt_id
            or not isinstance(cm_obj.get("sha256"), str)
            or not _HEX64_RE.match(cm_obj["sha256"])
            or not isinstance(cm_obj.get("title"), str)
            or not isinstance(cm_obj.get("created_at"), str)
        ):
            _add_unowned(child)
            continue

        rt_owned_before = set(owned_map.keys())
        rt_unowned_before = set(unowned_map.keys())
        _add_owned_dir(child)
        _add_owned(cm_path, cm_sha)

        # charter.md must match charter_meta["sha256"] (modified charter is preserved!)
        ch_path = child / "charter.md"
        if ch_path.exists():
            ch_raw, ch_sha = _read_regular_bytes(ch_path)
            if ch_raw is not None and ch_sha is not None:
                try:
                    ch_txt = ch_raw.decode("utf-8")
                    if _sha256_text(ch_txt) == cm_obj["sha256"]:
                        _add_owned(ch_path, ch_sha)
                    else:
                        _add_unowned(ch_path)
                except UnicodeDecodeError:
                    _add_unowned(ch_path)
            else:
                _add_unowned(ch_path)

        # Structured ledger/index JSON files
        exp_expected_shas: dict[str, set[str]] = {}
        for jname, expected_type in (
            ("evidence.json", list),
            ("ledger_events.json", dict),
            ("propositions.json", dict),
            ("issues.json", dict),
            ("experiments.json", dict),
            ("comments.json", list),
        ):
            jp = child / jname
            if not jp.exists():
                continue
            jobj, _, jsha = _read_regular_json(jp)
            if jsha is not None and isinstance(jobj, expected_type):
                if jname == "ledger_events.json" and not any(
                    k in jobj for k in ("schema_version", "base_evidence", "events", "experiment_executions")
                ):
                    _add_unowned(jp)
                else:
                    _add_owned(jp, jsha)
                    if jname == "experiments.json":
                        for erec in jobj.values():
                            if not isinstance(erec, Mapping):
                                continue
                            for ex in (erec.get("executions") or [erec]):
                                if isinstance(ex, Mapping):
                                    rp = ex.get("result_path")
                                    rsha = ex.get("result_sha256")
                                    if isinstance(rp, str) and isinstance(rsha, str) and _HEX64_RE.match(rsha):
                                        exp_expected_shas.setdefault(Path(rp).name, set()).add(rsha)
                    elif jname == "ledger_events.json":
                        for ex in jobj.get("experiment_executions") or []:
                            if isinstance(ex, Mapping):
                                rp = ex.get("result_path")
                                rsha = ex.get("result_sha256")
                                if isinstance(rp, str) and isinstance(rsha, str) and _HEX64_RE.match(rsha):
                                    exp_expected_shas.setdefault(Path(rp).name, set()).add(rsha)
            else:
                _add_unowned(jp)

        # conclusion.md: verify conclusion_sha256 from state if present, else LoA conclusion header / rt_id
        conc_path = child / "conclusion.md"
        if conc_path.exists():
            c_raw, c_sha = _read_regular_bytes(conc_path)
            st_rec = rts_index.get(rt_id) if isinstance(rts_index.get(rt_id), Mapping) else None
            st_conc_sha = st_rec.get("conclusion_sha256") if isinstance(st_rec, Mapping) else None
            if c_raw is not None and c_sha is not None:
                try:
                    c_txt = c_raw.decode("utf-8")
                    if isinstance(st_conc_sha, str) and _HEX64_RE.match(st_conc_sha):
                        if _sha256_text(c_txt) == st_conc_sha:
                            _add_owned(conc_path, c_sha)
                        else:
                            _add_unowned(conc_path)
                    elif rt_id in c_txt or c_txt.startswith("# Conclusion ("):
                        _add_owned(conc_path, c_sha)
                    else:
                        _add_unowned(conc_path)
                except UnicodeDecodeError:
                    _add_unowned(conc_path)
            else:
                _add_unowned(conc_path)

        # Optional generated exports
        exp_json = child / "export.json"
        if exp_json.exists():
            ej_obj, _, ej_sha = _read_regular_json(exp_json)
            if ej_sha is not None and isinstance(ej_obj, dict) and ej_obj.get("roundtable_id") == rt_id:
                _add_owned(exp_json, ej_sha)
            else:
                _add_unowned(exp_json)
        exp_md = child / "export.md"
        if exp_md.exists():
            em_raw, em_sha = _read_regular_bytes(exp_md)
            if em_raw is not None and em_sha is not None:
                try:
                    if rt_id in em_raw.decode("utf-8"):
                        _add_owned(exp_md, em_sha)
                    else:
                        _add_unowned(exp_md)
                except UnicodeDecodeError:
                    _add_unowned(exp_md)
            else:
                _add_unowned(exp_md)

        # rounds/<NNN>/
        rounds_dir = child / "rounds"
        if rounds_dir.is_dir() and not _is_reparse_or_symlink(rounds_dir):
            _add_owned_dir(rounds_dir)
            for rdir in sorted(rounds_dir.iterdir(), key=lambda p: p.name.lower()):
                if _is_reparse_or_symlink(rdir) or not rdir.is_dir() or not _ROUND_NUM_DIR_RE.match(rdir.name):
                    _add_unowned(rdir)
                    continue
                _add_owned_dir(rdir)
                rno = int(rdir.name)
                pkt_json = rdir / "packet.json"
                if pkt_json.exists():
                    pj_obj, _, pj_sha = _read_regular_json(pkt_json)
                    if (
                        pj_sha is not None
                        and isinstance(pj_obj, dict)
                        and int(pj_obj.get("round") or 0) == rno
                        and (
                            pj_obj.get("roundtable_id") == rt_id
                            or (
                                pj_obj.get("packet_id") == f"packet-{rno}"
                                and pj_obj.get("charter_sha256") == cm_obj["sha256"]
                                and isinstance(pj_obj.get("packet_sha256"), str)
                            )
                        )
                    ):
                        _add_owned(pkt_json, pj_sha)
                    else:
                        _add_unowned(pkt_json)
                pkt_md = rdir / "packet.md"
                if pkt_md.exists():
                    pm_raw, pm_sha = _read_regular_bytes(pkt_md)
                    if pm_raw is not None and pm_sha is not None:
                        try:
                            if rt_id in pm_raw.decode("utf-8"):
                                _add_owned(pkt_md, pm_sha)
                            else:
                                _add_unowned(pkt_md)
                        except UnicodeDecodeError:
                            _add_unowned(pkt_md)
                    else:
                        _add_unowned(pkt_md)
                resp_json = rdir / "responses.json"
                if resp_json.exists():
                    rj_obj, _, rj_sha = _read_regular_json(resp_json)
                    if rj_sha is not None and isinstance(rj_obj, dict):
                        _add_owned(resp_json, rj_sha)
                    else:
                        _add_unowned(resp_json)

                ans_dir = rdir / "answers"
                if ans_dir.is_dir() and not _is_reparse_or_symlink(ans_dir):
                    _add_owned_dir(ans_dir)
                    verified_ans_shas: dict[str, str] = {}
                    for afile in sorted(ans_dir.iterdir(), key=lambda p: p.name.lower()):
                        if _is_reparse_or_symlink(afile) or not afile.is_file():
                            _add_unowned(afile)
                            continue
                        m_meta = _RT_ANSWER_META_RE.match(afile.name)
                        if m_meta:
                            mobj, _, msha = _read_regular_json(afile)
                            if (
                                msha is not None
                                and isinstance(mobj, dict)
                                and isinstance(mobj.get("answer_sha256"), str)
                                and _HEX64_RE.match(mobj["answer_sha256"])
                                and isinstance(mobj.get("packet_sha256"), str)
                            ):
                                _add_owned(afile, msha)
                                verified_ans_shas[f"{m_meta.group(1)}.md"] = mobj["answer_sha256"]
                            else:
                                _add_unowned(afile)
                    for afile in sorted(ans_dir.iterdir(), key=lambda p: p.name.lower()):
                        if _norm_key(afile) in owned_map or _norm_key(afile) in unowned_map:
                            continue
                        if _is_reparse_or_symlink(afile) or not afile.is_file():
                            _add_unowned(afile)
                            continue
                        exp_ans_sha = verified_ans_shas.get(afile.name)
                        if exp_ans_sha:
                            araw, asha = _read_regular_bytes(afile)
                            if araw is not None and asha is not None:
                                try:
                                    if _sha256_text(araw.decode("utf-8")) == exp_ans_sha:
                                        _add_owned(afile, asha)
                                    else:
                                        _add_unowned(afile)
                                except UnicodeDecodeError:
                                    _add_unowned(afile)
                            else:
                                _add_unowned(afile)
                        else:
                            _add_unowned(afile)

        # experiments/ sealed result files verified against result_sha256
        exp_dir = child / "experiments"
        if exp_dir.is_dir() and not _is_reparse_or_symlink(exp_dir):
            _add_owned_dir(exp_dir)
            for efile in sorted(exp_dir.iterdir(), key=lambda p: p.name.lower()):
                if _is_reparse_or_symlink(efile) or not efile.is_file():
                    _add_unowned(efile)
                    continue
                exp_shas = exp_expected_shas.get(efile.name)
                if exp_shas and _RT_EXP_RESULT_RE.match(efile.name):
                    eraw, esha = _read_regular_bytes(efile)
                    if eraw is not None and esha is not None:
                        try:
                            if _sha256_text(eraw.decode("utf-8")) in exp_shas:
                                _add_owned(efile, esha)
                            else:
                                _add_unowned(efile)
                        except UnicodeDecodeError:
                            _add_unowned(efile)
                    else:
                        _add_unowned(efile)
                else:
                    _add_unowned(efile)

        # Walk child to report any unexpected files/subdirs inside rt_dir
        def _walk_rt_unknowns(cur_d: Path) -> None:
            try:
                entries = sorted(cur_d.iterdir(), key=lambda p: p.name.lower())
            except OSError:
                return
            for ent in entries:
                ek = _norm_key(ent)
                if _is_reparse_or_symlink(ent):
                    _add_unowned(ent)
                    continue
                if ent.is_dir():
                    if ek in unowned_map:
                        continue
                    if ek not in owned_dirs_map:
                        _add_unowned(ent)
                        continue
                    _walk_rt_unknowns(ent)
                else:
                    if ek not in owned_map:
                        _add_unowned(ent)

        _walk_rt_unknowns(child)

        rt_owned_keys = set(owned_map.keys()) - rt_owned_before
        rt_unowned_keys = set(unowned_map.keys()) - rt_unowned_before
        rt_bytes = sum(_file_size_bytes(owned_map[k][0]) for k in rt_owned_keys)
        purgeable_rt_ids.append(rt_id)
        tables_meta.append(
            {
                "roundtable_id": rt_id,
                "title": str(cm_obj.get("title") or rt_id),
                "status": str((rts_index.get(rt_id) or {}).get("status") or "orphaned_closed"),
                "active": False,
                "purgeable": True,
                "owned_file_count": len(rt_owned_keys),
                "unowned_count": len(rt_unowned_keys),
                "bytes": rt_bytes,
            }
        )

    owned_list = sorted(owned_map.values(), key=lambda item: _norm_key(item[0]))
    unowned_list = sorted(unowned_map.values(), key=_norm_key)
    owned_dirs_list = sorted(
        owned_dirs_map.values(), key=lambda p: len(p.parts), reverse=True
    )
    return {
        "root": str(rt_root),
        "exists": True,
        "owned": owned_list,
        "unowned": unowned_list,
        "owned_dirs": owned_dirs_list,
        "tables": tables_meta,
        "active_roundtable_ids": active_rt_ids,
        "purgeable_roundtable_ids": purgeable_rt_ids,
    }


def _has_active_background_tasks(state_dir: Path) -> tuple[bool, list[str]]:
    if _find_reparse_in_path_or_ancestors(state_dir) is not None:
        return False, []
    store = StateStore(state_dir)
    if not store.state_path.is_file() or _is_reparse_or_symlink(store.state_path):
        return False, []
    st = store.load(fail_open=True)
    tasks = st.get("tasks") if isinstance(st.get("tasks"), Mapping) else {}
    active: list[str] = []
    for tid, rec in tasks.items():
        if not isinstance(rec, Mapping):
            continue
        if is_note_task_cli(rec.get("cli")):
            continue
        if str(rec.get("status") or "").strip().lower() in ACTIVE_TASK_STATUSES:
            active.append(str(tid))
    return bool(active), sorted(active)


def _load_state_read_only(state_dir: Path) -> dict[str, Any]:
    if _find_reparse_in_path_or_ancestors(state_dir) is not None:
        return {}
    store = StateStore(state_dir)
    if not store.state_path.is_file() or _is_reparse_or_symlink(store.state_path):
        return {}
    return store.load(fail_open=True)


def _safe_unlink_verified(
    fpath: Path,
    *,
    expected_sha256: str,
    root_dir: Path,
) -> tuple[bool, str | None]:
    """Unlink one approved file ONLY after re-checking reparse points and SHA-256."""
    if _has_reparse_between(fpath, root_dir):
        return False, "reparse_point"
    raw, actual_sha = _read_regular_bytes(fpath)
    if raw is None or actual_sha is None:
        return False, "missing_or_unreadable"
    if actual_sha != expected_sha256:
        return False, "modified_since_verify"
    try:
        fpath.unlink()
        return True, None
    except OSError as exc:
        return False, str(exc)


def _rmdir_empty_bottom_up(dirs: Sequence[Path], *, root_dir: Path) -> list[str]:
    """Remove only empty, non-reparse directories deepest-first."""
    removed: list[str] = []
    for d in sorted(
        {_norm_key(x): x for x in dirs}.values(),
        key=lambda p: len(p.parts),
        reverse=True,
    ):
        try:
            if _has_reparse_between(d, root_dir):
                continue
            if d.is_dir() and not any(d.iterdir()):
                d.rmdir()
                removed.append(str(d))
        except OSError:
            pass
    return removed


def _preload_cleanup_modules() -> None:
    """Import modules needed during/after runtime deletion while the version lease is still held."""
    from . import config as _cfg_mod  # noqa: F401
    from . import platform as _plat_mod
    from . import policy as _pol_mod  # noqa: F401
    from . import runtime_deploy as _rd_mod  # noqa: F401
    from . import schema as _sch_mod  # noqa: F401
    from . import state as _st_mod  # noqa: F401

    try:
        _plat_mod.get_platform()
    except Exception:
        pass


def _release_own_runtime_leases(rt_dir: Path) -> list[tuple[Any, list[str], bool]]:
    """Close open .committed lease handle(s) held by this process under rt_dir.

    Returns records [(module, closed_paths, was_sequence)] so leases can be restored
    if runtime deletion aborts before removing any files.
    """
    rt_prefix = _norm_key(rt_dir).rstrip("\\/") + os.sep
    released: list[tuple[Any, list[str], bool]] = []
    seen_mods: set[int] = set()

    for mod in list(sys.modules.values()):
        if mod is None or id(mod) in seen_mods:
            continue
        seen_mods.add(id(mod))
        val = getattr(mod, "_LOA_VERSION_LEASE_FH", None)
        if val is None:
            continue
        was_seq = isinstance(val, (tuple, list))
        handles = list(val) if was_seq else [val]
        kept: list[Any] = []
        closed_paths: list[str] = []
        for fh in handles:
            fname = getattr(fh, "name", None)
            if (
                isinstance(fname, str)
                and fname
                and hasattr(fh, "close")
                and _norm_key(fname).startswith(rt_prefix)
                and Path(fname).name == COMMITTED_MARKER_FILENAME
            ):
                try:
                    fh.close()
                except OSError:
                    pass
                closed_paths.append(fname)
            else:
                kept.append(fh)
        if closed_paths:
            if not kept:
                new_val: Any = None
            elif was_seq:
                new_val = tuple(kept)
            else:
                new_val = kept[0]
            try:
                setattr(mod, "_LOA_VERSION_LEASE_FH", new_val)
            except Exception:
                pass
            released.append((mod, closed_paths, was_seq))

    return released


def _restore_own_runtime_leases(records: Sequence[tuple[Any, list[str], bool]]) -> None:
    """Best-effort restore of previously released own .committed leases on pre-delete abort."""
    for mod, paths, was_seq in records:
        reopened: list[Any] = []
        for p in paths:
            try:
                reopened.append(open(p, "rb"))
            except OSError:
                pass
        if not reopened:
            continue
        cur = getattr(mod, "_LOA_VERSION_LEASE_FH", None)
        existing = list(cur) if isinstance(cur, (tuple, list)) else ([cur] if cur is not None else [])
        combined = [*existing, *reopened]
        try:
            setattr(
                mod,
                "_LOA_VERSION_LEASE_FH",
                tuple(combined) if (was_seq or len(combined) > 1) else combined[0],
            )
        except Exception:
            for fh in reopened:
                try:
                    fh.close()
                except OSError:
                    pass


def _is_windows_file_in_use(path: Path) -> bool:
    """Non-destructively test on Windows whether another process holds an open handle on path."""
    if os.name != "nt" or ctypes is None:
        return False
    if _is_reparse_or_symlink(path) or not path.is_file():
        return False
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    create_file = kernel32.CreateFileW
    create_file.argtypes = [
        ctypes.c_wchar_p,
        ctypes.c_uint32,
        ctypes.c_uint32,
        ctypes.c_void_p,
        ctypes.c_uint32,
        ctypes.c_uint32,
        ctypes.c_void_p,
    ]
    create_file.restype = ctypes.c_void_p
    close_handle = kernel32.CloseHandle
    close_handle.argtypes = [ctypes.c_void_p]
    close_handle.restype = ctypes.c_int

    invalid_handle = ctypes.c_void_p(-1).value
    # Request DELETE with dwShareMode=0 so any open handle (including read-only .committed leases)
    # fails immediately with ERROR_SHARING_VIOLATION (32) without modifying the file.
    handle = create_file(str(path), 0x00010000, 0, None, 3, 0x80, None)
    if handle is None or handle == invalid_handle:
        err = ctypes.get_last_error()
        if err in (2, 3):  # ERROR_FILE_NOT_FOUND / ERROR_PATH_NOT_FOUND
            return False
        return err in (5, 32, 33)  # ACCESS_DENIED / SHARING_VIOLATION / LOCK_VIOLATION
    close_handle(handle)
    return False


def _find_held_runtime_leases(
    rt_dir: Path,
    *,
    retries: int = 8,
    delay_sec: float = 0.05,
) -> tuple[list[str], list[str]]:
    """Check every runtime version's .committed marker for active leases, retrying briefly."""
    versions_dir = rt_dir / VERSIONS_DIRNAME
    if not versions_dir.is_dir() or _is_reparse_or_symlink(versions_dir):
        return [], []

    attempts = max(1, int(retries))
    held_versions: list[str] = []
    held_paths: list[str] = []
    for attempt in range(attempts):
        held_versions = []
        held_paths = []
        try:
            vdirs = sorted(versions_dir.iterdir(), key=lambda p: p.name.lower())
        except OSError:
            return [], []
        for vdir in vdirs:
            if _is_reparse_or_symlink(vdir) or not vdir.is_dir():
                continue
            cpath = vdir / COMMITTED_MARKER_FILENAME
            if cpath.is_file() and not _is_reparse_or_symlink(cpath):
                if _is_windows_file_in_use(cpath):
                    held_versions.append(vdir.name)
                    held_paths.append(str(cpath))
        if not held_versions:
            return [], []
        if attempt + 1 < attempts:
            time.sleep(delay_sec)
    return held_versions, held_paths


def _detect_boot_runtime_versions(rt_dir: Path) -> set[str]:
    """Identify version IDs needed for the runtime's entry shim to boot on rerun."""
    boot_vids: set[str] = set()
    ptr_obj, _, _ = _read_regular_json(rt_dir / POINTER_FILENAME)
    if isinstance(ptr_obj, dict):
        cur_vid = ptr_obj.get("version_id")
        if isinstance(cur_vid, str) and is_valid_version_id(cur_vid):
            boot_vids.add(cur_vid)
    cli_mod = sys.modules.get("lordofagent.cli")
    run_vid = getattr(cli_mod, "_RUNTIME_VERSION_ID", None) if cli_mod is not None else None
    if isinstance(run_vid, str) and is_valid_version_id(run_vid):
        boot_vids.add(run_vid)
    try:
        rel_self = Path(__file__).resolve().relative_to(rt_dir.resolve())
        if len(rel_self.parts) >= 2 and rel_self.parts[0] == VERSIONS_DIRNAME:
            if is_valid_version_id(rel_self.parts[1]):
                boot_vids.add(rel_self.parts[1])
    except (OSError, ValueError):
        pass
    return boot_vids


def _plan_runtime_deletion_stages(
    rt_dir: Path,
    owned_pairs: Sequence[tuple[Path, str]],
) -> dict[str, Any]:
    """Order runtime file deletions so non-active/non-core files go first and entry shims go last."""
    boot_vids = _detect_boot_runtime_versions(rt_dir)
    rt_abs = Path(os.path.abspath(str(rt_dir)))

    non_active_content: dict[str, list[tuple[Path, str]]] = {}
    non_active_markers: dict[str, list[tuple[Path, str]]] = {}
    active_non_boot: list[tuple[Path, str]] = []
    active_core: list[tuple[Path, str]] = []
    active_core_last: list[tuple[Path, str]] = []
    active_markers: list[tuple[Path, str]] = []
    root_meta: list[tuple[Path, str]] = []
    hook_shims_pyc: list[tuple[Path, str]] = []
    hook_shims_entry: list[tuple[Path, str]] = []
    hook_shims_boot: list[tuple[Path, str]] = []
    pointer_items: list[tuple[Path, str]] = []
    hub_pyc_items: list[tuple[Path, str]] = []
    hub_shim_items: list[tuple[Path, str]] = []

    for pair in owned_pairs:
        fpath, _ = pair
        try:
            rel_parts = Path(os.path.abspath(str(fpath))).relative_to(rt_abs).parts
        except ValueError:
            root_meta.append(pair)
            continue
        low_parts = tuple(p.lower() for p in rel_parts)
        if len(rel_parts) >= 3 and low_parts[0] == VERSIONS_DIRNAME.lower():
            vid = rel_parts[1]
            inner_low = low_parts[2:]
            is_marker = len(inner_low) == 1 and inner_low[0] in (
                COMMITTED_MARKER_FILENAME.lower(),
                "manifest.json",
            )
            if vid not in boot_vids:
                if is_marker:
                    non_active_markers.setdefault(vid, []).append(pair)
                else:
                    non_active_content.setdefault(vid, []).append(pair)
            else:
                if is_marker:
                    active_markers.append(pair)
                elif inner_low[0] == "core":
                    if inner_low in (("core", "hub.py"), ("core", "lordofagent", "__init__.py")):
                        active_core_last.append(pair)
                    else:
                        active_core.append(pair)
                else:
                    active_non_boot.append(pair)
        elif low_parts == ("core", "hub.py"):
            hub_shim_items.append(pair)
        elif len(low_parts) == 3 and low_parts[0] == "core" and low_parts[1] == "__pycache__":
            hub_pyc_items.append(pair)
        elif low_parts == (POINTER_FILENAME.lower(),):
            pointer_items.append(pair)
        elif low_parts[0] == "hooks":
            if len(low_parts) >= 2 and low_parts[1] == "__pycache__":
                hook_shims_pyc.append(pair)
            elif len(low_parts) == 2 and is_managed_boot_shim_name(rel_parts[1]):
                hook_shims_boot.append(pair)
            else:
                hook_shims_entry.append(pair)
        else:
            root_meta.append(pair)

    def _marker_sort_key(item: tuple[Path, str]) -> tuple[int, str]:
        # Remove .committed before manifest.json inside a version dir
        name = item[0].name.lower()
        return (0 if name == COMMITTED_MARKER_FILENAME.lower() else 1, _norm_key(item[0]))

    for vid in non_active_markers:
        non_active_markers[vid].sort(key=_marker_sort_key)
    active_markers.sort(key=_marker_sort_key)

    return {
        "boot_vids": boot_vids,
        "non_active_vids": sorted(set(non_active_content.keys()) | set(non_active_markers.keys())),
        "non_active_content": non_active_content,
        "non_active_markers": non_active_markers,
        "active_non_boot": active_non_boot,
        "active_core": [*active_core, *active_core_last],
        "active_markers": active_markers,
        "root_meta": root_meta,
        "entry_shims_last": [
            *hook_shims_pyc,
            *hook_shims_entry,
            *hook_shims_boot,
            *pointer_items,
            *hub_pyc_items,
            *hub_shim_items,
        ],
    }


def _build_standalone_cleanup_command(
    *,
    cfg_dir: Path,
    eff_rt_dir: Path,
    env: Mapping[str, str],
) -> str | None:
    """Build a copyable PowerShell standalone cleanup command using validated Python + resolved hub."""
    hub_path = eff_rt_dir / "core" / "hub.py"
    py_exe: str | None = None
    try:
        det = resolve_python_details(config_dir=cfg_dir, env=env)
        if det.get("ok") and isinstance(det.get("path"), str) and det["path"].strip():
            py_exe = det["path"].strip()
    except Exception:
        py_exe = None
    if not py_exe:
        py_exe = sys.executable
    if not py_exe:
        return None
    return format_powershell_hub_command(
        py_exe,
        hub_path,
        "cleanup apply --items hooks,statusline,skills,runtime",
    )


def _collect_statusline_targets(
    *,
    cfg_dir: Path,
    runtime_dir: Path,
    env: Mapping[str, str],
) -> list[dict[str, Any]]:
    own_path = cfg_dir / STATUSLINE_INSTALL_FILENAME
    candidate_paths: list[str] = []
    seen: set[str] = set()

    def _add(p: Any) -> None:
        if isinstance(p, str) and p.strip():
            k = _norm_key(p)
            if k not in seen:
                seen.add(k)
                candidate_paths.append(p.strip())

    cur_st = claude_statusline_status(
        config_dir=cfg_dir,
        runtime_dir=runtime_dir,
        env=env,
    )
    _add(cur_st.get("resolved_settings_path"))

    if own_path.is_file() and not _is_reparse_or_symlink(own_path):
        try:
            own_obj = json.loads(own_path.read_text(encoding="utf-8-sig"))
            if isinstance(own_obj, dict):
                _add(own_obj.get("resolved_settings_path"))
                for old_p in own_obj.get("recorded_settings_paths") or []:
                    _add(old_p)
                recs = own_obj.get("records")
                if isinstance(recs, dict):
                    for rec in recs.values():
                        if isinstance(rec, Mapping):
                            _add(rec.get("resolved_settings_path"))
        except (OSError, json.JSONDecodeError):
            pass

    results: list[dict[str, Any]] = []
    for p_str in candidate_paths:
        st = claude_statusline_status(
            claude_settings=p_str,
            config_dir=cfg_dir,
            runtime_dir=runtime_dir,
            env=env,
        )
        is_present = st.get("status") in ("installed", "modified") or bool(st.get("owned"))
        if is_present or (
            own_path.is_file()
            and _norm_key(p_str) == _norm_key(cur_st.get("resolved_settings_path") or "")
            and st.get("status") != "not_installed"
        ):
            results.append(
                {
                    "path": st.get("resolved_settings_path") or p_str,
                    "status": st.get("status"),
                    "owned": bool(st.get("owned")),
                    "exists": bool(st.get("exists")),
                    "expected_sha256": st.get("original_sha256"),
                }
            )
    return results


def inventory_integrations(
    *,
    config_dir: str | Path | None = None,
    state_dir: str | Path | None = None,
    runtime_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Inventory all LoA integrations across current and previously recorded homes.

    Preserves lexical roots and checks lexical roots and ancestors for symlinks/reparse points
    BEFORE inspecting or enumerating any files.
    """
    em = os.environ if env is None else env
    cfg_dir = resolve_config_dir(config_dir, lexical=True)
    eff_state_dir = resolve_state_dir(state_dir, lexical=True)
    eff_rt_dir = resolve_runtime_dir(runtime_dir, lexical=True)
    data_root = cfg_dir.parent

    cfg_root_ok, cfg_root_err = _validate_cleanup_root(cfg_dir, "config", env=em)
    state_root_ok, state_root_err = _validate_cleanup_root(eff_state_dir, "state", env=em)
    rt_root_ok, rt_root_err = _validate_cleanup_root(eff_rt_dir, "runtime", env=em)

    # 1. Hooks across current + manifest history
    if cfg_root_ok:
        hooks_plan = _plan_remove_targets(
            cli=None,
            clis=None,
            config_dir=cfg_dir,
            env=em,
            claude_settings=None,
            codex_hooks=None,
            agy_hooks=None,
            include_manifest_targets=True,
        )
    else:
        hooks_plan = {"targets": []}
    hook_targets = [
        {
            "cli": t["cli"],
            "path": t["resolved_path"],
            "exists": bool(t.get("exists")),
            "removable_count": len(t.get("removed") or []),
            "skipped_modified_count": len(t.get("skipped_modified") or []),
            "from_manifest_history": bool(t.get("from_manifest_history")),
        }
        for t in hooks_plan.get("targets") or []
        if t.get("removed") or t.get("skipped_modified") or t.get("from_manifest_history")
    ]
    hook_paths = sorted({t["path"] for t in hook_targets if t.get("path")})

    # 2. Statusline across current + recorded_settings_paths + v2 records
    sl_targets = (
        _collect_statusline_targets(
            cfg_dir=cfg_dir,
            runtime_dir=eff_rt_dir,
            env=em,
        )
        if cfg_root_ok
        else []
    )
    sl_paths = sorted({t["path"] for t in sl_targets if t.get("path")})

    # 3. Skills across current + recorded dests
    skills_inv = (
        list_installed_skills(config_dir=cfg_dir, env=em)
        if cfg_root_ok
        else {"manifest_path": str(cfg_dir / SKILLS_INSTALL_FILENAME), "items": []}
    )
    skill_paths = sorted(
        {it["path"] for it in skills_inv["items"] if it.get("exists") and it.get("owned")}
    )

    # 4. Runtime: strictly file-level verified manifest files + explicitly generated shims
    versions_dir = eff_rt_dir / VERSIONS_DIRNAME
    rt_versions: list[str] = []
    if rt_root_ok and versions_dir.is_dir() and not _is_reparse_or_symlink(versions_dir):
        rt_versions = sorted(
            d.name for d in versions_dir.iterdir() if d.is_dir() and not _is_reparse_or_symlink(d)
        )
    rt_valid = rt_root_ok and _is_valid_loa_runtime_dir(eff_rt_dir)
    if rt_valid:
        rt_owned_pairs, rt_unowned, _ = _collect_owned_runtime_files(eff_rt_dir)
    else:
        rt_owned_pairs, rt_unowned = [], []
    rt_exists = rt_valid and len(rt_owned_pairs) > 0
    rt_bytes = sum(_file_size_bytes(p) for p, _ in rt_owned_pairs) if rt_exists else 0
    rt_paths = [str(p) for p, _ in rt_owned_pairs]
    rt_digest_items = [
        f"{normalize_digest_path(p)}:{sha}" for p, sha in rt_owned_pairs
    ]

    # 5. Data: strictly ownership-validated files in config_dir & state_dir (excludes state/roundtables/)
    if cfg_root_ok and state_root_ok:
        data_owned_pairs, data_unowned, data_excluded, _ = _collect_owned_data_files(
            cfg_dir, eff_state_dir
        )
    else:
        data_owned_pairs, data_unowned, data_excluded = [], [], []
    data_dirs: list[dict[str, Any]] = []
    for name, dpath, dok in (
        ("config", cfg_dir, cfg_root_ok),
        ("state", eff_state_dir, state_root_ok),
    ):
        exists = dok and dpath.is_dir() and not _is_reparse_or_symlink(dpath)
        d_owned = [
            p for p, _ in data_owned_pairs if _norm_key(p).startswith(_norm_key(dpath) + os.sep)
        ]
        data_dirs.append(
            {
                "name": name,
                "path": str(dpath),
                "exists": exists,
                "owned_file_count": len(d_owned),
                "bytes": sum(_file_size_bytes(p) for p in d_owned) if exists else 0,
            }
        )
    data_paths = [str(p) for p, _ in data_owned_pairs]
    data_digest_items = [
        f"{normalize_digest_path(p)}:{sha}" for p, sha in data_owned_pairs
    ]

    # 6. Roundtables: separately previewed, ownership-validated purge for closed state/roundtables/<rt_id>/
    state_obj = _load_state_read_only(eff_state_dir) if state_root_ok else {}
    rt_tbl_root_ok, rt_tbl_root_err = _validate_cleanup_root(
        eff_state_dir / "roundtables", "roundtables", env=em
    )
    if state_root_ok and rt_tbl_root_ok:
        rt_tbl_info = _collect_owned_roundtables_files(eff_state_dir, state_obj)
    else:
        rt_tbl_info = {
            "root": str(eff_state_dir / "roundtables"),
            "exists": False,
            "owned": [],
            "unowned": [],
            "owned_dirs": [],
            "tables": [],
            "active_roundtable_ids": [],
            "purgeable_roundtable_ids": [],
        }
    rt_tbl_owned_pairs: list[tuple[Path, str]] = rt_tbl_info["owned"]
    rt_tbl_unowned: list[Path] = rt_tbl_info["unowned"]
    rt_tbl_paths = [str(p) for p, _ in rt_tbl_owned_pairs]
    rt_tbl_bytes = sum(_file_size_bytes(p) for p, _ in rt_tbl_owned_pairs)
    rt_tbl_digest_items = [
        f"{normalize_digest_path(p)}:{sha}" for p, sha in rt_tbl_owned_pairs
    ]

    # 7. Config: opt-in removal of user settings (profile/roster/policy/pricing + config/.backups/)
    if cfg_root_ok:
        cfg_owned_pairs, cfg_unowned, _ = _collect_owned_config_files(cfg_dir)
    else:
        cfg_owned_pairs, cfg_unowned = [], []
    cfg_paths = [str(p) for p, _ in cfg_owned_pairs]
    cfg_bytes = sum(_file_size_bytes(p) for p, _ in cfg_owned_pairs)
    cfg_digest_items = [
        f"{normalize_digest_path(p)}:{sha}" for p, sha in cfg_owned_pairs
    ]

    has_active, active_tids = _has_active_background_tasks(eff_state_dir) if state_root_ok else (False, [])

    resolved_targets = {
        "hooks": hook_paths,
        "statusline": sl_paths,
        "skills": skill_paths,
        "runtime": rt_paths,
        "data": data_paths,
        "roundtables": rt_tbl_paths,
        "config": cfg_paths,
    }
    inventory_digest = compute_operation_digest(
        action="cleanup_inventory",
        destination=normalize_digest_path(cfg_dir),
        resources={
            "config_dir": normalize_digest_path(cfg_dir),
            "runtime_dir": normalize_digest_path(eff_rt_dir),
            "state_dir": normalize_digest_path(eff_state_dir),
            "targets": {
                "hooks": [normalize_digest_path(p) for p in hook_paths],
                "statusline": [normalize_digest_path(p) for p in sl_paths],
                "skills": [normalize_digest_path(p) for p in skill_paths],
                "runtime": rt_digest_items,
                "data": data_digest_items,
                "roundtables": rt_tbl_digest_items,
                "config": cfg_digest_items,
            },
            "unowned": {
                "runtime": [normalize_digest_path(p) for p in rt_unowned],
                "data": [normalize_digest_path(p) for p in data_unowned],
                "roundtables": [normalize_digest_path(p) for p in rt_tbl_unowned],
                "config": [normalize_digest_path(p) for p in cfg_unowned],
            },
        },
    )

    standalone_cmd = _build_standalone_cleanup_command(
        cfg_dir=cfg_dir, eff_rt_dir=eff_rt_dir, env=em
    )

    return {
        "ok": True,
        "config_dir": str(cfg_dir),
        "state_dir": str(eff_state_dir),
        "runtime_dir": str(eff_rt_dir),
        "data_root": str(data_root),
        "active_tasks_running": has_active,
        "active_task_ids": active_tids,
        "active_roundtable_ids": list(rt_tbl_info["active_roundtable_ids"]),
        "inventory_digest": inventory_digest,
        "resolved_targets": resolved_targets,
        "standalone_command": standalone_cmd,
        "categories": {
            "hooks": {
                "present": len(hook_targets) > 0
                or (cfg_root_ok and (cfg_dir / HOOKS_INSTALL_FILENAME).is_file()),
                "manifest_path": str(cfg_dir / HOOKS_INSTALL_FILENAME),
                "targets": hook_targets,
                "paths": hook_paths,
                "unsafe_root": not cfg_root_ok,
                "unsafe_reason": cfg_root_err,
            },
            "statusline": {
                "present": len(sl_targets) > 0
                or (cfg_root_ok and (cfg_dir / STATUSLINE_INSTALL_FILENAME).is_file()),
                "manifest_path": str(cfg_dir / STATUSLINE_INSTALL_FILENAME),
                "targets": sl_targets,
                "paths": sl_paths,
                "unsafe_root": not cfg_root_ok,
                "unsafe_reason": cfg_root_err,
            },
            "skills": {
                "present": any(it["exists"] and it["owned"] for it in skills_inv["items"]),
                "manifest_path": skills_inv["manifest_path"],
                "items": skills_inv["items"],
                "paths": skill_paths,
                "unsafe_root": not cfg_root_ok,
                "unsafe_reason": cfg_root_err,
            },
            "runtime": {
                "present": rt_exists,
                "valid_marker": rt_valid,
                "unsafe_root": not rt_root_ok,
                "unsafe_reason": rt_root_err,
                "path": str(eff_rt_dir),
                "paths": rt_paths,
                "owned_file_count": len(rt_owned_pairs),
                "unowned_entries": [str(p) for p in rt_unowned],
                "versions": rt_versions,
                "bytes": rt_bytes,
            },
            "data": {
                "present": len(data_owned_pairs) > 0,
                "unsafe_root": not (cfg_root_ok and state_root_ok),
                "unsafe_reason": cfg_root_err or state_root_err,
                "root": str(data_root),
                "dirs": data_dirs,
                "paths": data_paths,
                "owned_file_count": len(data_owned_pairs),
                "unowned_entries": [str(p) for p in data_unowned],
                "excluded_entries": [str(p) for p in data_excluded],
                "total_bytes": sum(d["bytes"] for d in data_dirs),
            },
            "roundtables": {
                "present": len(rt_tbl_owned_pairs) > 0,
                "unsafe_root": not (state_root_ok and rt_tbl_root_ok),
                "unsafe_reason": state_root_err or rt_tbl_root_err,
                "root": str(eff_state_dir / "roundtables"),
                "paths": rt_tbl_paths,
                "owned_file_count": len(rt_tbl_owned_pairs),
                "unowned_entries": [str(p) for p in rt_tbl_unowned],
                "tables": rt_tbl_info["tables"],
                "active_roundtable_ids": list(rt_tbl_info["active_roundtable_ids"]),
                "purgeable_roundtable_ids": list(rt_tbl_info["purgeable_roundtable_ids"]),
                "bytes": rt_tbl_bytes,
            },
            "config": {
                "present": len(cfg_owned_pairs) > 0,
                "unsafe_root": not cfg_root_ok,
                "unsafe_reason": cfg_root_err,
                "root": str(cfg_dir),
                "paths": cfg_paths,
                "owned_file_count": len(cfg_owned_pairs),
                "unowned_entries": [str(p) for p in cfg_unowned],
                "bytes": cfg_bytes,
            },
        },
    }


def apply_cleanup(
    *,
    items: Sequence[str],
    dry_run: bool = False,
    expected_inventory_digest: str | None = None,
    allow_leftovers: bool = False,
    config_dir: str | Path | None = None,
    state_dir: str | Path | None = None,
    runtime_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    state: dict[str, Any] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], list[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
) -> dict[str, Any]:
    """Remove selected LordOfAgent integrations safely by explicit file-level ownership."""
    em = os.environ if env is None else env
    selected: list[str] = []
    for raw in items:
        for part in str(raw or "").split(","):
            cat = part.strip().lower()
            if not cat:
                continue
            if cat == "all":
                for c in _CLEANUP_ALL_CATEGORIES:
                    if c not in selected:
                        selected.append(c)
                continue
            if cat not in CLEANUP_CATEGORIES:
                raise ValueError(
                    f"Unsupported cleanup category {cat!r}; expected one of {CLEANUP_CATEGORIES}"
                )
            if cat not in selected:
                selected.append(cat)
    ordered = [c for c in CLEANUP_CATEGORIES if c in selected]

    inv = inventory_integrations(
        config_dir=config_dir,
        state_dir=state_dir,
        runtime_dir=runtime_dir,
        env=em,
    )
    if dry_run:
        return {
            "ok": True,
            "dry_run": True,
            "applied": False,
            "selected": ordered,
            "inventory_digest": inv["inventory_digest"],
            "inventory": inv,
        }

    if (
        isinstance(expected_inventory_digest, str)
        and expected_inventory_digest.strip()
        and expected_inventory_digest.strip() != inv["inventory_digest"]
    ):
        return {
            "ok": False,
            "error": "inventory_changed",
            "message": "Cleanup inventory changed since preview; re-run preview before applying.",
            "expected_inventory_digest": expected_inventory_digest.strip(),
            "current_inventory_digest": inv["inventory_digest"],
            "selected": ordered,
        }

    cfg_dir = Path(inv["config_dir"])
    eff_state_dir = Path(inv["state_dir"])
    eff_rt_dir = Path(inv["runtime_dir"])

    auth_inv_digest = (
        expected_inventory_digest.strip()
        if isinstance(expected_inventory_digest, str) and expected_inventory_digest.strip()
        else inv["inventory_digest"]
    )
    auth_target, digest, op_digest = build_cleanup_apply_digests(
        ordered=ordered,
        config_dir=cfg_dir,
        state_dir=eff_state_dir,
        runtime_dir=eff_rt_dir,
        inventory_digest=auth_inv_digest,
        allow_leftovers=bool(allow_leftovers),
    )
    caller_ident = resolve_caller(
        action="cleanup_apply",
        target=auth_target,
        content_digest=digest,
        operation_digest=op_digest,
        env=em,
        state=state,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
    )
    if caller_ident.caller != "human":
        raise PolicyMutationForbiddenError(
            f"Only human callers may run integration cleanup (caller={caller_ident.caller!r})",
            details={"caller_identity": caller_ident.to_dict()},
        )

    if ("runtime" in ordered or "data" in ordered or "config" in ordered) and inv["active_tasks_running"]:
        return {
            "ok": False,
            "error": "active_tasks_running",
            "message": (
                "Cannot remove runtime, data, or config while background hub tasks are running "
                f"({', '.join(inv['active_task_ids'])}). Stop or wait for tasks first."
            ),
            "active_task_ids": inv["active_task_ids"],
            "selected": ordered,
            "caller_identity": caller_ident.to_dict(),
        }

    # Pre-verified human helper so sub-steps (hooks/statusline/skills) don't burn a single-use UI token twice
    human_override_env = dict(em)
    for k in list(human_override_env.keys()):
        if k.upper() in ("LORDOFAGENT_UI_AUTH_URL", "LORDOFAGENT_UI_AUTH_TOKEN"):
            human_override_env.pop(k, None)

    def _trusted_ui_verify(*_args: Any) -> dict[str, Any]:
        return {"ok": True, "caller": "human"}

    sub_env = {
        **human_override_env,
        "LORDOFAGENT_UI_AUTH_URL": "http://127.0.0.1:1/verify",
        "LORDOFAGENT_UI_AUTH_TOKEN": "verified_by_cleanup",
    }

    results: dict[str, Any] = {}
    errors: list[str] = []
    remaining_integrations: list[dict[str, Any]] = []
    preserved_unowned_paths: list[str] = []

    if "hooks" in ordered:
        cfg_ok_h, cfg_err_h = _validate_cleanup_root(cfg_dir, "config", env=em)
        if not cfg_ok_h:
            errors.append(f"hooks: {cfg_err_h}")
            results["hooks"] = {"ok": False, "error": "unsafe_config_root", "message": cfg_err_h}
        else:
            h_res = remove_hooks(
                config_dir=cfg_dir,
                env=sub_env,
                ui_verify_fn=_trusted_ui_verify,
                include_manifest_targets=True,
            )
            results["hooks"] = h_res
            if not h_res.get("ok"):
                errors.append(f"hooks: {h_res.get('message') or h_res.get('error')}")
                remaining_integrations.append(
                    {"category": "hooks", "reason": str(h_res.get("error") or "remove_failed")}
                )
            else:
                for ht in h_res.get("targets") or []:
                    if isinstance(ht, Mapping) and (ht.get("skipped_modified") or []):
                        remaining_integrations.append(
                            {
                                "category": "hooks",
                                "cli": ht.get("cli"),
                                "path": ht.get("resolved_path"),
                                "reason": "skipped_modified",
                            }
                        )
                mpath = cfg_dir / HOOKS_INSTALL_FILENAME
                if mpath.is_file() and not _is_reparse_or_symlink(mpath) and not any(
                    r.get("category") == "hooks" for r in remaining_integrations
                ):
                    try:
                        m_obj = json.loads(mpath.read_text(encoding="utf-8-sig"))
                        if isinstance(m_obj, dict) and not m_obj.get("targets"):
                            atomic_remove(mpath)
                    except (OSError, json.JSONDecodeError):
                        pass
    else:
        for ht in inv["categories"]["hooks"]["targets"]:
            if ht.get("exists") and (ht.get("removable_count") or ht.get("skipped_modified_count")):
                remaining_integrations.append(
                    {
                        "category": "hooks",
                        "cli": ht.get("cli"),
                        "path": ht.get("path"),
                        "reason": "not_selected",
                    }
                )

    if "statusline" in ordered:
        cfg_ok_sl, cfg_err_sl = _validate_cleanup_root(cfg_dir, "config", env=em)
        if not cfg_ok_sl:
            errors.append(f"statusline: {cfg_err_sl}")
            results["statusline"] = {"ok": False, "error": "unsafe_config_root", "message": cfg_err_sl}
        else:
            sl_removed: list[dict[str, Any]] = []
            sl_all_ok = True
            for sl_tgt in inv["categories"]["statusline"]["targets"]:
                r_sl = claude_statusline_remove(
                    apply=True,
                    claude_settings=sl_tgt["path"],
                    config_dir=cfg_dir,
                    runtime_dir=eff_rt_dir,
                    env=sub_env,
                    ui_verify_fn=_trusted_ui_verify,
                )
                sl_removed.append({"path": sl_tgt["path"], **r_sl})
                if r_sl.get("blocked"):
                    sl_all_ok = False
                    remaining_integrations.append(
                        {
                            "category": "statusline",
                            "path": sl_tgt["path"],
                            "reason": str(r_sl.get("error") or "modified_or_foreign"),
                        }
                    )
                elif not r_sl.get("ok") and r_sl.get("status") != "not_installed":
                    sl_all_ok = False
                    errors.append(
                        f"statusline({sl_tgt['path']}): {r_sl.get('message') or r_sl.get('error')}"
                    )
                    remaining_integrations.append(
                        {
                            "category": "statusline",
                            "path": sl_tgt["path"],
                            "reason": str(r_sl.get("error") or "remove_failed"),
                        }
                    )
            own_sl_path = cfg_dir / STATUSLINE_INSTALL_FILENAME
            if (
                own_sl_path.is_file()
                and not _is_reparse_or_symlink(own_sl_path)
                and sl_all_ok
                and not any(r.get("category") == "statusline" for r in remaining_integrations)
            ):
                atomic_remove(own_sl_path)
            results["statusline"] = {"ok": sl_all_ok, "targets": sl_removed}
    else:
        for sl_tgt in inv["categories"]["statusline"]["targets"]:
            if sl_tgt.get("exists") and sl_tgt.get("status") in ("installed", "modified"):
                remaining_integrations.append(
                    {
                        "category": "statusline",
                        "path": sl_tgt.get("path"),
                        "reason": "not_selected",
                    }
                )

    if "skills" in ordered:
        cfg_ok_sk, cfg_err_sk = _validate_cleanup_root(cfg_dir, "config", env=em)
        if not cfg_ok_sk:
            errors.append(f"skills: {cfg_err_sk}")
            results["skills"] = {"ok": False, "error": "unsafe_config_root", "message": cfg_err_sk}
        else:
            sk_res = remove_skills(
                config_dir=cfg_dir,
                env=sub_env,
                ui_verify_fn=_trusted_ui_verify,
            )
            results["skills"] = sk_res
            if not sk_res.get("ok"):
                errors.append(f"skills: {sk_res.get('message') or sk_res.get('error')}")

    runtime_refused = False
    if "runtime" in ordered:
        _assert_not_live_runtime_in_test_mode(eff_rt_dir)
        rt_ok_root, rt_root_err = _validate_cleanup_root(eff_rt_dir, "runtime", env=em)
        if not rt_ok_root:
            errors.append(f"runtime: {rt_root_err}")
            results["runtime"] = {
                "ok": False,
                "error": "unsafe_runtime_root",
                "message": rt_root_err,
                "path": str(eff_rt_dir),
                "removed": False,
            }
        elif remaining_integrations and not allow_leftovers:
            runtime_refused = True
            msg = (
                "Refusing to remove runtime while hooks or statusline entries still reference it "
                f"({len(remaining_integrations)} remaining). Remove them first or pass --allow-leftovers."
            )
            errors.append(f"runtime: {msg}")
            results["runtime"] = {
                "ok": False,
                "skipped": True,
                "error": "remaining_integrations_depend_on_runtime",
                "message": msg,
                "remaining_integrations": list(remaining_integrations),
                "path": str(eff_rt_dir),
                "removed": False,
            }
        elif eff_rt_dir.is_dir():
            if not _is_valid_loa_runtime_dir(eff_rt_dir):
                msg = (
                    f"Refusing runtime cleanup on {eff_rt_dir}: missing valid current.json "
                    "(pointer_version=1) and versions/ markers."
                )
                errors.append(f"runtime: {msg}")
                results["runtime"] = {
                    "ok": False,
                    "error": "invalid_runtime_marker",
                    "message": msg,
                    "path": str(eff_rt_dir),
                    "removed": False,
                }
            else:
                # Preload everything needed while our own version lease is still held so
                # no lazy import or bytecode write occurs after lease release or deletion.
                _preload_cleanup_modules()
                prev_dont_write_bytecode = sys.dont_write_bytecode
                sys.dont_write_bytecode = True
                try:
                    rt_owned_pairs, rt_unowned, rt_owned_dirs = _collect_owned_runtime_files(
                        eff_rt_dir
                    )
                    released_leases = _release_own_runtime_leases(eff_rt_dir)
                    held_versions, held_paths = _find_held_runtime_leases(eff_rt_dir)
                    if held_versions:
                        _restore_own_runtime_leases(released_leases)
                        held_label = ", ".join(held_versions)
                        msg = (
                            f"Another LordOfAgent process is currently using runtime version(s) "
                            f"({held_label}). Close active LordOfAgent terminals, hooks, or VS Code "
                            "windows using this runtime and run cleanup again."
                        )
                        errors.append(f"runtime: {msg}")
                        rt_preserved = [str(u) for u in rt_unowned]
                        for p_str in rt_preserved:
                            if p_str not in preserved_unowned_paths:
                                preserved_unowned_paths.append(p_str)
                        results["runtime"] = {
                            "ok": False,
                            "error": "runtime_in_use",
                            "message": msg,
                            "held_versions": held_versions,
                            "held_paths": held_paths,
                            "path": str(eff_rt_dir),
                            "removed": False,
                            "removed_files": [],
                            "removed_dirs": [],
                            "removed_entries": [],
                            "preserved_unowned_paths": rt_preserved,
                        }
                    else:
                        stages = _plan_runtime_deletion_stages(eff_rt_dir, rt_owned_pairs)
                        removed_rt_files: list[str] = []
                        rt_preserved = []
                        rt_stage_errors: list[str] = []
                        clean_non_active_vids: set[str] = set()

                        def _unlink_stage(
                            pairs: Sequence[tuple[Path, str]],
                        ) -> bool:
                            stage_ok = True
                            for fpath, exp_sha in pairs:
                                ok_del, del_err = _safe_unlink_verified(
                                    fpath, expected_sha256=exp_sha, root_dir=eff_rt_dir
                                )
                                if ok_del:
                                    removed_rt_files.append(str(fpath))
                                elif del_err in ("reparse_point", "modified_since_verify"):
                                    rt_preserved.append(str(fpath))
                                elif del_err != "missing_or_unreadable":
                                    err_msg = f"runtime({fpath}): {del_err}"
                                    errors.append(err_msg)
                                    rt_stage_errors.append(err_msg)
                                    stage_ok = False
                            return stage_ok

                        # Stage 1 & 2: Non-active versions first (content, then markers if clean)
                        for nav in stages["non_active_vids"]:
                            if _unlink_stage(stages["non_active_content"].get(nav, ())):
                                if _unlink_stage(stages["non_active_markers"].get(nav, ())):
                                    clean_non_active_vids.add(nav)

                        # Stage 3: Active version non-boot files (executors, hooks, defaults, etc.)
                        _unlink_stage(stages["active_non_boot"])

                        # Only proceed to delete active core, markers, pointer, and entry shims
                        # if Stages 1-3 succeeded without error; otherwise keep the runtime bootable
                        # so cleanup can simply be run again.
                        if not rt_stage_errors:
                            if _unlink_stage(stages["active_core"]):
                                if _unlink_stage(
                                    [*stages["active_markers"], *stages["root_meta"]]
                                ):
                                    _unlink_stage(stages["entry_shims_last"])
                        else:
                            _restore_own_runtime_leases(released_leases)

                        for u in rt_unowned:
                            rt_preserved.append(str(u))
                        for p_str in rt_preserved:
                            if p_str not in preserved_unowned_paths:
                                preserved_unowned_paths.append(p_str)

                        if not rt_stage_errors:
                            removed_rt_dirs = _rmdir_empty_bottom_up(
                                [*rt_owned_dirs, eff_rt_dir], root_dir=eff_rt_dir
                            )
                        else:
                            # Preserve active version & root directories needed to rerun via hub.py
                            safe_dirs = [
                                d
                                for d in rt_owned_dirs
                                if any(
                                    _norm_key(d) == _norm_key(eff_rt_dir / VERSIONS_DIRNAME / nav)
                                    or _norm_key(d).startswith(
                                        _norm_key(eff_rt_dir / VERSIONS_DIRNAME / nav) + os.sep
                                    )
                                    for nav in clean_non_active_vids
                                )
                            ]
                            removed_rt_dirs = _rmdir_empty_bottom_up(
                                safe_dirs, root_dir=eff_rt_dir
                            )

                        results["runtime"] = {
                            "ok": not rt_stage_errors,
                            "path": str(eff_rt_dir),
                            "removed": bool(removed_rt_files) or bool(removed_rt_dirs),
                            "removed_files": removed_rt_files,
                            "removed_dirs": removed_rt_dirs,
                            "removed_entries": removed_rt_files,
                            "preserved_unowned_paths": rt_preserved,
                        }
                finally:
                    sys.dont_write_bytecode = prev_dont_write_bytecode
        else:
            results["runtime"] = {"ok": True, "path": str(eff_rt_dir), "removed": False}

    # Note: execute roundtables BEFORE data if both selected so we can read state.json for active check
    # and clean closed roundtable index records cleanly before state.json itself is removed.
    if "roundtables" in ordered:
        st_ok_rt, st_err_rt = _validate_cleanup_root(eff_state_dir, "state", env=em)
        rt_tbl_ok, rt_tbl_err = _validate_cleanup_root(
            eff_state_dir / "roundtables", "roundtables", env=em
        )
        if not st_ok_rt or not rt_tbl_ok:
            msg = st_err_rt or rt_tbl_err or "Unsafe roundtables root"
            errors.append(f"roundtables: {msg}")
            results["roundtables"] = {
                "ok": False,
                "error": "unsafe_roundtables_root",
                "message": msg,
                "removed_files": [],
                "removed_dirs": [],
                "preserved_unowned_paths": [],
            }
        else:
            cur_st_obj = _load_state_read_only(eff_state_dir)
            rt_tbl_info = _collect_owned_roundtables_files(eff_state_dir, cur_st_obj)
            rt_root = eff_state_dir / "roundtables"
            rt_removed_files: list[str] = []
            rt_tbl_preserved: list[str] = []
            for fpath, exp_sha in rt_tbl_info["owned"]:
                ok_del, del_err = _safe_unlink_verified(
                    fpath, expected_sha256=exp_sha, root_dir=rt_root
                )
                if ok_del:
                    rt_removed_files.append(str(fpath))
                elif del_err in ("reparse_point", "modified_since_verify"):
                    rt_tbl_preserved.append(str(fpath))
                elif del_err != "missing_or_unreadable":
                    errors.append(f"roundtables({fpath}): {del_err}")
            for u in rt_tbl_info["unowned"]:
                rt_tbl_preserved.append(str(u))
            for p_str in rt_tbl_preserved:
                if p_str not in preserved_unowned_paths:
                    preserved_unowned_paths.append(p_str)
            rt_removed_dirs = _rmdir_empty_bottom_up(
                rt_tbl_info["owned_dirs"], root_dir=rt_root
            )

            # Remove closed roundtable entries from state.json when their directories are fully purged
            purged_ids: list[str] = []
            for rid in rt_tbl_info["purgeable_roundtable_ids"]:
                if not (rt_root / rid).exists():
                    purged_ids.append(rid)
            if purged_ids and "data" not in ordered:
                store = StateStore(eff_state_dir)
                if store.state_path.is_file() and not _is_reparse_or_symlink(store.state_path):
                    def _prune_rt_index(st_mut: dict[str, Any]) -> None:
                        rts_m = st_mut.get("roundtables")
                        if not isinstance(rts_m, dict):
                            return
                        for rid in purged_ids:
                            rec = rts_m.get(rid)
                            if not isinstance(rec, Mapping):
                                continue
                            status = str(rec.get("status") or "").strip().lower()
                            if not status or status in _TERMINAL_ROUNDTABLE_STATUSES:
                                rts_m.pop(rid, None)

                    try:
                        store.mutate(_prune_rt_index)
                    except OSError as exc:
                        errors.append(f"roundtables(state_index): {exc}")

            results["roundtables"] = {
                "ok": not any(e.startswith("roundtables") for e in errors),
                "root": str(rt_root),
                "removed_files": rt_removed_files,
                "removed_dirs": rt_removed_dirs,
                "purged_roundtable_ids": purged_ids,
                "active_roundtable_ids": list(rt_tbl_info["active_roundtable_ids"]),
                "preserved_unowned_paths": rt_tbl_preserved,
            }

    if "data" in ordered:
        _assert_not_live_runtime_in_test_mode(eff_rt_dir)
        from .policy import _assert_not_live_config_write

        _assert_not_live_config_write(cfg_dir)
        cfg_ok, cfg_err = _validate_cleanup_root(cfg_dir, "config", env=em)
        st_ok, st_err = _validate_cleanup_root(eff_state_dir, "state", env=em)
        removed_files: list[str] = []
        removed_dirs: list[str] = []
        data_preserved: list[str] = []
        data_excluded_list: list[str] = []
        if not cfg_ok:
            errors.append(f"data: {cfg_err}")
        if not st_ok:
            errors.append(f"data: {st_err}")
        if cfg_ok and st_ok:
            owned_pairs, unowned_entries, excluded_entries, owned_dirs = _collect_owned_data_files(
                cfg_dir, eff_state_dir
            )
            for fpath, exp_sha in owned_pairs:
                root_for_file = (
                    cfg_dir
                    if _norm_key(fpath).startswith(_norm_key(cfg_dir) + os.sep)
                    else eff_state_dir
                )
                ok_del, del_err = _safe_unlink_verified(
                    fpath, expected_sha256=exp_sha, root_dir=root_for_file
                )
                if ok_del:
                    removed_files.append(str(fpath))
                elif del_err in ("reparse_point", "modified_since_verify"):
                    data_preserved.append(str(fpath))
                elif del_err != "missing_or_unreadable":
                    errors.append(f"data({fpath}): {del_err}")
            for u in unowned_entries:
                data_preserved.append(str(u))
            for ex in excluded_entries:
                data_excluded_list.append(str(ex))
            for p_str in data_preserved:
                if p_str not in preserved_unowned_paths:
                    preserved_unowned_paths.append(p_str)
            # Remove empty owned subdirectories & roots bottom-up ONLY
            cfg_owned_dirs = [
                d
                for d in owned_dirs
                if _norm_key(d) == _norm_key(cfg_dir)
                or _norm_key(d).startswith(_norm_key(cfg_dir) + os.sep)
            ]
            st_owned_dirs = [
                d
                for d in owned_dirs
                if _norm_key(d) == _norm_key(eff_state_dir)
                or _norm_key(d).startswith(_norm_key(eff_state_dir) + os.sep)
            ]
            removed_dirs.extend(_rmdir_empty_bottom_up(cfg_owned_dirs, root_dir=cfg_dir))
            removed_dirs.extend(_rmdir_empty_bottom_up(st_owned_dirs, root_dir=eff_state_dir))
        results["data"] = {
            "ok": not any(e.startswith("data") for e in errors),
            "removed_files": removed_files,
            "removed_dirs": removed_dirs,
            "preserved_unowned_paths": data_preserved,
            "excluded_entries": data_excluded_list,
        }

    if "config" in ordered:
        from .policy import _assert_not_live_config_write

        _assert_not_live_config_write(cfg_dir)
        cfg_ok_c, cfg_err_c = _validate_cleanup_root(cfg_dir, "config", env=em)
        cfg_removed_files: list[str] = []
        cfg_removed_dirs: list[str] = []
        cfg_preserved: list[str] = []
        if not cfg_ok_c:
            errors.append(f"config: {cfg_err_c}")
            results["config"] = {
                "ok": False,
                "error": "unsafe_config_root",
                "message": cfg_err_c,
                "root": str(cfg_dir),
                "removed_files": [],
                "removed_dirs": [],
                "preserved_unowned_paths": [],
            }
        else:
            cfg_owned_pairs, cfg_unowned_entries, cfg_owned_dirs = _collect_owned_config_files(
                cfg_dir
            )
            for fpath, exp_sha in cfg_owned_pairs:
                ok_del, del_err = _safe_unlink_verified(
                    fpath, expected_sha256=exp_sha, root_dir=cfg_dir
                )
                if ok_del:
                    cfg_removed_files.append(str(fpath))
                elif del_err in ("reparse_point", "modified_since_verify"):
                    cfg_preserved.append(str(fpath))
                elif del_err != "missing_or_unreadable":
                    errors.append(f"config({fpath}): {del_err}")
            for u in cfg_unowned_entries:
                cfg_preserved.append(str(u))
            cfg_removed_dirs = _rmdir_empty_bottom_up(cfg_owned_dirs, root_dir=cfg_dir)
            removed_cfg_keys = {_norm_key(p) for p in (*cfg_removed_files, *cfg_removed_dirs)}
            if removed_cfg_keys:
                preserved_unowned_paths[:] = [
                    p for p in preserved_unowned_paths if _norm_key(p) not in removed_cfg_keys
                ]
            for p_str in cfg_preserved:
                if p_str not in preserved_unowned_paths:
                    preserved_unowned_paths.append(p_str)
            results["config"] = {
                "ok": not any(e.startswith("config") for e in errors),
                "root": str(cfg_dir),
                "removed_files": cfg_removed_files,
                "removed_dirs": cfg_removed_dirs,
                "preserved_unowned_paths": cfg_preserved,
            }

    partial = bool(
        errors
        or runtime_refused
        or any(
            r.get("reason") not in ("not_selected",)
            for r in remaining_integrations
        )
    )
    overall_ok = (not errors) and (not partial)
    return {
        "ok": overall_ok,
        "partial": partial,
        "dry_run": False,
        "applied": True,
        "selected": ordered,
        "inventory_digest": inv["inventory_digest"],
        "results": results,
        "errors": errors,
        "remaining_integrations": remaining_integrations,
        "preserved_unowned_paths": preserved_unowned_paths,
        "caller_identity": caller_ident.to_dict(),
    }
