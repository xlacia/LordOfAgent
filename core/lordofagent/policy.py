"""Policy evaluation, caller identification, and non-escalation checks for LordOfAgent."""

from __future__ import annotations

import copy
import ctypes
from ctypes import wintypes
from dataclasses import dataclass, field
import hashlib
import hmac
import json
import os
from pathlib import Path
import shlex
from typing import Any, Callable, Iterable, Mapping
import urllib.error
import urllib.parse
import urllib.request

from .config import (
    ConfigError,
    POLICY_MATRIX_CELL_COUNT,
    ROSTER_FILENAME,
    VALID_EFFORTS,
    VALID_POLICY_ACTIONS,
    VALID_POLICY_CALLERS,
    VALID_POLICY_EFFECTS,
    VALID_POLICY_TARGETS,
    VALID_RESUME_SCOPES,
    _assert_not_live_config_write,
    _read_json_file,
    _validate_policy_against_roster,
    _validate_policy_structure,
    default_policy,
    default_roster,
    expand_policy_matrix,
    migrate_pre_read_policy,
    resolve_auto_handover,
    resolve_config_dir,
)
from .proc_win import _snapshot_process_map, get_process_start_time_ms, toolhelp32_parent_chain
from .schema import NOTE_TASK_CLIS
from .state import atomic_write_json

UI_AUTH_URL_ENV = "LORDOFAGENT_UI_AUTH_URL"
UI_AUTH_TOKEN_ENV = "LORDOFAGENT_UI_AUTH_TOKEN"
TASK_ID_ENV = "LORDOFAGENT_TASK_ID"
PRESET_TASK_ID_ENV = "LORDOFAGENT_PRESET_TASK_ID"

STRIPPED_UI_AUTH_ENV_VARS: tuple[str, ...] = (
    UI_AUTH_URL_ENV,
    UI_AUTH_TOKEN_ENV,
)

CLI_EXE_MAP: dict[str, str] = {
    "claude": "claude",
    "claude.exe": "claude",
    "codex": "codex",
    "codex.exe": "codex",
    "agy": "agy",
    "agy.exe": "agy",
    "antigravity": "agy",
    "antigravity.exe": "agy",
}

HOST_ROOT_EXES: frozenset[str] = frozenset(
    {
        "explorer",
        "explorer.exe",
        "wt",
        "wt.exe",
        "windowsterminal",
        "windowsterminal.exe",
        "code",
        "code.exe",
        "code - insiders",
        "code - insiders.exe",
        "vscodium",
        "vscodium.exe",
        "cursor",
        "cursor.exe",
    }
)

INTERACTIVE_SHELL_EXES: frozenset[str] = frozenset(
    {
        "powershell",
        "powershell.exe",
        "pwsh",
        "pwsh.exe",
        "cmd",
        "cmd.exe",
        "conhost",
        "conhost.exe",
        "openconsole",
        "openconsole.exe",
        "bash",
        "bash.exe",
        "sh",
        "sh.exe",
        "zsh",
        "zsh.exe",
        "wsl",
        "wsl.exe",
    }
)

SERVICE_OR_NON_INTERACTIVE_EXES: frozenset[str] = frozenset(
    {
        "services",
        "services.exe",
        "svchost",
        "svchost.exe",
        "taskeng",
        "taskeng.exe",
        "taskhostw",
        "taskhostw.exe",
        "wmiprvse",
        "wmiprvse.exe",
        "sshd",
        "sshd.exe",
        "winrshost",
        "winrshost.exe",
    }
)

SCRIPT_HOST_EXES: frozenset[str] = frozenset(
    {
        "node",
        "node.exe",
        "powershell",
        "powershell.exe",
        "pwsh",
        "pwsh.exe",
        "cmd",
        "cmd.exe",
    }
)

IGNORED_WRAPPER_SCRIPTS: frozenset[str] = frozenset(
    {
        "invoke_codex.ps1",
        "invoke_codex.js",
        "invoke_agy.ps1",
        "hub.py",
    }
)

_CLAUDE_NOTE_CLIS: frozenset[str] = frozenset(
    {
        "claude",
        "claude_note",
        "claude_note_only",
        "claude_handoff",
        "claude_copy",
        *(str(x).strip().lower() for x in NOTE_TASK_CLIS),
    }
)


class PolicyError(RuntimeError):
    """Base error for fail-closed policy and non-escalation checks."""

    code: str = "policy_denied"
    exit_code: int = 4

    def __init__(
        self,
        message: str,
        *,
        code: str | None = None,
        exit_code: int | None = None,
        decision: PolicyDecision | None = None,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        if code is not None:
            self.code = code
        if exit_code is not None:
            self.exit_code = exit_code
        self.decision = decision
        self.details = dict(details or {})

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "ok": False,
            "error": self.code,
            "message": str(self),
        }
        if self.decision is not None:
            payload["effect"] = self.decision.effect
            payload["decision"] = self.decision.to_dict()
        if self.details:
            payload["details"] = dict(self.details)
        return payload


class PolicyDeniedError(PolicyError):
    """Raised when an action is denied by policy or fail-closed guard."""

    code = "policy_denied"
    exit_code = 4


class PolicyNoteOnlyError(PolicyError):
    """Raised when an action resolves to note_only where execution was requested."""

    code = "policy_note_only"
    exit_code = 5


class PolicyMutationForbiddenError(PolicyError):
    """Raised when a non-human caller attempts to modify policy.json."""

    code = "policy_mutation_forbidden"
    exit_code = 4


class ReviewerEscalationError(PolicyError):
    """Raised when a reviewer task tries to delegate, follow up, stage, or launch."""

    code = "reviewer_escalation_forbidden"
    exit_code = 4


@dataclass
class CallerIdentity:
    caller: str
    source: str
    caller_task_id: str | None = None
    caller_role: str | None = None
    ui_token_verified: bool = False
    ancestor_pids: list[int] = field(default_factory=list)
    matched_pid: int | None = None
    matched_process: str | None = None
    requested_by_audit: str | None = None
    details: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "caller": self.caller,
            "source": self.source,
            "caller_task_id": self.caller_task_id,
            "caller_role": self.caller_role,
            "ui_token_verified": self.ui_token_verified,
            "ancestor_pids": list(self.ancestor_pids),
            "matched_pid": self.matched_pid,
            "matched_process": self.matched_process,
            "requested_by_audit": self.requested_by_audit,
            "details": dict(self.details),
        }


@dataclass
class PolicyDecision:
    allowed: bool
    effect: str
    caller: str
    target: str
    action: str
    caller_source: str = ""
    resume_scope: str | None = None
    auto_handover: bool | None = None
    reason: str = ""
    rule_index: int | None = None
    matched_rule_index: int | None = None
    source: str = ""
    target_entry: str | None = None
    matched_target_entry: str | None = None
    inherited_from: str | None = None
    config_valid: bool = True
    caller_task_id: str | None = None
    caller_role: str | None = None
    target_task_id: str | None = None
    ui_token_verified: bool = False
    fork_check: dict[str, Any] | None = None
    config_dir: str | None = None
    policy_path: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "allowed": self.allowed,
            "effect": self.effect,
            "caller": self.caller,
            "caller_source": self.caller_source,
            "target": self.target,
            "action": self.action,
            "resumeScope": self.resume_scope,
            "autoHandover": self.auto_handover,
            "reason": self.reason,
            "rule_index": self.rule_index,
            "matched_rule_index": self.matched_rule_index if self.matched_rule_index is not None else self.rule_index,
            "source": self.source,
            "target_entry": self.target_entry,
            "matched_target_entry": self.matched_target_entry,
            "inherited_from": self.inherited_from,
            "config_valid": self.config_valid,
            "caller_task_id": self.caller_task_id,
            "caller_role": self.caller_role,
            "target_task_id": self.target_task_id,
            "ui_token_verified": self.ui_token_verified,
            "fork_check": copy.deepcopy(self.fork_check) if self.fork_check is not None else None,
            "config_dir": self.config_dir,
            "policy_path": self.policy_path,
        }


def normalize_digest_path(path_value: str | Path | None) -> str:
    """Path normalizer matching TypeScript normalizeDigestPath across platforms."""
    if path_value is None:
        return ""
    raw = str(path_value).strip()
    if not raw:
        return ""
    resolved = os.path.abspath(os.path.expanduser(raw))
    if os.name == "nt":
        if "~" in resolved:
            probe = resolved
            tail: list[str] = []
            while probe:
                if os.path.exists(probe):
                    try:
                        real_base = str(Path(probe).resolve())
                        resolved = (
                            os.path.join(real_base, *reversed(tail))
                            if tail
                            else real_base
                        )
                    except OSError:
                        pass
                    break
                parent = os.path.dirname(probe)
                if parent == probe:
                    break
                tail.append(os.path.basename(probe))
                probe = parent
        resolved = resolved.lower()
        stripped = resolved.rstrip("\\/")
        if len(stripped) == 2 and stripped[1] == ":":
            return stripped + "\\"
        return stripped
    if resolved == "/":
        return "/"
    return resolved.rstrip("/")


def compute_content_digest(value: Any = "") -> str:
    """Compute canonical SHA-256 hex digest matching Extension UiAuthServer."""
    if value is None:
        raw = b""
    elif isinstance(value, (bytes, bytearray)):
        raw = bytes(value)
    elif isinstance(value, (list, tuple)):
        raw = "\n".join("" if item is None else str(item) for item in value).encode("utf-8")
    else:
        raw = str(value).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _canonicalize_operation_resource(value: Any) -> Any:
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if isinstance(value, float):
        import math

        if not math.isfinite(value):
            return None
        return int(value) if value.is_integer() else value
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, Mapping):
        return {
            str(k): _canonicalize_operation_resource(v)
            for k, v in sorted(value.items(), key=lambda item: str(item[0]))
        }
    if isinstance(value, (list, tuple)):
        return [_canonicalize_operation_resource(v) for v in value]
    return str(value)


def canonical_json_dumps(value: Any) -> str:
    """Serialize canonical UTF-8 JSON matching TypeScript canonicalJsonStringify."""
    return json.dumps(
        _canonicalize_operation_resource(value),
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    )


def compute_operation_digest(
    *,
    action: str,
    destination: str,
    resources: Any = None,
) -> str:
    """Compute canonical SHA-256 hex digest over (action, resolved destination, resources)."""
    payload = {
        "v": 1,
        "action": str(action or ""),
        "destination": str(destination or ""),
        "resources": _canonicalize_operation_resource(resources),
    }
    raw = canonical_json_dumps(payload).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def compute_snapshot_digest(snapshot: Mapping[str, Any] | None) -> str | None:
    """Compute canonical SHA-256 digest over a validated preview snapshot payload."""
    if not isinstance(snapshot, Mapping):
        return None
    raw_turns = snapshot.get("turns")
    norm_turns = (
        sorted({int(x) for x in raw_turns})
        if isinstance(raw_turns, (list, tuple))
        else []
    )
    payload = {
        "item_id": str(snapshot.get("item_id") or ""),
        "mode": str(snapshot.get("mode") or ""),
        "rendered_text": str(snapshot.get("rendered_text") or ""),
        "source_key": str(snapshot.get("source_key") or ""),
        "source_turn_fp": (
            str(snapshot.get("source_turn_fp"))
            if snapshot.get("source_turn_fp") is not None
            else None
        ),
        "target_key": str(snapshot.get("target_key") or ""),
        "turns": norm_turns,
    }
    return hashlib.sha256(canonical_json_dumps(payload).encode("utf-8")).hexdigest()


def canonicalize_evidence_identities(
    evidence_files: Sequence[Any] | None,
) -> list[dict[str, Any]]:
    """Return canonical sorted list of evidence file identities {full, path}."""
    out: list[dict[str, Any]] = []
    if not evidence_files:
        return out
    for item in evidence_files:
        if isinstance(item, Mapping):
            raw_path = item.get("path")
            full_flag = bool(item.get("full", False))
        elif isinstance(item, (tuple, list)) and len(item) >= 1:
            raw_path = item[0]
            full_flag = bool(item[1]) if len(item) >= 2 else False
        else:
            raw_path = item
            full_flag = False
        norm_p = normalize_digest_path(raw_path)
        if norm_p:
            out.append({"full": full_flag, "path": norm_p})
    out.sort(key=lambda entry: (entry["path"], entry["full"]))
    return out


def compute_env_overrides_digest(
    env_overrides: Mapping[str, Any] | None,
) -> str:
    """Compute canonical SHA-256 digest over terminal/process env override map."""
    clean: dict[str, str | None] = {}
    if isinstance(env_overrides, Mapping):
        for k, v in env_overrides.items():
            key_s = str(k).strip()
            if not key_s:
                continue
            clean[key_s] = None if v is None else str(v)
    return hashlib.sha256(canonical_json_dumps(clean).encode("utf-8")).hexdigest()


