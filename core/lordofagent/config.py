"""User-level configuration loading, provenance tracking, policy matrix expansion, and validation."""

from __future__ import annotations

import copy
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import sys
from typing import Any, Callable, Mapping

from .platform import get_platform

CONFIG_SCHEMA_VERSION = 1
POLICY_SCHEMA_VERSIONS: tuple[int, ...] = (1, 2)
POLICY_RULE_ALLOWED_KEYS: frozenset[str] = frozenset(
    {"caller", "target", "targetEntry", "actions", "constraints", "note", "id"}
)

PROFILE_FILENAME = "profile.json"
ROSTER_FILENAME = "roster.json"
POLICY_FILENAME = "policy.json"
PRICING_FILENAME = "pricing.json"
CONFIG_LOCK_FILENAME = ".config.lock"
CONFIG_BACKUPS_DIRNAME = ".backups"

VALID_TASK_DIR_MODES: tuple[str, ...] = ("state", "cwd_tmp")
VALID_CAPTURE_SCOPES: tuple[str, ...] = ("managed", "all")
VALID_TERMINAL_HOSTS: tuple[str, ...] = ("vscode", "windowsTerminal", "iterm2")
VALID_CODEX_SANDBOXES: tuple[str, ...] = (
    "read-only",
    "workspace-write",
    "danger-full-access",
)
VALID_CODEX_APPROVALS: tuple[str, ...] = (
    "never",
    "on-request",
    "on-failure",
    "untrusted",
)
VALID_AGY_MODES: tuple[str, ...] = ("plan", "normal")
VALID_ROSTER_CLIS: tuple[str, ...] = ("codex", "agy", "claude")
VALID_ROSTER_KINDS: tuple[str, ...] = ("launch", "note_only")
VALID_EFFORTS: tuple[str, ...] = ("xhigh", "high", "medium", "low")
VALID_DEFAULT_ROLES: tuple[str, ...] = (
    "worker",
    "reviewer",
    "commander",
    "subordinate",
)

VALID_POLICY_CALLERS: tuple[str, ...] = (
    "human",
    "claude",
    "codex",
    "agy",
    "unknown",
)
VALID_POLICY_TARGETS: tuple[str, ...] = ("codex", "agy", "claude")
VALID_POLICY_ACTIONS: tuple[str, ...] = (
    "launch_new",
    "resume",
    "stage_into_interactive",
    "read",
)
POLICY_MATRIX_CELL_COUNT: int = (
    len(VALID_POLICY_CALLERS)
    * len(VALID_POLICY_TARGETS)
    * len(VALID_POLICY_ACTIONS)
)
VALID_POLICY_EFFECTS: tuple[str, ...] = ("allow", "note_only", "deny")
VALID_RESUME_SCOPES: tuple[str, ...] = ("owned_task_tree", "any")

_DEFAULT_PROFILE: dict[str, Any] = {
    "schemaVersion": 1,
    "paths": {
        "python": None,
        "node": None,
        "codex": None,
        "codexRuntimeModule": None,
        "agy": None,
        "agyIsolatedHome": None,
        "claude": None,
        "claudeHome": None,
        "codexHome": None,
        "agyHome": None,
    },
    "agyIsolation": {
        "enabled": False,
        "syncJunctions": [],
        "syncLoginFiles": False,
        "pruneTopLevelFiles": False,
    },
    "codex": {
        "useProxyCheck": False,
        "forbiddenModelPatterns": [],
    },
    "terminal": {
        "prelude": "",
        "host": "vscode",
    },
    "taskDirMode": "state",
    "handover": {
        "autoYieldIdleTerminal": False,
    },
    "capture": {
        "scope": "managed",
        "storePromptBodies": False,
        "storeToolOutput": False,
        "telemetry": False,
    },
    "privacy": {
        "readAccountUsageFiles": False,
        "autoAgyUsageProbes": False,
    },
    "pricing": {
        "autoFetchLiteLLM": True,
    },
    "retention": {
        "taskLogDays": 30,
    },
    "execution": {
        "codex": {
            "reviewer": {"sandbox": "read-only", "approval": "never"},
            "worker": {"sandbox": "workspace-write", "approval": "never"},
            "commander": {"sandbox": "workspace-write", "approval": "never"},
        },
        "agy": {
            "reviewer": {
                "mode": "plan",
                "skipPermissions": False,
                "modeLabel": "CLI planning mode (no OS sandbox)",
            },
            "worker": {"mode": "normal", "skipPermissions": False},
            "commander": {"mode": "normal", "skipPermissions": False},
            "commanderDirective": None,
            "hardRulePreamble": None,
        },
    },
}

_DEFAULT_ROSTER: dict[str, Any] = {
    "schemaVersion": 1,
    "targets": {
        "codex": {
            "cli": "codex",
            "aliases": ["codex"],
            "kind": "launch",
            "model": None,
            "effort": None,
            "allowedEfforts": ["high", "medium", "low"],
            "neverLaunch": False,
            "label": "codex",
            "description": "OpenAI Codex CLI (CLI default model)",
        },
        "agy": {
            "cli": "agy",
            "aliases": ["agy"],
            "kind": "launch",
            "model": None,
            "effort": None,
            "allowedEfforts": [],
            "neverLaunch": False,
            "label": "agy",
            "description": "Antigravity CLI (CLI default model)",
        },
        "claude": {
            "cli": "claude",
            "aliases": ["claude", "cc"],
            "kind": "note_only",
            "model": None,
            "effort": None,
            "allowedEfforts": [],
            "neverLaunch": True,
            "label": "claude (note only)",
            "description": "Leave a note in the card for the user to copy manually",
        },
    },
    "defaults": {
        "codex": {
            "commander": "codex",
            "worker": "codex",
            "subordinate": "codex",
            "reviewer": "codex",
        },
        "agy": {
            "commander": "agy",
            "worker": "agy",
            "subordinate": "agy",
            "reviewer": "agy",
        },
        "claude": {
            "commander": "claude",
            "worker": "claude",
            "subordinate": "claude",
            "reviewer": "claude",
        },
    },
}

_DEFAULT_POLICY: dict[str, Any] = {
    "schemaVersion": 1,
    "default": "deny",
    "rules": [
        {
            "caller": ["human"],
            "target": ["claude", "codex", "agy"],
            "actions": {
                "launch_new": "allow",
                "resume": "allow",
                "stage_into_interactive": "allow",
                "read": "allow",
            },
        },
        {
            "caller": ["claude", "codex", "agy"],
            "target": ["claude", "codex", "agy"],
            "actions": {
                "launch_new": "allow",
                "resume": "allow",
                "stage_into_interactive": "deny",
                "read": "allow",
            },
            "constraints": {"resumeScope": "owned_task_tree"},
        },
    ],
}


class ConfigError(ValueError):
    """Raised when configuration files are unreadable, malformed, or invalid."""


