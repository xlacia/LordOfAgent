"""Managed hooks lifecycle (plan, apply, doctor, remove) for Claude, Codex, and agy."""

from __future__ import annotations

import copy
from datetime import datetime, timezone
import difflib
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tomllib
from typing import Any, Callable, Mapping, Sequence

from .config import load_config_bundle, resolve_config_dir
from .execution import (
    format_python_requirement_help,
    get_env_ci,
    probe_python_version,
    resolve_python_executable,
    resolve_real_home,
)
from .platform import get_platform
from .policy import (
    PolicyMutationForbiddenError,
    build_hooks_adopt_digests,
    build_hooks_apply_digests,
    build_hooks_remove_digests,
    compute_content_digest,
    compute_operation_digest,
    resolve_caller,
)
from .schema import SUPPORTED_CLIS, utc_now_iso
from .state import atomic_write_json, resolve_runtime_dir

HOOKS_INSTALL_FILENAME = "hooks-install.json"
HOOKS_INSTALL_SCHEMA_VERSION = 1
CODEX_DEFAULT_DESCRIPTION = "LordOfAgent Hub hooks for Codex CLI"
CODEX_TRUST_REMINDER = (
    "Codex interactive TUI requires a one-time /hooks approval inside the terminal "
    "to trust newly added or updated hooks."
)

_SHA256_HEX_RE = re.compile(r"^(?:sha256:)?[0-9a-f]{64}$", re.IGNORECASE)
_FILE_ATTRIBUTE_REPARSE_POINT = 0x400


class ConcurrentModificationError(RuntimeError):
    """Raised when a hook config file changed on disk between plan and apply/remove."""

    error_code = "concurrent_modification"


def _canonical_json_sha256(obj: Any) -> str:
    raw = json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _bytes_sha256(data: bytes | None) -> str | None:
    if data is None:
        return None
    return hashlib.sha256(data).hexdigest()


def _win32_final_path_existing(existing_path: Path) -> Path | None:
    """Resolve an existing file or directory path via GetFinalPathNameByHandleW."""
    if os.name != "nt":
        return None
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateFileW.argtypes = [
            wintypes.LPCWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
            ctypes.c_void_p,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.HANDLE,
        ]
        kernel32.CreateFileW.restype = wintypes.HANDLE
        kernel32.GetFinalPathNameByHandleW.argtypes = [
            wintypes.HANDLE,
            wintypes.LPWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
        ]
        kernel32.GetFinalPathNameByHandleW.restype = wintypes.DWORD
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL

        FILE_READ_ATTRIBUTES = 0x0080
        FILE_SHARE_ALL = 0x00000007
        OPEN_EXISTING = 3
        FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
        INVALID_HANDLE_VALUE = wintypes.HANDLE(-1).value

        handle = kernel32.CreateFileW(
            str(existing_path),
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_ALL,
            None,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            None,
        )
        if not handle or handle == INVALID_HANDLE_VALUE:
            return None
        try:
            needed = kernel32.GetFinalPathNameByHandleW(handle, None, 0, 0)
            if needed <= 0:
                return None
            buf = ctypes.create_unicode_buffer(needed + 1)
            written = kernel32.GetFinalPathNameByHandleW(handle, buf, needed + 1, 0)
            if written <= 0:
                return None
            raw = buf.value
            if raw.startswith("\\\\?\\UNC\\"):
                raw = "\\\\" + raw[8:]
            elif raw.startswith("\\\\?\\"):
                raw = raw[4:]
            return Path(raw)
        finally:
            kernel32.CloseHandle(handle)
    except Exception:
        return None


def resolve_final_path(path: str | Path) -> Path:
    """Resolve symlinks and Windows NTFS junctions, including missing leaf paths."""
    abs_path = Path(os.path.abspath(os.path.expanduser(str(path))))
    tail_parts: list[str] = []
    cur = abs_path
    while True:
        try:
            os.lstat(str(cur))
            break
        except (FileNotFoundError, NotADirectoryError):
            parent = cur.parent
            if parent == cur:
                return Path(os.path.realpath(str(abs_path)))
            tail_parts.append(cur.name)
            cur = parent
        except OSError:
            return Path(os.path.realpath(str(abs_path)))

    resolved_anc = _win32_final_path_existing(cur)
    if resolved_anc is None:
        resolved_anc = Path(os.path.realpath(str(cur)))
    out = resolved_anc
    for part in reversed(tail_parts):
        out = out / part
    return Path(os.path.abspath(str(out)))


def _norm_path_key(path: str | Path) -> str:
    return os.path.normcase(os.path.abspath(str(path)))


def _resolve_profile_user_home(env_map: Mapping[str, str]) -> Path:
    try:
        return get_platform().known_user_profile().resolve()
    except (NotImplementedError, OSError):
        return resolve_real_home(env_map)


def _normalize_selected_clis(
    cli: str | None = None,
    clis: Sequence[str] | None = None,
) -> tuple[str, ...]:
    raw_items: list[str] = []
    if clis is not None:
        for item in clis:
            for part in str(item or "").split(","):
                s = part.strip().lower()
                if s:
                    raw_items.append(s)
    if cli is not None and str(cli).strip():
        for part in str(cli).split(","):
            s = part.strip().lower()
            if s:
                raw_items.append(s)
    if not raw_items:
        return SUPPORTED_CLIS
    seen: set[str] = set()
    for s in raw_items:
        if s not in SUPPORTED_CLIS:
            raise ValueError(
                f"Unsupported CLI {s!r}; expected one of {SUPPORTED_CLIS}"
            )
        seen.add(s)
    return tuple(c for c in SUPPORTED_CLIS if c in seen)


def resolve_hook_targets(
    profile: Mapping[str, Any],
    *,
    cli: str | None = None,
    clis: Sequence[str] | None = None,
    env: Mapping[str, str] | None = None,
    claude_settings: str | Path | None = None,
    codex_hooks: str | Path | None = None,
    agy_hooks: str | Path | Sequence[str | Path] | None = None,
) -> list[dict[str, Any]]:
    """Resolve CLI hook config targets and deduplicate NTFS junctions by final path."""
    em = os.environ if env is None else env
    selected_clis = _normalize_selected_clis(cli=cli, clis=clis)

    from .accounts import resolve_cli_account

    candidates: list[tuple[str, Path]] = []

    if "claude" in selected_clis:
        if claude_settings is not None and str(claude_settings).strip():
            cl_path = Path(str(claude_settings).strip()).expanduser()
        else:
            cl_acct = resolve_cli_account("claude", profile=profile, env=em)
            cl_path = Path(cl_acct["hooks_config_path"])
        candidates.append(("claude", Path(os.path.abspath(str(cl_path)))))

    if "codex" in selected_clis:
        if codex_hooks is not None and str(codex_hooks).strip():
            cx_path = Path(str(codex_hooks).strip()).expanduser()
        else:
            cx_acct = resolve_cli_account("codex", profile=profile, env=em)
            cx_path = Path(cx_acct["hooks_config_path"])
        candidates.append(("codex", Path(os.path.abspath(str(cx_path)))))

    if "agy" in selected_clis:
        if agy_hooks is not None:
            if isinstance(agy_hooks, (str, Path)):
                raw_items = [agy_hooks] if str(agy_hooks).strip() else []
            else:
                raw_items = [item for item in agy_hooks if str(item).strip()]
            for item in raw_items:
                candidates.append(
                    ("agy", Path(os.path.abspath(str(Path(str(item).strip()).expanduser()))))
                )
        else:
            ag_acct = resolve_cli_account("agy", profile=profile, env=em, for_delegation=False)
            candidates.append(("agy", Path(os.path.abspath(str(ag_acct["hooks_config_path"])))))
            for extra_hp in ag_acct.get("extra_hook_paths") or []:
                candidates.append(("agy", Path(os.path.abspath(str(extra_hp)))))

    targets: list[dict[str, Any]] = []
    by_resolved_key: dict[tuple[str, str], dict[str, Any]] = {}
    for target_cli, raw_target in candidates:
        final_path = resolve_final_path(raw_target)
        res_key = (target_cli, _norm_path_key(final_path))
        existing = by_resolved_key.get(res_key)
        if existing is not None:
            if str(raw_target) not in existing["alias_paths"] and _norm_path_key(raw_target) != _norm_path_key(existing["target_path"]):
                existing["alias_paths"].append(str(raw_target))
            existing["deduplicated_count"] += 1
            continue
        rec = {
            "cli": target_cli,
            "target_path": str(raw_target),
            "resolved_path": str(final_path),
            "alias_paths": [],
            "deduplicated_count": 0,
        }
        by_resolved_key[res_key] = rec
        targets.append(rec)

    return targets


def _format_hook_command(cli: str, py_exe: str, script_path: Path) -> str:
    if os.name == "nt":
        return get_platform().format_hook_command(cli, py_exe, script_path)
    return f'"{py_exe}" -S "{script_path}"'