def build_cleanup_apply_digests(
    *,
    ordered: Sequence[str],
    inventory_digest: str,
    config_dir: str | Path | None = None,
    state_dir: str | Path | None = None,
    runtime_dir: str | Path | None = None,
    allow_leftovers: bool = False,
) -> tuple[str, str, str]:
    """Return (target, content_digest, operation_digest) for cleanup_apply."""
    items_list = [str(c).strip().lower() for c in ordered if str(c).strip()]
    target = ",".join(items_list)
    inv_d = str(inventory_digest or "").strip()
    cdig = compute_content_digest(["cleanup_apply", target, inv_d])
    op_dig = compute_operation_digest(
        action="cleanup_apply",
        destination=target,
        resources={
            "allow_leftovers": bool(allow_leftovers),
            "config_dir": normalize_digest_path(config_dir),
            "inventory_digest": inv_d,
            "items": items_list,
            "runtime_dir": normalize_digest_path(runtime_dir),
            "state_dir": normalize_digest_path(state_dir),
        },
    )
    return target, cdig, op_dig


def build_tasks_cleanup_digests(
    *,
    older_than_days: int,
    state_dir: str | Path,
    plan_digest: str,
    include_interactive_history: bool = False,
) -> tuple[str, str, str]:
    """Return (target, content_digest, operation_digest) for tasks_cleanup."""
    days_i = int(older_than_days)
    norm_sd = normalize_digest_path(state_dir)
    pdig = str(plan_digest or "").strip()
    cdig = compute_content_digest(
        ["tasks_cleanup", str(days_i), norm_sd, pdig, "1" if include_interactive_history else "0"]
    )
    op_dig = compute_operation_digest(
        action="tasks_cleanup",
        destination="tasks",
        resources={
            "include_interactive_history": bool(include_interactive_history),
            "older_than_days": days_i,
            "plan_digest": pdig,
            "state_dir": norm_sd,
        },
    )
    return "tasks", cdig, op_dig


def build_stage_digests(
    *,
    source_key: str,
    target_key: str,
    mode: str,
    turns: Sequence[int],
    neutral_prompt: str = "",
    replace: bool = False,
    expected_dest_batch_id: str | None = None,
    expected_dest_revision: int | None = None,
    expected_dest_empty: bool = False,
    snapshot: Mapping[str, Any] | None = None,
    snapshot_digest: str | None = None,
    evidence_files: Sequence[Any] | None = None,
    expected_source_turn_fp: str | None = None,
    require_complete_turns: bool = False,
) -> tuple[str, str, str]:
    """Return (target, content_digest, operation_digest) for staging."""
    norm_turns = ",".join(str(t) for t in sorted({int(x) for x in turns}))
    clean_batch_id = (
        str(expected_dest_batch_id).strip()
        if isinstance(expected_dest_batch_id, str) and expected_dest_batch_id.strip()
        else None
    )
    clean_fp = (
        str(expected_source_turn_fp).strip()
        if isinstance(expected_source_turn_fp, str) and expected_source_turn_fp.strip()
        else None
    )
    eff_snap_digest = (
        str(snapshot_digest).strip()
        if isinstance(snapshot_digest, str) and snapshot_digest.strip()
        else compute_snapshot_digest(snapshot)
    )
    ev_idents = canonicalize_evidence_identities(evidence_files)
    cdig = compute_content_digest(
        f"{source_key}|{target_key}|{mode}|{norm_turns}|{neutral_prompt}"
    )
    op_dig = compute_operation_digest(
        action="stage",
        destination=target_key,
        resources={
            "evidence_count": len(ev_idents),
            "evidence_identities": ev_idents,
            "expected_dest_batch_id": clean_batch_id,
            "expected_dest_empty": bool(expected_dest_empty),
            "expected_dest_revision": expected_dest_revision,
            "expected_source_turn_fp": clean_fp,
            "has_snapshot": eff_snap_digest is not None,
            "mode": mode,
            "neutral_prompt": neutral_prompt,
            "replace": bool(replace),
            "require_complete_turns": bool(require_complete_turns),
            "snapshot_digest": eff_snap_digest,
            "source_key": source_key,
            "turns": norm_turns,
        },
    )
    return target_key, cdig, op_dig


def build_batch_edit_digests(
    *,
    expected_batch_id: str,
    item_id: str,
    old_target_key: str,
    new_target_key: str | None,
    source_key: str,
    mode: str,
    turns: Sequence[int],
    neutral_prompt: str = "",
    replace: bool = False,
    expected_dest_batch_id: str | None = None,
    expected_dest_revision: int | None = None,
    expected_dest_empty: bool = False,
    snapshot: Mapping[str, Any] | None = None,
    snapshot_digest: str | None = None,
    evidence_files: Sequence[Any] | None = None,
) -> tuple[str, str, str]:
    """Return (target, content_digest, operation_digest) for batch_edit_item."""
    dest_key = new_target_key if new_target_key is not None else old_target_key
    norm_turns = ",".join(str(t) for t in sorted({int(x) for x in turns}))
    clean_dest_bid = (
        str(expected_dest_batch_id).strip()
        if isinstance(expected_dest_batch_id, str) and expected_dest_batch_id.strip()
        else None
    )
    eff_snap_digest = (
        str(snapshot_digest).strip()
        if isinstance(snapshot_digest, str) and snapshot_digest.strip()
        else compute_snapshot_digest(snapshot)
    )
    ev_idents = canonicalize_evidence_identities(evidence_files)
    cdig = compute_content_digest(
        f"{expected_batch_id}|{item_id}|{old_target_key}|{new_target_key or ''}|{source_key}|{mode}|{norm_turns}|{neutral_prompt}"
    )
    op_dig = compute_operation_digest(
        action="batch_edit_item",
        destination=dest_key,
        resources={
            "evidence_count": len(ev_idents),
            "evidence_identities": ev_idents,
            "expected_batch_id": expected_batch_id,
            "expected_dest_batch_id": clean_dest_bid,
            "expected_dest_empty": bool(expected_dest_empty),
            "expected_dest_revision": expected_dest_revision,
            "has_snapshot": eff_snap_digest is not None,
            "item_id": item_id,
            "mode": mode,
            "neutral_prompt": neutral_prompt,
            "new_target_key": new_target_key,
            "old_target_key": old_target_key,
            "replace": bool(replace),
            "snapshot_digest": eff_snap_digest,
            "source_key": source_key,
            "turns": norm_turns,
        },
    )
    return dest_key, cdig, op_dig


def build_terminal_launch_digests(
    *,
    cli: str | None,
    cmd: str,
    backend: str,
    cwd: str | Path | None = None,
    prelude: str | None = None,
    env_overrides: Mapping[str, Any] | None = None,
    card_id: str | None = None,
    expected_session_key: str | None = None,
) -> tuple[str, str, str]:
    """Return (target, content_digest, operation_digest) for wt_launch/external terminal launch."""
    target = str(cli or "").strip()
    clean_cmd = str(cmd or "").strip()
    cmd_digest = compute_content_digest(clean_cmd)
    prelude_digest = compute_content_digest(str(prelude or ""))
    env_digest = compute_env_overrides_digest(env_overrides)
    op_dig = compute_operation_digest(
        action="wt_launch",
        destination=target,
        resources={
            "backend": str(backend or "windowsTerminal").strip() or "windowsTerminal",
            "card_id": str(card_id or "").strip(),
            "cmd_digest": cmd_digest,
            "cwd": normalize_digest_path(cwd),
            "env_overrides_digest": env_digest,
            "expected_session_key": str(expected_session_key or "").strip(),
            "prelude_digest": prelude_digest,
        },
    )
    return target, cmd_digest, op_dig


def _canonical_hooks_target(clis: Sequence[str]) -> tuple[list[str], str]:
    clean_clis = [str(c).strip().lower() for c in clis if str(c).strip()]
    if len(clean_clis) == 1:
        target = clean_clis[0]
    elif not clean_clis or tuple(clean_clis) == ("claude", "codex", "agy"):
        target = "all"
    else:
        target = ",".join(clean_clis)
    return clean_clis, target


def build_hooks_apply_digests(
    *,
    clis: Sequence[str],
    adopt_existing: bool = False,
    expected_sha256: str = "",
    preview_hash: str = "",
    claude_settings: str | Path | None = None,
    codex_hooks: str | Path | None = None,
    agy_hooks: str | Path | None = None,
    runtime_dir: str | Path | None = None,
    config_dir: str | Path | None = None,
) -> tuple[str, str, str]:
    """Return (target, content_digest, operation_digest) for hooks_apply."""
    clean_clis, target = _canonical_hooks_target(clis)
    exp_s = str(expected_sha256 or "")
    prev_s = str(preview_hash or "")
    cdig = compute_content_digest(
        [target, ("adopt" if adopt_existing else ""), exp_s]
    )
    op_dig = compute_operation_digest(
        action="hooks_apply",
        destination=target,
        resources={
            "adopt_existing": bool(adopt_existing),
            "agy_hooks": normalize_digest_path(agy_hooks),
            "claude_settings": normalize_digest_path(claude_settings),
            "clis": clean_clis,
            "codex_hooks": normalize_digest_path(codex_hooks),
            "config_dir": normalize_digest_path(config_dir),
            "expected_sha256": exp_s,
            "preview_hash": prev_s,
            "runtime_dir": normalize_digest_path(runtime_dir),
        },
    )
    return target, cdig, op_dig


def build_hooks_remove_digests(
    *,
    clis: Sequence[str],
    expected_sha256: str = "",
    claude_settings: str | Path | None = None,
    codex_hooks: str | Path | None = None,
    agy_hooks: str | Path | None = None,
    config_dir: str | Path | None = None,
    include_manifest_targets: bool = False,
) -> tuple[str, str, str]:
    """Return (target, content_digest, operation_digest) for hooks_remove."""
    clean_clis, target = _canonical_hooks_target(clis)
    exp_s = str(expected_sha256 or "")
    cdig = compute_content_digest([target, exp_s])
    op_dig = compute_operation_digest(
        action="hooks_remove",
        destination=target,
        resources={
            "agy_hooks": normalize_digest_path(agy_hooks),
            "claude_settings": normalize_digest_path(claude_settings),
            "clis": clean_clis,
            "codex_hooks": normalize_digest_path(codex_hooks),
            "config_dir": normalize_digest_path(config_dir),
            "expected_sha256": exp_s,
            "include_manifest_targets": bool(include_manifest_targets),
        },
    )
    return target, cdig, op_dig


def build_hooks_adopt_digests(
    *,
    clis: Sequence[str],
    expected_sha256: str = "",
    claude_settings: str | Path | None = None,
    codex_hooks: str | Path | None = None,
    agy_hooks: str | Path | None = None,
    runtime_dir: str | Path | None = None,
    config_dir: str | Path | None = None,
) -> tuple[str, str, str]:
    """Return (target, content_digest, operation_digest) for hooks_adopt."""
    clean_clis, target = _canonical_hooks_target(clis)
    exp_s = str(expected_sha256 or "")
    cdig = compute_content_digest([target, "adopt", exp_s])
    op_dig = compute_operation_digest(
        action="hooks_adopt",
        destination=target,
        resources={
            "agy_hooks": normalize_digest_path(agy_hooks),
            "claude_settings": normalize_digest_path(claude_settings),
            "clis": clean_clis,
            "codex_hooks": normalize_digest_path(codex_hooks),
            "config_dir": normalize_digest_path(config_dir),
            "expected_sha256": exp_s,
            "runtime_dir": normalize_digest_path(runtime_dir),
        },
    )
    return target, cdig, op_dig


def build_statusline_install_digests(
    *,
    resolved_settings_path: str | Path,
    desired_sha256: str,
    expected_sha256: str = "",
    runtime_dir: str | Path | None = None,
    config_dir: str | Path | None = None,
) -> tuple[str, str, str]:
    """Return (target, content_digest, operation_digest) for statusline_install."""
    raw_settings = str(resolved_settings_path)
    norm_settings = normalize_digest_path(resolved_settings_path)
    des_s = str(desired_sha256 or "")
    exp_s = str(expected_sha256 or "")
    cdig = compute_content_digest([raw_settings, des_s, exp_s])
    op_dig = compute_operation_digest(
        action="statusline_install",
        destination=norm_settings,
        resources={
            "config_dir": normalize_digest_path(config_dir),
            "desired_sha256": des_s,
            "expected_sha256": exp_s,
            "resolved_settings_path": norm_settings,
            "runtime_dir": normalize_digest_path(runtime_dir),
        },
    )
    return raw_settings, cdig, op_dig


def build_statusline_remove_digests(
    *,
    resolved_settings_path: str | Path,
    expected_sha256: str = "",
    runtime_dir: str | Path | None = None,
    config_dir: str | Path | None = None,
) -> tuple[str, str, str]:
    """Return (target, content_digest, operation_digest) for statusline_remove."""
    raw_settings = str(resolved_settings_path)
    norm_settings = normalize_digest_path(resolved_settings_path)
    exp_s = str(expected_sha256 or "")
    cdig = compute_content_digest([raw_settings, exp_s])
    op_dig = compute_operation_digest(
        action="statusline_remove",
        destination=norm_settings,
        resources={
            "config_dir": normalize_digest_path(config_dir),
            "expected_sha256": exp_s,
            "resolved_settings_path": norm_settings,
            "runtime_dir": normalize_digest_path(runtime_dir),
        },
    )
    return raw_settings, cdig, op_dig