class ConfigTransactionError(ConfigError):
    """Structured error raised by transactional configuration updates."""

    def __init__(
        self,
        message: str,
        *,
        error_code: str = "config_apply_failed",
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.details = dict(details or {})


def resolve_auto_handover(
    decision_constraints: Any = None,
    profile: Mapping[str, Any] | None = None,
) -> bool:
    """Resolve autoHandover deterministically: explicit constraint -> profile -> off."""
    if type(decision_constraints) is bool:
        return decision_constraints
    if hasattr(decision_constraints, "auto_handover"):
        val = getattr(decision_constraints, "auto_handover")
        if type(val) is bool:
            return val
    elif isinstance(decision_constraints, Mapping):
        val = decision_constraints.get("autoHandover")
        if type(val) is bool:
            return val
        val_snake = decision_constraints.get("auto_handover")
        if type(val_snake) is bool:
            return val_snake

    if isinstance(profile, Mapping):
        handover = profile.get("handover")
        if isinstance(handover, Mapping):
            yield_val = handover.get("autoYieldIdleTerminal")
            if type(yield_val) is bool:
                return yield_val

    return False


def default_profile() -> dict[str, Any]:
    """Return a fresh copy of the shipped default profile configuration."""
    return copy.deepcopy(_DEFAULT_PROFILE)


def default_roster() -> dict[str, Any]:
    """Return a fresh copy of the shipped default target roster configuration."""
    return copy.deepcopy(_DEFAULT_ROSTER)


def default_policy() -> dict[str, Any]:
    """Return a fresh copy of the shipped default permission policy configuration."""
    return copy.deepcopy(_DEFAULT_POLICY)


def _lexical_config_path(raw: str) -> Path:
    return Path(os.path.abspath(os.path.expanduser(raw)))


def resolve_config_dir_with_source(
    explicit: str | Path | None = None,
    *,
    lexical: bool = False,
) -> tuple[Path, str]:
    """Resolve user config directory and report provenance source label."""
    if explicit is not None and str(explicit).strip():
        raw = str(explicit).strip()
        return (
            _lexical_config_path(raw) if lexical else Path(raw).expanduser().resolve(),
            "arg",
        )
    env_dir = os.environ.get("LORDOFAGENT_CONFIG_DIR", "").strip()
    if env_dir:
        return (
            _lexical_config_path(env_dir)
            if lexical
            else Path(env_dir).expanduser().resolve(),
            "env:LORDOFAGENT_CONFIG_DIR",
        )
    try:
        return get_platform().default_config_dir(lexical=lexical), "known_folder"
    except TypeError:
        p = get_platform().default_config_dir()
        return (_lexical_config_path(str(p)) if lexical else p), "known_folder"
    except (NotImplementedError, OSError):
        local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
        if local_app_data:
            if lexical:
                return (
                    _lexical_config_path(
                        os.path.join(local_app_data, "LordOfAgent", "config")
                    ),
                    "fallback",
                )
            return Path(local_app_data) / "LordOfAgent" / "config", "fallback"
        if lexical:
            return _lexical_config_path("~/.config/LordOfAgent"), "fallback"
        return Path.home() / ".config" / "LordOfAgent", "fallback"


def resolve_config_dir(
    explicit: str | Path | None = None,
    *,
    lexical: bool = False,
) -> Path:
    """Resolve user config directory from explicit arg, env var, or OS known folder."""
    cfg_dir, _ = resolve_config_dir_with_source(explicit, lexical=lexical)
    return cfg_dir


def _read_json_file(
    path: Path, filename: str
) -> tuple[bool, dict[str, Any] | None, dict[str, Any] | None]:
    """Read and parse a JSON object file; return (exists, parsed_dict, error_record)."""
    if not path.exists():
        return False, None, None
    if not path.is_file():
        return (
            True,
            None,
            {
                "code": "not_a_file",
                "file": filename,
                "path": str(path),
                "message": f"Configuration path exists but is not a file: {path}",
            },
        )
    try:
        raw = path.read_text(encoding="utf-8-sig")
    except OSError as exc:
        return (
            True,
            None,
            {
                "code": "read_error",
                "file": filename,
                "path": str(path),
                "message": f"Failed to read {filename}: {exc}",
            },
        )
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        return (
            True,
            None,
            {
                "code": "malformed_json",
                "file": filename,
                "path": str(path),
                "message": f"Malformed JSON in {filename}: {exc}",
            },
        )
    if not isinstance(parsed, dict):
        return (
            True,
            None,
            {
                "code": "invalid_root_type",
                "file": filename,
                "path": str(path),
                "message": f"{filename} root must be a JSON object",
            },
        )
    return True, parsed, None


def _deep_merge_dicts(
    base: dict[str, Any], override: dict[str, Any]
) -> dict[str, Any]:
    """Recursively merge dict override onto base, replacing lists and scalars."""
    out = copy.deepcopy(base)
    for key, val in override.items():
        if isinstance(val, dict) and isinstance(out.get(key), dict):
            out[key] = _deep_merge_dicts(out[key], val)
        else:
            out[key] = copy.deepcopy(val)
    return out


def _collect_profile_provenance(
    prefix: str,
    effective: Any,
    override: Any,
    has_override: bool,
    out: dict[str, dict[str, Any]],
) -> None:
    if isinstance(effective, dict) and effective:
        override_dict = override if (has_override and isinstance(override, dict)) else {}
        for k, v in effective.items():
            child_has = k in override_dict
            _collect_profile_provenance(
                f"{prefix}.{k}",
                v,
                override_dict.get(k),
                child_has,
                out,
            )
        return
    source = PROFILE_FILENAME if has_override else "default"
    out[prefix] = {"value": copy.deepcopy(effective), "source": source}


def _collect_flat_provenance(
    prefix: str,
    data: Any,
    source: str,
    out: dict[str, dict[str, Any]],
) -> None:
    if isinstance(data, dict) and data:
        for k, v in data.items():
            _collect_flat_provenance(f"{prefix}.{k}", v, source, out)
        return
    out[prefix] = {"value": copy.deepcopy(data), "source": source}


def _add_error(
    errors: list[dict[str, Any]],
    *,
    code: str,
    file_name: str,
    path: str,
    message: str,
    extra: dict[str, Any] | None = None,
) -> None:
    rec: dict[str, Any] = {
        "code": code,
        "file": file_name,
        "field": path,
        "message": message,
    }
    if extra:
        rec.update(extra)
    errors.append(rec)


def _add_warning(
    warnings: list[dict[str, Any]],
    *,
    code: str,
    file_name: str,
    path: str,
    message: str,
    extra: dict[str, Any] | None = None,
) -> None:
    rec: dict[str, Any] = {
        "code": code,
        "file": file_name,
        "field": path,
        "message": message,
    }
    if extra:
        rec.update(extra)
    warnings.append(rec)


def _validate_schema_version(
    data: dict[str, Any], file_name: str, errors: list[dict[str, Any]]
) -> None:
    sv = data.get("schemaVersion")
    if type(sv) is not int or sv != CONFIG_SCHEMA_VERSION:
        _add_error(
            errors,
            code="invalid_schema_version",
            file_name=file_name,
            path="schemaVersion",
            message=f"{file_name}: schemaVersion must be integer {CONFIG_SCHEMA_VERSION}, got {sv!r}",
        )


def _validate_str_list(
    val: Any,
    *,
    file_name: str,
    field: str,
    errors: list[dict[str, Any]],
    non_empty_items: bool = True,
) -> list[str] | None:
    if not isinstance(val, list):
        _add_error(
            errors,
            code="invalid_type",
            file_name=file_name,
            path=field,
            message=f"{file_name}: {field} must be a list of strings",
        )
        return None
    out: list[str] = []
    for idx, item in enumerate(val):
        if not isinstance(item, str) or (non_empty_items and not item.strip()):
            _add_error(
                errors,
                code="invalid_item",
                file_name=file_name,
                path=f"{field}[{idx}]",
                message=f"{file_name}: {field}[{idx}] must be a non-empty string",
            )
            return None
        out.append(item)
    return out


def _validate_profile(
    profile: dict[str, Any],
    errors: list[dict[str, Any]],
    warnings: list[dict[str, Any]],
    *,
    check_schema: bool = True,
) -> None:
    fname = PROFILE_FILENAME
    if check_schema:
        _validate_schema_version(profile, fname, errors)

    known_top = {
        "schemaVersion",
        "paths",
        "agyIsolation",
        "codex",
        "terminal",
        "taskDirMode",
        "handover",
        "capture",
        "privacy",
        "pricing",
        "retention",
        "execution",
    }
    for key in sorted(set(profile.keys()) - known_top):
        _add_warning(
            warnings,
            code="unknown_field",
            file_name=fname,
            path=key,
            message=f"{fname}: unrecognized top-level field {key!r}",
        )

    # paths
    paths = profile.get("paths")
    if not isinstance(paths, dict):
        _add_error(
            errors,
            code="invalid_type",
            file_name=fname,
            path="paths",
            message=f"{fname}: paths must be an object",
        )
    else:
        for k, v in paths.items():
            if v is not None and not isinstance(v, str):
                _add_error(
                    errors,
                    code="invalid_type",
                    file_name=fname,
                    path=f"paths.{k}",
                    message=f"{fname}: paths.{k} must be string or null",
                )

    # agyIsolation
    iso = profile.get("agyIsolation")
    if not isinstance(iso, dict):
        _add_error(
            errors,
            code="invalid_type",
            file_name=fname,
            path="agyIsolation",
            message=f"{fname}: agyIsolation must be an object",
        )
    else:
        for bfield in ("enabled", "syncLoginFiles", "pruneTopLevelFiles"):
            if not isinstance(iso.get(bfield), bool):
                _add_error(
                    errors,
                    code="invalid_type",
                    file_name=fname,
                    path=f"agyIsolation.{bfield}",
                    message=f"{fname}: agyIsolation.{bfield} must be a boolean",
                )
        _validate_str_list(
            iso.get("syncJunctions"),
            file_name=fname,
            field="agyIsolation.syncJunctions",
            errors=errors,
        )

    # codex
    cx = profile.get("codex")
    if not isinstance(cx, dict):
        _add_error(
            errors,
            code="invalid_type",
            file_name=fname,
            path="codex",
            message=f"{fname}: codex must be an object",
        )
    else:
        if not isinstance(cx.get("useProxyCheck"), bool):
            _add_error(
                errors,
                code="invalid_type",
                file_name=fname,
                path="codex.useProxyCheck",
                message=f"{fname}: codex.useProxyCheck must be a boolean",
            )
        pats = _validate_str_list(
            cx.get("forbiddenModelPatterns"),
            file_name=fname,
            field="codex.forbiddenModelPatterns",
            errors=errors,
        )
        if pats is not None:
            for idx, pat in enumerate(pats):
                try:
                    re.compile(pat)
                except re.error as exc:
                    _add_error(
                        errors,
                        code="invalid_regex",
                        file_name=fname,
                        path=f"codex.forbiddenModelPatterns[{idx}]",
                        message=f"{fname}: invalid regex pattern {pat!r}: {exc}",
                    )

    # terminal
    term = profile.get("terminal")
    if not isinstance(term, dict):
        _add_error(
            errors,
            code="invalid_type",
            file_name=fname,
            path="terminal",
            message=f"{fname}: terminal must be an object",
        )
    else:
        if not isinstance(term.get("prelude"), str):
            _add_error(
                errors,
                code="invalid_type",
                file_name=fname,
                path="terminal.prelude",
                message=f"{fname}: terminal.prelude must be a string",
            )
        host = term.get("host")
        if host not in VALID_TERMINAL_HOSTS:
            _add_error(
                errors,
                code="invalid_enum",
                file_name=fname,
                path="terminal.host",
                message=f"{fname}: terminal.host must be one of {VALID_TERMINAL_HOSTS}, got {host!r}",
            )
        else:
            try:
                active_plat = get_platform().platform_name
            except NotImplementedError:
                active_plat = sys.platform
            if host == "iterm2" and active_plat != "darwin":
                _add_warning(
                    warnings,
                    code="terminal_host_platform_mismatch",
                    file_name=fname,
                    path="terminal.host",
                    message=(
                        f"{fname}: terminal.host='iterm2' is macOS-only "
                        f"(active platform={active_plat}); runtime falls back to 'vscode'."
                    ),
                )
            elif host == "windowsTerminal" and active_plat != "win32":
                _add_warning(
                    warnings,
                    code="terminal_host_platform_mismatch",
                    file_name=fname,
                    path="terminal.host",
                    message=(
                        f"{fname}: terminal.host='windowsTerminal' is Windows-only "
                        f"(active platform={active_plat}); runtime falls back to 'vscode'."
                    ),
                )

    # taskDirMode
    tdm = profile.get("taskDirMode")
    if tdm not in VALID_TASK_DIR_MODES:
        _add_error(
            errors,
            code="invalid_enum",
            file_name=fname,
            path="taskDirMode",
            message=f"{fname}: taskDirMode must be one of {VALID_TASK_DIR_MODES}, got {tdm!r}",
        )

    # handover
    ho = profile.get("handover")
    if not isinstance(ho, dict):
        _add_error(
            errors,
            code="invalid_type",
            file_name=fname,
            path="handover",
            message=f"{fname}: handover must be an object",
        )
    elif not isinstance(ho.get("autoYieldIdleTerminal"), bool):
        _add_error(
            errors,
            code="invalid_type",
            file_name=fname,
            path="handover.autoYieldIdleTerminal",
            message=f"{fname}: handover.autoYieldIdleTerminal must be a boolean",
        )

    # capture
    cap = profile.get("capture")
    if not isinstance(cap, dict):
        _add_error(
            errors,
            code="invalid_type",
            file_name=fname,
            path="capture",
            message=f"{fname}: capture must be an object",
        )
    else:
        scope = cap.get("scope")
        if scope not in VALID_CAPTURE_SCOPES:
            _add_error(
                errors,
                code="invalid_enum",
                file_name=fname,
                path="capture.scope",
                message=f"{fname}: capture.scope must be one of {VALID_CAPTURE_SCOPES}, got {scope!r}",
            )
        for bfield in ("storePromptBodies", "storeToolOutput", "telemetry"):
            if not isinstance(cap.get(bfield), bool):
                _add_error(
                    errors,
                    code="invalid_type",
                    file_name=fname,
                    path=f"capture.{bfield}",
                    message=f"{fname}: capture.{bfield} must be a boolean",
                )

    # privacy (R8 opt-ins)
    priv = profile.get("privacy")
    if not isinstance(priv, dict):
        _add_error(
            errors,
            code="invalid_type",
            file_name=fname,
            path="privacy",
            message=f"{fname}: privacy must be an object",
        )
    else:
        for bfield in ("readAccountUsageFiles", "autoAgyUsageProbes"):
            if not isinstance(priv.get(bfield), bool):
                _add_error(
                    errors,
                    code="invalid_type",
                    file_name=fname,
                    path=f"privacy.{bfield}",
                    message=f"{fname}: privacy.{bfield} must be a boolean",
                )

    # pricing (V91 offline LiteLLM pricing fetch opt-out)
    pr_cfg = profile.get("pricing")
    if pr_cfg is not None:
        if not isinstance(pr_cfg, dict):
            _add_error(
                errors,
                code="invalid_type",
                file_name=fname,
                path="pricing",
                message=f"{fname}: pricing must be an object",
            )
        elif not isinstance(pr_cfg.get("autoFetchLiteLLM", True), bool):
            _add_error(
                errors,
                code="invalid_type",
                file_name=fname,
                path="pricing.autoFetchLiteLLM",
                message=f"{fname}: pricing.autoFetchLiteLLM must be a boolean",
            )

    # retention (R8 task log retention)
    ret = profile.get("retention")
    if not isinstance(ret, dict):
        _add_error(
            errors,
            code="invalid_type",
            file_name=fname,
            path="retention",
            message=f"{fname}: retention must be an object",
        )
    else:
        days = ret.get("taskLogDays")
        if type(days) is not int or days < 0 or days > 3650:
            _add_error(
                errors,
                code="invalid_value",
                file_name=fname,
                path="retention.taskLogDays",
                message=f"{fname}: retention.taskLogDays must be an integer between 0 and 3650, got {days!r}",
            )

    # execution
    exe = profile.get("execution")
    if not isinstance(exe, dict):
        _add_error(
            errors,
            code="invalid_type",
            file_name=fname,
            path="execution",
            message=f"{fname}: execution must be an object",
        )
        return

    exe_cx = exe.get("codex")
    if not isinstance(exe_cx, dict):
        _add_error(
            errors,
            code="invalid_type",
            file_name=fname,
            path="execution.codex",
            message=f"{fname}: execution.codex must be an object",
        )
    else:
        for role in ("reviewer", "worker", "commander"):
            r_cfg = exe_cx.get(role)
            if not isinstance(r_cfg, dict):
                _add_error(
                    errors,
                    code="invalid_type",
                    file_name=fname,
                    path=f"execution.codex.{role}",
                    message=f"{fname}: execution.codex.{role} must be an object",
                )
                continue
            sb = r_cfg.get("sandbox")
            if sb not in VALID_CODEX_SANDBOXES:
                _add_error(
                    errors,
                    code="invalid_enum",
                    file_name=fname,
                    path=f"execution.codex.{role}.sandbox",
                    message=f"{fname}: execution.codex.{role}.sandbox must be one of {VALID_CODEX_SANDBOXES}, got {sb!r}",
                )
            ap = r_cfg.get("approval")
            if ap not in VALID_CODEX_APPROVALS:
                _add_error(
                    errors,
                    code="invalid_enum",
                    file_name=fname,
                    path=f"execution.codex.{role}.approval",
                    message=f"{fname}: execution.codex.{role}.approval must be one of {VALID_CODEX_APPROVALS}, got {ap!r}",
                )

    exe_ag = exe.get("agy")
    if not isinstance(exe_ag, dict):
        _add_error(
            errors,
            code="invalid_type",
            file_name=fname,
            path="execution.agy",
            message=f"{fname}: execution.agy must be an object",
        )
    else:
        for role in ("reviewer", "worker", "commander"):
            r_cfg = exe_ag.get(role)
            if not isinstance(r_cfg, dict):
                _add_error(
                    errors,
                    code="invalid_type",
                    file_name=fname,
                    path=f"execution.agy.{role}",
                    message=f"{fname}: execution.agy.{role} must be an object",
                )
                continue
            mode = r_cfg.get("mode")
            if mode not in VALID_AGY_MODES:
                _add_error(
                    errors,
                    code="invalid_enum",
                    file_name=fname,
                    path=f"execution.agy.{role}.mode",
                    message=f"{fname}: execution.agy.{role}.mode must be one of {VALID_AGY_MODES}, got {mode!r}",
                )
            if not isinstance(r_cfg.get("skipPermissions"), bool):
                _add_error(
                    errors,
                    code="invalid_type",
                    file_name=fname,
                    path=f"execution.agy.{role}.skipPermissions",
                    message=f"{fname}: execution.agy.{role}.skipPermissions must be a boolean",
                )
            ml = r_cfg.get("modeLabel")
            if ml is not None and not isinstance(ml, str):
                _add_error(
                    errors,
                    code="invalid_type",
                    file_name=fname,
                    path=f"execution.agy.{role}.modeLabel",
                    message=f"{fname}: execution.agy.{role}.modeLabel must be string or null",
                )
        for opt_field in ("commanderDirective", "hardRulePreamble"):
            ov = exe_ag.get(opt_field)
            if ov is not None and not isinstance(ov, str):
                _add_error(
                    errors,
                    code="invalid_type",
                    file_name=fname,
                    path=f"execution.agy.{opt_field}",
                    message=f"{fname}: execution.agy.{opt_field} must be string or null",
                )


def _validate_roster(
    roster: dict[str, Any],
    errors: list[dict[str, Any]],
    warnings: list[dict[str, Any]],
) -> None:
    fname = ROSTER_FILENAME
    _validate_schema_version(roster, fname, errors)

    targets = roster.get("targets")
    if not isinstance(targets, dict) or not targets:
        _add_error(
            errors,
            code="invalid_targets",
            file_name=fname,
            path="targets",
            message=f"{fname}: targets must be a non-empty object",
        )
        return

    seen_aliases: dict[str, str] = {}
    canonical_norm: dict[str, str] = {}
    for raw_name, entry in targets.items():
        if not isinstance(raw_name, str) or not raw_name.strip():
            _add_error(
                errors,
                code="invalid_target_name",
                file_name=fname,
                path=f"targets.{raw_name!r}",
                message=f"{fname}: target key must be a non-empty string",
            )
            continue
        norm_name = raw_name.strip().lower()
        if norm_name != raw_name:
            _add_warning(
                warnings,
                code="non_canonical_target_case",
                file_name=fname,
                path=f"targets.{raw_name}",
                message=f"{fname}: target name {raw_name!r} should be trimmed lowercase",
            )
        if norm_name in canonical_norm:
            _add_error(
                errors,
                code="duplicate_target",
                file_name=fname,
                path=f"targets.{raw_name}",
                message=f"{fname}: duplicate canonical target {norm_name!r}",
            )
        canonical_norm[norm_name] = raw_name

        if not isinstance(entry, dict):
            _add_error(
                errors,
                code="invalid_type",
                file_name=fname,
                path=f"targets.{raw_name}",
                message=f"{fname}: targets.{raw_name} must be an object",
            )
            continue

        cli = entry.get("cli")
        if cli not in VALID_ROSTER_CLIS:
            _add_error(
                errors,
                code="invalid_enum",
                file_name=fname,
                path=f"targets.{raw_name}.cli",
                message=f"{fname}: targets.{raw_name}.cli must be one of {VALID_ROSTER_CLIS}, got {cli!r}",
            )

        kind = entry.get("kind")
        if kind not in VALID_ROSTER_KINDS:
            _add_error(
                errors,
                code="invalid_enum",
                file_name=fname,
                path=f"targets.{raw_name}.kind",
                message=f"{fname}: targets.{raw_name}.kind must be one of {VALID_ROSTER_KINDS}, got {kind!r}",
            )

        if not isinstance(entry.get("neverLaunch"), bool):
            _add_error(
                errors,
                code="invalid_type",
                file_name=fname,
                path=f"targets.{raw_name}.neverLaunch",
                message=f"{fname}: targets.{raw_name}.neverLaunch must be a boolean",
            )

        aliases = _validate_str_list(
            entry.get("aliases"),
            file_name=fname,
            field=f"targets.{raw_name}.aliases",
            errors=errors,
        )
        if aliases is not None:
            local_seen: set[str] = set()
            for a_idx, alias in enumerate(aliases):
                a_norm = alias.strip().lower()
                if a_norm in local_seen:
                    _add_error(
                        errors,
                        code="duplicate_alias_in_target",
                        file_name=fname,
                        path=f"targets.{raw_name}.aliases[{a_idx}]",
                        message=f"{fname}: duplicate alias {alias!r} in target {raw_name!r}",
                    )
                    continue
                local_seen.add(a_norm)
                owner = seen_aliases.get(a_norm)
                if owner is not None and owner != raw_name:
                    _add_error(
                        errors,
                        code="duplicate_alias",
                        file_name=fname,
                        path=f"targets.{raw_name}.aliases[{a_idx}]",
                        message=f"{fname}: alias {alias!r} conflicts between targets {owner!r} and {raw_name!r}",
                    )
                else:
                    seen_aliases[a_norm] = raw_name

        # Canonical target name must also not collide with another target's alias
        owner_of_canon = seen_aliases.get(norm_name)
        if owner_of_canon is not None and owner_of_canon != raw_name:
            _add_error(
                errors,
                code="canonical_alias_collision",
                file_name=fname,
                path=f"targets.{raw_name}",
                message=f"{fname}: canonical target {raw_name!r} collides with alias of {owner_of_canon!r}",
            )
        else:
            seen_aliases.setdefault(norm_name, raw_name)

        model = entry.get("model")
        if model is not None and not isinstance(model, str):
            _add_error(
                errors,
                code="invalid_type",
                file_name=fname,
                path=f"targets.{raw_name}.model",
                message=f"{fname}: targets.{raw_name}.model must be string or null",
            )

        allowed_effs = _validate_str_list(
            entry.get("allowedEfforts"),
            file_name=fname,
            field=f"targets.{raw_name}.allowedEfforts",
            errors=errors,
        )
        if allowed_effs is not None:
            for e_idx, eff in enumerate(allowed_effs):
                if eff not in VALID_EFFORTS:
                    _add_error(
                        errors,
                        code="invalid_enum",
                        file_name=fname,
                        path=f"targets.{raw_name}.allowedEfforts[{e_idx}]",
                        message=f"{fname}: unsupported effort {eff!r}; expected one of {VALID_EFFORTS}",
                    )

        effort = entry.get("effort")
        if effort is not None:
            if not isinstance(effort, str) or effort not in VALID_EFFORTS:
                _add_error(
                    errors,
                    code="invalid_enum",
                    file_name=fname,
                    path=f"targets.{raw_name}.effort",
                    message=f"{fname}: targets.{raw_name}.effort must be null or one of {VALID_EFFORTS}",
                )
            elif allowed_effs is not None and allowed_effs and effort not in allowed_effs:
                _add_error(
                    errors,
                    code="invalid_effort_default",
                    file_name=fname,
                    path=f"targets.{raw_name}.effort",
                    message=f"{fname}: targets.{raw_name}.effort {effort!r} is not in allowedEfforts {allowed_effs}",
                )

        if "modelsByEffort" in entry and entry["modelsByEffort"] is not None:
            mbe = entry["modelsByEffort"]
            if not isinstance(mbe, dict):
                _add_error(
                    errors,
                    code="invalid_type",
                    file_name=fname,
                    path=f"targets.{raw_name}.modelsByEffort",
                    message=f"{fname}: targets.{raw_name}.modelsByEffort must be an object",
                )
            else:
                for ek, mv in mbe.items():
                    if ek not in VALID_EFFORTS or not isinstance(mv, str) or not mv.strip():
                        _add_error(
                            errors,
                            code="invalid_models_by_effort",
                            file_name=fname,
                            path=f"targets.{raw_name}.modelsByEffort.{ek}",
                            message=f"{fname}: modelsByEffort must map effort in {VALID_EFFORTS} to non-empty model string",
                        )

        if "modelResolver" in entry and entry["modelResolver"] is not None:
            mr = entry["modelResolver"]
            if not isinstance(mr, dict):
                _add_error(
                    errors,
                    code="invalid_type",
                    file_name=fname,
                    path=f"targets.{raw_name}.modelResolver",
                    message=f"{fname}: targets.{raw_name}.modelResolver must be an object",
                )
            else:
                if mr.get("type") != "latestCachedFamily":
                    _add_error(
                        errors,
                        code="invalid_enum",
                        file_name=fname,
                        path=f"targets.{raw_name}.modelResolver.type",
                        message=f"{fname}: modelResolver.type must be 'latestCachedFamily'",
                    )
                if not isinstance(mr.get("family"), str) or not mr["family"].strip():
                    _add_error(
                        errors,
                        code="invalid_type",
                        file_name=fname,
                        path=f"targets.{raw_name}.modelResolver.family",
                        message=f"{fname}: modelResolver.family must be a non-empty string",
                    )
                if "excludeVersions" in mr and mr["excludeVersions"] is not None:
                    _validate_str_list(
                        mr["excludeVersions"],
                        file_name=fname,
                        field=f"targets.{raw_name}.modelResolver.excludeVersions",
                        errors=errors,
                    )
                if "fallback" in mr and mr["fallback"] is not None:
                    if not isinstance(mr["fallback"], str) or not mr["fallback"].strip():
                        _add_error(
                            errors,
                            code="invalid_type",
                            file_name=fname,
                            path=f"targets.{raw_name}.modelResolver.fallback",
                            message=f"{fname}: modelResolver.fallback must be a non-empty string",
                        )

        for str_field in ("label", "description"):
            if not isinstance(entry.get(str_field), str):
                _add_error(
                    errors,
                    code="invalid_type",
                    file_name=fname,
                    path=f"targets.{raw_name}.{str_field}",
                    message=f"{fname}: targets.{raw_name}.{str_field} must be a string",
                )

    defaults = roster.get("defaults")
    if not isinstance(defaults, dict):
        _add_error(
            errors,
            code="invalid_type",
            file_name=fname,
            path="defaults",
            message=f"{fname}: defaults must be an object",
        )
        return

    is_nested_cli_defaults = any(
        k in VALID_ROSTER_CLIS and isinstance(v, dict)
        for k, v in defaults.items()
    )
    if is_nested_cli_defaults:
        for cli_key, role_map in defaults.items():
            if cli_key not in VALID_ROSTER_CLIS:
                _add_error(
                    errors,
                    code="invalid_default_cli",
                    file_name=fname,
                    path=f"defaults.{cli_key}",
                    message=f"{fname}: defaults.{cli_key} must be one of {VALID_ROSTER_CLIS}",
                )
                continue
            if not isinstance(role_map, dict):
                _add_error(
                    errors,
                    code="invalid_type",
                    file_name=fname,
                    path=f"defaults.{cli_key}",
                    message=f"{fname}: defaults.{cli_key} must be an object keyed by role",
                )
                continue
            for role in VALID_DEFAULT_ROLES:
                if role not in role_map:
                    _add_error(
                        errors,
                        code="missing_default_role",
                        file_name=fname,
                        path=f"defaults.{cli_key}.{role}",
                        message=f"{fname}: defaults.{cli_key}.{role} is required",
                    )
            for role, spec in role_map.items():
                if role not in VALID_DEFAULT_ROLES:
                    _add_error(
                        errors,
                        code="invalid_default_role",
                        file_name=fname,
                        path=f"defaults.{cli_key}.{role}",
                        message=f"{fname}: unsupported default role {role!r}; expected one of {VALID_DEFAULT_ROLES}",
                    )
                    continue
                if spec is None:
                    continue
                if isinstance(spec, str):
                    clean_spec = spec.strip()
                    if not clean_spec:
                        _add_error(
                            errors,
                            code="invalid_default_target",
                            file_name=fname,
                            path=f"defaults.{cli_key}.{role}",
                            message=f"{fname}: defaults.{cli_key}.{role} must not be empty",
                        )
                        continue
                    if clean_spec in targets:
                        t_cli = targets[clean_spec].get("cli") if isinstance(targets[clean_spec], dict) else None
                        if t_cli != cli_key:
                            _add_error(
                                errors,
                                code="default_cli_mismatch",
                                file_name=fname,
                                path=f"defaults.{cli_key}.{role}",
                                message=f"{fname}: defaults.{cli_key}.{role}={clean_spec!r} targets CLI {t_cli!r}, expected {cli_key!r}",
                            )
                        continue
                    if cli_key == "claude" and clean_spec == "note_only":
                        continue
                    # Direct model identifier string (e.g. "gpt-5.4", "gemini-3-pro")
                    if any(ch in clean_spec for ch in ("-", "/", ".")) or any(
                        ch.isdigit() for ch in clean_spec
                    ):
                        continue
                    _add_error(
                        errors,
                        code="missing_default_target",
                        file_name=fname,
                        path=f"defaults.{cli_key}.{role}",
                        message=f"{fname}: defaults.{cli_key}.{role}={spec!r} does not reference a defined target or valid model id",
                    )
                elif isinstance(spec, dict):
                    t_ref = spec.get("target")
                    if t_ref is not None:
                        if not isinstance(t_ref, str) or t_ref not in targets:
                            _add_error(
                                errors,
                                code="missing_default_target",
                                file_name=fname,
                                path=f"defaults.{cli_key}.{role}.target",
                                message=f"{fname}: defaults.{cli_key}.{role}.target={t_ref!r} does not reference a defined target",
                            )
                    m_ref = spec.get("model")
                    if m_ref is not None and (not isinstance(m_ref, str) or not m_ref.strip()):
                        _add_error(
                            errors,
                            code="invalid_type",
                            file_name=fname,
                            path=f"defaults.{cli_key}.{role}.model",
                            message=f"{fname}: defaults.{cli_key}.{role}.model must be non-empty string or null",
                        )
                    e_ref = spec.get("effort")
                    if e_ref is not None and (not isinstance(e_ref, str) or e_ref not in VALID_EFFORTS):
                        _add_error(
                            errors,
                            code="invalid_enum",
                            file_name=fname,
                            path=f"defaults.{cli_key}.{role}.effort",
                            message=f"{fname}: defaults.{cli_key}.{role}.effort must be null or one of {VALID_EFFORTS}",
                        )
                else:
                    _add_error(
                        errors,
                        code="invalid_type",
                        file_name=fname,
                        path=f"defaults.{cli_key}.{role}",
                        message=f"{fname}: defaults.{cli_key}.{role} must be string, object, or null",
                    )
    else:
        for role in VALID_DEFAULT_ROLES:
            if role not in defaults:
                _add_error(
                    errors,
                    code="missing_default_role",
                    file_name=fname,
                    path=f"defaults.{role}",
                    message=f"{fname}: defaults.{role} is required",
                )
        for role, target_ref in defaults.items():
            if not isinstance(target_ref, str) or target_ref not in targets:
                _add_error(
                    errors,
                    code="missing_default_target",
                    file_name=fname,
                    path=f"defaults.{role}",
                    message=f"{fname}: defaults.{role}={target_ref!r} does not reference a defined target in targets",
                )


def _validate_policy_structure(
    policy: dict[str, Any], errors: list[dict[str, Any]]
) -> bool:
    fname = POLICY_FILENAME
    start_err_count = len(errors)
    sv = policy.get("schemaVersion")
    if type(sv) is not int or sv not in POLICY_SCHEMA_VERSIONS:
        _add_error(
            errors,
            code="invalid_schema_version",
            file_name=fname,
            path="schemaVersion",
            message=f"{fname}: schemaVersion must be integer in {POLICY_SCHEMA_VERSIONS}, got {sv!r}",
        )

    dflt = policy.get("default")
    if dflt not in VALID_POLICY_EFFECTS:
        _add_error(
            errors,
            code="invalid_enum",
            file_name=fname,
            path="default",
            message=f"{fname}: default must be one of {VALID_POLICY_EFFECTS}, got {dflt!r}",
        )

    rules = policy.get("rules")
    if not isinstance(rules, list):
        _add_error(
            errors,
            code="invalid_type",
            file_name=fname,
            path="rules",
            message=f"{fname}: rules must be a list",
        )
        return False

    uses_target_entry = False
    for idx, rule in enumerate(rules):
        rpath = f"rules[{idx}]"
        if not isinstance(rule, dict):
            _add_error(
                errors,
                code="invalid_type",
                file_name=fname,
                path=rpath,
                message=f"{fname}: {rpath} must be an object",
            )
            continue

        unknown_rule_keys = sorted(set(rule.keys()) - POLICY_RULE_ALLOWED_KEYS)
        if unknown_rule_keys:
            _add_error(
                errors,
                code="unknown_rule_key",
                file_name=fname,
                path=f"{rpath}.{unknown_rule_keys[0]}",
                message=f"{fname}: {rpath} contains unsupported field(s): {', '.join(unknown_rule_keys)}",
            )

        callers = _validate_str_list(
            rule.get("caller"),
            file_name=fname,
            field=f"{rpath}.caller",
            errors=errors,
        )
        if callers is not None:
            if not callers:
                _add_error(
                    errors,
                    code="empty_list",
                    file_name=fname,
                    path=f"{rpath}.caller",
                    message=f"{fname}: {rpath}.caller must not be empty",
                )
            for c_idx, c in enumerate(callers):
                if c not in VALID_POLICY_CALLERS:
                    _add_error(
                        errors,
                        code="invalid_enum",
                        file_name=fname,
                        path=f"{rpath}.caller[{c_idx}]",
                        message=f"{fname}: caller {c!r} must be in {VALID_POLICY_CALLERS}",
                    )

        targets = _validate_str_list(
            rule.get("target"),
            file_name=fname,
            field=f"{rpath}.target",
            errors=errors,
        )
        if targets is not None:
            if not targets:
                _add_error(
                    errors,
                    code="empty_list",
                    file_name=fname,
                    path=f"{rpath}.target",
                    message=f"{fname}: {rpath}.target must not be empty",
                )
            for t_idx, t in enumerate(targets):
                if t not in VALID_POLICY_TARGETS:
                    _add_error(
                        errors,
                        code="invalid_enum",
                        file_name=fname,
                        path=f"{rpath}.target[{t_idx}]",
                        message=f"{fname}: target {t!r} must be in {VALID_POLICY_TARGETS}",
                    )

        if "targetEntry" in rule:
            uses_target_entry = True
            raw_te = rule.get("targetEntry")
            if not isinstance(raw_te, str) or not raw_te.strip():
                _add_error(
                    errors,
                    code="invalid_target_entry",
                    file_name=fname,
                    path=f"{rpath}.targetEntry",
                    message=f"{fname}: {rpath}.targetEntry must be a non-empty string",
                )
            if targets is not None and len(targets) != 1:
                _add_error(
                    errors,
                    code="invalid_target_entry_scope",
                    file_name=fname,
                    path=f"{rpath}.target",
                    message=f"{fname}: {rpath} with targetEntry must specify exactly one owning target CLI",
                )

        actions = rule.get("actions")
        if not isinstance(actions, dict) or not actions:
            _add_error(
                errors,
                code="invalid_type",
                file_name=fname,
                path=f"{rpath}.actions",
                message=f"{fname}: {rpath}.actions must be a non-empty object",
            )
        else:
            for act, eff in actions.items():
                if act not in VALID_POLICY_ACTIONS:
                    _add_error(
                        errors,
                        code="invalid_enum",
                        file_name=fname,
                        path=f"{rpath}.actions.{act}",
                        message=f"{fname}: action {act!r} must be in {VALID_POLICY_ACTIONS}",
                    )
                if eff not in VALID_POLICY_EFFECTS:
                    _add_error(
                        errors,
                        code="invalid_enum",
                        file_name=fname,
                        path=f"{rpath}.actions.{act}",
                        message=f"{fname}: effect {eff!r} must be in {VALID_POLICY_EFFECTS}",
                    )
                elif callers is not None and "unknown" in callers and eff != "deny":
                    _add_error(
                        errors,
                        code="unknown_caller_cannot_allow",
                        file_name=fname,
                        path=f"{rpath}.actions.{act}",
                        message=(
                            f"{fname}: caller 'unknown' is unconditionally hard-denied "
                            f"and cannot be granted {eff!r}"
                        ),
                    )

        if "constraints" in rule and rule["constraints"] is not None:
            cons = rule["constraints"]
            if not isinstance(cons, dict):
                _add_error(
                    errors,
                    code="invalid_type",
                    file_name=fname,
                    path=f"{rpath}.constraints",
                    message=f"{fname}: {rpath}.constraints must be an object",
                )
            else:
                if "resumeScope" in cons and cons["resumeScope"] not in VALID_RESUME_SCOPES:
                    _add_error(
                        errors,
                        code="invalid_enum",
                        file_name=fname,
                        path=f"{rpath}.constraints.resumeScope",
                        message=f"{fname}: resumeScope must be in {VALID_RESUME_SCOPES}, got {cons['resumeScope']!r}",
                    )
                if "autoHandover" in cons and not isinstance(cons["autoHandover"], bool):
                    _add_error(
                        errors,
                        code="invalid_type",
                        file_name=fname,
                        path=f"{rpath}.constraints.autoHandover",
                        message=f"{fname}: autoHandover must be a boolean",
                    )

    if uses_target_entry and type(sv) is int and sv != 2:
        _add_error(
            errors,
            code="target_entry_requires_schema_v2",
            file_name=fname,
            path="schemaVersion",
            message=f"{fname}: rules using targetEntry require schemaVersion 2 so older cores fail closed",
        )

    return len(errors) == start_err_count


def _validate_policy_against_roster(
    policy: dict[str, Any],
    roster: dict[str, Any],
    errors: list[dict[str, Any]],
) -> None:
    """Validate that every rule targetEntry exists in roster.targets and matches its CLI."""
    targets = roster.get("targets") if isinstance(roster, Mapping) else None
    if not isinstance(targets, Mapping):
        return
    rules = policy.get("rules")
    if not isinstance(rules, list):
        return

    for idx, rule in enumerate(rules):
        if not isinstance(rule, Mapping) or "targetEntry" not in rule:
            continue
        raw_te = rule.get("targetEntry")
        if not isinstance(raw_te, str) or not raw_te.strip():
            continue
        te_clean = raw_te.strip()
        if te_clean != raw_te or te_clean not in targets or not isinstance(targets[te_clean], Mapping):
            _add_error(
                errors,
                code="unknown_target_entry",
                file_name=POLICY_FILENAME,
                path=f"rules[{idx}].targetEntry",
                message=f"{POLICY_FILENAME}: rules[{idx}].targetEntry={raw_te!r} does not exist in roster.json targets",
            )
            continue
        entry_cli = str(targets[te_clean].get("cli") or "").strip().lower()
        rule_targets = rule.get("target")
        if isinstance(rule_targets, list) and len(rule_targets) == 1:
            r_cli = str(rule_targets[0]).strip().lower()
            if entry_cli != r_cli:
                _add_error(
                    errors,
                    code="target_entry_cli_mismatch",
                    file_name=POLICY_FILENAME,
                    path=f"rules[{idx}].targetEntry",
                    message=(
                        f"{POLICY_FILENAME}: rules[{idx}].targetEntry={te_clean!r} belongs to "
                        f"CLI {entry_cli!r}, not rule target {r_cli!r}"
                    ),
                )


def migrate_pre_read_policy(
    policy_data: Mapping[str, Any],
) -> tuple[dict[str, Any], bool]:
    """Load-time migration for pre-0.9.2 policy files that predate the 'read' action.

    Reading never launches or messages any CLI; when a valid policy file has rules
    and omits 'read' from every rule, default 'read' to 'allow' for known callers
    while preserving explicit user 'read: deny' rules untouched.
    """
    out = copy.deepcopy(dict(policy_data)) if isinstance(policy_data, Mapping) else {}
    rules = out.get("rules")
    if not isinstance(rules, list) or not rules:
        return out, False
    has_any_read = any(
        isinstance(r, Mapping)
        and isinstance(r.get("actions"), Mapping)
        and "read" in r["actions"]
        for r in rules
    )
    if has_any_read:
        return out, False
    rules.append(
        {
            "id": "migrated_read_default",
            "caller": ["human", "claude", "codex", "agy"],
            "target": ["claude", "codex", "agy"],
            "actions": {"read": "allow"},
        }
    )
    return out, True


def expand_policy_matrix(
    policy_data: dict[str, Any], *, strict: bool = False
) -> dict[str, Any]:
    """Expand policy rules + default into the 5x3x4 matrix plus targetEntry overrides."""
    struct_errors: list[dict[str, Any]] = []
    if not isinstance(policy_data, dict) or not _validate_policy_structure(
        policy_data, struct_errors
    ):
        msg = "; ".join(e["message"] for e in struct_errors) or "Invalid policy object"
        raise ConfigError(msg)

    default_effect = policy_data["default"]
    explicit_cells: dict[tuple[str, str, str], dict[str, Any]] = {}
    entry_overrides: dict[tuple[str, str, str, str], dict[str, Any]] = {}
    conflicts: list[dict[str, Any]] = []
    duplicates: list[dict[str, Any]] = []

    for idx, rule in enumerate(policy_data["rules"]):
        rule_id = rule.get("id")
        constraints = copy.deepcopy(rule.get("constraints") or {})
        raw_te = rule.get("targetEntry")
        target_entry = raw_te.strip() if isinstance(raw_te, str) and raw_te.strip() else None

        for caller in rule["caller"]:
            for target in rule["target"]:
                for action, effect in rule["actions"].items():
                    if target_entry is not None:
                        ov_key = (caller, target, target_entry, action)
                        ov_entry = {
                            "effect": effect,
                            "constraints": copy.deepcopy(constraints),
                            "rule_index": idx,
                            "rule_id": rule_id,
                            "target_entry": target_entry,
                            "source": "roster_override",
                        }
                        prev_ov = entry_overrides.get(ov_key)
                        if prev_ov is None:
                            entry_overrides[ov_key] = ov_entry
                        else:
                            conflicts.append(
                                {
                                    "code": "conflicting_policy_override",
                                    "file": POLICY_FILENAME,
                                    "field": f"rules[{idx}].actions.{action}",
                                    "cell": {
                                        "caller": caller,
                                        "target": target,
                                        "targetEntry": target_entry,
                                        "action": action,
                                    },
                                    "rule_indices": [prev_ov["rule_index"], idx],
                                    "rule_ids": [prev_ov["rule_id"], rule_id],
                                    "previous": {
                                        "effect": prev_ov["effect"],
                                        "constraints": prev_ov["constraints"],
                                    },
                                    "current": {
                                        "effect": ov_entry["effect"],
                                        "constraints": ov_entry["constraints"],
                                    },
                                    "message": (
                                        f"Conflicting policy override ({caller}, {target}, {target_entry}, {action}) "
                                        f"between rule {prev_ov['rule_index']} and rule {idx}"
                                    ),
                                }
                            )
                        continue

                    cell_key = (caller, target, action)
                    entry = {
                        "effect": effect,
                        "constraints": copy.deepcopy(constraints),
                        "rule_index": idx,
                        "rule_id": rule_id,
                        "source": "rule",
                    }
                    prev = explicit_cells.get(cell_key)
                    if prev is None:
                        explicit_cells[cell_key] = entry
                        continue
                    if (
                        prev["effect"] != entry["effect"]
                        or prev["constraints"] != entry["constraints"]
                    ):
                        conflicts.append(
                            {
                                "code": "conflicting_policy_cell",
                                "file": POLICY_FILENAME,
                                "field": f"rules[{idx}].actions.{action}",
                                "cell": {
                                    "caller": caller,
                                    "target": target,
                                    "action": action,
                                },
                                "rule_indices": [prev["rule_index"], idx],
                                "rule_ids": [prev["rule_id"], rule_id],
                                "previous": {
                                    "effect": prev["effect"],
                                    "constraints": prev["constraints"],
                                },
                                "current": {
                                    "effect": entry["effect"],
                                    "constraints": entry["constraints"],
                                },
                                "message": (
                                    f"Conflicting policy cell ({caller}, {target}, {action}) "
                                    f"between rule {prev['rule_index']} and rule {idx}"
                                ),
                            }
                        )
                    else:
                        duplicates.append(
                            {
                                "code": "duplicate_policy_cell",
                                "file": POLICY_FILENAME,
                                "field": f"rules[{idx}].actions.{action}",
                                "cell": {
                                    "caller": caller,
                                    "target": target,
                                    "action": action,
                                },
                                "rule_indices": [prev["rule_index"], idx],
                                "message": (
                                    f"Duplicate identical policy cell ({caller}, {target}, {action}) "
                                    f"in rule {prev['rule_index']} and rule {idx}"
                                ),
                            }
                        )

    if strict and conflicts:
        raise ConfigError("; ".join(c["message"] for c in conflicts))

    matrix: dict[str, dict[str, dict[str, dict[str, Any]]]] = {}
    cell_count = 0
    for caller in VALID_POLICY_CALLERS:
        t_map: dict[str, dict[str, dict[str, Any]]] = {}
        for target in VALID_POLICY_TARGETS:
            a_map: dict[str, dict[str, Any]] = {}
            for action in VALID_POLICY_ACTIONS:
                cell_count += 1
                if caller == "unknown":
                    a_map[action] = {
                        "effect": "deny",
                        "constraints": {},
                        "rule_index": None,
                        "rule_id": None,
                        "source": "hard_denied",
                    }
                    continue
                matched = explicit_cells.get((caller, target, action))
                if matched is not None:
                    a_map[action] = copy.deepcopy(matched)
                else:
                    a_map[action] = {
                        "effect": default_effect,
                        "constraints": {},
                        "rule_index": None,
                        "rule_id": None,
                        "source": "default",
                    }
            t_map[target] = a_map
        matrix[caller] = t_map

    return {
        "matrix": matrix,
        "entry_overrides": entry_overrides,
        "cell_count": cell_count,
        "override_count": len(entry_overrides),
        "conflicts": conflicts,
        "duplicates": duplicates,
    }


def validate_config_bundle(
    profile: dict[str, Any],
    roster: dict[str, Any],
    policy: dict[str, Any],
    *,
    config_dir: str = "",
    config_dir_source: str = "memory",
    files_meta: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Validate in-memory profile, roster, and policy dicts and return structured report."""
    errors: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []

    p_err0 = len(errors)
    _validate_profile(profile, errors, warnings)
    p_ok = len(errors) == p_err0

    r_err0 = len(errors)
    _validate_roster(roster, errors, warnings)
    r_ok = len(errors) == r_err0

    pol_err0 = len(errors)
    pol_struct_ok = _validate_policy_structure(policy, errors)
    matrix_cells = 0
    override_count = 0
    if pol_struct_ok:
        expanded = expand_policy_matrix(policy, strict=False)
        matrix_cells = expanded["cell_count"]
        override_count = expanded["override_count"]
        errors.extend(expanded["conflicts"])
        warnings.extend(expanded["duplicates"])
        if isinstance(roster, Mapping):
            _validate_policy_against_roster(policy, roster, errors)
    pol_ok = len(errors) == pol_err0

    meta = copy.deepcopy(files_meta) if files_meta is not None else {
        PROFILE_FILENAME: {"exists": False},
        ROSTER_FILENAME: {"exists": False},
        POLICY_FILENAME: {"exists": False},
    }
    meta[PROFILE_FILENAME]["valid"] = p_ok
    meta[ROSTER_FILENAME]["valid"] = r_ok
    meta[POLICY_FILENAME]["valid"] = pol_ok

    return {
        "ok": len(errors) == 0,
        "config_dir": config_dir,
        "config_dir_source": config_dir_source,
        "files": meta,
        "errors": errors,
        "warnings": warnings,
        "policy_matrix_cells": matrix_cells,
        "policy_override_count": override_count,
    }


def validate_config(config_dir: str | Path | None = None) -> dict[str, Any]:
    """Load and validate profile.json, roster.json, and policy.json under config_dir."""
    cfg_dir, cfg_source = resolve_config_dir_with_source(config_dir)
    p_path = cfg_dir / PROFILE_FILENAME
    r_path = cfg_dir / ROSTER_FILENAME
    pol_path = cfg_dir / POLICY_FILENAME

    p_exists, p_raw, p_read_err = _read_json_file(p_path, PROFILE_FILENAME)
    r_exists, r_raw, r_read_err = _read_json_file(r_path, ROSTER_FILENAME)
    pol_exists, pol_raw, pol_read_err = _read_json_file(pol_path, POLICY_FILENAME)

    errors: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []

    files_meta: dict[str, dict[str, Any]] = {
        PROFILE_FILENAME: {"path": str(p_path), "exists": p_exists, "valid": p_read_err is None},
        ROSTER_FILENAME: {"path": str(r_path), "exists": r_exists, "valid": r_read_err is None},
        POLICY_FILENAME: {"path": str(pol_path), "exists": pol_exists, "valid": pol_read_err is None},
    }

    if p_read_err is not None:
        errors.append(p_read_err)
    else:
        p_err0 = len(errors)
        if p_raw is not None:
            _validate_schema_version(p_raw, PROFILE_FILENAME, errors)
            eff_profile = _deep_merge_dicts(default_profile(), p_raw)
        else:
            eff_profile = default_profile()
        _validate_profile(eff_profile, errors, warnings, check_schema=False)
        files_meta[PROFILE_FILENAME]["valid"] = len(errors) == p_err0

    eff_roster: dict[str, Any] | None = None
    if r_read_err is not None:
        errors.append(r_read_err)
    else:
        r_err0 = len(errors)
        eff_roster = copy.deepcopy(r_raw) if r_raw is not None else default_roster()
        _validate_roster(eff_roster, errors, warnings)
        files_meta[ROSTER_FILENAME]["valid"] = len(errors) == r_err0

    matrix_cells = 0
    override_count = 0
    if pol_read_err is not None:
        errors.append(pol_read_err)
    else:
        pol_err0 = len(errors)
        eff_policy = copy.deepcopy(pol_raw) if pol_raw is not None else default_policy()
        if _validate_policy_structure(eff_policy, errors):
            if pol_raw is not None:
                eff_policy, _ = migrate_pre_read_policy(eff_policy)
            expanded = expand_policy_matrix(eff_policy, strict=False)
            matrix_cells = expanded["cell_count"]
            override_count = expanded["override_count"]
            errors.extend(expanded["conflicts"])
            warnings.extend(expanded["duplicates"])
            if eff_roster is not None:
                _validate_policy_against_roster(eff_policy, eff_roster, errors)
        files_meta[POLICY_FILENAME]["valid"] = len(errors) == pol_err0

    return {
        "ok": len(errors) == 0,
        "config_dir": str(cfg_dir),
        "config_dir_source": cfg_source,
        "files": files_meta,
        "errors": errors,
        "warnings": warnings,
        "policy_matrix_cells": matrix_cells,
        "policy_override_count": override_count,
    }


def load_config_bundle(config_dir: str | Path | None = None) -> dict[str, Any]:
    """Load effective profile, roster, and policy with per-key provenance tracking."""
    cfg_dir, cfg_source = resolve_config_dir_with_source(config_dir)
    p_path = cfg_dir / PROFILE_FILENAME
    r_path = cfg_dir / ROSTER_FILENAME
    pol_path = cfg_dir / POLICY_FILENAME

    p_exists, p_raw, p_read_err = _read_json_file(p_path, PROFILE_FILENAME)
    r_exists, r_raw, r_read_err = _read_json_file(r_path, ROSTER_FILENAME)
    pol_exists, pol_raw, pol_read_err = _read_json_file(pol_path, POLICY_FILENAME)

    read_errors = [e for e in (p_read_err, r_read_err, pol_read_err) if e is not None]
    if read_errors:
        raise ConfigError("; ".join(e["message"] for e in read_errors))

    if p_raw is not None:
        sv_errs: list[dict[str, Any]] = []
        _validate_schema_version(p_raw, PROFILE_FILENAME, sv_errs)
        if sv_errs:
            raise ConfigError(sv_errs[0]["message"])
        eff_profile = _deep_merge_dicts(default_profile(), p_raw)
        # R8 existing-install migration: pre-0.9 profile.json files lacking `privacy`
        # preserve prior behaviour (both toggles enabled) while fresh installs default OFF.
        migrated_privacy = "privacy" not in p_raw
        if migrated_privacy:
            eff_profile["privacy"] = {
                "readAccountUsageFiles": True,
                "autoAgyUsageProbes": True,
            }
    else:
        eff_profile = default_profile()
        migrated_privacy = False

    eff_roster = copy.deepcopy(r_raw) if r_raw is not None else default_roster()
    if pol_raw is not None:
        raw_pol_errs: list[dict[str, Any]] = []
        if _validate_policy_structure(pol_raw, raw_pol_errs):
            eff_policy, _migrated_read_policy = migrate_pre_read_policy(pol_raw)
        else:
            eff_policy = copy.deepcopy(pol_raw)
    else:
        eff_policy = default_policy()

    files_meta = {
        PROFILE_FILENAME: {"path": str(p_path), "exists": p_exists},
        ROSTER_FILENAME: {"path": str(r_path), "exists": r_exists},
        POLICY_FILENAME: {"path": str(pol_path), "exists": pol_exists},
    }
    validation = validate_config_bundle(
        eff_profile,
        eff_roster,
        eff_policy,
        config_dir=str(cfg_dir),
        config_dir_source=cfg_source,
        files_meta=files_meta,
    )
    if not validation["ok"]:
        raise ConfigError("; ".join(e["message"] for e in validation["errors"]))

    provenance: dict[str, dict[str, Any]] = {}
    _collect_profile_provenance(
        "profile",
        eff_profile,
        p_raw,
        p_raw is not None,
        provenance,
    )
    if migrated_privacy:
        provenance["profile.privacy.readAccountUsageFiles"] = {
            "value": True,
            "source": "migrated_existing_install",
        }
        provenance["profile.privacy.autoAgyUsageProbes"] = {
            "value": True,
            "source": "migrated_existing_install",
        }
    _collect_flat_provenance(
        "roster",
        eff_roster,
        ROSTER_FILENAME if r_raw is not None else "default",
        provenance,
    )
    _collect_flat_provenance(
        "policy",
        eff_policy,
        POLICY_FILENAME if pol_raw is not None else "default",
        provenance,
    )

    return {
        "ok": True,
        "config_dir": str(cfg_dir),
        "config_dir_source": cfg_source,
        "files": files_meta,
        "profile": eff_profile,
        "roster": eff_roster,
        "policy": eff_policy,
        "provenance": provenance,
    }


def _file_sha256_or_absent(path: Path) -> str:
    if path.is_file():
        return hashlib.sha256(path.read_bytes()).hexdigest()
    return "absent"


def _compute_bundle_versions(cfg_dir: Path) -> dict[str, str]:
    p_sha = _file_sha256_or_absent(cfg_dir / PROFILE_FILENAME)
    r_sha = _file_sha256_or_absent(cfg_dir / ROSTER_FILENAME)
    pol_sha = _file_sha256_or_absent(cfg_dir / POLICY_FILENAME)
    pr_sha = _file_sha256_or_absent(cfg_dir / PRICING_FILENAME)
    bundle_src = json.dumps(
        {
            "profile_sha256": p_sha,
            "roster_sha256": r_sha,
            "policy_sha256": pol_sha,
            "pricing_sha256": pr_sha,
        },
        sort_keys=True,
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    return {
        "profile_sha256": p_sha,
        "roster_sha256": r_sha,
        "policy_sha256": pol_sha,
        "pricing_sha256": pr_sha,
        "bundle_version": hashlib.sha256(bundle_src).hexdigest(),
    }


def _is_test_mode_active() -> bool:
    for key in ("LORDOFAGENT_TEST_MODE", "LOA_TEST_HARNESS"):
        if os.environ.get(key, "").strip().lower() in ("1", "true", "yes", "on"):
            return True
    if os.environ.get("PYTEST_CURRENT_TEST", "").strip():
        return True
    return "unittest" in sys.modules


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


def _assert_not_live_config_write(cfg_dir: Path) -> None:
    if not _is_test_mode_active():
        return
    roots: list[Path] = []
    try:
        plat = get_platform()
        lad = plat.known_local_app_data()
        roots.append(lad / "LordOfAgent" / "config")
    except Exception:
        lad_env = os.environ.get("LOCALAPPDATA", "").strip()
        if lad_env:
            roots.append(Path(lad_env) / "LordOfAgent" / "config")
    roots.append(Path.home() / ".config" / "LordOfAgent")

    tgt_lex = _norm_guard_path(cfg_dir, resolve_real=False)
    tgt_real = _norm_guard_path(cfg_dir, resolve_real=True)
    for root in roots:
        r_lex = _norm_guard_path(root, resolve_real=False)
        r_real = _norm_guard_path(root, resolve_real=True)
        if (
            _is_same_or_inside_norm(tgt_lex, r_lex)
            or _is_same_or_inside_norm(tgt_lex, r_real)
            or _is_same_or_inside_norm(tgt_real, r_lex)
            or _is_same_or_inside_norm(tgt_real, r_real)
        ):
            raise ConfigTransactionError(
                f"Refusing config mutation on live directory {root} while test mode is active (target={cfg_dir})",
                error_code="live_config_blocked_in_test",
                details={"config_dir": str(cfg_dir), "protected_root": str(root)},
            )


def get_config_bundle_with_versions(
    config_dir: str | Path | None = None,
) -> dict[str, Any]:
    """Read-only load of effective profile, roster, policy, pricing, versions, and provenance."""
    from .usage import load_pricing

    bundle = load_config_bundle(config_dir=config_dir)
    cfg_dir = Path(bundle["config_dir"])
    pricing = load_pricing(config_dir=cfg_dir)
    versions = _compute_bundle_versions(cfg_dir)
    return {
        **bundle,
        "pricing": pricing,
        "versions": versions,
    }


def compute_config_apply_auth_binding(payload: Mapping[str, Any]) -> tuple[str, str]:
    """Compute canonical (target, content_digest) binding for transactional config apply."""
    sections: list[str] = []
    if payload.get("profile_patch") is not None:
        sections.append("profile")
    if payload.get("roster") is not None:
        sections.append("roster")
    if payload.get("policy") is not None:
        sections.append("policy")
    if payload.get("pricing") is not None:
        sections.append("pricing")
    sections.sort()

    target_ids: set[str] = set()
    roster_obj = payload.get("roster")
    if isinstance(roster_obj, Mapping):
        raw_targets = roster_obj.get("targets")
        if isinstance(raw_targets, Mapping):
            for k in raw_targets.keys():
                if isinstance(k, str) and k.strip():
                    target_ids.add(k.strip())
        raw_defaults = roster_obj.get("defaults")
        if isinstance(raw_defaults, Mapping):
            for v in raw_defaults.values():
                if isinstance(v, str) and v.strip():
                    target_ids.add(v.strip())
                elif isinstance(v, Mapping):
                    for rv in v.values():
                        if isinstance(rv, str) and rv.strip():
                            target_ids.add(rv.strip())
                        elif isinstance(rv, Mapping):
                            tref = rv.get("target")
                            if isinstance(tref, str) and tref.strip():
                                target_ids.add(tref.strip())

    policy_obj = payload.get("policy")
    if isinstance(policy_obj, Mapping):
        raw_rules = policy_obj.get("rules")
        if isinstance(raw_rules, list):
            for rule in raw_rules:
                if not isinstance(rule, Mapping):
                    continue
                raw_te = rule.get("targetEntry")
                if isinstance(raw_te, str) and raw_te.strip():
                    target_ids.add(raw_te.strip())
                raw_tgts = rule.get("target")
                if isinstance(raw_tgts, list):
                    for t in raw_tgts:
                        if isinstance(t, str) and t.strip():
                            target_ids.add(t.strip())

    pricing_obj = payload.get("pricing")
    if isinstance(pricing_obj, Mapping):
        raw_provs = pricing_obj.get("providers")
        if isinstance(raw_provs, Mapping):
            for prov in raw_provs.keys():
                if isinstance(prov, str) and prov.strip():
                    target_ids.add(prov.strip())

    target = f"sections={','.join(sections)};targets={','.join(sorted(target_ids))}"
    canonical_payload = json.dumps(
        {
            "expected_versions": payload.get("expected_versions"),
            "profile_patch": payload.get("profile_patch"),
            "roster": payload.get("roster"),
            "policy": payload.get("policy"),
            "pricing": payload.get("pricing"),
        },
        sort_keys=True,
        ensure_ascii=False,
        separators=(",", ":"),
    )
    digest = hashlib.sha256(canonical_payload.encode("utf-8")).hexdigest()
    return target, digest


def _verify_expected_versions(
    expected_versions: Mapping[str, Any],
    actual_versions: Mapping[str, str],
) -> None:
    if not isinstance(expected_versions, Mapping) or not expected_versions:
        raise ConfigTransactionError(
            "expected_versions must be a non-empty object",
            error_code="invalid_expected_versions",
        )
    has_bundle = isinstance(expected_versions.get("bundle_version"), str)
    has_triple = all(
        isinstance(expected_versions.get(k), str)
        for k in ("profile_sha256", "roster_sha256", "policy_sha256")
    )
    if not has_bundle and not has_triple:
        raise ConfigTransactionError(
            "expected_versions must include bundle_version or (profile_sha256, roster_sha256, policy_sha256)",
            error_code="invalid_expected_versions",
        )

    mismatches: dict[str, dict[str, Any]] = {}
    for key in (
        "profile_sha256",
        "roster_sha256",
        "policy_sha256",
        "pricing_sha256",
        "bundle_version",
    ):
        if key in expected_versions and expected_versions[key] is not None:
            exp_val = str(expected_versions[key])
            act_val = actual_versions.get(key)
            if exp_val != act_val:
                mismatches[key] = {"expected": exp_val, "actual": act_val}

    if mismatches:
        raise ConfigTransactionError(
            "Configuration changed externally since snapshot (concurrent modification)",
            error_code="concurrent_modification",
            details={
                "mismatches": mismatches,
                "expected_versions": dict(expected_versions),
                "actual_versions": dict(actual_versions),
            },
        )


def _prepare_candidate_config(
    cfg_dir: Path,
    cfg_source: str,
    *,
    profile_patch: Mapping[str, Any] | None,
    roster_new: Mapping[str, Any] | None,
    policy_new: Mapping[str, Any] | None,
    pricing_new: Mapping[str, Any] | None,
) -> tuple[dict[str, dict[str, Any]], dict[str, Any]]:
    from .usage import validate_pricing_data

    p_path = cfg_dir / PROFILE_FILENAME
    r_path = cfg_dir / ROSTER_FILENAME
    pol_path = cfg_dir / POLICY_FILENAME

    p_exists, p_raw, p_err = _read_json_file(p_path, PROFILE_FILENAME)
    r_exists, r_raw, r_err = _read_json_file(r_path, ROSTER_FILENAME)
    pol_exists, pol_raw, pol_err = _read_json_file(pol_path, POLICY_FILENAME)

    read_errs = [e for e in (p_err, r_err, pol_err) if e is not None]
    if read_errs:
        raise ConfigTransactionError(
            "; ".join(e["message"] for e in read_errs),
            error_code="validation_failed",
            details={"errors": read_errs},
        )

    files_to_write: dict[str, dict[str, Any]] = {}

    if profile_patch is not None:
        base_profile_disk = (
            copy.deepcopy(p_raw) if p_raw is not None else default_profile()
        )
        # Preserve pre-0.9 existing-install privacy opt-in migration on partial profile edits
        if p_exists and p_raw is not None and "privacy" not in p_raw:
            base_profile_disk["privacy"] = {
                "readAccountUsageFiles": True,
                "autoAgyUsageProbes": True,
            }
        candidate_profile_disk = _deep_merge_dicts(
            base_profile_disk, dict(profile_patch)
        )
        files_to_write[PROFILE_FILENAME] = candidate_profile_disk
        eff_profile = _deep_merge_dicts(default_profile(), candidate_profile_disk)
    else:
        candidate_profile_disk = copy.deepcopy(p_raw) if p_raw is not None else default_profile()
        eff_profile = (
            _deep_merge_dicts(default_profile(), p_raw)
            if p_raw is not None
            else default_profile()
        )
        if p_exists and p_raw is not None and "privacy" not in p_raw:
            eff_profile["privacy"] = {
                "readAccountUsageFiles": True,
                "autoAgyUsageProbes": True,
            }

    if roster_new is not None:
        eff_roster = copy.deepcopy(dict(roster_new))
        files_to_write[ROSTER_FILENAME] = eff_roster
    else:
        eff_roster = copy.deepcopy(r_raw) if r_raw is not None else default_roster()

    if policy_new is not None:
        eff_policy = copy.deepcopy(dict(policy_new))
        files_to_write[POLICY_FILENAME] = eff_policy
    else:
        eff_policy = copy.deepcopy(pol_raw) if pol_raw is not None else default_policy()

    files_meta = {
        PROFILE_FILENAME: {"path": str(p_path), "exists": p_exists or (PROFILE_FILENAME in files_to_write)},
        ROSTER_FILENAME: {"path": str(r_path), "exists": r_exists or (ROSTER_FILENAME in files_to_write)},
        POLICY_FILENAME: {"path": str(pol_path), "exists": pol_exists or (POLICY_FILENAME in files_to_write)},
    }

    sv_errors: list[dict[str, Any]] = []
    if profile_patch is not None or p_raw is not None:
        _validate_schema_version(candidate_profile_disk, PROFILE_FILENAME, sv_errors)

    validation = validate_config_bundle(
        eff_profile,
        eff_roster,
        eff_policy,
        config_dir=str(cfg_dir),
        config_dir_source=cfg_source,
        files_meta=files_meta,
    )
    all_errors = sv_errors + list(validation.get("errors") or [])

    if pricing_new is not None:
        try:
            validated_pricing = validate_pricing_data(pricing_new)
            if not validated_pricing.get("updatedAt"):
                validated_pricing["updatedAt"] = (
                    datetime.now(timezone.utc)
                    .isoformat(timespec="milliseconds")
                    .replace("+00:00", "Z")
                )
            if validated_pricing.get("source") is None:
                validated_pricing["source"] = "user"
            files_to_write[PRICING_FILENAME] = validated_pricing
        except ConfigError as exc:
            all_errors.append(
                {
                    "code": "invalid_pricing",
                    "file": PRICING_FILENAME,
                    "field": "",
                    "message": str(exc),
                }
            )

    if all_errors:
        raise ConfigTransactionError(
            "; ".join(str(e.get("message") or e) for e in all_errors),
            error_code="validation_failed",
            details={"errors": all_errors, "validation": validation},
        )

    return files_to_write, validation


def _atomic_write_bytes_direct(path: Path, raw_bytes: bytes) -> None:
    from .state import replace_with_retry
    import threading
    import uuid

    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_name = f".{path.name}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:8]}.tmp"
    tmp_path = path.parent / tmp_name
    try:
        with open(tmp_path, "wb") as fh:
            fh.write(raw_bytes)
            fh.flush()
            os.fsync(fh.fileno())
        replace_with_retry(tmp_path, path)
    finally:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass


def apply_config_transaction(
    payload: Mapping[str, Any],
    *,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    state: dict[str, Any] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], list[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[[str, str, str, str, str], dict[str, Any] | None] | None = None,
    requested_by: str | None = None,
    _pre_write_hook: Callable[[Path, str], None] | None = None,
) -> dict[str, Any]:
    """Validate and atomically apply profile/roster/policy/pricing changes with UI token & rollback."""
    from .policy import PolicyMutationForbiddenError, resolve_caller
    from .state import StateLock, atomic_write_json
    from .usage import load_pricing

    if not isinstance(payload, Mapping):
        raise ConfigTransactionError(
            "Config apply payload must be a JSON object",
            error_code="invalid_payload",
        )

    expected_versions = payload.get("expected_versions")
    if not isinstance(expected_versions, Mapping):
        raise ConfigTransactionError(
            "expected_versions is required in config apply payload",
            error_code="invalid_expected_versions",
        )

    profile_patch = payload.get("profile_patch")
    roster_new = payload.get("roster")
    policy_new = payload.get("policy")
    pricing_new = payload.get("pricing")

    for name, sec in (
        ("profile_patch", profile_patch),
        ("roster", roster_new),
        ("policy", policy_new),
        ("pricing", pricing_new),
    ):
        if sec is not None and not isinstance(sec, Mapping):
            raise ConfigTransactionError(
                f"{name} must be a JSON object when provided",
                error_code="invalid_payload",
            )

    cfg_dir, cfg_source = resolve_config_dir_with_source(config_dir)
    _assert_not_live_config_write(cfg_dir)

    auth_target, auth_digest = compute_config_apply_auth_binding(payload)
    from .policy import compute_operation_digest

    cfg_op_digest = compute_operation_digest(
        action="config_apply",
        destination=auth_target,
        resources={"content_digest": auth_digest, "target": auth_target},
    )
    caller_ident = resolve_caller(
        action="config_apply",
        target=auth_target,
        content_digest=auth_digest,
        operation_digest=cfg_op_digest,
        env=env,
        state=state,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        requested_by=requested_by,
    )
    if caller_ident.caller != "human" or not caller_ident.ui_token_verified:
        raise PolicyMutationForbiddenError(
            "applying configuration changes requires a verified one-time UI authorization token "
            f"(resolved caller={caller_ident.caller!r}, source={caller_ident.source!r}, "
            f"ui_token_verified={caller_ident.ui_token_verified})",
            details={"caller_identity": caller_ident.to_dict()},
        )

    # Pre-lock read-only verification (touches zero files or directories if invalid/stale)
    pre_versions = _compute_bundle_versions(cfg_dir)
    _verify_expected_versions(expected_versions, pre_versions)
    _prepare_candidate_config(
        cfg_dir,
        cfg_source,
        profile_patch=profile_patch,
        roster_new=roster_new,
        policy_new=policy_new,
        pricing_new=pricing_new,
    )

    cfg_dir.mkdir(parents=True, exist_ok=True)
    lock_path = cfg_dir / CONFIG_LOCK_FILENAME
    with StateLock(lock_path, timeout=15.0):
        locked_versions = _compute_bundle_versions(cfg_dir)
        _verify_expected_versions(expected_versions, locked_versions)

        files_to_write, _ = _prepare_candidate_config(
            cfg_dir,
            cfg_source,
            profile_patch=profile_patch,
            roster_new=roster_new,
            policy_new=policy_new,
            pricing_new=pricing_new,
        )

        if not files_to_write:
            snap = get_config_bundle_with_versions(cfg_dir)
            return {
                **snap,
                "applied": True,
                "written_files": [],
                "backup_dir": None,
                "caller_identity": caller_ident.to_dict(),
            }

        existed_before: dict[str, bytes | None] = {}
        existing_names: list[str] = []
        for fname in files_to_write:
            fpath = cfg_dir / fname
            if fpath.is_file():
                existed_before[fname] = fpath.read_bytes()
                existing_names.append(fname)
            else:
                existed_before[fname] = None

        backup_dir: Path | None = None
        if existing_names:
            stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
            backup_dir = cfg_dir / CONFIG_BACKUPS_DIRNAME / stamp
            backup_dir.mkdir(parents=True, exist_ok=True)
            for fname in existing_names:
                _atomic_write_bytes_direct(backup_dir / fname, existed_before[fname] or b"")

        written_files: list[str] = []
        try:
            for fname, data in files_to_write.items():
                target_path = cfg_dir / fname
                if _pre_write_hook is not None:
                    _pre_write_hook(target_path, fname)
                atomic_write_json(target_path, data)
                written_files.append(fname)

            post_val = validate_config(cfg_dir)
            if not post_val.get("ok"):
                raise ConfigTransactionError(
                    "Post-write validation failed: "
                    + "; ".join(str(e.get("message") or e) for e in post_val.get("errors", [])),
                    error_code="post_write_validation_failed",
                    details={"validation": post_val},
                )
            if PRICING_FILENAME in files_to_write:
                load_pricing(config_dir=cfg_dir)
        except Exception as exc:
            rollback_errors: list[str] = []
            for fname, prev_bytes in existed_before.items():
                target_path = cfg_dir / fname
                try:
                    if prev_bytes is None:
                        if target_path.exists():
                            target_path.unlink()
                    else:
                        _atomic_write_bytes_direct(target_path, prev_bytes)
                except OSError as rb_exc:
                    rollback_errors.append(f"{fname}: {rb_exc}")

            raise ConfigTransactionError(
                f"Config apply failed and rolled back: {exc}",
                error_code="transaction_rolled_back",
                details={
                    "rolled_back": len(rollback_errors) == 0,
                    "rollback_errors": rollback_errors,
                    "attempted_files": list(files_to_write.keys()),
                    "backup_dir": str(backup_dir) if backup_dir is not None else None,
                },
            ) from exc

    updated_bundle = get_config_bundle_with_versions(cfg_dir)
    return {
        **updated_bundle,
        "applied": True,
        "written_files": written_files,
        "backup_dir": str(backup_dir) if backup_dir is not None else None,
        "caller_identity": caller_ident.to_dict(),
    }
