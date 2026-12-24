"""Multi-party synchronous roundtable orchestration for LordOfAgent.

Design invariants:
- No hard-coded participant counts: supports any N = 1 (host) + R (reviewers >= 1),
  including the same CLI multiple times with different accounts/models.
- Host is stored per roundtable, never assumed.
- Operational index lives in StateStore (state['roundtables']); long-form artifacts
  live under <state_dir>/roundtables/<rt_id>/.
- Host answer is sealed (hashed copy) BEFORE any reviewer is dispatched.
- Round 1 is blind; Round N >= 2 delivers identical canonical packets carrying
  complete verbatim Round N-1 answers (full result artifacts, never 4,000-char excerpts).
- Reviewers run strictly as `reviewer` via existing `delegate_task` with fresh sessions;
  every dispatch passes the policy matrix (a denial stays a denial; no Claude launch).
- Idempotent attempts `(rt_id, round, participant, attempt)` reserved under StateLock;
  targeted retry never exposes current-round peer output; ambiguous launches never auto-retry.
- Hub never auto-starts a round.
- `finish --outcome agreed` is validated mechanically (exact proposition versions,
  all N participants accept, zero open blockers, >= min rounds, valid peer coverage).
- Experiment quorum is configurable (default strict majority incl. host: floor(N/2)+1)
  with an independent experiment cap (default 2), extendable by a verified human or by the bound host
  relaying the user's chat request (host relays are recorded and capped).
- Generic task follow-up / message / resume on active member tasks is refused in core
  unless explicitly detached.
"""

from __future__ import annotations

import argparse
import copy
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sys
import threading
import time
from typing import Any, Callable, Mapping, Sequence
import uuid

from .accounts import resolve_cli_account
from .config import load_config_bundle
from .delegate import delegate_task
from .execution import (
    ForbiddenModelError,
    PermissionWideningError,
    build_execution_plan,
)
from .policy import (
    CallerIdentity,
    PolicyDeniedError,
    PolicyError,
    PolicyMutationForbiddenError,
    PolicyNoteOnlyError,
    ReviewerEscalationError,
    canonical_policy_cli,
    check_reviewer_non_escalation,
    compute_content_digest,
    compute_operation_digest,
    evaluate_policy,
    resolve_caller,
)
from .proc_win import (
    PROCESS_EXITED,
    get_process_start_time_ms,
    inspect_process_liveness,
    toolhelp32_parent_chain,
)
from .roster import ClaudeForbiddenError, is_claude_forbidden_name, resolve_target
from .roundtable_format import (
    VALID_EVIDENCE_BASES,
    VALID_EXPERIMENT_POSITIONS,
    VALID_ISSUE_IMPACTS,
    VALID_ISSUE_KINDS,
    VALID_ISSUE_POSITIONS,
    VALID_ISSUE_STATUSES,
    VALID_PROPOSITION_KINDS,
    VALID_PROPOSITION_VOTES,
    json_byte_size,
    render_export_markdown,
    render_participant_brief,
    sha256_json,
    sha256_text,
    validate_structured_response,
)
from .schema import (
    SUPPORTED_CLIS,
    TERMINAL_TASK_STATUSES,
    utc_now_iso,
)
from .state import StateStore, atomic_write_bytes, atomic_write_json
from .tasks import (
    resolve_caller_session_and_term as _resolve_caller_session_and_term,
    _card_id_for_session_or_term,
    _is_stale_task_record,
    _is_unconfirmed_pending_receipt,
    _parse_iso_utc,
    _resolve_now_utc,
    cancel_task,
    normalize_cli_home,
    reconcile_tasks,
)
from .usage import (
    QUOTA_ONLY_COST_LABEL,
    compute_normalized_task_usage_bundle,
    load_pricing,
    normalize_usage_tokens,
    read_claude_statusline_snapshot,
    read_task_usage_record,
)

ROUNDTABLE_SCHEMA_VERSION = 1
ROUNDTABLES_DIRNAME = "roundtables"

ROUNDTABLE_STATUSES: tuple[str, ...] = (
    "created",
    "awaiting_host",
    "dispatching",
    "collecting",
    "round_complete",
    "attention_required",
    "recovery_required",
    "finished",
    "stopped",
)
TERMINAL_ROUNDTABLE_STATUSES: frozenset[str] = frozenset({"finished", "stopped"})

ROUNDTABLE_OUTCOMES: tuple[str, ...] = (
    "agreed",
    "action_agreed",
    "evidence_needed",
    "disputed",
    "stalled",
    "budget_reached",
    "incomplete",
    "stopped_by_user",
)

QUORUM_MODES: tuple[str, ...] = (
    "majority",
    "all_reviewers",
    "unanimous",
    "fixed",
)

DEFAULT_MAX_ROUNDS = 3
DEFAULT_MAX_EXPERIMENTS = 2
DEFAULT_MIN_ROUNDS_FOR_AGREEMENT = 2
DEFAULT_STALL_ROUNDS_LIMIT = 2
DEFAULT_BASE_PACKET_BYTES = 65536
DEFAULT_EXTRA_PACKET_BYTES_PER_PARTICIPANT = 16384

AGY_SANDBOX_WARNING = (
    "agy planning mode (--mode plan) is a CLI-level restriction without an OS-enforced filesystem sandbox."
)

_PARTICIPANT_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$")
_ACTIVE_LAUNCH_TOKENS_LOCK = threading.Lock()
_ACTIVE_LAUNCH_TOKENS: set[str] = set()


def _is_claimer_live(
    claim_pid: Any,
    claim_started_at_ms: Any,
    claim_token: Any,
) -> bool:
    """Return True if the process/thread holding a reservation claim is still actively running."""
    if isinstance(claim_token, str) and claim_token:
        with _ACTIVE_LAUNCH_TOKENS_LOCK:
            if claim_token in _ACTIVE_LAUNCH_TOKENS:
                return True
    if not isinstance(claim_pid, int) or claim_pid <= 0:
        return False
    if claim_pid == os.getpid():
        # Same process, but token is not in _ACTIVE_LAUNCH_TOKENS -> previous call exited/aborted
        return False
    alive_state, _ = inspect_process_liveness(claim_pid, claim_started_at_ms)
    return alive_state != PROCESS_EXITED


class RoundtableError(RuntimeError):
    """Structured error raised by roundtable operations."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "roundtable_error",
        exit_code: int = 2,
        details: Mapping[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.exit_code = exit_code
        self.details = dict(details or {})

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "ok": False,
            "error": self.code,
            "message": str(self),
        }
        if self.details:
            payload.update(self.details)
        return payload


def make_roundtable_id() -> str:
    """Generate a unique roundtable identifier."""
    return f"rt_{uuid.uuid4().hex[:12]}"


def _sanitize_participant_id(raw: str) -> str:
    clean = re.sub(r"[^A-Za-z0-9._-]+", "_", str(raw or "").strip()).strip("._-")
    if not clean:
        clean = "participant"
    clean = clean[:48]
    if not _PARTICIPANT_ID_RE.match(clean):
        clean = f"p_{clean}"[:48]
    return clean


def _rt_dir(store: StateStore, rt_id: str) -> Path:
    clean = str(rt_id or "").strip()
    if not clean or "/" in clean or "\\" in clean or ".." in clean:
        raise RoundtableError(f"Invalid roundtable_id: {rt_id!r}", code="invalid_roundtable_id")
    return store.state_dir / ROUNDTABLES_DIRNAME / clean


def _round_dir(rt_dir: Path, round_number: int) -> Path:
    return rt_dir / "rounds" / f"{int(round_number):03d}"


def _read_json_optional(path: Path, default: Any) -> Any:
    if not path.is_file():
        return copy.deepcopy(default)
    try:
        return json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError):
        return copy.deepcopy(default)


def _write_text_atomic(path: Path, text: str) -> None:
    atomic_write_bytes(path, text.encode("utf-8"))


def _compute_quorum_required(
    mode: str,
    total_participants: int,
    reviewer_count: int,
    fixed_count: int | None = None,
) -> dict[str, Any]:
    norm = str(mode or "majority").strip().lower()
    if norm not in QUORUM_MODES:
        raise RoundtableError(
            f"Unsupported quorum mode {mode!r}; expected one of {QUORUM_MODES}",
            code="invalid_quorum_mode",
        )
    if norm == "majority":
        req = (total_participants // 2) + 1
        fc = None
    elif norm == "all_reviewers":
        req = reviewer_count
        fc = None
    elif norm == "unanimous":
        req = total_participants
        fc = None
    else:
        if type(fixed_count) is not int or fixed_count < 1 or fixed_count > total_participants:
            raise RoundtableError(
                f"fixed quorum_count must be an integer in [1, {total_participants}], got {fixed_count!r}",
                code="invalid_quorum_count",
            )
        req = fixed_count
        fc = fixed_count
    return {
        "mode": norm,
        "fixed_count": fc,
        "required_count": req,
        "total_participants": total_participants,
        "reviewer_count": reviewer_count,
    }


def _evaluate_experiment_quorum(
    exp: Mapping[str, Any],
    quorum_cfg: Mapping[str, Any],
    reviewer_ids: Sequence[str],
    all_participants: Sequence[str],
) -> tuple[bool, int, int]:
    """Return (quorum_met, endorser_count, required_count)."""
    endorsers = {
        str(e)
        for e in (exp.get("endorsers") or [])
        if str(e) in all_participants
    }
    mode = str(quorum_cfg.get("mode") or "majority")
    req = int(quorum_cfg.get("required_count") or ((len(all_participants) // 2) + 1))
    if mode == "all_reviewers":
        met = bool(reviewer_ids) and all(rid in endorsers for rid in reviewer_ids)
        return met, len(endorsers), len(reviewer_ids)
    if mode == "unanimous":
        met = all(pid in endorsers for pid in all_participants)
        return met, len(endorsers), len(all_participants)
    met = len(endorsers) >= req
    return met, len(endorsers), req


def _is_round_started(rnd: Mapping[str, Any] | None) -> bool:
    """Return True if a round has started (host answer sealed or any reviewer attempt dispatched)."""
    if not isinstance(rnd, Mapping):
        return False
    if (rnd.get("host_answer") or {}).get("sealed"):
        return True
    if rnd.get("started_at"):
        return True
    status = str(rnd.get("status") or "").strip().lower()
    if status and status not in ("prepared", "created", "awaiting_host"):
        return True
    attempts = rnd.get("attempts")
    if isinstance(attempts, Mapping):
        for att_list in attempts.values():
            if isinstance(att_list, list) and len(att_list) > 0:
                return True
    return False


def _has_later_started_round(rt: Mapping[str, Any], round_number: int) -> int | None:
    """Return the lowest round number > round_number that has already started, else None."""
    later = sorted(
        int(r.get("number", 0))
        for r in (rt.get("rounds") or [])
        if isinstance(r, Mapping)
        and int(r.get("number", 0)) > int(round_number)
        and _is_round_started(r)
    )
    return later[0] if later else None


def find_active_roundtable_for_task(
    state: Mapping[str, Any] | None,
    *,
    task_id: str | None = None,
    work_id: str | None = None,
) -> dict[str, Any] | None:
    """Return active roundtable membership metadata if task_id or work_id belongs to an active roundtable.

    Detached attempts and terminal roundtables ('finished', 'stopped') return None so
    explicit detachment or post-completion inspection is never blocked.
    """
    if not isinstance(state, Mapping):
        return None
    rts = state.get("roundtables")
    if not isinstance(rts, Mapping) or not rts:
        return None
    clean_tid = str(task_id).strip() if isinstance(task_id, str) and task_id.strip() else None
    clean_wid = str(work_id).strip() if isinstance(work_id, str) and work_id.strip() else None
    if not clean_tid and not clean_wid:
        return None

    for rt_id, rt in rts.items():
        if not isinstance(rt, Mapping):
            continue
        if str(rt.get("status") or "") in TERMINAL_ROUNDTABLE_STATUSES:
            continue
        for rnd in rt.get("rounds") or []:
            if not isinstance(rnd, Mapping):
                continue
            rno = rnd.get("number")
            attempts_map = rnd.get("attempts")
            if not isinstance(attempts_map, Mapping):
                continue
            for pid, att_list in attempts_map.items():
                if not isinstance(att_list, list):
                    continue
                for att in att_list:
                    if not isinstance(att, Mapping):
                        continue
                    if att.get("detached") or str(att.get("status") or "") == "detached":
                        continue
                    att_tid = att.get("task_id")
                    att_wid = att.get("work_id")
                    if (clean_tid and att_tid == clean_tid) or (clean_wid and att_wid == clean_wid):
                        return {
                            "roundtable_id": str(rt_id),
                            "round": rno,
                            "participant_id": str(pid),
                            "attempt_no": att.get("attempt_no"),
                            "task_id": att_tid,
                            "work_id": att_wid,
                            "status": rt.get("status"),
                        }
    return None


def find_active_roundtable_for_task_disclosure(
    state: Mapping[str, Any] | None,
    *,
    task_id: str | None = None,
    work_id: str | None = None,
) -> tuple[Mapping[str, Any] | None, dict[str, Any] | None]:
    """Return (rt_record, membership_info) if task_id/work_id belongs to an active roundtable.

    Used by generic task disclosure paths (`task result`, `task wait`, `task progress`,
    `task list`) to gate output before any sync or read. Covers active and superseded
    attempts (and tagged tasks) of active roundtables; excludes detached attempts only
    when no active roundtable still owns the task.
    """
    if not isinstance(state, Mapping):
        return None, None
    rts = state.get("roundtables")
    if not isinstance(rts, Mapping) or not rts:
        return None, None
    info = find_active_roundtable_for_task(state, task_id=task_id, work_id=work_id)
    if info is not None:
        rt = rts.get(info["roundtable_id"])
        if isinstance(rt, Mapping):
            return rt, info

    clean_tid = str(task_id).strip() if isinstance(task_id, str) and task_id.strip() else None
    clean_wid = str(work_id).strip() if isinstance(work_id, str) and work_id.strip() else None
    tasks_map = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
    works_map = state.get("works") if isinstance(state.get("works"), Mapping) else {}

    trec = tasks_map.get(clean_tid) if clean_tid else None
    wrec = works_map.get(clean_wid) if clean_wid else None
    tagged_rt_id = None
    tagged_round = None
    tagged_pid = None
    if isinstance(trec, Mapping) and trec.get("roundtable_id"):
        tagged_rt_id = str(trec["roundtable_id"])
        tagged_round = trec.get("roundtable_round")
        tagged_pid = trec.get("roundtable_participant")
    elif isinstance(wrec, Mapping) and wrec.get("roundtable_id"):
        tagged_rt_id = str(wrec["roundtable_id"])
        tagged_round = wrec.get("roundtable_round")
        tagged_pid = wrec.get("roundtable_participant")
    if not tagged_rt_id:
        return None, None
    rt = rts.get(tagged_rt_id)
    if not isinstance(rt, Mapping) or str(rt.get("status") or "") in TERMINAL_ROUNDTABLE_STATUSES:
        return None, None
    # Check whether this specific task was explicitly detached
    for rnd in rt.get("rounds") or []:
        if not isinstance(rnd, Mapping):
            continue
        for att_list in (rnd.get("attempts") or {}).values():
            if not isinstance(att_list, list):
                continue
            for att in att_list:
                if not isinstance(att, Mapping):
                    continue
                if (clean_tid and att.get("task_id") == clean_tid) or (clean_wid and att.get("work_id") == clean_wid):
                    if att.get("detached") or str(att.get("status") or "") == "detached":
                        return None, None
    return rt, {
        "roundtable_id": tagged_rt_id,
        "round": tagged_round,
        "participant_id": str(tagged_pid or ""),
        "task_id": clean_tid,
        "work_id": clean_wid,
        "status": rt.get("status"),
    }


def _resolve_roundtable_caller(
    *,
    action: str,
    target: str,
    content_digest: str = "",
    resources: Any = None,
    state: Mapping[str, Any],
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> CallerIdentity:
    if verified_caller is not None:
        return verified_caller
    env_map = os.environ if env is None else env
    op_digest = compute_operation_digest(
        action=action,
        destination=target,
        resources=resources if resources is not None else {"content_digest": content_digest},
    )
    return resolve_caller(
        action=action,
        target=target,
        content_digest=content_digest,
        operation_digest=op_digest,
        env=env_map,
        state=dict(state) if isinstance(state, Mapping) else None,
        proc_map=proc_map,
        get_ancestors=(lambda: [int(x) for x in get_ancestors()]) if get_ancestors is not None else None,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
    )


def _is_bound_host_caller(
    *,
    state: Mapping[str, Any],
    rt: Mapping[str, Any],
    caller_ident: CallerIdentity,
    env_map: Mapping[str, str],
) -> tuple[bool, str | None, dict[str, Any]]:
    """Verify whether caller_ident matches the exact bound host identity of rt (shared card never grants ownership)."""
    host = rt.get("host") if isinstance(rt.get("host"), Mapping) else {}
    owner_caller = str(host.get("owner_caller") or host.get("cli") or "").strip().lower()
    owner_task_id = host.get("owner_task_id")
    owner_session_key = host.get("owner_session_key")
    owner_term_id = host.get("owner_term_id")
    rt_id = rt.get("roundtable_id")

    if caller_ident.caller != owner_caller:
        return (
            False,
            f"Unauthorized host {caller_ident.caller!r} on roundtable owned by {owner_caller!r} "
            "(shared card does not grant ownership)",
            {"caller": caller_ident.caller, "owner_caller": owner_caller, "roundtable_id": rt_id},
        )

    if not (owner_task_id or owner_session_key or owner_term_id):
        return (
            False,
            "Roundtable host has no task, session, or terminal binding, so no caller can prove it is the host; "
            "only a verified human may act on it",
            {"roundtable_id": rt_id, "code": "host_unbound"},
        )

    if owner_task_id and caller_ident.caller_task_id != owner_task_id:
        return (
            False,
            f"Unauthorized task {caller_ident.caller_task_id!r} on roundtable owned by task {owner_task_id!r}",
            {"roundtable_id": rt_id, "owner_task_id": owner_task_id, "caller_task_id": caller_ident.caller_task_id},
        )

    caller_term_id, caller_session_key = _resolve_caller_session_and_term(
        state, env_map, caller_ident
    )
    if owner_session_key:
        if not caller_session_key or caller_session_key != owner_session_key:
            return (
                False,
                f"Unauthorized session {caller_session_key!r} on roundtable bound to host session {owner_session_key!r}",
                {
                    "roundtable_id": rt_id,
                    "bound_session_key": owner_session_key,
                    "caller_session_key": caller_session_key,
                },
            )
    if owner_term_id and caller_term_id != owner_term_id and (caller_term_id or not owner_session_key):
        return (
            False,
            f"Unauthorized terminal {caller_term_id!r} on roundtable bound to terminal {owner_term_id!r}",
            {"roundtable_id": rt_id},
        )
    return True, None, {}


def authorize_roundtable_disclosure(
    *,
    state: Mapping[str, Any],
    rt: Mapping[str, Any],
    action: str,
    caller_ident: CallerIdentity,
    env_map: Mapping[str, str],
) -> None:
    """Shared authorization check run BEFORE any sync or disclosure of roundtable data.

    Rules:
    - Reviewer-role callers are ALWAYS denied (see nothing beyond their own packet).
    - While a roundtable is active (not 'finished' or 'stopped'), only the exact bound host
      and verified human callers may read, inspect, export, list issues/experiments, or view
      member task results/progress. Any unresolved or non-host non-human caller is denied.
    - Once terminal, verified humans and non-reviewer callers may inspect/export results.
    """
    rt_id = str(rt.get("roundtable_id") or "")
    if caller_ident.caller_role == "reviewer":
        raise ReviewerEscalationError(
            f"Reviewer task {caller_ident.caller_task_id or ''} cannot access {action!r} on roundtable {rt_id}",
            details={
                "roundtable_id": rt_id,
                "action": action,
                "caller_identity": caller_ident.to_dict(),
            },
        )

    is_active = str(rt.get("status") or "") not in TERMINAL_ROUNDTABLE_STATUSES
    if not is_active:
        return

    if caller_ident.caller == "unknown":
        raise PolicyDeniedError(
            f"{action!r} denied for unresolved caller ({caller_ident.source}) while roundtable {rt_id} is active",
            code="roundtable_disclosure_denied",
            details={
                "roundtable_id": rt_id,
                "action": action,
                "caller_identity": caller_ident.to_dict(),
            },
        )

    if caller_ident.caller == "human":
        return

    is_host, reason, extra = _is_bound_host_caller(
        state=state, rt=rt, caller_ident=caller_ident, env_map=env_map
    )
    if not is_host:
        raise PolicyDeniedError(
            f"{action!r} denied while roundtable {rt_id} is active: {reason}",
            code="roundtable_disclosure_denied",
            details={**extra, "action": action, "caller_identity": caller_ident.to_dict()},
        )


def _authorize_roundtable_action(
    *,
    state: Mapping[str, Any],
    rt: Mapping[str, Any] | None,
    action: str,
    caller_ident: CallerIdentity,
    env_map: Mapping[str, str],
) -> None:
    """Enforce caller authentication, reviewer non-escalation, and strict host ownership.

    Sharing a card_id with a roundtable NEVER grants ownership.
    Verified humans may perform explicit human-control actions only (unless the human is the host).
    """
    if caller_ident.caller == "unknown":
        raise PolicyDeniedError(
            f"roundtable {action} denied for unresolved caller ({caller_ident.source})",
            details={"caller_identity": caller_ident.to_dict()},
        )

    # Reviewers can NEVER create, mutate, or read unpublished roundtable control paths
    check_reviewer_non_escalation(
        caller_ident.caller_role,
        action="launch_new",
        caller_task_id=caller_ident.caller_task_id,
    )

    if action in ("extend", "experiment_authorize"):
        # A verified human, or the bound host relaying the user's explicit chat request.
        # Host relays are recorded as such and capped (see _host_relay_extension_budget).
        if caller_ident.caller == "human":
            return
        is_host, reason, extra = (False, "no roundtable", {}) if rt is None else _is_bound_host_caller(
            state=state, rt=rt, caller_ident=caller_ident, env_map=env_map
        )
        if not is_host:
            raise PolicyMutationForbiddenError(
                f"Only a verified human or the bound host may perform {action!r}: {reason}",
                details={**extra, "caller_identity": caller_ident.to_dict()},
            )
        return

    if rt is None:
        return

    host = rt.get("host") if isinstance(rt.get("host"), Mapping) else {}
    owner_caller = str(host.get("owner_caller") or host.get("cli") or "").strip().lower()

    human_control_actions = {"stop", "extend", "comment", "detach", "reconcile", "experiment_authorize"}
    if caller_ident.caller == "human":
        if owner_caller == "human" or action in human_control_actions:
            return
        raise PolicyDeniedError(
            f"Roundtable {action!r} is host-only (owned by {owner_caller!r}) even for a verified human; "
            "human callers may stop, extend, comment, detach, reconcile, or authorize extra experiments.",
            code="unauthorized_host",
            details={
                "caller": caller_ident.caller,
                "owner_caller": owner_caller,
                "action": action,
                "roundtable_id": rt.get("roundtable_id"),
            },
        )

    # Non-human caller must match the exact bound host identity
    is_host, reason, extra = _is_bound_host_caller(
        state=state, rt=rt, caller_ident=caller_ident, env_map=env_map
    )
    if not is_host:
        raise PolicyDeniedError(
            f"Cannot perform {action!r}: {reason}",
            code="unauthorized_host",
            details={**extra, "action": action},
        )


def parse_participant_specs(
    *,
    participants_csv: str | None = None,
    participant_items: Sequence[str | Mapping[str, Any]] | None = None,
    participants_file: str | Path | None = None,
) -> list[dict[str, Any]]:
    """Parse flexible N-party reviewer specifications from CSV, repeated flags, or JSON file."""
    specs: list[dict[str, Any]] = []

    def _parse_one(item: str | Mapping[str, Any]) -> dict[str, Any]:
        if isinstance(item, Mapping):
            raw_to = str(item.get("to") or item.get("cli") or item.get("target") or "").strip()
            if not raw_to:
                raise RoundtableError("Participant spec missing 'to' target", code="invalid_participant")
            return {
                "id": str(item.get("id") or "").strip() or None,
                "to": raw_to,
                "model": str(item.get("model")).strip() if item.get("model") else None,
                "effort": str(item.get("effort")).strip().lower() if item.get("effort") else None,
                "cli_home": (
                    str(item.get("cli_home") or item.get("home")).strip()
                    if (item.get("cli_home") or item.get("home"))
                    else None
                ),
                "account_label": str(item.get("account") or item.get("account_label") or "").strip() or None,
            }
        text = str(item or "").strip()
        if not text:
            raise RoundtableError("Empty participant specification", code="invalid_participant")
        if text.startswith("{"):
            try:
                parsed = json.loads(text)
            except json.JSONDecodeError as exc:
                raise RoundtableError(f"Invalid JSON participant spec: {exc}", code="invalid_participant") from exc
            if not isinstance(parsed, Mapping):
                raise RoundtableError("JSON participant spec must be an object", code="invalid_participant")
            return _parse_one(parsed)
        if "=" in text:
            kv: dict[str, str] = {}
            for part in text.split(","):
                tok = part.strip()
                if not tok:
                    continue
                if "=" not in tok:
                    raise RoundtableError(
                        f"Malformed key=value participant token {tok!r} in {text!r}",
                        code="invalid_participant",
                    )
                k, v = tok.split("=", 1)
                kv[k.strip().lower()] = v.strip()
            return _parse_one(kv)
        return {"id": None, "to": text, "model": None, "effort": None, "cli_home": None, "account_label": None}

    if participants_file is not None and str(participants_file).strip():
        pf = Path(str(participants_file).strip()).expanduser()
        if not pf.is_file():
            raise RoundtableError(f"Participants file not found: {participants_file}", code="file_not_found")
        try:
            raw_list = json.loads(pf.read_text(encoding="utf-8-sig"))
        except json.JSONDecodeError as exc:
            raise RoundtableError(f"Invalid JSON in participants file: {exc}", code="invalid_participant") from exc
        if not isinstance(raw_list, list):
            raise RoundtableError("Participants file must contain a JSON array", code="invalid_participant")
        for entry in raw_list:
            specs.append(_parse_one(entry))

    if participants_csv is not None and str(participants_csv).strip():
        for tok in str(participants_csv).split(","):
            if tok.strip():
                specs.append(_parse_one(tok.strip()))

    for item in participant_items or []:
        specs.append(_parse_one(item))

    if not specs:
        raise RoundtableError(
            "At least one reviewer participant is required (--participants, --participant, or --participants-file)",
            code="missing_participants",
        )
    return specs


def _resolve_reviewer_target_and_plan(
    spec: Mapping[str, Any],
    *,
    caller_ident: CallerIdentity,
    cwd_path: Path,
    state: Mapping[str, Any],
    store: StateStore,
    config_dir: str | Path | None,
    env_map: Mapping[str, str],
) -> dict[str, Any]:
    """Resolve one reviewer spec against roster, policy matrix, and execution planner."""
    raw_to = str(spec["to"]).strip()
    explicit_model = spec.get("model")
    explicit_effort = spec.get("effort")
    explicit_home = spec.get("cli_home")

    if is_claude_forbidden_name(raw_to, config_dir=config_dir):
        raise ClaudeForbiddenError(
            f"Participant target {raw_to!r} is forbidden: Claude/Anthropic targets cannot run as dispatched reviewers"
        )
    if explicit_model and is_claude_forbidden_name(explicit_model, config_dir=config_dir):
        raise ClaudeForbiddenError(
            f"Participant model {explicit_model!r} is forbidden: Claude/Anthropic models cannot run as dispatched reviewers"
        )

    target = resolve_target(
        raw_to,
        role="reviewer",
        caller_role=caller_ident.caller_role,
        model=explicit_model,
        config_dir=config_dir,
        warn_deprecated=False,
    )
    policy_target_cli = canonical_policy_cli(target.get("target_cli") or target.get("cli"))
    target_entry = str(target.get("canonical") or "").strip() or None

    decision = evaluate_policy(
        caller_ident.caller,
        policy_target_cli,
        "launch_new",
        config_dir=config_dir,
        state=dict(state),
        caller_task_id=caller_ident.caller_task_id,
        caller_role=caller_ident.caller_role,
        target_entry=target_entry,
        caller_identity=caller_ident,
    )

    if not decision.config_valid or decision.effect == "deny":
        raise PolicyDeniedError(
            f"Policy denied reviewer {raw_to!r} ({caller_ident.caller}, {policy_target_cli}, launch_new): {decision.reason}",
            decision=decision,
        )

    is_note_target = target.get("kind") in ("copy_for_user", "note_only") or bool(target.get("never_launch"))
    if decision.effect == "note_only":
        raise PolicyNoteOnlyError(
            f"Reviewer {raw_to!r} resolved to note_only policy and cannot be dispatched as an automated reviewer",
            decision=decision,
        )
    if is_note_target or target.get("cli") not in ("codex", "agy"):
        raise ClaudeForbiddenError(
            f"Target {raw_to!r} (cli={target.get('cli')!r}, kind={target.get('kind')!r}) is non-launchable and cannot run as a reviewer"
        )

    bundle = load_config_bundle(config_dir=config_dir)
    cli = str(target["cli"])
    eff = explicit_effort or target.get("effort")
    plan_env = dict(env_map)
    if not plan_env.get("LORDOFAGENT_PYTHON") and sys.executable:
        plan_env["LORDOFAGENT_PYTHON"] = sys.executable

    plan = build_execution_plan(
        cli=cli,
        to=raw_to,
        role="reviewer",
        caller_role=caller_ident.caller_role,
        mode="new",
        cwd=cwd_path,
        model=explicit_model,
        effort=eff,
        read_only=True,
        agy_home=explicit_home if cli == "agy" else None,
        codex_home=explicit_home if cli == "codex" else None,
        task_text="roundtable preflight check",
        state_dir=store.state_dir,
        config_dir=config_dir,
        env=plan_env,
        _bundle=bundle,
    )

    eff_home = normalize_cli_home(cli, cli_home=plan.get("cliHome") or explicit_home)
    acct = resolve_cli_account(
        cli,
        profile=bundle["profile"],
        env=env_map,
        config_dir=config_dir,
        explicit_home=eff_home,
        for_delegation=True,
    )

    warnings: list[str] = []
    if cli == "agy":
        warnings.append(AGY_SANDBOX_WARNING)
    if not acct.get("executable_found") and not plan.get("codexRuntimeModule"):
        warnings.append(f"{cli} executable not found on current PATH/profile")

    snapshot = {
        "nickname": str(target.get("nickname") or raw_to),
        "targetEntry": str(target.get("canonical") or raw_to),
        "cli": cli,
        "resolvedModel": plan.get("model"),
        "effort": plan.get("effort"),
        "cliHome": str(eff_home) if eff_home else None,
        "role": "reviewer",
        "sandbox": plan.get("sandbox"),
        "agyMode": plan.get("agyMode"),
        "skipPermissions": bool(plan.get("skipPermissions", False)),
        "modeLabel": plan.get("modeLabel"),
        "accountKey": spec.get("account_label") or acct.get("account_key"),
        "accountLabel": spec.get("account_label") or acct.get("account_label"),
    }
    return {
        "to": raw_to,
        "cli": cli,
        "role": "reviewer",
        "explicit_model": explicit_model,
        "explicit_effort": explicit_effort,
        "explicit_cli_home": str(explicit_home) if explicit_home else None,
        "target_snapshot": snapshot,
        "capabilities": {
            "read_only": bool(plan.get("readOnly", True)),
            "sandbox": plan.get("sandbox"),
            "agy_mode": plan.get("agyMode"),
            "skip_permissions": bool(plan.get("skipPermissions", False)),
            "mode_label": plan.get("modeLabel"),
            "executable_found": bool(acct.get("executable_found")),
        },
        "policy": decision.to_dict(),
        "warnings": warnings,
    }


def _detect_target_drift(
    reviewers_cfg: Mapping[str, Mapping[str, Any]],
    *,
    participant_ids: Sequence[str],
    caller_ident: CallerIdentity,
    cwd_path: Path,
    state: Mapping[str, Any],
    store: StateStore,
    config_dir: str | Path | None,
    env_map: Mapping[str, str],
) -> list[dict[str, Any]]:
    """Compare stored reviewer target snapshots against current roster/profile configuration."""
    changes: list[dict[str, Any]] = []
    for pid in participant_ids:
        rcfg = reviewers_cfg.get(pid)
        if not isinstance(rcfg, Mapping):
            continue
        stored_snap = rcfg.get("target_snapshot") or {}
        spec = {
            "to": rcfg.get("to") or stored_snap.get("nickname") or rcfg.get("cli"),
            "model": rcfg.get("explicit_model"),
            "effort": rcfg.get("explicit_effort"),
            "cli_home": rcfg.get("explicit_cli_home"),
            "account_label": stored_snap.get("accountLabel"),
        }
        try:
            current = _resolve_reviewer_target_and_plan(
                spec,
                caller_ident=caller_ident,
                cwd_path=cwd_path,
                state=state,
                store=store,
                config_dir=config_dir,
                env_map=env_map,
            )
        except Exception as exc:
            changes.append(
                {
                    "participant_id": pid,
                    "error": str(exc),
                    "stored": copy.deepcopy(dict(stored_snap)),
                    "current": None,
                }
            )
            continue

        cur_snap = current["target_snapshot"]
        diff_fields: dict[str, dict[str, Any]] = {}
        for field in ("cli", "resolvedModel", "effort", "cliHome", "sandbox", "agyMode"):
            old_v = stored_snap.get(field)
            new_v = cur_snap.get(field)
            if old_v != new_v:
                diff_fields[field] = {"stored": old_v, "current": new_v}
        if diff_fields:
            changes.append(
                {
                    "participant_id": pid,
                    "fields": diff_fields,
                    "stored": copy.deepcopy(dict(stored_snap)),
                    "current": cur_snap,
                    "resolved_plan": current,
                }
            )
    return changes


def _load_text_input(
    *,
    text: str | None,
    file_path: str | Path | None,
    label: str,
) -> tuple[str, str | None]:
    if text is not None and file_path is not None:
        raise RoundtableError(f"Specify at most one of --{label}-text or --{label}-file", code="invalid_argument")
    if file_path is not None:
        p = Path(str(file_path).strip()).expanduser()
        if not p.is_file():
            raise RoundtableError(f"{label} file not found: {file_path}", code="file_not_found")
        raw = p.read_text(encoding="utf-8-sig", errors="replace")
        if not raw.strip():
            raise RoundtableError(f"{label} file is empty: {file_path}", code="empty_input")
        return raw, str(p.resolve())
    if text is not None:
        raw = str(text)
        if not raw.strip():
            raise RoundtableError(f"{label} text must not be empty", code="empty_input")
        return raw, None
    raise RoundtableError(f"Provide either --{label}-file or --{label}-text", code="missing_input")


def _load_propositions_input(
    *,
    propositions_file: str | Path | None = None,
    propositions_json: str | None = None,
    propositions_list: Sequence[Mapping[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    raw_items: Any = None
    if propositions_list is not None:
        raw_items = list(propositions_list)
    elif propositions_file is not None and str(propositions_file).strip():
        p = Path(str(propositions_file).strip()).expanduser()
        if not p.is_file():
            raise RoundtableError(f"Propositions file not found: {propositions_file}", code="file_not_found")
        try:
            raw_items = json.loads(p.read_text(encoding="utf-8-sig"))
        except json.JSONDecodeError as exc:
            raise RoundtableError(f"Invalid JSON in propositions file: {exc}", code="invalid_propositions") from exc
    elif propositions_json is not None and str(propositions_json).strip():
        try:
            raw_items = json.loads(propositions_json)
        except json.JSONDecodeError as exc:
            raise RoundtableError(f"Invalid JSON in --propositions-json: {exc}", code="invalid_propositions") from exc
    else:
        return []

    if isinstance(raw_items, Mapping) and isinstance(raw_items.get("propositions"), list):
        raw_items = raw_items["propositions"]
    if not isinstance(raw_items, list):
        raise RoundtableError("Propositions input must be a JSON list", code="invalid_propositions")

    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for idx, item in enumerate(raw_items):
        if isinstance(item, str) and item.strip():
            pid = f"P{idx + 1}"
            text_val = item.strip()
            kind_val = "claim"
        elif isinstance(item, Mapping):
            pid = str(item.get("id") or f"P{idx + 1}").strip()
            text_val = str(item.get("text") or item.get("statement") or "").strip()
            kind_val = str(item.get("kind") or "claim").strip().lower()
        else:
            raise RoundtableError(f"propositions[{idx}] must be an object or string", code="invalid_propositions")
        if not pid or not text_val:
            raise RoundtableError(f"propositions[{idx}] missing id or text", code="invalid_propositions")
        if pid in seen:
            raise RoundtableError(f"Duplicate proposition id: {pid!r}", code="invalid_propositions")
        seen.add(pid)
        if kind_val not in VALID_PROPOSITION_KINDS:
            raise RoundtableError(
                f"Invalid proposition kind {kind_val!r} for {pid}; expected one of {sorted(VALID_PROPOSITION_KINDS)}",
                code="invalid_propositions",
            )
        out.append({"id": pid, "text": text_val, "kind": kind_val})
    return out


def _merge_propositions_versioned(
    existing: dict[str, dict[str, Any]],
    incoming: Sequence[Mapping[str, Any]],
    *,
    now: str,
    round_number: int,
) -> tuple[dict[str, dict[str, Any]], list[dict[str, Any]]]:
    """Merge propositions with strict immutable versioning whenever wording changes."""
    updated = copy.deepcopy(existing)
    changes: list[dict[str, Any]] = []
    for item in incoming:
        pid = str(item["id"]).strip()
        text = str(item["text"]).strip()
        kind = str(item.get("kind") or "claim").strip().lower()
        cur = updated.get(pid)
        if cur is None:
            updated[pid] = {
                "id": pid,
                "version": 1,
                "kind": kind,
                "text": text,
                "sha256": sha256_text(text),
                "created_at": now,
                "updated_at": now,
                "introduced_round": round_number,
                "history": [],
            }
            changes.append({"id": pid, "action": "added", "version": 1})
        else:
            old_text = str(cur.get("text") or "").strip()
            old_kind = str(cur.get("kind") or "claim").strip().lower()
            if old_text != text or old_kind != kind:
                hist = list(cur.get("history") or [])
                hist.append(
                    {
                        "version": int(cur.get("version", 1)),
                        "kind": old_kind,
                        "text": old_text,
                        "sha256": cur.get("sha256") or sha256_text(old_text),
                        "replaced_at": now,
                        "replaced_in_round": round_number,
                    }
                )
                new_ver = int(cur.get("version", 1)) + 1
                cur["version"] = new_ver
                cur["kind"] = kind
                cur["text"] = text
                cur["sha256"] = sha256_text(text)
                cur["updated_at"] = now
                cur["history"] = hist
                changes.append({"id": pid, "action": "version_bumped", "version": new_ver})
    return updated, changes


EXPERIMENT_RESULT_SUMMARY_MAX_CHARS = 600
HOST_USAGE_NOT_COUNTED_NOTE = (
    "Host usage is the user's interactive session and is not counted."
)


def _summarize_experiment_result(
    raw_text: str,
    explicit_summary: str | None = None,
    *,
    max_chars: int = EXPERIMENT_RESULT_SUMMARY_MAX_CHARS,
) -> str:
    """Build a bounded summary (<= max_chars) from explicit summary or first heading + key lines."""
    limit = max(80, int(max_chars))
    if isinstance(explicit_summary, str) and explicit_summary.strip():
        clean = re.sub(r"\s+", " ", explicit_summary.strip())
        if len(clean) <= limit:
            return clean
        return clean[: limit - 3].rstrip() + "..."

    text = str(raw_text or "").strip()
    if not text:
        return ""

    heading: str | None = None
    key_lines: list[str] = []
    in_code_fence = False
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("```"):
            in_code_fence = not in_code_fence
            continue
        if in_code_fence:
            continue
        # Skip markdown rules and table separator lines
        if re.fullmatch(r"[-*_]{3,}", line) or re.fullmatch(r"\|?[\s:\-|]+\|?", line):
            continue
        if heading is None and line.startswith("#"):
            heading = line
            continue
        key_lines.append(line)

    parts: list[str] = []
    if heading:
        parts.append(heading)
    for kl in key_lines:
        candidate = " | ".join(parts + [kl]) if parts else kl
        if len(candidate) <= limit:
            parts.append(kl)
        else:
            if not parts:
                parts.append(kl[: limit - 3].rstrip() + "...")
            else:
                remaining = limit - len(" | ".join(parts)) - 3
                if remaining >= 24:
                    parts.append(kl[: remaining - 3].rstrip() + "...")
            break
    out = " | ".join(parts) if parts else text
    if len(out) > limit:
        return out[: limit - 3].rstrip() + "..."
    return out


def _experiment_packet_reference(exp: Mapping[str, Any]) -> dict[str, Any]:
    """Return a by-reference experiment entry for canonical packets (never copies full result_text)."""
    out = copy.deepcopy(dict(exp))
    raw_res = out.pop("result_text", None)
    cur_summary = out.get("result_summary")
    if isinstance(cur_summary, str) and cur_summary.strip():
        out["result_summary"] = _summarize_experiment_result(
            str(raw_res or ""), cur_summary, max_chars=EXPERIMENT_RESULT_SUMMARY_MAX_CHARS
        )
    elif isinstance(raw_res, str) and raw_res.strip():
        out["result_summary"] = _summarize_experiment_result(
            raw_res, None, max_chars=EXPERIMENT_RESULT_SUMMARY_MAX_CHARS
        )
    raw_execs = out.get("executions")
    if isinstance(raw_execs, list):
        slim_execs: list[dict[str, Any]] = []
        for ex in raw_execs:
            if not isinstance(ex, Mapping):
                continue
            ex_c = copy.deepcopy(dict(ex))
            ex_raw = ex_c.pop("result_text", None)
            ex_sum = ex_c.get("result_summary")
            if isinstance(ex_sum, str) and ex_sum.strip():
                ex_c["result_summary"] = _summarize_experiment_result(
                    str(ex_raw or ""), ex_sum, max_chars=EXPERIMENT_RESULT_SUMMARY_MAX_CHARS
                )
            elif isinstance(ex_raw, str) and ex_raw.strip():
                ex_c["result_summary"] = _summarize_experiment_result(
                    ex_raw, None, max_chars=EXPERIMENT_RESULT_SUMMARY_MAX_CHARS
                )
            slim_execs.append(ex_c)
        out["executions"] = slim_execs
    return out


def _register_evidence_item(
    evidence_list: list[dict[str, Any]],
    *,
    ref: str,
    source: str,
    basis: str = "observed_directly",
    summary: str = "",
    content: str | None = None,
    cited_by: str | None = None,
    exp_id: str | None = None,
    sha256_val: str | None = None,
    result_path: str | None = None,
) -> dict[str, Any]:
    """Deduplicate evidence by normalized ref/sha256 and track duplicate citations."""
    clean_ref = str(ref or "").strip()
    norm_key = clean_ref.lower().replace("\\", "/")
    norm_basis = basis if basis in VALID_EVIDENCE_BASES else "unverified"
    for existing in evidence_list:
        ex_key = str(existing.get("ref") or "").strip().lower().replace("\\", "/")
        same_sha = bool(sha256_val and existing.get("sha256") == sha256_val)
        if ex_key == norm_key or same_sha:
            cb = list(existing.get("cited_by") or [])
            if cited_by and cited_by not in cb:
                cb.append(cited_by)
                existing["cited_by"] = cb
            if summary and not existing.get("summary"):
                existing["summary"] = summary
            if content and not existing.get("content"):
                existing["content"] = content
            if exp_id and not existing.get("exp_id"):
                existing["exp_id"] = exp_id
            if result_path and not existing.get("result_path"):
                existing["result_path"] = result_path
            return existing

    new_id = f"EV-{len(evidence_list) + 1:02d}"
    entry: dict[str, Any] = {
        "id": new_id,
        "ref": clean_ref,
        "source": source,
        "basis": norm_basis,
        "summary": summary,
        "cited_by": [cited_by] if cited_by else [],
        "sha256": sha256_val or (sha256_text(content) if content else None),
    }
    if content is not None:
        entry["content"] = content
    if exp_id is not None:
        entry["exp_id"] = exp_id
    if result_path is not None:
        entry["result_path"] = result_path
    evidence_list.append(entry)
    return entry


def _build_packet_with_size_guard(
    *,
    round_number: int,
    charter_text: str,
    charter_sha256: str,
    evidence: Sequence[Mapping[str, Any]],
    propositions: Mapping[str, Mapping[str, Any]],
    issues: Mapping[str, Mapping[str, Any]],
    experiments: Mapping[str, Mapping[str, Any]],
    comments: Sequence[Mapping[str, Any]],
    previous_round_answers: Mapping[str, Mapping[str, Any]],
    earlier_round_refs: Sequence[Mapping[str, Any]],
    max_packet_bytes: int,
    allow_large_packet: bool = False,
) -> dict[str, Any]:
    """Assemble canonical round packet and enforce hard packet byte limit without ever dropping open blockers."""
    # Deduplicate evidence by ref/sha256
    dedup_ev: list[dict[str, Any]] = []
    seen_ev_keys: set[str] = set()
    for ev in evidence:
        if not isinstance(ev, Mapping):
            continue
        ek = str(ev.get("sha256") or ev.get("ref") or "").strip().lower()
        if ek and ek in seen_ev_keys:
            continue
        if ek:
            seen_ev_keys.add(ek)
        ev_copy = copy.deepcopy(dict(ev))
        # Experiment results always enter packets by reference (path + sha256 + short summary)
        if str(ev_copy.get("source") or "") == "experiment" or ev_copy.get("exp_id"):
            ev_copy.pop("content", None)
            if isinstance(ev_copy.get("summary"), str) and len(ev_copy["summary"]) > EXPERIMENT_RESULT_SUMMARY_MAX_CHARS:
                ev_copy["summary"] = _summarize_experiment_result(
                    ev_copy["summary"],
                    ev_copy["summary"],
                    max_chars=EXPERIMENT_RESULT_SUMMARY_MAX_CHARS,
                )
        dedup_ev.append(ev_copy)

    prop_list = [
        {
            "id": p["id"],
            "version": int(p.get("version", 1)),
            "kind": p.get("kind", "claim"),
            "text": p["text"],
            "sha256": p.get("sha256"),
        }
        for _, p in sorted(propositions.items())
    ]

    open_issues = [
        copy.deepcopy(dict(iss))
        for _, iss in sorted(issues.items())
        if str(iss.get("status") or "open") not in ("resolved", "superseded")
    ]
    closed_issues = [
        copy.deepcopy(dict(iss))
        for _, iss in sorted(issues.items())
        if str(iss.get("status") or "open") in ("resolved", "superseded")
    ]

    exp_list = [_experiment_packet_reference(e) for _, e in sorted(experiments.items())]

    packet: dict[str, Any] = {
        "packet_id": f"packet-{round_number}",
        "round": round_number,
        "charter": charter_text,
        "charter_sha256": charter_sha256,
        "evidence": dedup_ev,
        "propositions": prop_list,
        "issues": open_issues + closed_issues,
        "resolved_issue_links": [],
        "experiments": exp_list,
        "user_comments": [copy.deepcopy(dict(c)) for c in comments],
        "previous_round_answers": copy.deepcopy(dict(previous_round_answers)) if round_number >= 2 else {},
        "earlier_round_refs": [copy.deepcopy(dict(r)) for r in earlier_round_refs],
        "compactions_applied": [],
    }

    size_b = json_byte_size(packet)

    # Step 2 compaction if oversized: drop resolved/superseded issue details, retain ID links ONLY.
    # Open and blocking objections are NEVER dropped or truncated.
    if size_b > max_packet_bytes and closed_issues:
        packet["issues"] = open_issues
        packet["resolved_issue_links"] = [
            {
                "id": iss["id"],
                "status": iss.get("status"),
                "originator": iss.get("originator"),
                "target_proposition": iss.get("target_proposition"),
            }
            for iss in closed_issues
        ]
        packet["compactions_applied"].append("compacted_resolved_issues_to_links")
        size_b = json_byte_size(packet)

    # Step 3: drop inline evidence content excerpts (keep ref/summary/sha256) if still over limit
    if size_b > max_packet_bytes:
        trimmed_ev = False
        for ev in packet["evidence"]:
            if ev.get("content"):
                ev.pop("content", None)
                trimmed_ev = True
        if trimmed_ev:
            packet["compactions_applied"].append("dropped_inline_evidence_excerpts")
            size_b = json_byte_size(packet)

    if size_b > max_packet_bytes and not allow_large_packet:
        blocking_ids = [
            iss["id"]
            for iss in open_issues
            if str(iss.get("impact") or "blocking") == "blocking"
        ]
        raise RoundtableError(
            f"Canonical packet for round {round_number} is {size_b} bytes, exceeding max_packet_bytes={max_packet_bytes}. "
            "Open and blocking objections were NOT truncated. Extend max_packet_bytes via 'extend' or pass "
            "--allow-large-packet after reviewing cost impact.",
            code="packet_too_large",
            details={
                "packet_bytes": size_b,
                "max_packet_bytes": max_packet_bytes,
                "open_blockers_preserved": True,
                "open_blocker_ids": blocking_ids,
                "compactions_applied": list(packet["compactions_applied"]),
            },
        )

    packet["packet_bytes"] = size_b
    packet["packet_sha256"] = sha256_json(packet)
    return packet


def _experiment_proposal_sha256(
    *,
    exp_id: str,
    version: int,
    title: str,
    what_to_run: str,
    prediction: str,
    decision_rule: str,
    cost_eta: str,
) -> str:
    return sha256_json(
        {
            "id": str(exp_id).strip(),
            "version": int(version),
            "title": str(title or "").strip(),
            "what_to_run": str(what_to_run or "").strip(),
            "prediction": str(prediction or "").strip(),
            "decision_rule": str(decision_rule or "").strip(),
            "cost_eta": str(cost_eta or "unknown").strip(),
        }
    )


def _load_frozen_packet_maps(
    rt_dir: Path,
    round_number: int,
) -> tuple[
    dict[str, Any],
    dict[str, dict[str, Any]],
    dict[str, dict[str, Any]],
    dict[str, dict[str, Any]],
]:
    """Load (packet, frozen_propositions, frozen_issues, frozen_experiments) from round N's frozen packet.json."""
    pkt_path = _round_dir(rt_dir, round_number) / "packet.json"
    packet = _read_json_optional(pkt_path, {})
    if not isinstance(packet, dict):
        packet = {}
    f_props: dict[str, dict[str, Any]] = {}
    for p in packet.get("propositions") or []:
        if isinstance(p, Mapping) and p.get("id"):
            f_props[str(p["id"])] = dict(p)
    f_issues: dict[str, dict[str, Any]] = {}
    for iss in packet.get("issues") or []:
        if isinstance(iss, Mapping) and iss.get("id"):
            f_issues[str(iss["id"])] = dict(iss)
    for link in packet.get("resolved_issue_links") or []:
        if isinstance(link, Mapping) and link.get("id") and str(link["id"]) not in f_issues:
            f_issues[str(link["id"])] = dict(link)
    f_exps: dict[str, dict[str, Any]] = {}
    for exp in packet.get("experiments") or []:
        if isinstance(exp, Mapping) and exp.get("id"):
            f_exps[str(exp["id"])] = dict(exp)
    return packet, f_props, f_issues, f_exps