def build_skills_install_digests(
    *,
    dest_dir: str | Path,
    source_dir: str | Path,
    force: bool = False,
    inventory_digest: str = "",
    config_dir: str | Path | None = None,
    raw_dest_arg: str | None = None,
    raw_source_arg: str | None = None,
) -> tuple[str, str, str]:
    """Return (target, content_digest, operation_digest) for skills_install."""
    norm_dest = normalize_digest_path(dest_dir)
    norm_src = normalize_digest_path(source_dir)
    target = (
        str(raw_dest_arg).strip()
        if isinstance(raw_dest_arg, str) and raw_dest_arg.strip()
        else norm_dest
    )
    src_lbl = (
        str(raw_source_arg).strip()
        if isinstance(raw_source_arg, str) and raw_source_arg.strip()
        else norm_src
    )
    inv_d = str(inventory_digest or "").strip()
    cdig = compute_content_digest([target, src_lbl, "force" if force else "safe"])
    op_dig = compute_operation_digest(
        action="skills_install",
        destination=norm_dest,
        resources={
            "config_dir": normalize_digest_path(config_dir),
            "dest": norm_dest,
            "force": bool(force),
            "inventory_digest": inv_d,
            "source": norm_src,
        },
    )
    return target, cdig, op_dig


def build_task_cancel_digests(
    *,
    task_id: str,
    reason: str = "",
    force_abandon: bool = False,
) -> tuple[str, str, str]:
    """Return (target, content_digest, operation_digest) for task_cancel."""
    clean_tid = str(task_id or "").strip()
    clean_reason = str(reason or "").strip()
    cdig = compute_content_digest(
        ["task_cancel", clean_tid, clean_reason, "1" if force_abandon else "0"]
    )
    op_dig = compute_operation_digest(
        action="task_cancel",
        destination=clean_tid,
        resources={
            "force_abandon": bool(force_abandon),
            "reason": clean_reason,
            "task_id": clean_tid,
        },
    )
    return clean_tid, cdig, op_dig


def build_task_extend_deadline_digests(
    *,
    task_id: str,
    add_seconds: int | None = None,
    new_deadline_at: str | None = None,
    reason: str = "",
) -> tuple[str, str, str]:
    """Return (target, content_digest, operation_digest) for task_extend_deadline."""
    clean_tid = str(task_id or "").strip()
    clean_reason = str(reason or "").strip()
    clean_dl = str(new_deadline_at or "").strip()
    cdig = compute_content_digest(
        [
            "task_extend_deadline",
            clean_tid,
            "" if add_seconds is None else str(int(add_seconds)),
            clean_dl,
            clean_reason,
        ]
    )
    op_dig = compute_operation_digest(
        action="task_extend_deadline",
        destination=clean_tid,
        resources={
            "add_seconds": None if add_seconds is None else int(add_seconds),
            "new_deadline_at": clean_dl,
            "reason": clean_reason,
            "task_id": clean_tid,
        },
    )
    return clean_tid, cdig, op_dig


def build_task_release_held_digests(
    *,
    task_id: str,
    work_id: str = "",
    reason: str = "",
) -> tuple[str, str, str]:
    """Return (target, content_digest, operation_digest) for task_release_held."""
    clean_tid = str(task_id or "").strip()
    clean_wid = str(work_id or "").strip()
    clean_reason = str(reason or "").strip()
    target = clean_tid or clean_wid
    cdig = compute_content_digest(
        ["task_release_held", clean_tid, clean_wid, clean_reason]
    )
    op_dig = compute_operation_digest(
        action="task_release_held",
        destination=target,
        resources={
            "reason": clean_reason,
            "task_id": clean_tid,
            "work_id": clean_wid,
        },
    )
    return target, cdig, op_dig


def canonical_policy_cli(cli_or_target: str | None, *, fallback: str = "") -> str:
    """Map runtime CLI aliases (such as claude_note_only) to canonical policy targets."""
    raw = str(cli_or_target or "").strip().lower()
    if not raw:
        return fallback
    if raw in _CLAUDE_NOTE_CLIS:
        return "claude"
    if raw in VALID_POLICY_TARGETS:
        return raw
    return raw


def strip_ui_auth_env(env: dict[str, str]) -> dict[str, str]:
    """Remove UI one-time loopback auth environment variables (case-insensitive)."""
    targets = {key.upper() for key in STRIPPED_UI_AUTH_ENV_VARS}
    for key in list(env.keys()):
        if key.upper() in targets:
            env.pop(key, None)
    return env