def _resolve_hooks_runtime_and_python(
    profile: Mapping[str, Any],
    *,
    runtime_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> tuple[Path, str, str | None]:
    em = os.environ if env is None else env
    if runtime_dir is not None and str(runtime_dir).strip():
        eff_rt = resolve_runtime_dir(runtime_dir, lexical=True)
    else:
        env_rt = (get_env_ci(em, "LORDOFAGENT_RUNTIME_DIR") or "").strip()
        if env_rt:
            eff_rt = resolve_runtime_dir(env_rt, lexical=True)
        elif env is not None and os.name == "nt":
            lad = (get_env_ci(em, "LOCALAPPDATA") or "").strip()
            if lad:
                eff_rt = (
                    Path(os.path.abspath(os.path.expanduser(lad)))
                    / "LordOfAgent"
                    / "runtime"
                )
            else:
                eff_rt = resolve_runtime_dir(None, lexical=True)
        else:
            eff_rt = resolve_runtime_dir(None, lexical=True)
    discovered_py = resolve_python_executable(profile, env=em)
    eff_py = discovered_py or sys.executable
    return eff_rt, eff_py, discovered_py


def build_desired_hook_entries(
    cli: str,
    *,
    runtime_dir: Path,
    python_exe: str,
) -> list[dict[str, Any]]:
    """Build exact canonical desired hook entries for one CLI."""
    script_path = runtime_dir / "hooks" / f"{cli}_hook.py"
    command = _format_hook_command(cli, python_exe, script_path)

    if cli == "claude":
        specs: list[tuple[str, str | None, dict[str, Any]]] = [
            ("SessionStart", None, {"hooks": [{"type": "command", "command": command, "timeout": 15}]}),
            ("UserPromptSubmit", None, {"hooks": [{"type": "command", "command": command, "timeout": 15}]}),
            ("Stop", None, {"hooks": [{"type": "command", "command": command, "timeout": 15}]}),
            ("StopFailure", None, {"hooks": [{"type": "command", "command": command, "timeout": 15}]}),
            ("PermissionRequest", "*", {"matcher": "*", "hooks": [{"type": "command", "command": command, "timeout": 15}]}),
            ("Notification", "*", {"matcher": "*", "hooks": [{"type": "command", "command": command, "timeout": 15}]}),
            ("PreCompact", None, {"hooks": [{"type": "command", "command": command, "timeout": 15}]}),
        ]
    elif cli == "codex":
        specs = [
            ("SessionStart", "startup|resume", {"matcher": "startup|resume", "hooks": [{"type": "command", "command": command, "timeout": 15}]}),
            ("UserPromptSubmit", None, {"hooks": [{"type": "command", "command": command, "timeout": 15, "additionalContextLimit": 10000}]}),
            ("Stop", None, {"hooks": [{"type": "command", "command": command, "timeout": 15, "async": True}]}),
            ("PermissionRequest", "*", {"matcher": "*", "hooks": [{"type": "command", "command": command, "timeout": 15, "async": True}]}),
            ("PreCompact", None, {"hooks": [{"type": "command", "command": command, "timeout": 15, "async": True}]}),
            ("Interrupt", None, {"hooks": [{"type": "command", "command": command, "timeout": 3}]}),
        ]
    elif cli == "agy":
        specs = [
            ("SessionStart", None, {"type": "command", "command": command, "timeout": 15}),
            ("PreInvocation", None, {"type": "command", "command": command, "timeout": 15}),
            ("Stop", None, {"type": "command", "command": command, "timeout": 15}),
        ]
    else:
        raise ValueError(f"Unsupported CLI {cli!r}")

    out: list[dict[str, Any]] = []
    for event_name, matcher, item in specs:
        out.append(
            {
                "event": event_name,
                "matcher": matcher,
                "command": command,
                "script_path": str(script_path),
                "desired_item": copy.deepcopy(item),
                "entry_sha256": _canonical_json_sha256(item),
            }
        )
    return out


def _is_loa_command_for_cli(cmd: Any, cli: str) -> bool:
    if not isinstance(cmd, str) or not cmd.strip():
        return False
    target_script = f"{cli}_hook.py".lower()
    pattern = rf"(?:^|[\s'\"/\\]){re.escape(target_script)}(?:$|[\s'\"])"
    return bool(re.search(pattern, cmd.strip(), re.IGNORECASE))


def _is_loa_group_entry(entry: Any, cli: str) -> bool:
    """Return True if a Claude/Codex event list item represents a standalone LOA entry."""
    if not isinstance(entry, Mapping):
        return False
    if cli == "agy":
        return _is_loa_command_for_cli(entry.get("command"), cli)
    hooks = entry.get("hooks")
    if not isinstance(hooks, list) or len(hooks) != 1:
        return False
    first = hooks[0]
    if not isinstance(first, Mapping):
        return False
    return _is_loa_command_for_cli(first.get("command"), cli)


def _count_third_party_entries(cli: str, data: Mapping[str, Any]) -> int:
    count = 0
    if cli in ("claude", "codex"):
        hooks = data.get("hooks")
        if not isinstance(hooks, Mapping):
            return 0
        for _ev, ev_list in hooks.items():
            if not isinstance(ev_list, list):
                continue
            for item in ev_list:
                if _is_loa_group_entry(item, cli):
                    continue
                if isinstance(item, Mapping) and isinstance(item.get("hooks"), list):
                    non_loa_sub = [
                        sub
                        for sub in item["hooks"]
                        if not (
                            isinstance(sub, Mapping)
                            and _is_loa_command_for_cli(sub.get("command"), cli)
                        )
                    ]
                    count += len(non_loa_sub) if non_loa_sub else 0
                else:
                    count += 1
        return count

    # agy
    loa_block = data.get("lordofagent")
    if isinstance(loa_block, Mapping):
        for _ev, ev_list in loa_block.items():
            if not isinstance(ev_list, list):
                continue
            for item in ev_list:
                if not _is_loa_group_entry(item, "agy"):
                    count += 1
    for top_k, top_v in data.items():
        if top_k == "lordofagent":
            continue
        if isinstance(top_v, Mapping):
            for sub_v in top_v.values():
                if isinstance(sub_v, list):
                    count += len(sub_v)
                else:
                    count += 1
        elif isinstance(top_v, list):
            count += len(top_v)
    return count


def _read_target_file_state(
    resolved_path: Path,
) -> tuple[bool, bytes | None, str, dict[str, Any] | None, str | None]:
    """Read target JSON file; return (exists, raw_bytes, original_text, parsed_dict, error_code)."""
    if not resolved_path.exists():
        return False, None, "", {}, None
    if not resolved_path.is_file():
        return True, None, "", None, "not_a_file"
    try:
        raw_bytes = resolved_path.read_bytes()
    except OSError:
        return True, None, "", None, "read_error"
    try:
        raw_text = raw_bytes.decode("utf-8-sig")
    except UnicodeDecodeError:
        return True, raw_bytes, "", None, "invalid_utf8"
    if not raw_text.strip():
        return True, raw_bytes, raw_text, {}, None
    try:
        parsed = json.loads(raw_text)
    except json.JSONDecodeError:
        return True, raw_bytes, raw_text, None, "malformed_json"
    if not isinstance(parsed, dict):
        return True, raw_bytes, raw_text, None, "invalid_root_type"
    return True, raw_bytes, raw_text, parsed, None


def _match_event_entry(
    ev_list: Sequence[Any],
    cli: str,
    desired_sha: str,
) -> tuple[int | None, int | None]:
    """Return (exact_idx, modified_loa_idx) for one event's hook list."""
    loa_idx: int | None = None
    for idx, item in enumerate(ev_list):
        if isinstance(item, Mapping) and _canonical_json_sha256(item) == desired_sha:
            return idx, None
        if loa_idx is None and _is_loa_group_entry(item, cli):
            loa_idx = idx
    return None, loa_idx


def _inspect_target_entries(
    cli: str,
    data: Mapping[str, Any] | None,
    desired: Sequence[dict[str, Any]],
) -> tuple[list[str], list[str], list[dict[str, Any]], int]:
    """Inspect hook entries against desired specs; return (matched, missing, modified, third_party)."""
    if data is None:
        return [], [spec["event"] for spec in desired], [], 0
    third_party_count = _count_third_party_entries(cli, data)
    container = data.get("lordofagent") if cli == "agy" else data.get("hooks")
    matched_events: list[str] = []
    missing_events: list[str] = []
    modified_entries: list[dict[str, Any]] = []
    for spec in desired:
        ev = spec["event"]
        desired_sha = spec["entry_sha256"]
        raw_ev_list = container.get(ev) if isinstance(container, Mapping) else None
        ev_list = raw_ev_list if isinstance(raw_ev_list, list) else []
        exact_idx, loa_idx = _match_event_entry(ev_list, cli, desired_sha)
        if exact_idx is not None:
            matched_events.append(ev)
        elif loa_idx is not None:
            modified_entries.append(
                {
                    "event": ev,
                    "expected_sha256": desired_sha,
                    "actual_sha256": _canonical_json_sha256(ev_list[loa_idx]),
                }
            )
        else:
            missing_events.append(ev)
    return matched_events, missing_events, modified_entries, third_party_count


def _classify_target_hook_status(
    *,
    desired: Sequence[dict[str, Any]],
    exists: bool,
    valid_json: bool,
    read_err: str | None,
    script_exists: bool,
    matched_events: Sequence[str],
    missing_events: Sequence[str],
    modified_entries: Sequence[dict[str, Any]],
    manifest_target: Mapping[str, Any] | None,
) -> dict[str, Any]:
    """Classify one CLI hook target status consistently across plan, doctor, and adopt."""
    m_entries = (
        manifest_target.get("entries", [])
        if isinstance(manifest_target, Mapping)
        else []
    )
    managed_keys = {
        (str(e.get("event") or ""), str(e.get("entry_sha256") or ""))
        for e in m_entries
        if isinstance(e, Mapping) and e.get("ownership") == "managed"
    }
    managed_cnt = sum(
        1
        for e in m_entries
        if isinstance(e, Mapping) and e.get("ownership") == "managed"
    )
    preexisting_cnt = sum(
        1
        for e in m_entries
        if isinstance(e, Mapping) and e.get("ownership") == "preexisting"
    )
    matched_set = set(matched_events)
    owned_matched_cnt = sum(
        1
        for spec in desired
        if spec["event"] in matched_set
        and (spec["event"], spec["entry_sha256"]) in managed_keys
    )
    unadopted_cnt = max(0, len(matched_events) - owned_matched_cnt)

    if not valid_json or read_err is not None:
        status = "error"
        status_label = "配置文件错误"
        owned = False
        adoptable = False
        healthy = False
    elif modified_entries:
        status = "modified"
        status_label = "已修改"
        owned = False
        adoptable = False
        healthy = False
    elif missing_events or not exists or len(matched_events) < len(desired):
        status = "missing"
        status_label = "未安装" if len(matched_events) == 0 else "部分缺失"
        owned = False
        adoptable = False
        healthy = False
    elif not script_exists:
        status = "missing"
        status_label = "脚本缺失"
        owned = owned_matched_cnt == len(desired)
        adoptable = False
        healthy = False
    elif owned_matched_cnt == len(desired):
        status = "installed"
        status_label = "已安装"
        owned = True
        adoptable = False
        healthy = True
    else:
        status = "installed_unadopted"
        status_label = "已安装 · 未登记归属"
        owned = False
        adoptable = True
        healthy = True

    return {
        "status": status,
        "status_label": status_label,
        "owned": owned,
        "adoptable": adoptable,
        "healthy": healthy,
        "managed_count": managed_cnt,
        "preexisting_count": preexisting_cnt,
        "owned_count": owned_matched_cnt,
        "unadopted_count": unadopted_cnt,
    }


def _aggregate_hooks_status(target_reports: Sequence[Mapping[str, Any]]) -> str:
    statuses = [str(t.get("status") or "") for t in target_reports]
    if any(s == "error" for s in statuses):
        return "error"
    if any(s == "modified" for s in statuses):
        return "modified"
    if any(s == "missing" for s in statuses):
        return "missing"
    if any(s == "installed_unadopted" for s in statuses):
        return "installed_unadopted"
    if statuses and all(s == "installed" for s in statuses):
        return "installed"
    return "missing"


def _compute_updated_data_for_apply(
    cli: str,
    before_data: dict[str, Any],
    desired_entries: Sequence[dict[str, Any]],
) -> tuple[dict[str, Any], dict[str, int], list[dict[str, Any]]]:
    """Merge desired managed entries into before_data without touching third-party items."""
    updated = copy.deepcopy(before_data)
    counts = {
        "matched": 0,
        "to_add": 0,
        "to_update": 0,
        "preserved_third_party": _count_third_party_entries(cli, before_data),
    }
    entry_statuses: list[dict[str, Any]] = []

    if cli in ("claude", "codex") and "description" not in updated and cli == "codex":
        updated["description"] = CODEX_DEFAULT_DESCRIPTION
    container_key = "lordofagent" if cli == "agy" else "hooks"
    container = updated.get(container_key)
    if not isinstance(container, dict):
        container = {}
        updated[container_key] = container

    for spec in desired_entries:
        ev = spec["event"]
        desired_item = spec["desired_item"]
        desired_sha = spec["entry_sha256"]
        ev_list = container.get(ev)
        if not isinstance(ev_list, list):
            ev_list = []
            container[ev] = ev_list

        exact_idx, loa_idx = _match_event_entry(ev_list, cli, desired_sha)
        if exact_idx is not None:
            counts["matched"] += 1
            entry_statuses.append(
                {**spec, "action": "matched", "already_present_exact": True}
            )
        elif loa_idx is not None:
            ev_list[loa_idx] = copy.deepcopy(desired_item)
            counts["to_update"] += 1
            entry_statuses.append(
                {**spec, "action": "update", "already_present_exact": False}
            )
        else:
            ev_list.append(copy.deepcopy(desired_item))
            counts["to_add"] += 1
            entry_statuses.append(
                {**spec, "action": "add", "already_present_exact": False}
            )
    return updated, counts, entry_statuses


def _unified_diff(target_path: str, before_text: str, after_text: str) -> str:
    if before_text == after_text:
        return ""
    before_lines = before_text.splitlines(keepends=True)
    after_lines = after_text.splitlines(keepends=True)
    return "".join(
        difflib.unified_diff(
            before_lines,
            after_lines,
            fromfile=f"a/{target_path}",
            tofile=f"b/{target_path}",
        )
    )


def _read_manifest(config_dir: Path) -> tuple[dict[str, Any], bool, str | None]:
    manifest_path = config_dir / HOOKS_INSTALL_FILENAME
    if not manifest_path.exists():
        return (
            {
                "schemaVersion": HOOKS_INSTALL_SCHEMA_VERSION,
                "updated_at": None,
                "targets": [],
            },
            False,
            None,
        )
    try:
        raw = manifest_path.read_text(encoding="utf-8-sig")
        parsed = json.loads(raw)
        if not isinstance(parsed, dict) or not isinstance(parsed.get("targets"), list):
            return (
                {
                    "schemaVersion": HOOKS_INSTALL_SCHEMA_VERSION,
                    "updated_at": None,
                    "targets": [],
                },
                True,
                "invalid_manifest",
            )
        return parsed, True, None
    except (OSError, json.JSONDecodeError):
        return (
            {
                "schemaVersion": HOOKS_INSTALL_SCHEMA_VERSION,
                "updated_at": None,
                "targets": [],
            },
            True,
            "invalid_manifest",
        )


def _find_manifest_target(
    manifest: Mapping[str, Any], resolved_path: str
) -> dict[str, Any] | None:
    norm_res = _norm_path_key(resolved_path)
    for t in manifest.get("targets", []):
        if not isinstance(t, Mapping):
            continue
        t_res = t.get("resolved_path") or t.get("target_path")
        if isinstance(t_res, str) and _norm_path_key(t_res) == norm_res:
            return dict(t)
    return None


def _require_human_caller(
    *,
    action: str,
    target: str,
    content_digest: str,
    operation_digest: str | None = None,
    env: Mapping[str, str] | None = None,
    state: dict[str, Any] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], list[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
) -> dict[str, Any]:
    ident = resolve_caller(
        action=action,
        target=target,
        content_digest=content_digest,
        operation_digest=operation_digest,
        env=env,
        state=state,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
    )
    if ident.caller != "human":
        raise PolicyMutationForbiddenError(
            f"Only human callers may modify CLI hook files (resolved caller={ident.caller!r}, source={ident.source!r})",
            details={"caller_identity": ident.to_dict()},
        )
    return ident.to_dict()


def _normalize_expected_sha256_arg(
    expected_sha256: str | Mapping[str, str | None] | None,
) -> dict[str, str | None] | None:
    if expected_sha256 is None:
        return None
    if isinstance(expected_sha256, str):
        clean = expected_sha256.strip()
        if not clean:
            return None
        parsed = json.loads(clean)
        if not isinstance(parsed, dict):
            raise ValueError("--expected-sha256 must decode to a JSON object")
        return {str(k): (None if v is None else str(v)) for k, v in parsed.items()}
    if isinstance(expected_sha256, Mapping):
        return {str(k): (None if v is None else str(v)) for k, v in expected_sha256.items()}
    raise ValueError("expected_sha256 must be a mapping or JSON string")


def _lookup_expected_sha256(
    expected_map: Mapping[str, str | None] | None,
    *,
    cli: str,
    target_path: str,
    resolved_path: str,
) -> tuple[bool, str | None]:
    if expected_map is None:
        return False, None
    for candidate_key in (resolved_path, target_path, cli):
        if candidate_key in expected_map:
            return True, expected_map[candidate_key]
    norm_res = _norm_path_key(resolved_path)
    norm_tgt = _norm_path_key(target_path)
    for k, v in expected_map.items():
        if _norm_path_key(k) in (norm_res, norm_tgt):
            return True, v
    return False, None


def _current_file_sha256(resolved_path: Path) -> str | None:
    if not resolved_path.exists():
        return None
    return _bytes_sha256(resolved_path.read_bytes())


def _create_hooks_backup(
    backup_root: Path,
    cli: str,
    idx: int,
    source_path: Path,
) -> Path | None:
    if not source_path.is_file():
        return None
    cli_dir = backup_root / f"{cli}_{idx}"
    cli_dir.mkdir(parents=True, exist_ok=True)
    dest = cli_dir / source_path.name
    shutil.copy2(source_path, dest)
    return dest


def _verify_written_json_file(
    resolved_path: Path,
    *,
    cli: str,
    expected_data: Mapping[str, Any],
    required_entries: Sequence[dict[str, Any]] | None = None,
    removed_sha256s: Sequence[str] | None = None,
    preserved_before_data: Mapping[str, Any] | None = None,
) -> None:
    if not resolved_path.is_file():
        raise RuntimeError(f"Post-write verification failed: {resolved_path} does not exist")
    parsed = json.loads(resolved_path.read_text(encoding="utf-8-sig"))
    if not isinstance(parsed, dict):
        raise RuntimeError(f"Post-write verification failed: {resolved_path} is not a JSON object")

    for k, v in expected_data.items():
        if k not in ("hooks", "lordofagent") and parsed.get(k) != v:
            raise RuntimeError(
                f"Post-write verification failed: unrelated key {k!r} modified in {resolved_path}"
            )

    if preserved_before_data is not None:
        if cli in ("claude", "codex"):
            old_hooks = preserved_before_data.get("hooks")
            new_hooks = parsed.get("hooks")
            if isinstance(old_hooks, Mapping):
                for ev, old_list in old_hooks.items():
                    if not isinstance(old_list, list):
                        continue
                    new_list = new_hooks.get(ev) if isinstance(new_hooks, Mapping) else None
                    for old_item in old_list:
                        if _is_loa_group_entry(old_item, cli):
                            continue
                        if not isinstance(new_list, list) or old_item not in new_list:
                            raise RuntimeError(
                                f"Post-write verification failed: third-party hook lost in {cli}:{ev}"
                            )
        elif cli == "agy":
            old_loa = preserved_before_data.get("lordofagent")
            new_loa = parsed.get("lordofagent")
            if isinstance(old_loa, Mapping):
                for ev, old_list in old_loa.items():
                    if not isinstance(old_list, list):
                        continue
                    new_list = new_loa.get(ev) if isinstance(new_loa, Mapping) else None
                    for old_item in old_list:
                        if _is_loa_group_entry(old_item, "agy"):
                            continue
                        if not isinstance(new_list, list) or old_item not in new_list:
                            raise RuntimeError(
                                f"Post-write verification failed: third-party hook lost in agy:{ev}"
                            )

    if required_entries:
        container = (
            parsed.get("lordofagent")
            if cli == "agy"
            else parsed.get("hooks")
        )
        if not isinstance(container, Mapping):
            raise RuntimeError(f"Post-write verification failed: missing hooks container in {resolved_path}")
        for spec in required_entries:
            ev = spec["event"]
            ev_list = container.get(ev)
            if not isinstance(ev_list, list) or not any(
                isinstance(item, Mapping)
                and _canonical_json_sha256(item) == spec["entry_sha256"]
                for item in ev_list
            ):
                raise RuntimeError(
                    f"Post-write verification failed: missing {cli}:{ev} in {resolved_path}"
                )

    if removed_sha256s:
        rem_set = set(removed_sha256s)
        container = (
            parsed.get("lordofagent")
            if cli == "agy"
            else parsed.get("hooks")
        )
        if isinstance(container, Mapping):
            for ev_list in container.values():
                if not isinstance(ev_list, list):
                    continue
                for item in ev_list:
                    if isinstance(item, Mapping) and _canonical_json_sha256(item) in rem_set:
                        raise RuntimeError(
                            f"Post-write verification failed: removed managed entry still present in {resolved_path}"
                        )


def _format_plan_summary_line(tplan: dict[str, Any]) -> str:
    cli_label = {"claude": "Claude", "codex": "Codex", "agy": "agy"}.get(
        tplan["cli"], tplan["cli"]
    )
    if tplan.get("error"):
        return f"{cli_label:<10} error={tplan['error']} ({tplan['target_path']})"
    c = tplan["counts"]
    if not tplan["needs_modify"]:
        if tplan.get("status") == "installed_unadopted":
            return (
                f"{cli_label:<10} {c['matched']} matched ({tplan.get('status_label')}), "
                f"{c['preserved_third_party']} third-party preserved -> no changes ({tplan['resolved_path']})"
            )
        return (
            f"{cli_label:<10} {c['matched']} matched, "
            f"{c['preserved_third_party']} third-party preserved -> no changes ({tplan['resolved_path']})"
        )
    parts: list[str] = []
    if c["to_add"]:
        parts.append(f"+{c['to_add']} add")
    if c["to_update"]:
        parts.append(f"~{c['to_update']} update")
    if c["matched"]:
        parts.append(f"{c['matched']} matched")
    if c["preserved_third_party"]:
        parts.append(f"{c['preserved_third_party']} third-party preserved")
    return f"{cli_label:<10} {', '.join(parts)} -> {tplan['resolved_path']}"


def _run_hook_shim_self_test(
    eff_py: str,
    script_path: Path,
    *,
    timeout: float = 10.0,
) -> dict[str, Any]:
    """Execute side-effect-free `python -S <hook_script> --self-test` verification (F7)."""
    import subprocess

    creationflags = (
        getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        if os.name == "nt"
        else 0
    )
    run_env = dict(os.environ)
    run_env["PYTHONUTF8"] = "1"
    run_env["PYTHONIOENCODING"] = "utf-8"
    try:
        proc = subprocess.run(
            [eff_py, "-S", str(script_path), "--self-test"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            env=run_env,
            creationflags=creationflags,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return {"ok": False, "error": f"self_test_spawn_failed: {exc}"}
    raw_out = (proc.stdout or "").strip()
    parsed: dict[str, Any] | None = None
    if raw_out:
        try:
            obj = json.loads(raw_out.splitlines()[-1])
            if isinstance(obj, dict):
                parsed = obj
        except json.JSONDecodeError:
            parsed = None
    if proc.returncode != 0 or not isinstance(parsed, dict) or parsed.get("ok") is not True or parsed.get("self_test") is not True:
        err_msg = (
            (parsed.get("error") if isinstance(parsed, dict) else None)
            or (proc.stderr or raw_out or f"exit_{proc.returncode}").strip()[:200]
        )
        return {
            "ok": False,
            "returncode": proc.returncode,
            "error": f"self_test_failed: {err_msg}",
            "payload": parsed,
        }
    return {"ok": True, "returncode": 0, "payload": parsed}


def _verify_hooks_runtime_and_python(
    eff_rt: Path,
    eff_py: str,
    selected_clis: Sequence[str],
) -> dict[str, Any]:
    """Verify Python >= 3.11 interpreter runs and every target hook script passes --self-test (F7)."""
    py_probe = probe_python_version(eff_py)
    errors: list[str] = []
    missing_scripts: list[str] = []
    invalid_scripts: list[str] = []
    self_test_results: dict[str, Any] = {}

    if not py_probe["ok"]:
        help_msg = format_python_requirement_help(
            candidate=eff_py,
            source="auto",
            explicit=False,
            probe=py_probe,
        )
        errors.append(
            f"Python interpreter verification failed ({eff_py}): {py_probe.get('error') or 'unavailable'}. {help_msg}"
        )

    resolved_py = str(py_probe.get("path") or eff_py)
    for c in selected_clis:
        sp = eff_rt / "hooks" / f"{c}_hook.py"
        if not sp.is_file():
            missing_scripts.append(str(sp))
            errors.append(f"Missing hook script for {c}: {sp}")
            continue
        try:
            src = sp.read_text(encoding="utf-8-sig")
            compile(src, str(sp), "exec")
        except (OSError, SyntaxError, UnicodeDecodeError) as exc:
            invalid_scripts.append(str(sp))
            errors.append(f"Invalid hook script for {c} ({sp}): {exc}")
            continue
        # If this is a deployed shim script, confirm current.json points to an existing committed version
        if "_boot_" in src or "current.json" in src:
            cur_json = eff_rt / "current.json"
            if not cur_json.is_file():
                invalid_scripts.append(str(sp))
                errors.append(f"Deployed runtime pointer missing: {cur_json}")
                continue
            try:
                cur_obj = json.loads(cur_json.read_text(encoding="utf-8-sig"))
                vid = str(cur_obj.get("version_id") or "").strip() if isinstance(cur_obj, dict) else ""
                vdir = eff_rt / "versions" / vid if vid else None
                if not vid or vdir is None or not (vdir / ".committed").is_file():
                    invalid_scripts.append(str(sp))
                    errors.append(f"Deployed runtime version is not committed: {vid or '(empty)'}")
                    continue
            except (OSError, json.JSONDecodeError) as exc:
                invalid_scripts.append(str(sp))
                errors.append(f"Unreadable deployed runtime pointer {cur_json}: {exc}")
                continue
        if py_probe["ok"]:
            st_res = _run_hook_shim_self_test(resolved_py, sp)
            self_test_results[c] = st_res
            if not st_res.get("ok"):
                invalid_scripts.append(str(sp))
                errors.append(
                    f"Hook self-test failed for {c} ({sp}): {st_res.get('error') or 'failed'}"
                )

    return {
        "ok": len(errors) == 0,
        "python_probe": py_probe,
        "missing_scripts": missing_scripts,
        "invalid_scripts": invalid_scripts,
        "self_test_results": self_test_results,
        "errors": errors,
    }


def _compute_hooks_preview_hash(
    *,
    selected_clis: Sequence[str],
    runtime_dir: Path,
    python_exe: str,
    target_plans: Sequence[Mapping[str, Any]],
) -> str:
    payload = {
        "v": 1,
        "clis": list(selected_clis),
        "runtime_dir": _norm_path_key(runtime_dir),
        "python_executable": _norm_path_key(python_exe),
        "targets": [
            {
                "cli": tp.get("cli"),
                "resolved_path": _norm_path_key(tp.get("resolved_path") or ""),
                "original_sha256": tp.get("original_sha256"),
                "needs_modify": bool(tp.get("needs_modify")),
                "entries": [
                    {
                        "event": e.get("event"),
                        "action": e.get("action"),
                        "entry_sha256": e.get("entry_sha256"),
                    }
                    for e in (tp.get("entries") or [])
                    if isinstance(e, Mapping)
                ],
            }
            for tp in target_plans
        ],
    }
    return _canonical_json_sha256(payload)


def _write_hooks_manifest_atomic(
    manifest_path: Path,
    targets_map: Mapping[str, dict[str, Any]],
    *,
    now: str,
) -> None:
    ordered_targets = sorted(
        targets_map.values(),
        key=lambda t: (
            SUPPORTED_CLIS.index(t["cli"])
            if t.get("cli") in SUPPORTED_CLIS
            else 99,
            str(t.get("resolved_path") or ""),
        ),
    )
    new_manifest = {
        "schemaVersion": HOOKS_INSTALL_SCHEMA_VERSION,
        "updated_at": now,
        "targets": ordered_targets,
    }
    atomic_write_json(manifest_path, new_manifest)


def _build_manifest_record_for_target(
    tp: Mapping[str, Any],
    prev_rec: Mapping[str, Any] | None,
    *,
    adopt_existing: bool,
    now: str,
) -> tuple[dict[str, Any], bool]:
    prev_ownership_by_sha: dict[tuple[str, str], str] = {}
    if isinstance(prev_rec, Mapping):
        for pe in prev_rec.get("entries", []):
            if isinstance(pe, Mapping):
                p_ev = str(pe.get("event") or "")
                p_sha = str(pe.get("entry_sha256") or "")
                p_own = str(pe.get("ownership") or "")
                if p_ev and p_sha and p_own in ("managed", "preexisting"):
                    prev_ownership_by_sha[(p_ev, p_sha)] = p_own

    new_entries: list[dict[str, Any]] = []
    for spec in tp.get("entries", []):
        ev = spec["event"]
        sha = spec["entry_sha256"]
        if adopt_existing:
            ownership = "managed"
        elif spec["action"] == "matched":
            ownership = prev_ownership_by_sha.get((ev, sha), "preexisting")
        else:
            ownership = "managed"
        new_entries.append(
            {
                "event": ev,
                "matcher": spec["matcher"],
                "command": spec["command"],
                "entry_sha256": sha,
                "ownership": ownership,
                "desired_item": copy.deepcopy(spec["desired_item"]),
            }
        )

    prev_entries_cmp = (
        prev_rec.get("entries") if isinstance(prev_rec, Mapping) else None
    )
    changed = (
        prev_rec is None
        or prev_rec.get("target_path") != tp["target_path"]
        or prev_rec.get("resolved_path") != tp["resolved_path"]
        or prev_entries_cmp != new_entries
        or bool(tp.get("needs_modify"))
    )
    rec = {
        "cli": tp["cli"],
        "target_path": tp["target_path"],
        "resolved_path": tp["resolved_path"],
        "updated_at": now,
        "entries": new_entries,
    }
    return rec, changed


def plan_hooks(
    *,
    cli: str | None = None,
    clis: Sequence[str] | None = None,
    config_dir: str | Path | None = None,
    runtime_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    claude_settings: str | Path | None = None,
    codex_hooks: str | Path | None = None,
    agy_hooks: str | Path | Sequence[str | Path] | None = None,
) -> dict[str, Any]:
    """Compute read-only hook installation/update plan with unified diffs, runtime probes, and preview hash."""
    em = os.environ if env is None else env
    selected_clis = _normalize_selected_clis(cli=cli, clis=clis)
    bundle = load_config_bundle(config_dir)
    cfg_dir = Path(bundle["config_dir"])
    profile = bundle["profile"]
    eff_rt, eff_py, discovered_py = _resolve_hooks_runtime_and_python(
        profile, runtime_dir=runtime_dir, env=em
    )
    runtime_check = _verify_hooks_runtime_and_python(eff_rt, eff_py, selected_clis)

    resolved_targets = resolve_hook_targets(
        profile,
        clis=selected_clis,
        env=em,
        claude_settings=claude_settings,
        codex_hooks=codex_hooks,
        agy_hooks=agy_hooks,
    )
    manifest, manifest_exists, _manifest_err = _read_manifest(cfg_dir)

    target_plans: list[dict[str, Any]] = []
    expected_sha256_map: dict[str, str | None] = {}
    agg_counts = {
        "matched": 0,
        "to_add": 0,
        "to_update": 0,
        "preserved_third_party": 0,
    }
    files_to_modify = 0
    has_errors = False
    summary_lines: list[str] = []

    for tgt in resolved_targets:
        t_cli = tgt["cli"]
        res_path = Path(tgt["resolved_path"])
        desired = build_desired_hook_entries(
            t_cli, runtime_dir=eff_rt, python_exe=eff_py
        )
        script_path = Path(desired[0]["script_path"])
        script_exists = script_path.is_file()
        exists, raw_bytes, before_text, before_data, read_err = _read_target_file_state(
            res_path
        )
        orig_sha = _bytes_sha256(raw_bytes)
        expected_sha256_map[tgt["resolved_path"]] = orig_sha
        m_target = _find_manifest_target(manifest, tgt["resolved_path"])

        if read_err is not None or before_data is None:
            has_errors = True
            cls_info = _classify_target_hook_status(
                desired=desired,
                exists=exists,
                valid_json=False,
                read_err=read_err or "invalid_json",
                script_exists=script_exists,
                matched_events=[],
                missing_events=[spec["event"] for spec in desired],
                modified_entries=[],
                manifest_target=m_target,
            )
            tplan = {
                **tgt,
                "exists": exists,
                "valid_json": False,
                "error": read_err or "invalid_json",
                "original_sha256": orig_sha,
                "script_path": str(script_path),
                "script_exists": script_exists,
                "desired_count": len(desired),
                "matched_count": 0,
                "needs_modify": False,
                "manifest_tracked": m_target is not None,
                **cls_info,
                "counts": {
                    "matched": 0,
                    "to_add": 0,
                    "to_update": 0,
                    "preserved_third_party": 0,
                },
                "entries": [],
                "diff_text": "",
            }
            target_plans.append(tplan)
            summary_lines.append(_format_plan_summary_line(tplan))
            continue

        updated_data, counts, entry_statuses = _compute_updated_data_for_apply(
            t_cli, before_data, desired
        )
        matched_events = [
            e["event"] for e in entry_statuses if e["action"] == "matched"
        ]
        missing_events = [
            e["event"] for e in entry_statuses if e["action"] == "add"
        ]
        modified_entries = [
            {"event": e["event"], "expected_sha256": e["entry_sha256"]}
            for e in entry_statuses
            if e["action"] == "update"
        ]
        cls_info = _classify_target_hook_status(
            desired=desired,
            exists=exists,
            valid_json=True,
            read_err=None,
            script_exists=script_exists,
            matched_events=matched_events,
            missing_events=missing_events,
            modified_entries=modified_entries,
            manifest_target=m_target,
        )
        needs_modify = (counts["to_add"] > 0) or (counts["to_update"] > 0)
        if needs_modify:
            after_text = json.dumps(updated_data, ensure_ascii=False, indent=2) + "\n"
            diff_text = _unified_diff(tgt["resolved_path"], before_text, after_text)
            files_to_modify += 1
        else:
            after_text = before_text
            diff_text = ""

        for k in agg_counts:
            agg_counts[k] += counts[k]

        tplan = {
            **tgt,
            "exists": exists,
            "valid_json": True,
            "error": None,
            "original_sha256": orig_sha,
            "script_path": str(script_path),
            "script_exists": script_exists,
            "desired_count": len(desired),
            "matched_count": len(matched_events),
            "matched_events": matched_events,
            "missing_events": missing_events,
            "modified_entries": modified_entries,
            "needs_modify": needs_modify,
            "manifest_tracked": m_target is not None,
            **cls_info,
            "counts": counts,
            "entries": entry_statuses,
            "diff_text": diff_text,
            "_before_data": before_data,
            "_updated_data": updated_data,
        }
        target_plans.append(tplan)
        summary_lines.append(_format_plan_summary_line(tplan))

    notes: list[str] = []
    if not runtime_check["ok"]:
        notes.extend(runtime_check["errors"])
    if any(t["cli"] == "codex" and t["needs_modify"] for t in target_plans):
        notes.append(CODEX_TRUST_REMINDER)
    summary_lines.append(f"Files to modify: {files_to_modify}")

    clean_targets = [
        {k: v for k, v in tp.items() if not k.startswith("_")}
        for tp in target_plans
    ]
    preview_hash = _compute_hooks_preview_hash(
        selected_clis=selected_clis,
        runtime_dir=eff_rt,
        python_exe=eff_py,
        target_plans=clean_targets,
    )
    unadopted_total = sum(int(t.get("unadopted_count") or 0) for t in clean_targets)
    return {
        "ok": not has_errors,
        "dry_run": True,
        "files_written": 0,
        "selected_clis": list(selected_clis),
        "preview_hash": preview_hash,
        "runtime_ready": runtime_check["ok"],
        "runtime_errors": list(runtime_check["errors"]),
        "python_probe": runtime_check["python_probe"],
        "config_dir": str(cfg_dir),
        "runtime_dir": str(eff_rt),
        "python_executable": eff_py,
        "python_discovered": discovered_py is not None,
        "manifest_path": str(cfg_dir / HOOKS_INSTALL_FILENAME),
        "manifest_exists": manifest_exists,
        "status": _aggregate_hooks_status(clean_targets),
        "unadopted_count": unadopted_total,
        "adoptable": any(bool(t.get("adoptable")) for t in clean_targets),
        "counts": agg_counts,
        "files_to_modify": files_to_modify,
        "expected_sha256": expected_sha256_map,
        "targets": clean_targets,
        "summary_lines": summary_lines,
        "notes": notes,
        "_internal_targets": target_plans,
    }


def apply_hooks(
    *,
    cli: str | None = None,
    clis: Sequence[str] | None = None,
    adopt_existing: bool = False,
    expected_sha256: str | Mapping[str, str | None] | None = None,
    preview_hash: str | None = None,
    config_dir: str | Path | None = None,
    runtime_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    state: dict[str, Any] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], list[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    claude_settings: str | Path | None = None,
    codex_hooks: str | Path | None = None,
    agy_hooks: str | Path | Sequence[str | Path] | None = None,
    _before_write_cb: Callable[[Path], None] | None = None,
) -> dict[str, Any]:
    """Apply managed hook entries atomically after verifying runtime/interpreter, preview hash, and human caller."""
    em = os.environ if env is None else env
    selected_clis = _normalize_selected_clis(cli=cli, clis=clis)
    raw_expected_str = (
        expected_sha256
        if isinstance(expected_sha256, str)
        else (
            json.dumps(dict(expected_sha256), ensure_ascii=False)
            if expected_sha256 is not None
            else ""
        )
    )
    clean_preview_hash = (
        str(preview_hash).strip()
        if isinstance(preview_hash, str) and preview_hash.strip()
        else ""
    )
    first_agy_hook = (
        agy_hooks[0]
        if isinstance(agy_hooks, (list, tuple)) and agy_hooks
        else (agy_hooks if isinstance(agy_hooks, (str, Path)) else None)
    )
    target_label, digest, op_digest = build_hooks_apply_digests(
        clis=selected_clis,
        adopt_existing=bool(adopt_existing),
        expected_sha256=raw_expected_str,
        preview_hash=clean_preview_hash,
        claude_settings=claude_settings,
        codex_hooks=codex_hooks,
        agy_hooks=first_agy_hook,
        runtime_dir=runtime_dir,
        config_dir=config_dir,
    )
    caller_ident = _require_human_caller(
        action="hooks_apply",
        target=target_label,
        content_digest=digest,
        operation_digest=op_digest,
        env=em,
        state=state,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
    )

    expected_map = _normalize_expected_sha256_arg(expected_sha256)
    plan = plan_hooks(
        clis=selected_clis,
        config_dir=config_dir,
        runtime_dir=runtime_dir,
        env=em,
        claude_settings=claude_settings,
        codex_hooks=codex_hooks,
        agy_hooks=agy_hooks,
    )
    if not plan["runtime_ready"]:
        return {
            "ok": False,
            "error": "runtime_or_interpreter_missing",
            "message": "; ".join(plan["runtime_errors"])
            or "Python >= 3.11 interpreter or hook scripts are missing or unrunnable; zero CLI configs written.",
            "runtime_errors": plan["runtime_errors"],
            "python_probe": plan["python_probe"],
            "caller_identity": caller_ident,
            "files_written": 0,
            "written_paths": [],
            "targets": plan["targets"],
        }
    if not plan["ok"]:
        return {
            "ok": False,
            "error": "invalid_target_file",
            "message": "One or more target hook files could not be parsed as valid JSON.",
            "caller_identity": caller_ident,
            "files_written": 0,
            "targets": plan["targets"],
        }
    if clean_preview_hash and clean_preview_hash != plan["preview_hash"]:
        return {
            "ok": False,
            "error": "preview_hash_mismatch",
            "message": (
                "Hooks preview is stale or does not match current target files/selection; "
                "re-run preview before applying."
            ),
            "expected_preview_hash": clean_preview_hash,
            "actual_preview_hash": plan["preview_hash"],
            "caller_identity": caller_ident,
            "files_written": 0,
            "written_paths": [],
            "targets": plan["targets"],
        }

    cfg_dir = Path(plan["config_dir"])
    manifest_path = cfg_dir / HOOKS_INSTALL_FILENAME
    internal_targets: list[dict[str, Any]] = plan["_internal_targets"]

    # Up-front check against caller's expected SHA-256 before modifying any file
    for tp in internal_targets:
        has_exp, exp_sha = _lookup_expected_sha256(
            expected_map,
            cli=tp["cli"],
            target_path=tp["target_path"],
            resolved_path=tp["resolved_path"],
        )
        if has_exp and exp_sha != tp["original_sha256"]:
            return {
                "ok": False,
                "error": "concurrent_modification",
                "message": (
                    f"Target hook file changed since preview: {tp['resolved_path']} "
                    f"(expected={exp_sha!r}, actual={tp['original_sha256']!r})"
                ),
                "target_path": tp["target_path"],
                "resolved_path": tp["resolved_path"],
                "caller_identity": caller_ident,
                "files_written": 0,
            }

    manifest, manifest_exists, _ = _read_manifest(cfg_dir)
    new_targets_map: dict[str, dict[str, Any]] = {}
    for mt in manifest.get("targets", []):
        if isinstance(mt, dict) and isinstance(mt.get("resolved_path"), str):
            new_targets_map[_norm_path_key(mt["resolved_path"])] = copy.deepcopy(mt)

    backup_dir: Path | None = None
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    files_written = 0
    written_paths: list[str] = []
    backup_files: list[str] = []
    manifest_written = False
    now = utc_now_iso()

    for idx, tp in enumerate(internal_targets):
        res_path = Path(tp["resolved_path"])
        res_key = _norm_path_key(tp["resolved_path"])
        if not tp["needs_modify"]:
            continue

        if tp["exists"]:
            if backup_dir is None:
                backup_dir = cfg_dir.parent / "backups" / f"hooks-{stamp}"
            bpath = _create_hooks_backup(backup_dir, tp["cli"], idx, res_path)
            if bpath is not None:
                backup_files.append(str(bpath))

        if _before_write_cb is not None:
            _before_write_cb(res_path)

        live_sha = _current_file_sha256(res_path)
        if live_sha != tp["original_sha256"]:
            return {
                "ok": False,
                "error": "concurrent_modification",
                "message": (
                    f"Concurrent modification detected right before writing {res_path} "
                    f"(planned={tp['original_sha256']!r}, live={live_sha!r})"
                ),
                "target_path": tp["target_path"],
                "resolved_path": tp["resolved_path"],
                "caller_identity": caller_ident,
                "files_written": files_written,
                "written_paths": written_paths,
                "manifest_written": manifest_written,
                "manifest_path": str(manifest_path),
                "backup_dir": str(backup_dir) if backup_dir else None,
            }

        atomic_write_json(res_path, tp["_updated_data"])
        _verify_written_json_file(
            res_path,
            cli=tp["cli"],
            expected_data=tp["_updated_data"],
            required_entries=tp["entries"],
            preserved_before_data=tp["_before_data"],
        )
        files_written += 1
        written_paths.append(str(res_path))

        # Incremental ownership manifest flush right after each successful file write (R5)
        rec, _ = _build_manifest_record_for_target(
            tp,
            new_targets_map.get(res_key),
            adopt_existing=adopt_existing,
            now=now,
        )
        new_targets_map[res_key] = rec
        _write_hooks_manifest_atomic(manifest_path, new_targets_map, now=now)
        manifest_written = True

    # Ensure manifest also tracks unchanged/adopted targets in this selection
    tail_changed = False
    for tp in internal_targets:
        res_key = _norm_path_key(tp["resolved_path"])
        if tp["needs_modify"]:
            continue
        rec, changed = _build_manifest_record_for_target(
            tp,
            new_targets_map.get(res_key),
            adopt_existing=adopt_existing,
            now=now,
        )
        if changed:
            new_targets_map[res_key] = rec
            tail_changed = True

    if tail_changed or (not manifest_exists and not manifest_written):
        _write_hooks_manifest_atomic(manifest_path, new_targets_map, now=now)
        manifest_written = True

    notes: list[str] = []
    if any(t["cli"] == "codex" for t in internal_targets):
        notes.append(CODEX_TRUST_REMINDER)

    return {
        "ok": True,
        "applied": True,
        "selected_clis": list(selected_clis),
        "preview_hash": plan["preview_hash"],
        "caller_identity": caller_ident,
        "files_written": files_written,
        "written_paths": written_paths,
        "manifest_written": manifest_written,
        "manifest_path": str(manifest_path),
        "backup_dir": str(backup_dir) if backup_dir else None,
        "backup_files": backup_files,
        "counts": plan["counts"],
        "targets": plan["targets"],
        "notes": notes,
    }


def _inspect_codex_trust_readonly(
    codex_hooks_path: Path,
    *,
    desired_command: str | None = None,
) -> dict[str, Any]:
    """Read-only inspection of Codex config.toml trust status; never writes config.toml."""
    config_toml = codex_hooks_path.parent / "config.toml"
    if not codex_hooks_path.is_file():
        return {"status": "unknown", "reason": "codex_hooks_missing", "config_toml": str(config_toml)}
    if not config_toml.exists():
        return {"status": "unknown", "reason": "config_toml_missing", "config_toml": str(config_toml)}
    try:
        raw_text = config_toml.read_text(encoding="utf-8-sig")
    except (OSError, UnicodeDecodeError) as exc:
        return {
            "status": "unknown",
            "reason": f"config_toml_read_error: {exc}",
            "config_toml": str(config_toml),
        }
    try:
        parsed_toml = tomllib.loads(raw_text)
    except tomllib.TOMLDecodeError as exc:
        return {
            "status": "unknown",
            "reason": f"config_toml_parse_error: {exc}",
            "config_toml": str(config_toml),
        }
    if not isinstance(parsed_toml, dict):
        return {"status": "unknown", "reason": "config_toml_non_dict", "config_toml": str(config_toml)}

    hooks_tbl = parsed_toml.get("hooks")
    state_tbl = hooks_tbl.get("state") if isinstance(hooks_tbl, dict) else None
    if state_tbl is None:
        return {"status": "untrusted", "reason": "no_hooks_state_section", "config_toml": str(config_toml)}
    if not isinstance(state_tbl, dict):
        return {"status": "unknown", "reason": "invalid_hooks_state_type", "config_toml": str(config_toml)}

    norm_hooks_file = _norm_path_key(resolve_final_path(codex_hooks_path))
    norm_hooks_raw = _norm_path_key(codex_hooks_path)
    blocks: list[tuple[str, dict[str, Any]]] = []

    def _collect_blocks(prefix: str, node: Any) -> None:
        if not isinstance(node, dict):
            return
        has_trust_fields = any(
            k in node for k in ("trusted_hash", "trusted", "status", "enabled", "command", "path", "hooks_path", "file", "script_path", "hook_path")
        )
        if has_trust_fields:
            blocks.append((prefix, node))
        for k, v in node.items():
            if isinstance(v, dict):
                child_key = f"{prefix}.{k}" if prefix else str(k)
                _collect_blocks(child_key, v)

    _collect_blocks("", state_tbl)

    def _strip_key_suffix(raw_k: str) -> str:
        cleaned = re.sub(r"(?:#hooks\[\d+\])?:[a-z0-9_]+:\d+:\d+$", "", raw_k.strip(), flags=re.IGNORECASE)
        return _norm_path_key(cleaned) if re.match(r"^(?:[a-zA-Z]:[\\/]|\\\\|/)", cleaned) else cleaned.replace("\\", "/").lower()

    def _matches_target(k: str, fields: Mapping[str, Any]) -> bool:
        k_norm = _strip_key_suffix(k)
        if k_norm in (norm_hooks_file, norm_hooks_raw):
            return True
        for fkey in ("path", "hooks_path", "file"):
            fval = fields.get(fkey)
            if isinstance(fval, str) and _strip_key_suffix(fval) in (norm_hooks_file, norm_hooks_raw):
                return True
        for skey in ("script_path", "hook_path"):
            sval = fields.get(skey)
            if isinstance(sval, str) and "codex_hook.py" in sval.lower():
                return True
        cmd_val = fields.get("command")
        if isinstance(cmd_val, str):
            if desired_command and cmd_val.strip() == desired_command.strip():
                return True
            if _is_loa_command_for_cli(cmd_val, "codex"):
                return True
        return False

    matching = [(k, f) for k, f in blocks if _matches_target(k, f)]
    if not matching:
        return {"status": "untrusted", "reason": "no_matching_trust_entry", "config_toml": str(config_toml)}

    saw_unknown = False
    for _k, fields in matching:
        if fields.get("enabled") is False or fields.get("trusted") is False:
            return {"status": "untrusted", "reason": "explicitly_disabled_or_untrusted", "config_toml": str(config_toml)}
        status_val = fields.get("status")
        if isinstance(status_val, str):
            low = status_val.strip().lower()
            if low == "trusted":
                return {"status": "trusted", "reason": "status_trusted", "config_toml": str(config_toml)}
            if low in ("untrusted", "denied", "disabled"):
                return {"status": "untrusted", "reason": f"status_{low}", "config_toml": str(config_toml)}
        th = fields.get("trusted_hash")
        if isinstance(th, str):
            if _SHA256_HEX_RE.match(th.strip()):
                return {"status": "trusted", "reason": "trusted_hash_present", "config_toml": str(config_toml)}
            saw_unknown = True
        if fields.get("trusted") is True:
            return {"status": "trusted", "reason": "trusted_true", "config_toml": str(config_toml)}
        saw_unknown = True

    if saw_unknown:
        return {"status": "unknown", "reason": "unrecognized_trust_schema", "config_toml": str(config_toml)}
    return {"status": "untrusted", "reason": "no_positive_trust_entry", "config_toml": str(config_toml)}


def doctor_hooks(
    *,
    cli: str | None = None,
    config_dir: str | Path | None = None,
    runtime_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    claude_settings: str | Path | None = None,
    codex_hooks: str | Path | None = None,
    agy_hooks: str | Path | Sequence[str | Path] | None = None,
) -> dict[str, Any]:
    """Inspect hook file presence, JSON validity, entry match status, and Codex trust."""
    em = os.environ if env is None else env
    bundle = load_config_bundle(config_dir)
    cfg_dir = Path(bundle["config_dir"])
    profile = bundle["profile"]
    eff_rt, eff_py, discovered_py = _resolve_hooks_runtime_and_python(
        profile, runtime_dir=runtime_dir, env=em
    )

    resolved_targets = resolve_hook_targets(
        profile,
        cli=cli,
        env=em,
        claude_settings=claude_settings,
        codex_hooks=codex_hooks,
        agy_hooks=agy_hooks,
    )
    manifest, manifest_exists, manifest_err = _read_manifest(cfg_dir)

    target_reports: list[dict[str, Any]] = []
    all_healthy = True

    for tgt in resolved_targets:
        t_cli = tgt["cli"]
        res_path = Path(tgt["resolved_path"])
        desired = build_desired_hook_entries(
            t_cli, runtime_dir=eff_rt, python_exe=eff_py
        )
        script_path = Path(desired[0]["script_path"])
        script_exists = script_path.is_file()

        exists, raw_bytes, _text, data, read_err = _read_target_file_state(res_path)
        valid_json = read_err is None and data is not None
        orig_sha = _bytes_sha256(raw_bytes)

        matched_events, missing_events, modified_entries, third_party_count = (
            _inspect_target_entries(
                t_cli,
                data if valid_json else None,
                desired,
            )
        )

        m_target = _find_manifest_target(manifest, tgt["resolved_path"])
        cls_info = _classify_target_hook_status(
            desired=desired,
            exists=exists,
            valid_json=valid_json,
            read_err=read_err,
            script_exists=script_exists,
            matched_events=matched_events,
            missing_events=missing_events,
            modified_entries=modified_entries,
            manifest_target=m_target,
        )

        trust_info: dict[str, Any] | None = None
        if t_cli == "codex":
            trust_info = _inspect_codex_trust_readonly(
                res_path, desired_command=desired[0]["command"]
            )

        target_healthy = bool(cls_info["healthy"])
        if not target_healthy:
            all_healthy = False

        report: dict[str, Any] = {
            **tgt,
            "file_exists": exists,
            "valid_json": valid_json,
            "error": read_err,
            "original_sha256": orig_sha,
            "script_path": str(script_path),
            "script_exists": script_exists,
            "desired_count": len(desired),
            "matched_count": len(matched_events),
            "matched_events": matched_events,
            "missing_events": missing_events,
            "modified_entries": modified_entries,
            "third_party_count": third_party_count,
            "manifest_tracked": m_target is not None,
            **cls_info,
        }
        if trust_info is not None:
            report["trust_status"] = trust_info["status"]
            report["trust_detail"] = trust_info
        target_reports.append(report)

    unadopted_total = sum(int(t.get("unadopted_count") or 0) for t in target_reports)
    unadopted_targets = [
        t["cli"] for t in target_reports if t.get("status") == "installed_unadopted"
    ]
    return {
        "ok": True,
        "healthy": all_healthy,
        "status": _aggregate_hooks_status(target_reports),
        "unadopted_count": unadopted_total,
        "installed_unadopted_targets": unadopted_targets,
        "adoptable": any(bool(t.get("adoptable")) for t in target_reports),
        "config_dir": str(cfg_dir),
        "runtime_dir": str(eff_rt),
        "python_executable": eff_py,
        "python_exists": Path(eff_py).is_file(),
        "python_discovered": discovered_py is not None,
        "manifest_path": str(cfg_dir / HOOKS_INSTALL_FILENAME),
        "manifest_exists": manifest_exists,
        "manifest_error": manifest_err,
        "targets": target_reports,
    }


def _plan_remove_targets(
    *,
    cli: str | None,
    clis: Sequence[str] | None = None,
    config_dir: str | Path | None,
    env: Mapping[str, str],
    claude_settings: str | Path | None,
    codex_hooks: str | Path | None,
    agy_hooks: str | Path | Sequence[str | Path] | None,
    include_manifest_targets: bool = True,
) -> dict[str, Any]:
    selected_clis = _normalize_selected_clis(cli=cli, clis=clis)
    bundle = load_config_bundle(config_dir)
    cfg_dir = Path(bundle["config_dir"])
    profile = bundle["profile"]
    resolved_targets = resolve_hook_targets(
        profile,
        clis=selected_clis,
        env=env,
        claude_settings=claude_settings,
        codex_hooks=codex_hooks,
        agy_hooks=agy_hooks,
    )
    manifest, manifest_exists, manifest_err = _read_manifest(cfg_dir)

    # Also include previously recorded homes from hooks-install.json unless explicit path overrides were passed
    has_explicit_override = bool(claude_settings or codex_hooks or agy_hooks)
    if include_manifest_targets and not has_explicit_override and isinstance(manifest.get("targets"), list):
        seen_keys = {
            (t["cli"], _norm_path_key(t["resolved_path"]))
            for t in resolved_targets
        }
        for mt in manifest["targets"]:
            if not isinstance(mt, dict):
                continue
            m_cli = str(mt.get("cli") or "").strip().lower()
            m_res = str(mt.get("resolved_path") or "").strip()
            m_tgt = str(mt.get("target_path") or m_res).strip()
            if m_cli not in selected_clis or not m_res:
                continue
            k = (m_cli, _norm_path_key(m_res))
            if k in seen_keys:
                continue
            seen_keys.add(k)
            resolved_targets.append(
                {
                    "cli": m_cli,
                    "target_path": m_tgt,
                    "resolved_path": m_res,
                    "alias_paths": [],
                    "deduplicated_count": 0,
                    "from_manifest_history": True,
                }
            )

    target_plans: list[dict[str, Any]] = []
    expected_sha256_map: dict[str, str | None] = {}
    has_errors = False
    files_to_modify = 0
    summary_lines: list[str] = []

    for tgt in resolved_targets:
        t_cli = tgt["cli"]
        res_path = Path(tgt["resolved_path"])
        exists, raw_bytes, before_text, before_data, read_err = _read_target_file_state(
            res_path
        )
        orig_sha = _bytes_sha256(raw_bytes)
        expected_sha256_map[tgt["resolved_path"]] = orig_sha

        m_target = _find_manifest_target(manifest, tgt["resolved_path"])
        m_entries = (
            list(m_target.get("entries", []))
            if isinstance(m_target, dict) and isinstance(m_target.get("entries"), list)
            else []
        )

        if read_err is not None or before_data is None:
            has_errors = True
            tplan = {
                **tgt,
                "exists": exists,
                "valid_json": False,
                "error": read_err or "invalid_json",
                "original_sha256": orig_sha,
                "needs_modify": False,
                "removed": [],
                "skipped_modified": [],
                "skipped_preexisting": [],
                "already_absent": [],
                "preserved_third_party": 0,
                "remaining_manifest_entries": m_entries,
                "diff_text": "",
            }
            target_plans.append(tplan)
            summary_lines.append(f"{t_cli:<10} error={tplan['error']} ({tgt['resolved_path']})")
            continue

        updated = copy.deepcopy(before_data)
        removed: list[dict[str, Any]] = []
        skipped_modified: list[dict[str, Any]] = []
        skipped_preexisting: list[dict[str, Any]] = []
        already_absent: list[dict[str, Any]] = []
        remaining_manifest_entries: list[dict[str, Any]] = []
        removed_shas: list[str] = []

        container_key = "lordofagent" if t_cli == "agy" else "hooks"
        container = updated.get(container_key)

        for ment in m_entries:
            if not isinstance(ment, dict):
                continue
            ev = str(ment.get("event") or "")
            m_sha = str(ment.get("entry_sha256") or "")
            m_cmd = str(ment.get("command") or "")
            m_matcher = ment.get("matcher")
            ownership = str(ment.get("ownership") or "preexisting")

            if ownership != "managed":
                skipped_preexisting.append(
                    {
                        "event": ev,
                        "matcher": m_matcher,
                        "command": m_cmd,
                        "entry_sha256": m_sha,
                        "ownership": ownership,
                    }
                )
                remaining_manifest_entries.append(copy.deepcopy(ment))
                continue

            ev_list = (
                container.get(ev)
                if isinstance(container, dict) and isinstance(container.get(ev), list)
                else None
            )
            if ev_list is None:
                already_absent.append(
                    {"event": ev, "matcher": m_matcher, "entry_sha256": m_sha}
                )
                continue

            exact_idx = None
            for idx, item in enumerate(ev_list):
                if isinstance(item, Mapping) and _canonical_json_sha256(item) == m_sha:
                    exact_idx = idx
                    break

            if exact_idx is not None:
                ev_list.pop(exact_idx)
                if not ev_list:
                    container.pop(ev, None)
                removed.append(
                    {
                        "event": ev,
                        "matcher": m_matcher,
                        "command": m_cmd,
                        "entry_sha256": m_sha,
                    }
                )
                removed_shas.append(m_sha)
                continue

            # Check if user modified the LOA entry in this event
            mod_item = None
            for item in ev_list:
                if _is_loa_group_entry(item, t_cli):
                    mod_item = item
                    break
                if (
                    isinstance(item, Mapping)
                    and m_cmd
                    and json.dumps(item, ensure_ascii=False).find(m_cmd) >= 0
                ):
                    mod_item = item
                    break

            if mod_item is not None:
                actual_sha = _canonical_json_sha256(mod_item)
                expected_pretty = json.dumps(
                    ment.get("desired_item")
                    if isinstance(ment.get("desired_item"), dict)
                    else {"event": ev, "matcher": m_matcher, "command": m_cmd},
                    ensure_ascii=False,
                    indent=2,
                ) + "\n"
                actual_pretty = json.dumps(mod_item, ensure_ascii=False, indent=2) + "\n"
                entry_diff = _unified_diff(f"{tgt['resolved_path']}#{ev}", expected_pretty, actual_pretty)
                skipped_modified.append(
                    {
                        "event": ev,
                        "matcher": m_matcher,
                        "command": m_cmd,
                        "expected_sha256": m_sha,
                        "actual_sha256": actual_sha,
                        "diff": entry_diff,
                        "details": "Hook entry on disk was modified since installation and was preserved.",
                        "current_entry": copy.deepcopy(mod_item),
                    }
                )
                remaining_manifest_entries.append(copy.deepcopy(ment))
            else:
                already_absent.append(
                    {"event": ev, "matcher": m_matcher, "entry_sha256": m_sha}
                )

        if isinstance(container, dict) and not container:
            updated.pop(container_key, None)
            if (
                t_cli == "codex"
                and updated.get("description") == CODEX_DEFAULT_DESCRIPTION
            ):
                updated.pop("description", None)

        needs_modify = len(removed) > 0
        if needs_modify:
            after_text = json.dumps(updated, ensure_ascii=False, indent=2) + "\n"
            diff_text = _unified_diff(tgt["resolved_path"], before_text, after_text)
            files_to_modify += 1
        else:
            diff_text = ""

        tp_count = _count_third_party_entries(t_cli, updated)
        tplan = {
            **tgt,
            "exists": exists,
            "valid_json": True,
            "error": None,
            "original_sha256": orig_sha,
            "needs_modify": needs_modify,
            "removed": removed,
            "skipped_modified": skipped_modified,
            "skipped_preexisting": skipped_preexisting,
            "already_absent": already_absent,
            "preserved_third_party": tp_count,
            "remaining_manifest_entries": remaining_manifest_entries,
            "diff_text": diff_text,
            "_before_data": before_data,
            "_updated_data": updated,
            "_removed_shas": removed_shas,
        }
        target_plans.append(tplan)
        summary_lines.append(
            f"{t_cli:<10} remove={len(removed)}, skipped_modified={len(skipped_modified)}, "
            f"skipped_preexisting={len(skipped_preexisting)}, third_party={tp_count} ({tgt['resolved_path']})"
        )

    return {
        "ok": not has_errors,
        "config_dir": str(cfg_dir),
        "manifest_path": str(cfg_dir / HOOKS_INSTALL_FILENAME),
        "manifest_exists": manifest_exists,
        "manifest_error": manifest_err,
        "files_to_modify": files_to_modify,
        "expected_sha256": expected_sha256_map,
        "summary_lines": summary_lines,
        "targets": [
            {k: v for k, v in tp.items() if not k.startswith("_")}
            for tp in target_plans
        ],
        "_internal_targets": target_plans,
    }


def remove_hooks(
    *,
    cli: str | None = None,
    clis: Sequence[str] | None = None,
    dry_run: bool = False,
    expected_sha256: str | Mapping[str, str | None] | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    state: dict[str, Any] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], list[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    claude_settings: str | Path | None = None,
    codex_hooks: str | Path | None = None,
    agy_hooks: str | Path | Sequence[str | Path] | None = None,
    include_manifest_targets: bool = True,
    _before_write_cb: Callable[[Path], None] | None = None,
) -> dict[str, Any]:
    """Remove only unmodified manifest-tracked managed hook entries (or preview via dry_run)."""
    em = os.environ if env is None else env
    selected_clis = _normalize_selected_clis(cli=cli, clis=clis)
    target_label = (
        selected_clis[0]
        if len(selected_clis) == 1
        else ("all" if selected_clis == SUPPORTED_CLIS else ",".join(selected_clis))
    )
    caller_ident: dict[str, Any] | None = None
    if not dry_run:
        raw_expected_str = (
            expected_sha256
            if isinstance(expected_sha256, str)
            else (
                json.dumps(dict(expected_sha256), ensure_ascii=False)
                if expected_sha256 is not None
                else ""
            )
        )
        first_agy_rm = (
            agy_hooks[0]
            if isinstance(agy_hooks, (list, tuple)) and agy_hooks
            else (agy_hooks if isinstance(agy_hooks, (str, Path)) else None)
        )
        target_label, digest, op_digest = build_hooks_remove_digests(
            clis=selected_clis,
            expected_sha256=raw_expected_str,
            claude_settings=claude_settings,
            codex_hooks=codex_hooks,
            agy_hooks=first_agy_rm,
            config_dir=config_dir,
            include_manifest_targets=include_manifest_targets,
        )
        caller_ident = _require_human_caller(
            action="hooks_remove",
            target=target_label,
            content_digest=digest,
            operation_digest=op_digest,
            env=em,
            state=state,
            proc_map=proc_map,
            get_ancestors=get_ancestors,
            cmdline_fn=cmdline_fn,
            ui_verify_fn=ui_verify_fn,
        )

    expected_map = _normalize_expected_sha256_arg(expected_sha256)
    plan = _plan_remove_targets(
        cli=None,
        clis=selected_clis,
        config_dir=config_dir,
        env=em,
        claude_settings=claude_settings,
        codex_hooks=codex_hooks,
        agy_hooks=agy_hooks,
        include_manifest_targets=include_manifest_targets,
    )

    all_removed: list[dict[str, Any]] = []
    all_skipped_modified: list[dict[str, Any]] = []
    all_skipped_preexisting: list[dict[str, Any]] = []
    for t in plan["targets"]:
        for r in t["removed"]:
            all_removed.append({"cli": t["cli"], "target_path": t["target_path"], **r})
        for sm in t["skipped_modified"]:
            all_skipped_modified.append({"cli": t["cli"], "target_path": t["target_path"], **sm})
        for sp in t["skipped_preexisting"]:
            all_skipped_preexisting.append({"cli": t["cli"], "target_path": t["target_path"], **sp})

    if dry_run:
        return {
            "ok": plan["ok"],
            "dry_run": True,
            "applied": False,
            "files_written": 0,
            "files_to_modify": plan["files_to_modify"],
            "config_dir": plan["config_dir"],
            "manifest_path": plan["manifest_path"],
            "expected_sha256": plan["expected_sha256"],
            "removed": all_removed,
            "skipped_modified": all_skipped_modified,
            "skipped_preexisting": all_skipped_preexisting,
            "targets": plan["targets"],
            "summary_lines": plan["summary_lines"],
        }

    if not plan["ok"]:
        return {
            "ok": False,
            "error": "invalid_target_file",
            "message": "One or more target hook files could not be parsed as valid JSON.",
            "caller_identity": caller_ident,
            "files_written": 0,
            "targets": plan["targets"],
        }

    internal_targets: list[dict[str, Any]] = plan["_internal_targets"]
    for tp in internal_targets:
        has_exp, exp_sha = _lookup_expected_sha256(
            expected_map,
            cli=tp["cli"],
            target_path=tp["target_path"],
            resolved_path=tp["resolved_path"],
        )
        if has_exp and exp_sha != tp["original_sha256"]:
            return {
                "ok": False,
                "error": "concurrent_modification",
                "message": (
                    f"Target hook file changed since preview: {tp['resolved_path']} "
                    f"(expected={exp_sha!r}, actual={tp['original_sha256']!r})"
                ),
                "target_path": tp["target_path"],
                "resolved_path": tp["resolved_path"],
                "caller_identity": caller_ident,
                "files_written": 0,
            }

    cfg_dir = Path(plan["config_dir"])
    manifest_path = cfg_dir / HOOKS_INSTALL_FILENAME
    manifest, manifest_exists, _ = _read_manifest(cfg_dir)
    new_targets_map: dict[str, dict[str, Any]] = {}
    for mt in manifest.get("targets", []):
        if isinstance(mt, dict) and isinstance(mt.get("resolved_path"), str):
            new_targets_map[_norm_path_key(mt["resolved_path"])] = mt

    backup_dir: Path | None = None
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    files_written = 0
    written_paths: list[str] = []
    backup_files: list[str] = []
    now = utc_now_iso()

    for idx, tp in enumerate(internal_targets):
        res_path = Path(tp["resolved_path"])
        if not tp["needs_modify"]:
            continue

        if tp["exists"]:
            if backup_dir is None:
                backup_dir = cfg_dir.parent / "backups" / f"hooks-{stamp}"
            bpath = _create_hooks_backup(backup_dir, tp["cli"], idx, res_path)
            if bpath is not None:
                backup_files.append(str(bpath))

        if _before_write_cb is not None:
            _before_write_cb(res_path)

        live_sha = _current_file_sha256(res_path)
        if live_sha != tp["original_sha256"]:
            return {
                "ok": False,
                "error": "concurrent_modification",
                "message": (
                    f"Concurrent modification detected right before removing from {res_path} "
                    f"(planned={tp['original_sha256']!r}, live={live_sha!r})"
                ),
                "target_path": tp["target_path"],
                "resolved_path": tp["resolved_path"],
                "caller_identity": caller_ident,
                "files_written": files_written,
                "written_paths": written_paths,
                "backup_dir": str(backup_dir) if backup_dir else None,
            }

        atomic_write_json(res_path, tp["_updated_data"])
        _verify_written_json_file(
            res_path,
            cli=tp["cli"],
            expected_data=tp["_updated_data"],
            removed_sha256s=tp["_removed_shas"],
            preserved_before_data=tp["_before_data"],
        )
        files_written += 1
        written_paths.append(str(res_path))

        # Incremental manifest update after each successful removal
        res_key = _norm_path_key(tp["resolved_path"])
        rem_entries = tp["remaining_manifest_entries"]
        if rem_entries:
            new_targets_map[res_key] = {
                "cli": tp["cli"],
                "target_path": tp["target_path"],
                "resolved_path": tp["resolved_path"],
                "updated_at": now,
                "entries": rem_entries,
            }
        else:
            new_targets_map.pop(res_key, None)
        if manifest_exists:
            _write_hooks_manifest_atomic(manifest_path, new_targets_map, now=now)

    # Update manifest entries for any remaining non-modified targets
    manifest_changed = files_written > 0
    for tp in internal_targets:
        if tp["needs_modify"]:
            continue
        res_key = _norm_path_key(tp["resolved_path"])
        rem_entries = tp["remaining_manifest_entries"]
        prev_rec = new_targets_map.get(res_key)
        if rem_entries:
            if prev_rec is None or prev_rec.get("entries") != rem_entries:
                manifest_changed = True
                new_targets_map[res_key] = {
                    "cli": tp["cli"],
                    "target_path": tp["target_path"],
                    "resolved_path": tp["resolved_path"],
                    "updated_at": now,
                    "entries": rem_entries,
                }
        elif res_key in new_targets_map:
            manifest_changed = True
            new_targets_map.pop(res_key, None)

    manifest_written = False
    if manifest_exists and manifest_changed:
        _write_hooks_manifest_atomic(manifest_path, new_targets_map, now=now)
        manifest_written = True

    return {
        "ok": True,
        "dry_run": False,
        "applied": True,
        "caller_identity": caller_ident,
        "files_written": files_written,
        "written_paths": written_paths,
        "manifest_written": manifest_written,
        "manifest_path": str(manifest_path),
        "backup_dir": str(backup_dir) if backup_dir else None,
        "backup_files": backup_files,
        "removed": all_removed,
        "skipped_modified": all_skipped_modified,
        "skipped_preexisting": all_skipped_preexisting,
        "targets": plan["targets"],
        "summary_lines": plan["summary_lines"],
    }


def adopt_hooks(
    *,
    cli: str | None = None,
    apply: bool = False,
    expected_sha256: str | Mapping[str, str | None] | None = None,
    config_dir: str | Path | None = None,
    runtime_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    state: dict[str, Any] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], list[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[[str, str, str, str, str], dict[str, Any] | None] | None = None,
    claude_settings: str | Path | None = None,
    codex_hooks: str | Path | None = None,
    agy_hooks: str | Path | Sequence[str | Path] | None = None,
    _before_write_cb: Callable[[Path], None] | None = None,
) -> dict[str, Any]:
    """Adopt matching legacy CLI hooks into hooks-install.json without editing CLI hook files."""
    em = os.environ if env is None else env
    caller_ident: dict[str, Any] | None = None
    if apply:
        raw_expected_str = (
            expected_sha256
            if isinstance(expected_sha256, str)
            else (
                json.dumps(dict(expected_sha256), ensure_ascii=False)
                if expected_sha256 is not None
                else ""
            )
        )
        adopt_clis = [str(cli).strip().lower()] if cli else list(SUPPORTED_CLIS)
        first_agy_ad = (
            agy_hooks[0]
            if isinstance(agy_hooks, (list, tuple)) and agy_hooks
            else (agy_hooks if isinstance(agy_hooks, (str, Path)) else None)
        )
        ad_target, digest, op_digest = build_hooks_adopt_digests(
            clis=adopt_clis,
            expected_sha256=raw_expected_str,
            claude_settings=claude_settings,
            codex_hooks=codex_hooks,
            agy_hooks=first_agy_ad,
            runtime_dir=runtime_dir,
            config_dir=config_dir,
        )
        caller_ident = _require_human_caller(
            action="hooks_adopt",
            target=ad_target,
            content_digest=digest,
            operation_digest=op_digest,
            env=em,
            state=state,
            proc_map=proc_map,
            get_ancestors=get_ancestors,
            cmdline_fn=cmdline_fn,
            ui_verify_fn=ui_verify_fn,
        )

    expected_map = _normalize_expected_sha256_arg(expected_sha256)
    plan = plan_hooks(
        cli=cli,
        config_dir=config_dir,
        runtime_dir=runtime_dir,
        env=em,
        claude_settings=claude_settings,
        codex_hooks=codex_hooks,
        agy_hooks=agy_hooks,
    )
    cfg_dir = Path(plan["config_dir"])
    manifest_path = cfg_dir / HOOKS_INSTALL_FILENAME
    manifest, manifest_exists, manifest_err = _read_manifest(cfg_dir)
    if manifest_err is not None:
        return {
            "ok": False,
            "dry_run": not apply,
            "applied": False,
            "error": manifest_err,
            "message": f"Existing hooks manifest is invalid: {manifest_path}",
            "caller_identity": caller_ident,
            "files_written": 0,
            "cli_files_modified": 0,
            "manifest_written": False,
            "manifest_path": str(manifest_path),
            "targets": plan["targets"],
        }

    internal_targets: list[dict[str, Any]] = plan["_internal_targets"]
    for tp in internal_targets:
        has_exp, exp_sha = _lookup_expected_sha256(
            expected_map,
            cli=tp["cli"],
            target_path=tp["target_path"],
            resolved_path=tp["resolved_path"],
        )
        if has_exp and exp_sha != tp["original_sha256"]:
            return {
                "ok": False,
                "dry_run": not apply,
                "applied": False,
                "error": "concurrent_modification",
                "message": (
                    f"Target hook file changed since preview: {tp['resolved_path']} "
                    f"(expected={exp_sha!r}, actual={tp['original_sha256']!r})"
                ),
                "target_path": tp["target_path"],
                "resolved_path": tp["resolved_path"],
                "caller_identity": caller_ident,
                "files_written": 0,
                "cli_files_modified": 0,
                "manifest_written": False,
                "manifest_path": str(manifest_path),
            }

    prev_targets_by_res: dict[str, dict[str, Any]] = {}
    for mt in manifest.get("targets", []):
        if isinstance(mt, dict) and isinstance(mt.get("resolved_path"), str):
            prev_targets_by_res[_norm_path_key(mt["resolved_path"])] = mt

    planned_adopt: list[dict[str, Any]] = []
    already_owned_count = 0
    blocked_targets: list[dict[str, Any]] = []
    summary_lines: list[str] = []

    for tp in internal_targets:
        t_cli = tp["cli"]
        t_status = str(tp.get("status") or "")
        if t_status not in ("installed_unadopted", "installed"):
            blocked_targets.append(
                {
                    "cli": t_cli,
                    "target_path": tp["target_path"],
                    "resolved_path": tp["resolved_path"],
                    "status": t_status,
                    "status_label": tp.get("status_label"),
                    "error": tp.get("error"),
                    "script_exists": tp.get("script_exists"),
                    "missing_events": list(tp.get("missing_events") or []),
                    "modified_entries": list(tp.get("modified_entries") or []),
                }
            )
            summary_lines.append(
                f"{t_cli:<10} refused (status={t_status}: {tp.get('status_label')}) ({tp['resolved_path']})"
            )
            continue

        res_key = _norm_path_key(tp["resolved_path"])
        prev_rec = prev_targets_by_res.get(res_key)
        prev_managed_keys = {
            (str(pe.get("event") or ""), str(pe.get("entry_sha256") or ""))
            for pe in (prev_rec.get("entries", []) if isinstance(prev_rec, dict) else [])
            if isinstance(pe, Mapping) and pe.get("ownership") == "managed"
        }

        target_adopt_cnt = 0
        target_owned_cnt = 0
        for spec in tp["entries"]:
            ev = spec["event"]
            sha = spec["entry_sha256"]
            if (ev, sha) in prev_managed_keys:
                already_owned_count += 1
                target_owned_cnt += 1
            else:
                target_adopt_cnt += 1
                planned_adopt.append(
                    {
                        "cli": t_cli,
                        "target_path": tp["target_path"],
                        "resolved_path": tp["resolved_path"],
                        "event": ev,
                        "matcher": spec["matcher"],
                        "command": spec["command"],
                        "entry_sha256": sha,
                        "ownership": "managed",
                    }
                )
        summary_lines.append(
            f"{t_cli:<10} adopt={target_adopt_cnt}, already_owned={target_owned_cnt} ({tp['resolved_path']})"
        )

    if blocked_targets:
        if any(b["status"] == "error" for b in blocked_targets):
            err_code = "invalid_target_file"
            err_msg = "Refusing hooks adopt: one or more target hook files failed JSON validation."
        elif any(b["status"] == "modified" for b in blocked_targets):
            err_code = "hooks_modified"
            err_msg = "Refusing hooks adopt: one or more hook entries on disk are modified or drifted."
        else:
            err_code = "hooks_missing"
            err_msg = "Refusing hooks adopt: one or more expected hook entries or scripts are missing."
        return {
            "ok": False,
            "dry_run": not apply,
            "applied": False,
            "error": err_code,
            "message": err_msg,
            "caller_identity": caller_ident,
            "files_written": 0,
            "cli_files_modified": 0,
            "written_paths": [],
            "manifest_written": False,
            "manifest_path": str(manifest_path),
            "expected_sha256": plan["expected_sha256"],
            "blocked_targets": blocked_targets,
            "adopted": planned_adopt,
            "adopted_count": len(planned_adopt),
            "already_owned_count": already_owned_count,
            "targets": plan["targets"],
            "summary_lines": summary_lines,
        }

    if not apply:
        return {
            "ok": True,
            "dry_run": True,
            "applied": False,
            "files_written": 0,
            "cli_files_modified": 0,
            "written_paths": [],
            "manifest_written": False,
            "manifest_path": str(manifest_path),
            "expected_sha256": plan["expected_sha256"],
            "adopted": planned_adopt,
            "adopted_count": len(planned_adopt),
            "already_owned_count": already_owned_count,
            "targets": plan["targets"],
            "summary_lines": summary_lines,
        }

    # Verify target hook files on disk did not change before recording manifest ownership.
    for tp in internal_targets:
        res_path = Path(tp["resolved_path"])
        if _before_write_cb is not None:
            _before_write_cb(res_path)
        live_sha = _current_file_sha256(res_path)
        if live_sha != tp["original_sha256"]:
            return {
                "ok": False,
                "dry_run": False,
                "applied": False,
                "error": "concurrent_modification",
                "message": (
                    f"Concurrent modification detected before adopting {res_path} "
                    f"(planned={tp['original_sha256']!r}, live={live_sha!r})"
                ),
                "target_path": tp["target_path"],
                "resolved_path": tp["resolved_path"],
                "caller_identity": caller_ident,
                "files_written": 0,
                "cli_files_modified": 0,
                "written_paths": [],
                "manifest_written": False,
                "manifest_path": str(manifest_path),
            }

    now = utc_now_iso()
    new_targets_map: dict[str, dict[str, Any]] = dict(prev_targets_by_res)
    manifest_changed = False
    post_targets: list[dict[str, Any]] = []

    for tp in internal_targets:
        res_key = _norm_path_key(tp["resolved_path"])
        prev_rec = prev_targets_by_res.get(res_key)
        new_entries = [
            {
                "event": spec["event"],
                "matcher": spec["matcher"],
                "command": spec["command"],
                "entry_sha256": spec["entry_sha256"],
                "ownership": "managed",
                "desired_item": copy.deepcopy(spec["desired_item"]),
            }
            for spec in tp["entries"]
        ]
        prev_entries_cmp = (
            prev_rec.get("entries") if isinstance(prev_rec, dict) else None
        )
        if (
            prev_rec is None
            or prev_rec.get("target_path") != tp["target_path"]
            or prev_rec.get("resolved_path") != tp["resolved_path"]
            or prev_entries_cmp != new_entries
        ):
            manifest_changed = True
            new_targets_map[res_key] = {
                "cli": tp["cli"],
                "target_path": tp["target_path"],
                "resolved_path": tp["resolved_path"],
                "updated_at": now,
                "entries": new_entries,
            }

        clean_t = {k: v for k, v in tp.items() if not k.startswith("_")}
        clean_t.update(
            {
                "manifest_tracked": True,
                "status": "installed",
                "status_label": "已安装",
                "owned": True,
                "adoptable": False,
                "healthy": True,
                "managed_count": len(new_entries),
                "preexisting_count": 0,
                "owned_count": len(new_entries),
                "unadopted_count": 0,
            }
        )
        post_targets.append(clean_t)

    manifest_written = False
    if manifest_changed or not manifest_exists:
        ordered_targets = sorted(
            new_targets_map.values(),
            key=lambda t: (
                SUPPORTED_CLIS.index(t["cli"])
                if t.get("cli") in SUPPORTED_CLIS
                else 99,
                str(t.get("resolved_path") or ""),
            ),
        )
        atomic_write_json(
            manifest_path,
            {
                "schemaVersion": HOOKS_INSTALL_SCHEMA_VERSION,
                "updated_at": now,
                "targets": ordered_targets,
            },
        )
        manifest_written = True

    return {
        "ok": True,
        "dry_run": False,
        "applied": True,
        "caller_identity": caller_ident,
        "files_written": 0,
        "cli_files_modified": 0,
        "written_paths": [],
        "manifest_written": manifest_written,
        "manifest_path": str(manifest_path),
        "adopted": planned_adopt,
        "adopted_count": len(planned_adopt),
        "already_owned_count": already_owned_count,
        "targets": post_targets,
        "summary_lines": summary_lines,
    }