def _empty_ledger_events() -> dict[str, Any]:
    return {
        "next_seq": 1,
        "base_evidence": [],
        "experiment_proposals": [],
        "experiment_positions": [],
        "experiment_authorizations": [],
        "experiment_executions": [],
        "issue_resolutions": [],
        "issue_merges": [],
        "assigned_issue_ids": {},
        "assigned_exp_ids": {},
    }


def _load_ledger_events(rt_dir: Path) -> dict[str, Any]:
    """Load append-only ledger_events.json (migrating seamlessly from legacy artifacts if absent)."""
    ev_path = rt_dir / "ledger_events.json"
    if ev_path.is_file():
        raw = _read_json_optional(ev_path, _empty_ledger_events())
        if isinstance(raw, dict):
            base = _empty_ledger_events()
            base.update(raw)
            return base

    events = _empty_ledger_events()
    # Preserve non-participant base evidence from legacy evidence.json if present
    legacy_ev = _read_json_optional(rt_dir / "evidence.json", [])
    if isinstance(legacy_ev, list):
        events["base_evidence"] = [
            copy.deepcopy(e)
            for e in legacy_ev
            if isinstance(e, Mapping) and str(e.get("source") or "") != "participant"
        ]
    return events


def _next_event_seq(events: dict[str, Any]) -> int:
    seq = int(events.get("next_seq", 1))
    events["next_seq"] = seq + 1
    return seq


def _is_attempt_effective(
    att: Mapping[str, Any],
    rnd: Mapping[str, Any],
    pid: str,
) -> bool:
    """Return True iff reviewer attempt is accepted, non-superseded, non-detached, valid, and has no permission refusal."""
    if not isinstance(att, Mapping):
        return False
    if att.get("detached") or att.get("superseded"):
        return False
    if str(att.get("status") or "") != "completed":
        return False
    if not att.get("accepted_for_voting"):
        return False
    if att.get("partial_permission_denied") or att.get("malformed_structured"):
        return False
    if not att.get("eligible_for_agreement"):
        return False
    acc_no = (rnd.get("accepted_attempt") or {}).get(pid)
    if acc_no is None or int(acc_no) != int(att.get("attempt_no", 0)):
        return False
    return True


def _load_effective_response_for_round(
    rt: Mapping[str, Any],
    rt_dir: Path,
    rnd: Mapping[str, Any],
    pid: str,
) -> tuple[dict[str, Any] | None, int]:
    """Load the effective validated structured response for (rnd, pid), or (None, 0) if none is effective."""
    rno = int(rnd.get("number", 0))
    rdir = _round_dir(rt_dir, rno)
    ans_dir = rdir / "answers"
    host_pid = str((rt.get("host") or {}).get("participant_id") or "host")

    if pid == host_pid:
        if not (rnd.get("host_answer") or {}).get("sealed"):
            return None, 0
        val = _read_json_optional(ans_dir / f"{pid}.meta.json", None)
        if not isinstance(val, dict):
            responses = _read_json_optional(rdir / "responses.json", {})
            val = responses.get(pid) if isinstance(responses, Mapping) else None
        if not isinstance(val, dict):
            return None, 0
        if val.get("malformed") or not val.get("eligible_for_agreement"):
            return None, 0
        return val, 1

    att_list = (rnd.get("attempts") or {}).get(pid) or []
    if not isinstance(att_list, list) or not att_list:
        return None, 0
    active_atts = [
        a
        for a in att_list
        if isinstance(a, Mapping)
        and not a.get("detached")
        and not a.get("superseded")
        and str(a.get("status") or "") not in ("detached", "superseded", "superseded_completed")
    ]
    if not active_atts:
        return None, 0
    latest = active_atts[-1]
    if not _is_attempt_effective(latest, rnd, pid):
        return None, 0
    att_no = int(latest.get("attempt_no", 1))
    val = _read_json_optional(ans_dir / f"{pid}.att{att_no}.meta.json", None)
    if not isinstance(val, dict):
        meta_fallback = _read_json_optional(ans_dir / f"{pid}.meta.json", None)
        if isinstance(meta_fallback, dict) and int(meta_fallback.get("attempt_no", att_no)) == att_no:
            val = meta_fallback
    if not isinstance(val, dict):
        responses = _read_json_optional(rdir / "responses.json", {})
        resp_fallback = responses.get(pid) if isinstance(responses, Mapping) else None
        if isinstance(resp_fallback, dict) and int(resp_fallback.get("attempt_no", att_no)) == att_no:
            val = resp_fallback
    if not isinstance(val, dict):
        return None, 0
    if (
        val.get("malformed")
        or val.get("partial_permission_denied")
        or not val.get("eligible_for_agreement")
        or val.get("effective") is False
    ):
        return None, 0
    return val, att_no