def get_process_cmdline(pid: int) -> str | None:
    """Read another Windows process command line via NtQueryInformationProcess(60)."""
    if os.name != "nt" or int(pid) <= 0:
        return None
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    PROCESS_COMMAND_LINE_INFORMATION = 60

    class _UNICODE_STRING(ctypes.Structure):
        _fields_ = [
            ("Length", wintypes.USHORT),
            ("MaximumLength", wintypes.USHORT),
            ("Buffer", ctypes.c_void_p),
        ]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    ntdll = ctypes.WinDLL("ntdll", use_last_error=True)

    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    ntdll.NtQueryInformationProcess.argtypes = [
        wintypes.HANDLE,
        ctypes.c_ulong,
        ctypes.c_void_p,
        ctypes.c_ulong,
        ctypes.POINTER(ctypes.c_ulong),
    ]
    ntdll.NtQueryInformationProcess.restype = ctypes.c_long

    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
    if not handle:
        return None
    try:
        needed = ctypes.c_ulong(0)
        status = ntdll.NtQueryInformationProcess(
            handle,
            PROCESS_COMMAND_LINE_INFORMATION,
            None,
            0,
            ctypes.byref(needed),
        )
        # STATUS_INFO_LENGTH_MISMATCH (0xC0000004) or STATUS_BUFFER_TOO_SMALL (0xC0000023)
        if needed.value == 0:
            buf_len = 8192
        else:
            buf_len = int(needed.value) + 64
        buf = (ctypes.c_ubyte * buf_len)()
        ret_len = ctypes.c_ulong(0)
        status = ntdll.NtQueryInformationProcess(
            handle,
            PROCESS_COMMAND_LINE_INFORMATION,
            ctypes.byref(buf),
            buf_len,
            ctypes.byref(ret_len),
        )
        if status != 0:
            return None
        us = _UNICODE_STRING.from_buffer(buf)
        if not us.Buffer or us.Length == 0:
            return ""
        return ctypes.wstring_at(us.Buffer, us.Length // 2)
    except Exception:
        return None
    finally:
        kernel32.CloseHandle(handle)


def _split_cmdline(cmdline: str | None) -> list[str]:
    if not cmdline:
        return []
    text = str(cmdline).strip()
    if not text:
        return []
    try:
        # Windows paths use single backslashes; posix=False preserves them and handles quotes.
        tokens = shlex.split(text, posix=False)
        cleaned: list[str] = []
        for tok in tokens:
            if len(tok) >= 2 and ((tok[0] == '"' and tok[-1] == '"') or (tok[0] == "'" and tok[-1] == "'")):
                tok = tok[1:-1]
            cleaned.append(tok)
        return cleaned
    except ValueError:
        return text.split()


def _match_cli_script_token(token: str) -> str | None:
    if not token:
        return None
    norm = token.replace("\\", "/").strip().lower()
    base = norm.rsplit("/", 1)[-1]
    if base in IGNORED_WRAPPER_SCRIPTS or base.startswith("test_"):
        return None

    # Exclude generic test runner invocations.
    if base in {"unittest", "pytest", "pytest.exe"}:
        return None

    if base in {"claude", "claude.exe", "claude.cmd", "claude.bat", "claude.ps1", "claude.js", "claude.mjs", "claude.cjs",
                "fake_claude", "fake_claude.exe", "fake_claude.cmd", "fake_claude.bat", "fake_claude.ps1", "fake_claude.js", "fake_claude.mjs", "fake_claude.cjs"}:
        return "claude"
    if base in {"codex", "codex.exe", "codex.cmd", "codex.bat", "codex.ps1", "codex.js", "codex.mjs", "codex.cjs",
                "fake_codex", "fake_codex.exe", "fake_codex.cmd", "fake_codex.bat", "fake_codex.ps1", "fake_codex.js", "fake_codex.mjs", "fake_codex.cjs"}:
        return "codex"
    if base in {"agy", "agy.exe", "agy.cmd", "agy.bat", "agy.ps1", "agy.js", "agy.mjs", "agy.cjs",
                "antigravity", "antigravity.exe", "antigravity.cmd", "antigravity.ps1",
                "fake_agy", "fake_agy.exe", "fake_agy.cmd", "fake_agy.bat", "fake_agy.ps1", "fake_agy.js", "fake_agy.mjs", "fake_agy.cjs"}:
        return "agy"

    # npm-installed @anthropic-ai/claude-code or @openai/codex entrypoints
    if "/claude-code/" in norm and base in {"cli.js", "cli.mjs", "cli.cjs"}:
        return "claude"
    if "/@anthropic-ai/claude-code/" in norm:
        return "claude"
    if "/@openai/codex/" in norm and base.endswith((".js", ".mjs", ".cjs")):
        return "codex"
    if "/codex/" in norm and base in {"codex.js", "cli.js", "bin.js"}:
        return "codex"
    return None


def _match_cli_from_script_host(exe_name: str, cmdline: str | None) -> str | None:
    exe_lower = exe_name.strip().lower()
    if exe_lower not in SCRIPT_HOST_EXES:
        return None
    tokens = _split_cmdline(cmdline)
    if not tokens:
        return None
    args = tokens[1:] if _basename_lower(tokens[0]) == exe_lower or tokens[0].lower().endswith((".exe", "node", "pwsh", "powershell", "cmd")) else tokens
    joined_lower = " ".join(tokens).lower()
    for ignored in IGNORED_WRAPPER_SCRIPTS:
        if ignored in joined_lower:
            return None

    if exe_lower in {"node", "node.exe"}:
        skip_next = False
        for tok in args:
            if skip_next:
                skip_next = False
                continue
            if tok.startswith("-"):
                if tok in {"-r", "--require", "--import", "--loader", "--max-old-space-size", "-e", "--eval", "-p", "--print"}:
                    skip_next = True
                continue
            return _match_cli_script_token(tok)
        return None

    if exe_lower in {"powershell", "powershell.exe", "pwsh", "pwsh.exe"}:
        i = 0
        while i < len(args):
            low = args[i].lower()
            if low in {"-file", "-f"} and i + 1 < len(args):
                return _match_cli_script_token(args[i + 1])
            if not low.startswith("-") and low.endswith(".ps1"):
                return _match_cli_script_token(args[i])
            if low in {"-command", "-c", "-encodedcommand", "-e", "-executionpolicy", "-ep"}:
                # Never guess inside arbitrary inline -Command strings (such as test runners).
                break
            i += 1
        return None

    if exe_lower in {"cmd", "cmd.exe"}:
        i = 0
        while i < len(args):
            low = args[i].lower()
            if low in {"/c", "/k"} and i + 1 < len(args):
                return _match_cli_script_token(args[i + 1])
            i += 1
        return None

    return None


def _basename_lower(path_or_name: str) -> str:
    return path_or_name.replace("\\", "/").rsplit("/", 1)[-1].strip().lower()


def _is_loopback_auth_url(url: str) -> bool:
    try:
        parsed = urllib.parse.urlparse(url)
    except Exception:
        return False
    if parsed.scheme != "http":
        return False
    host = (parsed.hostname or "").lower()
    return host in {"127.0.0.1", "localhost", "::1"}


def _default_ui_verify(
    url: str,
    token: str,
    action: str,
    target: str,
    content_digest: str,
    operation_digest: str | None = None,
) -> dict[str, Any] | None:
    if not _is_loopback_auth_url(url):
        return {"ok": False, "error": "non_loopback_ui_auth_url"}
    eff_op_digest = (
        str(operation_digest).strip()
        if isinstance(operation_digest, str) and operation_digest.strip()
        else compute_operation_digest(
            action=action,
            destination=target,
            resources={"content_digest": content_digest},
        )
    )
    body = json.dumps(
        {
            "token": token,
            "action": action,
            "target": target,
            "content_digest": content_digest,
            "operation_digest": eff_op_digest,
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=2.0) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            data = json.loads(raw)
            return data if isinstance(data, dict) else {"ok": False, "error": "invalid_response"}
    except urllib.error.HTTPError as exc:
        try:
            err_body = exc.read().decode("utf-8", errors="replace")
            parsed = json.loads(err_body)
            if isinstance(parsed, dict):
                return parsed
        except Exception:
            pass
        return {"ok": False, "error": f"http_{exc.code}"}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def _walk_proc_map(start_pid: int, proc_map: Mapping[int, tuple[int, str]]) -> list[int]:
    chain: list[int] = []
    seen: set[int] = set()
    cur = int(start_pid)
    while cur > 0 and cur not in seen:
        seen.add(cur)
        chain.append(cur)
        entry = proc_map.get(cur)
        if entry is None:
            break
        ppid = int(entry[0])
        if ppid <= 0 or ppid == cur or ppid not in proc_map:
            break
        cur = ppid
    return chain


def _terminal_cli_pids_from_state(state: dict[str, Any] | None) -> dict[int, str]:
    out: dict[int, str] = {}
    if not isinstance(state, dict):
        return out
    terminals = state.get("terminals")
    if not isinstance(terminals, dict):
        return out
    for rec in terminals.values():
        if not isinstance(rec, dict):
            continue
        if rec.get("status") == "dead":
            continue
        raw_pid = rec.get("cli_pid")
        if raw_pid is None or isinstance(raw_pid, bool):
            continue
        try:
            cli_pid = int(raw_pid)
        except (TypeError, ValueError):
            continue
        if cli_pid <= 0:
            continue
        cli_name = canonical_policy_cli(rec.get("cli"))
        if cli_name in VALID_POLICY_TARGETS:
            out[cli_pid] = cli_name
    return out


def resolve_caller(
    *,
    action: str | None = None,
    target: str | None = None,
    content_digest: str | None = None,
    operation_digest: str | None = None,
    env: Mapping[str, str] | None = None,
    state: dict[str, Any] | None = None,
    start_pid: int | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], list[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    requested_by: str | None = None,
) -> CallerIdentity:
    """Identify the caller in strict 5-step priority order.

    1. Extension one-time loopback UI token (LORDOFAGENT_UI_AUTH_URL + TOKEN)
    2. LORDOFAGENT_TASK_ID resolved against state["tasks"]
    3. Nearest CLI ancestor in Toolhelp32 parent chain (+ terminal state cli_pid)
    4. Plain interactive shell (no CLI ancestor, unbroken interactive chain) -> human
    5. Unresolvable -> unknown (fail-closed deny)

    --requested-by is retained strictly as audit metadata and never grants authority.
    """
    env_map = dict(os.environ if env is None else env)
    audit_requested_by = requested_by.strip() if isinstance(requested_by, str) and requested_by.strip() else None

    # Priority 1: Extension one-time UI loopback token
    ui_url = str(env_map.get(UI_AUTH_URL_ENV) or "").strip()
    ui_token = str(env_map.get(UI_AUTH_TOKEN_ENV) or "").strip()
    if ui_url or ui_token:
        if not ui_url or not ui_token:
            return CallerIdentity(
                caller="unknown",
                source="ui_token_invalid",
                requested_by_audit=audit_requested_by,
                details={"reason": "partial_ui_auth_env"},
            )
        eff_op_digest = (
            str(operation_digest).strip()
            if isinstance(operation_digest, str) and operation_digest.strip()
            else compute_operation_digest(
                action=str(action or ""),
                destination=str(target or ""),
                resources={"content_digest": str(content_digest or "")},
            )
        )
        if ui_verify_fn is None:
            res = _default_ui_verify(
                ui_url,
                ui_token,
                str(action or ""),
                str(target or ""),
                str(content_digest or ""),
                eff_op_digest,
            )
        else:
            import inspect

            try:
                sig = inspect.signature(ui_verify_fn)
                params = list(sig.parameters.values())
                has_varargs = any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in params)
                accepts_six = has_varargs or len(params) >= 6
            except (TypeError, ValueError):
                accepts_six = False
            if accepts_six:
                res = ui_verify_fn(
                    ui_url,
                    ui_token,
                    str(action or ""),
                    str(target or ""),
                    str(content_digest or ""),
                    eff_op_digest,
                )
            else:
                res = ui_verify_fn(
                    ui_url,
                    ui_token,
                    str(action or ""),
                    str(target or ""),
                    str(content_digest or ""),
                )
        if isinstance(res, dict) and res.get("ok") is True:
            resp_op = res.get("operation_digest")
            if isinstance(resp_op, str) and resp_op.strip():
                if not hmac.compare_digest(resp_op.strip(), eff_op_digest):
                    return CallerIdentity(
                        caller="unknown",
                        source="ui_token_invalid",
                        ui_token_verified=False,
                        requested_by_audit=audit_requested_by,
                        details={"reason": "operation_digest_mismatch"},
                    )
            return CallerIdentity(
                caller="human",
                source="ui_token",
                ui_token_verified=True,
                requested_by_audit=audit_requested_by,
                details={
                    "verified_action": action or "",
                    "verified_target": target or "",
                    "operation_digest": eff_op_digest,
                },
            )
        return CallerIdentity(
            caller="unknown",
            source="ui_token_invalid",
            ui_token_verified=False,
            requested_by_audit=audit_requested_by,
            details={"reason": (res or {}).get("error", "verification_failed") if isinstance(res, dict) else "verification_failed"},
        )

    # Priority 2: LORDOFAGENT_TASK_ID resolved against state["tasks"]
    task_id = str(env_map.get(TASK_ID_ENV) or "").strip()
    if task_id:
        tasks = state.get("tasks", {}) if isinstance(state, dict) else {}
        task_rec = tasks.get(task_id) if isinstance(tasks, dict) else None
        if not isinstance(task_rec, dict):
            return CallerIdentity(
                caller="unknown",
                source="task_env_missing",
                caller_task_id=task_id,
                requested_by_audit=audit_requested_by,
                details={"reason": f"task {task_id} missing from state"},
            )
        cli_raw = canonical_policy_cli(task_rec.get("cli"))
        role_raw = str(task_rec.get("role") or "").strip().lower() or None
        if cli_raw not in VALID_POLICY_TARGETS:
            return CallerIdentity(
                caller="unknown",
                source="task_env_unknown_cli",
                caller_task_id=task_id,
                caller_role=role_raw,
                requested_by_audit=audit_requested_by,
                details={"cli": task_rec.get("cli")},
            )
        return CallerIdentity(
            caller=cli_raw,
            source="task_env",
            caller_task_id=task_id,
            caller_role=role_raw,
            requested_by_audit=audit_requested_by,
        )

    # Priority 3: Nearest CLI ancestor in Toolhelp32 parent chain
    effective_start = int(os.getpid() if start_pid is None else start_pid)
    pmap = dict(proc_map) if proc_map is not None else _snapshot_process_map()
    if get_ancestors is not None:
        chain = [int(pid) for pid in get_ancestors()]
    elif proc_map is not None:
        chain = _walk_proc_map(effective_start, pmap)
    else:
        chain = toolhelp32_parent_chain(effective_start)

    if not chain:
        return CallerIdentity(
            caller="unknown",
            source="unresolved",
            ancestor_pids=[],
            requested_by_audit=audit_requested_by,
            details={"reason": "empty_ancestor_chain"},
        )

    terminal_cli_pids = _terminal_cli_pids_from_state(state)
    cmd_reader = cmdline_fn or get_process_cmdline

    saw_host_root = False
    saw_interactive_shell = False
    saw_service_host = False

    for pid in chain:
        if pid in terminal_cli_pids:
            cli_hit = terminal_cli_pids[pid]
            proc_name = pmap.get(pid, (0, ""))[1] if pid in pmap else None
            return CallerIdentity(
                caller=cli_hit,
                source="terminal_state",
                ancestor_pids=list(chain),
                matched_pid=pid,
                matched_process=proc_name or None,
                requested_by_audit=audit_requested_by,
            )

        entry = pmap.get(pid)
        if entry is None:
            continue
        _, exe_raw = entry
        exe_lower = _basename_lower(exe_raw)

        if exe_lower in CLI_EXE_MAP:
            return CallerIdentity(
                caller=CLI_EXE_MAP[exe_lower],
                source="process_chain",
                ancestor_pids=list(chain),
                matched_pid=pid,
                matched_process=exe_raw,
                requested_by_audit=audit_requested_by,
            )

        if exe_lower in SCRIPT_HOST_EXES:
            cmdline = cmd_reader(pid)
            script_cli = _match_cli_from_script_host(exe_lower, cmdline)
            if script_cli is not None:
                return CallerIdentity(
                    caller=script_cli,
                    source="process_cmdline",
                    ancestor_pids=list(chain),
                    matched_pid=pid,
                    matched_process=exe_raw,
                    requested_by_audit=audit_requested_by,
                    details={"cmdline_matched": True},
                )

        if exe_lower in HOST_ROOT_EXES:
            saw_host_root = True
        elif exe_lower in INTERACTIVE_SHELL_EXES:
            saw_interactive_shell = True
        elif exe_lower in SERVICE_OR_NON_INTERACTIVE_EXES:
            saw_service_host = True

    # Priority 4: Known plain interactive shell (no CLI ancestor, non-broken parent chain)
    # Inspect whether the tail of the chain terminated on an exited non-root parent.
    tail_pid = chain[-1]
    tail_entry = pmap.get(tail_pid)
    tail_broken_without_host = False
    if tail_entry is None:
        tail_broken_without_host = not saw_host_root
    else:
        tail_ppid = int(tail_entry[0])
        if tail_ppid > 4 and tail_ppid not in pmap and not saw_host_root:
            tail_broken_without_host = True

    if saw_service_host and not saw_host_root:
        return CallerIdentity(
            caller="unknown",
            source="unresolved",
            ancestor_pids=list(chain),
            requested_by_audit=audit_requested_by,
            details={"reason": "non_interactive_service_chain"},
        )

    if (saw_host_root or saw_interactive_shell) and not tail_broken_without_host:
        return CallerIdentity(
            caller="human",
            source="interactive_shell",
            ancestor_pids=list(chain),
            requested_by_audit=audit_requested_by,
        )

    # Priority 5: Unresolvable -> unknown (fail-closed)
    return CallerIdentity(
        caller="unknown",
        source="unresolved",
        ancestor_pids=list(chain),
        requested_by_audit=audit_requested_by,
        details={
            "reason": "broken_parent_chain" if tail_broken_without_host else "no_interactive_shell_in_chain",
        },
    )


def _load_roster_mapping_for_policy(
    *,
    config_dir: Path | str | None = None,
    roster_data: Mapping[str, Any] | None = None,
) -> tuple[dict[str, Any] | None, bool]:
    if roster_data is not None:
        return copy.deepcopy(dict(roster_data)), True
    resolved_dir = resolve_config_dir(config_dir)
    r_path = resolved_dir / ROSTER_FILENAME
    exists, loaded, read_err = _read_json_file(r_path, ROSTER_FILENAME)
    if read_err is not None:
        return None, False
    if not exists or not isinstance(loaded, dict):
        return default_roster(), True
    return loaded, True


def canonicalize_target_entry(
    raw_target_entry: str | None,
    *,
    config_dir: Path | str | None = None,
    roster_data: Mapping[str, Any] | None = None,
) -> tuple[str | None, str | None]:
    """Resolve an alias or effort-suffixed nickname to (canonical_entry_id, owning_cli)."""
    if not isinstance(raw_target_entry, str) or not raw_target_entry.strip():
        return None, None
    clean_orig = raw_target_entry.strip()
    clean_low = clean_orig.lower()

    roster_obj, ok = _load_roster_mapping_for_policy(
        config_dir=config_dir,
        roster_data=roster_data,
    )
    if not ok or not isinstance(roster_obj, Mapping):
        return clean_orig, None
    targets = roster_obj.get("targets")
    if not isinstance(targets, Mapping):
        return clean_orig, None

    alias_lookup: dict[str, tuple[str, str]] = {}
    for raw_name, entry in targets.items():
        if not isinstance(raw_name, str) or not raw_name.strip() or not isinstance(entry, Mapping):
            continue
        canon = raw_name.strip()
        cli_val = canonical_policy_cli(entry.get("cli"))
        alias_lookup[canon.lower()] = (canon, cli_val)
        raw_aliases = entry.get("aliases")
        if isinstance(raw_aliases, list):
            for al in raw_aliases:
                if isinstance(al, str) and al.strip():
                    alias_lookup.setdefault(al.strip().lower(), (canon, cli_val))

    if clean_low in alias_lookup:
        return alias_lookup[clean_low]

    if "-" in clean_low:
        base, suffix = clean_low.rsplit("-", 1)
        if suffix in VALID_EFFORTS and base in alias_lookup:
            return alias_lookup[base]

    return clean_orig, None


def resolve_bound_target_entry(
    *,
    state: Mapping[str, Any] | None,
    target_cli: str | None = None,
    target_task_id: str | None = None,
    target_work_id: str | None = None,
    target_session_key: str | None = None,
    target_term_id: str | None = None,
    config_dir: Path | str | None = None,
    roster_data: Mapping[str, Any] | None = None,
) -> str | None:
    """Resolve bound stable targetEntry strictly from bound task/work/session/terminal metadata (never model name)."""
    if not isinstance(state, Mapping):
        return None

    exp_cli = canonical_policy_cli(target_cli) if target_cli else ""
    tasks = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
    works = state.get("works") if isinstance(state.get("works"), Mapping) else {}
    sessions = state.get("sessions") if isinstance(state.get("sessions"), Mapping) else {}
    terminals = state.get("terminals") if isinstance(state.get("terminals"), Mapping) else {}

    def _canonicalize_checked(cand_raw: Any) -> str | None:
        if not isinstance(cand_raw, str) or not cand_raw.strip():
            return None
        canon, entry_cli = canonicalize_target_entry(
            cand_raw.strip(),
            config_dir=config_dir,
            roster_data=roster_data,
        )
        if canon is None:
            return None
        if entry_cli is not None and exp_cli and entry_cli != exp_cli:
            return None
        return canon

    def _from_task(trec: Mapping[str, Any]) -> str | None:
        t_cli = canonical_policy_cli(trec.get("cli"))
        snap = trec.get("target_snapshot")
        explicit_te = trec.get("target_entry") or trec.get("targetEntry")
        if isinstance(explicit_te, str) and explicit_te.strip():
            cand_raw = explicit_te.strip()
        elif isinstance(snap, Mapping) and isinstance(snap.get("targetEntry"), str) and snap["targetEntry"].strip():
            cand_raw = snap["targetEntry"].strip()
        elif isinstance(trec.get("target_nickname"), str) and trec["target_nickname"].strip():
            cand_raw = trec["target_nickname"].strip()
        elif isinstance(snap, Mapping) and isinstance(snap.get("nickname"), str) and snap["nickname"].strip():
            snap_nick = snap["nickname"].strip()
            # Ignore synthetic fallback nickname=cli when no target_nickname was stored.
            if snap_nick.lower() == t_cli:
                return None
            cand_raw = snap_nick
        else:
            return None
        return _canonicalize_checked(cand_raw)

    if target_task_id and isinstance(tasks, Mapping):
        trec = tasks.get(target_task_id)
        if isinstance(trec, Mapping):
            hit = _from_task(trec)
            if hit is not None:
                return hit

    eff_wid = target_work_id
    if not eff_wid and target_task_id and isinstance(works, Mapping) and target_task_id in works:
        eff_wid = target_task_id
    if not eff_wid and target_task_id and isinstance(tasks, Mapping):
        trec = tasks.get(target_task_id)
        if isinstance(trec, Mapping) and isinstance(trec.get("work_id"), str):
            eff_wid = trec["work_id"]
    if eff_wid and isinstance(works, Mapping):
        wrec = works.get(eff_wid)
        if isinstance(wrec, Mapping):
            hit = _from_task(wrec)
            if hit is not None:
                return hit

    if target_session_key and isinstance(sessions, Mapping):
        srec = sessions.get(target_session_key)
        if isinstance(srec, Mapping):
            extra = srec.get("extra") if isinstance(srec.get("extra"), Mapping) else {}
            s_cand = (
                srec.get("target_entry")
                or srec.get("targetEntry")
                or srec.get("target_nickname")
                or extra.get("target_entry")
                or extra.get("targetEntry")
                or extra.get("target_nickname")
            )
            hit = _canonicalize_checked(s_cand)
            if hit is not None:
                return hit
            term_id = srec.get("term_id")
            if isinstance(term_id, str) and term_id in terminals and isinstance(terminals[term_id], Mapping):
                term = terminals[term_id]
                t_cand = term.get("target_entry") or term.get("targetEntry") or term.get("target_nickname")
                hit = _canonicalize_checked(t_cand)
                if hit is not None:
                    return hit
            linked_tid = _resolve_target_task_id_from_session(dict(state), target_session_key)
            if linked_tid and isinstance(tasks, Mapping) and isinstance(tasks.get(linked_tid), Mapping):
                hit = _from_task(tasks[linked_tid])
                if hit is not None:
                    return hit

    eff_term_id = target_term_id
    if eff_term_id is None and isinstance(target_session_key, str) and target_session_key.startswith("term:"):
        eff_term_id = target_session_key[len("term:") :].strip()
    if eff_term_id and isinstance(terminals, Mapping) and isinstance(terminals.get(eff_term_id), Mapping):
        term = terminals[eff_term_id]
        t_cand = term.get("target_entry") or term.get("targetEntry") or term.get("target_nickname")
        hit = _canonicalize_checked(t_cand)
        if hit is not None:
            return hit

    return None


def _load_and_validate_policy(
    *,
    config_dir: Path | str | None = None,
    policy_data: dict[str, Any] | None = None,
    roster_data: Mapping[str, Any] | None = None,
) -> tuple[
    dict[str, Any] | None,
    dict[str, Any] | None,
    dict[tuple[str, str, str, str], dict[str, Any]] | None,
    str | None,
    str | None,
    bool,
    dict[str, Any] | None,
]:
    resolved_dir = resolve_config_dir(config_dir)
    policy_path = resolved_dir / "policy.json"
    policy_from_file = False

    if policy_data is None:
        exists, loaded, read_err = _read_json_file(policy_path, "policy.json")
        if read_err is not None:
            return None, None, None, str(resolved_dir), str(policy_path), False, None
        if not exists:
            loaded = default_policy()
        elif not isinstance(loaded, dict):
            return None, None, None, str(resolved_dir), str(policy_path), False, None
        else:
            policy_from_file = True
    else:
        loaded = copy.deepcopy(policy_data)
        policy_from_file = policy_path.is_file()

    errors: list[dict[str, Any]] = []
    _validate_policy_structure(loaded, errors)
    if errors:
        return None, None, None, str(resolved_dir), str(policy_path), policy_from_file, None

    loaded, _ = migrate_pre_read_policy(loaded)

    eff_roster: dict[str, Any] | None = None
    if policy_data is None or roster_data is not None:
        eff_roster, roster_ok = _load_roster_mapping_for_policy(
            config_dir=resolved_dir,
            roster_data=roster_data,
        )
        if not roster_ok or eff_roster is None:
            return None, None, None, str(resolved_dir), str(policy_path), policy_from_file, None
        _validate_policy_against_roster(loaded, eff_roster, errors)
        if errors:
            return None, None, None, str(resolved_dir), str(policy_path), policy_from_file, eff_roster
    else:
        eff_roster, _ = _load_roster_mapping_for_policy(config_dir=resolved_dir)

    try:
        expanded = expand_policy_matrix(loaded, strict=True)
    except ConfigError:
        return None, None, None, str(resolved_dir), str(policy_path), policy_from_file, eff_roster
    if expanded["conflicts"] or expanded["cell_count"] != POLICY_MATRIX_CELL_COUNT:
        return None, None, None, str(resolved_dir), str(policy_path), policy_from_file, eff_roster

    return (
        loaded,
        expanded["matrix"],
        expanded["entry_overrides"],
        str(resolved_dir),
        str(policy_path),
        policy_from_file,
        eff_roster,
    )


def _resolve_target_task_id_from_session(
    state: dict[str, Any] | None,
    target_session_key: str | None,
) -> str | None:
    if not isinstance(state, dict) or not target_session_key:
        return None
    sess_key = str(target_session_key).strip()
    if not sess_key:
        return None

    sess = (state.get("sessions") or {}).get(sess_key)
    if isinstance(sess, dict):
        for field_name in ("current_task_id", "active_task_id", "task_id"):
            tid = sess.get(field_name)
            if isinstance(tid, str) and tid.strip():
                return tid.strip()

    tasks = state.get("tasks")
    if not isinstance(tasks, dict):
        return None
    candidates = [
        t
        for t in tasks.values()
        if isinstance(t, dict)
        and (t.get("session_key") == sess_key or t.get("thread_id") == sess_key)
    ]
    if not candidates:
        return None
    candidates.sort(
        key=lambda t: (
            1 if t.get("status") in {"queued", "running"} else 0,
            str(t.get("updated_at") or t.get("created_at") or ""),
        ),
        reverse=True,
    )
    tid = candidates[0].get("task_id")
    return tid.strip() if isinstance(tid, str) and tid.strip() else None


def _is_in_owned_task_tree(
    state: dict[str, Any] | None,
    caller_task_id: str | None,
    target_task_id: str | None,
    *,
    target_work_id: str | None = None,
) -> bool:
    """Verify ownership strictly by walking native work owner_ref ('task') and legacy parent_task_id chains."""
    if not isinstance(state, dict):
        return False
    tasks = state.get("tasks")
    if not isinstance(tasks, dict):
        return False
    works = state.get("works") if isinstance(state.get("works"), dict) else {}

    caller_tid = str(caller_task_id or "").strip()
    target_tid = str(target_task_id or "").strip()
    target_wid = str(target_work_id or "").strip()
    if not caller_tid or (not target_tid and not target_wid):
        return False
    if caller_tid not in tasks:
        return False

    caller_rec = tasks.get(caller_tid)
    caller_wid = (
        caller_rec.get("work_id").strip()
        if isinstance(caller_rec, dict)
        and isinstance(caller_rec.get("work_id"), str)
        and caller_rec["work_id"].strip() in works
        else None
    )

    # 1. Walk native work owner_ref (kind == "task") chain first.
    start_wid: str | None = None
    if target_wid and target_wid in works:
        start_wid = target_wid
    elif target_tid and target_tid in works:
        start_wid = target_tid
    elif target_tid and target_tid in tasks:
        t_rec = tasks.get(target_tid)
        if isinstance(t_rec, dict):
            tw = t_rec.get("work_id")
            if isinstance(tw, str) and tw.strip() in works:
                start_wid = tw.strip()

    legacy_fallback_tid: str | None = target_tid if target_tid in tasks else None
    if start_wid is not None:
        visited_w: set[str] = set()
        cur_w: str | None = start_wid
        while cur_w and cur_w not in visited_w:
            if caller_wid is not None and cur_w == caller_wid:
                return True
            visited_w.add(cur_w)
            wrec = works.get(cur_w)
            if not isinstance(wrec, dict):
                break
            oref = wrec.get("owner_ref")
            if isinstance(oref, dict) and oref.get("kind") == "task":
                next_id = str(oref.get("id") or "").strip()
                if next_id in works:
                    cur_w = next_id
                    continue
                if next_id in tasks:
                    legacy_fallback_tid = next_id
                break
            # Non-task owner_ref (session/card/human/owner_unverified) never climbs further.
            legacy_fallback_tid = None
            break

    # 2. Walk explicit legacy parent_task_id chain (NEVER inferred groupings/card/requested_by).
    if legacy_fallback_tid:
        visited_t: set[str] = set()
        cur_t: str | None = legacy_fallback_tid
        while cur_t and cur_t not in visited_t:
            if cur_t == caller_tid:
                return True
            rec = tasks.get(cur_t)
            if not isinstance(rec, dict):
                return False
            if caller_wid is not None and rec.get("work_id") == caller_wid:
                return True
            visited_t.add(cur_t)
            parent = rec.get("parent_task_id")
            cur_t = parent.strip() if isinstance(parent, str) and parent.strip() else None
    return False


_is_task_owned_by_caller = _is_in_owned_task_tree


def _evaluate_single_cell(
    matrix: Mapping[str, Mapping[str, Mapping[str, dict[str, Any]]]],
    entry_overrides: Mapping[tuple[str, str, str, str], dict[str, Any]],
    caller: str,
    target: str,
    action: str,
    *,
    target_entry: str | None = None,
    policy_from_file: bool = True,
    caller_source: str,
    caller_task_id: str | None,
    caller_role: str | None,
    target_task_id: str | None,
    target_work_id: str | None = None,
    target_session_key: str | None,
    state: dict[str, Any] | None,
    ui_token_verified: bool,
    config_dir: str | None,
    policy_path: str | None,
) -> PolicyDecision:
    if caller == "unknown":
        return PolicyDecision(
            allowed=False,
            effect="deny",
            caller="unknown",
            caller_source=caller_source,
            target=target,
            action=action,
            source="hard_denied",
            matched_rule_index=None,
            target_entry=target_entry,
            matched_target_entry=None,
            inherited_from=None,
            reason="unknown caller is unconditionally hard-denied",
            config_valid=True,
            caller_task_id=caller_task_id,
            caller_role=caller_role,
            target_task_id=target_task_id,
            ui_token_verified=ui_token_verified,
            config_dir=config_dir,
            policy_path=policy_path,
        )

    cli_cell = ((matrix.get(caller) or {}).get(target) or {}).get(action)
    if not isinstance(cli_cell, dict):
        return PolicyDecision(
            allowed=False,
            effect="deny",
            caller=caller,
            caller_source=caller_source,
            target=target,
            action=action,
            source="file_fallback",
            target_entry=target_entry,
            reason=f"missing policy cell ({caller}, {target}, {action})",
            config_valid=False,
            caller_task_id=caller_task_id,
            caller_role=caller_role,
            target_task_id=target_task_id,
            ui_token_verified=ui_token_verified,
            config_dir=config_dir,
            policy_path=policy_path,
        )

    ov_cell = (
        entry_overrides.get((caller, target, target_entry, action))
        if target_entry is not None
        else None
    )

    base_cons = (
        dict(cli_cell.get("constraints"))
        if isinstance(cli_cell.get("constraints"), Mapping)
        else {}
    )
    if isinstance(ov_cell, dict):
        effect = str(ov_cell.get("effect") or "deny")
        ov_cons = (
            dict(ov_cell.get("constraints"))
            if isinstance(ov_cell.get("constraints"), Mapping)
            else {}
        )
        constraints = {**base_cons, **ov_cons}
        rule_index = ov_cell.get("rule_index")
        dec_source = "roster_override"
        matched_target_entry = target_entry
        inherited_from = (
            target
            if (cli_cell.get("source") == "rule" and any(k not in ov_cons for k in base_cons))
            else None
        )
    else:
        effect = str(cli_cell.get("effect") or "deny")
        constraints = base_cons
        rule_index = cli_cell.get("rule_index")
        matched_target_entry = None
        if cli_cell.get("source") == "rule":
            if target_entry is not None:
                dec_source = "inherited_from_cli"
                inherited_from = target
            else:
                dec_source = "user_file" if policy_from_file else "default"
                inherited_from = None
        else:
            dec_source = "file_fallback" if policy_from_file else "default"
            inherited_from = None

    raw_scope = constraints.get("resumeScope")
    resume_scope = (
        str(raw_scope)
        if raw_scope is not None
        else (
            "owned_task_tree"
            if (action == "resume" and effect == "allow" and caller != "human")
            else ("any" if (action == "resume" and effect == "allow") else None)
        )
    )
    raw_handover = constraints.get("autoHandover")
    auto_handover = bool(raw_handover) if isinstance(raw_handover, bool) else None

    if effect not in VALID_POLICY_EFFECTS:
        return PolicyDecision(
            allowed=False,
            effect="deny",
            caller=caller,
            caller_source=caller_source,
            target=target,
            action=action,
            reason=f"invalid effect {effect!r} in policy cell",
            rule_index=rule_index,
            matched_rule_index=rule_index,
            source=dec_source,
            target_entry=target_entry,
            matched_target_entry=matched_target_entry,
            inherited_from=inherited_from,
            config_valid=False,
            caller_task_id=caller_task_id,
            caller_role=caller_role,
            target_task_id=target_task_id,
            ui_token_verified=ui_token_verified,
            config_dir=config_dir,
            policy_path=policy_path,
        )

    resolved_target_tid = target_task_id or _resolve_target_task_id_from_session(
        state, target_session_key
    )

    if action == "resume" and effect == "allow":
        scope_val = str(resume_scope or "owned_task_tree")
        if scope_val not in VALID_RESUME_SCOPES:
            return PolicyDecision(
                allowed=False,
                effect="deny",
                caller=caller,
                caller_source=caller_source,
                target=target,
                action=action,
                resume_scope=scope_val,
                auto_handover=bool(auto_handover) if auto_handover is not None else None,
                reason=f"invalid resumeScope {scope_val!r}",
                rule_index=rule_index,
                matched_rule_index=rule_index,
                source=dec_source,
                target_entry=target_entry,
                matched_target_entry=matched_target_entry,
                inherited_from=inherited_from,
                config_valid=False,
                caller_task_id=caller_task_id,
                caller_role=caller_role,
                target_task_id=resolved_target_tid,
                ui_token_verified=ui_token_verified,
                config_dir=config_dir,
                policy_path=policy_path,
            )
        if scope_val == "owned_task_tree":
            if not _is_in_owned_task_tree(
                state, caller_task_id, resolved_target_tid, target_work_id=target_work_id
            ):
                return PolicyDecision(
                    allowed=False,
                    effect="deny",
                    caller=caller,
                    caller_source=caller_source,
                    target=target,
                    action=action,
                    resume_scope=scope_val,
                    auto_handover=bool(auto_handover) if auto_handover is not None else None,
                    reason=(
                        "resumeScope=owned_task_tree denied: target task "
                        f"{resolved_target_tid!r} is not owned by caller task {caller_task_id!r}"
                    ),
                    rule_index=rule_index,
                    matched_rule_index=rule_index,
                    source=dec_source,
                    target_entry=target_entry,
                    matched_target_entry=matched_target_entry,
                    inherited_from=inherited_from,
                    config_valid=True,
                    caller_task_id=caller_task_id,
                    caller_role=caller_role,
                    target_task_id=resolved_target_tid,
                    ui_token_verified=ui_token_verified,
                    config_dir=config_dir,
                    policy_path=policy_path,
                )

    return PolicyDecision(
        allowed=(effect == "allow"),
        effect=effect,
        caller=caller,
        caller_source=caller_source,
        target=target,
        action=action,
        resume_scope=resume_scope,
        auto_handover=bool(auto_handover) if auto_handover is not None else None,
        reason=f"policy effect={effect}",
        rule_index=rule_index,
        matched_rule_index=rule_index,
        source=dec_source,
        target_entry=target_entry,
        matched_target_entry=matched_target_entry,
        inherited_from=inherited_from,
        config_valid=True,
        caller_task_id=caller_task_id,
        caller_role=caller_role,
        target_task_id=resolved_target_tid,
        ui_token_verified=ui_token_verified,
        config_dir=config_dir,
        policy_path=policy_path,
    )


def evaluate_policy(
    caller: str | None,
    target: str | None,
    action: str | None,
    *,
    config_dir: Path | str | None = None,
    policy_data: dict[str, Any] | None = None,
    roster_data: Mapping[str, Any] | None = None,
    state: dict[str, Any] | None = None,
    caller_task_id: str | None = None,
    caller_role: str | None = None,
    target_task_id: str | None = None,
    target_work_id: str | None = None,
    target_session_key: str | None = None,
    target_entry: str | None = None,
    source_target_entry: str | None = None,
    is_fork: bool = False,
    caller_identity: CallerIdentity | None = None,
) -> PolicyDecision:
    """Evaluate a (caller, target, [target_entry], action) policy cell fail-closed against policy.json."""
    eff_caller = (caller_identity.caller if caller_identity is not None else str(caller or "")).strip().lower()
    eff_target = canonical_policy_cli(target)
    eff_action = str(action or "").strip()
    caller_source = caller_identity.source if caller_identity is not None else ""
    eff_caller_tid = caller_task_id or (caller_identity.caller_task_id if caller_identity is not None else None)
    eff_caller_role = caller_role or (caller_identity.caller_role if caller_identity is not None else None)
    ui_verified = caller_identity.ui_token_verified if caller_identity is not None else False

    resolved_dir = resolve_config_dir(config_dir)
    policy_path = resolved_dir / "policy.json"

    # Unconditional hard-deny for 'unknown' caller BEFORE consulting rules, targetEntry, or default.
    if eff_caller == "unknown" or eff_caller not in VALID_POLICY_CALLERS:
        return PolicyDecision(
            allowed=False,
            effect="deny",
            caller="unknown" if eff_caller == "unknown" else (eff_caller or "unknown"),
            caller_source=caller_source,
            target=eff_target,
            action=eff_action,
            source="hard_denied",
            matched_rule_index=None,
            target_entry=target_entry.strip() if isinstance(target_entry, str) and target_entry.strip() else None,
            matched_target_entry=None,
            inherited_from=None,
            reason=(
                "unknown caller is unconditionally hard-denied"
                if eff_caller == "unknown"
                else f"unknown policy caller {eff_caller!r}"
            ),
            caller_task_id=eff_caller_tid,
            caller_role=eff_caller_role,
            target_task_id=target_task_id,
            ui_token_verified=ui_verified,
            config_dir=str(resolved_dir),
            policy_path=str(policy_path),
        )

    canon_te, te_cli = canonicalize_target_entry(
        target_entry,
        config_dir=resolved_dir,
        roster_data=roster_data,
    )
    if not eff_target and te_cli in VALID_POLICY_TARGETS:
        eff_target = te_cli

    if eff_target not in VALID_POLICY_TARGETS:
        return PolicyDecision(
            allowed=False,
            effect="deny",
            caller=eff_caller,
            caller_source=caller_source,
            target=eff_target,
            action=eff_action,
            source="file_fallback",
            target_entry=canon_te,
            reason=f"unknown policy target {eff_target!r}",
            caller_task_id=eff_caller_tid,
            caller_role=eff_caller_role,
            target_task_id=target_task_id,
            ui_token_verified=ui_verified,
            config_dir=str(resolved_dir),
            policy_path=str(policy_path),
        )

    if canon_te is not None and te_cli in VALID_POLICY_TARGETS and te_cli != eff_target:
        return PolicyDecision(
            allowed=False,
            effect="deny",
            caller=eff_caller,
            caller_source=caller_source,
            target=eff_target,
            action=eff_action,
            source="target_entry_cli_mismatch",
            target_entry=canon_te,
            reason=f"targetEntry {canon_te!r} belongs to CLI {te_cli!r}, not {eff_target!r}",
            caller_task_id=eff_caller_tid,
            caller_role=eff_caller_role,
            target_task_id=target_task_id,
            ui_token_verified=ui_verified,
            config_dir=str(resolved_dir),
            policy_path=str(policy_path),
        )

    fork_mode = is_fork or eff_action == "fork"
    check_action = "resume" if fork_mode else eff_action
    if check_action not in VALID_POLICY_ACTIONS:
        return PolicyDecision(
            allowed=False,
            effect="deny",
            caller=eff_caller,
            caller_source=caller_source,
            target=eff_target,
            action=eff_action,
            source="file_fallback",
            target_entry=canon_te,
            reason=f"unknown policy action {eff_action!r}",
            caller_task_id=eff_caller_tid,
            caller_role=eff_caller_role,
            target_task_id=target_task_id,
            ui_token_verified=ui_verified,
            config_dir=str(resolved_dir),
            policy_path=str(policy_path),
        )

    loaded, matrix, entry_overrides, dir_str, path_str, policy_from_file, eff_roster = _load_and_validate_policy(
        config_dir=resolved_dir,
        policy_data=policy_data,
        roster_data=roster_data,
    )
    if loaded is None or matrix is None or entry_overrides is None:
        return PolicyDecision(
            allowed=False,
            effect="deny",
            caller=eff_caller,
            caller_source=caller_source,
            target=eff_target,
            action=eff_action,
            source="file_fallback",
            target_entry=canon_te,
            reason="policy_invalid_or_missing: fail-closed deny",
            config_valid=False,
            caller_task_id=eff_caller_tid,
            caller_role=eff_caller_role,
            target_task_id=target_task_id,
            ui_token_verified=ui_verified,
            config_dir=dir_str,
            policy_path=path_str,
        )

    bound_te = None
    if state is not None and (target_task_id or target_work_id or target_session_key):
        bound_te = resolve_bound_target_entry(
            state=state,
            target_cli=eff_target,
            target_task_id=target_task_id,
            target_work_id=target_work_id,
            target_session_key=target_session_key,
            config_dir=resolved_dir,
            roster_data=eff_roster,
        )
    if canon_te is None:
        canon_te = bound_te

    if fork_mode:
        if source_target_entry is not None:
            resume_entry, resume_entry_cli = canonicalize_target_entry(
                source_target_entry,
                config_dir=resolved_dir,
                roster_data=eff_roster,
            )
            if resume_entry is not None and resume_entry_cli in VALID_POLICY_TARGETS and resume_entry_cli != eff_target:
                return PolicyDecision(
                    allowed=False,
                    effect="deny",
                    caller=eff_caller,
                    caller_source=caller_source,
                    target=eff_target,
                    action="fork",
                    source="target_entry_cli_mismatch",
                    target_entry=resume_entry,
                    reason=f"source targetEntry {resume_entry!r} belongs to CLI {resume_entry_cli!r}, not {eff_target!r}",
                    caller_task_id=eff_caller_tid,
                    caller_role=eff_caller_role,
                    target_task_id=target_task_id,
                    ui_token_verified=ui_verified,
                    config_dir=dir_str,
                    policy_path=path_str,
                )
        else:
            resume_entry = bound_te if bound_te is not None else canon_te
    else:
        resume_entry = canon_te

    primary = _evaluate_single_cell(
        matrix,
        entry_overrides,
        eff_caller,
        eff_target,
        check_action,
        target_entry=resume_entry if fork_mode else canon_te,
        policy_from_file=policy_from_file,
        caller_source=caller_source,
        caller_task_id=eff_caller_tid,
        caller_role=eff_caller_role,
        target_task_id=target_task_id,
        target_work_id=target_work_id,
        target_session_key=target_session_key,
        state=state,
        ui_token_verified=ui_verified,
        config_dir=dir_str,
        policy_path=path_str,
    )
    if not fork_mode:
        return primary

    # fork requires BOTH resume (incl. resumeScope on source) AND launch_new (on destination) to be "allow"
    launch_dec = _evaluate_single_cell(
        matrix,
        entry_overrides,
        eff_caller,
        eff_target,
        "launch_new",
        target_entry=canon_te,
        policy_from_file=policy_from_file,
        caller_source=caller_source,
        caller_task_id=eff_caller_tid,
        caller_role=eff_caller_role,
        target_task_id=target_task_id,
        target_work_id=target_work_id,
        target_session_key=target_session_key,
        state=state,
        ui_token_verified=ui_verified,
        config_dir=dir_str,
        policy_path=path_str,
    )
    both_allowed = primary.allowed and launch_dec.allowed
    fork_summary = {
        "resume": primary.to_dict(),
        "launch_new": launch_dec.to_dict(),
    }
    if both_allowed:
        return PolicyDecision(
            allowed=True,
            effect="allow",
            caller=eff_caller,
            caller_source=caller_source,
            target=eff_target,
            action="fork" if eff_action == "fork" else check_action,
            resume_scope=primary.resume_scope,
            auto_handover=launch_dec.auto_handover if launch_dec.auto_handover is not None else primary.auto_handover,
            reason="fork policy allowed (resume and launch_new both allow)",
            rule_index=launch_dec.rule_index if launch_dec.rule_index is not None else primary.rule_index,
            matched_rule_index=launch_dec.matched_rule_index if launch_dec.matched_rule_index is not None else primary.matched_rule_index,
            source=launch_dec.source if launch_dec.source == "roster_override" else primary.source,
            target_entry=canon_te,
            matched_target_entry=launch_dec.matched_target_entry or primary.matched_target_entry,
            inherited_from=launch_dec.inherited_from or primary.inherited_from,
            config_valid=True,
            caller_task_id=eff_caller_tid,
            caller_role=eff_caller_role,
            target_task_id=primary.target_task_id,
            ui_token_verified=ui_verified,
            fork_check=fork_summary,
            config_dir=dir_str,
            policy_path=path_str,
        )

    deny_reasons: list[str] = []
    blocking_dec = primary if not primary.allowed else launch_dec
    if not primary.allowed:
        deny_reasons.append(f"resume={primary.effect} ({primary.reason})")
    if not launch_dec.allowed:
        deny_reasons.append(f"launch_new={launch_dec.effect} ({launch_dec.reason})")
    return PolicyDecision(
        allowed=False,
        effect="deny",
        caller=eff_caller,
        caller_source=caller_source,
        target=eff_target,
        action="fork" if eff_action == "fork" else check_action,
        resume_scope=primary.resume_scope,
        auto_handover=primary.auto_handover,
        reason="fork requires both resume=allow and launch_new=allow: " + "; ".join(deny_reasons),
        rule_index=blocking_dec.rule_index,
        matched_rule_index=blocking_dec.matched_rule_index,
        source=blocking_dec.source,
        target_entry=blocking_dec.target_entry,
        matched_target_entry=blocking_dec.matched_target_entry,
        inherited_from=blocking_dec.inherited_from,
        config_valid=True,
        caller_task_id=eff_caller_tid,
        caller_role=eff_caller_role,
        target_task_id=primary.target_task_id,
        ui_token_verified=ui_verified,
        fork_check=fork_summary,
        config_dir=dir_str,
        policy_path=path_str,
    )


def check_reviewer_non_escalation(
    caller_role: str | None,
    *,
    action: str | None = None,
    target_role: str | None = None,
    caller_task_id: str | None = None,
) -> None:
    """Enforce strict reviewer non-escalation: reviewers cannot launch, resume, follow-up, or stage."""
    role_norm = str(caller_role or "").strip().lower()
    if role_norm != "reviewer":
        return
    if str(action or "").strip().lower() == "read":
        return
    raise ReviewerEscalationError(
        "reviewer non-escalation: a reviewer task cannot invoke "
        f"{action or 'privileged_action'} (caller_task_id={caller_task_id!r}, target_role={target_role!r})",
        details={
            "caller_role": role_norm,
            "caller_task_id": caller_task_id,
            "target_role": target_role,
            "action": action,
        },
    )


def require_policy_allow(
    decision: PolicyDecision,
    *,
    allow_note_only: bool = False,
) -> PolicyDecision:
    """Raise PolicyDeniedError or PolicyNoteOnlyError unless decision passes."""
    if decision.effect == "allow":
        return decision
    if decision.effect == "note_only":
        if allow_note_only:
            return decision
        raise PolicyNoteOnlyError(
            f"policy resolved to note_only for ({decision.caller}, {decision.target}, {decision.action}): {decision.reason}",
            decision=decision,
        )
    raise PolicyDeniedError(
        f"policy denied for ({decision.caller}, {decision.target}, {decision.action}): {decision.reason}",
        decision=decision,
    )


def explain_policy(
    *,
    config_dir: Path | str | None = None,
    policy_data: dict[str, Any] | None = None,
    roster_data: Mapping[str, Any] | None = None,
    state: dict[str, Any] | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], list[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    requested_by: str | None = None,
    to: str | None = None,
    target: str | None = None,
    target_entry: str | None = None,
    action: str | None = None,
    caller: str | None = None,
    target_task_id: str | None = None,
    target_session_key: str | None = None,
) -> dict[str, Any]:
    """Return full 45-cell policy explanation, targetEntry overrides, and optional single simulation."""
    resolved_dir = resolve_config_dir(config_dir)
    policy_path = resolved_dir / "policy.json"
    caller_ident = resolve_caller(
        action="policy_explain",
        env=env,
        state=state,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        requested_by=requested_by,
    )

    loaded, matrix, entry_overrides, dir_str, path_str, policy_from_file, eff_roster = _load_and_validate_policy(
        config_dir=resolved_dir,
        policy_data=policy_data,
        roster_data=roster_data,
    )
    if loaded is None or matrix is None or entry_overrides is None:
        errors: list[str] = []
        if policy_data is not None:
            struct_errs: list[dict[str, Any]] = []
            if isinstance(policy_data, dict):
                _validate_policy_structure(policy_data, struct_errs)
                if not struct_errs and eff_roster is not None:
                    _validate_policy_against_roster(policy_data, eff_roster, struct_errs)
                for se in struct_errs:
                    errors.append(str(se.get("message") or se))
                if not struct_errs:
                    try:
                        expanded = expand_policy_matrix(policy_data, strict=True)
                        for c_err in expanded["conflicts"]:
                            errors.append(str(c_err.get("message") or c_err))
                    except ConfigError as exc:
                        errors.append(str(exc))
            else:
                errors.append("draft policy must be a JSON object")
        else:
            exists, raw_loaded, read_err = _read_json_file(policy_path, "policy.json")
            if not exists:
                errors.append(f"policy.json not found at {policy_path}")
            elif read_err is not None:
                errors.append(str(read_err.get("message") or read_err))
            elif isinstance(raw_loaded, dict):
                struct_errs = []
                _validate_policy_structure(raw_loaded, struct_errs)
                if not struct_errs:
                    r_obj, r_ok = _load_roster_mapping_for_policy(
                        config_dir=resolved_dir, roster_data=roster_data
                    )
                    if not r_ok or r_obj is None:
                        errors.append(f"roster.json under {resolved_dir} is invalid")
                    else:
                        _validate_policy_against_roster(raw_loaded, r_obj, struct_errs)
                for se in struct_errs:
                    errors.append(str(se.get("message") or se))
                if not struct_errs:
                    try:
                        expanded = expand_policy_matrix(raw_loaded, strict=True)
                        for c_err in expanded["conflicts"]:
                            errors.append(str(c_err.get("message") or c_err))
                    except ConfigError as exc:
                        errors.append(str(exc))
        return {
            "ok": False,
            "error": "policy_invalid",
            "config_dir": dir_str,
            "policy_path": path_str,
            "caller_identity": caller_ident.to_dict(),
            "errors": errors,
            "cells": [],
            "entry_overrides": [],
            "cell_count": 0,
            "override_count": 0,
        }

    cells: list[dict[str, Any]] = []
    counts = {"allow": 0, "note_only": 0, "deny": 0}
    for c in VALID_POLICY_CALLERS:
        for t in VALID_POLICY_TARGETS:
            for a in VALID_POLICY_ACTIONS:
                cell = dict(matrix[c][t][a])
                eff = str(cell.get("effect") or "deny")
                if eff in counts:
                    counts[eff] += 1
                cons = cell.get("constraints") if isinstance(cell.get("constraints"), Mapping) else {}
                eff_scope = cons.get("resumeScope")
                if a == "resume" and eff == "allow" and eff_scope is None:
                    eff_scope = "any" if c == "human" else "owned_task_tree"
                raw_src = str(cell.get("source") or "default")
                if raw_src == "rule":
                    cell_src = "user_file" if policy_from_file else "default"
                elif raw_src == "default":
                    cell_src = "file_fallback" if policy_from_file else "default"
                else:
                    cell_src = raw_src
                cells.append(
                    {
                        "caller": c,
                        "target": t,
                        "action": a,
                        "effect": eff,
                        "resumeScope": eff_scope,
                        "autoHandover": cons.get("autoHandover"),
                        "rule_index": cell.get("rule_index"),
                        "matched_rule_index": cell.get("rule_index"),
                        "source": cell_src,
                    }
                )

    overrides_list: list[dict[str, Any]] = []
    for (c, t, te, a) in sorted(entry_overrides.keys()):
        ov = entry_overrides[(c, t, te, a)]
        base_cell = matrix[c][t][a]
        base_cons = base_cell.get("constraints") if isinstance(base_cell.get("constraints"), Mapping) else {}
        ov_cons = ov.get("constraints") if isinstance(ov.get("constraints"), Mapping) else {}
        merged_cons = {**base_cons, **ov_cons}
        eff = str(ov.get("effect") or "deny")
        eff_scope = merged_cons.get("resumeScope")
        if a == "resume" and eff == "allow" and eff_scope is None:
            eff_scope = "any" if c == "human" else "owned_task_tree"
        overrides_list.append(
            {
                "caller": c,
                "target": t,
                "targetEntry": te,
                "action": a,
                "effect": eff,
                "resumeScope": eff_scope,
                "autoHandover": merged_cons.get("autoHandover"),
                "rule_index": ov.get("rule_index"),
                "matched_rule_index": ov.get("rule_index"),
                "source": "roster_override",
                "inherited_from": (
                    t if (base_cell.get("source") == "rule" and any(k not in ov_cons for k in base_cons)) else None
                ),
            }
        )

    out: dict[str, Any] = {
        "ok": True,
        "schemaVersion": loaded.get("schemaVersion"),
        "config_dir": dir_str,
        "policy_path": path_str,
        "draft": policy_data is not None,
        "caller_identity": caller_ident.to_dict(),
        "rules": copy.deepcopy(loaded.get("rules", [])),
        "cells": cells,
        "entry_overrides": overrides_list,
        "cell_count": len(cells),
        "override_count": len(overrides_list),
        "summary": counts,
    }

    has_query = any(
        isinstance(x, str) and x.strip()
        for x in (to, target, target_entry, action)
    )
    if has_query:
        raw_te = str(target_entry or "").strip()
        raw_to = str(to or "").strip()
        raw_tgt = str(target or "").strip()

        eff_target_entry: str | None = None
        eff_target_cli = ""

        if raw_te:
            canon_te, te_cli = canonicalize_target_entry(
                raw_te,
                config_dir=resolved_dir,
                roster_data=eff_roster,
            )
            eff_target_entry = canon_te
            if te_cli in VALID_POLICY_TARGETS:
                eff_target_cli = te_cli

        if raw_tgt:
            eff_target_cli = canonical_policy_cli(raw_tgt)
        elif raw_to:
            canon_to, to_cli = canonicalize_target_entry(
                raw_to,
                config_dir=resolved_dir,
                roster_data=eff_roster,
            )
            if to_cli in VALID_POLICY_TARGETS:
                eff_target_cli = to_cli
                if eff_target_entry is None:
                    eff_target_entry = canon_to
            else:
                cli_guess = canonical_policy_cli(raw_to)
                if cli_guess in VALID_POLICY_TARGETS:
                    eff_target_cli = cli_guess
                else:
                    raise ValueError(f"Unknown target nickname {raw_to!r}")

        if not eff_target_cli:
            raise ValueError("--target, --to, or a valid --target-entry is required for policy simulation")

        eff_action = str(action or "launch_new").strip()
        eff_caller = (
            str(caller).strip().lower()
            if isinstance(caller, str) and caller.strip()
            else caller_ident.caller
        )
        dec = evaluate_policy(
            eff_caller,
            eff_target_cli,
            eff_action,
            config_dir=resolved_dir,
            policy_data=loaded,
            roster_data=eff_roster,
            state=state,
            caller_task_id=caller_ident.caller_task_id if eff_caller == caller_ident.caller else None,
            caller_role=caller_ident.caller_role if eff_caller == caller_ident.caller else None,
            target_task_id=target_task_id,
            target_session_key=target_session_key,
            target_entry=eff_target_entry,
            is_fork=(eff_action == "fork"),
            caller_identity=caller_ident if eff_caller == caller_ident.caller else None,
        )
        rules_list = loaded.get("rules", [])
        matching_rule = (
            copy.deepcopy(rules_list[dec.rule_index])
            if dec.rule_index is not None and 0 <= dec.rule_index < len(rules_list)
            else None
        )
        check_act = "resume" if (eff_action == "fork") else eff_action
        inherited_rule = None
        if (
            dec.inherited_from
            and dec.caller in matrix
            and dec.target in matrix[dec.caller]
            and check_act in matrix[dec.caller][dec.target]
        ):
            cli_ridx = matrix[dec.caller][dec.target][check_act].get("rule_index")
            if cli_ridx is not None and 0 <= cli_ridx < len(rules_list):
                inherited_rule = copy.deepcopy(rules_list[cli_ridx])

        out["decision"] = dec.to_dict()
        out["matching_rule"] = matching_rule
        out["inherited_rule"] = inherited_rule

    return out


def _split_rule_excluding_cell(
    rule: dict[str, Any],
    *,
    caller: str,
    target: str,
    action: str,
    target_entry: str | None = None,
) -> list[dict[str, Any]]:
    raw_te = rule.get("targetEntry")
    rule_te = raw_te.strip() if isinstance(raw_te, str) and raw_te.strip() else None
    if rule_te != target_entry:
        return [copy.deepcopy(rule)]

    callers = [str(c) for c in rule.get("caller", [])]
    targets = [str(t) for t in rule.get("target", [])]
    raw_actions = rule.get("actions")
    actions = dict(raw_actions) if isinstance(raw_actions, Mapping) else {}

    if caller not in callers or target not in targets or action not in actions:
        return [copy.deepcopy(rule)]

    def _clone_subset(
        sub_c: list[str],
        sub_t: list[str],
        sub_a: dict[str, Any],
    ) -> dict[str, Any]:
        item: dict[str, Any] = {
            "caller": sub_c,
            "target": sub_t,
            "actions": copy.deepcopy(sub_a),
        }
        if rule_te is not None:
            item["targetEntry"] = rule_te
        if isinstance(rule.get("constraints"), dict) and rule["constraints"]:
            item["constraints"] = copy.deepcopy(rule["constraints"])
        if "note" in rule and rule["note"]:
            item["note"] = rule["note"]
        if "id" in rule and rule["id"]:
            item["id"] = rule["id"]
        return item

    out: list[dict[str, Any]] = []
    other_callers = [c for c in callers if c != caller]
    if other_callers:
        out.append(_clone_subset(other_callers, targets, actions))
    other_targets = [t for t in targets if t != target]
    if other_targets:
        out.append(_clone_subset([caller], other_targets, actions))
    other_actions = {k: v for k, v in actions.items() if k != action}
    if other_actions:
        out.append(_clone_subset([caller], [target], other_actions))
    return out


def set_policy_rule(
    *,
    caller: str,
    target: str,
    action: str,
    effect: str,
    target_entry: str | None = None,
    resume_scope: str | None = None,
    auto_handover: bool | None = None,
    note: str | None = None,
    config_dir: Path | str | None = None,
    env: Mapping[str, str] | None = None,
    state: dict[str, Any] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], list[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[[str, str, str, str, str], dict[str, Any] | None] | None = None,
    requested_by: str | None = None,
) -> dict[str, Any]:
    """Update a single policy cell (or targetEntry override) after verifying a UI-authorized human caller."""
    c_norm = str(caller or "").strip().lower()
    t_norm = canonical_policy_cli(target)
    a_norm = str(action or "").strip()
    e_norm = str(effect or "").strip()
    te_raw = target_entry.strip() if isinstance(target_entry, str) and target_entry.strip() else None

    if c_norm not in VALID_POLICY_CALLERS:
        raise ConfigError(f"invalid policy caller {caller!r}; expected one of {VALID_POLICY_CALLERS}")
    if t_norm not in VALID_POLICY_TARGETS:
        raise ConfigError(f"invalid policy target {target!r}; expected one of {VALID_POLICY_TARGETS}")
    if a_norm not in VALID_POLICY_ACTIONS:
        raise ConfigError(f"invalid policy action {action!r}; expected one of {VALID_POLICY_ACTIONS}")
    if te_raw is not None and e_norm == "inherit":
        pass
    elif e_norm not in VALID_POLICY_EFFECTS:
        raise ConfigError(f"invalid policy effect {effect!r}; expected one of {VALID_POLICY_EFFECTS}")
    if resume_scope is not None and resume_scope not in VALID_RESUME_SCOPES:
        raise ConfigError(f"invalid resumeScope {resume_scope!r}; expected one of {VALID_RESUME_SCOPES}")

    if c_norm == "unknown" and e_norm != "deny":
        raise ConfigError(
            "caller 'unknown' is unconditionally hard-denied and cannot be set to "
            f"{e_norm!r}"
        )

    resolved_dir = resolve_config_dir(config_dir)
    te_norm: str | None = None
    roster_obj, roster_ok = _load_roster_mapping_for_policy(config_dir=resolved_dir)
    if te_raw is not None:
        if not roster_ok or roster_obj is None:
            raise ConfigError(f"roster.json under {resolved_dir} is invalid")
        canon_te, te_cli = canonicalize_target_entry(te_raw, roster_data=roster_obj)
        targets_map = roster_obj.get("targets") if isinstance(roster_obj, Mapping) else {}
        if canon_te is None or not isinstance(targets_map, Mapping) or canon_te not in targets_map:
            raise ConfigError(f"unknown targetEntry {te_raw!r}; not defined in roster.json")
        if te_cli != t_norm:
            raise ConfigError(
                f"targetEntry {canon_te!r} belongs to CLI {te_cli!r}, not target {t_norm!r}"
            )
        te_norm = canon_te

    auto_ho_str = "" if auto_handover is None else ("true" if auto_handover else "false")
    if te_norm is not None:
        auth_target = f"{c_norm}:{t_norm}:{te_norm}:{a_norm}"
        auth_digest = compute_content_digest(
            f"{c_norm}:{t_norm}:{te_norm}:{a_norm}:{e_norm}:{resume_scope or ''}:{auto_ho_str}"
        )
    else:
        auth_target = f"{c_norm}:{t_norm}:{a_norm}"
        auth_digest = compute_content_digest(
            f"{c_norm}:{t_norm}:{a_norm}:{e_norm}:{resume_scope or ''}:{auto_ho_str}"
        )

    op_digest = compute_operation_digest(
        action="policy_set",
        destination=auth_target,
        resources={
            "caller": c_norm,
            "target": t_norm,
            "target_entry": te_norm,
            "action": a_norm,
            "effect": e_norm,
            "resume_scope": resume_scope or "",
            "auto_handover": auto_ho_str,
        },
    )

    caller_ident = resolve_caller(
        action="policy_set",
        target=auth_target,
        content_digest=auth_digest,
        operation_digest=op_digest,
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
            "modifying policy.json requires a verified one-time UI authorization token "
            f"(resolved caller={caller_ident.caller!r}, source={caller_ident.source!r}, "
            f"ui_token_verified={caller_ident.ui_token_verified})",
            details={"caller_identity": caller_ident.to_dict()},
        )

    _assert_not_live_config_write(resolved_dir)

    policy_path = resolved_dir / "policy.json"
    exists, loaded, read_err = _read_json_file(policy_path, "policy.json")
    if read_err is not None:
        msg = str(read_err.get("message") or read_err) if isinstance(read_err, dict) else f"failed to read policy.json at {policy_path}"
        raise ConfigError(msg)
    if not exists:
        loaded = default_policy()
    elif not isinstance(loaded, dict):
        raise ConfigError(f"failed to read policy.json at {policy_path}")

    pre_errors: list[dict[str, Any]] = []
    _validate_policy_structure(loaded, pre_errors)
    if pre_errors:
        raise ConfigError("existing policy.json is invalid: " + "; ".join(str(e.get("message") or e) for e in pre_errors))
    loaded, _ = migrate_pre_read_policy(loaded)
    pre_expanded = expand_policy_matrix(loaded, strict=True)
    if pre_expanded["conflicts"] or pre_expanded["cell_count"] != POLICY_MATRIX_CELL_COUNT:
        raise ConfigError("existing policy.json matrix has conflicts or missing cells")

    if te_norm is not None and (c_norm, t_norm, te_norm, a_norm) in pre_expanded["entry_overrides"]:
        previous_cell_raw = dict(pre_expanded["entry_overrides"][(c_norm, t_norm, te_norm, a_norm)])
    else:
        previous_cell_raw = dict(pre_expanded["matrix"][c_norm][t_norm][a_norm])
    prev_cons = dict(previous_cell_raw.get("constraints") or {})
    previous_cell = {
        "caller": c_norm,
        "target": t_norm,
        "targetEntry": te_norm,
        "action": a_norm,
        "effect": previous_cell_raw.get("effect"),
        "resumeScope": prev_cons.get("resumeScope"),
        "autoHandover": prev_cons.get("autoHandover"),
        "rule_index": previous_cell_raw.get("rule_index"),
    }

    new_rules: list[dict[str, Any]] = []
    for raw_rule in loaded.get("rules", []):
        if isinstance(raw_rule, dict):
            new_rules.extend(
                _split_rule_excluding_cell(
                    raw_rule,
                    caller=c_norm,
                    target=t_norm,
                    action=a_norm,
                    target_entry=te_norm,
                )
            )

    if e_norm != "inherit":
        replacement: dict[str, Any] = {
            "caller": [c_norm],
            "target": [t_norm],
            "actions": {a_norm: e_norm},
        }
        if te_norm is not None:
            replacement["targetEntry"] = te_norm
        new_cons: dict[str, Any] = {}
        if a_norm == "resume" and e_norm == "allow":
            eff_scope = (
                resume_scope
                if resume_scope is not None
                else prev_cons.get("resumeScope") or ("owned_task_tree" if c_norm != "human" else "any")
            )
            new_cons["resumeScope"] = eff_scope
        elif resume_scope is not None and a_norm == "resume":
            new_cons["resumeScope"] = resume_scope

        if auto_handover is not None:
            new_cons["autoHandover"] = bool(auto_handover)
        elif e_norm == "allow" and isinstance(prev_cons.get("autoHandover"), bool):
            new_cons["autoHandover"] = prev_cons["autoHandover"]

        if new_cons:
            replacement["constraints"] = new_cons
        if note is not None and str(note).strip():
            replacement["note"] = str(note).strip()

        new_rules.append(replacement)

    updated_policy = copy.deepcopy(loaded)
    updated_policy["rules"] = new_rules
    has_any_te = any(
        isinstance(r, Mapping) and "targetEntry" in r for r in new_rules
    )
    updated_policy["schemaVersion"] = 2 if has_any_te else 1

    post_errors: list[dict[str, Any]] = []
    _validate_policy_structure(updated_policy, post_errors)
    if not post_errors and roster_ok and roster_obj is not None:
        _validate_policy_against_roster(updated_policy, roster_obj, post_errors)
    if post_errors:
        raise ConfigError(
            "updated policy.json failed validation: " + "; ".join(str(e.get("message") or e) for e in post_errors)
        )
    post_expanded = expand_policy_matrix(updated_policy, strict=True)
    if post_expanded["conflicts"] or post_expanded["cell_count"] != POLICY_MATRIX_CELL_COUNT:
        raise ConfigError(
            "updated policy.json matrix validation failed: "
            + "; ".join(str(c.get("message") or c) for c in (post_expanded["conflicts"] or ["cell_count_mismatch"]))
        )

    atomic_write_json(policy_path, updated_policy)
    if te_norm is not None and (c_norm, t_norm, te_norm, a_norm) in post_expanded["entry_overrides"]:
        updated_raw = dict(post_expanded["entry_overrides"][(c_norm, t_norm, te_norm, a_norm)])
    else:
        updated_raw = dict(post_expanded["matrix"][c_norm][t_norm][a_norm])
    upd_cons = dict(updated_raw.get("constraints") or {})
    updated_cell = {
        "caller": c_norm,
        "target": t_norm,
        "targetEntry": te_norm,
        "action": a_norm,
        "effect": updated_raw.get("effect"),
        "resumeScope": upd_cons.get("resumeScope"),
        "autoHandover": upd_cons.get("autoHandover"),
        "rule_index": updated_raw.get("rule_index"),
        "source": updated_raw.get("source"),
    }

    return {
        "ok": True,
        "schemaVersion": updated_policy["schemaVersion"],
        "config_dir": str(resolved_dir),
        "policy_path": str(policy_path),
        "caller_identity": caller_ident.to_dict(),
        "previous": previous_cell,
        "updated": updated_cell,
        "rule_count": len(new_rules),
        "cell_count": post_expanded["cell_count"],
        "override_count": post_expanded["override_count"],
    }