def _recompute_derived_ledgers_unlocked(
    rt_dir: Path,
    rt: dict[str, Any],
    *,
    events: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Recompute issues.json, experiments.json, evidence.json, experiment cap count, and counters
    deterministically from effective round answers and append-only ledger_events.json.

    Invariants enforced:
    - Only effective attempts (accepted, non-superseded, non-detached, valid JSON, no permission refusal) contribute.
    - Canonical participant iteration order ensures results NEVER depend on ingestion/completion order.
    - Experiment endorsements/objections bind strictly to frozen proposals & versions present in that participant's packet.
    - Latest position wins for EVERY participant, including the proposer.
    - Human experiment authorizations are recorded separately and NEVER count toward quorum or agreement.
    - Originator-only issue resolution; issue responses bind to frozen issues present in that round's packet.
    - Experiment cap count is derived strictly from counted execution attempts.
    """
    ev = events if events is not None else _load_ledger_events(rt_dir)
    all_participants = list(rt.get("participants") or [])
    host_pid = str((rt.get("host") or {}).get("participant_id") or "host")
    reviewer_ids = list((rt.get("reviewers") or {}).keys())
    quorum_cfg = rt.get("experiment_quorum") or {}
    now = utc_now_iso()

    evidence: list[dict[str, Any]] = copy.deepcopy(list(ev.get("base_evidence") or []))
    issues: dict[str, dict[str, Any]] = {}
    experiments: dict[str, dict[str, Any]] = {}
    exp_position_events: dict[str, list[tuple[tuple[int, int, int, int], str, str, int, str, str]]] = {}

    assigned_issue_ids: dict[str, str] = ev.setdefault("assigned_issue_ids", {})
    assigned_exp_ids: dict[str, str] = ev.setdefault("assigned_exp_ids", {})

    def _alloc_issue_id(key: str) -> str:
        existing_id = assigned_issue_ids.get(key)
        if isinstance(existing_id, str) and existing_id:
            return existing_id
        used = set(assigned_issue_ids.values()) | set(issues.keys())
        n = 1
        while f"I-{n:02d}" in used:
            n += 1
        iid = f"I-{n:02d}"
        assigned_issue_ids[key] = iid
        return iid

    def _alloc_exp_id(key: str, requested_id: str | None) -> str:
        existing_id = assigned_exp_ids.get(key)
        if isinstance(existing_id, str) and existing_id:
            return existing_id
        used = set(assigned_exp_ids.values()) | set(experiments.keys())
        if requested_id and requested_id not in used:
            assigned_exp_ids[key] = requested_id
            return requested_id
        n = 1
        while f"E-{n:02d}" in used:
            n += 1
        eid = f"E-{n:02d}"
        assigned_exp_ids[key] = eid
        return eid

    # 1. Seed host-CLI experiment proposals (append-only)
    for ep_ev in sorted(ev.get("experiment_proposals") or [], key=lambda x: int(x.get("seq", 0))):
        if not isinstance(ep_ev, Mapping):
            continue
        eid = str(ep_ev.get("id") or "").strip()
        if not eid or eid in experiments:
            continue
        ver = int(ep_ev.get("version", 1))
        prop_sha = str(
            ep_ev.get("proposal_sha256")
            or _experiment_proposal_sha256(
                exp_id=eid,
                version=ver,
                title=str(ep_ev.get("title") or ""),
                what_to_run=str(ep_ev.get("what_to_run") or ""),
                prediction=str(ep_ev.get("prediction") or ""),
                decision_rule=str(ep_ev.get("decision_rule") or ""),
                cost_eta=str(ep_ev.get("cost_eta") or "unknown"),
            )
        )
        proposer = str(ep_ev.get("proposed_by") or host_pid)
        p_round = int(ep_ev.get("proposed_round", 1))
        p_phase = int(ep_ev.get("phase", 2))
        p_seq = int(ep_ev.get("seq", 0))
        p_at = str(ep_ev.get("created_at") or now)
        experiments[eid] = {
            "id": eid,
            "version": ver,
            "proposal_sha256": prop_sha,
            "title": str(ep_ev.get("title") or ""),
            "what_to_run": str(ep_ev.get("what_to_run") or ""),
            "prediction": str(ep_ev.get("prediction") or ""),
            "decision_rule": str(ep_ev.get("decision_rule") or ""),
            "cost_eta": str(ep_ev.get("cost_eta") or "unknown"),
            "proposed_by": proposer,
            "proposed_round": p_round,
            "endorsers": [],
            "objections": [],
            "status": "proposed",
            "quorum_met": False,
            "user_authorization": None,
            "user_authorizations": [],
            "executions": [],
            "task_id": None,
            "work_id": None,
            "result_path": None,
            "result_sha256": None,
            "result_summary": None,
            "result_text": None,
            "counted_in_cap": False,
            "created_at": p_at,
            "updated_at": p_at,
        }
        exp_position_events.setdefault(eid, []).append(
            ((p_round, p_phase, 0, p_seq), proposer, "endorse", p_round, "", p_at)
        )

    # 2. Replay rounds in strict ascending order, participants in canonical order
    rounds_sorted = sorted(
        [r for r in (rt.get("rounds") or []) if isinstance(r, dict)],
        key=lambda r: int(r.get("number", 0)),
    )
    for rnd in rounds_sorted:
        rno = int(rnd.get("number", 0))
        _pkt, _f_props, frozen_issues, frozen_exps = _load_frozen_packet_maps(rt_dir, rno)
        rsig = {
            "new_evidence": False,
            "new_counterexample": False,
            "claim_revision_or_withdrawal": False,
            "issue_resolved_or_superseded": False,
            "new_discriminating_test": False,
        }
        for p_idx, pid in enumerate(all_participants):
            val, att_no = _load_effective_response_for_round(rt, rt_dir, rnd, pid)
            if val is None:
                continue
            at_ts = str(val.get("captured_at") or val.get("sealed_at") or now)

            # 2a. Evidence refs
            before_ev_cnt = len(evidence)
            for ev_item in val.get("evidence_refs") or []:
                if isinstance(ev_item, Mapping) and ev_item.get("ref"):
                    _register_evidence_item(
                        evidence,
                        ref=str(ev_item["ref"]),
                        source="participant",
                        basis=str(ev_item.get("basis") or "unverified"),
                        summary=str(ev_item.get("summary") or ""),
                        cited_by=pid,
                    )
            if len(evidence) > before_ev_cnt:
                rsig["new_evidence"] = True

            # 2b. Responses to frozen issues present in this round's packet
            for iresp in val.get("issues") or []:
                if not isinstance(iresp, Mapping):
                    continue
                iid = str(iresp.get("id") or "").strip()
                pos = str(iresp.get("position") or "").strip().lower()
                reason = str(iresp.get("reason") or "").strip()
                if iid not in frozen_issues:
                    continue
                iss = issues.get(iid)
                if not isinstance(iss, dict):
                    continue
                iss.setdefault("responses", []).append(
                    {
                        "round": rno,
                        "participant_id": pid,
                        "position": pos,
                        "reason": reason,
                        "at": at_ts,
                    }
                )
                iss["updated_at"] = at_ts
                originator = str(iss.get("originator") or "")
                prev_status = str(iss.get("status") or "open")
                if pid == originator:
                    if pos in ("resolve", "accept", "withdraw"):
                        iss["status"] = "resolved" if pos != "withdraw" else "superseded"
                        iss["resolved_at"] = at_ts
                        iss["resolved_by"] = pid
                        if pos == "withdraw":
                            iss["withdrawn_by"] = pid
                            rsig["claim_revision_or_withdrawal"] = True
                        if prev_status != iss["status"]:
                            rsig["issue_resolved_or_superseded"] = True
                    elif pos == "evidence_needed":
                        iss["status"] = "evidence_needed"
                    elif pos == "dispute":
                        iss["status"] = "disputed"
                    elif pos in ("retain", "narrow"):
                        iss["status"] = "open"
                        iss.pop("resolved_at", None)
                        iss.pop("resolved_by", None)
                else:
                    if pos == "withdraw" and str(iss.get("target_participant") or "") == pid:
                        iss["target_withdrew_claim"] = True
                        rsig["claim_revision_or_withdrawal"] = True

            # 2c. New blockers / issues
            for nb_idx, nb in enumerate(val.get("new_blockers") or []):
                if not isinstance(nb, Mapping):
                    continue
                obj_txt = str(nb.get("objection") or "").strip()
                dup_existing = any(
                    ex.get("originator") == pid
                    and ex.get("round_introduced") == rno
                    and str(ex.get("objection") or "").strip() == obj_txt
                    for ex in issues.values()
                )
                if dup_existing:
                    continue
                ikey = f"{rno}:{pid}:{att_no}:{nb_idx}"
                iid = _alloc_issue_id(ikey)
                kind = str(nb.get("kind") or "scope")
                issues[iid] = {
                    "id": iid,
                    "claim": str(nb.get("claim") or obj_txt),
                    "claim_version": 1,
                    "originator": pid,
                    "challenged_by": pid,
                    "raised_by": nb.get("target_participant"),
                    "target_participant": nb.get("target_participant"),
                    "target_proposition": nb.get("target_proposition"),
                    "target_proposition_unknown": bool(nb.get("target_proposition_unknown", False)),
                    "kind": kind,
                    "impact": str(nb.get("impact") or "blocking"),
                    "objection": obj_txt,
                    "resolution_needed": str(nb.get("resolution_needed") or ""),
                    "status": "open",
                    "round_introduced": rno,
                    "attempt_no": att_no,
                    "created_at": at_ts,
                    "updated_at": at_ts,
                    "duplicate_of": None,
                    "linked_issues": [],
                    "responses": [],
                }
                if kind == "counterexample":
                    rsig["new_counterexample"] = True

            # 2d. Revisions progress signals
            for rev in val.get("revisions") or []:
                if (
                    isinstance(rev, Mapping)
                    and rev.get("change") in ("narrowed", "withdrawn", "reversed", "revised")
                    and rev.get("reason")
                ):
                    rsig["claim_revision_or_withdrawal"] = True

            # 2e. Experiment proposals from effective structured response
            for ep_idx, ep in enumerate(val.get("experiment_proposals") or []):
                if not isinstance(ep, Mapping):
                    continue
                req_id = str(ep.get("id") or "").strip() or None
                wtr = str(ep.get("what_to_run") or "").strip()
                already = None
                if req_id and req_id in experiments:
                    already = experiments[req_id]
                else:
                    for ex in experiments.values():
                        if (
                            ex.get("proposed_by") == pid
                            and str(ex.get("what_to_run") or "").strip() == wtr
                        ):
                            already = ex
                            break
                if already is not None:
                    continue
                ekey = f"{rno}:{pid}:{att_no}:{ep_idx}"
                eid = _alloc_exp_id(ekey, req_id)
                ttl = str(ep.get("title") or wtr[:80]).strip()
                pred = str(ep.get("prediction") or "").strip()
                drule = str(ep.get("decision_rule") or "").strip()
                ceta = str(ep.get("cost_eta") or "unknown").strip()
                prop_sha = _experiment_proposal_sha256(
                    exp_id=eid,
                    version=1,
                    title=ttl,
                    what_to_run=wtr,
                    prediction=pred,
                    decision_rule=drule,
                    cost_eta=ceta,
                )
                experiments[eid] = {
                    "id": eid,
                    "version": 1,
                    "proposal_sha256": prop_sha,
                    "title": ttl,
                    "what_to_run": wtr,
                    "prediction": pred,
                    "decision_rule": drule,
                    "cost_eta": ceta,
                    "proposed_by": pid,
                    "proposed_round": rno,
                    "proposed_attempt_no": att_no,
                    "endorsers": [],
                    "objections": [],
                    "status": "proposed",
                    "quorum_met": False,
                    "user_authorization": None,
                    "user_authorizations": [],
                    "executions": [],
                    "task_id": None,
                    "work_id": None,
                    "result_path": None,
                    "result_sha256": None,
                    "result_summary": None,
                    "result_text": None,
                    "counted_in_cap": False,
                    "created_at": at_ts,
                    "updated_at": at_ts,
                }
                exp_position_events.setdefault(eid, []).append(
                    ((rno, 1, 0, p_idx * 1000 + ep_idx), pid, "endorse", rno, "", at_ts)
                )
                rsig["new_discriminating_test"] = True

            # 2f. Experiment endorsements/objections bound strictly to frozen packet proposals & versions
            for ee_idx, ee in enumerate(val.get("experiment_endorsements") or []):
                if not isinstance(ee, Mapping):
                    continue
                eid = str(ee.get("id") or "").strip()
                pos = str(ee.get("position") or "").strip().lower()
                if pos not in VALID_EXPERIMENT_POSITIONS:
                    continue
                if eid not in frozen_exps or eid not in experiments:
                    continue
                frozen_exp = frozen_exps[eid]
                cur_exp = experiments[eid]
                f_ver = int(frozen_exp.get("version", 1))
                c_ver = int(cur_exp.get("version", 1))
                ee_ver = ee.get("version")
                if ee_ver is not None and int(ee_ver) != f_ver:
                    continue
                if f_ver != c_ver:
                    continue
                f_sha = frozen_exp.get("proposal_sha256")
                c_sha = cur_exp.get("proposal_sha256")
                if f_sha and c_sha and f_sha != c_sha:
                    continue
                exp_position_events.setdefault(eid, []).append(
                    (
                        (rno, 1, 1, p_idx * 1000 + ee_idx),
                        pid,
                        pos,
                        rno,
                        str(ee.get("reason") or "").strip(),
                        at_ts,
                    )
                )

            if val.get("next_evidence"):
                rsig["new_discriminating_test"] = True

        rnd["progress_signals"] = rsig

    # 3. Apply host-originator CLI issue resolutions and duplicate merges
    for res_ev in sorted(ev.get("issue_resolutions") or [], key=lambda x: int(x.get("seq", 0))):
        if not isinstance(res_ev, Mapping):
            continue
        iid = str(res_ev.get("issue_id") or "").strip()
        actor = str(res_ev.get("participant_id") or "").strip()
        iss = issues.get(iid)
        if not isinstance(iss, dict) or actor != host_pid or iss.get("originator") != host_pid:
            continue
        ev_at = str(res_ev.get("at") or now)
        iss["status"] = "resolved"
        iss["resolved_at"] = ev_at
        iss["resolved_by"] = host_pid
        iss["updated_at"] = ev_at
        iss.setdefault("responses", []).append(
            {
                "round": res_ev.get("round"),
                "participant_id": host_pid,
                "position": "resolve",
                "reason": str(res_ev.get("reason") or "").strip(),
                "at": ev_at,
            }
        )

    for mrg_ev in sorted(ev.get("issue_merges") or [], key=lambda x: int(x.get("seq", 0))):
        if not isinstance(mrg_ev, Mapping):
            continue
        dup_id = str(mrg_ev.get("duplicate_id") or "").strip()
        into_id = str(mrg_ev.get("into_id") or "").strip()
        if dup_id not in issues or into_id not in issues or dup_id == into_id:
            continue
        ev_at = str(mrg_ev.get("at") or now)
        issues[dup_id]["duplicate_of"] = into_id
        issues[dup_id]["updated_at"] = ev_at
        linked = list(issues[into_id].get("linked_issues") or [])
        if dup_id not in linked:
            linked.append(dup_id)
            issues[into_id]["linked_issues"] = linked
        issues[into_id]["updated_at"] = ev_at

    # 4. Apply host-only CLI experiment positions (bound to version & proposal_sha256)
    for pos_ev in sorted(ev.get("experiment_positions") or [], key=lambda x: int(x.get("seq", 0))):
        if not isinstance(pos_ev, Mapping):
            continue
        eid = str(pos_ev.get("exp_id") or "").strip()
        actor = str(pos_ev.get("participant_id") or "").strip()
        pos = str(pos_ev.get("position") or "").strip().lower()
        if actor != host_pid or eid not in experiments or pos not in VALID_EXPERIMENT_POSITIONS:
            continue
        cur_exp = experiments[eid]
        ev_ver = pos_ev.get("exp_version")
        if ev_ver is not None and int(ev_ver) != int(cur_exp.get("version", 1)):
            continue
        ev_sha = pos_ev.get("proposal_sha256")
        if ev_sha and cur_exp.get("proposal_sha256") and ev_sha != cur_exp.get("proposal_sha256"):
            continue
        exp_position_events.setdefault(eid, []).append(
            (
                (int(pos_ev.get("round", 1)), int(pos_ev.get("phase", 2)), 0, int(pos_ev.get("seq", 0))),
                host_pid,
                pos,
                int(pos_ev.get("round", 1)),
                str(pos_ev.get("reason") or "").strip(),
                str(pos_ev.get("at") or now),
            )
        )

    # 5. Derive experiment endorsers/objections (latest position wins for EVERY participant, incl. proposer!),
    #    quorum, separate human authorizations, and immutable execution attempts.
    auths_by_exp: dict[str, list[dict[str, Any]]] = {}
    for auth_ev in sorted(ev.get("experiment_authorizations") or [], key=lambda x: int(x.get("seq", 0))):
        if not isinstance(auth_ev, Mapping):
            continue
        eid = str(auth_ev.get("exp_id") or "").strip()
        if not eid:
            continue
        auths_by_exp.setdefault(eid, []).append(
            {
                "authorized": True,
                "authorized_at": auth_ev.get("at"),
                "authorized_by": auth_ev.get("authorized_by", "human"),
                "via": auth_ev.get("via") or "human",
                "caller_source": auth_ev.get("caller_source"),
                "reason": str(auth_ev.get("reason") or "").strip(),
                "counts_toward_quorum": False,
                "counts_toward_agreement": False,
            }
        )

    execs_by_exp: dict[str, list[dict[str, Any]]] = {}
    total_counted_executions = 0
    for ex_ev in sorted(
        ev.get("experiment_executions") or [],
        key=lambda x: (int(x.get("attempt_no", 1)), int(x.get("seq", 0))),
    ):
        if not isinstance(ex_ev, Mapping):
            continue
        eid = str(ex_ev.get("exp_id") or "").strip()
        if ex_ev.get("counted_in_cap"):
            total_counted_executions += 1
        if eid:
            execs_by_exp.setdefault(eid, []).append(copy.deepcopy(dict(ex_ev)))

    for eid, exp_rec in experiments.items():
        pos_list = sorted(exp_position_events.get(eid, []), key=lambda t: t[0])
        latest_by_part: dict[str, tuple[str, int, str, str]] = {}
        for _okey, part_id, pos_val, pos_rnd, pos_reason, pos_at in pos_list:
            latest_by_part[part_id] = (pos_val, pos_rnd, pos_reason, pos_at)

        endorsers = [
            p for p in all_participants if p in latest_by_part and latest_by_part[p][0] == "endorse"
        ]
        objections = [
            {
                "participant_id": p,
                "round": latest_by_part[p][1],
                "reason": latest_by_part[p][2],
                "at": latest_by_part[p][3],
            }
            for p in all_participants
            if p in latest_by_part and latest_by_part[p][0] == "object"
        ]
        exp_rec["endorsers"] = endorsers
        exp_rec["objections"] = objections

        q_met, _, _ = _evaluate_experiment_quorum(exp_rec, quorum_cfg, reviewer_ids, all_participants)
        exp_rec["quorum_met"] = q_met

        e_auths = auths_by_exp.get(eid, [])
        exp_rec["user_authorizations"] = e_auths
        exp_rec["user_authorization"] = copy.deepcopy(e_auths[-1]) if e_auths else None
        user_auth_ok = bool(e_auths)

        e_execs = execs_by_exp.get(eid, [])
        exp_rec["executions"] = e_execs
        if e_execs:
            latest_ex = e_execs[-1]
            exp_rec["status"] = str(latest_ex.get("status") or "running")
            exp_rec["task_id"] = latest_ex.get("task_id")
            exp_rec["work_id"] = latest_ex.get("work_id")
            exp_rec["dispatched_at"] = latest_ex.get("dispatched_at")
            exp_rec["completed_at"] = latest_ex.get("completed_at")
            exp_rec["result_path"] = latest_ex.get("result_path")
            exp_rec["result_source_path"] = latest_ex.get("result_source_path")
            exp_rec["result_sha256"] = latest_ex.get("result_sha256")
            exp_rec["result_summary"] = latest_ex.get("result_summary")
            exp_rec["result_text"] = latest_ex.get("result_text")
            exp_rec["counted_in_cap"] = any(bool(x.get("counted_in_cap")) for x in e_execs)
            exp_rec["updated_at"] = str(latest_ex.get("updated_at") or exp_rec["updated_at"])
        else:
            if q_met:
                exp_rec["status"] = "quorum_met"
            elif user_auth_ok:
                exp_rec["status"] = "user_authorized"
            else:
                exp_rec["status"] = "proposed"
            exp_rec["counted_in_cap"] = False

    rt["experiments_run_count"] = total_counted_executions

    atomic_write_json(rt_dir / "ledger_events.json", ev)
    atomic_write_json(rt_dir / "issues.json", issues)
    atomic_write_json(rt_dir / "experiments.json", experiments)
    atomic_write_json(rt_dir / "evidence.json", evidence)
    _recompute_rt_counters(rt_dir, rt)
    return {
        "issues": issues,
        "experiments": experiments,
        "evidence": evidence,
    }


def _recompute_rt_counters(rt_dir: Path, rt: dict[str, Any]) -> None:
    issues: dict[str, dict[str, Any]] = _read_json_optional(rt_dir / "issues.json", {})
    propositions: dict[str, dict[str, Any]] = _read_json_optional(rt_dir / "propositions.json", {})
    experiments: dict[str, dict[str, Any]] = _read_json_optional(rt_dir / "experiments.json", {})

    open_issues = [
        i for i in issues.values()
        if isinstance(i, Mapping) and str(i.get("status") or "open") not in ("resolved", "superseded")
    ]
    open_blockers = [
        i for i in open_issues if str(i.get("impact") or "blocking") == "blocking"
    ]
    resolved_issues = [
        i for i in issues.values()
        if isinstance(i, Mapping) and str(i.get("status") or "") in ("resolved", "superseded")
    ]
    rt["counters"] = {
        "open_issues": len(open_issues),
        "open_blockers": len(open_blockers),
        "resolved_issues": len(resolved_issues),
        "propositions_count": len(propositions),
        "experiments_proposed": len(experiments),
        "experiments_quorum_met": sum(1 for e in experiments.values() if isinstance(e, Mapping) and e.get("quorum_met")),
        "experiments_run": int(rt.get("experiments_run_count", 0)),
        "consecutive_stall_rounds": int((rt.get("counters") or {}).get("consecutive_stall_rounds", 0)),
    }
    rt["open_blockers"] = len(open_blockers)


def _get_round_entry(rt: Mapping[str, Any], round_number: int) -> dict[str, Any] | None:
    for rnd in rt.get("rounds") or []:
        if isinstance(rnd, dict) and int(rnd.get("number", 0)) == int(round_number):
            return rnd
    return None


def _sync_round_attempts_unlocked(
    store: StateStore,
    state: dict[str, Any],
    rt_id: str,
    round_number: int,
    *,
    now_dt: datetime,
) -> dict[str, Any]:
    """Collect completed/failed reviewer attempts from native tasks into sealed roundtable artifacts.

    Always reads the FULL result_path artifact (never 4,000-char display excerpts).
    Validates strictly against round N's frozen packet (propositions, issues, experiments).
    Ignores late results from superseded earlier attempts for voting.
    Recomputes all derived ledgers from effective records only.
    """
    rts = state.get("roundtables") or {}
    rt = rts.get(rt_id)
    if not isinstance(rt, dict):
        raise RoundtableError(f"Roundtable not found: {rt_id}", code="roundtable_not_found")
    rnd = _get_round_entry(rt, round_number)
    if rnd is None:
        raise RoundtableError(
            f"Round {round_number} not found in roundtable {rt_id}",
            code="round_not_found",
        )

    rt_dir = _rt_dir(store, rt_id)
    rdir = _round_dir(rt_dir, round_number)
    ans_dir = rdir / "answers"
    ans_dir.mkdir(parents=True, exist_ok=True)
    resp_path = rdir / "responses.json"
    responses: dict[str, Any] = _read_json_optional(resp_path, {})
    packet, frozen_props, frozen_issues, frozen_exps = _load_frozen_packet_maps(rt_dir, round_number)

    prev_rnd = _get_round_entry(rt, round_number - 1) if round_number >= 2 else None

    tasks_map = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
    now_iso = utc_now_iso()
    all_participants = list(rt.get("participants") or [])
    reviewer_ids = list((rt.get("reviewers") or {}).keys())
    packet_id = str(packet.get("packet_id") or rnd.get("packet_id") or f"packet-{round_number}")
    packet_sha = packet.get("packet_sha256") or rnd.get("packet_sha256")

    attention: list[dict[str, Any]] = []
    overdue: list[dict[str, Any]] = []
    ambiguous: list[dict[str, Any]] = []
    pending: list[str] = []
    failed: list[dict[str, Any]] = []
    completed: list[str] = []
    mutated = False

    attempts_map = rnd.setdefault("attempts", {})
    accepted_map = rnd.setdefault("accepted_attempt", {})

    for pid in reviewer_ids:
        att_list = attempts_map.get(pid)
        if not isinstance(att_list, list) or not att_list:
            pending.append(pid)
            continue

        # Latest non-detached, non-superseded attempt is the ONLY authoritative attempt for voting
        non_detached = [
            a
            for a in att_list
            if not a.get("detached")
            and not a.get("superseded")
            and str(a.get("status") or "") not in ("detached", "superseded", "superseded_completed")
        ]
        if not non_detached:
            failed.append({"participant_id": pid, "reason": "detached"})
            continue
        latest_att = non_detached[-1]
        latest_no = int(latest_att.get("attempt_no", 1))

        # Check all attempts for late updates (only latest_no may update accepted answer/votes!)
        for att in att_list:
            if att.get("detached") or str(att.get("status") or "") == "detached":
                continue
            att_no = int(att.get("attempt_no", 1))
            att_status = str(att.get("status") or "")
            tid = att.get("task_id")
            is_latest = att_no == latest_no and not att.get("superseded")

            # Detect ambiguous launch (crashed while 'launching' without task receipt)
            if att_status == "launching":
                lpid = att.get("launcher_pid")
                lstart = att.get("launcher_started_at_ms")
                ltok = att.get("launch_token")
                if tid and isinstance(tasks_map.get(tid), Mapping):
                    trec = tasks_map[tid]
                    srec = trec.get("start_receipt")
                    if (
                        (isinstance(srec, Mapping) and srec.get("status") == "launched")
                        or trec.get("wrapper_pid")
                        or str(trec.get("status") or "") in ("running", "completed", "failed", "waiting_approval", "waiting_user")
                    ):
                        att["status"] = "launched"
                        att_status = "launched"
                        mutated = True
                    elif isinstance(srec, Mapping) and srec.get("status") == "unconfirmed":
                        att["status"] = "ambiguous"
                        att["error"] = "unconfirmed_start_receipt"
                        att_status = "ambiguous"
                        mutated = True
                elif not _is_claimer_live(lpid, lstart, ltok):
                    att["status"] = "ambiguous"
                    att["error"] = "launcher_exited_before_receipt"
                    att_status = "ambiguous"
                    mutated = True

            if att_status == "ambiguous":
                if is_latest:
                    ambiguous.append({"participant_id": pid, "attempt_no": att_no, "error": att.get("error")})
                continue

            if not tid or not isinstance(tasks_map.get(tid), Mapping):
                if is_latest and att_status in ("reserved", "launching"):
                    pending.append(pid)
                elif is_latest and att_status in ("failed", "cancelled"):
                    failed.append({"participant_id": pid, "attempt_no": att_no, "status": att_status, "error": att.get("error")})
                continue

            trec = tasks_map[tid]
            t_status = str(trec.get("status") or "")
            t_sub = str(trec.get("sub_state") or "")
            srec = trec.get("start_receipt")
            if isinstance(srec, Mapping) and srec.get("status") == "unconfirmed":
                att["status"] = "ambiguous"
                att["error"] = "unconfirmed_start_receipt"
                mutated = True
                if is_latest:
                    ambiguous.append({"participant_id": pid, "attempt_no": att_no, "task_id": tid, "error": "unconfirmed_start_receipt"})
                continue

            if t_status in ("waiting_approval", "waiting_user") or (
                t_status in ("running", "queued") and t_sub in ("waiting_approval", "waiting_user")
            ):
                if is_latest:
                    attention.append(
                        {
                            "participant_id": pid,
                            "attempt_no": att_no,
                            "task_id": tid,
                            "work_id": att.get("work_id"),
                            "status": t_status,
                            "sub_state": t_sub or None,
                        }
                    )
                continue

            if t_status == "completed":
                if not is_latest:
                    # Late result from a superseded earlier attempt: NEVER overwrite accepted answer/votes!
                    if att.get("status") != "superseded_completed" or not att.get("superseded"):
                        att["status"] = "superseded_completed"
                        att["superseded"] = True
                        att["accepted_for_voting"] = False
                        att["eligible_for_agreement"] = False
                        att["completed_at"] = att.get("completed_at") or trec.get("ended_at") or now_iso
                        mutated = True
                    continue

                if att.get("status") == "completed" and att.get("accepted_for_voting"):
                    completed.append(pid)
                    continue

                # Read FULL result artifact directly (NEVER the 4,000-char display excerpt!)
                rpath_raw = trec.get("result_path")
                full_text: str | None = None
                if isinstance(rpath_raw, str) and rpath_raw.strip():
                    rp = Path(rpath_raw.strip())
                    if rp.is_file():
                        full_text = rp.read_text(encoding="utf-8-sig", errors="replace")
                if full_text is None:
                    full_text = str(trec.get("last_message_excerpt") or "")

                ans_sha = sha256_text(full_text)
                partial_perm = bool(trec.get("partial_permission_denied", False))
                perm_warn = trec.get("permission_warning")

                prev_p_votes: dict[str, Any] = {}
                if prev_rnd is not None:
                    prev_p_resp, _ = _load_effective_response_for_round(rt, rt_dir, prev_rnd, pid)
                    if isinstance(prev_p_resp, Mapping):
                        for pv in prev_p_resp.get("propositions") or []:
                            if isinstance(pv, Mapping) and pv.get("id"):
                                prev_p_votes[str(pv["id"])] = dict(pv)

                val = validate_structured_response(
                    raw_text=full_text,
                    participant_id=pid,
                    round_number=round_number,
                    expected_packet_id=packet_id,
                    all_participants=all_participants,
                    propositions=frozen_props,
                    issues=frozen_issues,
                    experiments=frozen_exps,
                    previous_votes=prev_p_votes,
                )
                if partial_perm:
                    val["partial_permission_denied"] = True
                    val["permission_warning"] = perm_warn
                    val["evidence_gap_requires_assessment"] = True
                    val["eligible_for_agreement"] = False
                    val.setdefault("warnings", []).append(
                        f"partial_permission_denied: {perm_warn or 'reviewer exited 0 with permission refusal'}"
                    )
                else:
                    val["partial_permission_denied"] = False

                val["attempt_no"] = att_no
                val["task_id"] = tid
                val["work_id"] = att.get("work_id")
                val["packet_sha256"] = packet_sha
                val["answer_sha256"] = ans_sha
                val["answer_chars"] = len(full_text)
                val["captured_at"] = now_iso
                val["effective"] = bool(not val.get("malformed") and not partial_perm)

                # Seal append-only per-attempt artifacts AND current accepted view
                _write_text_atomic(ans_dir / f"{pid}.att{att_no}.md", full_text)
                atomic_write_json(ans_dir / f"{pid}.att{att_no}.meta.json", val)
                _write_text_atomic(ans_dir / f"{pid}.md", full_text)
                atomic_write_json(ans_dir / f"{pid}.meta.json", val)

                responses[pid] = val
                atomic_write_json(resp_path, responses)

                att["status"] = "completed"
                att["completed_at"] = trec.get("ended_at") or now_iso
                att["result_sha256"] = ans_sha
                att["answer_chars"] = len(full_text)
                att["accepted_for_voting"] = True
                att["malformed_structured"] = bool(val.get("malformed"))
                att["partial_permission_denied"] = partial_perm
                att["eligible_for_agreement"] = bool(val.get("eligible_for_agreement"))
                accepted_map[pid] = att_no
                # Ensure any older attempts are permanently superseded
                for old_att in att_list:
                    if old_att is not att:
                        old_att["accepted_for_voting"] = False
                        old_att["superseded"] = True
                        old_att["eligible_for_agreement"] = False
                completed.append(pid)
                mutated = True
                continue

            if t_status in ("failed", "cancelled", "taken_over"):
                if att.get("status") != t_status:
                    att["status"] = t_status
                    att["completed_at"] = trec.get("ended_at") or now_iso
                    att["error"] = trec.get("error_reason") or t_status
                    att["accepted_for_voting"] = False
                    att["eligible_for_agreement"] = False
                    mutated = True
                if is_latest:
                    failed.append(
                        {
                            "participant_id": pid,
                            "attempt_no": att_no,
                            "task_id": tid,
                            "work_id": att.get("work_id"),
                            "status": t_status,
                            "error": trec.get("error_reason") or t_status,
                        }
                    )
                continue

            # Still queued or running -> check deadline overdue
            if is_latest:
                dl_dt = _parse_iso_utc(trec.get("deadline_at"))
                if dl_dt is not None and now_dt >= dl_dt:
                    overdue.append(
                        {
                            "participant_id": pid,
                            "attempt_no": att_no,
                            "task_id": tid,
                            "work_id": att.get("work_id"),
                            "deadline_at": trec.get("deadline_at"),
                            "overdue_seconds": round((now_dt - dl_dt).total_seconds(), 2),
                        }
                    )
                pending.append(pid)

    # Recompute all derived ledgers BEFORE evaluating progress signals & stall counters
    if mutated:
        _recompute_derived_ledgers_unlocked(rt_dir, rt)

    # Update round & roundtable aggregate status (never overwrite terminal states)
    if str(rt.get("status") or "") not in TERMINAL_ROUNDTABLE_STATUSES:
        if ambiguous:
            rt["status"] = "recovery_required"
            rnd["status"] = "recovery_required"
            mutated = True
        elif attention:
            rt["status"] = "attention_required"
            mutated = True
        elif not pending:
            if not failed and len(completed) == len(reviewer_ids):
                if rnd.get("status") != "round_complete":
                    rnd["status"] = "round_complete"
                    rnd["completed_at"] = now_iso
                    # Evaluate stall progress across complete rounds >= 2
                    rsig = rnd.get("progress_signals") or {}
                    has_progress = bool(
                        round_number <= 1
                        or rsig.get("new_evidence")
                        or rsig.get("new_counterexample")
                        or rsig.get("claim_revision_or_withdrawal")
                        or rsig.get("issue_resolved_or_superseded")
                        or rsig.get("new_discriminating_test")
                        or rnd.get("propositions_changed")
                    )
                    rnd["material_progress"] = has_progress
                    counters = rt.setdefault("counters", {})
                    if round_number >= 2:
                        if has_progress:
                            counters["consecutive_stall_rounds"] = 0
                        else:
                            counters["consecutive_stall_rounds"] = (
                                int(counters.get("consecutive_stall_rounds", 0)) + 1
                            )
                    mutated = True
                rt["status"] = "round_complete"
            elif failed:
                rnd["status"] = "incomplete"
                rt["status"] = "attention_required"
                mutated = True
        elif rnd.get("host_answer", {}).get("sealed"):
            rt["status"] = "collecting"
            rnd["status"] = "collecting"

    if mutated:
        _recompute_rt_counters(rt_dir, rt)
        rt["revision"] = int(rt.get("revision", 0)) + 1
        rt["updated_at"] = now_iso

    return {
        "round": round_number,
        "completed": completed,
        "pending": pending,
        "failed": failed,
        "attention": attention,
        "overdue": overdue,
        "ambiguous": ambiguous,
        "round_status": rnd.get("status"),
        "roundtable_status": rt.get("status"),
        "mutated": mutated,
    }


def _format_pool_display_label(
    cli: str,
    pool: str,
    home_key: str,
    reset_key: str | None,
    *,
    distinct_homes_for_pool: int = 1,
    distinct_resets_for_pool: int = 1,
) -> str:
    base = f"{cli}:{pool}"
    parts: list[str] = []
    if distinct_homes_for_pool > 1 and home_key and home_key != "default":
        short_home = home_key.split(":", 1)[-1]
        short_home = Path(short_home).name or short_home
        parts.append(short_home)
    if distinct_resets_for_pool > 1 and reset_key and reset_key != "unknown_reset":
        parts.append(f"reset {reset_key[:10]}")
    return f"{base} ({', '.join(parts)})" if parts else base


def _resolve_work_id_unambiguously(
    work_id: str,
    tasks_raw: Mapping[str, Any],
    works_raw: Mapping[str, Any],
) -> tuple[str | None, list[str]]:
    """Resolve work_id -> (single_task_id_or_None, candidate_task_ids) against state."""
    clean_wid = str(work_id or "").strip()
    if not clean_wid:
        return None, []
    candidates: list[str] = []
    seen: set[str] = set()
    wrec = works_raw.get(clean_wid) if isinstance(works_raw, Mapping) else None
    if isinstance(wrec, Mapping):
        for r_id in wrec.get("round_ids") or []:
            rs = str(r_id or "").strip()
            if rs and rs in tasks_raw and rs not in seen:
                seen.add(rs)
                candidates.append(rs)
    for tid, trec in sorted(tasks_raw.items()):
        if not isinstance(trec, Mapping):
            continue
        if str(trec.get("work_id") or "").strip() == clean_wid:
            ts = str(tid)
            if ts not in seen:
                seen.add(ts)
                candidates.append(ts)
    if len(candidates) == 1:
        return candidates[0], candidates
    return None, candidates


def _compute_single_task_usage(
    tid: str,
    wid: str | None,
    *,
    trec: Mapping[str, Any],
    norm_u: Mapping[str, Any] | None,
    fallback_cli: str,
    extra_fields: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Build one roundtable attempt usage entry directly from the shared normalized task usage record."""
    cli = str(
        (norm_u.get("cli") if isinstance(norm_u, Mapping) else None)
        or trec.get("cli")
        or fallback_cli
        or "unknown"
    ).lower()
    model = (
        (norm_u.get("model") if isinstance(norm_u, Mapping) else None)
        or trec.get("model")
        or (
            (trec.get("target_snapshot") or {}).get("resolvedModel")
            if isinstance(trec.get("target_snapshot"), Mapping)
            else None
        )
    )

    if isinstance(norm_u, Mapping):
        obs_quality = str(norm_u.get("observation_quality") or "unavailable").strip().lower()
        usage_status = str(norm_u.get("usage_status") or "unavailable").strip().lower()
        usage_available = bool(norm_u.get("usage_available", False))
        tokens_known = bool(norm_u.get("tokens_known", usage_available))
        raw_tok = norm_u.get("tokens")
        tokens_obj = (
            normalize_usage_tokens(raw_tok)
            if (tokens_known and isinstance(raw_tok, Mapping))
            else None
        )
        raw_cost = norm_u.get("cost_usd")
        cost_usd = (
            round(float(raw_cost), 8)
            if isinstance(raw_cost, (int, float)) and not isinstance(raw_cost, bool)
            else None
        )
        raw_known = norm_u.get("cost_known_usd")
        cost_known_usd = (
            round(float(raw_known), 8)
            if isinstance(raw_known, (int, float))
            and not isinstance(raw_known, bool)
            and (cost_usd is not None or float(raw_known) > 0.0)
            else None
        )
        quota_only = bool(norm_u.get("quota_only_pricing", False))
        has_unpriced = bool(norm_u.get("has_unpriced", False))
        backfilled = bool(norm_u.get("backfilled", False)) or obs_quality == "backfilled"

        if obs_quality == "no_usage" or usage_status == "no_usage":
            cost_status = "no_usage"
            cost_usd = 0.0
            cost_known_usd = 0.0
            cost_label = "无用量"
        elif obs_quality == "unavailable" or not usage_available:
            cost_status = "unknown"
            cost_usd = None
            cost_known_usd = None
            tokens_known = False
            tokens_obj = None
            cost_label = None
        elif quota_only:
            cost_status = "quota_only"
            cost_usd = None
            cost_label = str(norm_u.get("cost_label") or QUOTA_ONLY_COST_LABEL)
        elif cost_usd is not None:
            cost_status = "known"
            cost_label = None
        elif has_unpriced:
            cost_status = "unpriced"
            cost_label = None
        else:
            cost_status = "unknown"
            cost_label = None

        w_pool = str(norm_u.get("weekly_share_pool") or cli or "default")
        w_home = str(norm_u.get("weekly_share_home_key") or norm_u.get("home_key") or "default")
        w_reset = norm_u.get("weekly_share_reset_key")
        w_reset_str = str(w_reset) if isinstance(w_reset, str) and w_reset.strip() else None
        w_pool_key = norm_u.get("weekly_share_pool_key")
        if not isinstance(w_pool_key, str) or not w_pool_key.strip():
            w_pool_key = f"{cli}|{w_home}|{w_pool}|{w_reset_str or 'unknown_reset'}"
        w_pct = norm_u.get("weekly_share_pct")
        w_pct_val = (
            round(float(w_pct), 2)
            if isinstance(w_pct, (int, float)) and not isinstance(w_pct, bool)
            else None
        )
        w_status = str(norm_u.get("weekly_share_status") or "unavailable")
    else:
        obs_quality = "unavailable"
        usage_status = "unavailable"
        usage_available = False
        tokens_known = False
        tokens_obj = None
        cost_usd = None
        cost_known_usd = None
        quota_only = False
        backfilled = False
        cost_status = "unknown"
        cost_label = None
        w_pool = cli or "default"
        w_home = "default"
        w_reset_str = None
        w_pool_key = f"{cli}|default|{w_pool}|unknown_reset"
        w_pct_val = None
        w_status = "unavailable"

    entry: dict[str, Any] = {
        "task_id": tid,
        "work_id": wid,
        "cli": cli,
        "model": model,
        "observation_quality": obs_quality,
        "usage_status": usage_status,
        "usage_available": usage_available,
        "backfilled": backfilled,
        "tokens_known": tokens_known,
        "tokens": tokens_obj,
        "cost_usd": cost_usd,
        "cost_known_usd": cost_known_usd,
        "cost_status": cost_status,
        "quota_only_pricing": quota_only,
        "cost_label": cost_label,
        "weekly_share_pct": w_pct_val,
        "weekly_share_status": w_status,
        "quota_pool": w_pool,
        "weekly_share_home_key": w_home,
        "weekly_share_reset_key": w_reset_str,
        "weekly_share_pool_key": w_pool_key,
    }
    if extra_fields:
        entry.update(dict(extra_fields))
    return entry


def compute_roundtable_usage(
    store: StateStore,
    rt: Mapping[str, Any],
    *,
    state: Mapping[str, Any] | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Compute exact per-participant, experiment-worker, and per-provider-pool usage without double-counting.

    Rules enforced:
    - Shares ONE normalized, cached per-task usage + calibrated weekly-share representation with Monitor
      (`compute_normalized_task_usage_bundle`, computed once per snapshot).
    - Keeps unavailable, confirmed zero (`no_usage`), `backfilled`, and `quota_only` strictly distinct;
      unknown/unavailable NEVER displays as $0.
    - Keys weekly shares by full calibrated `(cli, home_key, pool, reset_key)` denominator; different
      denominators get separate rows and suppress combined percentages.
    - Keeps explicit `unmeasured` lines for historical unbound experiment executions and deduplicates
      a shared task across experiments so it is visible on both rows yet charged only once.
    - Host row plainly notes that host usage is the user's interactive session and is not counted.
    """
    eff_state = state if isinstance(state, Mapping) else store.load()
    tasks_raw = eff_state.get("tasks") if isinstance(eff_state.get("tasks"), Mapping) else {}
    works_raw = eff_state.get("works") if isinstance(eff_state.get("works"), Mapping) else {}
    now_dt = _resolve_now_utc(lambda: now) if now is not None else datetime.now(timezone.utc)

    usage_bundle = compute_normalized_task_usage_bundle(
        state=eff_state,
        state_dir=store.state_dir,
        config_dir=config_dir,
        env=env,
        now=now_dt,
    )
    normalized_tasks: Mapping[str, Mapping[str, Any]] = usage_bundle.get("tasks") or {}

    host = rt.get("host") if isinstance(rt.get("host"), Mapping) else {}
    host_pid = str(host.get("participant_id") or "host")
    host_cli = str(host.get("cli") or "unknown")
    participants = list(rt.get("participants") or [])
    reviewers = rt.get("reviewers") if isinstance(rt.get("reviewers"), Mapping) else {}

    # Collect unique member task IDs and work IDs across all rounds & all attempts (incl. failed/retried)
    seen_task_ids: set[str] = set()
    task_first_owner: dict[str, str] = {}
    included_task_ids: list[str] = []
    seen_work_ids: set[str] = set()
    included_work_ids: list[str] = []
    attempts_by_participant: dict[str, list[dict[str, Any]]] = {p: [] for p in participants}

    for rnd in rt.get("rounds") or []:
        if not isinstance(rnd, Mapping):
            continue
        rno = int(rnd.get("number", 0))
        att_map = rnd.get("attempts")
        if not isinstance(att_map, Mapping):
            continue
        for pid, att_list in att_map.items():
            if not isinstance(att_list, list):
                continue
            for att in att_list:
                if not isinstance(att, Mapping):
                    continue
                tid = att.get("task_id")
                wid = att.get("work_id")
                if isinstance(wid, str) and wid and wid not in seen_work_ids:
                    seen_work_ids.add(wid)
                    included_work_ids.append(wid)
                if not isinstance(tid, str) or not tid or tid in seen_task_ids:
                    continue
                seen_task_ids.add(tid)
                task_first_owner[tid] = f"participant:{pid}"
                included_task_ids.append(tid)

                trec = tasks_raw.get(tid) if isinstance(tasks_raw.get(tid), Mapping) else {}
                norm_u = normalized_tasks.get(tid)
                fallback_cli = str((reviewers.get(pid) or {}).get("cli") or "unknown")
                entry = _compute_single_task_usage(
                    tid,
                    wid if isinstance(wid, str) else None,
                    trec=trec,
                    norm_u=norm_u,
                    fallback_cli=fallback_cli,
                    extra_fields={
                        "round": rno,
                        "attempt_no": att.get("attempt_no"),
                        "status": att.get("status"),
                    },
                )
                attempts_by_participant.setdefault(str(pid), []).append(entry)

    # Collect experiment worker executions (incl. historical unbound executions & shared task dedup)
    experiment_attempts: list[dict[str, Any]] = []
    rt_id_str = str(rt.get("roundtable_id") or "").strip()
    if rt_id_str:
        rt_dir_path = _rt_dir(store, rt_id_str)
        exps_map = _read_json_optional(rt_dir_path / "experiments.json", {})
        if isinstance(exps_map, Mapping):
            for eid, erec in sorted(exps_map.items()):
                if not isinstance(erec, Mapping):
                    continue
                exec_list = erec.get("executions")
                exec_records: list[Mapping[str, Any]] = []
                if isinstance(exec_list, list) and exec_list:
                    exec_records = [x for x in exec_list if isinstance(x, Mapping)]
                elif erec.get("task_id") or erec.get("work_id") or erec.get("status") in ("running", "completed"):
                    exec_records = [erec]
                for ex in exec_records:
                    att_no = ex.get("attempt_no", 1)
                    raw_etid = ex.get("task_id")
                    etid = str(raw_etid).strip() if isinstance(raw_etid, str) and raw_etid.strip() else None
                    raw_ewid = ex.get("work_id")
                    ewid = str(raw_ewid).strip() if isinstance(raw_ewid, str) and raw_ewid.strip() else None
                    if ewid and ewid not in seen_work_ids:
                        seen_work_ids.add(ewid)
                        included_work_ids.append(ewid)
                    if etid is None and ewid is not None:
                        resolved_etid, _cands = _resolve_work_id_unambiguously(
                            ewid, tasks_raw, works_raw
                        )
                        etid = resolved_etid

                    # Historical unbound execution -> explicit unmeasured line (NEVER silently skipped)
                    if not etid:
                        experiment_attempts.append(
                            {
                                "exp_id": str(eid),
                                "attempt_no": att_no,
                                "status": ex.get("status") or "unknown",
                                "task_id": None,
                                "work_id": ewid,
                                "cli": "unknown",
                                "model": None,
                                "observation_quality": "unavailable",
                                "usage_status": "unmeasured",
                                "usage_available": False,
                                "backfilled": False,
                                "tokens_known": False,
                                "tokens": None,
                                "cost_usd": None,
                                "cost_known_usd": None,
                                "cost_status": "unmeasured",
                                "quota_only_pricing": False,
                                "cost_label": None,
                                "unmeasured": True,
                                "unmeasured_reason": "unbound_execution",
                                "note": "Historical unbound experiment execution (no bound task_id); cost unmeasured.",
                                "weekly_share_pct": None,
                                "weekly_share_status": "unavailable",
                                "quota_pool": None,
                                "weekly_share_home_key": None,
                                "weekly_share_reset_key": None,
                                "weekly_share_pool_key": None,
                            }
                        )
                        continue

                    # Shared task already counted under another attempt -> visible row, charged ONCE
                    if etid in seen_task_ids:
                        first_owner = task_first_owner.get(etid, "earlier_attempt")
                        trec = tasks_raw.get(etid) if isinstance(tasks_raw.get(etid), Mapping) else {}
                        norm_u = normalized_tasks.get(etid)
                        shared_cli = str(
                            (norm_u.get("cli") if isinstance(norm_u, Mapping) else None)
                            or trec.get("cli")
                            or "unknown"
                        ).lower()
                        experiment_attempts.append(
                            {
                                "exp_id": str(eid),
                                "attempt_no": att_no,
                                "status": ex.get("status") or trec.get("status"),
                                "task_id": etid,
                                "work_id": ewid,
                                "cli": shared_cli,
                                "model": (norm_u.get("model") if isinstance(norm_u, Mapping) else None) or trec.get("model"),
                                "observation_quality": (
                                    str(norm_u.get("observation_quality") or "unavailable")
                                    if isinstance(norm_u, Mapping)
                                    else "unavailable"
                                ),
                                "usage_status": "shared_task_deduplicated",
                                "usage_available": False,
                                "backfilled": bool(norm_u.get("backfilled")) if isinstance(norm_u, Mapping) else False,
                                "tokens_known": False,
                                "tokens": None,
                                "cost_usd": None,
                                "cost_known_usd": None,
                                "cost_status": "shared_task_deduplicated",
                                "quota_only_pricing": False,
                                "cost_label": None,
                                "shared_task_deduplicated": True,
                                "charged_under": first_owner,
                                "note": f"Shared task {etid} already counted under {first_owner}; charged once.",
                                "weekly_share_pct": None,
                                "weekly_share_status": "deduplicated",
                                "quota_pool": None,
                                "weekly_share_home_key": None,
                                "weekly_share_reset_key": None,
                                "weekly_share_pool_key": None,
                            }
                        )
                        continue

                    seen_task_ids.add(etid)
                    task_first_owner[etid] = f"experiment:{eid}"
                    included_task_ids.append(etid)
                    trec = tasks_raw.get(etid) if isinstance(tasks_raw.get(etid), Mapping) else {}
                    norm_u = normalized_tasks.get(etid)
                    exp_entry = _compute_single_task_usage(
                        etid,
                        ewid,
                        trec=trec,
                        norm_u=norm_u,
                        fallback_cli="unknown",
                        extra_fields={
                            "exp_id": str(eid),
                            "attempt_no": att_no,
                            "status": ex.get("status") or trec.get("status"),
                        },
                    )
                    experiment_attempts.append(exp_entry)

    by_participant: dict[str, dict[str, Any]] = {}
    by_provider_pool: dict[str, dict[str, Any]] = {}

    # Host entry: user's interactive session — plainly marked as not counted (never 'unknown')
    host_pool = f"{host_cli}:host_session"
    by_participant[host_pid] = {
        "participant_id": host_pid,
        "is_host": True,
        "cli": host_cli,
        "attempts_count": 0,
        "attempts": [],
        "tokens_known": False,
        "tokens": None,
        "cost_usd": None,
        "cost_status": "not_counted_host_session",
        "quota_only_pricing": False,
        "cost_label": None,
        "estimated_session_level": False,
        "not_counted": True,
        "note": HOST_USAGE_NOT_COUNTED_NOTE,
        "weekly_share_pct": None,
        "quota_pool": host_pool,
        "quota_pool_key": None,
        "quota_status": "not_counted_host_session",
    }

    total_known_sum = 0.0
    any_known_cost = False
    any_unknown_cost = False
    any_quota_only_cost = False

    def _accumulate_pool_shares(
        alist_in: Sequence[Mapping[str, Any]],
    ) -> tuple[float | None, str | None, str | None, str, list[str]]:
        """Accumulate weekly shares strictly per full calibrated (cli, home, pool, reset) key.

        Returns (combined_pct_or_None, single_pool_label_or_None, single_full_key_or_None,
                 quota_status, distinct_full_keys).
        Different denominators NEVER combine into one percentage.
        """
        counted_rows = [
            a for a in alist_in if not a.get("shared_task_deduplicated")
        ]
        if not counted_rows:
            return None, None, None, "none", []

        distinct_bucket_ids: list[str] = []
        distinct_full_keys: list[str] = []
        share_vals: list[float] = []
        share_missing = False
        single_pool_label: str | None = None

        for a in counted_rows:
            if a.get("unmeasured"):
                share_missing = True
                continue
            acli = str(a.get("cli") or "unknown").lower()
            pool_name = str(a.get("quota_pool") or "default")
            home_key = str(a.get("weekly_share_home_key") or "default")
            reset_key = a.get("weekly_share_reset_key")
            reset_str = str(reset_key) if isinstance(reset_key, str) and reset_key.strip() else None
            full_key = str(
                a.get("weekly_share_pool_key")
                or f"{acli}|{home_key}|{pool_name}|{reset_str or 'unknown_reset'}"
            )
            bucket_id = f"{acli}:{pool_name}|{home_key}|{reset_str or 'unknown_reset'}"
            if bucket_id not in distinct_bucket_ids:
                distinct_bucket_ids.append(bucket_id)
            if full_key not in distinct_full_keys:
                distinct_full_keys.append(full_key)
            if single_pool_label is None:
                single_pool_label = f"{acli}:{pool_name}"

            if a.get("weekly_share_pct") is not None:
                share_vals.append(float(a["weekly_share_pct"]))
                pb = by_provider_pool.setdefault(
                    bucket_id,
                    {
                        "provider": acli,
                        "pool": pool_name,
                        "home_key": home_key,
                        "reset_key": reset_str,
                        "pool_key": full_key,
                        "weekly_share_pct": 0.0,
                        "status": "estimated",
                        "missing_attempts": 0,
                    },
                )
                if pb["weekly_share_pct"] is not None:
                    pb["weekly_share_pct"] = round(
                        float(pb["weekly_share_pct"]) + float(a["weekly_share_pct"]), 2
                    )
            else:
                share_missing = True
                pb = by_provider_pool.setdefault(
                    bucket_id,
                    {
                        "provider": acli,
                        "pool": pool_name,
                        "home_key": home_key,
                        "reset_key": reset_str,
                        "pool_key": full_key,
                        "weekly_share_pct": None,
                        "status": "unknown",
                        "missing_attempts": 0,
                    },
                )
                pb["missing_attempts"] = int(pb.get("missing_attempts", 0)) + 1
                pb["weekly_share_pct"] = None
                pb["status"] = "unknown"

        if len(distinct_bucket_ids) > 1:
            # Different (cli, home, pool, reset) denominators: NEVER combine into one percentage!
            return None, None, None, "mixed_denominators", distinct_full_keys
        if len(distinct_bucket_ids) == 1 and share_vals and not share_missing:
            return (
                round(sum(share_vals), 2),
                single_pool_label,
                distinct_full_keys[0],
                "estimated",
                distinct_full_keys,
            )
        return (
            None,
            single_pool_label if len(distinct_bucket_ids) == 1 else None,
            distinct_full_keys[0] if len(distinct_full_keys) == 1 else None,
            "unknown",
            distinct_full_keys,
        )

    def _rollup_cost_group(
        alist_in: Sequence[Mapping[str, Any]],
        *,
        record_reviewer_obs: bool = False,
    ) -> dict[str, Any]:
        counted = [a for a in alist_in if not a.get("shared_task_deduplicated")]
        if not counted:
            return {
                "cost_usd": None,
                "cost_known_usd": None,
                "cost_status": "none" if not alist_in else "shared_task_deduplicated",
                "quota_only_pricing": False,
                "cost_label": None,
                "any_known": False,
                "any_unknown": False,
                "any_quota_only": False,
                "all_no_usage": False,
                "any_backfilled": False,
            }
        known_sum = 0.0
        has_known = False
        has_unknown = False
        has_quota_only = False
        all_no_usage = True
        any_backfilled = any(bool(a.get("backfilled")) for a in counted)
        for a in counted:
            cs = str(a.get("cost_status") or "unknown")
            if cs != "no_usage":
                all_no_usage = False
            if a.get("cost_usd") is not None and cs in ("known", "no_usage"):
                known_sum += float(a["cost_usd"])
                has_known = True
                if record_reviewer_obs and cs == "known":
                    observed_reviewer_costs.append(float(a["cost_usd"]))
            elif cs == "quota_only" or a.get("quota_only_pricing"):
                has_quota_only = True
                if isinstance(a.get("cost_known_usd"), (int, float)) and float(a["cost_known_usd"]) > 0.0:
                    known_sum += float(a["cost_known_usd"])
                    has_known = True
            else:
                has_unknown = True
                if isinstance(a.get("cost_known_usd"), (int, float)) and float(a["cost_known_usd"]) > 0.0:
                    known_sum += float(a["cost_known_usd"])
                    has_known = True

        if all_no_usage:
            return {
                "cost_usd": 0.0,
                "cost_known_usd": 0.0,
                "cost_status": "no_usage",
                "quota_only_pricing": False,
                "cost_label": "无用量",
                "any_known": True,
                "any_unknown": False,
                "any_quota_only": False,
                "all_no_usage": True,
                "any_backfilled": any_backfilled,
            }
        if not has_unknown and not has_quota_only:
            c_round = round(known_sum, 8)
            return {
                "cost_usd": c_round,
                "cost_known_usd": c_round,
                "cost_status": "known",
                "quota_only_pricing": False,
                "cost_label": None,
                "any_known": True,
                "any_unknown": False,
                "any_quota_only": False,
                "all_no_usage": False,
                "any_backfilled": any_backfilled,
            }
        if not has_unknown and has_quota_only:
            return {
                "cost_usd": None,
                "cost_known_usd": round(known_sum, 8) if has_known else None,
                "cost_status": "quota_only",
                "quota_only_pricing": True,
                "cost_label": QUOTA_ONLY_COST_LABEL,
                "any_known": has_known,
                "any_unknown": False,
                "any_quota_only": True,
                "all_no_usage": False,
                "any_backfilled": any_backfilled,
            }
        return {
            "cost_usd": None,
            "cost_known_usd": round(known_sum, 8) if has_known else None,
            "cost_status": "partial" if has_known else "unknown",
            "quota_only_pricing": False,
            "cost_label": None,
            "any_known": has_known,
            "any_unknown": True,
            "any_quota_only": has_quota_only,
            "all_no_usage": False,
            "any_backfilled": any_backfilled,
        }

    # Reviewer participants
    observed_reviewer_costs: list[float] = []
    for pid in participants:
        if pid == host_pid:
            continue
        rinfo = reviewers.get(pid) if isinstance(reviewers, Mapping) else {}
        cli = str((rinfo or {}).get("cli") or "unknown").lower()
        alist = attempts_by_participant.get(pid, [])
        tok_in = 0
        tok_out = 0
        tok_cached = 0
        tok_total = 0
        all_tok_known = bool(alist) and all(a["tokens_known"] for a in alist)
        any_tok_known = any(a["tokens_known"] for a in alist)
        for a in alist:
            if a["tokens_known"] and isinstance(a["tokens"], Mapping):
                tok_in += int(a["tokens"].get("input", 0))
                tok_out += int(a["tokens"].get("output", 0))
                tok_cached += int(a["tokens"].get("cached_input", 0))
                tok_total += int(a["tokens"].get("total", 0))

        if not alist:
            c_roll = {
                "cost_usd": None,
                "cost_known_usd": None,
                "cost_status": "unknown",
                "quota_only_pricing": False,
                "cost_label": None,
                "any_known": False,
                "any_unknown": True,
                "any_quota_only": False,
                "all_no_usage": False,
                "any_backfilled": False,
            }
        else:
            c_roll = _rollup_cost_group(alist, record_reviewer_obs=True)

        if c_roll["any_known"] and c_roll["cost_known_usd"] is not None:
            total_known_sum += float(c_roll["cost_known_usd"])
            any_known_cost = True
        if c_roll["any_unknown"]:
            any_unknown_cost = True
        if c_roll["any_quota_only"]:
            any_quota_only_cost = True

        p_share, pool_label, pool_full_key, q_status, pool_keys_list = _accumulate_pool_shares(alist)

        by_participant[pid] = {
            "participant_id": pid,
            "is_host": False,
            "cli": cli,
            "attempts_count": len(alist),
            "attempts": alist,
            "tokens_known": all_tok_known,
            "tokens_partial": any_tok_known and not all_tok_known,
            "tokens": (
                {
                    "input": tok_in,
                    "cached_input": tok_cached,
                    "output": tok_out,
                    "total": tok_total,
                }
                if any_tok_known
                else None
            ),
            "cost_usd": c_roll["cost_usd"],
            "cost_known_usd": c_roll["cost_known_usd"],
            "cost_status": c_roll["cost_status"],
            "quota_only_pricing": c_roll["quota_only_pricing"],
            "cost_label": c_roll["cost_label"],
            "backfilled": c_roll["any_backfilled"],
            "weekly_share_pct": p_share,
            "quota_pool": pool_label if pool_label is not None else (None if q_status == "mixed_denominators" else f"{cli}:default"),
            "quota_pool_key": pool_full_key,
            "quota_pool_keys": pool_keys_list,
            "quota_status": q_status if alist else "unknown",
        }

    # Experiment worker tasks summary (counted in totals & provider pools, rendered as their own lines)
    exp_counted = [a for a in experiment_attempts if not a.get("shared_task_deduplicated")]
    exp_tok_in = 0
    exp_tok_out = 0
    exp_tok_cached = 0
    exp_tok_total = 0
    exp_all_tok_known = bool(exp_counted) and all(a["tokens_known"] for a in exp_counted)
    exp_any_tok_known = any(a["tokens_known"] for a in exp_counted)
    exp_clis: list[str] = []
    for a in exp_counted:
        acli = str(a.get("cli") or "unknown")
        if acli not in exp_clis:
            exp_clis.append(acli)
        if a["tokens_known"] and isinstance(a["tokens"], Mapping):
            exp_tok_in += int(a["tokens"].get("input", 0))
            exp_tok_out += int(a["tokens"].get("output", 0))
            exp_tok_cached += int(a["tokens"].get("cached_input", 0))
            exp_tok_total += int(a["tokens"].get("total", 0))

    if experiment_attempts:
        exp_roll = _rollup_cost_group(experiment_attempts, record_reviewer_obs=False)
        if exp_roll["any_known"] and exp_roll["cost_known_usd"] is not None:
            total_known_sum += float(exp_roll["cost_known_usd"])
            any_known_cost = True
        if exp_roll["any_unknown"]:
            any_unknown_cost = True
        if exp_roll["any_quota_only"]:
            any_quota_only_cost = True
        exp_share, exp_pool_label, exp_pool_full_key, exp_q_status, exp_pool_keys = _accumulate_pool_shares(
            experiment_attempts
        )
    else:
        exp_roll = {
            "cost_usd": None,
            "cost_known_usd": None,
            "cost_status": "none",
            "quota_only_pricing": False,
            "cost_label": None,
            "any_backfilled": False,
        }
        exp_share = None
        exp_pool_label = None
        exp_pool_full_key = None
        exp_q_status = "none"
        exp_pool_keys = []

    experiments_usage: dict[str, Any] = {
        "attempts_count": len(experiment_attempts),
        "counted_attempts_count": len(exp_counted),
        "unmeasured_count": sum(1 for a in experiment_attempts if a.get("unmeasured")),
        "deduplicated_count": sum(1 for a in experiment_attempts if a.get("shared_task_deduplicated")),
        "attempts": experiment_attempts,
        "clis": exp_clis,
        "tokens_known": exp_all_tok_known,
        "tokens_partial": exp_any_tok_known and not exp_all_tok_known,
        "tokens": (
            {
                "input": exp_tok_in,
                "cached_input": exp_tok_cached,
                "output": exp_tok_out,
                "total": exp_tok_total,
            }
            if exp_any_tok_known
            else None
        ),
        "cost_usd": exp_roll["cost_usd"],
        "cost_known_usd": exp_roll["cost_known_usd"],
        "cost_status": exp_roll["cost_status"],
        "quota_only_pricing": bool(exp_roll.get("quota_only_pricing")),
        "cost_label": exp_roll.get("cost_label"),
        "backfilled": bool(exp_roll.get("any_backfilled")),
        "weekly_share_pct": exp_share,
        "quota_pool": exp_pool_label,
        "quota_pool_key": exp_pool_full_key,
        "quota_pool_keys": exp_pool_keys,
        "quota_status": exp_q_status,
    }

    # Add human-readable display_label to each distinct calibrated denominator bucket
    homes_per_cli_pool: dict[tuple[str, str], set[str]] = {}
    resets_per_cli_pool: dict[tuple[str, str], set[str]] = {}
    for pval in by_provider_pool.values():
        k_cp = (str(pval.get("provider") or ""), str(pval.get("pool") or ""))
        homes_per_cli_pool.setdefault(k_cp, set()).add(str(pval.get("home_key") or "default"))
        resets_per_cli_pool.setdefault(k_cp, set()).add(str(pval.get("reset_key") or "unknown_reset"))
    for pval in by_provider_pool.values():
        k_cp = (str(pval.get("provider") or ""), str(pval.get("pool") or ""))
        pval["display_label"] = _format_pool_display_label(
            k_cp[0],
            k_cp[1],
            str(pval.get("home_key") or "default"),
            pval.get("reset_key"),
            distinct_homes_for_pool=len(homes_per_cli_pool.get(k_cp, set())),
            distinct_resets_for_pool=len(resets_per_cli_pool.get(k_cp, set())),
        )

    total_cost_usd = (
        round(total_known_sum, 8)
        if (any_known_cost and not any_unknown_cost and not any_quota_only_cost)
        else None
    )
    known_cost_usd = round(total_known_sum, 8) if any_known_cost else None
    if total_cost_usd is not None:
        overall_cost_status = "known"
    elif any_quota_only_cost and not any_unknown_cost:
        overall_cost_status = "partial_quota_only" if known_cost_usd is not None else "quota_only"
    elif known_cost_usd is not None:
        overall_cost_status = "partial"
    else:
        overall_cost_status = "unknown"

    reviewer_count = len(reviewers)
    if observed_reviewer_costs:
        avg_per_call = sum(observed_reviewer_costs) / len(observed_reviewer_costs)
        proj_next_round: dict[str, Any] = {
            "available": True,
            "expected_external_calls": reviewer_count,
            "estimated_external_cost_usd": round(avg_per_call * reviewer_count, 6),
            "basis": f"observed mean across {len(observed_reviewer_costs)} reviewer attempt(s)",
        }
    else:
        proj_next_round = {
            "available": False,
            "expected_external_calls": reviewer_count,
            "estimated_external_cost_usd": None,
            "basis": "quota_only" if (any_quota_only_cost and not any_unknown_cost) else "unknown",
        }

    return {
        "roundtable_id": rt.get("roundtable_id"),
        "included_task_ids": included_task_ids,
        "included_work_ids": included_work_ids,
        "total_attempts_counted": len(included_task_ids),
        "total_cost_usd": total_cost_usd,
        "known_cost_usd": known_cost_usd,
        "cost_status": overall_cost_status,
        "quota_only_pricing": bool(any_quota_only_cost and not any_unknown_cost),
        "has_unknown_cost": bool(any_unknown_cost),
        "host_not_counted": True,
        "host_note": HOST_USAGE_NOT_COUNTED_NOTE,
        "by_participant": by_participant,
        "experiments": experiments_usage,
        "by_provider_pool": by_provider_pool,
        "projected_next_round": proj_next_round,
    }


# ---------------------------------------------------------------------------
# Core Public Operations
# ---------------------------------------------------------------------------


def create_roundtable(
    store: StateStore,
    *,
    title: str,
    charter_text: str | None = None,
    charter_file: str | Path | None = None,
    participants_csv: str | None = None,
    participant_items: Sequence[str | Mapping[str, Any]] | None = None,
    participants_file: str | Path | None = None,
    cwd: str | Path | None = None,
    card_id: str | None = None,
    host_cli: str | None = None,
    host_id: str | None = None,
    host_session: str | None = None,
    evidence_files: Sequence[str | Path] | None = None,
    propositions_file: str | Path | None = None,
    propositions_json: str | None = None,
    propositions_list: Sequence[Mapping[str, Any]] | None = None,
    max_rounds: int = DEFAULT_MAX_ROUNDS,
    max_external_attempts: int | None = None,
    max_packet_bytes: int | None = None,
    max_experiments: int = DEFAULT_MAX_EXPERIMENTS,
    max_concurrent_reviewers: int | None = None,
    min_rounds_for_agreement: int = DEFAULT_MIN_ROUNDS_FOR_AGREEMENT,
    stall_rounds_limit: int = DEFAULT_STALL_ROUNDS_LIMIT,
    quorum_mode: str = "majority",
    quorum_count: int | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> dict[str, Any]:
    """Create a roundtable, resolve all participants against roster & policy, and seal Round 0 charter.

    Launches NOTHING.
    """
    clean_title = str(title or "").strip()
    if not clean_title:
        raise RoundtableError("Roundtable --title must not be empty", code="invalid_title")
    if type(max_rounds) is not int or max_rounds < 1:
        raise RoundtableError("max_rounds must be a positive integer", code="invalid_limit")
    if type(max_experiments) is not int or max_experiments < 0:
        raise RoundtableError("max_experiments must be a non-negative integer", code="invalid_limit")
    if type(min_rounds_for_agreement) is not int or min_rounds_for_agreement < 1:
        raise RoundtableError("min_rounds_for_agreement must be a positive integer", code="invalid_limit")
    if type(stall_rounds_limit) is not int or stall_rounds_limit < 1:
        raise RoundtableError("stall_rounds_limit must be a positive integer", code="invalid_limit")

    raw_charter, charter_src_path = _load_text_input(
        text=charter_text, file_path=charter_file, label="charter"
    )
    reviewer_specs = parse_participant_specs(
        participants_csv=participants_csv,
        participant_items=participant_items,
        participants_file=participants_file,
    )

    cwd_str = str(cwd).strip() if cwd is not None and str(cwd).strip() else os.getcwd()
    cwd_path = Path(cwd_str).expanduser().resolve()
    if not cwd_path.is_dir():
        raise RoundtableError(f"Working directory does not exist: {cwd_str}", code="invalid_cwd")

    env_map = os.environ if env is None else env
    pre_state = store.load()

    caller_ident = _resolve_roundtable_caller(
        action="roundtable_create",
        target=clean_title,
        content_digest=compute_content_digest(raw_charter),
        resources={"title": clean_title, "reviewer_count": len(reviewer_specs)},
        state=pre_state,
        env=env_map,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    _authorize_roundtable_action(
        state=pre_state,
        rt=None,
        action="create",
        caller_ident=caller_ident,
        env_map=env_map,
    )

    clean_card = str(card_id).strip() if isinstance(card_id, str) and card_id.strip() else None
    if clean_card is not None:
        cards = pre_state.get("cards") or []
        if not any(isinstance(c, Mapping) and c.get("card_id") == clean_card for c in cards):
            raise RoundtableError(f"Card not found: {clean_card}", code="card_not_found")

    # Determine host CLI (stored, never hard-coded!)
    if host_cli is not None and str(host_cli).strip():
        eff_host_cli = str(host_cli).strip().lower()
    elif caller_ident.caller in SUPPORTED_CLIS:
        eff_host_cli = caller_ident.caller
    else:
        eff_host_cli = "claude"

    eff_host_pid = _sanitize_participant_id(host_id if (host_id and str(host_id).strip()) else eff_host_cli)

    caller_term_id, caller_session_key = _resolve_caller_session_and_term(
        pre_state, env_map, caller_ident
    )
    bound_session_key = caller_session_key
    if not bound_session_key and host_session and str(host_session).strip():
        bound_session_key = str(host_session).strip()
    if caller_ident.caller != "human" and not (
        caller_ident.caller_task_id or caller_session_key or caller_term_id
    ):
        raise RoundtableError(
            "Cannot bind the roundtable host: no LoA task, session, or terminal identity was found for this caller. "
            "Start the host from a LoA-tracked terminal (or as a LoA task) so later host actions can be verified.",
            code="host_unbound",
            details={"caller_identity": caller_ident.to_dict()},
        )

    # Display placement only (a card never grants ownership): default to the host's own card.
    if clean_card is None:
        host_task = (pre_state.get("tasks") or {}).get(caller_ident.caller_task_id or "")
        inferred = host_task.get("card_id") if isinstance(host_task, Mapping) else None
        if not inferred:
            inferred = _card_id_for_session_or_term(pre_state, bound_session_key, caller_term_id)
        if isinstance(inferred, str) and inferred.strip():
            clean_card = inferred.strip()

    # Resolve all reviewers against roster, policy matrix, and execution planner
    used_ids: set[str] = {eff_host_pid}
    reviewers_map: dict[str, dict[str, Any]] = {}
    ordered_participants: list[str] = [eff_host_pid]

    for spec in reviewer_specs:
        resolved = _resolve_reviewer_target_and_plan(
            spec,
            caller_ident=caller_ident,
            cwd_path=cwd_path,
            state=pre_state,
            store=store,
            config_dir=config_dir,
            env_map=env_map,
        )
        req_id = spec.get("id")
        if req_id:
            cand_id = _sanitize_participant_id(req_id)
            if cand_id in used_ids:
                raise RoundtableError(
                    f"Duplicate participant id {cand_id!r} (conflicts with host or earlier reviewer)",
                    code="duplicate_participant_id",
                )
            pid = cand_id
        else:
            base = _sanitize_participant_id(spec["to"].lower())
            if base not in used_ids:
                pid = base
            else:
                suffix = 2
                while f"{base}_{suffix}" in used_ids:
                    suffix += 1
                pid = f"{base}_{suffix}"
        used_ids.add(pid)
        ordered_participants.append(pid)
        reviewers_map[pid] = {
            "participant_id": pid,
            **resolved,
        }

    total_n = len(ordered_participants)
    reviewer_n = len(reviewers_map)

    eff_max_attempts = (
        int(max_external_attempts)
        if max_external_attempts is not None
        else reviewer_n * max_rounds
    )
    if eff_max_attempts < reviewer_n:
        raise RoundtableError(
            f"max_external_attempts ({eff_max_attempts}) must be at least reviewer count ({reviewer_n})",
            code="invalid_limit",
        )
    eff_max_packet_bytes = (
        int(max_packet_bytes)
        if max_packet_bytes is not None
        else DEFAULT_BASE_PACKET_BYTES
        + DEFAULT_EXTRA_PACKET_BYTES_PER_PARTICIPANT * max(0, total_n - 3)
    )
    if eff_max_packet_bytes < 1024:
        raise RoundtableError("max_packet_bytes must be at least 1024", code="invalid_limit")
    eff_max_concurrent = (
        int(max_concurrent_reviewers)
        if max_concurrent_reviewers is not None
        else reviewer_n
    )
    if eff_max_concurrent < 1:
        raise RoundtableError("max_concurrent_reviewers must be >= 1", code="invalid_limit")

    quorum_cfg = _compute_quorum_required(quorum_mode, total_n, reviewer_n, quorum_count)

    # Initial evidence registry
    evidence_list: list[dict[str, Any]] = []
    for ev_raw in evidence_files or []:
        ev_str = str(ev_raw).strip()
        if not ev_str:
            continue
        ev_p = Path(ev_str).expanduser()
        if ev_p.is_file():
            content = ev_p.read_text(encoding="utf-8-sig", errors="replace")
            _register_evidence_item(
                evidence_list,
                ref=str(ev_p.resolve()),
                source="charter",
                basis="observed_directly",
                summary=f"Charter evidence file ({len(content)} chars)",
                content=content[:4000] if len(content) <= 4000 else None,
                sha256_val=sha256_text(content),
            )
        else:
            _register_evidence_item(
                evidence_list,
                ref=ev_str,
                source="charter",
                basis="unverified",
                summary="Referenced evidence path (missing on disk at charter creation)",
            )

    now = utc_now_iso()
    initial_props_input = _load_propositions_input(
        propositions_file=propositions_file,
        propositions_json=propositions_json,
        propositions_list=propositions_list,
    )
    propositions, _ = _merge_propositions_versioned({}, initial_props_input, now=now, round_number=1)

    charter_sha = sha256_text(raw_charter)
    packet_1 = _build_packet_with_size_guard(
        round_number=1,
        charter_text=raw_charter,
        charter_sha256=charter_sha,
        evidence=evidence_list,
        propositions=propositions,
        issues={},
        experiments={},
        comments=[],
        previous_round_answers={},
        earlier_round_refs=[],
        max_packet_bytes=eff_max_packet_bytes,
    )

    host_acct: dict[str, Any] | None = None
    if eff_host_cli in SUPPORTED_CLIS:
        try:
            host_acct = resolve_cli_account(
                eff_host_cli, env=env_map, config_dir=config_dir, for_delegation=False
            )
        except Exception:
            host_acct = None

    def _op_create(state: dict[str, Any]) -> dict[str, Any]:
        rts = state.setdefault("roundtables", {})
        rt_id = make_roundtable_id()
        while rt_id in rts:
            rt_id = make_roundtable_id()

        rt_dir = _rt_dir(store, rt_id)
        r1_dir = _round_dir(rt_dir, 1)
        (r1_dir / "answers").mkdir(parents=True, exist_ok=True)
        (rt_dir / "experiments").mkdir(parents=True, exist_ok=True)

        _write_text_atomic(rt_dir / "charter.md", raw_charter)
        atomic_write_json(
            rt_dir / "charter_meta.json",
            {
                "roundtable_id": rt_id,
                "title": clean_title,
                "sha256": charter_sha,
                "source_path": charter_src_path,
                "created_at": now,
            },
        )
        atomic_write_json(rt_dir / "evidence.json", evidence_list)
        init_events = _empty_ledger_events()
        init_events["base_evidence"] = copy.deepcopy(evidence_list)
        atomic_write_json(rt_dir / "ledger_events.json", init_events)
        atomic_write_json(rt_dir / "propositions.json", propositions)
        atomic_write_json(rt_dir / "issues.json", {})
        atomic_write_json(rt_dir / "experiments.json", {})
        atomic_write_json(rt_dir / "comments.json", [])
        atomic_write_json(r1_dir / "packet.json", packet_1)
        atomic_write_json(r1_dir / "responses.json", {})

        host_brief_r1 = render_participant_brief(
            roundtable_id=rt_id,
            title=clean_title,
            round_number=1,
            packet=packet_1,
            participant_id=eff_host_pid,
            all_participants=ordered_participants,
            is_host=True,
        )
        _write_text_atomic(r1_dir / "packet.md", host_brief_r1)

        rt_rec: dict[str, Any] = {
            "roundtable_id": rt_id,
            "schema_version": ROUNDTABLE_SCHEMA_VERSION,
            "title": clean_title,
            "card_id": clean_card,
            "cwd": str(cwd_path),
            "status": "awaiting_host",
            "outcome": None,
            "current_round": 1,
            "revision": 1,
            "host": {
                "participant_id": eff_host_pid,
                "cli": eff_host_cli,
                "owner_caller": caller_ident.caller,
                "owner_caller_source": caller_ident.source,
                "owner_task_id": caller_ident.caller_task_id,
                "owner_session_key": bound_session_key,
                "owner_term_id": caller_term_id,
                "account_key": host_acct.get("account_key") if isinstance(host_acct, Mapping) else None,
            },
            "participants": ordered_participants,
            "reviewers": reviewers_map,
            "limits": {
                "max_rounds": max_rounds,
                "max_external_attempts": eff_max_attempts,
                "max_packet_bytes": eff_max_packet_bytes,
                "max_experiments": max_experiments,
                "max_concurrent_reviewers": eff_max_concurrent,
                "min_rounds_for_agreement": min_rounds_for_agreement,
                "stall_rounds_limit": stall_rounds_limit,
                "extensions": [],
            },
            "experiment_quorum": quorum_cfg,
            "external_attempts_used": 0,
            "experiments_run_count": 0,
            "incomplete_continuity": False,
            "open_blockers": 0,
            "counters": {
                "open_issues": 0,
                "open_blockers": 0,
                "resolved_issues": 0,
                "propositions_count": len(propositions),
                "experiments_proposed": 0,
                "experiments_quorum_met": 0,
                "experiments_run": 0,
                "consecutive_stall_rounds": 0,
            },
            "rounds": [
                {
                    "number": 1,
                    "packet_id": packet_1["packet_id"],
                    "packet_sha256": packet_1["packet_sha256"],
                    "packet_bytes": packet_1["packet_bytes"],
                    "status": "prepared",
                    "host_answer": {
                        "sealed": False,
                        "sha256": None,
                        "sealed_at": None,
                        "artifact_rel": None,
                    },
                    "attempts": {pid: [] for pid in reviewers_map},
                    "accepted_attempt": {},
                    "progress_signals": {},
                    "propositions_changed": bool(propositions),
                    "material_progress": True,
                    "prepared_at": now,
                    "started_at": None,
                    "completed_at": None,
                }
            ],
            "artifact_dir": str(rt_dir),
            "charter_sha256": charter_sha,
            "created_at": now,
            "updated_at": now,
            "finished_at": None,
            "stopped_at": None,
        }
        rts[rt_id] = rt_rec
        return copy.deepcopy(rt_rec)

    created = store.mutate(_op_create)
    all_warnings: list[str] = []
    for pid, rcfg in created["reviewers"].items():
        for w in rcfg.get("warnings") or []:
            all_warnings.append(f"{pid}: {w}")

    return {
        "ok": True,
        "roundtable_id": created["roundtable_id"],
        "roundtable": created,
        "expected_external_calls_per_round": reviewer_n,
        "expected_total_external_calls": reviewer_n * max_rounds,
        "warnings": all_warnings,
    }


def get_roundtable_brief(
    store: StateStore,
    *,
    roundtable_id: str,
    round_number: int | None = None,
    participant_id: str | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> dict[str, Any]:
    """Return the frozen canonical brief for host or a specific participant in round N."""
    state = store.load()
    rt = (state.get("roundtables") or {}).get(roundtable_id)
    if not isinstance(rt, Mapping):
        raise RoundtableError(f"Roundtable not found: {roundtable_id}", code="roundtable_not_found")
    env_map = os.environ if env is None else env
    caller_ident = _resolve_roundtable_caller(
        action="roundtable_brief",
        target=roundtable_id,
        resources={"roundtable_id": roundtable_id},
        state=state,
        env=env_map,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    authorize_roundtable_disclosure(
        state=state,
        rt=rt,
        action="roundtable_brief",
        caller_ident=caller_ident,
        env_map=env_map,
    )

    eff_round = int(round_number) if round_number is not None else int(rt.get("current_round", 1))
    rnd = _get_round_entry(rt, eff_round)
    if rnd is None:
        raise RoundtableError(
            f"Round {eff_round} is not prepared yet in {roundtable_id}",
            code="round_not_prepared",
        )

    rt_dir = _rt_dir(store, roundtable_id)
    packet_path = _round_dir(rt_dir, eff_round) / "packet.json"
    if not packet_path.is_file():
        raise RoundtableError(f"Packet artifact missing for round {eff_round}", code="packet_missing")
    packet = json.loads(packet_path.read_text(encoding="utf-8-sig"))

    host_pid = str((rt.get("host") or {}).get("participant_id") or "host")
    target_pid = participant_id.strip() if isinstance(participant_id, str) and participant_id.strip() else host_pid
    participants = list(rt.get("participants") or [])
    if target_pid not in participants:
        raise RoundtableError(
            f"Unknown participant {target_pid!r}; valid: {participants}",
            code="unknown_participant",
        )

    rendered = render_participant_brief(
        roundtable_id=roundtable_id,
        title=str(rt.get("title") or ""),
        round_number=eff_round,
        packet=packet,
        participant_id=target_pid,
        all_participants=participants,
        is_host=(target_pid == host_pid),
    )
    return {
        "ok": True,
        "roundtable_id": roundtable_id,
        "round": eff_round,
        "participant_id": target_pid,
        "is_host": target_pid == host_pid,
        "packet_id": packet.get("packet_id"),
        "packet_sha256": packet.get("packet_sha256"),
        "packet_bytes": packet.get("packet_bytes"),
        "brief": rendered,
    }


def start_roundtable_round(
    store: StateStore,
    *,
    roundtable_id: str,
    round_number: int | None = None,
    host_answer_file: str | Path | None = None,
    host_answer_text: str | None = None,
    eta: str | int | float | None = None,
    target_change: str | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    get_start_time_ms: Callable[[int], int | None] | None = None,
    verified_caller: CallerIdentity | None = None,
    dispatch_fn: Callable[..., tuple[int, dict[str, Any]]] | None = None,
) -> dict[str, Any]:
    """Seal host answer and idempotently dispatch all reviewers for prepared round N.

    Concurrency & recovery guarantees:
    - Host answer is sealed & hashed BEFORE any reviewer dispatch begins.
    - Simultaneous `start` calls serialize on StateLock: the first reserves & claims
      all R attempts; the second returns the existing attempts without duplicating.
    - A crash after dispatching reviewer 1 and before reviewer 2 recovers cleanly by
      skipping already-launched attempts and dispatching only unlaunched 'reserved' ones.
    - An ambiguous launch (crashed mid-spawn without receipt) refuses auto-retry and
      transitions to 'recovery_required'.
    - Changing the roster between `create` and `start` never silently redirects a
      participant; requires explicit `target_change='keep_snapshot'|'accept_current'`.
    """
    raw_host_answer, host_src_path = _load_text_input(
        text=host_answer_text, file_path=host_answer_file, label="host-answer"
    )
    host_sha = sha256_text(raw_host_answer)
    env_map = os.environ if env is None else env
    start_fn = get_process_start_time_ms if get_start_time_ms is None else get_start_time_ms
    eff_dispatch = delegate_task if dispatch_fn is None else dispatch_fn

    if target_change is not None and target_change not in ("keep_snapshot", "accept_current"):
        raise RoundtableError(
            f"Unsupported --target-change {target_change!r}; expected 'keep_snapshot' or 'accept_current'",
            code="invalid_argument",
        )

    pre_state = store.load()
    pre_rt = (pre_state.get("roundtables") or {}).get(roundtable_id)
    if not isinstance(pre_rt, Mapping):
        raise RoundtableError(f"Roundtable not found: {roundtable_id}", code="roundtable_not_found")

    eff_round = int(round_number) if round_number is not None else int(pre_rt.get("current_round", 1))
    caller_ident = _resolve_roundtable_caller(
        action="roundtable_start",
        target=roundtable_id,
        content_digest=host_sha,
        resources={"roundtable_id": roundtable_id, "round": eff_round, "host_sha256": host_sha},
        state=pre_state,
        env=env_map,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    _authorize_roundtable_action(
        state=pre_state,
        rt=pre_rt,
        action="start",
        caller_ident=caller_ident,
        env_map=env_map,
    )

    # Check target roster drift BEFORE acquiring state lock for reservation
    cwd_path = Path(str(pre_rt.get("cwd") or os.getcwd())).expanduser().resolve()
    reviewer_ids = list((pre_rt.get("reviewers") or {}).keys())
    drift = _detect_target_drift(
        pre_rt.get("reviewers") or {},
        participant_ids=reviewer_ids,
        caller_ident=caller_ident,
        cwd_path=cwd_path,
        state=pre_state,
        store=store,
        config_dir=config_dir,
        env_map=env_map,
    )
    if drift and target_change is None:
        raise RoundtableError(
            "Stored reviewer target configuration differs from current roster/profile. "
            "Re-run with --target-change keep_snapshot (keep frozen target) or "
            "--target-change accept_current (update stored snapshot).",
            code="target_config_changed",
            details={"roundtable_id": roundtable_id, "changes": [
                {k: v for k, v in ch.items() if k != "resolved_plan"} for ch in drift
            ]},
        )

    launch_token = f"lch_{uuid.uuid4().hex[:12]}"
    my_pid = os.getpid()
    my_started_ms = start_fn(my_pid)

    def _op_seal_and_reserve(state: dict[str, Any]) -> dict[str, Any]:
        rt = (state.get("roundtables") or {}).get(roundtable_id)
        if not isinstance(rt, dict):
            raise RoundtableError(f"Roundtable not found: {roundtable_id}", code="roundtable_not_found")
        st_name = str(rt.get("status") or "")
        if st_name == "stopped":
            raise RoundtableError(f"Roundtable {roundtable_id} is stopped", code="roundtable_stopped")
        if st_name == "finished":
            raise RoundtableError(f"Roundtable {roundtable_id} is already finished", code="roundtable_finished")
        if st_name == "recovery_required":
            raise RoundtableError(
                f"Roundtable {roundtable_id} requires ambiguous-launch reconciliation before starting",
                code="recovery_required",
            )

        limits = rt.get("limits") or {}
        if eff_round > int(limits.get("max_rounds", DEFAULT_MAX_ROUNDS)):
            raise RoundtableError(
                f"Round {eff_round} exceeds max_rounds={limits.get('max_rounds')}",
                code="round_limit_reached",
            )

        rnd = _get_round_entry(rt, eff_round)
        if rnd is None:
            raise RoundtableError(
                f"Round {eff_round} has not been prepared (run 'hub roundtable prepare' first)",
                code="round_not_prepared",
            )

        # Apply accepted target snapshot updates if requested
        if drift and target_change == "accept_current":
            now_tc = utc_now_iso()
            for ch in drift:
                if ch.get("resolved_plan") is None:
                    raise RoundtableError(
                        f"Cannot accept invalid current target for {ch['participant_id']}: {ch.get('error')}",
                        code="target_config_invalid",
                    )
                pid_c = ch["participant_id"]
                rt["reviewers"][pid_c].update(ch["resolved_plan"])
                rt.setdefault("target_change_log", []).append(
                    {
                        "at": now_tc,
                        "participant_id": pid_c,
                        "action": "accept_current",
                        "fields": ch.get("fields"),
                    }
                )

        rt_dir = _rt_dir(store, roundtable_id)
        rdir = _round_dir(rt_dir, eff_round)
        ans_dir = rdir / "answers"
        ans_dir.mkdir(parents=True, exist_ok=True)
        now = utc_now_iso()

        # 1. Seal host answer BEFORE any reviewer reservation/dispatch
        host_pid = str((rt.get("host") or {}).get("participant_id") or "host")
        host_ans_rec = rnd.setdefault("host_answer", {})
        if host_ans_rec.get("sealed"):
            sealed_sha = str(host_ans_rec.get("sha256") or "")
            if sealed_sha and sealed_sha != host_sha:
                raise RoundtableError(
                    f"Host answer for round {eff_round} is already sealed (sha256={sealed_sha[:12]}). "
                    "Sealed answers are immutable; start a new round for substantive corrections.",
                    code="host_answer_already_sealed",
                    details={"sealed_sha256": sealed_sha, "submitted_sha256": host_sha},
                )
        else:
            packet, frozen_props, frozen_issues, frozen_exps = _load_frozen_packet_maps(rt_dir, eff_round)
            prev_rnd = _get_round_entry(rt, eff_round - 1) if eff_round >= 2 else None
            prev_h_votes: dict[str, Any] = {}
            if prev_rnd is not None:
                prev_h_resp, _ = _load_effective_response_for_round(rt, rt_dir, prev_rnd, host_pid)
                if isinstance(prev_h_resp, Mapping):
                    for pv in prev_h_resp.get("propositions") or []:
                        if isinstance(pv, Mapping) and pv.get("id"):
                            prev_h_votes[str(pv["id"])] = dict(pv)

            host_val = validate_structured_response(
                raw_text=raw_host_answer,
                participant_id=host_pid,
                round_number=eff_round,
                expected_packet_id=str(packet.get("packet_id") or f"packet-{eff_round}"),
                all_participants=list(rt.get("participants") or []),
                propositions=frozen_props,
                issues=frozen_issues,
                experiments=frozen_exps,
                previous_votes=prev_h_votes,
            )
            host_val["packet_sha256"] = packet.get("packet_sha256")
            host_val["answer_sha256"] = host_sha
            host_val["answer_chars"] = len(raw_host_answer)
            host_val["source_path"] = host_src_path
            host_val["sealed_at"] = now
            host_val["effective"] = bool(not host_val.get("malformed"))

            ans_file = ans_dir / f"{host_pid}.md"
            meta_file = ans_dir / f"{host_pid}.meta.json"
            _write_text_atomic(ans_file, raw_host_answer)
            atomic_write_json(meta_file, host_val)

            responses = _read_json_optional(rdir / "responses.json", {})
            responses[host_pid] = host_val
            atomic_write_json(rdir / "responses.json", responses)

            host_ans_rec["sealed"] = True
            host_ans_rec["sha256"] = host_sha
            host_ans_rec["sealed_at"] = now
            host_ans_rec["artifact_rel"] = f"rounds/{eff_round:03d}/answers/{host_pid}.md"
            host_ans_rec["source_path"] = host_src_path
            host_ans_rec["malformed_structured"] = bool(host_val.get("malformed"))
            host_ans_rec["eligible_for_agreement"] = bool(host_val.get("eligible_for_agreement"))
            _recompute_derived_ledgers_unlocked(rt_dir, rt)

        # 2. Check existing attempts for idempotency / crash recovery / ambiguity
        attempts_map = rnd.setdefault("attempts", {})
        tasks_map = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
        to_claim: list[dict[str, Any]] = []
        already_active_or_done: list[dict[str, Any]] = []
        ambiguous_found: list[dict[str, Any]] = []
        new_reservations_needed = 0

        for pid in rt["reviewers"]:
            att_list = attempts_map.setdefault(pid, [])
            if not att_list:
                new_reservations_needed += 1
                continue
            latest = att_list[-1]
            ast = str(latest.get("status") or "")
            if ast == "ambiguous":
                ambiguous_found.append({"participant_id": pid, "attempt_no": latest.get("attempt_no"), "error": latest.get("error")})
            elif ast == "launching":
                # Check if another live launcher owns it OR if that launcher crashed mid-spawn
                lpid = latest.get("launcher_pid")
                lstart = latest.get("launcher_started_at_ms")
                ltok = latest.get("launch_token")
                tid = latest.get("task_id")
                if tid and isinstance(tasks_map.get(tid), Mapping):
                    srec = tasks_map[tid].get("start_receipt")
                    if isinstance(srec, Mapping) and srec.get("status") == "unconfirmed":
                        latest["status"] = "ambiguous"
                        latest["error"] = "unconfirmed_start_receipt"
                        ambiguous_found.append({"participant_id": pid, "attempt_no": latest.get("attempt_no"), "error": "unconfirmed_start_receipt"})
                    else:
                        latest["status"] = "launched"
                        already_active_or_done.append({"participant_id": pid, **copy.deepcopy(latest)})
                elif _is_claimer_live(lpid, lstart, ltok):
                    already_active_or_done.append({"participant_id": pid, **copy.deepcopy(latest)})
                else:
                    latest["status"] = "ambiguous"
                    latest["error"] = "launcher_exited_before_receipt"
                    ambiguous_found.append({"participant_id": pid, "attempt_no": latest.get("attempt_no"), "error": "launcher_exited_before_receipt"})
            elif ast == "reserved":
                # If a live concurrent start already holds this reservation, do NOT duplicate it!
                if _is_claimer_live(
                    latest.get("claim_pid"),
                    latest.get("claim_started_at_ms"),
                    latest.get("claim_token"),
                ):
                    already_active_or_done.append({"participant_id": pid, **copy.deepcopy(latest)})
                else:
                    # Recoverable pre-spawn reservation after prior crash: claim it cleanly!
                    to_claim.append({"participant_id": pid, "attempt_no": int(latest["attempt_no"]), "existing_reserved": True})
            else:
                # launched / completed / failed / cancelled -> idempotent return (retries use explicit 'retry')
                already_active_or_done.append({"participant_id": pid, **copy.deepcopy(latest)})

        if ambiguous_found:
            rt["status"] = "recovery_required"
            rnd["status"] = "recovery_required"
            rt["revision"] = int(rt.get("revision", 0)) + 1
            rt["updated_at"] = now
            return {
                "ambiguous_found": ambiguous_found,
                "claimed": [],
                "deferred": [],
                "existing": already_active_or_done,
                "rt_snapshot": copy.deepcopy(rt),
            }

        # Enforce hard external attempt limit before creating new reservations
        used_attempts = int(rt.get("external_attempts_used", 0))
        max_attempts = int(limits.get("max_external_attempts", len(rt["reviewers"]) * DEFAULT_MAX_ROUNDS))
        if used_attempts + new_reservations_needed > max_attempts:
            raise RoundtableError(
                f"Starting round {eff_round} needs {new_reservations_needed} external attempt(s), "
                f"exceeding max_external_attempts={max_attempts} (used={used_attempts}).",
                code="attempt_limit_reached",
                details={
                    "external_attempts_used": used_attempts,
                    "needed": new_reservations_needed,
                    "max_external_attempts": max_attempts,
                },
            )

        # Enforce max_concurrent_reviewers cap
        max_conc = int(limits.get("max_concurrent_reviewers", len(rt["reviewers"])))
        currently_active_count = sum(
            1
            for a in already_active_or_done
            if str(a.get("status") or "") in ("reserved", "launching", "launched")
        )

        # Create fresh attempt reservations for participants with no attempts yet in this round
        for pid in rt["reviewers"]:
            att_list = attempts_map.setdefault(pid, [])
            if not att_list:
                att_no = 1
                att_key = f"{roundtable_id}:{eff_round}:{pid}:{att_no}"
                att_obj = {
                    "attempt_no": att_no,
                    "attempt_key": att_key,
                    "reservation_id": f"res_{uuid.uuid4().hex[:10]}",
                    "status": "reserved",
                    "task_id": None,
                    "work_id": None,
                    "reserved_at": now,
                    "launched_at": None,
                    "completed_at": None,
                    "claim_pid": None,
                    "claim_started_at_ms": None,
                    "claim_token": None,
                    "launcher_pid": None,
                    "launcher_started_at_ms": None,
                    "launch_token": None,
                    "accepted_for_voting": False,
                    "detached": False,
                    "result_sha256": None,
                    "malformed_structured": False,
                    "partial_permission_denied": False,
                    "error": None,
                }
                att_list.append(att_obj)
                rt["external_attempts_used"] = int(rt.get("external_attempts_used", 0)) + 1
                to_claim.append({"participant_id": pid, "attempt_no": att_no, "existing_reserved": False})

        # Claim up to available concurrency slots while keeping status='reserved' until each spawn starts
        claimed_for_spawn: list[dict[str, Any]] = []
        deferred_reserved: list[str] = []
        slots_left = max(0, max_conc - currently_active_count)
        for item in to_claim:
            pid = item["participant_id"]
            att_no = item["attempt_no"]
            att_obj = attempts_map[pid][att_no - 1]
            if slots_left > 0:
                att_obj["claim_pid"] = my_pid
                att_obj["claim_started_at_ms"] = my_started_ms
                att_obj["claim_token"] = launch_token
                claimed_for_spawn.append(
                    {
                        "participant_id": pid,
                        "attempt_no": att_no,
                        "attempt_key": att_obj["attempt_key"],
                        "reviewer_cfg": copy.deepcopy(rt["reviewers"][pid]),
                    }
                )
                slots_left -= 1
            else:
                deferred_reserved.append(pid)

        if claimed_for_spawn:
            rt["status"] = "dispatching"
            rnd["status"] = "dispatching"
            if not rnd.get("started_at"):
                rnd["started_at"] = now
        rt["revision"] = int(rt.get("revision", 0)) + 1
        rt["updated_at"] = now

        return {
            "ambiguous_found": [],
            "claimed": claimed_for_spawn,
            "deferred": deferred_reserved,
            "existing": already_active_or_done,
            "rt_snapshot": copy.deepcopy(rt),
        }

    with _ACTIVE_LAUNCH_TOKENS_LOCK:
        _ACTIVE_LAUNCH_TOKENS.add(launch_token)
    try:
        plan_res = store.mutate(_op_seal_and_reserve)
        if plan_res.get("ambiguous_found"):
            raise RoundtableError(
                "One or more reviewer attempts have an ambiguous launch state; reconcile before spending again.",
                code="ambiguous_launch",
                details={
                    "roundtable_id": roundtable_id,
                    "round": eff_round,
                    "ambiguous": plan_res["ambiguous_found"],
                },
            )
        claimed = plan_res["claimed"]
        rt_snap = plan_res["rt_snapshot"]

        if not claimed:
            snap_rnd = _get_round_entry(rt_snap, eff_round) or {}
            return {
                "ok": True,
                "already_started": True,
                "roundtable_id": roundtable_id,
                "round": eff_round,
                "host_answer_sha256": (snap_rnd.get("host_answer") or {}).get("sha256"),
                "dispatched": [],
                "existing_attempts": plan_res["existing"],
                "deferred_participants": plan_res["deferred"],
                "status": rt_snap["status"],
            }

        # Load frozen round packet (Round 1 NEVER contains host answer or any peer answer!)
        rt_dir = _rt_dir(store, roundtable_id)
        rdir = _round_dir(rt_dir, eff_round)
        packet = json.loads((rdir / "packet.json").read_text(encoding="utf-8-sig"))
        all_participants = list(rt_snap["participants"])
        rt_title = str(rt_snap["title"])
        rt_card = rt_snap.get("card_id")

        dispatched_results: list[dict[str, Any]] = []
        launch_errors: list[dict[str, Any]] = []

        for item in claimed:
            pid = item["participant_id"]
            att_no = item["attempt_no"]
            rcfg = item["reviewer_cfg"]
            snap = copy.deepcopy(rcfg["target_snapshot"])
            brief_text = render_participant_brief(
                roundtable_id=roundtable_id,
                title=rt_title,
                round_number=eff_round,
                packet=packet,
                participant_id=pid,
                all_participants=all_participants,
                is_host=False,
            )

            # Transition ONLY this participant from 'reserved' -> 'launching' immediately before spawn
            def _mark_launching(state: dict[str, Any]) -> tuple[bool, None]:
                rt_l = (state.get("roundtables") or {}).get(roundtable_id)
                if not isinstance(rt_l, dict):
                    return False, None
                rnd_l = _get_round_entry(rt_l, eff_round)
                if rnd_l is None:
                    return False, None
                att_l = (rnd_l.get("attempts") or {}).get(pid, [])[att_no - 1]
                now_l = utc_now_iso()
                changed = (
                    att_l.get("status") != "launching"
                    or "launcher_pid" not in att_l
                    or att_l.get("launcher_pid") != my_pid
                    or "launcher_started_at_ms" not in att_l
                    or att_l.get("launcher_started_at_ms") != my_started_ms
                    or "launch_token" not in att_l
                    or att_l.get("launch_token") != launch_token
                    or rt_l.get("updated_at") != now_l
                )
                att_l["status"] = "launching"
                att_l["launcher_pid"] = my_pid
                att_l["launcher_started_at_ms"] = my_started_ms
                att_l["launch_token"] = launch_token
                rt_l["updated_at"] = now_l
                return changed, None

            store.mutate_explicit(_mark_launching)

            # Dispatch strictly as role="reviewer" with fresh session (resume/fork/thread=None)
            rc, dres = eff_dispatch(
                store,
                to=str(rcfg["to"]),
                model=snap.get("resolvedModel"),
                brief_text=brief_text,
                role="reviewer",
                cwd=cwd_path,
                card_id=rt_card,
                resume_sid=None,
                fork_sid=None,
                thread_of=None,
                title=f"[RT {roundtable_id} R{eff_round}] {pid}: {rt_title}",
                eta=eta,
                requested_by="user" if caller_ident.caller == "human" else "model",
                target_snapshot_override=snap,
                config_dir=config_dir,
                env=env_map,
                get_ancestors=get_ancestors,
                get_start_time_ms=start_fn,
                proc_map=proc_map,
                cmdline_fn=cmdline_fn,
                ui_verify_fn=ui_verify_fn,
                _verified_caller=caller_ident,
            )

            now_post = utc_now_iso()

            def _record_dispatch_outcome(state: dict[str, Any]) -> tuple[bool, None]:
                rt_m = (state.get("roundtables") or {}).get(roundtable_id)
                if not isinstance(rt_m, dict):
                    return False, None
                rnd_m = _get_round_entry(rt_m, eff_round)
                if rnd_m is None:
                    return False, None
                att_list_m = (rnd_m.get("attempts") or {}).get(pid)
                if not isinstance(att_list_m, list) or len(att_list_m) < att_no:
                    return False, None
                att_m = att_list_m[att_no - 1]
                if rc == 0 and dres.get("ok"):
                    att_m["status"] = "launched"
                    att_m["task_id"] = dres.get("task_id")
                    att_m["work_id"] = dres.get("work_id")
                    att_m["launched_at"] = now_post
                    att_m["result_path"] = dres.get("result_path")
                    att_m["brief_path"] = dres.get("brief_path")
                    # Tag native task & work with roundtable provenance metadata
                    tid_m = dres.get("task_id")
                    wid_m = dres.get("work_id")
                    if tid_m and isinstance(state.get("tasks", {}).get(tid_m), dict):
                        state["tasks"][tid_m]["roundtable_id"] = roundtable_id
                        state["tasks"][tid_m]["roundtable_round"] = eff_round
                        state["tasks"][tid_m]["roundtable_participant"] = pid
                        state["tasks"][tid_m]["roundtable_attempt"] = att_no
                    if wid_m and isinstance(state.get("works", {}).get(wid_m), dict):
                        state["works"][wid_m]["roundtable_id"] = roundtable_id
                        state["works"][wid_m]["roundtable_round"] = eff_round
                        state["works"][wid_m]["roundtable_participant"] = pid
                else:
                    att_m["status"] = "failed"
                    att_m["task_id"] = dres.get("task_id")
                    att_m["work_id"] = dres.get("work_id")
                    att_m["completed_at"] = now_post
                    att_m["error"] = dres.get("error") or dres.get("message") or f"dispatch_rc_{rc}"
                rt_m["revision"] = int(rt_m.get("revision", 0)) + 1
                rt_m["updated_at"] = now_post
                return True, None

            store.mutate_explicit(_record_dispatch_outcome)

            if rc == 0 and dres.get("ok"):
                dispatched_results.append(
                    {
                        "participant_id": pid,
                        "attempt_no": att_no,
                        "attempt_key": item["attempt_key"],
                        "task_id": dres.get("task_id"),
                        "work_id": dres.get("work_id"),
                        "result_path": dres.get("result_path"),
                        "brief_path": dres.get("brief_path"),
                        "cli": snap.get("cli"),
                        "model": snap.get("resolvedModel"),
                    }
                )
            else:
                launch_errors.append(
                    {
                        "participant_id": pid,
                        "attempt_no": att_no,
                        "rc": rc,
                        "error": dres.get("error"),
                        "message": dres.get("message"),
                    }
                )

        def _finalize_start_status(state: dict[str, Any]) -> tuple[bool, str]:
            rt_m = (state.get("roundtables") or {}).get(roundtable_id)
            if not isinstance(rt_m, dict):
                return False, "unknown"
            rnd_m = _get_round_entry(rt_m, eff_round)
            prev_rt_st = rt_m.get("status")
            prev_rnd_st = rnd_m.get("status") if rnd_m is not None else None
            prev_upd = rt_m.get("updated_at")
            if str(prev_rt_st or "") not in TERMINAL_ROUNDTABLE_STATUSES:
                if dispatched_results:
                    rt_m["status"] = "collecting"
                    if rnd_m is not None:
                        rnd_m["status"] = "collecting"
                elif launch_errors:
                    rt_m["status"] = "attention_required"
                    if rnd_m is not None:
                        rnd_m["status"] = "incomplete"
            now_f = utc_now_iso()
            rt_m["updated_at"] = now_f
            changed = (
                rt_m.get("status") != prev_rt_st
                or (rnd_m is not None and rnd_m.get("status") != prev_rnd_st)
                or now_f != prev_upd
            )
            return changed, str(rt_m["status"])

        final_status = store.mutate_explicit(_finalize_start_status)
        return {
            "ok": len(launch_errors) == 0,
            "already_started": False,
            "roundtable_id": roundtable_id,
            "round": eff_round,
            "host_answer_sha256": host_sha,
            "dispatched": dispatched_results,
            "existing_attempts": plan_res["existing"],
            "deferred_participants": plan_res["deferred"],
            "launch_errors": launch_errors,
            "status": final_status,
        }
    finally:
        with _ACTIVE_LAUNCH_TOKENS_LOCK:
            _ACTIVE_LAUNCH_TOKENS.discard(launch_token)


def _roundtable_file_sig(path: Path) -> tuple[int, int, int, int, int] | None:
    """Return (dev, ino, mtime_ns, ctime_ns, size) for change detection, including same-tick atomic replace."""
    try:
        st = path.stat()
        return (
            int(st.st_dev),
            int(st.st_ino),
            int(st.st_mtime_ns),
            int(st.st_ctime_ns),
            int(st.st_size),
        )
    except OSError:
        return None


def _roundtable_watched_files_sig(
    paths: Sequence[Path],
) -> tuple[tuple[str, tuple[int, int, int, int, int] | None], ...]:
    return tuple((str(p), _roundtable_file_sig(p)) for p in paths)


def _inspect_round_sync_readonly(
    store: StateStore,
    state: Mapping[str, Any],
    rt_id: str,
    round_number: int,
    *,
    now_dt: datetime,
) -> dict[str, Any]:
    """Read-only mirror of _sync_round_attempts_unlocked to avoid unnecessary write locks while waiting.

    Computes the exact sync summary, whether _sync_round_attempts_unlocked would mutate state or
    seal artifacts, the earliest pending reviewer deadline, watched artifact paths, and active
    reviewer tasks/launchers that need liveness tracking.
    """
    rts = state.get("roundtables") or {}
    rt = rts.get(rt_id)
    if not isinstance(rt, Mapping):
        raise RoundtableError(f"Roundtable not found: {rt_id}", code="roundtable_not_found")
    rnd = _get_round_entry(rt, round_number)
    if rnd is None:
        raise RoundtableError(
            f"Round {round_number} not found in roundtable {rt_id}",
            code="round_not_found",
        )

    rt_dir = _rt_dir(store, rt_id)
    rdir = _round_dir(rt_dir, round_number)
    tasks_map = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
    reviewer_ids = list((rt.get("reviewers") or {}).keys())

    attention: list[dict[str, Any]] = []
    overdue: list[dict[str, Any]] = []
    ambiguous: list[dict[str, Any]] = []
    pending: list[str] = []
    failed: list[dict[str, Any]] = []
    completed: list[str] = []
    needs_mutation = ("attempts" not in rnd) or ("accepted_attempt" not in rnd)

    watched_paths: list[Path] = [rdir / "packet.json", rdir / "responses.json"]
    watched_seen: set[str] = {str(p) for p in watched_paths}
    active_tasks: list[Mapping[str, Any]] = []
    launching_claimers: list[tuple[Any, Any, Any]] = []
    earliest_deadline_dt: datetime | None = None

    def _watch_path(raw: Any) -> None:
        if isinstance(raw, str) and raw.strip():
            p = Path(raw.strip())
            key = str(p)
            if key not in watched_seen:
                watched_seen.add(key)
                watched_paths.append(p)

    attempts_map = rnd.get("attempts") if isinstance(rnd.get("attempts"), Mapping) else {}

    for pid in reviewer_ids:
        att_list = attempts_map.get(pid)
        if not isinstance(att_list, list) or not att_list:
            pending.append(pid)
            continue

        non_detached = [
            a
            for a in att_list
            if not a.get("detached")
            and not a.get("superseded")
            and str(a.get("status") or "") not in ("detached", "superseded", "superseded_completed")
        ]
        if not non_detached:
            failed.append({"participant_id": pid, "reason": "detached"})
            continue
        latest_att = non_detached[-1]
        latest_no = int(latest_att.get("attempt_no", 1))

        for att in att_list:
            if att.get("detached") or str(att.get("status") or "") == "detached":
                continue
            att_no = int(att.get("attempt_no", 1))
            att_status = str(att.get("status") or "")
            tid = att.get("task_id")
            is_latest = att_no == latest_no and not att.get("superseded")
            _watch_path(att.get("result_path"))

            trec = tasks_map.get(tid) if (tid and isinstance(tasks_map.get(tid), Mapping)) else None
            if trec is not None:
                _watch_path(trec.get("result_path"))

            if att_status == "launching":
                lpid = att.get("launcher_pid")
                lstart = att.get("launcher_started_at_ms")
                ltok = att.get("launch_token")
                if trec is not None:
                    srec = trec.get("start_receipt")
                    if (
                        (isinstance(srec, Mapping) and srec.get("status") == "launched")
                        or trec.get("wrapper_pid")
                        or str(trec.get("status") or "")
                        in ("running", "completed", "failed", "waiting_approval", "waiting_user")
                    ):
                        att_status = "launched"
                        needs_mutation = True
                    elif isinstance(srec, Mapping) and srec.get("status") == "unconfirmed":
                        att_status = "ambiguous"
                        needs_mutation = True
                else:
                    launching_claimers.append((lpid, lstart, ltok))
                    if not _is_claimer_live(lpid, lstart, ltok):
                        att_status = "ambiguous"
                        needs_mutation = True

            if att_status == "ambiguous":
                if is_latest:
                    ambiguous.append({"participant_id": pid, "attempt_no": att_no, "error": att.get("error")})
                continue

            if trec is None:
                if is_latest and att_status in ("reserved", "launching"):
                    pending.append(pid)
                elif is_latest and att_status in ("failed", "cancelled"):
                    failed.append({"participant_id": pid, "attempt_no": att_no, "status": att_status, "error": att.get("error")})
                continue

            t_status = str(trec.get("status") or "")
            t_sub = str(trec.get("sub_state") or "")
            srec = trec.get("start_receipt")
            if (
                t_status in ("queued", "running", "waiting_approval", "cancelling", "stop_unconfirmed")
                or (isinstance(srec, Mapping) and srec.get("status") == "pending")
            ):
                active_tasks.append(trec)

            if isinstance(srec, Mapping) and srec.get("status") == "unconfirmed":
                needs_mutation = True
                if is_latest:
                    ambiguous.append({"participant_id": pid, "attempt_no": att_no, "task_id": tid, "error": "unconfirmed_start_receipt"})
                continue

            if t_status in ("waiting_approval", "waiting_user") or (
                t_status in ("running", "queued") and t_sub in ("waiting_approval", "waiting_user")
            ):
                if is_latest:
                    attention.append(
                        {
                            "participant_id": pid,
                            "attempt_no": att_no,
                            "task_id": tid,
                            "work_id": att.get("work_id"),
                            "status": t_status,
                            "sub_state": t_sub or None,
                        }
                    )
                continue

            if t_status == "completed":
                if not is_latest:
                    if att.get("status") != "superseded_completed" or not att.get("superseded"):
                        needs_mutation = True
                    continue
                if att.get("status") == "completed" and att.get("accepted_for_voting"):
                    completed.append(pid)
                    continue
                needs_mutation = True
                completed.append(pid)
                continue

            if t_status in ("failed", "cancelled", "taken_over"):
                if att.get("status") != t_status:
                    needs_mutation = True
                if is_latest:
                    failed.append(
                        {
                            "participant_id": pid,
                            "attempt_no": att_no,
                            "task_id": tid,
                            "work_id": att.get("work_id"),
                            "status": t_status,
                            "error": trec.get("error_reason") or t_status,
                        }
                    )
                continue

            if is_latest:
                dl_dt = _parse_iso_utc(trec.get("deadline_at"))
                if dl_dt is not None:
                    if earliest_deadline_dt is None or dl_dt < earliest_deadline_dt:
                        earliest_deadline_dt = dl_dt
                    if now_dt >= dl_dt:
                        overdue.append(
                            {
                                "participant_id": pid,
                                "attempt_no": att_no,
                                "task_id": tid,
                                "work_id": att.get("work_id"),
                                "deadline_at": trec.get("deadline_at"),
                                "overdue_seconds": round((now_dt - dl_dt).total_seconds(), 2),
                            }
                        )
                pending.append(pid)

    rt_status = rt.get("status")
    rnd_status = rnd.get("status")
    if str(rt_status or "") not in TERMINAL_ROUNDTABLE_STATUSES:
        if ambiguous:
            if rt_status != "recovery_required" or rnd_status != "recovery_required":
                needs_mutation = True
        elif attention:
            if rt_status != "attention_required":
                needs_mutation = True
        elif not pending:
            if not failed and len(completed) == len(reviewer_ids):
                if rnd_status != "round_complete" or rt_status != "round_complete":
                    needs_mutation = True
            elif failed:
                if rnd_status != "incomplete" or rt_status != "attention_required":
                    needs_mutation = True
        elif (rnd.get("host_answer") or {}).get("sealed"):
            if rt_status != "collecting" or rnd_status != "collecting":
                needs_mutation = True

    sync_res = {
        "round": round_number,
        "completed": completed,
        "pending": pending,
        "failed": failed,
        "attention": attention,
        "overdue": overdue,
        "ambiguous": ambiguous,
        "round_status": rnd_status,
        "roundtable_status": rt_status,
        "mutated": False,
    }
    return {
        "sync_res": sync_res,
        "needs_mutation": needs_mutation,
        "earliest_deadline_dt": earliest_deadline_dt,
        "watched_paths": tuple(watched_paths),
        "active_tasks": tuple(active_tasks),
        "launching_claimers": tuple(launching_claimers),
    }


def _round_has_dead_or_stale_activity(
    active_tasks: Sequence[Mapping[str, Any]],
    launching_claimers: Sequence[tuple[Any, Any, Any]],
    *,
    now_dt: datetime,
    get_start_time_ms: Callable[[int], Any] | None = None,
    liveness_fn: Callable[[int, int | None], tuple[str, int | None]] | None = None,
) -> tuple[bool, bool]:
    """Return (has_stale_task, has_dead_launcher) for this round's active attempts without disk I/O."""
    has_stale_task = False
    for trec in active_tasks:
        if _is_stale_task_record(trec, get_start_time_ms, liveness_fn=liveness_fn) or _is_unconfirmed_pending_receipt(
            trec, get_start_time_ms, liveness_fn=liveness_fn, now_dt=now_dt
        ):
            has_stale_task = True
            break
    has_dead_launcher = False
    for lpid, lstart, ltok in launching_claimers:
        if not _is_claimer_live(lpid, lstart, ltok):
            has_dead_launcher = True
            break
    return has_stale_task, has_dead_launcher


def wait_roundtable_round(
    store: StateStore,
    *,
    roundtable_id: str,
    round_number: int | None = None,
    timeout: float | None = 600.0,
    poll_interval: float = 0.25,
    now_fn: Callable[[], datetime] | None = None,
    get_start_time_ms: Callable[[int], Any] | None = None,
    liveness_fn: Callable[[int, int | None], tuple[str, int | None]] | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> tuple[int, dict[str, Any]]:
    """Wait for all active reviewer attempts in round N; return early on attention, failure, ambiguity, or overdue."""
    step = max(0.05, float(poll_interval))
    deadline_mono = (time.monotonic() + float(timeout)) if timeout is not None else None

    state0_sig = _roundtable_file_sig(store.state_path)
    state0 = store.load()
    rt0 = (state0.get("roundtables") or {}).get(roundtable_id)
    if not isinstance(rt0, Mapping):
        raise RoundtableError(f"Roundtable not found: {roundtable_id}", code="roundtable_not_found")
    env_map = os.environ if env is None else env
    caller_ident = _resolve_roundtable_caller(
        action="roundtable_wait",
        target=roundtable_id,
        resources={"roundtable_id": roundtable_id},
        state=state0,
        env=env_map,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    authorize_roundtable_disclosure(
        state=state0,
        rt=rt0,
        action="roundtable_wait",
        caller_ident=caller_ident,
        env_map=env_map,
    )
    eff_round = int(round_number) if round_number is not None else int(rt0.get("current_round", 1))

    # Full-state reconcile follows tasks.py cadence (5s on real OS, per-poll when liveness mocks are injected).
    # Active round reviewers and launching claimers are checked directly in memory with zero disk I/O.
    reconcile_cadence = (
        step
        if (liveness_fn is not None or get_start_time_ms is not None)
        else max(5.0, step)
    )
    cached_state: dict[str, Any] | None = None
    last_state_sig: tuple[int, int, int, int, int] | None = None
    last_watched_sig: tuple[tuple[str, tuple[int, int, int, int, int] | None], ...] | None = None
    watched_paths: tuple[Path, ...] = ()
    active_tasks: tuple[Mapping[str, Any], ...] = ()
    launching_claimers: tuple[tuple[Any, Any, Any], ...] = ()
    earliest_deadline_dt: datetime | None = None
    cached_sync_res: dict[str, Any] | None = None
    last_reconcile_mono = -1e9
    initial_preloaded: dict[str, Any] | None = state0

    def _reload_state() -> tuple[dict[str, Any], tuple[int, int, int, int, int] | None]:
        sig_before = _roundtable_file_sig(store.state_path)
        return store.load(), sig_before

    while True:
        now_mono = time.monotonic()
        now_dt = _resolve_now_utc(now_fn)
        cur_state_sig = _roundtable_file_sig(store.state_path)
        cur_watched_sig = (
            _roundtable_watched_files_sig(watched_paths)
            if cached_state is not None
            else None
        )
        state_changed = (
            cached_state is None
            or cur_state_sig != last_state_sig
            or (cur_state_sig is not None and cur_state_sig[1] == 0)
        )
        watched_changed = (
            cached_state is not None
            and cur_watched_sig != last_watched_sig
        )
        deadline_due = (
            earliest_deadline_dt is not None and now_dt >= earliest_deadline_dt
        )

        has_stale_round_task = False
        has_dead_launcher = False
        if cached_state is not None and not state_changed and (active_tasks or launching_claimers):
            has_stale_round_task, has_dead_launcher = _round_has_dead_or_stale_activity(
                active_tasks,
                launching_claimers,
                now_dt=now_dt,
                get_start_time_ms=get_start_time_ms,
                liveness_fn=liveness_fn,
            )

        need_full_reconcile = (
            cached_state is None
            or watched_changed
            or has_stale_round_task
            or deadline_due
            or (now_mono - last_reconcile_mono) >= reconcile_cadence
        )

        did_reconcile_write = False
        if need_full_reconcile:
            if initial_preloaded is not None and cur_state_sig == state0_sig:
                pre_st: dict[str, Any] | None = initial_preloaded
                sig_for_pre = state0_sig
            elif not state_changed and cached_state is not None:
                pre_st = cached_state
                sig_for_pre = last_state_sig
            else:
                pre_st, sig_for_pre = _reload_state()
            initial_preloaded = None
            rec_out = reconcile_tasks(
                store,
                get_start_time_ms=get_start_time_ms,
                liveness_fn=liveness_fn,
                return_state=True,
                preloaded_state=pre_st,
            )
            last_reconcile_mono = time.monotonic()
            if rec_out.get("count") or rec_out["state"] is not pre_st:
                did_reconcile_write = True
                cached_state, last_state_sig = _reload_state()
            else:
                cached_state = rec_out["state"]
                last_state_sig = sig_for_pre
        elif state_changed:
            initial_preloaded = None
            cached_state, last_state_sig = _reload_state()

        assert cached_state is not None

        need_eval = (
            cached_sync_res is None
            or state_changed
            or watched_changed
            or did_reconcile_write
            or has_dead_launcher
            or deadline_due
        )
        if need_eval:
            insp = _inspect_round_sync_readonly(
                store, cached_state, roundtable_id, eff_round, now_dt=now_dt
            )
            watched_paths = insp["watched_paths"]
            active_tasks = insp["active_tasks"]
            launching_claimers = insp["launching_claimers"]
            earliest_deadline_dt = insp["earliest_deadline_dt"]
            last_watched_sig = _roundtable_watched_files_sig(watched_paths)

            enter_tx = bool(
                insp["needs_mutation"]
                or insp["sync_res"]["overdue"]
                or watched_changed
                or deadline_due
                or has_dead_launcher
            )
            if enter_tx:
                sync_res = store.mutate(
                    lambda st: _sync_round_attempts_unlocked(
                        store, st, roundtable_id, eff_round, now_dt=now_dt
                    )
                )
                cached_sync_res = sync_res
                if sync_res.get("mutated") or watched_changed:
                    # Refresh snapshot/signatures so subsequent polls stay aligned if we keep waiting
                    if (
                        not sync_res["ambiguous"]
                        and not sync_res["attention"]
                        and not sync_res["overdue"]
                        and sync_res["pending"]
                    ):
                        cached_state, last_state_sig = _reload_state()
                        insp2 = _inspect_round_sync_readonly(
                            store, cached_state, roundtable_id, eff_round, now_dt=now_dt
                        )
                        if insp2["watched_paths"] != watched_paths:
                            watched_paths = insp2["watched_paths"]
                            last_watched_sig = _roundtable_watched_files_sig(watched_paths)
                        active_tasks = insp2["active_tasks"]
                        launching_claimers = insp2["launching_claimers"]
                        earliest_deadline_dt = insp2["earliest_deadline_dt"]
            else:
                sync_res = insp["sync_res"]
                cached_sync_res = sync_res
        else:
            sync_res = cached_sync_res

        if sync_res["ambiguous"]:
            return (
                2,
                {
                    "ok": False,
                    "roundtable_id": roundtable_id,
                    "round": eff_round,
                    "status": "recovery_required",
                    "early_wake": True,
                    "timed_out": False,
                    **sync_res,
                },
            )
        if sync_res["attention"]:
            return (
                0,
                {
                    "ok": True,
                    "roundtable_id": roundtable_id,
                    "round": eff_round,
                    "status": "attention_required",
                    "early_wake": True,
                    "timed_out": False,
                    **sync_res,
                },
            )
        if sync_res["overdue"]:
            return (
                124,
                {
                    "ok": False,
                    "roundtable_id": roundtable_id,
                    "round": eff_round,
                    "status": "overdue",
                    "early_wake": True,
                    "timed_out": False,
                    "overdue_note": "Deadline exceeded; overdue status is NOT interpreted as a vote.",
                    **sync_res,
                },
            )
        if not sync_res["pending"]:
            ok_all = not sync_res["failed"]
            return (
                0 if ok_all else 1,
                {
                    "ok": ok_all,
                    "roundtable_id": roundtable_id,
                    "round": eff_round,
                    "status": sync_res["round_status"],
                    "early_wake": False,
                    "timed_out": False,
                    **sync_res,
                },
            )

        if deadline_mono is not None and time.monotonic() >= deadline_mono:
            return (
                124,
                {
                    "ok": False,
                    "roundtable_id": roundtable_id,
                    "round": eff_round,
                    "status": "timeout",
                    "early_wake": False,
                    "timed_out": True,
                    **sync_res,
                },
            )

        sleep_for = step
        if deadline_mono is not None:
            sleep_for = min(sleep_for, max(0.01, deadline_mono - time.monotonic()))
        if earliest_deadline_dt is not None and now_fn is None:
            rem_dl = (earliest_deadline_dt - datetime.now(timezone.utc)).total_seconds()
            if rem_dl <= 0.0:
                continue
            sleep_for = min(sleep_for, max(0.01, rem_dl))
        time.sleep(sleep_for)


def read_roundtable_round(
    store: StateStore,
    *,
    roundtable_id: str,
    round_number: int | None = None,
    participant_id: str | None = None,
    now_fn: Callable[[], datetime] | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> dict[str, Any]:
    """Sync completed artifacts and return complete verbatim answers + parsed structures for round N."""
    state0 = store.load()
    rt0 = (state0.get("roundtables") or {}).get(roundtable_id)
    if not isinstance(rt0, Mapping):
        raise RoundtableError(f"Roundtable not found: {roundtable_id}", code="roundtable_not_found")
    env_map = os.environ if env is None else env
    caller_ident = _resolve_roundtable_caller(
        action="roundtable_read",
        target=roundtable_id,
        resources={"roundtable_id": roundtable_id},
        state=state0,
        env=env_map,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    authorize_roundtable_disclosure(
        state=state0,
        rt=rt0,
        action="roundtable_read",
        caller_ident=caller_ident,
        env_map=env_map,
    )
    eff_round = int(round_number) if round_number is not None else int(rt0.get("current_round", 1))

    now_dt = _resolve_now_utc(now_fn)
    sync_res = store.mutate(
        lambda st: _sync_round_attempts_unlocked(
            store, st, roundtable_id, eff_round, now_dt=now_dt
        )
    )

    state = store.load()
    rt = state["roundtables"][roundtable_id]
    rnd = _get_round_entry(rt, eff_round)
    assert rnd is not None

    rt_dir = _rt_dir(store, roundtable_id)
    rdir = _round_dir(rt_dir, eff_round)
    ans_dir = rdir / "answers"
    responses = _read_json_optional(rdir / "responses.json", {})
    participants = list(rt.get("participants") or [])

    if participant_id:
        if participant_id not in participants:
            raise RoundtableError(f"Unknown participant {participant_id!r}", code="unknown_participant")
        target_pids = [participant_id]
    else:
        target_pids = participants

    answers: dict[str, dict[str, Any]] = {}
    for pid in target_pids:
        ans_file = ans_dir / f"{pid}.md"
        if ans_file.is_file():
            raw_text = ans_file.read_text(encoding="utf-8-sig", errors="replace")
            parsed = responses.get(pid) if isinstance(responses, Mapping) else None
            answers[pid] = {
                "participant_id": pid,
                "sealed": True,
                "text": raw_text,
                "chars": len(raw_text),
                "sha256": sha256_text(raw_text),
                "structured": parsed,
                "malformed": bool(parsed.get("malformed")) if isinstance(parsed, Mapping) else False,
                "partial_permission_denied": (
                    bool(parsed.get("partial_permission_denied")) if isinstance(parsed, Mapping) else False
                ),
            }
        else:
            answers[pid] = {
                "participant_id": pid,
                "sealed": False,
                "text": None,
                "chars": 0,
                "sha256": None,
                "structured": None,
            }

    return {
        "ok": True,
        "roundtable_id": roundtable_id,
        "round": eff_round,
        "packet_id": rnd.get("packet_id"),
        "round_status": rnd.get("status"),
        "sync": sync_res,
        "answers": answers,
        "propositions": _read_json_optional(rt_dir / "propositions.json", {}),
        "issues": _read_json_optional(rt_dir / "issues.json", {}),
    }


def list_or_update_roundtable_issues(
    store: StateStore,
    *,
    roundtable_id: str,
    status_filter: str | None = None,
    merge_duplicate: str | None = None,
    merge_into: str | None = None,
    resolve_issue_id: str | None = None,
    resolve_by: str | None = None,
    resolve_reason: str = "",
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> dict[str, Any]:
    """List merged issue ledger, optionally link duplicate issues, or allow host to mark its own issues resolved.

    Proxy issue resolution via --by is strictly forbidden: only the originator may resolve or withdraw
    an objection (reviewers via their own accepted structured response; host for its own issues only).
    All issue mutations execute inside the StateStore transaction and bump `revision`.
    """
    state = store.load()
    rt = (state.get("roundtables") or {}).get(roundtable_id)
    if not isinstance(rt, Mapping):
        raise RoundtableError(f"Roundtable not found: {roundtable_id}", code="roundtable_not_found")
    rt_dir = _rt_dir(store, roundtable_id)
    issues_path = rt_dir / "issues.json"
    env_map = os.environ if env is None else env

    caller_ident = _resolve_roundtable_caller(
        action="roundtable_issues",
        target=roundtable_id,
        resources={"roundtable_id": roundtable_id},
        state=state,
        env=env_map,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    authorize_roundtable_disclosure(
        state=state,
        rt=rt,
        action="roundtable_issues",
        caller_ident=caller_ident,
        env_map=env_map,
    )

    if resolve_issue_id:
        _authorize_roundtable_action(
            state=state, rt=rt, action="issues_mutate", caller_ident=caller_ident, env_map=env_map
        )

        def _op_resolve_issue(st: dict[str, Any]) -> None:
            rt_m = (st.get("roundtables") or {}).get(roundtable_id)
            if not isinstance(rt_m, dict):
                raise RoundtableError(f"Roundtable not found: {roundtable_id}", code="roundtable_not_found")
            host_pid = str((rt_m.get("host") or {}).get("participant_id") or "host")
            if isinstance(resolve_by, str) and resolve_by.strip() and resolve_by.strip() != host_pid:
                raise RoundtableError(
                    f"Proxy issue resolution via --by {resolve_by.strip()!r} is forbidden: "
                    f"the host ({host_pid!r}) may mark only its own issues resolved; "
                    "reviewer objections can be resolved or withdrawn only through that reviewer's own structured response.",
                    code="proxy_resolution_forbidden",
                    details={"issue_id": resolve_issue_id, "requested_by": resolve_by.strip(), "host": host_pid},
                )
            events = _load_ledger_events(rt_dir)
            derived = _recompute_derived_ledgers_unlocked(rt_dir, rt_m, events=events)
            issues_m = derived["issues"]
            iss = issues_m.get(resolve_issue_id)
            if not isinstance(iss, dict):
                raise RoundtableError(f"Issue not found: {resolve_issue_id}", code="issue_not_found")
            if host_pid != iss.get("originator"):
                raise RoundtableError(
                    f"Cannot mark issue {resolve_issue_id} resolved as {host_pid!r}: "
                    f"only originator {iss.get('originator')!r} may resolve their own objection.",
                    code="cannot_resolve_peer_objection",
                    details={"issue_id": resolve_issue_id, "originator": iss.get("originator"), "actor": host_pid},
                )
            now = utc_now_iso()
            events.setdefault("issue_resolutions", []).append(
                {
                    "seq": _next_event_seq(events),
                    "issue_id": resolve_issue_id,
                    "participant_id": host_pid,
                    "round": rt_m.get("current_round"),
                    "reason": str(resolve_reason or "").strip(),
                    "at": now,
                }
            )
            _recompute_derived_ledgers_unlocked(rt_dir, rt_m, events=events)
            rt_m["revision"] = int(rt_m.get("revision", 0)) + 1
            rt_m["updated_at"] = now

        store.mutate(_op_resolve_issue)

    if merge_duplicate or merge_into:
        if not merge_duplicate or not merge_into:
            raise RoundtableError("Specify both --merge and --into to link duplicate issues", code="invalid_argument")
        _authorize_roundtable_action(
            state=state, rt=rt, action="issues_mutate", caller_ident=caller_ident, env_map=env_map
        )

        def _op_merge_issues(st: dict[str, Any]) -> None:
            rt_m = (st.get("roundtables") or {}).get(roundtable_id)
            if not isinstance(rt_m, dict):
                raise RoundtableError(f"Roundtable not found: {roundtable_id}", code="roundtable_not_found")
            events = _load_ledger_events(rt_dir)
            derived = _recompute_derived_ledgers_unlocked(rt_dir, rt_m, events=events)
            issues_m = derived["issues"]
            if merge_duplicate not in issues_m or merge_into not in issues_m:
                raise RoundtableError("Both issue IDs must exist to merge duplicates", code="issue_not_found")
            if merge_duplicate == merge_into:
                raise RoundtableError("Cannot merge an issue into itself", code="invalid_argument")
            now = utc_now_iso()
            events.setdefault("issue_merges", []).append(
                {
                    "seq": _next_event_seq(events),
                    "duplicate_id": merge_duplicate,
                    "into_id": merge_into,
                    "at": now,
                }
            )
            _recompute_derived_ledgers_unlocked(rt_dir, rt_m, events=events)
            rt_m["revision"] = int(rt_m.get("revision", 0)) + 1
            rt_m["updated_at"] = now

        store.mutate(_op_merge_issues)

    issues = _read_json_optional(issues_path, {})
    items = list(issues.values())
    if status_filter:
        sf = status_filter.strip().lower()
        if sf not in VALID_ISSUE_STATUSES:
            raise RoundtableError(f"Unsupported issue status filter {status_filter!r}", code="invalid_argument")
        items = [i for i in items if str(i.get("status") or "open") == sf]
    items.sort(key=lambda x: str(x.get("id") or ""))
    return {
        "ok": True,
        "roundtable_id": roundtable_id,
        "count": len(items),
        "open_blockers": sum(
            1
            for i in issues.values()
            if str(i.get("status") or "open") not in ("resolved", "superseded")
            and str(i.get("impact") or "blocking") == "blocking"
        ),
        "issues": items,
    }


def add_roundtable_comment(
    store: StateStore,
    *,
    roundtable_id: str,
    text: str | None = None,
    file_path: str | Path | None = None,
    author: str | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> dict[str, Any]:
    """Queue a user/host comment between rounds; it enters the NEXT prepared packet (never mid-round)."""
    raw_text, _ = _load_text_input(text=text, file_path=file_path, label="comment")
    state = store.load()
    rt = (state.get("roundtables") or {}).get(roundtable_id)
    if not isinstance(rt, Mapping):
        raise RoundtableError(f"Roundtable not found: {roundtable_id}", code="roundtable_not_found")
    env_map = os.environ if env is None else env
    caller_ident = _resolve_roundtable_caller(
        action="roundtable_comment",
        target=roundtable_id,
        content_digest=compute_content_digest(raw_text),
        state=state,
        env=env_map,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    _authorize_roundtable_action(
        state=state, rt=rt, action="comment", caller_ident=caller_ident, env_map=env_map
    )
    if str(rt.get("status") or "") in TERMINAL_ROUNDTABLE_STATUSES:
        raise RoundtableError(
            f"Cannot add comment to {rt.get('status')} roundtable {roundtable_id}",
            code=f"roundtable_{rt.get('status')}",
        )

    rt_dir = _rt_dir(store, roundtable_id)
    comments_path = rt_dir / "comments.json"
    now = utc_now_iso()

    def _op_comment(st: dict[str, Any]) -> dict[str, Any]:
        comments = _read_json_optional(comments_path, [])
        entry = {
            "comment_id": f"cmt_{uuid.uuid4().hex[:8]}",
            "author": author.strip() if isinstance(author, str) and author.strip() else caller_ident.caller,
            "text": raw_text.strip(),
            "sha256": sha256_text(raw_text.strip()),
            "created_at": now,
            "applied_round": None,
        }
        comments.append(entry)
        atomic_write_json(comments_path, comments)
        st["roundtables"][roundtable_id]["updated_at"] = now
        st["roundtables"][roundtable_id]["revision"] = int(st["roundtables"][roundtable_id].get("revision", 0)) + 1
        return entry

    entry = store.mutate(_op_comment)
    return {"ok": True, "roundtable_id": roundtable_id, "comment": entry}


def prepare_roundtable_round(
    store: StateStore,
    *,
    roundtable_id: str,
    round_number: int,
    propositions_file: str | Path | None = None,
    propositions_json: str | None = None,
    propositions_list: Sequence[Mapping[str, Any]] | None = None,
    comment_text: str | None = None,
    comment_file: str | Path | None = None,
    evidence_files: Sequence[str | Path] | None = None,
    reason: str | None = None,
    allow_incomplete: bool = False,
    allow_large_packet: bool = False,
    now_fn: Callable[[], datetime] | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> dict[str, Any]:
    """Freeze canonical packet for round N >= 2 carrying ONLY round N-1 complete answers.

    Does NOT dispatch anything.
    """
    if type(round_number) is not int or round_number < 2:
        raise RoundtableError("prepare requires --round >= 2 (round 1 is prepared on create)", code="invalid_round")

    state0 = store.load()
    rt0 = (state0.get("roundtables") or {}).get(roundtable_id)
    if not isinstance(rt0, Mapping):
        raise RoundtableError(f"Roundtable not found: {roundtable_id}", code="roundtable_not_found")
    env_map = os.environ if env is None else env
    caller_ident = _resolve_roundtable_caller(
        action="roundtable_prepare",
        target=roundtable_id,
        resources={"roundtable_id": roundtable_id, "round": round_number},
        state=state0,
        env=env_map,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    _authorize_roundtable_action(
        state=state0, rt=rt0, action="prepare", caller_ident=caller_ident, env_map=env_map
    )

    # First sync previous round so all completed artifacts are captured
    now_dt = _resolve_now_utc(now_fn)
    store.mutate(
        lambda st: _sync_round_attempts_unlocked(
            store, st, roundtable_id, round_number - 1, now_dt=now_dt
        )
    )

    incoming_props = _load_propositions_input(
        propositions_file=propositions_file,
        propositions_json=propositions_json,
        propositions_list=propositions_list,
    )
    inline_comment: str | None = None
    if comment_text is not None or comment_file is not None:
        inline_comment, _ = _load_text_input(text=comment_text, file_path=comment_file, label="comment")

    def _op_prepare(state: dict[str, Any]) -> dict[str, Any]:
        rt = state["roundtables"][roundtable_id]
        st_name = str(rt.get("status") or "")
        if st_name == "stopped":
            raise RoundtableError(f"Roundtable {roundtable_id} is stopped", code="roundtable_stopped")
        if st_name == "finished":
            raise RoundtableError(f"Roundtable {roundtable_id} is already finished", code="roundtable_finished")
        if st_name == "recovery_required":
            raise RoundtableError(
                f"Roundtable {roundtable_id} requires ambiguous-launch reconciliation first",
                code="recovery_required",
            )

        limits = rt.get("limits") or {}
        max_rounds = int(limits.get("max_rounds", DEFAULT_MAX_ROUNDS))
        if round_number > max_rounds:
            raise RoundtableError(
                f"Round {round_number} exceeds max_rounds={max_rounds}; human extension required.",
                code="round_limit_reached",
                details={"requested_round": round_number, "max_rounds": max_rounds},
            )

        if _get_round_entry(rt, round_number) is not None:
            raise RoundtableError(
                f"Round {round_number} is already prepared in {roundtable_id}",
                code="round_already_prepared",
            )

        prev_rnd = _get_round_entry(rt, round_number - 1)
        if prev_rnd is None:
            raise RoundtableError(
                f"Previous round {round_number - 1} does not exist",
                code="previous_round_missing",
            )
        prev_st = str(prev_rnd.get("status") or "")
        if prev_st != "round_complete":
            if not allow_incomplete:
                raise RoundtableError(
                    f"Previous round {round_number - 1} is {prev_st!r}, not 'round_complete'. "
                    "Wait/retry missing reviewers or pass --allow-incomplete to continue as an incomplete discussion.",
                    code="previous_round_incomplete",
                    details={"previous_round_status": prev_st},
                )
            rt["incomplete_continuity"] = True

        # Stall guard:
        # After 1 stall round, require concrete --reason.
        # After stall_rounds_limit consecutive stall rounds (default 2), require human extension.
        consec_stall = int((rt.get("counters") or {}).get("consecutive_stall_rounds", 0))
        stall_limit = int(limits.get("stall_rounds_limit", DEFAULT_STALL_ROUNDS_LIMIT))
        has_human_ext = bool(limits.get("stall_override_granted"))
        if consec_stall >= stall_limit and not has_human_ext:
            raise RoundtableError(
                f"Roundtable has stalled for {consec_stall} consecutive rounds without material progress "
                f"(limit={stall_limit}). Finish with --outcome stalled/disputed or obtain a human extension.",
                code="stalled_requires_extension",
                details={"consecutive_stall_rounds": consec_stall, "stall_rounds_limit": stall_limit},
            )
        if consec_stall >= 1 and not (isinstance(reason, str) and reason.strip()):
            raise RoundtableError(
                "Previous round showed no material progress; provide --reason explaining what this round is expected to accomplish.",
                code="stall_reason_required",
                details={"consecutive_stall_rounds": consec_stall},
            )

        rt_dir = _rt_dir(store, roundtable_id)
        now = utc_now_iso()
        charter_text = (rt_dir / "charter.md").read_text(encoding="utf-8-sig")
        charter_sha = str(rt.get("charter_sha256") or sha256_text(charter_text))

        # Merge propositions (strict versioning)
        props_path = rt_dir / "propositions.json"
        props = _read_json_optional(props_path, {})
        props, prop_changes = _merge_propositions_versioned(
            props, incoming_props, now=now, round_number=round_number
        )
        atomic_write_json(props_path, props)

        # Register any newly added evidence files into append-only base_evidence and recompute derived ledgers
        events = _load_ledger_events(rt_dir)
        base_ev = events.setdefault("base_evidence", [])
        for ev_raw in evidence_files or []:
            ev_str = str(ev_raw).strip()
            if not ev_str:
                continue
            ev_p = Path(ev_str).expanduser()
            if ev_p.is_file():
                c = ev_p.read_text(encoding="utf-8-sig", errors="replace")
                _register_evidence_item(
                    base_ev,
                    ref=str(ev_p.resolve()),
                    source=f"round_{round_number}_addition",
                    basis="observed_directly",
                    summary=f"Added for round {round_number} ({len(c)} chars)",
                    content=c[:4000] if len(c) <= 4000 else None,
                    sha256_val=sha256_text(c),
                )
            else:
                _register_evidence_item(
                    base_ev,
                    ref=ev_str,
                    source=f"round_{round_number}_addition",
                    basis="unverified",
                    summary="Missing evidence artifact referenced at prepare time",
                )
        derived = _recompute_derived_ledgers_unlocked(rt_dir, rt, events=events)
        evidence = derived["evidence"]
        issues = derived["issues"]
        experiments = derived["experiments"]

        # Comments: consume pending comments + optional inline comment into this round's packet
        comments_path = rt_dir / "comments.json"
        all_comments = _read_json_optional(comments_path, [])
        if inline_comment:
            all_comments.append(
                {
                    "comment_id": f"cmt_{uuid.uuid4().hex[:8]}",
                    "author": caller_ident.caller,
                    "text": inline_comment.strip(),
                    "sha256": sha256_text(inline_comment.strip()),
                    "created_at": now,
                    "applied_round": None,
                }
            )
        round_comments: list[dict[str, Any]] = []
        for c in all_comments:
            if c.get("applied_round") is None:
                c["applied_round"] = round_number
                round_comments.append(copy.deepcopy(c))
        atomic_write_json(comments_path, all_comments)

        # Collect complete verbatim sealed answers from round N-1 ONLY
        prev_ans_dir = _round_dir(rt_dir, round_number - 1) / "answers"
        prev_answers: dict[str, dict[str, Any]] = {}
        for pid in rt["participants"]:
            af = prev_ans_dir / f"{pid}.md"
            if af.is_file():
                atext = af.read_text(encoding="utf-8-sig", errors="replace")
                prev_answers[pid] = {
                    "text": atext,
                    "sha256": sha256_text(atext),
                    "chars": len(atext),
                }

        earlier_refs = [
            {
                "round": int(r["number"]),
                "packet_id": r.get("packet_id"),
                "participants": list(rt["participants"]),
            }
            for r in rt.get("rounds") or []
            if int(r.get("number", 0)) < round_number - 1
        ]

        packet = _build_packet_with_size_guard(
            round_number=round_number,
            charter_text=charter_text,
            charter_sha256=charter_sha,
            evidence=evidence,
            propositions=props,
            issues=issues,
            experiments=experiments,
            comments=round_comments,
            previous_round_answers=prev_answers,
            earlier_round_refs=earlier_refs,
            max_packet_bytes=int(limits.get("max_packet_bytes", DEFAULT_BASE_PACKET_BYTES)),
            allow_large_packet=allow_large_packet,
        )

        rdir = _round_dir(rt_dir, round_number)
        (rdir / "answers").mkdir(parents=True, exist_ok=True)
        atomic_write_json(rdir / "packet.json", packet)
        atomic_write_json(rdir / "responses.json", {})

        host_pid = str((rt.get("host") or {}).get("participant_id") or "host")
        host_brief = render_participant_brief(
            roundtable_id=roundtable_id,
            title=str(rt.get("title") or ""),
            round_number=round_number,
            packet=packet,
            participant_id=host_pid,
            all_participants=list(rt["participants"]),
            is_host=True,
        )
        _write_text_atomic(rdir / "packet.md", host_brief)

        rnd_entry = {
            "number": round_number,
            "packet_id": packet["packet_id"],
            "packet_sha256": packet["packet_sha256"],
            "packet_bytes": packet["packet_bytes"],
            "status": "prepared",
            "host_answer": {
                "sealed": False,
                "sha256": None,
                "sealed_at": None,
                "artifact_rel": None,
            },
            "attempts": {pid: [] for pid in rt["reviewers"]},
            "accepted_attempt": {},
            "progress_signals": {},
            "propositions_changed": bool(prop_changes),
            "reason": reason.strip() if isinstance(reason, str) and reason.strip() else None,
            "material_progress": None,
            "prepared_at": now,
            "started_at": None,
            "completed_at": None,
        }
        rt["rounds"].append(rnd_entry)
        rt["current_round"] = round_number
        rt["status"] = "awaiting_host"
        if has_human_ext:
            limits["stall_override_granted"] = False
        _recompute_rt_counters(rt_dir, rt)
        rt["revision"] = int(rt.get("revision", 0)) + 1
        rt["updated_at"] = now

        return {
            "ok": True,
            "roundtable_id": roundtable_id,
            "round": round_number,
            "packet_id": packet["packet_id"],
            "packet_sha256": packet["packet_sha256"],
            "packet_bytes": packet["packet_bytes"],
            "compactions_applied": packet.get("compactions_applied", []),
            "proposition_changes": prop_changes,
            "comments_included": len(round_comments),
            "incomplete_continuity": bool(rt.get("incomplete_continuity")),
            "status": rt["status"],
        }

    return store.mutate(_op_prepare)


def retry_roundtable_participant(
    store: StateStore,
    *,
    roundtable_id: str,
    round_number: int,
    participant_id: str,
    eta: str | int | float | None = None,
    reason: str | None = None,
    target_change: str | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    get_start_time_ms: Callable[[int], int | None] | None = None,
    verified_caller: CallerIdentity | None = None,
    dispatch_fn: Callable[..., tuple[int, dict[str, Any]]] | None = None,
) -> dict[str, Any]:
    """Targeted retry of ONE reviewer in round N using the exact frozen round-N packet.

    Never exposes current-round peer output; consumes 1 from max_external_attempts;
    supersedes prior attempt for voting so late callbacks cannot replace the retry.
    """
    env_map = os.environ if env is None else env
    start_fn = get_process_start_time_ms if get_start_time_ms is None else get_start_time_ms
    eff_dispatch = delegate_task if dispatch_fn is None else dispatch_fn

    if target_change is not None and target_change not in ("keep_snapshot", "accept_current"):
        raise RoundtableError(
            f"Unsupported --target-change {target_change!r}; expected 'keep_snapshot' or 'accept_current'",
            code="invalid_argument",
        )

    pre_state = store.load()
    pre_rt = (pre_state.get("roundtables") or {}).get(roundtable_id)
    if not isinstance(pre_rt, Mapping):
        raise RoundtableError(f"Roundtable not found: {roundtable_id}", code="roundtable_not_found")
    if participant_id not in (pre_rt.get("reviewers") or {}):
        raise RoundtableError(
            f"Participant {participant_id!r} is not a reviewer in {roundtable_id}",
            code="unknown_participant",
        )

    caller_ident = _resolve_roundtable_caller(
        action="roundtable_retry",
        target=roundtable_id,
        resources={"roundtable_id": roundtable_id, "round": round_number, "participant": participant_id},
        state=pre_state,
        env=env_map,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    _authorize_roundtable_action(
        state=pre_state, rt=pre_rt, action="retry", caller_ident=caller_ident, env_map=env_map
    )

    cwd_path = Path(str(pre_rt.get("cwd") or os.getcwd())).expanduser().resolve()
    drift = _detect_target_drift(
        pre_rt.get("reviewers") or {},
        participant_ids=[participant_id],
        caller_ident=caller_ident,
        cwd_path=cwd_path,
        state=pre_state,
        store=store,
        config_dir=config_dir,
        env_map=env_map,
    )
    if drift and target_change is None:
        raise RoundtableError(
            f"Stored target configuration for {participant_id!r} differs from current roster/profile. "
            "Pass --target-change keep_snapshot or --target-change accept_current.",
            code="target_config_changed",
            details={"roundtable_id": roundtable_id, "changes": [
                {k: v for k, v in ch.items() if k != "resolved_plan"} for ch in drift
            ]},
        )

    my_pid = os.getpid()
    my_started_ms = start_fn(my_pid)

    def _op_reserve_retry(state: dict[str, Any]) -> dict[str, Any]:
        rt = state["roundtables"][roundtable_id]
        st_name = str(rt.get("status") or "")
        if st_name == "stopped":
            raise RoundtableError(f"Roundtable {roundtable_id} is stopped", code="roundtable_stopped")
        if st_name == "finished":
            raise RoundtableError(f"Roundtable {roundtable_id} is already finished", code="roundtable_finished")

        rnd = _get_round_entry(rt, round_number)
        if rnd is None:
            raise RoundtableError(f"Round {round_number} not found", code="round_not_found")
        later_r = _has_later_started_round(rt, round_number)
        if later_r is not None:
            raise RoundtableError(
                f"Cannot retry participant {participant_id!r} in round {round_number}: "
                f"round {later_r} has already started and history for round {round_number} is locked. "
                "Make corrections through a new round.",
                code="round_history_locked",
                details={
                    "roundtable_id": roundtable_id,
                    "round": round_number,
                    "later_started_round": later_r,
                    "participant_id": participant_id,
                },
            )
        if not (rnd.get("host_answer") or {}).get("sealed"):
            raise RoundtableError("Host answer must be sealed before dispatching a retry", code="host_answer_required")

        if drift and target_change == "accept_current":
            ch = drift[0]
            if ch.get("resolved_plan") is None:
                raise RoundtableError(f"Invalid current target: {ch.get('error')}", code="target_config_invalid")
            rt["reviewers"][participant_id].update(ch["resolved_plan"])

        att_list = rnd.setdefault("attempts", {}).setdefault(participant_id, [])
        if att_list and str(att_list[-1].get("status") or "") == "ambiguous":
            raise RoundtableError(
                f"Latest attempt for {participant_id} is ambiguous; reconcile it before retrying.",
                code="ambiguous_launch",
            )

        limits = rt.get("limits") or {}
        used = int(rt.get("external_attempts_used", 0))
        max_att = int(limits.get("max_external_attempts", len(rt["reviewers"]) * DEFAULT_MAX_ROUNDS))
        if used + 1 > max_att:
            raise RoundtableError(
                f"Cannot retry {participant_id}: external_attempts_used={used} reached max_external_attempts={max_att}.",
                code="attempt_limit_reached",
                details={"external_attempts_used": used, "max_external_attempts": max_att},
            )

        now = utc_now_iso()
        # Permanently supersede all earlier attempts for voting immediately and retract derived votes
        for prev_a in att_list:
            prev_a["accepted_for_voting"] = False
            prev_a["superseded"] = True
            prev_a["eligible_for_agreement"] = False
            if str(prev_a.get("status") or "") == "completed":
                prev_a["status"] = "superseded_completed"
        if participant_id in (rnd.get("accepted_attempt") or {}):
            rnd["accepted_attempt"].pop(participant_id, None)

        rt_dir = _rt_dir(store, roundtable_id)
        resp_path = _round_dir(rt_dir, round_number) / "responses.json"
        responses_r = _read_json_optional(resp_path, {})
        if isinstance(responses_r, dict) and isinstance(responses_r.get(participant_id), dict):
            responses_r[participant_id]["effective"] = False
            responses_r[participant_id]["eligible_for_agreement"] = False
            responses_r[participant_id]["superseded"] = True
            atomic_write_json(resp_path, responses_r)

        att_no = len(att_list) + 1
        att_key = f"{roundtable_id}:{round_number}:{participant_id}:{att_no}"
        att_obj = {
            "attempt_no": att_no,
            "attempt_key": att_key,
            "reservation_id": f"res_{uuid.uuid4().hex[:10]}",
            "status": "launching",
            "task_id": None,
            "work_id": None,
            "reserved_at": now,
            "launched_at": None,
            "completed_at": None,
            "launcher_pid": my_pid,
            "launcher_started_at_ms": my_started_ms,
            "launch_token": launch_token,
            "accepted_for_voting": False,
            "superseded": False,
            "detached": False,
            "retry_reason": reason.strip() if isinstance(reason, str) and reason.strip() else None,
            "result_sha256": None,
            "malformed_structured": False,
            "partial_permission_denied": False,
            "eligible_for_agreement": False,
            "error": None,
        }
        att_list.append(att_obj)
        rt["external_attempts_used"] = used + 1
        rt["status"] = "collecting"
        rnd["status"] = "collecting"
        _recompute_derived_ledgers_unlocked(rt_dir, rt)
        rt["revision"] = int(rt.get("revision", 0)) + 1
        rt["updated_at"] = now

        return {
            "attempt_no": att_no,
            "attempt_key": att_key,
            "reviewer_cfg": copy.deepcopy(rt["reviewers"][participant_id]),
            "rt_snapshot": copy.deepcopy(rt),
        }

    launch_token = f"retry_{uuid.uuid4().hex}"
    with _ACTIVE_LAUNCH_TOKENS_LOCK:
        _ACTIVE_LAUNCH_TOKENS.add(launch_token)
    try:
        rplan = store.mutate(_op_reserve_retry)
        att_no = rplan["attempt_no"]
        rcfg = rplan["reviewer_cfg"]
        rt_snap = rplan["rt_snapshot"]
        snap = copy.deepcopy(rcfg["target_snapshot"])

        # CRITICAL INVARIANT: read STRICTLY from round N's frozen packet.json (ZERO current-round peer answers!)
        rt_dir = _rt_dir(store, roundtable_id)
        rdir = _round_dir(rt_dir, round_number)
        packet = json.loads((rdir / "packet.json").read_text(encoding="utf-8-sig"))
        brief_text = render_participant_brief(
            roundtable_id=roundtable_id,
            title=str(rt_snap["title"]),
            round_number=round_number,
            packet=packet,
            participant_id=participant_id,
            all_participants=list(rt_snap["participants"]),
            is_host=False,
        )

        rc, dres = eff_dispatch(
            store,
            to=str(rcfg["to"]),
            model=snap.get("resolvedModel"),
            brief_text=brief_text,
            role="reviewer",
            cwd=cwd_path,
            card_id=rt_snap.get("card_id"),
            resume_sid=None,
            fork_sid=None,
            thread_of=None,
            title=f"[RT {roundtable_id} R{round_number} retry#{att_no}] {participant_id}: {rt_snap['title']}",
            eta=eta,
            requested_by="user" if caller_ident.caller == "human" else "model",
            target_snapshot_override=snap,
            config_dir=config_dir,
            env=env_map,
            get_ancestors=get_ancestors,
            get_start_time_ms=start_fn,
            proc_map=proc_map,
            cmdline_fn=cmdline_fn,
            ui_verify_fn=ui_verify_fn,
            _verified_caller=caller_ident,
        )

        now_post = utc_now_iso()

        def _record_retry(state: dict[str, Any]) -> tuple[bool, None]:
            rt_m = state["roundtables"][roundtable_id]
            rnd_m = _get_round_entry(rt_m, round_number)
            assert rnd_m is not None
            att_m = rnd_m["attempts"][participant_id][att_no - 1]
            if rc == 0 and dres.get("ok"):
                att_m["status"] = "launched"
                att_m["task_id"] = dres.get("task_id")
                att_m["work_id"] = dres.get("work_id")
                att_m["launched_at"] = now_post
                att_m["result_path"] = dres.get("result_path")
                att_m["brief_path"] = dres.get("brief_path")
                tid_m = dres.get("task_id")
                wid_m = dres.get("work_id")
                if tid_m and isinstance(state.get("tasks", {}).get(tid_m), dict):
                    state["tasks"][tid_m]["roundtable_id"] = roundtable_id
                    state["tasks"][tid_m]["roundtable_round"] = round_number
                    state["tasks"][tid_m]["roundtable_participant"] = participant_id
                    state["tasks"][tid_m]["roundtable_attempt"] = att_no
                if wid_m and isinstance(state.get("works", {}).get(wid_m), dict):
                    state["works"][wid_m]["roundtable_id"] = roundtable_id
                    state["works"][wid_m]["roundtable_round"] = round_number
                    state["works"][wid_m]["roundtable_participant"] = participant_id
            else:
                att_m["status"] = "failed"
                att_m["task_id"] = dres.get("task_id")
                att_m["work_id"] = dres.get("work_id")
                att_m["completed_at"] = now_post
                att_m["error"] = dres.get("error") or dres.get("message") or f"dispatch_rc_{rc}"
            rt_m["revision"] = int(rt_m.get("revision", 0)) + 1
            rt_m["updated_at"] = now_post
            return True, None

        store.mutate_explicit(_record_retry)

        return {
            "ok": rc == 0 and bool(dres.get("ok")),
            "roundtable_id": roundtable_id,
            "round": round_number,
            "participant_id": participant_id,
            "attempt_no": att_no,
            "attempt_key": rplan["attempt_key"],
            "packet_id": packet.get("packet_id"),
            "packet_sha256": packet.get("packet_sha256"),
            "task_id": dres.get("task_id"),
            "work_id": dres.get("work_id"),
            "brief_path": dres.get("brief_path"),
            "result_path": dres.get("result_path"),
            "error": None if (rc == 0 and dres.get("ok")) else (dres.get("error") or dres.get("message")),
        }
    finally:
        with _ACTIVE_LAUNCH_TOKENS_LOCK:
            _ACTIVE_LAUNCH_TOKENS.discard(launch_token)


def _validate_agreement_conditions(
    *,
    rt: Mapping[str, Any],
    rt_dir: Path,
    outcome: str,
    propositions: Mapping[str, Mapping[str, Any]] | None = None,
    issues: Mapping[str, Mapping[str, Any]],
    incoming_finish_propositions: Sequence[Mapping[str, Any]] | None = None,
) -> list[str]:
    """Mechanically check conditions for `agreed` or `action_agreed`. Returns list of unmet conditions.

    Invariants enforced:
    1. Refuse agreement while the latest STARTED round is incomplete (prepared-but-unstarted does not block).
    2. Judge strictly against the last completed round's FROZEN packet (ID, version, kind, text),
       never the live propositions table that an unstarted `prepare` may have changed.
    3. Propositions added, modified, or reclassified at `finish` cannot become agreed in that finish;
       the reviewed action set from the frozen packet is frozen for `action_agreed`.
    4. Every participant's vote must come from an effective (accepted, non-superseded, non-detached,
       non-malformed, no permission refusal) attempt.
    5. Blocking issues with unknown or misspelled `target_proposition` ALWAYS block automatic agreement.
    """
    unmet: list[str] = []
    limits = rt.get("limits") or {}
    min_rounds = int(limits.get("min_rounds_for_agreement", DEFAULT_MIN_ROUNDS_FOR_AGREEMENT))
    participants = list(rt.get("participants") or [])
    host_pid = str((rt.get("host") or {}).get("participant_id") or "host")
    reviewer_ids = list((rt.get("reviewers") or {}).keys())

    all_rounds = sorted(
        [r for r in (rt.get("rounds") or []) if isinstance(r, Mapping)],
        key=lambda r: int(r.get("number", 0)),
    )
    started_rounds = [r for r in all_rounds if _is_round_started(r)]
    completed_rounds = [
        r for r in all_rounds if str(r.get("status") or "") == "round_complete"
    ]

    # 1. Refuse agreement while the latest started round is incomplete (never derive from partial responses!)
    if started_rounds:
        latest_started = started_rounds[-1]
        if str(latest_started.get("status") or "") != "round_complete":
            unmet.append(
                f"in_progress_round: round {latest_started['number']} has started "
                f"(status={latest_started.get('status')!r}) and is not complete; "
                f"cannot declare {outcome} while a started round is in progress"
            )

    if len(completed_rounds) < min_rounds:
        unmet.append(
            f"insufficient_rounds: completed {len(completed_rounds)} round(s), minimum required for {outcome} is {min_rounds}"
        )

    if rt.get("incomplete_continuity"):
        unmet.append("incomplete_discussion: roundtable previously continued across an incomplete round")

    if not completed_rounds:
        if not propositions:
            unmet.append("no_propositions: at least one versioned proposition is required")
        return unmet

    latest_rnd = completed_rounds[-1]
    latest_no = int(latest_rnd["number"])
    frozen_packet, frozen_props, _frozen_issues, _frozen_exps = _load_frozen_packet_maps(
        rt_dir, latest_no
    )

    if not frozen_props:
        unmet.append(
            f"no_propositions: completed round {latest_no} frozen packet has no propositions"
        )
        return unmet

    # 2 & 3. Compare any finish-time propositions strictly against the last completed round's frozen packet
    candidate_props, prop_changes = _merge_propositions_versioned(
        frozen_props,
        incoming_finish_propositions or [],
        now=utc_now_iso(),
        round_number=latest_no,
    )
    for ch in prop_changes:
        if ch.get("action") == "added":
            unmet.append(
                f"proposition_added_at_finish: {ch['id']} was added at finish and was never reviewed in round {latest_no}"
            )
        else:
            unmet.append(
                f"proposition_modified_at_finish: {ch['id']} was modified at finish (v{ch['version']}) "
                f"and does not match round {latest_no}'s frozen packet"
            )

    frozen_action_ids = {
        pid
        for pid, p in frozen_props.items()
        if str(p.get("kind") or "claim").strip().lower() == "action"
    }

    if outcome == "action_agreed":
        if not frozen_action_ids:
            unmet.append(
                "no_action_propositions: action_agreed requires at least one proposition with kind='action' "
                f"in round {latest_no}'s frozen packet"
            )
            return unmet
        for aid in sorted(frozen_action_ids):
            cand_kind = str((candidate_props.get(aid) or {}).get("kind") or "claim").strip().lower()
            if cand_kind != "action":
                unmet.append(
                    f"action_reclassified_at_finish: {aid} was reviewed as kind='action' in round {latest_no} "
                    f"and cannot be reclassified to {cand_kind!r} at finish"
                )
        cand_action_ids = {
            pid
            for pid, p in candidate_props.items()
            if str(p.get("kind") or "claim").strip().lower() == "action"
        }
        target_ids = sorted(frozen_action_ids | cand_action_ids)
        target_props = {pid: candidate_props[pid] for pid in target_ids if pid in candidate_props}
    else:
        target_props = dict(candidate_props)

    responses = _read_json_optional(_round_dir(rt_dir, latest_no) / "responses.json", {})
    ans_dir = _round_dir(rt_dir, latest_no) / "answers"

    # Check host sealed & valid
    host_ans = latest_rnd.get("host_answer") or {}
    if not host_ans.get("sealed"):
        unmet.append(f"host_unsealed: host {host_pid!r} did not seal round {latest_no}")

    # Check every participant's effective response in latest complete round
    for pid in participants:
        presp: Mapping[str, Any] | None = None
        if pid in reviewer_ids:
            acc_no = (latest_rnd.get("accepted_attempt") or {}).get(pid)
            if acc_no is None:
                unmet.append(
                    f"missing_accepted_attempt: reviewer {pid!r} has no accepted response in round {latest_no}"
                )
                continue
            att_list = (latest_rnd.get("attempts") or {}).get(pid) or []
            if len(att_list) < int(acc_no):
                unmet.append(
                    f"missing_accepted_attempt: reviewer {pid!r} attempt #{acc_no} missing in round {latest_no}"
                )
                continue
            att = att_list[int(acc_no) - 1]
            if att.get("detached") or str(att.get("status") or "") == "detached":
                unmet.append(f"detached_participant: {pid!r} was detached in round {latest_no}")
                continue
            if att.get("superseded") or not att.get("accepted_for_voting"):
                unmet.append(f"superseded_attempt: {pid!r} attempt #{acc_no} was superseded in round {latest_no}")
                continue
            if att.get("partial_permission_denied"):
                unmet.append(
                    f"partial_permission_denied: {pid!r} had unassessed permission refusal in round {latest_no}"
                )
                continue
            att_meta = _read_json_optional(ans_dir / f"{pid}.att{int(acc_no)}.meta.json", None)
            if isinstance(att_meta, Mapping):
                presp = att_meta
            else:
                cand_r = responses.get(pid)
                if isinstance(cand_r, Mapping) and int(cand_r.get("attempt_no", int(acc_no))) == int(acc_no):
                    presp = cand_r
        else:
            meta_h = _read_json_optional(ans_dir / f"{pid}.meta.json", None)
            presp = meta_h if isinstance(meta_h, Mapping) else responses.get(pid)

        if not isinstance(presp, Mapping):
            unmet.append(f"missing_response: participant {pid!r} missing structured response in round {latest_no}")
            continue
        if (
            presp.get("malformed")
            or not presp.get("eligible_for_agreement")
            or presp.get("effective") is False
            or presp.get("superseded")
            or presp.get("detached")
            or presp.get("partial_permission_denied")
        ):
            unmet.append(
                f"invalid_response ({pid}): malformed or ineligible response ({presp.get('errors') or 'withheld'})"
            )
            continue

        expected_pkt_id = str(frozen_packet.get("packet_id") or f"packet-{latest_no}")
        if presp.get("packet") is not None and str(presp.get("packet")).strip() != expected_pkt_id:
            unmet.append(
                f"packet_mismatch ({pid}): response packet {presp.get('packet')!r} != {expected_pkt_id!r}"
            )
            continue

        # Check peer coverage in latest round >= 2
        if latest_no >= 2:
            peers_expected = [p for p in participants if p != pid]
            peers_got = set(str(x) for x in (presp.get("peer_responses") or []))
            missing_p = [p for p in peers_expected if p not in peers_got]
            if missing_p:
                unmet.append(f"missing_peer_responses ({pid}): did not address {missing_p}")

        # Check every target proposition matches frozen packet ID, version, kind, and text + vote == 'accept'
        votes_by_id = {
            str(pv.get("id")): pv
            for pv in (presp.get("propositions") or [])
            if isinstance(pv, Mapping) and pv.get("id")
        }
        for prop_id, prop_obj in sorted(target_props.items()):
            cur_ver = int(prop_obj.get("version", 1))
            frozen_p = frozen_props.get(prop_id)
            if frozen_p is None:
                unmet.append(
                    f"unreviewed_proposition: {prop_id} is absent from round {latest_no}'s frozen packet"
                )
                continue
            frozen_ver = int(frozen_p.get("version", 1))
            pv = votes_by_id.get(prop_id)
            if pv is None:
                unmet.append(f"missing_vote: {pid} did not vote on {prop_id} v{cur_ver}")
                continue
            v_ver = pv.get("version")
            vote = str(pv.get("vote") or "")
            if v_ver != cur_ver or v_ver != frozen_ver:
                unmet.append(
                    f"version_mismatch: {pid} reviewed {prop_id} v{v_ver}, current version is v{cur_ver}"
                )
                continue
            f_kind = str(frozen_p.get("kind") or "claim").strip().lower()
            t_kind = str(prop_obj.get("kind") or "claim").strip().lower()
            v_kind = str(pv.get("kind") or f_kind).strip().lower()
            if f_kind != t_kind or v_kind != f_kind:
                unmet.append(
                    f"kind_mismatch: {prop_id} kind does not match frozen packet ({v_kind!r} vs {f_kind!r} vs {t_kind!r})"
                )
                continue
            f_text = str(frozen_p.get("text") or "").strip()
            t_text = str(prop_obj.get("text") or "").strip()
            v_text = str(pv.get("text") if pv.get("text") is not None else f_text).strip()
            if f_text != t_text or v_text != f_text:
                unmet.append(
                    f"text_mismatch: {prop_id} wording does not match round {latest_no}'s frozen packet"
                )
                continue
            if vote != "accept":
                qual_note = f" ({pv.get('qualification')})" if pv.get("qualification") else ""
                unmet.append(
                    f"non_accept_vote: {pid} voted {vote!r} on {prop_id} v{cur_ver}{qual_note}"
                )

    # Check open blocking issues (unknown or misspelled target_proposition MUST NEVER be skipped!)
    for iid, iss in sorted(issues.items()):
        if not isinstance(iss, Mapping):
            continue
        ist = str(iss.get("status") or "open")
        imp = str(iss.get("impact") or "blocking")
        if ist in ("resolved", "superseded") or imp != "blocking":
            continue
        tprop_raw = iss.get("target_proposition")
        tprop = str(tprop_raw).strip() if isinstance(tprop_raw, str) and tprop_raw.strip() else None
        if outcome == "action_agreed":
            if tprop:
                if tprop not in frozen_props:
                    unmet.append(
                        f"open_blocker_unknown_target: {iid} references unknown target_proposition {tprop!r} "
                        f"(originator={iss.get('originator')}, status={ist}); clarify or resolve before {outcome}"
                    )
                    continue
                f_t_kind = str(frozen_props[tprop].get("kind") or "claim").strip().lower()
                if f_t_kind == "claim" and tprop not in frozen_action_ids and tprop not in target_props:
                    # Verified theoretical/claim disagreement preserved in action_agreed
                    continue
            else:
                if str(iss.get("kind") or "") not in ("decision", "practical_relevance"):
                    continue
        else:
            if tprop and tprop not in frozen_props:
                unmet.append(
                    f"open_blocker_unknown_target: {iid} references unknown target_proposition {tprop!r} "
                    f"(originator={iss.get('originator')}, status={ist}); clarify or resolve before {outcome}"
                )
                continue
        unmet.append(
            f"open_blocker: {iid} ({iss.get('kind')}, originator={iss.get('originator')}, status={ist})"
        )

    return unmet


def finish_roundtable(
    store: StateStore,
    *,
    roundtable_id: str,
    outcome: str,
    report_file: str | Path | None = None,
    report_text: str | None = None,
    propositions_file: str | Path | None = None,
    propositions_json: str | None = None,
    propositions_list: Sequence[Mapping[str, Any]] | None = None,
    now_fn: Callable[[], datetime] | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> dict[str, Any]:
    """Validate and close a roundtable with an explicit terminal outcome."""
    clean_outcome = str(outcome or "").strip().lower()
    if clean_outcome not in ROUNDTABLE_OUTCOMES:
        raise RoundtableError(
            f"Unsupported outcome {outcome!r}; expected one of {ROUNDTABLE_OUTCOMES}",
            code="invalid_outcome",
        )

    state0 = store.load()
    rt0 = (state0.get("roundtables") or {}).get(roundtable_id)
    if not isinstance(rt0, Mapping):
        raise RoundtableError(f"Roundtable not found: {roundtable_id}", code="roundtable_not_found")
    env_map = os.environ if env is None else env
    caller_ident = _resolve_roundtable_caller(
        action="roundtable_finish",
        target=roundtable_id,
        resources={"roundtable_id": roundtable_id, "outcome": clean_outcome},
        state=state0,
        env=env_map,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    _authorize_roundtable_action(
        state=state0, rt=rt0, action="finish", caller_ident=caller_ident, env_map=env_map
    )

    # Sync latest started round first so newly completed reviewers are captured
    cur_r = int(rt0.get("current_round", 1))
    cur_rnd0 = _get_round_entry(rt0, cur_r)
    now_dt = _resolve_now_utc(now_fn)
    if cur_rnd0 is not None and _is_round_started(cur_rnd0):
        store.mutate(
            lambda st: _sync_round_attempts_unlocked(
                store, st, roundtable_id, cur_r, now_dt=now_dt
            )
        )

    final_report: str | None = None
    if report_file is not None or report_text is not None:
        final_report, _ = _load_text_input(text=report_text, file_path=report_file, label="report")

    incoming_props = _load_propositions_input(
        propositions_file=propositions_file,
        propositions_json=propositions_json,
        propositions_list=propositions_list,
    )

    def _op_finish(state: dict[str, Any]) -> dict[str, Any]:
        rt = state["roundtables"][roundtable_id]
        st_name = str(rt.get("status") or "")
        if st_name == "stopped":
            raise RoundtableError(f"Roundtable {roundtable_id} is already stopped", code="roundtable_stopped")
        if st_name == "finished":
            raise RoundtableError(f"Roundtable {roundtable_id} is already finished", code="roundtable_finished")

        rt_dir = _rt_dir(store, roundtable_id)
        now = utc_now_iso()
        derived = _recompute_derived_ledgers_unlocked(rt_dir, rt)
        issues = derived["issues"]
        experiments = derived["experiments"]

        props_path = rt_dir / "propositions.json"
        live_props = _read_json_optional(props_path, {})
        prop_changes: list[dict[str, Any]] = []

        if clean_outcome in ("agreed", "action_agreed"):
            unmet = _validate_agreement_conditions(
                rt=rt,
                rt_dir=rt_dir,
                outcome=clean_outcome,
                propositions=live_props,
                issues=issues,
                incoming_finish_propositions=incoming_props,
            )
            if unmet:
                if incoming_props:
                    _, prop_changes = _merge_propositions_versioned(
                        live_props, incoming_props, now=now, round_number=int(rt.get("current_round", 1))
                    )
                raise RoundtableError(
                    f"Cannot finish roundtable {roundtable_id} as {clean_outcome!r}: {len(unmet)} unmet condition(s).",
                    code="agreement_validation_failed",
                    details={
                        "roundtable_id": roundtable_id,
                        "requested_outcome": clean_outcome,
                        "unmet_conditions": unmet,
                        "proposition_changes": prop_changes,
                    },
                )
            # Bind finalized propositions strictly to the last completed round's frozen packet
            completed_rounds = sorted(
                [r for r in (rt.get("rounds") or []) if isinstance(r, Mapping) and str(r.get("status") or "") == "round_complete"],
                key=lambda r: int(r.get("number", 0)),
            )
            latest_completed = completed_rounds[-1]
            agreed_rno = int(latest_completed["number"])
            frozen_pkt, frozen_props, _, _ = _load_frozen_packet_maps(rt_dir, agreed_rno)
            finalized_props: dict[str, dict[str, Any]] = {}
            for pid_f, fobj in sorted(frozen_props.items()):
                existing_hist = list((live_props.get(pid_f) or {}).get("history") or [])
                kept_hist = [h for h in existing_hist if int(h.get("version", 0)) < int(fobj.get("version", 1))]
                finalized_props[pid_f] = {
                    "id": pid_f,
                    "version": int(fobj.get("version", 1)),
                    "kind": str(fobj.get("kind") or "claim").strip().lower(),
                    "text": str(fobj.get("text") or ""),
                    "sha256": fobj.get("sha256") or sha256_text(str(fobj.get("text") or "")),
                    "history": kept_hist,
                }
            atomic_write_json(props_path, finalized_props)
            rt["agreed_round"] = agreed_rno
            rt["agreed_packet_id"] = frozen_pkt.get("packet_id")
            rt["agreed_packet_sha256"] = frozen_pkt.get("packet_sha256")
        elif incoming_props:
            merged_props, prop_changes = _merge_propositions_versioned(
                live_props, incoming_props, now=now, round_number=int(rt.get("current_round", 1))
            )
            atomic_write_json(props_path, merged_props)

        # Build conclusion text if not supplied
        if final_report is not None:
            conc_text = final_report
        else:
            open_bl = [
                f"- {i['id']} ({i.get('originator')}): {i.get('objection')}"
                for i in issues.values()
                if str(i.get("status") or "open") not in ("resolved", "superseded")
            ]
            unrun_exps = [
                f"- {e['id']}: {e.get('title')} (quorum_met={e.get('quorum_met')}, status={e.get('status')})"
                for e in experiments.values()
                if e.get("status") != "completed"
            ]
            parts = [
                f"# Conclusion ({clean_outcome})",
                "",
                f"Roundtable `{roundtable_id}` finished with outcome `{clean_outcome}`.",
            ]
            if open_bl:
                parts.extend(["", "## Retained Dissent / Open Issues", *open_bl])
            if unrun_exps:
                parts.extend(["", "## Unrun / Unavailable Experiments (Not Confirmed)", *unrun_exps])
            conc_text = "\n".join(parts) + "\n"

        conc_path = rt_dir / "conclusion.md"
        _write_text_atomic(conc_path, conc_text)
        conc_sha = sha256_text(conc_text)

        rt["status"] = "finished"
        rt["outcome"] = clean_outcome
        rt["finished_at"] = now
        rt["conclusion_sha256"] = conc_sha
        rt["conclusion_path"] = str(conc_path)
        _recompute_rt_counters(rt_dir, rt)
        rt["revision"] = int(rt.get("revision", 0)) + 1
        rt["updated_at"] = now

        return {
            "ok": True,
            "roundtable_id": roundtable_id,
            "status": "finished",
            "outcome": clean_outcome,
            "conclusion_path": str(conc_path),
            "conclusion_sha256": conc_sha,
            "open_blockers": rt["open_blockers"],
            "incomplete_continuity": bool(rt.get("incomplete_continuity")),
            "unrun_experiments": [
                e["id"] for e in experiments.values() if e.get("status") != "completed"
            ],
        }

    return store.mutate(_op_finish)


def stop_roundtable(
    store: StateStore,
    *,
    roundtable_id: str,
    reason: str = "",
    cancel_running: bool = False,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> dict[str, Any]:
    """Stop a roundtable, preventing any further dispatch and optionally cancelling its own running tasks."""
    state0 = store.load()
    rt0 = (state0.get("roundtables") or {}).get(roundtable_id)
    if not isinstance(rt0, Mapping):
        raise RoundtableError(f"Roundtable not found: {roundtable_id}", code="roundtable_not_found")
    env_map = os.environ if env is None else env
    caller_ident = _resolve_roundtable_caller(
        action="roundtable_stop",
        target=roundtable_id,
        resources={"roundtable_id": roundtable_id, "cancel_running": bool(cancel_running)},
        state=state0,
        env=env_map,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    _authorize_roundtable_action(
        state=state0, rt=rt0, action="stop", caller_ident=caller_ident, env_map=env_map
    )

    def _op_stop(state: dict[str, Any]) -> dict[str, Any]:
        rt = state["roundtables"][roundtable_id]
        now = utc_now_iso()
        running_tids: list[str] = []
        tasks_map = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
        for rnd in rt.get("rounds") or []:
            if not isinstance(rnd, dict):
                continue
            for att_list in (rnd.get("attempts") or {}).values():
                if not isinstance(att_list, list):
                    continue
                for att in att_list:
                    if not isinstance(att, dict) or att.get("detached"):
                        continue
                    tid = att.get("task_id")
                    if tid and isinstance(tasks_map.get(tid), Mapping):
                        if str(tasks_map[tid].get("status") or "") not in TERMINAL_TASK_STATUSES:
                            running_tids.append(str(tid))
        rt["status"] = "stopped"
        if not rt.get("outcome"):
            rt["outcome"] = "stopped_by_user"
        rt["stopped_at"] = now
        rt["stop_reason"] = reason.strip() if isinstance(reason, str) else ""
        rt["revision"] = int(rt.get("revision", 0)) + 1
        rt["updated_at"] = now
        return {"running_task_ids": running_tids}

    stop_info = store.mutate(_op_stop)
    cancelled: list[str] = []
    cancel_errors: list[dict[str, Any]] = []
    if cancel_running:
        for tid in stop_info["running_task_ids"]:
            rc_c, res_c = cancel_task(store, task_id=tid, reason=f"roundtable {roundtable_id} stopped")
            if rc_c == 0 and res_c.get("ok"):
                cancelled.append(tid)
            else:
                cancel_errors.append({"task_id": tid, "error": res_c.get("error") or res_c.get("message")})

    return {
        "ok": True,
        "roundtable_id": roundtable_id,
        "status": "stopped",
        "outcome": "stopped_by_user",
        "own_running_task_ids": stop_info["running_task_ids"],
        "cancelled_task_ids": cancelled,
        "cancel_errors": cancel_errors,
    }


HOST_RELAY_PACKET_FACTOR = 4


def _host_relay_extension_budget(limits: Mapping[str, Any]) -> dict[str, int]:
    """Cap on what the host may change by relaying the user's chat request.

    In total the host may add up to the original round count, the original experiment cap (0 stays 0)
    and the original external-attempt allowance, and may raise the packet cap to at most
    HOST_RELAY_PACKET_FACTOR times its original value. It guards against unrequested self-extension;
    beyond it the user extends directly. Human extensions do not consume it.
    """
    exts = [e for e in (limits.get("extensions") or []) if isinstance(e, Mapping)]
    relay = [e for e in exts if e.get("via") == "host_relay"]

    def _sum(rows: list[Mapping[str, Any]], key: str) -> int:
        return sum(int(e.get(key) or 0) for e in rows)

    initial_rounds = int(limits.get("max_rounds", DEFAULT_MAX_ROUNDS)) - _sum(exts, "added_rounds")
    initial_exps = int(limits.get("max_experiments", DEFAULT_MAX_EXPERIMENTS)) - _sum(exts, "added_experiments")
    initial_attempts = int(limits.get("max_external_attempts", 0)) - _sum(exts, "added_attempts")
    packet_changes = [e for e in exts if e.get("previous_max_packet_bytes") is not None]
    initial_packet = int(
        packet_changes[0]["previous_max_packet_bytes"]
        if packet_changes
        else limits.get("max_packet_bytes", DEFAULT_BASE_PACKET_BYTES)
    )
    round_cap = max(initial_rounds, 0)
    exp_cap = max(initial_exps, 0)
    attempt_cap = max(initial_attempts, 0)
    return {
        "rounds_cap": round_cap,
        "rounds_left": max(0, round_cap - _sum(relay, "added_rounds")),
        "experiments_cap": exp_cap,
        "experiments_left": max(0, exp_cap - _sum(relay, "added_experiments")),
        "attempts_cap": attempt_cap,
        "attempts_left": max(0, attempt_cap - _sum(relay, "explicit_attempts")),
        "packet_bytes_max": initial_packet * HOST_RELAY_PACKET_FACTOR,
    }


def extend_roundtable_limits(
    store: StateStore,
    *,
    roundtable_id: str,
    add_rounds: int = 0,
    add_attempts: int = 0,
    add_experiments: int = 0,
    max_packet_bytes: int | None = None,
    reason: str = "",
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> dict[str, Any]:
    """Limit extension by a verified human or the bound host relaying the user's chat request."""
    if add_rounds < 0 or add_attempts < 0 or add_experiments < 0:
        raise RoundtableError("Extension increments must be non-negative", code="invalid_argument")
    if add_rounds == 0 and add_attempts == 0 and add_experiments == 0 and max_packet_bytes is None:
        raise RoundtableError("Specify at least one limit to extend", code="invalid_argument")
    if not str(reason or "").strip():
        raise RoundtableError("--reason is required for limit extension", code="missing_reason")

    state0 = store.load()
    rt0 = (state0.get("roundtables") or {}).get(roundtable_id)
    if not isinstance(rt0, Mapping):
        raise RoundtableError(f"Roundtable not found: {roundtable_id}", code="roundtable_not_found")
    env_map = os.environ if env is None else env
    caller_ident = _resolve_roundtable_caller(
        action="roundtable_extend",
        target=roundtable_id,
        content_digest=compute_content_digest(
            [roundtable_id, str(add_rounds), str(add_attempts), str(add_experiments), str(max_packet_bytes or ""), reason]
        ),
        resources={
            "roundtable_id": roundtable_id,
            "add_rounds": add_rounds,
            "add_attempts": add_attempts,
            "add_experiments": add_experiments,
            "max_packet_bytes": max_packet_bytes,
            "reason": reason,
        },
        state=state0,
        env=env_map,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    _authorize_roundtable_action(
        state=state0, rt=rt0, action="extend", caller_ident=caller_ident, env_map=env_map
    )
    via = "human" if caller_ident.caller == "human" else "host_relay"

    def _op_extend(state: dict[str, Any]) -> dict[str, Any]:
        rt = state["roundtables"][roundtable_id]
        if str(rt.get("status") or "") in TERMINAL_ROUNDTABLE_STATUSES:
            raise RoundtableError(
                f"Cannot extend limits on {rt.get('status')} roundtable {roundtable_id}",
                code=f"roundtable_{rt.get('status')}",
            )
        limits = rt["limits"]
        if via == "host_relay":
            budget = _host_relay_extension_budget(limits)
            if (
                add_rounds > budget["rounds_left"]
                or add_experiments > budget["experiments_left"]
                or add_attempts > budget["attempts_left"]
                or (max_packet_bytes is not None and int(max_packet_bytes) > budget["packet_bytes_max"])
            ):
                raise PolicyMutationForbiddenError(
                    f"Host-relayed extension exceeds the host relay budget "
                    f"(rounds left {budget['rounds_left']}, experiments left {budget['experiments_left']}, "
                    f"attempts left {budget['attempts_left']}, packet cap at most {budget['packet_bytes_max']} bytes). "
                    "Further extension needs the user directly: LoA sidebar or "
                    f"`hub roundtable extend {roundtable_id} ...` in the user's own terminal.",
                    code="host_relay_budget_exceeded",
                    details={"budget": budget, "requested_rounds": add_rounds, "requested_experiments": add_experiments},
                )
        reviewer_n = len(rt.get("reviewers") or {})
        eff_add_attempts = add_attempts if add_attempts > 0 else (add_rounds * reviewer_n if add_rounds > 0 else 0)
        limits["max_rounds"] = int(limits.get("max_rounds", DEFAULT_MAX_ROUNDS)) + int(add_rounds)
        limits["max_external_attempts"] = int(limits.get("max_external_attempts", 0)) + int(eff_add_attempts)
        limits["max_experiments"] = int(limits.get("max_experiments", DEFAULT_MAX_EXPERIMENTS)) + int(add_experiments)
        previous_packet = None
        if max_packet_bytes is not None:
            if int(max_packet_bytes) < 1024:
                raise RoundtableError("max_packet_bytes must be >= 1024", code="invalid_limit")
            previous_packet = int(limits.get("max_packet_bytes", DEFAULT_BASE_PACKET_BYTES))
            limits["max_packet_bytes"] = int(max_packet_bytes)
        if add_rounds > 0:
            limits["stall_override_granted"] = True
        now = utc_now_iso()
        limits.setdefault("extensions", []).append(
            {
                "extended_at": now,
                "added_rounds": int(add_rounds),
                "added_attempts": int(eff_add_attempts),
                "explicit_attempts": int(add_attempts),
                "added_experiments": int(add_experiments),
                "max_packet_bytes": max_packet_bytes,
                "previous_max_packet_bytes": previous_packet,
                "reason": reason.strip(),
                "caller": caller_ident.caller,
                "caller_source": caller_ident.source,
                "via": via,
            }
        )
        rt["revision"] = int(rt.get("revision", 0)) + 1
        rt["updated_at"] = now
        return copy.deepcopy(limits)

    new_limits = store.mutate(_op_extend)
    return {
        "ok": True,
        "roundtable_id": roundtable_id,
        "via": via,
        "limits": new_limits,
        "host_relay_budget": _host_relay_extension_budget(new_limits),
    }


def detach_roundtable_member(
    store: StateStore,
    *,
    roundtable_id: str,
    participant_id: str | None = None,
    round_number: int | None = None,
    task_id: str | None = None,
    reason: str = "",
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> dict[str, Any]:
    """Explicitly detach/invalidate a member task/attempt from an active roundtable so independent intervention is allowed."""
    if not participant_id and not task_id:
        raise RoundtableError("Specify --participant or --task-id to detach", code="invalid_argument")

    state0 = store.load()
    rt0 = (state0.get("roundtables") or {}).get(roundtable_id)
    if not isinstance(rt0, Mapping):
        raise RoundtableError(f"Roundtable not found: {roundtable_id}", code="roundtable_not_found")
    env_map = os.environ if env is None else env
    caller_ident = _resolve_roundtable_caller(
        action="roundtable_detach",
        target=roundtable_id,
        resources={"roundtable_id": roundtable_id, "participant": participant_id, "task_id": task_id},
        state=state0,
        env=env_map,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    _authorize_roundtable_action(
        state=state0, rt=rt0, action="detach", caller_ident=caller_ident, env_map=env_map
    )

    def _op_detach(state: dict[str, Any]) -> list[dict[str, Any]]:
        rt = state["roundtables"][roundtable_id]
        if round_number is not None:
            later_r = _has_later_started_round(rt, round_number)
            if later_r is not None:
                raise RoundtableError(
                    f"Cannot detach attempt in round {round_number}: round {later_r} has already started "
                    "and historical rounds are locked. Make corrections through a new round.",
                    code="round_history_locked",
                    details={
                        "roundtable_id": roundtable_id,
                        "round": round_number,
                        "later_started_round": later_r,
                    },
                )
        now = utc_now_iso()
        rt_dir = _rt_dir(store, roundtable_id)
        detached: list[dict[str, Any]] = []
        locked_hits: list[tuple[int, int]] = []
        for rnd in rt.get("rounds") or []:
            rno = int(rnd.get("number", 0))
            if round_number is not None and rno != int(round_number):
                continue
            later_for_r = _has_later_started_round(rt, rno)
            for pid, att_list in (rnd.get("attempts") or {}).items():
                if participant_id and pid != participant_id:
                    continue
                for att in att_list:
                    if task_id and att.get("task_id") != task_id and att.get("work_id") != task_id:
                        continue
                    if att.get("detached"):
                        continue
                    if later_for_r is not None:
                        locked_hits.append((rno, later_for_r))
                        continue
                    att["detached"] = True
                    att["status"] = "detached"
                    att["accepted_for_voting"] = False
                    att["eligible_for_agreement"] = False
                    att["detached_at"] = now
                    att["detach_reason"] = reason.strip()
                    if (rnd.get("accepted_attempt") or {}).get(pid) == att.get("attempt_no"):
                        rnd["accepted_attempt"].pop(pid, None)
                    resp_path = _round_dir(rt_dir, rno) / "responses.json"
                    responses_r = _read_json_optional(resp_path, {})
                    if (
                        isinstance(responses_r, dict)
                        and isinstance(responses_r.get(pid), dict)
                        and int(responses_r[pid].get("attempt_no", att.get("attempt_no", 0))) == int(att.get("attempt_no", 0))
                    ):
                        responses_r[pid]["effective"] = False
                        responses_r[pid]["eligible_for_agreement"] = False
                        responses_r[pid]["detached"] = True
                        atomic_write_json(resp_path, responses_r)
                    if str(rnd.get("status") or "") == "round_complete":
                        rnd["status"] = "incomplete"
                        if (
                            str(rt.get("status") or "") == "round_complete"
                            and rno == int(rt.get("current_round", 0))
                        ):
                            rt["status"] = "attention_required"
                    detached.append(
                        {
                            "round": rno,
                            "participant_id": pid,
                            "attempt_no": att.get("attempt_no"),
                            "task_id": att.get("task_id"),
                            "work_id": att.get("work_id"),
                        }
                    )
        if not detached:
            if locked_hits:
                rno0, later0 = locked_hits[0]
                raise RoundtableError(
                    f"Cannot detach attempt in round {rno0}: round {later0} has already started "
                    "and historical rounds are locked. Make corrections through a new round.",
                    code="round_history_locked",
                    details={
                        "roundtable_id": roundtable_id,
                        "round": rno0,
                        "later_started_round": later0,
                    },
                )
            raise RoundtableError("No matching active roundtable attempt found to detach", code="attempt_not_found")
        _recompute_derived_ledgers_unlocked(rt_dir, rt)
        rt["revision"] = int(rt.get("revision", 0)) + 1
        rt["updated_at"] = now
        return detached

    detached_list = store.mutate(_op_detach)
    return {"ok": True, "roundtable_id": roundtable_id, "detached": detached_list}


def reconcile_roundtable(
    store: StateStore,
    *,
    roundtable_id: str,
    resolve_ambiguous: str | None = None,
    participant_id: str | None = None,
    round_number: int | None = None,
    task_id: str | None = None,
    now_fn: Callable[[], datetime] | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> dict[str, Any]:
    """Reconcile native task states and explicitly resolve ambiguous launches without automatic retries."""
    if resolve_ambiguous is not None and resolve_ambiguous not in ("failed", "launched"):
        raise RoundtableError(
            "resolve_ambiguous must be 'failed' or 'launched'",
            code="invalid_argument",
        )
    state0 = store.load()
    rt0 = (state0.get("roundtables") or {}).get(roundtable_id)
    if not isinstance(rt0, Mapping):
        raise RoundtableError(f"Roundtable not found: {roundtable_id}", code="roundtable_not_found")
    env_map = os.environ if env is None else env
    caller_ident = _resolve_roundtable_caller(
        action="roundtable_reconcile",
        target=roundtable_id,
        state=state0,
        env=env_map,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    _authorize_roundtable_action(
        state=state0, rt=rt0, action="reconcile", caller_ident=caller_ident, env_map=env_map
    )

    reconcile_tasks(store)
    eff_round = int(round_number) if round_number is not None else int(rt0.get("current_round", 1))
    now_dt = _resolve_now_utc(now_fn)

    def _op_rec(state: dict[str, Any]) -> dict[str, Any]:
        rt = state["roundtables"][roundtable_id]
        resolved_items: list[dict[str, Any]] = []
        if resolve_ambiguous is not None:
            now = utc_now_iso()
            for rnd in rt.get("rounds") or []:
                if round_number is not None and int(rnd.get("number", 0)) != int(round_number):
                    continue
                for pid, att_list in (rnd.get("attempts") or {}).items():
                    if participant_id and pid != participant_id:
                        continue
                    for att in att_list:
                        if str(att.get("status") or "") != "ambiguous":
                            continue
                        if resolve_ambiguous == "launched":
                            if not (task_id or att.get("task_id")):
                                raise RoundtableError(
                                    "Resolving ambiguous attempt as 'launched' requires --task-id",
                                    code="missing_task_id",
                                )
                            att["task_id"] = task_id or att.get("task_id")
                            att["status"] = "launched"
                            att["error"] = None
                        else:
                            att["status"] = "failed"
                            att["completed_at"] = now
                            att["error"] = att.get("error") or "reconciled_as_failed"
                        resolved_items.append(
                            {"round": rnd.get("number"), "participant_id": pid, "attempt_no": att.get("attempt_no"), "new_status": att["status"]}
                        )
            if resolved_items and rt.get("status") == "recovery_required":
                rt["status"] = "attention_required"
            rt["revision"] = int(rt.get("revision", 0)) + 1
            rt["updated_at"] = now

        sync = _sync_round_attempts_unlocked(store, state, roundtable_id, eff_round, now_dt=now_dt)
        return {"ok": True, "roundtable_id": roundtable_id, "resolved_ambiguous": resolved_items, "sync": sync}

    return store.mutate(_op_rec)


# ---------------------------------------------------------------------------
# Experiment Proposal / Endorsement / Quorum / Result Recording
# ---------------------------------------------------------------------------


def manage_roundtable_experiment(
    store: StateStore,
    *,
    roundtable_id: str,
    action: str,
    exp_id: str | None = None,
    title: str | None = None,
    what_to_run: str | None = None,
    prediction: str = "",
    decision_rule: str = "",
    cost_eta: str = "unknown",
    by_participant: str | None = None,
    position: str = "endorse",
    reason: str = "",
    task_id: str | None = None,
    work_id: str | None = None,
    result_file: str | Path | None = None,
    result_text: str | None = None,
    summary: str | None = None,
    new_attempt: bool = False,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> dict[str, Any]:
    """Manage roundtable experiment proposals, endorsements/objections, human authorization, quorum, cap, and immutable results."""
    state0 = store.load()
    rt0 = (state0.get("roundtables") or {}).get(roundtable_id)
    if not isinstance(rt0, Mapping):
        raise RoundtableError(f"Roundtable not found: {roundtable_id}", code="roundtable_not_found")
    rt_dir = _rt_dir(store, roundtable_id)
    exp_path = rt_dir / "experiments.json"
    env_map = os.environ if env is None else env

    if action == "list":
        caller_ident = _resolve_roundtable_caller(
            action="roundtable_experiment_list",
            target=roundtable_id,
            resources={"roundtable_id": roundtable_id},
            state=state0,
            env=env_map,
            proc_map=proc_map,
            get_ancestors=get_ancestors,
            cmdline_fn=cmdline_fn,
            ui_verify_fn=ui_verify_fn,
            verified_caller=verified_caller,
        )
        authorize_roundtable_disclosure(
            state=state0,
            rt=rt0,
            action="roundtable_experiment_list",
            caller_ident=caller_ident,
            env_map=env_map,
        )
        experiments = _read_json_optional(exp_path, {})
        return {
            "ok": True,
            "roundtable_id": roundtable_id,
            "quorum": copy.deepcopy(rt0.get("experiment_quorum")),
            "experiments_run_count": int(rt0.get("experiments_run_count", 0)),
            "max_experiments": int((rt0.get("limits") or {}).get("max_experiments", DEFAULT_MAX_EXPERIMENTS)),
            "experiments": [copy.deepcopy(v) for _, v in sorted(experiments.items())],
        }

    auth_action = "experiment_authorize" if action == "authorize" else "experiment"
    caller_ident = _resolve_roundtable_caller(
        action=f"roundtable_experiment_{action}",
        target=roundtable_id,
        content_digest=(
            compute_content_digest([roundtable_id, str(exp_id or ""), str(reason or "")])
            if action == "authorize"
            else ""
        ),
        resources={"roundtable_id": roundtable_id, "action": action, "exp_id": exp_id},
        state=state0,
        env=env_map,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    _authorize_roundtable_action(
        state=state0, rt=rt0, action=auth_action, caller_ident=caller_ident, env_map=env_map
    )

    def _op_exp(state: dict[str, Any]) -> dict[str, Any]:
        rt = state["roundtables"][roundtable_id]
        if str(rt.get("status") or "") in TERMINAL_ROUNDTABLE_STATUSES:
            raise RoundtableError(
                f"Cannot modify experiments on {rt.get('status')} roundtable {roundtable_id}",
                code=f"roundtable_{rt.get('status')}",
            )
        events = _load_ledger_events(rt_dir)
        derived = _recompute_derived_ledgers_unlocked(rt_dir, rt, events=events)
        experiments: dict[str, dict[str, Any]] = derived["experiments"]
        all_participants = list(rt.get("participants") or [])
        host_pid = str((rt.get("host") or {}).get("participant_id") or "host")
        reviewer_ids = list((rt.get("reviewers") or {}).keys())
        quorum_cfg = rt.get("experiment_quorum") or {}
        max_exps = int((rt.get("limits") or {}).get("max_experiments", DEFAULT_MAX_EXPERIMENTS))
        cur_r = int(rt.get("current_round", 1))
        cur_rnd = _get_round_entry(rt, cur_r)
        cli_phase = 2 if _is_round_started(cur_rnd) else 0
        now = utc_now_iso()

        # Principle 1: --by is NEVER an identity credential; host acts ONLY as itself!
        if action in ("propose", "endorse"):
            if isinstance(by_participant, str) and by_participant.strip() and by_participant.strip() != host_pid:
                raise RoundtableError(
                    f"Proxy voting via --by {by_participant.strip()!r} is forbidden: "
                    f"the host ({host_pid!r}) may act only as itself; "
                    "reviewer experiment proposals and endorsements must come from their own accepted structured responses.",
                    code="proxy_vote_forbidden",
                    details={"requested_by": by_participant.strip(), "host": host_pid, "action": action},
                )
        actor = host_pid

        if action == "propose":
            wtr = str(what_to_run or "").strip()
            ttl = str(title or wtr[:80]).strip()
            if not wtr and not ttl:
                raise RoundtableError("Provide --what-to-run (and/or --title) to propose an experiment", code="invalid_argument")
            used_eids = set(experiments.keys()) | set((events.get("assigned_exp_ids") or {}).values())
            if exp_id and str(exp_id).strip():
                eid = str(exp_id).strip()
                if eid in experiments:
                    raise RoundtableError(f"Experiment ID already exists: {eid!r}", code="duplicate_experiment_id")
            else:
                next_idx = 1
                while f"E-{next_idx:02d}" in used_eids:
                    next_idx += 1
                eid = f"E-{next_idx:02d}"
            prop_sha = _experiment_proposal_sha256(
                exp_id=eid,
                version=1,
                title=ttl or wtr[:80],
                what_to_run=wtr or ttl,
                prediction=str(prediction or "").strip(),
                decision_rule=str(decision_rule or "").strip(),
                cost_eta=str(cost_eta or "unknown").strip(),
            )
            events.setdefault("experiment_proposals", []).append(
                {
                    "seq": _next_event_seq(events),
                    "id": eid,
                    "version": 1,
                    "proposal_sha256": prop_sha,
                    "title": ttl or wtr[:80],
                    "what_to_run": wtr or ttl,
                    "prediction": str(prediction or "").strip(),
                    "decision_rule": str(decision_rule or "").strip(),
                    "cost_eta": str(cost_eta or "unknown").strip(),
                    "proposed_by": actor,
                    "proposed_round": cur_r,
                    "phase": cli_phase,
                    "source": "host_cli",
                    "created_at": now,
                }
            )
            derived2 = _recompute_derived_ledgers_unlocked(rt_dir, rt, events=events)
            rec = derived2["experiments"][eid]
            # If the current round has not started yet, include this pre-start proposal in its unstarted packet.
            # Once a round starts, packet.json is permanently frozen and never modified.
            if cur_rnd is not None and not _is_round_started(cur_rnd):
                pkt_path = _round_dir(rt_dir, cur_r) / "packet.json"
                pkt_obj = _read_json_optional(pkt_path, None)
                if isinstance(pkt_obj, dict):
                    pkt_obj.pop("packet_sha256", None)
                    pkt_obj.pop("packet_bytes", None)
                    pkt_obj["experiments"] = [
                        copy.deepcopy(dict(e)) for _, e in sorted(derived2["experiments"].items())
                    ]
                    pkt_bytes = json_byte_size(pkt_obj)
                    pkt_obj["packet_bytes"] = pkt_bytes
                    pkt_obj["packet_sha256"] = sha256_json(pkt_obj)
                    atomic_write_json(pkt_path, pkt_obj)
                    cur_rnd["packet_sha256"] = pkt_obj["packet_sha256"]
                    cur_rnd["packet_bytes"] = pkt_bytes
            q_met, e_cnt, req_cnt = _evaluate_experiment_quorum(rec, quorum_cfg, reviewer_ids, all_participants)
            rt["revision"] = int(rt.get("revision", 0)) + 1
            rt["updated_at"] = now
            return {
                "ok": True,
                "roundtable_id": roundtable_id,
                "experiment": rec,
                "quorum_met": q_met,
                "endorser_count": e_cnt,
                "required_count": req_cnt,
                "suggested_outcome_if_unendorsed": None if q_met else "evidence_needed",
            }

        if action == "endorse":
            if not exp_id or exp_id not in experiments:
                raise RoundtableError(f"Experiment not found: {exp_id!r}", code="experiment_not_found")
            pos = str(position or "endorse").strip().lower()
            if pos not in VALID_EXPERIMENT_POSITIONS:
                raise RoundtableError(
                    f"Invalid position {position!r}; expected 'endorse' or 'object'",
                    code="invalid_argument",
                )
            cur_exp = experiments[exp_id]
            events.setdefault("experiment_positions", []).append(
                {
                    "seq": _next_event_seq(events),
                    "exp_id": exp_id,
                    "exp_version": int(cur_exp.get("version", 1)),
                    "proposal_sha256": cur_exp.get("proposal_sha256"),
                    "participant_id": actor,
                    "position": pos,
                    "reason": str(reason or "").strip(),
                    "round": cur_r,
                    "phase": cli_phase,
                    "at": now,
                }
            )
            derived2 = _recompute_derived_ledgers_unlocked(rt_dir, rt, events=events)
            rec = derived2["experiments"][exp_id]
            q_met, e_cnt, req_cnt = _evaluate_experiment_quorum(rec, quorum_cfg, reviewer_ids, all_participants)
            rt["revision"] = int(rt.get("revision", 0)) + 1
            rt["updated_at"] = now
            return {
                "ok": True,
                "roundtable_id": roundtable_id,
                "experiment": rec,
                "quorum_met": q_met,
                "endorser_count": e_cnt,
                "required_count": req_cnt,
                "suggested_outcome_if_unendorsed": None if q_met else "evidence_needed",
            }

        if action == "authorize":
            if not exp_id or exp_id not in experiments:
                raise RoundtableError(f"Experiment not found: {exp_id!r}", code="experiment_not_found")
            clean_reason = str(reason or "").strip()
            if not clean_reason:
                raise RoundtableError("--reason is required for experiment authorization (quote the user's request when relaying)", code="missing_reason")
            events.setdefault("experiment_authorizations", []).append(
                {
                    "seq": _next_event_seq(events),
                    "exp_id": exp_id,
                    "authorized_by": caller_ident.caller,
                    "via": "human" if caller_ident.caller == "human" else "host_relay",
                    "caller_source": caller_ident.source,
                    "reason": clean_reason,
                    "at": now,
                }
            )
            derived2 = _recompute_derived_ledgers_unlocked(rt_dir, rt, events=events)
            rec = derived2["experiments"][exp_id]
            q_met, e_cnt, req_cnt = _evaluate_experiment_quorum(rec, quorum_cfg, reviewer_ids, all_participants)
            rt["revision"] = int(rt.get("revision", 0)) + 1
            rt["updated_at"] = now
            return {
                "ok": True,
                "roundtable_id": roundtable_id,
                "experiment": rec,
                "user_authorized": True,
                "quorum_met": q_met,
                "endorser_count": e_cnt,
                "required_count": req_cnt,
                "counts_toward_quorum": False,
                "counts_toward_agreement": False,
            }

        if action in ("record-dispatch", "record-result"):
            if not exp_id or exp_id not in experiments:
                raise RoundtableError(f"Experiment not found: {exp_id!r}", code="experiment_not_found")
            rec = experiments[exp_id]
            q_met, e_cnt, req_cnt = _evaluate_experiment_quorum(rec, quorum_cfg, reviewer_ids, all_participants)
            user_auth_ok = bool((rec.get("user_authorization") or {}).get("authorized"))
            if not q_met and not user_auth_ok:
                raise RoundtableError(
                    f"Experiment {exp_id} has not reached quorum ({e_cnt}/{req_cnt}, mode={quorum_cfg.get('mode')}) "
                    "and has no human authorization; cannot run without quorum (outcome should be 'evidence_needed').",
                    code="experiment_quorum_not_met",
                    details={
                        "exp_id": exp_id,
                        "endorsers": rec.get("endorsers"),
                        "endorser_count": e_cnt,
                        "required_count": req_cnt,
                        "quorum_mode": quorum_cfg.get("mode"),
                        "suggested_outcome": "evidence_needed",
                    },
                )

            exec_events: list[dict[str, Any]] = events.setdefault("experiment_executions", [])
            exp_execs = [ex for ex in exec_events if str(ex.get("exp_id") or "") == exp_id]
            exp_execs.sort(key=lambda x: (int(x.get("attempt_no", 1)), int(x.get("seq", 0))))
            latest_ex = exp_execs[-1] if exp_execs else None
            run_count = int(rt.get("experiments_run_count", 0))
            clean_tid = str(task_id).strip() if isinstance(task_id, str) and task_id.strip() else None
            clean_wid = str(work_id).strip() if isinstance(work_id, str) and work_id.strip() else None

            if action == "record-dispatch":
                if latest_ex is not None and not new_attempt:
                    raise RoundtableError(
                        f"Experiment {exp_id} already has counted execution attempt #{latest_ex.get('attempt_no')} "
                        f"(status={latest_ex.get('status')!r}). Re-dispatching or rebinding a counted execution is forbidden; "
                        "pass --new-attempt to start a new counted attempt.",
                        code="experiment_already_dispatched",
                        details={
                            "exp_id": exp_id,
                            "attempt_no": latest_ex.get("attempt_no"),
                            "status": latest_ex.get("status"),
                            "task_id": latest_ex.get("task_id"),
                            "work_id": latest_ex.get("work_id"),
                        },
                    )
                if run_count >= max_exps:
                    raise RoundtableError(
                        f"Experiment cap reached ({run_count}/{max_exps}); human extension required to run more experiments.",
                        code="experiment_cap_reached",
                        details={"experiments_run_count": run_count, "max_experiments": max_exps},
                    )

                # Finding 7: require a valid unique task binding (or an unambiguous work_id -> 1 task)
                tasks_map = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
                works_map = state.get("works") if isinstance(state.get("works"), Mapping) else {}
                if not clean_tid and not clean_wid:
                    raise RoundtableError(
                        "record-dispatch requires a valid --task-id or an unambiguous --work-id binding to a dispatched task.",
                        code="experiment_task_binding_required",
                        details={"exp_id": exp_id},
                    )

                resolved_tid = clean_tid
                resolved_wid = clean_wid
                if resolved_tid:
                    trec = tasks_map.get(resolved_tid)
                    if not isinstance(trec, Mapping):
                        raise RoundtableError(
                            f"Cannot bind experiment {exp_id} to unknown task_id {resolved_tid!r}.",
                            code="experiment_task_not_found",
                            details={"exp_id": exp_id, "task_id": resolved_tid},
                        )
                    t_wid = str(trec.get("work_id") or "").strip() or None
                    if resolved_wid:
                        wrec = works_map.get(resolved_wid)
                        in_work_rounds = (
                            isinstance(wrec, Mapping)
                            and resolved_tid in (wrec.get("round_ids") or [])
                        )
                        if t_wid and t_wid != resolved_wid and not in_work_rounds:
                            raise RoundtableError(
                                f"Task {resolved_tid!r} belongs to work {t_wid!r}, not {resolved_wid!r}.",
                                code="experiment_work_task_mismatch",
                                details={
                                    "exp_id": exp_id,
                                    "task_id": resolved_tid,
                                    "work_id": resolved_wid,
                                    "task_work_id": t_wid,
                                },
                            )
                    elif t_wid:
                        resolved_wid = t_wid
                else:
                    assert resolved_wid is not None
                    single_tid, cand_tids = _resolve_work_id_unambiguously(
                        resolved_wid, tasks_map, works_map
                    )
                    if not cand_tids:
                        raise RoundtableError(
                            f"Cannot resolve work_id {resolved_wid!r} to any task in state.",
                            code="experiment_work_not_found",
                            details={"exp_id": exp_id, "work_id": resolved_wid},
                        )
                    if single_tid is None:
                        raise RoundtableError(
                            f"work_id {resolved_wid!r} maps to multiple attempts ({', '.join(cand_tids)}); "
                            "pass an explicit --task-id to bind one specific attempt.",
                            code="experiment_work_ambiguous",
                            details={
                                "exp_id": exp_id,
                                "work_id": resolved_wid,
                                "candidate_task_ids": cand_tids,
                            },
                        )
                    resolved_tid = single_tid

                # Reject duplicate task_id already bound to another experiment execution or reviewer attempt
                for prev_ex in exec_events:
                    if str(prev_ex.get("task_id") or "").strip() == resolved_tid:
                        raise RoundtableError(
                            f"Task {resolved_tid!r} is already bound to experiment {prev_ex.get('exp_id')} "
                            f"attempt #{prev_ex.get('attempt_no')}; each dispatched attempt must bind a unique task_id.",
                            code="experiment_task_already_bound",
                            details={
                                "exp_id": exp_id,
                                "task_id": resolved_tid,
                                "existing_exp_id": prev_ex.get("exp_id"),
                                "existing_attempt_no": prev_ex.get("attempt_no"),
                            },
                        )
                for rnd_chk in rt.get("rounds") or []:
                    att_map_chk = rnd_chk.get("attempts") if isinstance(rnd_chk, Mapping) else None
                    if not isinstance(att_map_chk, Mapping):
                        continue
                    for r_pid, r_alist in att_map_chk.items():
                        if not isinstance(r_alist, list):
                            continue
                        for r_att in r_alist:
                            if isinstance(r_att, Mapping) and str(r_att.get("task_id") or "").strip() == resolved_tid:
                                raise RoundtableError(
                                    f"Task {resolved_tid!r} is already bound to reviewer {r_pid!r} round {rnd_chk.get('number')}.",
                                    code="experiment_task_already_bound",
                                    details={
                                        "exp_id": exp_id,
                                        "task_id": resolved_tid,
                                        "existing_participant": r_pid,
                                        "existing_round": rnd_chk.get("number"),
                                    },
                                )

                next_att_no = (int(latest_ex.get("attempt_no", 0)) + 1) if latest_ex is not None else 1
                exec_events.append(
                    {
                        "seq": _next_event_seq(events),
                        "exp_id": exp_id,
                        "attempt_no": next_att_no,
                        "status": "running",
                        "task_id": resolved_tid,
                        "work_id": resolved_wid,
                        "dispatched_at": now,
                        "completed_at": None,
                        "result_path": None,
                        "result_source_path": None,
                        "result_sha256": None,
                        "result_summary": None,
                        "result_text": None,
                        "counted_in_cap": True,
                        "updated_at": now,
                    }
                )
                derived2 = _recompute_derived_ledgers_unlocked(rt_dir, rt, events=events)
                rt["revision"] = int(rt.get("revision", 0)) + 1
                rt["updated_at"] = now
                return {
                    "ok": True,
                    "roundtable_id": roundtable_id,
                    "experiment": derived2["experiments"][exp_id],
                    "attempt_no": next_att_no,
                    "task_id": resolved_tid,
                    "work_id": resolved_wid,
                    "experiments_run_count": rt["experiments_run_count"],
                    "max_experiments": max_exps,
                }

            # action == "record-result"
            raw_res, res_src = _load_text_input(text=result_text, file_path=result_file, label="result")
            res_sha = sha256_text(raw_res)
            exp_dir = rt_dir / "experiments"
            exp_dir.mkdir(parents=True, exist_ok=True)

            if latest_ex is not None and not new_attempt:
                ex_status = str(latest_ex.get("status") or "")
                # Check for forbidden task/work rebinding on an existing counted execution
                if clean_tid and latest_ex.get("task_id") and clean_tid != latest_ex.get("task_id"):
                    raise RoundtableError(
                        f"Cannot rebind task_id on counted experiment {exp_id} attempt #{latest_ex.get('attempt_no')} "
                        f"({latest_ex.get('task_id')!r} -> {clean_tid!r}); pass --new-attempt for a new execution.",
                        code="experiment_task_rebind_forbidden",
                        details={
                            "exp_id": exp_id,
                            "attempt_no": latest_ex.get("attempt_no"),
                            "bound_task_id": latest_ex.get("task_id"),
                            "submitted_task_id": clean_tid,
                        },
                    )
                if clean_wid and latest_ex.get("work_id") and clean_wid != latest_ex.get("work_id"):
                    raise RoundtableError(
                        f"Cannot rebind work_id on counted experiment {exp_id} attempt #{latest_ex.get('attempt_no')} "
                        f"({latest_ex.get('work_id')!r} -> {clean_wid!r}); pass --new-attempt for a new execution.",
                        code="experiment_task_rebind_forbidden",
                        details={
                            "exp_id": exp_id,
                            "attempt_no": latest_ex.get("attempt_no"),
                            "bound_work_id": latest_ex.get("work_id"),
                            "submitted_work_id": clean_wid,
                        },
                    )

                if ex_status == "completed":
                    if latest_ex.get("result_sha256") == res_sha:
                        # Re-registering an identical result is idempotent!
                        return {
                            "ok": True,
                            "idempotent_replay": True,
                            "roundtable_id": roundtable_id,
                            "experiment": rec,
                            "attempt_no": int(latest_ex.get("attempt_no", 1)),
                            "experiments_run_count": rt["experiments_run_count"],
                            "max_experiments": max_exps,
                            "evidence_registered": False,
                        }
                    raise RoundtableError(
                        f"Experiment {exp_id} attempt #{latest_ex.get('attempt_no')} already has an immutable result "
                        f"(sha256={str(latest_ex.get('result_sha256') or '')[:12]}). "
                        "Pass --new-attempt to record a separate re-run that counts against max_experiments.",
                        code="experiment_result_immutable",
                        details={
                            "exp_id": exp_id,
                            "attempt_no": latest_ex.get("attempt_no"),
                            "existing_sha256": latest_ex.get("result_sha256"),
                            "submitted_sha256": res_sha,
                        },
                    )

                # Completing an active 'running' execution attempt (already counted in cap on dispatch)
                att_no = int(latest_ex.get("attempt_no", 1))
                sealed_name = f"{exp_id}_result.md" if att_no == 1 else f"{exp_id}_att{att_no}_result.md"
                sealed_res_path = exp_dir / sealed_name
                _write_text_atomic(sealed_res_path, raw_res)
                res_summary = _summarize_experiment_result(
                    raw_res, summary, max_chars=EXPERIMENT_RESULT_SUMMARY_MAX_CHARS
                )
                if clean_tid and not latest_ex.get("task_id"):
                    latest_ex["task_id"] = clean_tid
                if clean_wid and not latest_ex.get("work_id"):
                    latest_ex["work_id"] = clean_wid
                latest_ex["status"] = "completed"
                latest_ex["result_path"] = str(sealed_res_path)
                latest_ex["result_source_path"] = res_src
                latest_ex["result_sha256"] = res_sha
                latest_ex["result_text"] = None
                latest_ex["result_summary"] = res_summary
                latest_ex["completed_at"] = now
                latest_ex["updated_at"] = now
            else:
                # Fresh execution (either first direct record-result or explicit --new-attempt re-run) -> counts against cap!
                if run_count >= max_exps:
                    raise RoundtableError(
                        f"Experiment cap reached ({run_count}/{max_exps}); human extension required to run more experiments.",
                        code="experiment_cap_reached",
                        details={"experiments_run_count": run_count, "max_experiments": max_exps},
                    )
                att_no = (int(latest_ex.get("attempt_no", 0)) + 1) if latest_ex is not None else 1
                sealed_name = f"{exp_id}_result.md" if att_no == 1 else f"{exp_id}_att{att_no}_result.md"
                sealed_res_path = exp_dir / sealed_name
                _write_text_atomic(sealed_res_path, raw_res)
                res_summary = _summarize_experiment_result(
                    raw_res, summary, max_chars=EXPERIMENT_RESULT_SUMMARY_MAX_CHARS
                )
                exec_events.append(
                    {
                        "seq": _next_event_seq(events),
                        "exp_id": exp_id,
                        "attempt_no": att_no,
                        "status": "completed",
                        "task_id": clean_tid,
                        "work_id": clean_wid,
                        "dispatched_at": now,
                        "completed_at": now,
                        "result_path": str(sealed_res_path),
                        "result_source_path": res_src,
                        "result_sha256": res_sha,
                        "result_summary": res_summary,
                        "result_text": None,
                        "counted_in_cap": True,
                        "updated_at": now,
                    }
                )

            # Register result by reference into append-only base_evidence so next round's packet
            # carries path + sha256 + short summary (never copying the full file verbatim).
            res_summary_eff = _summarize_experiment_result(
                raw_res, summary, max_chars=EXPERIMENT_RESULT_SUMMARY_MAX_CHARS
            )
            base_ev = events.setdefault("base_evidence", [])
            _register_evidence_item(
                base_ev,
                ref=f"experiment:{exp_id}:{sealed_res_path.name}",
                source="experiment",
                basis="experiment",
                summary=res_summary_eff,
                content=None,
                exp_id=exp_id,
                sha256_val=res_sha,
                result_path=str(sealed_res_path),
            )
            derived2 = _recompute_derived_ledgers_unlocked(rt_dir, rt, events=events)
            rt["revision"] = int(rt.get("revision", 0)) + 1
            rt["updated_at"] = now
            return {
                "ok": True,
                "roundtable_id": roundtable_id,
                "experiment": derived2["experiments"][exp_id],
                "attempt_no": att_no,
                "experiments_run_count": rt["experiments_run_count"],
                "max_experiments": max_exps,
                "evidence_registered": True,
            }

        raise RoundtableError(f"Unsupported experiment action: {action!r}", code="invalid_argument")

    return store.mutate(_op_exp)


# ---------------------------------------------------------------------------
# List, Inspect/Status, Export
# ---------------------------------------------------------------------------


def list_roundtables(
    store: StateStore,
    *,
    status_filter: str | None = None,
    card_id: str | None = None,
) -> dict[str, Any]:
    """List roundtables from StateStore operational index."""
    state = store.load()
    rts = state.get("roundtables") if isinstance(state.get("roundtables"), Mapping) else {}
    items: list[dict[str, Any]] = []
    for rt_id, rt in sorted(rts.items(), key=lambda kv: str((kv[1] or {}).get("created_at") or ""), reverse=True):
        if not isinstance(rt, Mapping):
            continue
        if status_filter and str(rt.get("status") or "") != status_filter:
            continue
        if card_id and rt.get("card_id") != card_id:
            continue
        limits = rt.get("limits") or {}
        items.append(
            {
                "roundtable_id": str(rt_id),
                "title": rt.get("title"),
                "card_id": rt.get("card_id"),
                "status": rt.get("status"),
                "outcome": rt.get("outcome"),
                "current_round": rt.get("current_round"),
                "max_rounds": limits.get("max_rounds"),
                "participant_count": len(rt.get("participants") or []),
                "participants": list(rt.get("participants") or []),
                "open_blockers": int(rt.get("open_blockers", 0)),
                "external_attempts_used": int(rt.get("external_attempts_used", 0)),
                "max_external_attempts": limits.get("max_external_attempts"),
                "experiments_run_count": int(rt.get("experiments_run_count", 0)),
                "max_experiments": limits.get("max_experiments"),
                "created_at": rt.get("created_at"),
                "updated_at": rt.get("updated_at"),
            }
        )
    return {"ok": True, "count": len(items), "roundtables": items}


def inspect_roundtable(
    store: StateStore,
    *,
    roundtable_id: str,
    sync: bool = True,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    now_fn: Callable[[], datetime] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> dict[str, Any]:
    """Return full operational inspection view (statuses, votes matrix, issues, experiments, usage)."""
    state0 = store.load()
    rt0 = (state0.get("roundtables") or {}).get(roundtable_id)
    if not isinstance(rt0, Mapping):
        raise RoundtableError(f"Roundtable not found: {roundtable_id}", code="roundtable_not_found")
    env_map = os.environ if env is None else env
    caller_ident = _resolve_roundtable_caller(
        action="roundtable_inspect",
        target=roundtable_id,
        resources={"no_sync": not bool(sync), "roundtable_id": roundtable_id},
        state=state0,
        env=env_map,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    authorize_roundtable_disclosure(
        state=state0,
        rt=rt0,
        action="roundtable_inspect",
        caller_ident=caller_ident,
        env_map=env_map,
    )

    now_dt = _resolve_now_utc(now_fn)
    if sync and str(rt0.get("status") or "") not in TERMINAL_ROUNDTABLE_STATUSES:
        cur_r = int(rt0.get("current_round", 1))
        cur_rnd0 = _get_round_entry(rt0, cur_r)
        if cur_rnd0 is not None and _is_round_started(cur_rnd0):
            reconcile_tasks(store)
            store.mutate(
                lambda st: _sync_round_attempts_unlocked(
                    store, st, roundtable_id, cur_r, now_dt=now_dt
                )
            )

    state = store.load()
    rt = state["roundtables"][roundtable_id]
    rt_dir = _rt_dir(store, roundtable_id)
    propositions = _read_json_optional(rt_dir / "propositions.json", {})
    issues = _read_json_optional(rt_dir / "issues.json", {})
    experiments = _read_json_optional(rt_dir / "experiments.json", {})
    evidence = _read_json_optional(rt_dir / "evidence.json", [])
    comments = _read_json_optional(rt_dir / "comments.json", [])

    # Derive truthful per-participant current-round display status (NEVER invent a running host process!)
    cur_r = int(rt.get("current_round", 1))
    cur_rnd = _get_round_entry(rt, cur_r)
    host_pid = str((rt.get("host") or {}).get("participant_id") or "host")
    participant_states: dict[str, dict[str, Any]] = {}
    if cur_rnd is not None:
        h_sealed = bool((cur_rnd.get("host_answer") or {}).get("sealed"))
        if str(rt.get("status") or "") in TERMINAL_ROUNDTABLE_STATUSES:
            h_state = "finished" if rt.get("status") == "finished" else "stopped"
        elif not h_sealed:
            h_state = "awaiting_answer"
        elif str(cur_rnd.get("status") or "") == "round_complete":
            h_state = "reviewing_results"
        else:
            h_state = "submitted"
        participant_states[host_pid] = {
            "participant_id": host_pid,
            "role": "host",
            "cli": (rt.get("host") or {}).get("cli"),
            "state": h_state,
            "sealed": h_sealed,
        }
        tasks_map = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
        for pid, rcfg in (rt.get("reviewers") or {}).items():
            att_list = (cur_rnd.get("attempts") or {}).get(pid) or []
            if not att_list:
                r_state = "pending"
                tid = None
                wid = None
            else:
                latest = att_list[-1]
                tid = latest.get("task_id")
                wid = latest.get("work_id")
                ast = str(latest.get("status") or "pending")
                if ast in ("launched", "launching") and tid and isinstance(tasks_map.get(tid), Mapping):
                    t_st = str(tasks_map[tid].get("status") or "running")
                    dl_dt = _parse_iso_utc(tasks_map[tid].get("deadline_at"))
                    if t_st in ("running", "queued") and dl_dt is not None and now_dt >= dl_dt:
                        r_state = "overdue"
                    else:
                        r_state = t_st
                else:
                    r_state = ast
            participant_states[pid] = {
                "participant_id": pid,
                "role": "reviewer",
                "cli": rcfg.get("cli"),
                "model": (rcfg.get("target_snapshot") or {}).get("resolvedModel"),
                "state": r_state,
                "attempts": len(att_list),
                "task_id": tid,
                "work_id": wid,
                "warnings": list(rcfg.get("warnings") or []),
            }

    # Latest round structured responses & warnings (including unexplained revisions)
    latest_responses = (
        _read_json_optional(_round_dir(rt_dir, cur_r) / "responses.json", {})
        if cur_rnd is not None
        else {}
    )
    unexplained_revisions: list[dict[str, Any]] = []
    for rnd in rt.get("rounds") or []:
        rno = int(rnd.get("number", 0))
        rmap = _read_json_optional(_round_dir(rt_dir, rno) / "responses.json", {})
        for pid_r, presp in rmap.items():
            if isinstance(presp, Mapping):
                for ur in presp.get("unexplained_revisions") or []:
                    unexplained_revisions.append(dict(ur))

    usage = compute_roundtable_usage(
        store, rt, state=state, config_dir=config_dir, env=env, now=now_dt
    )
    agreement_preview_unmet = _validate_agreement_conditions(
        rt=rt,
        rt_dir=rt_dir,
        outcome="agreed",
        propositions=propositions,
        issues=issues,
    )

    consec_stall = int((rt.get("counters") or {}).get("consecutive_stall_rounds", 0))
    stall_limit = int((rt.get("limits") or {}).get("stall_rounds_limit", DEFAULT_STALL_ROUNDS_LIMIT))

    return {
        "ok": True,
        "roundtable_id": roundtable_id,
        "roundtable": copy.deepcopy(rt),
        "participant_states": participant_states,
        "propositions": propositions,
        "issues": issues,
        "experiments": experiments,
        "evidence": evidence,
        "comments": comments,
        "latest_responses": latest_responses,
        "unexplained_revisions": unexplained_revisions,
        "agreement_eligible": len(agreement_preview_unmet) == 0,
        "agreement_unmet_conditions": agreement_preview_unmet,
        "stall": {
            "consecutive_stall_rounds": consec_stall,
            "stall_rounds_limit": stall_limit,
            "stalled": consec_stall >= stall_limit,
        },
        "usage": usage,
    }


def export_roundtable(
    store: StateStore,
    *,
    roundtable_id: str,
    fmt: str = "markdown",
    output_path: str | Path | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    now_fn: Callable[[], datetime] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> dict[str, Any]:
    """Export complete roundtable report in Markdown or JSON."""
    norm_fmt = str(fmt or "markdown").strip().lower()
    if norm_fmt not in ("markdown", "md", "json"):
        raise RoundtableError(f"Unsupported export format {fmt!r}; expected 'markdown' or 'json'", code="invalid_argument")
    canon_fmt = "json" if norm_fmt == "json" else "markdown"

    state0 = store.load()
    rt0 = (state0.get("roundtables") or {}).get(roundtable_id)
    if not isinstance(rt0, Mapping):
        raise RoundtableError(f"Roundtable not found: {roundtable_id}", code="roundtable_not_found")
    env_map = os.environ if env is None else env
    caller_ident = _resolve_roundtable_caller(
        action="roundtable_export",
        target=roundtable_id,
        resources={"format": canon_fmt, "roundtable_id": roundtable_id},
        state=state0,
        env=env_map,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    authorize_roundtable_disclosure(
        state=state0,
        rt=rt0,
        action="roundtable_export",
        caller_ident=caller_ident,
        env_map=env_map,
    )

    insp = inspect_roundtable(
        store,
        roundtable_id=roundtable_id,
        sync=True,
        config_dir=config_dir,
        env=env_map,
        now_fn=now_fn,
        verified_caller=caller_ident,
    )
    rt = insp["roundtable"]
    rt_dir = _rt_dir(store, roundtable_id)
    charter_text = (rt_dir / "charter.md").read_text(encoding="utf-8-sig") if (rt_dir / "charter.md").is_file() else ""
    conc_path = rt_dir / "conclusion.md"
    conc_text = conc_path.read_text(encoding="utf-8-sig") if conc_path.is_file() else None

    round_responses: dict[int, dict[str, Any]] = {}
    for rnd in rt.get("rounds") or []:
        rno = int(rnd.get("number", 0))
        round_responses[rno] = _read_json_optional(_round_dir(rt_dir, rno) / "responses.json", {})

    if norm_fmt == "json":
        payload_obj = {
            "roundtable": rt,
            "charter": charter_text,
            "conclusion": conc_text,
            "propositions": insp["propositions"],
            "issues": insp["issues"],
            "experiments": insp["experiments"],
            "evidence": insp["evidence"],
            "comments": insp["comments"],
            "round_responses": {str(k): v for k, v in round_responses.items()},
            "usage": insp["usage"],
        }
        rendered = json.dumps(payload_obj, ensure_ascii=False, indent=2) + "\n"
    else:
        rendered = render_export_markdown(
            rt_record=rt,
            charter_text=charter_text,
            propositions=insp["propositions"],
            issues=insp["issues"],
            evidence=insp["evidence"],
            experiments=insp["experiments"],
            comments=insp["comments"],
            round_responses=round_responses,
            usage_summary=insp["usage"],
            conclusion_text=conc_text,
        )

    written_path: str | None = None
    if output_path is not None and str(output_path).strip():
        out_p = Path(str(output_path).strip()).expanduser().resolve()
        _write_text_atomic(out_p, rendered)
        written_path = str(out_p)
    else:
        default_out = rt_dir / ("export.json" if norm_fmt == "json" else "export.md")
        _write_text_atomic(default_out, rendered)
        written_path = str(default_out)

    return {
        "ok": True,
        "roundtable_id": roundtable_id,
        "format": "json" if norm_fmt == "json" else "markdown",
        "output_path": written_path,
        "sha256": sha256_text(rendered),
        "content": rendered,
    }


# ---------------------------------------------------------------------------
# CLI Subparser Registration & Command Handler
# ---------------------------------------------------------------------------


def register_roundtable_subparser(
    subparsers: Any,
    parents: Sequence[Any] | None = None,
) -> Any:
    """Register 'hub roundtable ...' subcommands on an argparse subparsers object."""
    if parents is None:
        common = argparse.ArgumentParser(add_help=False)
        common.add_argument("--state-dir", default=argparse.SUPPRESS)
        common.add_argument("--config-dir", default=argparse.SUPPRESS)
        common.add_argument("--json", action="store_true", default=argparse.SUPPRESS)
        eff_parents: list[Any] = [common]
    else:
        eff_parents = list(parents)

    p_rt = subparsers.add_parser(
        "roundtable",
        parents=eff_parents,
        help="Multi-party synchronous roundtable orchestration",
    )
    rt_sub = p_rt.add_subparsers(dest="roundtable_cmd", required=True)

    # create
    p_cr = rt_sub.add_parser("create", parents=eff_parents, help="Create a roundtable (launches nothing)")
    p_cr.add_argument("--title", required=True)
    ch_grp = p_cr.add_mutually_exclusive_group(required=True)
    ch_grp.add_argument("--charter-file", default=None)
    ch_grp.add_argument("--charter-text", default=None)
    p_cr.add_argument("--participants", default=None, help="Comma-separated reviewer targets (e.g. codex,agy)")
    p_cr.add_argument("--participant", action="append", default=[], help="Repeatable reviewer spec (target, key=val, or JSON)")
    p_cr.add_argument("--participants-file", default=None, help="JSON array of reviewer participant objects")
    p_cr.add_argument("--cwd", default=None)
    p_cr.add_argument("--card", default=None)
    p_cr.add_argument("--host-cli", default=None)
    p_cr.add_argument("--host-id", default=None)
    p_cr.add_argument("--host-session", default=None)
    p_cr.add_argument("--evidence-file", action="append", default=[])
    p_cr.add_argument("--propositions-file", default=None)
    p_cr.add_argument("--propositions-json", default=None)
    p_cr.add_argument("--max-rounds", type=int, default=DEFAULT_MAX_ROUNDS)
    p_cr.add_argument("--max-attempts", type=int, default=None)
    p_cr.add_argument("--max-packet-bytes", type=int, default=None)
    p_cr.add_argument("--max-experiments", type=int, default=DEFAULT_MAX_EXPERIMENTS)
    p_cr.add_argument("--max-concurrent", type=int, default=None)
    p_cr.add_argument("--min-rounds-for-agreement", type=int, default=DEFAULT_MIN_ROUNDS_FOR_AGREEMENT)
    p_cr.add_argument("--stall-rounds-limit", type=int, default=DEFAULT_STALL_ROUNDS_LIMIT)
    p_cr.add_argument("--quorum-mode", choices=QUORUM_MODES, default="majority")
    p_cr.add_argument("--quorum-count", type=int, default=None)

    # brief
    p_br = rt_sub.add_parser("brief", parents=eff_parents, help="Print frozen brief for round N")
    p_br.add_argument("roundtable_id")
    p_br.add_argument("--round", dest="round_number", type=int, default=None)
    p_br.add_argument("--participant", default=None)

    # start
    p_st = rt_sub.add_parser("start", parents=eff_parents, help="Seal host answer and dispatch reviewers")
    p_st.add_argument("roundtable_id")
    p_st.add_argument("--round", dest="round_number", type=int, default=None)
    ha_grp = p_st.add_mutually_exclusive_group(required=True)
    ha_grp.add_argument("--host-answer-file", default=None)
    ha_grp.add_argument("--host-answer-text", default=None)
    p_st.add_argument("--eta", default=None)
    p_st.add_argument("--target-change", choices=("keep_snapshot", "accept_current"), default=None)

    # wait
    p_wt = rt_sub.add_parser("wait", parents=eff_parents, help="Wait for all reviewers in round N")
    p_wt.add_argument("roundtable_id")
    p_wt.add_argument("--round", dest="round_number", type=int, default=None)
    p_wt.add_argument("--timeout", type=float, default=600.0)
    p_wt.add_argument("--poll-interval", type=float, default=0.5)

    # read
    p_rd = rt_sub.add_parser("read", parents=eff_parents, help="Read complete sealed answers for round N")
    p_rd.add_argument("roundtable_id")
    p_rd.add_argument("--round", dest="round_number", type=int, default=None)
    p_rd.add_argument("--participant", default=None)

    # issues
    p_is = rt_sub.add_parser("issues", parents=eff_parents, help="Inspect or link merged issue ledger")
    p_is.add_argument("roundtable_id")
    p_is.add_argument("--status", default=None)
    p_is.add_argument("--merge", default=None)
    p_is.add_argument("--into", default=None)
    p_is.add_argument("--resolve", default=None)
    p_is.add_argument("--by", default=None)
    p_is.add_argument("--reason", default="")

    # comment
    p_cm = rt_sub.add_parser("comment", parents=eff_parents, help="Add a comment entering the next round")
    p_cm.add_argument("roundtable_id")
    cm_grp = p_cm.add_mutually_exclusive_group(required=True)
    cm_grp.add_argument("--text", default=None)
    cm_grp.add_argument("--file", dest="file_path", default=None)
    p_cm.add_argument("--author", default=None)

    # prepare
    p_pr = rt_sub.add_parser("prepare", parents=eff_parents, help="Freeze canonical packet for round N >= 2")
    p_pr.add_argument("roundtable_id")
    p_pr.add_argument("--round", dest="round_number", type=int, required=True)
    p_pr.add_argument("--propositions-file", default=None)
    p_pr.add_argument("--propositions-json", default=None)
    p_pr.add_argument("--comment", default=None)
    p_pr.add_argument("--comment-file", default=None)
    p_pr.add_argument("--evidence-file", action="append", default=[])
    p_pr.add_argument("--reason", default=None)
    p_pr.add_argument("--allow-incomplete", action="store_true", default=False)
    p_pr.add_argument("--allow-large-packet", action="store_true", default=False)

    # finish
    p_fn = rt_sub.add_parser("finish", parents=eff_parents, help="Close roundtable with validated terminal outcome")
    p_fn.add_argument("roundtable_id")
    p_fn.add_argument("--outcome", required=True, choices=ROUNDTABLE_OUTCOMES)
    p_fn.add_argument("--report-file", default=None)
    p_fn.add_argument("--report-text", default=None)
    p_fn.add_argument("--propositions-file", default=None)
    p_fn.add_argument("--propositions-json", default=None)

    # stop
    p_sp = rt_sub.add_parser("stop", parents=eff_parents, help="Stop roundtable and prevent further dispatch")
    p_sp.add_argument("roundtable_id")
    p_sp.add_argument("--reason", default="")
    p_sp.add_argument("--cancel-running", action="store_true", default=False)

    # retry
    p_ry = rt_sub.add_parser("retry", parents=eff_parents, help="Targeted retry of one reviewer using frozen packet")
    p_ry.add_argument("roundtable_id")
    p_ry.add_argument("--round", dest="round_number", type=int, required=True)
    p_ry.add_argument("--participant", required=True)
    p_ry.add_argument("--eta", default=None)
    p_ry.add_argument("--reason", default=None)
    p_ry.add_argument("--target-change", choices=("keep_snapshot", "accept_current"), default=None)

    # export
    p_ex = rt_sub.add_parser("export", parents=eff_parents, help="Export full roundtable report")
    p_ex.add_argument("roundtable_id")
    p_ex.add_argument("--format", dest="fmt", choices=("markdown", "md", "json"), default="markdown")
    p_ex.add_argument("--output", default=None)

    # list
    p_ls = rt_sub.add_parser("list", parents=eff_parents, help="List roundtables")
    p_ls.add_argument("--status", default=None)
    p_ls.add_argument("--card", default=None)

    # inspect / status
    for cmd_name, help_txt in (
        ("inspect", "Inspect full roundtable state, votes, issues, experiments, and usage"),
        ("status", "Alias for inspect"),
    ):
        p_in = rt_sub.add_parser(cmd_name, parents=eff_parents, help=help_txt)
        p_in.add_argument("roundtable_id")
        p_in.add_argument("--no-sync", action="store_true", default=False)

    # extend (human, or host relaying the user's request)
    p_xt = rt_sub.add_parser("extend", parents=eff_parents, help="Extend limits (verified human, or bound host relaying the user's request)")
    p_xt.add_argument("roundtable_id")
    p_xt.add_argument("--add-rounds", type=int, default=0)
    p_xt.add_argument("--add-attempts", type=int, default=0)
    p_xt.add_argument("--add-experiments", type=int, default=0)
    p_xt.add_argument("--max-packet-bytes", type=int, default=None)
    p_xt.add_argument("--reason", required=True)

    # detach
    p_dt = rt_sub.add_parser("detach", parents=eff_parents, help="Detach/invalidate a member task for manual intervention")
    p_dt.add_argument("roundtable_id")
    p_dt.add_argument("--participant", default=None)
    p_dt.add_argument("--round", dest="round_number", type=int, default=None)
    p_dt.add_argument("--task-id", default=None)
    p_dt.add_argument("--reason", default="")

    # reconcile
    p_rc = rt_sub.add_parser("reconcile", parents=eff_parents, help="Reconcile ambiguous launches or task state")
    p_rc.add_argument("roundtable_id")
    p_rc.add_argument("--round", dest="round_number", type=int, default=None)
    p_rc.add_argument("--participant", default=None)
    p_rc.add_argument("--resolve-ambiguous", choices=("failed", "launched"), default=None)
    p_rc.add_argument("--task-id", default=None)

    # experiment
    p_ep = rt_sub.add_parser("experiment", parents=eff_parents, help="Manage roundtable experiments and quorum")
    ep_sub = p_ep.add_subparsers(dest="experiment_cmd", required=True)

    p_ep_ls = ep_sub.add_parser("list", parents=eff_parents)
    p_ep_ls.add_argument("roundtable_id")

    p_ep_pr = ep_sub.add_parser("propose", parents=eff_parents)
    p_ep_pr.add_argument("roundtable_id")
    p_ep_pr.add_argument("--exp-id", default=None)
    p_ep_pr.add_argument("--title", default=None)
    p_ep_pr.add_argument("--what-to-run", required=True)
    p_ep_pr.add_argument("--prediction", default="")
    p_ep_pr.add_argument("--decision-rule", default="")
    p_ep_pr.add_argument("--cost-eta", default="unknown")
    p_ep_pr.add_argument("--by", default=None)

    p_ep_en = ep_sub.add_parser("endorse", parents=eff_parents)
    p_ep_en.add_argument("roundtable_id")
    p_ep_en.add_argument("--exp-id", required=True)
    p_ep_en.add_argument("--by", default=None)
    p_ep_en.add_argument("--position", choices=("endorse", "object"), default="endorse")
    p_ep_en.add_argument("--reason", default="")

    p_ep_au = ep_sub.add_parser("authorize", parents=eff_parents)
    p_ep_au.add_argument("roundtable_id")
    p_ep_au.add_argument("--exp-id", required=True)
    p_ep_au.add_argument("--reason", required=True)

    p_ep_dp = ep_sub.add_parser("record-dispatch", parents=eff_parents)
    p_ep_dp.add_argument("roundtable_id")
    p_ep_dp.add_argument("--exp-id", required=True)
    p_ep_dp.add_argument("--task-id", default=None)
    p_ep_dp.add_argument("--work-id", default=None)
    p_ep_dp.add_argument("--new-attempt", action="store_true", default=False)

    p_ep_rs = ep_sub.add_parser("record-result", parents=eff_parents)
    p_ep_rs.add_argument("roundtable_id")
    p_ep_rs.add_argument("--exp-id", required=True)
    rr_grp = p_ep_rs.add_mutually_exclusive_group(required=True)
    rr_grp.add_argument("--result-file", default=None)
    rr_grp.add_argument("--result-text", default=None)
    p_ep_rs.add_argument("--task-id", default=None)
    p_ep_rs.add_argument("--work-id", default=None)
    p_ep_rs.add_argument("--summary", default=None)
    p_ep_rs.add_argument("--new-attempt", action="store_true", default=False)

    return p_rt


def _emit_rt(payload: Mapping[str, Any], *, as_json: bool, plain: str | None = None) -> None:
    if as_json:
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
    elif plain is not None:
        sys.stdout.write(plain)
        if plain and not plain.endswith("\n"):
            sys.stdout.write("\n")
    else:
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")


def handle_roundtable_command(
    args: Any,
    *,
    store: StateStore | None = None,
    as_json: bool | None = None,
    env: Mapping[str, str] | None = None,
) -> int:
    """Execute parsed 'hub roundtable ...' CLI command."""
    eff_json = bool(getattr(args, "json", False)) if as_json is None else bool(as_json)
    eff_store = store if store is not None else StateStore(getattr(args, "state_dir", None))
    cfg_dir = getattr(args, "config_dir", None)
    rcmd = getattr(args, "roundtable_cmd", None)

    try:
        if rcmd == "create":
            res = create_roundtable(
                eff_store,
                title=args.title,
                charter_text=args.charter_text,
                charter_file=args.charter_file,
                participants_csv=args.participants,
                participant_items=args.participant,
                participants_file=args.participants_file,
                cwd=args.cwd,
                card_id=args.card,
                host_cli=args.host_cli,
                host_id=args.host_id,
                host_session=args.host_session,
                evidence_files=args.evidence_file,
                propositions_file=args.propositions_file,
                propositions_json=args.propositions_json,
                max_rounds=args.max_rounds,
                max_external_attempts=args.max_attempts,
                max_packet_bytes=args.max_packet_bytes,
                max_experiments=args.max_experiments,
                max_concurrent_reviewers=args.max_concurrent,
                min_rounds_for_agreement=args.min_rounds_for_agreement,
                stall_rounds_limit=args.stall_rounds_limit,
                quorum_mode=args.quorum_mode,
                quorum_count=args.quorum_count,
                config_dir=cfg_dir,
                env=env,
            )
            rt = res["roundtable"]
            plain = (
                f"Created roundtable {rt['roundtable_id']} ({rt['title']}) "
                f"participants={','.join(rt['participants'])} "
                f"max_rounds={rt['limits']['max_rounds']} "
                f"max_attempts={rt['limits']['max_external_attempts']}"
            )
            _emit_rt(res, as_json=eff_json, plain=plain)
            return 0

        if rcmd == "brief":
            res = get_roundtable_brief(
                eff_store,
                roundtable_id=args.roundtable_id,
                round_number=args.round_number,
                participant_id=args.participant,
                env=env,
            )
            _emit_rt(res, as_json=eff_json, plain=res["brief"])
            return 0

        if rcmd == "start":
            res = start_roundtable_round(
                eff_store,
                roundtable_id=args.roundtable_id,
                round_number=args.round_number,
                host_answer_file=args.host_answer_file,
                host_answer_text=args.host_answer_text,
                eta=args.eta,
                target_change=args.target_change,
                config_dir=cfg_dir,
                env=env,
            )
            plain = (
                f"Round {res['round']} started for {res['roundtable_id']}: "
                f"dispatched={len(res['dispatched'])}, errors={len(res.get('launch_errors', []))}, "
                f"status={res['status']}"
            )
            _emit_rt(res, as_json=eff_json, plain=plain)
            return 0 if res.get("ok") else 1

        if rcmd == "wait":
            rc, res = wait_roundtable_round(
                eff_store,
                roundtable_id=args.roundtable_id,
                round_number=args.round_number,
                timeout=args.timeout,
                poll_interval=args.poll_interval,
                env=env,
            )
            plain = (
                f"Wait round {res['round']} ({res['roundtable_id']}): status={res['status']} "
                f"completed={len(res.get('completed', []))} pending={len(res.get('pending', []))} "
                f"failed={len(res.get('failed', []))}"
            )
            _emit_rt(res, as_json=eff_json, plain=plain)
            return rc

        if rcmd == "read":
            res = read_roundtable_round(
                eff_store,
                roundtable_id=args.roundtable_id,
                round_number=args.round_number,
                participant_id=args.participant,
                env=env,
            )
            if eff_json:
                _emit_rt(res, as_json=True)
            else:
                chunks: list[str] = []
                for pid, aobj in res["answers"].items():
                    chunks.append(f"=== {pid} (sealed={aobj['sealed']}, chars={aobj['chars']}) ===")
                    chunks.append(aobj["text"] or "(pending)")
                _emit_rt(res, as_json=False, plain="\n\n".join(chunks))
            return 0

        if rcmd == "issues":
            res = list_or_update_roundtable_issues(
                eff_store,
                roundtable_id=args.roundtable_id,
                status_filter=args.status,
                merge_duplicate=args.merge,
                merge_into=args.into,
                resolve_issue_id=args.resolve,
                resolve_by=args.by,
                resolve_reason=args.reason,
                env=env,
            )
            plain = f"Issues for {res['roundtable_id']}: {res['count']} shown, {res['open_blockers']} open blocker(s)"
            _emit_rt(res, as_json=eff_json, plain=plain)
            return 0

        if rcmd == "comment":
            res = add_roundtable_comment(
                eff_store,
                roundtable_id=args.roundtable_id,
                text=args.text,
                file_path=args.file_path,
                author=args.author,
                env=env,
            )
            _emit_rt(res, as_json=eff_json, plain=f"Comment queued for next round of {res['roundtable_id']}")
            return 0

        if rcmd == "prepare":
            res = prepare_roundtable_round(
                eff_store,
                roundtable_id=args.roundtable_id,
                round_number=args.round_number,
                propositions_file=args.propositions_file,
                propositions_json=args.propositions_json,
                comment_text=args.comment,
                comment_file=args.comment_file,
                evidence_files=args.evidence_file,
                reason=args.reason,
                allow_incomplete=bool(args.allow_incomplete),
                allow_large_packet=bool(args.allow_large_packet),
                env=env,
            )
            plain = (
                f"Prepared round {res['round']} for {res['roundtable_id']} "
                f"(packet={res['packet_id']}, bytes={res['packet_bytes']})"
            )
            _emit_rt(res, as_json=eff_json, plain=plain)
            return 0

        if rcmd == "finish":
            res = finish_roundtable(
                eff_store,
                roundtable_id=args.roundtable_id,
                outcome=args.outcome,
                report_file=args.report_file,
                report_text=args.report_text,
                propositions_file=args.propositions_file,
                propositions_json=args.propositions_json,
                env=env,
            )
            plain = f"Finished {res['roundtable_id']} with outcome={res['outcome']} ({res['conclusion_path']})"
            _emit_rt(res, as_json=eff_json, plain=plain)
            return 0

        if rcmd == "stop":
            res = stop_roundtable(
                eff_store,
                roundtable_id=args.roundtable_id,
                reason=args.reason,
                cancel_running=bool(args.cancel_running),
                env=env,
            )
            plain = f"Stopped {res['roundtable_id']} (cancelled={len(res['cancelled_task_ids'])})"
            _emit_rt(res, as_json=eff_json, plain=plain)
            return 0

        if rcmd == "retry":
            res = retry_roundtable_participant(
                eff_store,
                roundtable_id=args.roundtable_id,
                round_number=args.round_number,
                participant_id=args.participant,
                eta=args.eta,
                reason=args.reason,
                target_change=args.target_change,
                config_dir=cfg_dir,
                env=env,
            )
            plain = (
                f"Retry attempt #{res['attempt_no']} for {res['participant_id']} in "
                f"{res['roundtable_id']} round {res['round']}: ok={res['ok']}"
            )
            _emit_rt(res, as_json=eff_json, plain=plain)
            return 0 if res.get("ok") else 1

        if rcmd == "export":
            res = export_roundtable(
                eff_store,
                roundtable_id=args.roundtable_id,
                fmt=args.fmt,
                output_path=args.output,
                config_dir=cfg_dir,
                env=env,
            )
            _emit_rt(res, as_json=eff_json, plain=res["content"])
            return 0

        if rcmd == "list":
            res = list_roundtables(
                eff_store,
                status_filter=args.status,
                card_id=args.card,
            )
            lines = [
                f"{r['roundtable_id']} [{r['status']}/{r['outcome'] or '-'}] "
                f"R{r['current_round']}/{r['max_rounds']} ({r['participant_count']}p) {r['title']}"
                for r in res["roundtables"]
            ]
            _emit_rt(res, as_json=eff_json, plain="\n".join(lines) if lines else "No roundtables.")
            return 0

        if rcmd in ("inspect", "status"):
            res = inspect_roundtable(
                eff_store,
                roundtable_id=args.roundtable_id,
                sync=not bool(args.no_sync),
                config_dir=cfg_dir,
                env=env,
            )
            rt = res["roundtable"]
            plain = (
                f"{rt['roundtable_id']} | {rt['title']} | status={rt['status']} outcome={rt['outcome'] or '-'} "
                f"| round {rt['current_round']}/{rt['limits']['max_rounds']} "
                f"| attempts {rt['external_attempts_used']}/{rt['limits']['max_external_attempts']} "
                f"| open_blockers={rt['open_blockers']}"
            )
            _emit_rt(res, as_json=eff_json, plain=plain)
            return 0

        if rcmd == "extend":
            res = extend_roundtable_limits(
                eff_store,
                roundtable_id=args.roundtable_id,
                add_rounds=args.add_rounds,
                add_attempts=args.add_attempts,
                add_experiments=args.add_experiments,
                max_packet_bytes=args.max_packet_bytes,
                reason=args.reason,
                env=env,
            )
            _emit_rt(res, as_json=eff_json, plain=f"Extended limits on {res['roundtable_id']}")
            return 0

        if rcmd == "detach":
            res = detach_roundtable_member(
                eff_store,
                roundtable_id=args.roundtable_id,
                participant_id=args.participant,
                round_number=args.round_number,
                task_id=args.task_id,
                reason=args.reason,
                env=env,
            )
            _emit_rt(res, as_json=eff_json, plain=f"Detached {len(res['detached'])} attempt(s) on {res['roundtable_id']}")
            return 0

        if rcmd == "reconcile":
            res = reconcile_roundtable(
                eff_store,
                roundtable_id=args.roundtable_id,
                resolve_ambiguous=args.resolve_ambiguous,
                participant_id=args.participant,
                round_number=args.round_number,
                task_id=args.task_id,
                env=env,
            )
            _emit_rt(res, as_json=eff_json, plain=f"Reconciled {res['roundtable_id']}")
            return 0

        if rcmd == "experiment":
            ecmd = args.experiment_cmd
            res = manage_roundtable_experiment(
                eff_store,
                roundtable_id=args.roundtable_id,
                action=ecmd,
                exp_id=getattr(args, "exp_id", None),
                title=getattr(args, "title", None),
                what_to_run=getattr(args, "what_to_run", None),
                prediction=getattr(args, "prediction", ""),
                decision_rule=getattr(args, "decision_rule", ""),
                cost_eta=getattr(args, "cost_eta", "unknown"),
                by_participant=getattr(args, "by", None),
                position=getattr(args, "position", "endorse"),
                reason=getattr(args, "reason", ""),
                task_id=getattr(args, "task_id", None),
                work_id=getattr(args, "work_id", None),
                result_file=getattr(args, "result_file", None),
                result_text=getattr(args, "result_text", None),
                summary=getattr(args, "summary", None),
                new_attempt=bool(getattr(args, "new_attempt", False)),
                env=env,
            )
            _emit_rt(res, as_json=eff_json)
            return 0

    except RoundtableError as exc:
        _emit_rt(exc.to_dict(), as_json=eff_json, plain=f"ERROR [{exc.code}]: {exc}")
        return exc.exit_code
    except PolicyError as exc:
        _emit_rt(exc.to_dict(), as_json=eff_json, plain=f"ERROR [{exc.code}]: {exc}")
        return exc.exit_code
    except (ClaudeForbiddenError, PermissionWideningError, ForbiddenModelError) as exc:
        err_code = getattr(exc, "error_code", "roundtable_error")
        _emit_rt({"ok": False, "error": err_code, "message": str(exc)}, as_json=eff_json, plain=f"ERROR [{err_code}]: {exc}")
        return 2

    return 2
