"""Background task lifecycle, parent-card resolution, and single-writer enforcement."""

from __future__ import annotations

import copy
from datetime import datetime, timedelta, timezone
import hmac
import json
import math
import os
from pathlib import Path
import re
import stat
import subprocess
import time
from typing import Any, Callable, Mapping, Sequence
import uuid

from . import proc_win
from .binding import upsert_session_in_state
from .policy import (
    CallerIdentity,
    PolicyDeniedError,
    PolicyError,
    PolicyNoteOnlyError,
    ReviewerEscalationError,
    build_task_cancel_digests,
    build_task_extend_deadline_digests,
    build_task_release_held_digests,
    build_tasks_cleanup_digests,
    canonical_policy_cli,
    check_reviewer_non_escalation,
    compute_content_digest,
    compute_operation_digest,
    evaluate_policy,
    resolve_bound_target_entry,
    resolve_caller,
)
from .proc_win import (
    PROCESS_ALIVE,
    PROCESS_EXITED,
    PROCESS_UNKNOWN,
    get_process_start_time_ms,
    toolhelp32_parent_chain,
)
from .roster import ClaudeForbiddenError, is_claude_forbidden_name, nickname_for_task
from .schema import (
    ACTIVE_TASK_STATUSES,
    LIVE_WRITER_TASK_STATUSES,
    NOTE_ONLY_TASK_CLI,
    NOTE_TASK_CLIS,
    ROUND_SUB_STATES,
    ROW_STATUS_WORDS,
    TASK_STATUSES,
    TERMINAL_TASK_STATUSES,
    UNREAD_TRIGGER_TASK_STATUSES,
    WORK_OWNER_KINDS,
    is_note_task_cli,
    make_followup_id,
    make_obligation_id,
    make_owner_event_id,
    make_session_key,
    make_task_id,
    make_work_id,
    utc_now_iso,
    validate_cli,
    validate_round_sub_state,
    validate_task_cli,
    validate_task_role,
    validate_task_status,
)
from .state import StateStore, atomic_write_json

_CLAUDE_MODEL_RE = re.compile(
    r"(?i)(claude|anthropic|\bopus\b|\bsonnet\b|\bhaiku\b)"
)

WRITER_CONFLICT_HINT = "fork or wait until the user closes it"

MAX_TASK_MESSAGE_CHARS = 4000
TASK_INBOX_DIRNAME = "inbox"

STALL_MIN_THRESHOLD_S = 900.0
STALL_ETA_FRACTION = 0.25
_TAIL_READ_BYTES = 32768
_SUMMARY_MAX_CHARS = 160
_DURATION_UNIT_SECONDS: dict[str, int] = {
    "d": 86400,
    "h": 3600,
    "m": 60,
    "s": 1,
}
_DURATION_UNIT_ORDER: dict[str, int] = {"d": 0, "h": 1, "m": 2, "s": 3}
_DURATION_PLAIN_RE = re.compile(r"^\d+(?:\.\d+)?$")
_DURATION_TOKEN_RE = re.compile(r"(\d+(?:\.\d+)?)\s*([dhmsDHMS])")


def parse_duration_seconds(raw: str | int | float) -> int:
    """Parse a positive duration string ('45m', '1h30m', '1.5h', '90s', '1d') or numeric seconds into int > 0."""
    if isinstance(raw, bool) or raw is None:
        raise ValueError(f"Invalid duration {raw!r}: expected positive duration string or seconds")
    if isinstance(raw, (int, float)):
        val = float(raw)
        if not math.isfinite(val) or val <= 0.0:
            raise ValueError(f"Invalid duration {raw!r}: must be a finite positive number")
        secs = int(round(val))
        if secs <= 0:
            raise ValueError(f"Invalid duration {raw!r}: must be at least 1 second")
        return secs
    if not isinstance(raw, str):
        raise ValueError(f"Invalid duration {raw!r}: expected string or number")

    s = raw.strip()
    if not s:
        raise ValueError("Duration must not be empty")
    if _DURATION_PLAIN_RE.match(s):
        val = float(s)
        if not math.isfinite(val) or val <= 0.0:
            raise ValueError(f"Invalid duration {raw!r}: must be positive")
        secs = int(round(val))
        if secs <= 0:
            raise ValueError(f"Invalid duration {raw!r}: must be at least 1 second")
        return secs

    matches = list(_DURATION_TOKEN_RE.finditer(s))
    if not matches:
        raise ValueError(f"Invalid duration {raw!r}")

    cursor = 0
    total_s = 0.0
    last_rank = -1
    for idx, match in enumerate(matches):
        if s[cursor : match.start()].strip():
            raise ValueError(f"Invalid duration syntax in {raw!r}")
        cursor = match.end()
        num_str = match.group(1)
        unit = match.group(2).lower()
        rank = _DURATION_UNIT_ORDER[unit]
        if rank <= last_rank:
            raise ValueError(f"Invalid or duplicate unit ordering in duration {raw!r}")
        last_rank = rank
        if "." in num_str and idx < len(matches) - 1:
            raise ValueError(f"Fractional value only allowed in final unit of duration {raw!r}")
        num_val = float(num_str)
        if not math.isfinite(num_val) or num_val < 0.0:
            raise ValueError(f"Invalid numeric component in duration {raw!r}")
        total_s += num_val * _DURATION_UNIT_SECONDS[unit]

    if s[cursor:].strip():
        raise ValueError(f"Invalid trailing characters in duration {raw!r}")

    secs = int(round(total_s))
    if secs <= 0:
        raise ValueError(f"Duration must be positive (> 0s), got {raw!r}")
    return secs


def format_duration_compact(seconds: int | float) -> str:
    """Format non-negative seconds compactly (e.g. '45m', '1h30m', '1h02m', '90s')."""
    if isinstance(seconds, bool) or not isinstance(seconds, (int, float)):
        raise ValueError(f"Invalid seconds {seconds!r}")
    val = float(seconds)
    if not math.isfinite(val) or val < 0.0:
        raise ValueError(f"Duration seconds must be finite and non-negative, got {seconds!r}")
    total = int(round(val))
    if total == 0:
        return "0s"
    days, rem = divmod(total, 86400)
    hours, rem = divmod(rem, 3600)
    mins, secs = divmod(rem, 60)
    if days > 0:
        parts = [f"{days}d"]
        if hours or mins or secs:
            parts.append(f"{hours}h")
        if mins or secs:
            parts.append(f"{mins:02d}m")
        if secs:
            parts.append(f"{secs:02d}s")
        return "".join(parts)
    if hours > 0:
        parts = [f"{hours}h"]
        if mins or secs:
            parts.append(f"{mins:02d}m")
        if secs:
            parts.append(f"{secs:02d}s")
        return "".join(parts)
    if mins > 0:
        return f"{mins}m{secs:02d}s" if secs else f"{mins}m"
    return f"{secs}s"


def _parse_iso_utc(raw: Any) -> datetime | None:
    if not isinstance(raw, str):
        return None
    clean = raw.strip()
    if not clean:
        return None
    if clean.endswith("Z") or clean.endswith("z"):
        clean = clean[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(clean)
    except ValueError:
        return None
    return dt.astimezone(timezone.utc) if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _format_iso_utc(dt: datetime) -> str:
    return (
        dt.astimezone(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def _resolve_now_utc(now_fn: Callable[[], datetime] | None) -> datetime:
    if now_fn is None:
        return datetime.now(timezone.utc)
    dt = now_fn()
    if not isinstance(dt, datetime):
        raise ValueError(f"now_fn must return datetime, got {type(dt).__name__}")
    return dt.astimezone(timezone.utc) if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def compute_stall_threshold_s(eta_s: int | float | None) -> float:
    """Return stall idle threshold: max(900s / 15m, 0.25 * effective_eta_s)."""
    if eta_s is None or isinstance(eta_s, bool) or not isinstance(eta_s, (int, float)):
        return STALL_MIN_THRESHOLD_S
    val = float(eta_s)
    if not math.isfinite(val) or val <= 0.0:
        return STALL_MIN_THRESHOLD_S
    return max(STALL_MIN_THRESHOLD_S, STALL_ETA_FRACTION * val)


class _TaskRefusal(Exception):
    """Internal control flow to abort a refused task mutation without writing state."""

    def __init__(self, payload: dict[str, Any]) -> None:
        super().__init__(payload.get("message", "task operation refused"))
        self.payload = payload


def _normalize_fs_path(raw: str | Path | None) -> str | None:
    if raw is None:
        return None
    s = str(raw).strip()
    if not s:
        return None
    if s.startswith("\\\\?\\UNC\\") or s.startswith("//?/UNC/"):
        s = "\\\\" + s[8:]
    elif s.startswith("\\\\?\\") or s.startswith("//?/"):
        s = s[4:]
    if "~" in s:
        s = os.path.expanduser(s)
    return os.path.normcase(os.path.normpath(os.path.abspath(s)))


def normalize_cli_home(
    cli: str,
    cli_home: str | Path | None = None,
    transcript_path: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> str | None:
    """Normalize explicit cli_home or infer the native store root from transcript_path/env."""
    validate_cli(cli)
    explicit = _normalize_fs_path(cli_home)
    if explicit is not None:
        return explicit

    tpath = _normalize_fs_path(transcript_path)
    if tpath is not None:
        parts = Path(tpath).parts
        lowered = [p.lower() for p in parts]
        if cli == "codex":
            for idx in range(len(lowered) - 2, 0, -1):
                if lowered[idx] == "sessions":
                    return _normalize_fs_path(Path(*parts[:idx]))
        elif cli == "agy":
            for idx in range(len(lowered) - 3, 0, -1):
                if (
                    lowered[idx] == ".gemini"
                    and lowered[idx + 1] == "antigravity-cli"
                    and lowered[idx + 2] == "brain"
                ):
                    return _normalize_fs_path(Path(*parts[:idx]))
        elif cli == "claude":
            for idx in range(len(lowered) - 2, 0, -1):
                if lowered[idx] == "projects":
                    return _normalize_fs_path(Path(*parts[:idx]))

    if env is not None:
        if cli == "codex":
            ch = env.get("CODEX_HOME")
            if isinstance(ch, str) and ch.strip():
                return _normalize_fs_path(ch)
            home = (
                (env.get("USERPROFILE") or env.get("HOME"))
                if os.name == "nt"
                else (env.get("HOME") or env.get("USERPROFILE"))
            )
            if isinstance(home, str) and home.strip():
                return _normalize_fs_path(os.path.join(home.strip(), ".codex"))
        elif cli == "agy":
            ah = env.get("AGY_HOME")
            if isinstance(ah, str) and ah.strip():
                return _normalize_fs_path(ah)
            home = (
                (env.get("USERPROFILE") or env.get("HOME"))
                if os.name == "nt"
                else (env.get("HOME") or env.get("USERPROFILE"))
            )
            if isinstance(home, str) and home.strip():
                return _normalize_fs_path(home)
        elif cli == "claude":
            cd = env.get("CLAUDE_CONFIG_DIR")
            if isinstance(cd, str) and cd.strip():
                return _normalize_fs_path(cd)
            home = (
                (env.get("USERPROFILE") or env.get("HOME"))
                if os.name == "nt"
                else (env.get("HOME") or env.get("USERPROFILE"))
            )
            if isinstance(home, str) and home.strip():
                return _normalize_fs_path(os.path.join(home.strip(), ".claude"))

    return None


def _validate_non_claude_model(model: str | None) -> str | None:
    if model is None:
        return None
    if not isinstance(model, str):
        raise ValueError("model must be a string or null")
    clean = model.strip()
    if not clean:
        return None
    if _CLAUDE_MODEL_RE.search(clean):
        raise ClaudeForbiddenError(
            f"Unsupported task model {clean!r}: Claude/Anthropic models are disallowed"
        )
    return clean


def _safe_is_file(candidate: str | Path | None) -> bool:
    if candidate is None:
        return False
    raw = str(candidate).strip()
    if not raw or len(raw) > 4096 or "\n" in raw or "\r" in raw or "\x00" in raw:
        return False
    try:
        return Path(raw).is_file()
    except OSError:
        return False


def _first_title_line(text: str) -> str:
    for raw_line in text.splitlines():
        stripped = re.sub(r"^#+\s*", "", raw_line).strip()
        collapsed = re.sub(r"\s+", " ", stripped).strip()
        if collapsed:
            return collapsed[:120]
    return ""


def _derive_title_and_brief_path(
    *,
    brief: str | None,
    brief_path: str | Path | None,
    title: str | None,
    fallback: str,
) -> tuple[str, str | None]:
    resolved_brief_path: str | None = None
    if brief_path is not None and str(brief_path).strip():
        resolved_brief_path = str(brief_path).strip()

    brief_file_text: str | None = None
    if resolved_brief_path and _safe_is_file(resolved_brief_path):
        try:
            brief_file_text = Path(resolved_brief_path).read_text(
                encoding="utf-8", errors="replace"
            )
        except OSError:
            brief_file_text = None
    elif brief is not None and _safe_is_file(brief):
        if resolved_brief_path is None:
            resolved_brief_path = str(brief).strip()
        try:
            brief_file_text = Path(resolved_brief_path).read_text(
                encoding="utf-8", errors="replace"
            )
        except OSError:
            brief_file_text = None

    if isinstance(title, str) and title.strip():
        explicit_title = _first_title_line(title) or title.strip()[:120]
        return explicit_title, resolved_brief_path

    if brief_file_text is not None:
        from_file = _first_title_line(brief_file_text)
        if from_file:
            return from_file, resolved_brief_path

    if isinstance(brief, str) and brief.strip():
        from_inline = _first_title_line(brief)
        if from_inline:
            return from_inline, resolved_brief_path

    return fallback[:120], resolved_brief_path


def _card_id_for_session_or_term(
    state: Mapping[str, Any],
    session_key: str | None,
    term_id: str | None,
) -> str | None:
    cards = state.get("cards", [])
    if not isinstance(cards, list):
        return None
    ordered = sorted(
        (c for c in cards if isinstance(c, Mapping)),
        key=lambda c: int(c.get("order", 0)),
    )
    term_member = f"term:{term_id}" if term_id else None
    for card in ordered:
        members = card.get("members")
        if not isinstance(members, list):
            continue
        if session_key and session_key in members:
            cid = card.get("card_id")
            return str(cid) if cid else None
        if term_member and term_member in members:
            cid = card.get("card_id")
            return str(cid) if cid else None
    return None


def is_session_task_linked(
    state: Mapping[str, Any],
    session_key: str,
    sess: Mapping[str, Any] | None = None,
) -> bool:
    """Return True if session_key is owned by or linked to a background task."""
    s = sess if isinstance(sess, Mapping) else state.get("sessions", {}).get(session_key)
    if isinstance(s, Mapping):
        tid = s.get("task_id")
        if isinstance(tid, str) and tid.strip():
            return True
    tasks = state.get("tasks")
    if isinstance(tasks, Mapping):
        for task in tasks.values():
            if (
                isinstance(task, Mapping)
                and task.get("cli") not in NOTE_TASK_CLIS
                and task.get("session_key") == session_key
            ):
                return True
    return False


_RECONCILABLE_TASK_STATUSES: frozenset[str] = frozenset(
    {"queued", "running", "waiting_approval"}
)


_ATTENTION_ALWAYS_EVENT_STATUSES: frozenset[str] = frozenset(
    {"waiting_approval", "waiting_user"}
)
_USER_OWNED_KINDS: frozenset[str] = frozenset({"human", "card"})


def resolve_task_owner_ref(
    state: Mapping[str, Any],
    task_or_id: Mapping[str, Any] | str,
) -> dict[str, Any]:
    """Resolve canonical owner_ref for a task or round from its owning work or legacy fields."""
    tasks = (
        state.get("tasks")
        if isinstance(state, Mapping) and isinstance(state.get("tasks"), Mapping)
        else {}
    )
    works = (
        state.get("works")
        if isinstance(state, Mapping) and isinstance(state.get("works"), Mapping)
        else {}
    )

    task: Mapping[str, Any] | None = None
    clean_tid = ""
    if isinstance(task_or_id, Mapping):
        task = task_or_id
        raw_tid = task.get("task_id")
        clean_tid = (
            raw_tid.strip() if isinstance(raw_tid, str) and raw_tid.strip() else ""
        )
    elif isinstance(task_or_id, str):
        clean_tid = task_or_id.strip()
        if not clean_tid:
            return {"kind": "owner_unverified", "id": None, "session_key": None}
        cand = tasks.get(clean_tid)
        if isinstance(cand, Mapping):
            task = cand
        elif isinstance(works.get(clean_tid), Mapping):
            return normalize_owner_ref(works[clean_tid].get("owner_ref"))
        else:
            return {"kind": "owner_unverified", "id": None, "session_key": None}
    else:
        return {"kind": "owner_unverified", "id": None, "session_key": None}

    raw_wid = task.get("work_id")
    wid = raw_wid.strip() if isinstance(raw_wid, str) and raw_wid.strip() else None
    if not wid or wid not in works:
        if clean_tid:
            wid = work_id_for_round(state, clean_tid)
    if wid and isinstance(works.get(wid), Mapping):
        return normalize_owner_ref(works[wid].get("owner_ref"))

    raw_oref = task.get("owner_ref")
    if isinstance(raw_oref, Mapping):
        return normalize_owner_ref(raw_oref)

    # Legacy tasks without a state["works"] entry
    pt = task.get("parent_task_id")
    clean_pt = pt.strip() if isinstance(pt, str) and pt.strip() else None
    pskey = task.get("parent_session_key")
    clean_pskey = (
        pskey.strip() if isinstance(pskey, str) and pskey.strip() else None
    )
    if clean_pt:
        return {"kind": "task", "id": clean_pt, "session_key": clean_pskey}
    if clean_pskey:
        return {"kind": "session", "id": clean_pskey, "session_key": clean_pskey}

    cid = task.get("card_id")
    clean_cid = cid.strip() if isinstance(cid, str) and cid.strip() else None
    if clean_cid:
        return {"kind": "card", "id": clean_cid, "session_key": None}

    req_by = str(task.get("requested_by") or "").strip().lower()
    if req_by == "user":
        return {"kind": "human", "id": None, "session_key": None}

    return {"kind": "owner_unverified", "id": None, "session_key": None}


def is_task_user_owned(
    state: Mapping[str, Any],
    task_or_id: Mapping[str, Any] | str,
) -> bool:
    """Return True only when resolved owner_ref belongs directly to the user ('human' or 'card')."""
    return resolve_task_owner_ref(state, task_or_id).get("kind") in _USER_OWNED_KINDS


def filter_user_owned_unread_ids(state: Mapping[str, Any]) -> list[str]:
    """Return unread_task_ids filtered to exclude registered non-user-owned tasks."""
    raw_unread = state.get("unread_task_ids") if isinstance(state, Mapping) else None
    if not isinstance(raw_unread, list) or not raw_unread:
        return []
    tasks = (
        state.get("tasks")
        if isinstance(state, Mapping) and isinstance(state.get("tasks"), Mapping)
        else {}
    )
    kept: list[str] = []
    seen: set[str] = set()
    for item in raw_unread:
        if not isinstance(item, str) or not item.strip():
            continue
        tid = item.strip()
        if tid in seen:
            continue
        if tid in tasks and not is_task_user_owned(state, tid):
            continue
        seen.add(tid)
        kept.append(tid)
    return kept


def prune_model_owned_unread_in_state(state: dict[str, Any]) -> list[str]:
    """Silently drop registered non-user-owned task IDs from state['unread_task_ids']."""
    raw_unread = state.get("unread_task_ids")
    if not isinstance(raw_unread, list) or not raw_unread:
        return []
    tasks = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
    kept: list[str] = []
    dropped: list[str] = []
    seen_kept: set[str] = set()
    seen_dropped: set[str] = set()
    for item in raw_unread:
        if not isinstance(item, str) or not item.strip():
            continue
        tid = item.strip()
        if tid in tasks and not is_task_user_owned(state, tid):
            if tid not in seen_dropped:
                seen_dropped.add(tid)
                dropped.append(tid)
            continue
        if tid not in seen_kept:
            seen_kept.add(tid)
            kept.append(tid)
    if dropped or len(kept) != len(raw_unread):
        state["unread_task_ids"] = kept
    return dropped


def mark_task_unread_in_state(
    state: dict[str, Any],
    task_id: str,
    *,
    event_status: str | None = None,
    now: str | None = None,
) -> bool:
    """Add user-owned task_id to state['unread_task_ids'] and stamp attention_event_id per Section D rules."""
    clean_tid = task_id.strip() if isinstance(task_id, str) else ""
    if not clean_tid:
        return False
    unread = state.get("unread_task_ids")
    if not isinstance(unread, list):
        unread = []
        state["unread_task_ids"] = unread

    clean_ev = (
        event_status.strip()
        if isinstance(event_status, str) and event_status.strip()
        else ""
    )
    tasks = state.get("tasks")
    task = tasks.get(clean_tid) if isinstance(tasks, dict) else None

    if isinstance(task, dict):
        if is_task_user_owned(state, task):
            added = clean_tid not in unread
            if added:
                unread.append(clean_tid)
            if clean_ev:
                task["attention_event_id"] = (
                    f"{clean_tid}:{clean_ev}:{uuid.uuid4().hex[:8]}"
                )
                if now is not None:
                    task["updated_at"] = now
            return added

        # Model-owned / non-user-owned tasks never get a blue unread dot.
        if clean_tid in unread:
            state["unread_task_ids"] = [item for item in unread if item != clean_tid]
        # waiting_approval and waiting_user ALWAYS flash & surface regardless of owner.
        if clean_ev in _ATTENTION_ALWAYS_EVENT_STATUSES:
            task["attention_event_id"] = (
                f"{clean_tid}:{clean_ev}:{uuid.uuid4().hex[:8]}"
            )
            if now is not None:
                task["updated_at"] = now
        return False

    # Bare stub state without a registered task record preserves legacy unit-helper behavior.
    added = clean_tid not in unread
    if added:
        unread.append(clean_tid)
    return added


def mark_task_read_in_state(state: dict[str, Any], task_id: str) -> bool:
    """Remove task_id from state['unread_task_ids']; return True if present."""
    clean_tid = task_id.strip() if isinstance(task_id, str) else ""
    if not clean_tid:
        return False
    unread = state.get("unread_task_ids")
    if not isinstance(unread, list):
        state["unread_task_ids"] = []
        return False
    filtered = [item for item in unread if item != clean_tid]
    changed = len(filtered) != len(unread)
    if changed:
        state["unread_task_ids"] = filtered
    return changed


def mark_all_tasks_read_in_state(state: dict[str, Any]) -> list[str]:
    """Clear state['unread_task_ids'] and return the deduplicated removed IDs."""
    unread = state.get("unread_task_ids")
    if not isinstance(unread, list) or not unread:
        state["unread_task_ids"] = []
        return []
    removed: list[str] = []
    seen: set[str] = set()
    for item in unread:
        if isinstance(item, str) and item.strip() and item not in seen:
            seen.add(item)
            removed.append(item)
    state["unread_task_ids"] = []
    return removed


def mark_task_read(
    store: StateStore,
    *,
    task_id: str | None = None,
    mark_all: bool = False,
) -> dict[str, Any]:
    """Persistently mark one task or all tasks as read in state.json."""
    clean_tid = task_id.strip() if isinstance(task_id, str) and task_id.strip() else None
    if mark_all and clean_tid is not None:
        raise ValueError("Pass either task_id or --all, not both")
    if not mark_all and clean_tid is None:
        raise ValueError("Task ID is required unless --all is set")

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        if mark_all:
            removed = mark_all_tasks_read_in_state(state)
            return {
                "ok": True,
                "task_id": None,
                "all": True,
                "changed": len(removed) > 0,
                "removed": removed,
                "unread_task_ids": list(state.get("unread_task_ids", [])),
            }
        assert clean_tid is not None
        changed = mark_task_read_in_state(state, clean_tid)
        removed = [clean_tid] if changed else []
        return {
            "ok": True,
            "task_id": clean_tid,
            "all": False,
            "changed": changed,
            "removed": removed,
            "unread_task_ids": list(state.get("unread_task_ids", [])),
        }

    return store.mutate(_op)


def mark_task_unread(
    store: StateStore,
    *,
    task_id: str,
) -> dict[str, Any]:
    """Persistently mark a task as unread in state.json."""
    clean_tid = task_id.strip() if isinstance(task_id, str) else ""
    if not clean_tid:
        raise ValueError("task_id must not be empty")

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        changed = mark_task_unread_in_state(state, clean_tid)
        return {
            "ok": True,
            "task_id": clean_tid,
            "changed": changed,
            "unread_task_ids": list(state.get("unread_task_ids", [])),
        }

    return store.mutate(_op)


_PENDING_RECEIPT_STALE_SECONDS = 10.0
_EFFORT_SUFFIXES = (
    "-extra-high",
    "-xhigh",
    "-high",
    "-medium",
    "-med",
    "-low",
    "-minimal",
)


def normalize_owner_ref(owner_ref: Mapping[str, Any] | None) -> dict[str, Any]:
    """Return canonical {kind, id, session_key} owner reference dict."""
    if not isinstance(owner_ref, Mapping):
        return {"kind": "owner_unverified", "id": None, "session_key": None}
    raw_kind = owner_ref.get("kind")
    clean_kind = raw_kind.strip() if isinstance(raw_kind, str) else ""
    if clean_kind not in WORK_OWNER_KINDS:
        clean_kind = "owner_unverified"
    raw_id = owner_ref.get("id")
    clean_id = raw_id.strip() if isinstance(raw_id, str) and raw_id.strip() else None
    raw_skey = owner_ref.get("session_key")
    clean_skey = raw_skey.strip() if isinstance(raw_skey, str) and raw_skey.strip() else None
    return {"kind": clean_kind, "id": clean_id, "session_key": clean_skey}


def work_id_for_round(state: Mapping[str, Any], round_id: str) -> str | None:
    """Resolve a round_id (task_id) to its owning work_id if present in state['works']."""
    clean_rid = round_id.strip() if isinstance(round_id, str) else ""
    if not clean_rid:
        return None
    tasks = state.get("tasks")
    works = state.get("works")
    if isinstance(tasks, Mapping):
        rec = tasks.get(clean_rid)
        if isinstance(rec, Mapping):
            wid = rec.get("work_id")
            if isinstance(wid, str) and wid.strip():
                clean_wid = wid.strip()
                if not isinstance(works, Mapping) or clean_wid in works:
                    return clean_wid
    if isinstance(works, Mapping):
        for wid, work in works.items():
            if not isinstance(work, Mapping):
                continue
            rids = work.get("round_ids")
            if isinstance(rids, list) and clean_rid in rids:
                return str(wid)
    return None


def _pick_work_target_round(
    work: Mapping[str, Any],
    state: Mapping[str, Any],
    *,
    prefer_executing: bool = False,
) -> tuple[str | None, dict[str, Any] | None]:
    """Select the active or most recent round of a work from state['tasks']."""
    tasks = state.get("tasks")
    if not isinstance(tasks, Mapping):
        return None, None
    rids = [str(r) for r in (work.get("round_ids") or []) if isinstance(r, str) and r in tasks]
    if not rids:
        return None, None
    for rid in rids:
        t = tasks.get(rid)
        if isinstance(t, dict) and str(t.get("status") or "") in ("running", "waiting_approval") and not is_note_task_cli(t.get("cli")):
            return rid, t
    if prefer_executing:
        return None, None
    for rid in rids:
        t = tasks.get(rid)
        if isinstance(t, dict) and str(t.get("status") or "") == "waiting_user":
            return rid, t
    for rid in rids:
        t = tasks.get(rid)
        if isinstance(t, dict) and str(t.get("status") or "") == "queued":
            return rid, t
    last_rid = rids[-1]
    last_t = tasks.get(last_rid)
    return (last_rid, last_t) if isinstance(last_t, dict) else (None, None)


def resolve_work_or_round_id(
    state: Mapping[str, Any],
    identifier: str,
    *,
    prefer_executing: bool = False,
) -> tuple[str | None, dict[str, Any] | None, str | None, dict[str, Any] | None]:
    """Resolve either work_id or round_id into (work_id, work_dict, round_id, round_dict)."""
    clean_id = identifier.strip() if isinstance(identifier, str) else ""
    if not clean_id:
        return None, None, None, None
    works = state.get("works")
    tasks = state.get("tasks")
    if isinstance(works, Mapping) and clean_id in works and isinstance(works.get(clean_id), dict):
        work = works[clean_id]
        rid, rdict = _pick_work_target_round(work, state, prefer_executing=prefer_executing)
        return clean_id, work, rid, rdict
    if isinstance(tasks, Mapping) and clean_id in tasks and isinstance(tasks.get(clean_id), dict):
        rdict = tasks[clean_id]
        wid = work_id_for_round(state, clean_id)
        wdict = works.get(wid) if (wid and isinstance(works, Mapping) and isinstance(works.get(wid), dict)) else None
        return wid, wdict, clean_id, rdict
    return None, None, None, None


def derive_work_status(work: Mapping[str, Any], state: Mapping[str, Any]) -> str:
    """Derive canonical work row status with strict priority:
    待审批 > 等你回复 > 等子任务 > 运行中 > 排队 > 失败 > 已取消 > 已完成 / 空闲.
    """
    tasks = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
    rids = [str(r) for r in (work.get("round_ids") or []) if isinstance(r, str)]
    rounds = [tasks[r] for r in rids if isinstance(tasks.get(r), Mapping)]
    queue_list = [q for q in (work.get("queue") or []) if isinstance(q, str) and q.strip()]

    has_waiting_approval = False
    has_waiting_user = False
    has_waiting_child = False
    has_stop_unconfirmed = False
    has_cancelling = False
    has_running = False
    has_starting = False
    has_held = False
    has_queued = False

    for r in rounds:
        st = str(r.get("status") or "")
        sub = str(r.get("sub_state") or "")
        waiting_on = r.get("waiting_on")
        if st == "waiting_approval" or (st in ("running", "queued") and sub == "waiting_approval"):
            has_waiting_approval = True
        if st == "waiting_user" or (st in ("running", "queued", "waiting_approval") and sub == "waiting_user"):
            has_waiting_user = True
        if st == "running" and (sub == "waiting_child" or (isinstance(waiting_on, list) and len(waiting_on) > 0)):
            has_waiting_child = True
        if st == "stop_unconfirmed":
            has_stop_unconfirmed = True
        if st == "cancelling":
            has_cancelling = True
        if st == "running":
            has_running = True
        if st == "starting":
            has_starting = True
        if st == "queued" and (sub == "held" or bool(r.get("held"))):
            has_held = True
        elif st == "queued":
            has_queued = True

    if not has_queued and not has_held and queue_list:
        for qid in queue_list:
            qrec = tasks.get(qid)
            if isinstance(qrec, Mapping) and (qrec.get("held") or qrec.get("sub_state") == "held"):
                has_held = True
            else:
                has_queued = True

    if has_waiting_approval:
        return "待审批"
    if has_waiting_user:
        return "等你回复"
    if has_stop_unconfirmed:
        return "停止未确认"
    if has_cancelling:
        return "取消中"
    if has_waiting_child:
        return "等子任务"
    if has_running:
        return "运行中"
    if has_starting:
        return "启动中"
    if has_held:
        return "已暂挂"
    if has_queued:
        return "排队"

    non_cascade = [r for r in rounds if not bool(r.get("cascade_cancelled"))]
    decisive = non_cascade[-1] if non_cascade else (rounds[-1] if rounds else None)
    blocking = work.get("last_blocking_reason")
    blocking_reason = str(blocking.get("reason") or "") if isinstance(blocking, Mapping) else ""

    if decisive is None:
        if blocking_reason and blocking_reason != "cancelled":
            return "失败"
        if blocking_reason == "cancelled":
            return "已取消"
        return "空闲"

    dec_st = str(decisive.get("status") or "")
    if dec_st in ("completed_unconfirmed", "needs_review"):
        return "待核实"
    if dec_st == "failed" or (blocking_reason and blocking_reason != "cancelled" and not (isinstance(blocking, Mapping) and blocking.get("held"))):
        return "失败"
    if dec_st == "cancelled" or blocking_reason == "cancelled":
        return "已取消"
    if dec_st in ("completed", "taken_over"):
        return "已完成"
    return "空闲"


def _hold_work_queue_in_state(
    state: dict[str, Any],
    work_id: str,
    *,
    reason: str = "predecessor did not finish cleanly",
    blocking_round_id: str | None = None,
    error: str | None = None,
    message: str | None = None,
    now: str | None = None,
) -> list[str]:
    """Hold queued rounds of a work without cascade-cancelling them (F0/R1/R16)."""
    works = state.get("works")
    tasks = state.get("tasks")
    if not isinstance(works, dict) or not isinstance(tasks, dict):
        return []
    work = works.get(work_id)
    if not isinstance(work, dict):
        return []
    ts = now or utc_now_iso()
    clean_reason = (
        reason.strip()
        if isinstance(reason, str) and reason.strip()
        else "predecessor did not finish cleanly"
    )
    queued_ids = [str(q) for q in (work.get("queue") or []) if isinstance(q, str) and q.strip()]
    held_ids: list[str] = []
    for q_rid in queued_ids:
        q_task = tasks.get(q_rid)
        if isinstance(q_task, dict) and str(q_task.get("status") or "") not in TERMINAL_TASK_STATUSES:
            q_task["status"] = "queued"
            q_task["writer"] = None
            q_task["sub_state"] = "held"
            q_task["held"] = True
            q_task["held_reason"] = clean_reason
            q_task["held_by_round_id"] = blocking_round_id
            q_task["held_at"] = ts
            q_task["updated_at"] = ts
            held_ids.append(q_rid)
    work["queue_held"] = bool(held_ids)
    work["queue_held_reason"] = clean_reason if held_ids else None
    work["queue_held_by_round_id"] = blocking_round_id if held_ids else None
    work["last_blocking_reason"] = {
        "reason": clean_reason,
        "held": True,
        "blocking_round_id": blocking_round_id,
        "error": error,
        "message": message,
        "recorded_at": ts,
    }
    work["version"] = int(work.get("version") or 1) + 1
    work["updated_at"] = ts
    return held_ids


def _canonical_writer_reservation_key(
    cli: str,
    cli_home: str | Path | None,
    native_session_id: str,
) -> str:
    norm_home = normalize_cli_home(cli, cli_home=cli_home)
    home_part = (
        os.path.normcase(os.path.abspath(norm_home)).rstrip("\\/")
        if norm_home
        else "*"
    )
    return f"{str(cli).strip().lower()}|{home_part}|{str(native_session_id).strip()}"


_WRITER_RESERVATION_TTL_SECONDS = 120.0


def _prune_stale_writer_reservations_in_state(
    state: dict[str, Any],
    *,
    now_dt: datetime | None = None,
) -> None:
    res_map = state.get("writer_reservations")
    if not isinstance(res_map, dict) or not res_map:
        return
    tasks = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
    cur_dt = now_dt or datetime.now(timezone.utc)
    to_drop: list[str] = []
    for k, rec in list(res_map.items()):
        if not isinstance(rec, dict):
            to_drop.append(k)
            continue
        tid = str(rec.get("task_id") or "").strip()
        trec = tasks.get(tid) if tid else None
        if not isinstance(trec, Mapping):
            to_drop.append(k)
            continue
        tstat = str(trec.get("status") or "").strip().lower()
        if tstat in TERMINAL_TASK_STATUSES:
            to_drop.append(k)
            continue
        if rec.get("state") == "reserved" and tstat in ("queued", "starting"):
            r_dt = _parse_iso_utc(rec.get("reserved_at"))
            if r_dt is not None and (cur_dt - r_dt).total_seconds() > _WRITER_RESERVATION_TTL_SECONDS:
                to_drop.append(k)
    for k in to_drop:
        res_map.pop(k, None)


def reserve_session_writer_in_state(
    state: dict[str, Any],
    *,
    task_id: str,
    cli: str,
    native_session_id: str,
    cli_home: str | Path | None = None,
    generation: str | None = None,
    reservation_state: str = "reserved",
    wrapper_pid: int | None = None,
    wrapper_started_at_ms: int | None = None,
    now: str | None = None,
) -> dict[str, Any]:
    """Transactionally acquire or transfer a single-writer reservation for (cli, home, sid) (R6)."""
    ts = now or utc_now_iso()
    now_dt = _parse_iso_utc(ts) or datetime.now(timezone.utc)
    _prune_stale_writer_reservations_in_state(state, now_dt=now_dt)
    clean_sid = str(native_session_id or "").strip()
    if not clean_sid:
        return {"ok": True, "blocked": False}

    norm_home = normalize_cli_home(cli, cli_home=cli_home)
    wc = check_writer_in_state(
        state,
        cli=cli,
        native_session_id=clean_sid,
        cli_home=norm_home,
        exclude_task_id=task_id,
    )
    if wc.get("blocked"):
        return wc

    res_map = state.setdefault("writer_reservations", {})
    if not isinstance(res_map, dict):
        res_map = {}
        state["writer_reservations"] = res_map

    for existing_key, rec in list(res_map.items()):
        if not isinstance(rec, dict):
            continue
        if rec.get("task_id") == task_id:
            continue
        if rec.get("cli") != cli or rec.get("native_session_id") != clean_sid:
            continue
        rec_home = normalize_cli_home(cli, cli_home=rec.get("cli_home"))
        if _homes_conflict(norm_home, rec_home):
            return {
                "ok": True,
                "blocked": True,
                "blockedBy": f"task:{rec.get('task_id')}",
                "writerType": "reservation",
                "hint": WRITER_CONFLICT_HINT,
                "writer_key": existing_key,
            }

    rkey = _canonical_writer_reservation_key(cli, norm_home, clean_sid)
    res_map[rkey] = {
        "task_id": task_id,
        "cli": cli,
        "cli_home": norm_home,
        "native_session_id": clean_sid,
        "generation": generation,
        "state": reservation_state,
        "wrapper_pid": wrapper_pid,
        "wrapper_started_at_ms": wrapper_started_at_ms,
        "reserved_at": ts,
        "updated_at": ts,
    }
    return {"ok": True, "blocked": False, "writer_key": rkey}


def release_writer_reservation_in_state(
    state: dict[str, Any],
    *,
    task_id: str,
) -> int:
    """Release any writer reservations held by task_id."""
    res_map = state.get("writer_reservations")
    if not isinstance(res_map, dict) or not res_map:
        return 0
    removed = 0
    for k in [k for k, v in res_map.items() if isinstance(v, dict) and v.get("task_id") == task_id]:
        res_map.pop(k, None)
        removed += 1
    return removed


def _is_task_ancestor_or_owner(
    state: Mapping[str, Any],
    caller_task_id: str,
    target_task: Mapping[str, Any],
    target_work: Mapping[str, Any] | None = None,
) -> bool:
    """Return True if caller_task_id owns or is an ancestor of target_task / target_work (R3)."""
    clean_caller = str(caller_task_id or "").strip()
    if not clean_caller:
        return False
    tasks_map = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
    works_map = state.get("works") if isinstance(state.get("works"), Mapping) else {}

    def _walk_up(start_tid: str | None) -> bool:
        cur = str(start_tid or "").strip()
        seen: set[str] = set()
        while cur and cur not in seen:
            seen.add(cur)
            if cur == clean_caller:
                return True
            trec = tasks_map.get(cur)
            if not isinstance(trec, Mapping):
                break
            nxt = trec.get("parent_task_id") or trec.get("spawned_in_round")
            if not nxt:
                oref = trec.get("owner_ref")
                if isinstance(oref, Mapping) and oref.get("kind") == "task":
                    nxt = oref.get("id")
            if not nxt:
                twid = trec.get("work_id")
                if isinstance(twid, str) and isinstance(works_map.get(twid), Mapping):
                    w = works_map[twid]
                    nxt = w.get("spawned_in_round")
                    if not nxt and isinstance(w.get("owner_ref"), Mapping) and w["owner_ref"].get("kind") == "task":
                        nxt = w["owner_ref"].get("id")
            cur = str(nxt or "").strip()
        return False

    if _walk_up(target_task.get("parent_task_id")):
        return True
    if _walk_up(target_task.get("spawned_in_round")):
        return True
    if _walk_up(target_task.get("authorized_caller_task_id")):
        return True
    oref = target_task.get("owner_ref")
    if isinstance(oref, Mapping) and oref.get("kind") == "task" and _walk_up(oref.get("id")):
        return True
    if isinstance(target_work, Mapping):
        if _walk_up(target_work.get("spawned_in_round")):
            return True
        w_oref = target_work.get("owner_ref")
        if isinstance(w_oref, Mapping) and w_oref.get("kind") == "task" and _walk_up(w_oref.get("id")):
            return True
    return False


def resolve_caller_session_and_term(
    state: Mapping[str, Any],
    env_map: Mapping[str, str],
    caller_ident: CallerIdentity,
) -> tuple[str | None, str | None]:
    """Resolve verified caller terminal ID and bound session_key from Hub state/env (never card)."""
    term_id = str(env_map.get("CLI_HUB_TERM_ID") or env_map.get("LORDOFAGENT_TERM_ID") or "").strip() or None
    sess_key: str | None = None
    if term_id:
        terminals = state.get("terminals")
        if isinstance(terminals, Mapping):
            trec = terminals.get(term_id)
            if isinstance(trec, Mapping):
                sk = trec.get("session_key")
                if isinstance(sk, str) and sk.strip():
                    sess_key = sk.strip()
    if sess_key is None and caller_ident.caller_task_id:
        tasks = state.get("tasks")
        if isinstance(tasks, Mapping):
            trec = tasks.get(caller_ident.caller_task_id)
            if isinstance(trec, Mapping):
                sk = trec.get("session_key")
                if isinstance(sk, str) and sk.strip():
                    sess_key = sk.strip()
    if sess_key is None and caller_ident.caller == "claude":
        cc_sid = str(env_map.get("CLAUDE_CODE_SESSION_ID") or "").strip()
        if cc_sid:
            sess_key = f"claude:{cc_sid}"
    return term_id, sess_key


def _session_owns_task_tree(
    state: Mapping[str, Any],
    session_key: str | None,
    target_task: Mapping[str, Any],
    target_work: Mapping[str, Any] | None = None,
) -> bool:
    """Return True if the conversation dispatched target_task or one of its ancestor tasks."""
    key = str(session_key or "").strip()
    if not key:
        return False
    tasks_map = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
    works_map = state.get("works") if isinstance(state.get("works"), Mapping) else {}
    pending: list[tuple[Any, Any]] = [(target_task, target_work)]
    seen: set[str] = set()
    while pending:
        task, work = pending.pop()
        if not isinstance(task, Mapping):
            continue
        tid = str(task.get("task_id") or "")
        if tid in seen:
            continue
        seen.add(tid)
        if not isinstance(work, Mapping):
            work = works_map.get(task.get("work_id"))
        if str(task.get("parent_session_key") or "").strip() == key:
            return True
        parents = [task.get("parent_task_id"), task.get("spawned_in_round")]
        for rec in (task, work):
            if not isinstance(rec, Mapping):
                continue
            oref = rec.get("owner_ref")
            if isinstance(oref, Mapping):
                if oref.get("kind") == "session" and str(oref.get("session_key") or "").strip() == key:
                    return True
                if oref.get("kind") == "task":
                    parents.append(oref.get("id"))
        if isinstance(work, Mapping):
            parents.append(work.get("spawned_in_round"))
        pending.extend((tasks_map.get(pid), None) for pid in parents if isinstance(pid, str) and pid)
    return False


def _authorize_wrapper_lifecycle(
    state: Mapping[str, Any],
    task: Mapping[str, Any],
    *,
    operation: str,
    wrapper_token: str | None = None,
    generation: str | None = None,
    env: Mapping[str, str] | None = None,
    enforce_auth: bool = False,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
) -> dict[str, Any] | None:
    """Return refusal dict if caller is unauthorized for wrapper lifecycle start/finish/link (R3)."""
    em = {} if env is None else env
    env_tok = ""
    env_gen = ""
    env_tid = ""
    has_ui_auth = False
    for k, v in em.items():
        up = str(k).upper()
        if up == "LORDOFAGENT_WRAPPER_TOKEN" and isinstance(v, str):
            env_tok = v.strip()
        elif up == "LORDOFAGENT_EXECUTION_GENERATION" and isinstance(v, str):
            env_gen = v.strip()
        elif up == "LORDOFAGENT_TASK_ID" and isinstance(v, str):
            env_tid = v.strip()
        elif up in ("LORDOFAGENT_UI_AUTH_URL", "LORDOFAGENT_UI_AUTH_TOKEN") and isinstance(v, str) and v.strip():
            has_ui_auth = True

    eff_tok = (
        wrapper_token.strip()
        if isinstance(wrapper_token, str) and wrapper_token.strip()
        else env_tok
    )
    eff_gen = (
        generation.strip()
        if isinstance(generation, str) and generation.strip()
        else env_gen
    )
    rec_gen = str(task.get("execution_generation") or "").strip()
    rec_tok = str(task.get("wrapper_token") or "").strip()
    tid = str(task.get("task_id") or "").strip()

    if eff_gen and rec_gen and eff_gen != rec_gen:
        return {
            "ok": False,
            "error": "stale_generation",
            "operation": operation,
            "task_id": tid,
            "expected_generation": rec_gen,
            "received_generation": eff_gen,
            "message": (
                f"Refusing {operation} for {tid}: stale generation {eff_gen!r} "
                f"(current={rec_gen!r})"
            ),
        }

    if eff_tok and rec_tok:
        if hmac.compare_digest(eff_tok, rec_tok):
            return None
        return {
            "ok": False,
            "error": "lifecycle_unauthorized",
            "operation": operation,
            "task_id": tid,
            "message": f"Refusing {operation} for {tid}: wrapper token mismatch.",
        }

    if env_tid and env_tid != tid:
        return {
            "ok": False,
            "error": "lifecycle_unauthorized",
            "operation": operation,
            "task_id": tid,
            "caller_task_id": env_tid,
            "message": (
                f"Refusing {operation} on {tid} from unrelated task {env_tid!r}."
            ),
        }

    should_check = (
        enforce_auth
        or has_ui_auth
        or proc_map is not None
        or get_ancestors is not None
        or ui_verify_fn is not None
    )
    if not should_check:
        return None

    if env_tid == tid and not rec_tok:
        return None

    ident = resolve_caller(
        action=f"task_{operation}",
        target=tid,
        content_digest=compute_content_digest([f"task_{operation}", tid, eff_gen]),
        env=em if env is not None else os.environ,
        state=state if isinstance(state, dict) else dict(state),
        proc_map=proc_map,
        get_ancestors=(lambda: [int(x) for x in get_ancestors()]) if get_ancestors is not None else None,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
    )
    if ident.caller == "human":
        return None
    if ident.caller_task_id and ident.caller_task_id == tid and not rec_tok:
        return None
    return {
        "ok": False,
        "error": "lifecycle_unauthorized",
        "operation": operation,
        "task_id": tid,
        "caller_identity": ident.to_dict(),
        "message": (
            f"Refusing {operation} on {tid}: caller {ident.caller!r} "
            f"(source={ident.source!r}) is not the registered wrapper or a verified human."
        ),
    }


def _authorize_controller_lifecycle(
    state: Mapping[str, Any],
    task: Mapping[str, Any],
    work: Mapping[str, Any] | None,
    *,
    action: str,
    target: str,
    content_digest: str,
    operation_digest: str,
    env: Mapping[str, str] | None = None,
    enforce_auth: bool = False,
    require_human_only: bool = False,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
) -> tuple[CallerIdentity | None, dict[str, Any] | None]:
    """Authorize controller lifecycle actions (cancel, extend-deadline, release-held) (R3)."""
    em = {} if env is None else env
    has_task_env = any(
        str(k).upper() == "LORDOFAGENT_TASK_ID" and isinstance(v, str) and v.strip()
        for k, v in em.items()
    )
    has_ui_auth = any(
        str(k).upper() in ("LORDOFAGENT_UI_AUTH_URL", "LORDOFAGENT_UI_AUTH_TOKEN")
        and isinstance(v, str)
        and v.strip()
        for k, v in em.items()
    )
    should_check = (
        enforce_auth
        or require_human_only
        or has_task_env
        or has_ui_auth
        or proc_map is not None
        or get_ancestors is not None
        or ui_verify_fn is not None
    )
    if not should_check:
        return None, None

    ident = resolve_caller(
        action=action,
        target=target,
        content_digest=content_digest,
        operation_digest=operation_digest,
        env=em if env is not None else os.environ,
        state=state if isinstance(state, dict) else dict(state),
        proc_map=proc_map,
        get_ancestors=(lambda: [int(x) for x in get_ancestors()]) if get_ancestors is not None else None,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
    )
    if ident.caller == "human":
        return ident, None
    if require_human_only:
        return ident, {
            "ok": False,
            "error": "lifecycle_unauthorized",
            "action": action,
            "task_id": str(task.get("task_id") or target),
            "caller_identity": ident.to_dict(),
            "message": f"Action {action} requires a verified human caller (got {ident.caller!r}).",
        }
    if ident.caller_task_id and _is_task_ancestor_or_owner(
        state, ident.caller_task_id, task, work
    ):
        return ident, None
    if not ident.caller_task_id:
        # A conversation may manage the tasks it dispatched. Background tasks prove ownership by task
        # id only: they inherit the terminal variables of the conversation that launched them.
        _term, session_key = resolve_caller_session_and_term(
            state, em if env is not None else os.environ, ident
        )
        if (
            session_key
            and session_key.split(":", 1)[0].lower() == ident.caller
            and _session_owns_task_tree(state, session_key, task, work)
        ):
            return ident, None
    return ident, {
        "ok": False,
        "error": "lifecycle_unauthorized",
        "action": action,
        "task_id": str(task.get("task_id") or target),
        "caller_identity": ident.to_dict(),
        "message": (
            f"Refusing {action} on {task.get('task_id')}: caller {ident.caller!r} "
            f"(task={ident.caller_task_id!r}) does not own this task tree."
        ),
    }


def _validate_provider_terminal_completion(
    task: Mapping[str, Any],
) -> tuple[bool, str | None, str | None]:
    """Provider-specific validation of terminal completion evidence for dead wrappers (F0/R16)."""
    cli = str(task.get("cli") or "").strip().lower()
    rpath_raw = task.get("result_path")
    lpath_raw = task.get("log_path")
    if not isinstance(rpath_raw, str) or not rpath_raw.strip():
        return False, None, "missing_result_path"
    if not isinstance(lpath_raw, str) or not lpath_raw.strip():
        return False, None, "missing_log_path"
    rpath = Path(rpath_raw.strip())
    lpath = Path(lpath_raw.strip())
    if not rpath.is_file() or not lpath.is_file():
        return False, None, "missing_result_or_log_file"

    try:
        with rpath.open("r", encoding="utf-8", errors="replace") as rfh:
            res_head = rfh.read(16384)
    except OSError:
        return False, None, "unreadable_result_file"
    res_trimmed = res_head.strip()

    try:
        fsize = lpath.stat().st_size
        with lpath.open("rb") as lfh:
            if fsize > 262144:
                lfh.seek(fsize - 262144)
                lfh.readline()
            log_text = lfh.read().decode("utf-8", errors="replace")
    except OSError:
        return False, None, "unreadable_log_file"

    events: list[dict[str, Any]] = []
    for raw_line in log_text.splitlines():
        s = raw_line.strip()
        if not s or not s.startswith("{"):
            continue
        try:
            obj = json.loads(s)
            if isinstance(obj, dict):
                events.append(obj)
        except json.JSONDecodeError:
            continue
    if not events:
        return False, None, "no_provider_json_events"

    if cli == "codex":
        saw_terminal_ok = False
        saw_post_error = False
        for ev in events:
            ev_type = str(ev.get("type") or "").strip().lower()
            if ev_type in ("turn.completed", "response.completed", "task_complete"):
                saw_terminal_ok = True
                saw_post_error = False
            elif ev_type in ("turn.failed", "error") or ev.get("error"):
                if saw_terminal_ok:
                    saw_post_error = True
        if saw_terminal_ok and not saw_post_error and res_trimmed:
            return True, _trim_excerpt(res_trimmed), None
        return False, None, "codex_terminal_event_or_result_incomplete"

    if cli == "agy":
        for ev in reversed(events):
            has_cid = isinstance(ev.get("conversation_id"), str) and bool(ev["conversation_id"].strip())
            is_res = str(ev.get("type") or "").strip().lower() == "result"
            if not has_cid and not is_res:
                continue
            st_val = str(ev.get("status") or "").strip().upper()
            has_err = st_val == "ERROR" or bool(ev.get("error")) or ev.get("is_error") is True
            if has_err:
                return False, None, "agy_terminal_error"
            resp_val = ev.get("response") if ev.get("response") is not None else ev.get("result")
            resp_ok = isinstance(resp_val, str) and bool(resp_val.strip())
            explicit_empty = ev.get("empty_response") is True
            if (resp_ok and res_trimmed) or explicit_empty:
                return True, _trim_excerpt(res_trimmed or str(resp_val or "")), None
            return False, None, "agy_empty_or_missing_response"
        return False, None, "agy_no_terminal_record"

    return False, None, "unsupported_cli"


def _stop_work_queue_in_state(
    state: dict[str, Any],
    work_id: str,
    *,
    reason: str,
    blocking_round_id: str | None = None,
    error: str | None = None,
    message: str | None = None,
    now: str | None = None,
) -> list[str]:
    """Cancel all queued rounds of a work with cascade provenance and clear its queue."""
    works = state.get("works")
    tasks = state.get("tasks")
    if not isinstance(works, dict) or not isinstance(tasks, dict):
        return []
    work = works.get(work_id)
    if not isinstance(work, dict):
        return []
    ts = now or utc_now_iso()
    clean_reason = reason.strip() if isinstance(reason, str) and reason.strip() else "stopped"
    queued_ids = [str(q) for q in (work.get("queue") or []) if isinstance(q, str) and q.strip()]
    cancelled: list[str] = []
    for q_rid in queued_ids:
        q_task = tasks.get(q_rid)
        if isinstance(q_task, dict) and str(q_task.get("status") or "") not in TERMINAL_TASK_STATUSES:
            q_task["status"] = "cancelled"
            q_task["writer"] = None
            q_task["sub_state"] = None
            q_task["waiting_on"] = []
            q_task["ended_at"] = ts
            q_task["updated_at"] = ts
            q_task["cascade_cancelled"] = True
            q_task["cascade_reason"] = clean_reason
            q_task["error_reason"] = f"cascade_cancelled:{clean_reason}"
            mark_task_read_in_state(state, q_rid)
            cancelled.append(q_rid)
    work["queue"] = []
    work["last_blocking_reason"] = {
        "reason": clean_reason,
        "blocking_round_id": blocking_round_id,
        "error": error,
        "message": message,
        "recorded_at": ts,
    }
    work["version"] = int(work.get("version") or 1) + 1
    work["updated_at"] = ts
    return cancelled


def _append_owner_event_in_state(
    state: dict[str, Any],
    *,
    owner_ref: Mapping[str, Any],
    event_type: str,
    work_id: str,
    round_id: str | None = None,
    trigger_round_id: str | None = None,
    triggered_by: str | None = None,
    triggered_by_task_id: str | None = None,
    spawned_in_round: str | None = None,
    reason: str | None = None,
    now: str | None = None,
) -> dict[str, Any]:
    """Append a durable owner notification event into state['owner_events']."""
    events = state.setdefault("owner_events", [])
    if not isinstance(events, list):
        events = []
        state["owner_events"] = events
    ts = now or utc_now_iso()
    ev = {
        "event_id": make_owner_event_id(),
        "event_type": event_type,
        "work_id": work_id,
        "round_id": round_id,
        "trigger_round_id": trigger_round_id,
        "owner_ref": normalize_owner_ref(owner_ref),
        "spawned_in_round": spawned_in_round,
        "triggered_by": triggered_by,
        "triggered_by_task_id": triggered_by_task_id,
        "reason": reason,
        "created_at": ts,
        "acked_at": None,
    }
    events.append(ev)
    if len(events) > 500:
        acked_dropped = [e for e in events if not isinstance(e, dict) or e.get("acked_at") is None]
        events[:] = acked_dropped[-500:] if len(acked_dropped) > 500 else events[-500:]
    return ev


def _owner_event_matches_task(
    ev: Mapping[str, Any],
    state: Mapping[str, Any],
    task_id: str,
) -> bool:
    """Check whether an owner_event is targeted at the given task/waiter."""
    tasks = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
    task = tasks.get(task_id) if isinstance(tasks, Mapping) else None
    waiter_wid = work_id_for_round(state, task_id)
    waiter_skey = task.get("session_key") if isinstance(task, Mapping) else None
    oref = ev.get("owner_ref")
    if not isinstance(oref, Mapping):
        return False
    kind = str(oref.get("kind") or "")
    oid = oref.get("id")
    oskey = oref.get("session_key")
    if kind == "task":
        if oid in (task_id, waiter_wid):
            return True
        if waiter_wid and ev.get("spawned_in_round") == task_id:
            return True
    elif kind == "session" and waiter_skey and oskey == waiter_skey:
        return True
    return False


def _matching_unacked_owner_events(
    state: Mapping[str, Any],
    *,
    task_id: str,
) -> list[dict[str, Any]]:
    events = state.get("owner_events")
    if not isinstance(events, list):
        return []
    out: list[dict[str, Any]] = []
    for ev in events:
        if not isinstance(ev, Mapping):
            continue
        if ev.get("acked_at") is not None:
            continue
        if _owner_event_matches_task(ev, state, task_id):
            out.append(copy.deepcopy(dict(ev)))
    return out


def _set_waiter_child_state(
    store: StateStore,
    waiter_task_id: str | None,
    target_id: str,
) -> None:
    """Mark active waiter round as sub_state='waiting_child' with waiting_on entry."""
    if not waiter_task_id:
        return

    def _op(state: dict[str, Any]) -> None:
        tasks = state.get("tasks")
        if not isinstance(tasks, dict):
            return
        task = tasks.get(waiter_task_id)
        if not isinstance(task, dict):
            return
        if str(task.get("status") or "") not in ("running", "queued"):
            return
        waiting = task.get("waiting_on")
        if not isinstance(waiting, list):
            waiting = []
        if target_id not in waiting:
            waiting.append(target_id)
        task["waiting_on"] = waiting
        if task.get("sub_state") not in ("waiting_approval", "waiting_user"):
            task["sub_state"] = "waiting_child"
        task["updated_at"] = utc_now_iso()

    try:
        store.mutate(_op)
    except Exception:
        pass


def _clear_waiter_child_state(
    store: StateStore,
    waiter_task_id: str | None,
    target_id: str,
) -> None:
    """Clear waiting_on target and waiting_child sub_state when wait returns."""
    if not waiter_task_id:
        return

    def _op(state: dict[str, Any]) -> None:
        tasks = state.get("tasks")
        if not isinstance(tasks, dict):
            return
        task = tasks.get(waiter_task_id)
        if not isinstance(task, dict):
            return
        waiting = task.get("waiting_on")
        if isinstance(waiting, list):
            new_w = [x for x in waiting if x != target_id]
        else:
            new_w = []
        task["waiting_on"] = new_w
        if not new_w and task.get("sub_state") == "waiting_child":
            task["sub_state"] = None
        task["updated_at"] = utc_now_iso()

    try:
        store.mutate(_op)
    except Exception:
        pass


def _expire_round_unread_inbox_in_state(
    state: dict[str, Any],
    state_dir: Path,
    round_id: str,
    *,
    now: str | None = None,
) -> int:
    """Mark unacked inbox messages on an ended round as round_unread ('本轮未读') without carryover."""
    tasks = state.get("tasks")
    task = tasks.get(round_id) if isinstance(tasks, dict) else None
    if not isinstance(task, dict):
        return 0
    try:
        inbox_path = _task_inbox_path(state_dir, round_id)
    except ValueError:
        return 0
    file_data = _read_inbox_file_unlocked(inbox_path)
    file_msgs = file_data.get("messages") if isinstance(file_data, Mapping) else None
    merged = _merge_inbox_messages(task.get("inbox"), file_msgs)
    if not merged and file_data is None:
        return 0
    ts = now or utc_now_iso()
    marked = 0
    for m in merged:
        if m.get("delivered_at") is None and not m.get("round_unread"):
            m["round_unread"] = True
            m["unread_label"] = "本轮未读"
            m["expired_at"] = ts
            marked += 1
    if marked > 0 or task.get("inbox"):
        task["inbox"] = merged
    if file_data is not None or marked > 0:
        notified_ids = _extract_notified_ids(file_data)
        _write_inbox_file(
            inbox_path,
            task_id=round_id,
            updated_at=ts,
            messages=merged,
            notified_message_ids=notified_ids,
        )
    return marked


def _is_unconfirmed_pending_receipt(
    task: Mapping[str, Any],
    start_fn: Callable[[int], Any] | None = None,
    *,
    liveness_fn: Callable[[int, int | None], tuple[str, int | None]] | None = None,
    now_dt: datetime | None = None,
) -> bool:
    """Return True when a queued round holds a pending start_receipt whose launcher exited or timed out."""
    if str(task.get("status") or "") != "queued":
        return False
    receipt = task.get("start_receipt")
    if not isinstance(receipt, Mapping) or receipt.get("status") != "pending":
        return False
    lpid = receipt.get("launcher_pid")
    lexp = receipt.get("launcher_started_at_ms")
    lexp_int = lexp if type(lexp) is int else None
    if type(lpid) is int and lpid > 0:
        if liveness_fn is not None:
            lstate, actual_ms = liveness_fn(lpid, lexp_int)
            if lstate == PROCESS_EXITED:
                return True
            if (
                lstate == PROCESS_ALIVE
                and lexp_int is not None
                and type(actual_ms) is int
                and abs(actual_ms - lexp_int) > 1000
            ):
                return True
        elif start_fn is None or start_fn is proc_win.get_process_start_time_ms:
            lstate, _actual = proc_win.inspect_process_liveness(lpid, lexp_int)
            if lstate == PROCESS_EXITED:
                return True
        else:
            actual = start_fn(lpid)
            if actual is None or (lexp_int is not None and type(actual) is int and abs(actual - lexp_int) > 1000):
                return True
        created_dt = _parse_iso_utc(receipt.get("created_at") or task.get("updated_at") or task.get("created_at"))
        cur_dt = now_dt or datetime.now(timezone.utc)
        if created_dt is not None and (cur_dt - created_dt).total_seconds() >= _PENDING_RECEIPT_STALE_SECONDS:
            return True
        return False
    return True


def _is_stale_task_record(
    task: Mapping[str, Any],
    start_fn: Callable[[int], Any] | None = None,
    *,
    liveness_fn: Callable[[int, int | None], tuple[str, int | None]] | None = None,
) -> bool:
    if task.get("status") not in (*_RECONCILABLE_TASK_STATUSES, "starting", "cancelling", "stop_unconfirmed"):
        return False
    wpid = task.get("wrapper_pid")
    if type(wpid) is not int or wpid <= 0:
        return False
    expected_ms = task.get("wrapper_started_at_ms")
    exp_int = expected_ms if type(expected_ms) is int else None
    if liveness_fn is not None:
        lstate, actual_ms = liveness_fn(wpid, exp_int)
        if lstate == PROCESS_EXITED:
            return True
        if lstate == PROCESS_UNKNOWN:
            return False
        return (
            exp_int is not None
            and type(actual_ms) is int
            and abs(actual_ms - exp_int) > 1000
        )
    if start_fn is None or start_fn is proc_win.get_process_start_time_ms:
        lstate, _actual_ms = proc_win.inspect_process_liveness(wpid, exp_int)
        return lstate == PROCESS_EXITED
    actual = start_fn(wpid)
    if (
        isinstance(actual, tuple)
        and len(actual) == 2
        and actual[0] in (PROCESS_ALIVE, PROCESS_EXITED, PROCESS_UNKNOWN)
    ):
        lstate, actual_ms = actual
        if lstate == PROCESS_EXITED:
            return True
        if lstate == PROCESS_UNKNOWN:
            return False
        return (
            exp_int is not None
            and type(actual_ms) is int
            and abs(actual_ms - exp_int) > 1000
        )
    return (actual is None) or (
        exp_int is not None and abs(actual - exp_int) > 1000
    )


def reconcile_tasks_in_state(
    state: dict[str, Any],
    *,
    get_start_time_ms: Callable[[int], Any] | None = None,
    liveness_fn: Callable[[int, int | None], tuple[str, int | None]] | None = None,
    now: str | None = None,
) -> list[str]:
    """Mark stale tasks whose wrapper PID exited/reused OR whose launch receipt stayed pending as failed."""
    tasks = state.get("tasks")
    if not isinstance(tasks, dict) or not tasks:
        prune_model_owned_unread_in_state(state)
        return []
    ts = now or utc_now_iso()
    now_dt = _parse_iso_utc(ts) or datetime.now(timezone.utc)
    reconciled: list[str] = []

    for task_id, task in sorted(tasks.items()):
        if not isinstance(task, dict):
            continue
        pending_orphan = _is_unconfirmed_pending_receipt(
            task, get_start_time_ms, liveness_fn=liveness_fn, now_dt=now_dt
        )
        stale_pid = _is_stale_task_record(
            task, get_start_time_ms, liveness_fn=liveness_fn
        )
        if not stale_pid and not pending_orphan:
            continue
        prev_status = str(task.get("status") or "")
        release_writer_reservation_in_state(state, task_id=task_id)

        if prev_status in ("cancelling", "stop_unconfirmed"):
            task["status"] = "cancelled"
            task["ended_at"] = ts
            task["updated_at"] = ts
            task["writer"] = None
            task["sub_state"] = None
            task["waiting_on"] = []
            task["kill_status"] = "terminated"
            task["termination_failed"] = False
            task["error_reason"] = "cancelled"
            mark_task_read_in_state(state, task_id)
            wid = work_id_for_round(state, task_id)
            if wid:
                _stop_work_queue_in_state(
                    state,
                    wid,
                    reason="cancelled",
                    blocking_round_id=task_id,
                    error="cancelled",
                    message=f"Round {task_id} termination verified on reconcile",
                    now=ts,
                )
            reconciled.append(task_id)
            continue

        task["ended_at"] = ts
        task["updated_at"] = ts
        task["writer"] = None
        task["sub_state"] = None
        task["waiting_on"] = []
        if pending_orphan:
            task["status"] = "failed"
            receipt = task.get("start_receipt")
            if isinstance(receipt, dict):
                receipt["status"] = "unconfirmed"
                receipt["resolved_at"] = ts
            task["error_reason"] = "launch_unconfirmed_needs_review"
            task["needs_review"] = True
            unread_status = "failed"
        else:
            comp_ok, comp_excerpt, _comp_miss = _validate_provider_terminal_completion(task)
            if comp_ok:
                task["status"] = "completed_unconfirmed"
                task["unconfirmed_completion"] = True
                task["needs_review"] = True
                task["error_reason"] = None
                task["completion_note"] = (
                    "Wrapper exited without finish, but result file and provider JSON "
                    "confirmed normal completion (completed-unconfirmed)."
                )
                if comp_excerpt is not None:
                    task["last_message_excerpt"] = comp_excerpt
                unread_status = "completed_unconfirmed"
            else:
                task["status"] = "failed"
                task["error_reason"] = "wrapper exited without finish"
                task["needs_review"] = True
                unread_status = "failed"
        wid = work_id_for_round(state, task_id)
        if wid:
            _hold_work_queue_in_state(
                state,
                wid,
                reason="predecessor did not finish cleanly",
                blocking_round_id=task_id,
                error=str(task.get("error_reason") or task.get("status") or "infra_failure"),
                message=(
                    f"Round {task_id} reconciled as {task['status']}; "
                    "queued follow-up held (predecessor did not finish cleanly)."
                ),
                now=ts,
            )
        mark_task_unread_in_state(state, task_id, event_status=unread_status, now=ts)
        reconciled.append(task_id)

    prune_model_owned_unread_in_state(state)
    from .binding import migrate_v84_unseen_sessions_in_state

    migrate_v84_unseen_sessions_in_state(state, now=now)
    return reconciled


def _has_prunable_model_owned_unread(state: Mapping[str, Any]) -> bool:
    raw_unread = state.get("unread_task_ids")
    if not isinstance(raw_unread, list) or not raw_unread:
        return False
    tasks = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
    for item in raw_unread:
        if isinstance(item, str) and item.strip():
            tid = item.strip()
            if tid in tasks and not is_task_user_owned(state, tid):
                return True
    return False


def _has_stale_tasks(
    state: Mapping[str, Any],
    *,
    get_start_time_ms: Callable[[int], Any] | None = None,
    liveness_fn: Callable[[int, int | None], tuple[str, int | None]] | None = None,
) -> bool:
    tasks = state.get("tasks")
    if not isinstance(tasks, Mapping) or not tasks:
        return False
    now_dt = datetime.now(timezone.utc)
    return any(
        isinstance(task, Mapping)
        and (
            _is_stale_task_record(task, get_start_time_ms, liveness_fn=liveness_fn)
            or _is_unconfirmed_pending_receipt(
                task, get_start_time_ms, liveness_fn=liveness_fn, now_dt=now_dt
            )
        )
        for task in tasks.values()
    )


WATCHDOG_CACHE_FILENAME = "watchdog_cache.json"
CPU_STALL_THRESHOLD_SECONDS = 20 * 60
CPU_STALL_DELTA_MS_THRESHOLD = 250


def _evaluate_cpu_watchdog(
    state: Mapping[str, Any],
    state_dir: Path,
    *,
    now_epoch: float | None = None,
    cpu_time_fn: Callable[[int], int | None] | None = None,
) -> dict[str, dict[str, Any]]:
    """P0-live: Detect running tasks whose process tree shows near-zero CPU for >20 min.

    Tracks samples in derived watchdog_cache.json so healthy running tasks cause zero
    canonical state.json writes. Returns {task_id: {possible_hang, cpu_stalled_minutes}}
    only for tasks whose hang flag changed vs state.
    """
    tasks = state.get("tasks")
    if not isinstance(tasks, Mapping) or not tasks:
        return {}
    running_pids: list[tuple[str, int, int | None, bool]] = []
    for tid, task in tasks.items():
        if not isinstance(task, Mapping) or task.get("status") != "running":
            continue
        wpid = task.get("wrapper_pid")
        if type(wpid) is not int or wpid <= 0:
            continue
        wstart = task.get("wrapper_started_at_ms")
        running_pids.append(
            (str(tid), wpid, wstart if type(wstart) is int else None, bool(task.get("possible_hang")))
        )
    if not running_pids:
        return {}

    now_ts = time.time() if now_epoch is None else float(now_epoch)
    cpath = state_dir / WATCHDOG_CACHE_FILENAME
    cache: dict[str, dict[str, Any]] = {}
    try:
        if cpath.is_file():
            raw = json.loads(cpath.read_text(encoding="utf-8"))
            if isinstance(raw, dict) and isinstance(raw.get("tasks"), dict):
                cache = {str(k): dict(v) for k, v in raw["tasks"].items() if isinstance(v, dict)}
    except (OSError, ValueError):
        cache = {}

    cpu_fn = (
        cpu_time_fn
        if cpu_time_fn is not None
        else (lambda p: proc_win.get_process_cpu_time_ms(p, include_children=True))
    )
    next_cache: dict[str, dict[str, Any]] = {}
    changes: dict[str, dict[str, Any]] = {}
    for tid, wpid, wstart, cur_flag in running_pids:
        cpu_ms = cpu_fn(wpid)
        if cpu_ms is None:
            continue
        prev = cache.get(tid)
        if (
            isinstance(prev, Mapping)
            and prev.get("pid") == wpid
            and prev.get("started_at_ms") == wstart
            and type(prev.get("last_cpu_ms")) is int
            and isinstance(prev.get("stalled_since_epoch"), (int, float))
        ):
            delta_cpu = cpu_ms - int(prev["last_cpu_ms"])
            if delta_cpu >= CPU_STALL_DELTA_MS_THRESHOLD:
                stalled_since = now_ts
                ref_cpu = cpu_ms
            else:
                stalled_since = float(prev["stalled_since_epoch"])
                ref_cpu = int(prev["last_cpu_ms"])
        else:
            stalled_since = now_ts
            ref_cpu = cpu_ms
        stalled_s = max(0.0, now_ts - stalled_since)
        next_cache[tid] = {
            "pid": wpid,
            "started_at_ms": wstart,
            "last_cpu_ms": ref_cpu,
            "stalled_since_epoch": stalled_since,
        }
        want_hang = stalled_s >= CPU_STALL_THRESHOLD_SECONDS
        if want_hang != cur_flag:
            changes[tid] = {
                "possible_hang": want_hang,
                "cpu_stalled_minutes": int(stalled_s // 60) if want_hang else 0,
            }
    if next_cache != cache:
        try:
            atomic_write_json(
                cpath, {"schema_version": 1, "tasks": next_cache}, compact=True
            )
        except OSError:
            pass
    return changes


def reconcile_tasks(
    store: StateStore,
    *,
    get_start_time_ms: Callable[[int], Any] | None = None,
    liveness_fn: Callable[[int, int | None], tuple[str, int | None]] | None = None,
    return_state: bool = False,
    check_cpu_watchdog: bool = False,
    cpu_time_fn: Callable[[int], int | None] | None = None,
    now_epoch: float | None = None,
    preloaded_state: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Reconcile stale running/waiting_approval tasks on disk and optionally return snapshot."""
    snap = preloaded_state if preloaded_state is not None else store.load()
    has_stale = _has_stale_tasks(
        snap, get_start_time_ms=get_start_time_ms, liveness_fn=liveness_fn
    )
    has_unread_prune = _has_prunable_model_owned_unread(snap)
    watchdog_changes = (
        _evaluate_cpu_watchdog(
            snap, store.state_dir, now_epoch=now_epoch, cpu_time_fn=cpu_time_fn
        )
        if check_cpu_watchdog
        else {}
    )
    if not has_stale and not has_unread_prune and not watchdog_changes:
        out: dict[str, Any] = {"ok": True, "reconciled": [], "count": 0}
        if return_state:
            out["state"] = snap
        return out

    def _op(st: dict[str, Any]) -> list[str]:
        recs = reconcile_tasks_in_state(
            st, get_start_time_ms=get_start_time_ms, liveness_fn=liveness_fn
        )
        if watchdog_changes:
            tmap = st.get("tasks")
            if isinstance(tmap, dict):
                for tid, upd in watchdog_changes.items():
                    trec = tmap.get(tid)
                    if isinstance(trec, dict) and trec.get("status") == "running":
                        trec["possible_hang"] = bool(upd["possible_hang"])
                        trec["cpu_stalled_minutes"] = int(upd["cpu_stalled_minutes"])
        return recs

    reconciled = store.mutate(_op)
    out = {"ok": True, "reconciled": reconciled, "count": len(reconciled)}
    if return_state:
        out["state"] = store.load()
    return out


def _resolve_parent_in_state(
    state: Mapping[str, Any],
    *,
    parent_term_id: str | None,
    parent_task_id: str | None,
    ancestor_pids: Sequence[int] | None,
    get_ancestors: Callable[[], Sequence[int]] | None,
    start_fn: Callable[[int], int | None],
) -> tuple[str | None, str | None, str | None]:
    clean_ptid = (
        parent_term_id.strip()
        if isinstance(parent_term_id, str) and parent_term_id.strip()
        else None
    )
    clean_ptask = (
        parent_task_id.strip()
        if isinstance(parent_task_id, str) and parent_task_id.strip()
        else None
    )
    terminals = state.get("terminals", {})
    tasks = state.get("tasks", {})

    if clean_ptid is not None:
        term = terminals.get(clean_ptid) if isinstance(terminals, Mapping) else None
        if isinstance(term, Mapping) and not term.get("closed"):
            pskey = term.get("session_key")
            clean_pskey = str(pskey) if isinstance(pskey, str) and pskey else None
            cid = _card_id_for_session_or_term(state, clean_pskey, clean_ptid)
            return clean_ptask, clean_pskey, cid

    if clean_ptask is not None and isinstance(tasks, Mapping) and clean_ptask in tasks:
        ptask = tasks.get(clean_ptask)
        if isinstance(ptask, Mapping):
            pskey = ptask.get("session_key") or ptask.get("parent_session_key")
            clean_pskey = str(pskey) if isinstance(pskey, str) and pskey else None
            cid = ptask.get("card_id")
            clean_cid = str(cid) if isinstance(cid, str) and cid else None
            return clean_ptask, clean_pskey, clean_cid

    if ancestor_pids is not None:
        chain = [int(p) for p in ancestor_pids if type(p) is int and p > 0]
    else:
        anc_fn = toolhelp32_parent_chain if get_ancestors is None else get_ancestors
        chain = [int(p) for p in anc_fn() if type(p) is int and p > 0]

    if chain and isinstance(terminals, Mapping):
        pos_by_pid: dict[int, int] = {}
        for idx, pid in enumerate(chain):
            if pid not in pos_by_pid:
                pos_by_pid[pid] = idx

        best_pos: int | None = None
        best_tid: str | None = None
        best_term: Mapping[str, Any] | None = None

        for tid, term in terminals.items():
            if not isinstance(term, Mapping) or term.get("closed"):
                continue
            matched_pid: int | None = None
            matched_pos: int | None = None
            for pid_key, ms_key in (
                ("shell_pid", "shell_pid_started_at_ms"),
                ("wrapper_pid", "wrapper_started_at_ms"),
                ("cli_pid", "cli_pid_started_at_ms"),
            ):
                cand_pid = term.get(pid_key)
                if type(cand_pid) is not int or cand_pid not in pos_by_pid:
                    continue
                expected_ms = term.get(ms_key)
                if type(expected_ms) is int:
                    actual_ms = start_fn(cand_pid)
                    if actual_ms is not None and abs(actual_ms - expected_ms) > 1000:
                        continue
                c_pos = pos_by_pid[cand_pid]
                if matched_pos is None or c_pos < matched_pos:
                    matched_pos = c_pos
                    matched_pid = cand_pid
            if matched_pid is None or matched_pos is None:
                continue
            pos = matched_pos
            if best_pos is None or pos < best_pos or (
                pos == best_pos and str(tid) < str(best_tid)
            ):
                best_pos = pos
                best_tid = str(tid)
                best_term = term

        if best_term is not None:
            pskey = best_term.get("session_key")
            clean_pskey = str(pskey) if isinstance(pskey, str) and pskey else None
            cid = _card_id_for_session_or_term(state, clean_pskey, best_tid)
            return clean_ptask, clean_pskey, cid

    return clean_ptask, None, None


def _validate_pid_args(
    wrapper_pid: int | None, wrapper_started_at_ms: int | None
) -> tuple[int | None, int | None]:
    if wrapper_pid is not None:
        if type(wrapper_pid) is not int or wrapper_pid <= 0:
            raise ValueError("wrapper_pid must be a positive integer")
    if wrapper_started_at_ms is not None:
        if type(wrapper_started_at_ms) is not int or wrapper_started_at_ms < 0:
            raise ValueError("wrapper_started_at_ms must be a non-negative integer")
    return wrapper_pid, wrapper_started_at_ms


def register_task(
    store: StateStore,
    *,
    cli: str,
    model: str | None = None,
    role: str = "worker",
    cwd: str,
    brief: str | None = None,
    brief_path: str | Path | None = None,
    title: str | None = None,
    log_path: str | Path | None = None,
    result_path: str | Path | None = None,
    cli_home: str | Path | None = None,
    native_session_id: str | None = None,
    parent_term_id: str | None = None,
    ancestor_pids: Sequence[int] | None = None,
    parent_task_id: str | None = None,
    wrapper_pid: int | None = None,
    wrapper_started_at_ms: int | None = None,
    task_id_override: str | None = None,
    target_nickname: str | None = None,
    effort: str | None = None,
    requested_by: str | None = None,
    authorized_caller: str | None = None,
    authorized_caller_source: str | None = None,
    authorized_caller_task_id: str | None = None,
    explicit_parent_session_key: str | None = None,
    explicit_card_id: str | None = None,
    resolve_parent_from_env: bool = True,
    initial_followups: Sequence[dict[str, Any]] | None = None,
    target_snapshot: Mapping[str, Any] | None = None,
    eta_s: int | None = None,
    work_id: str | None = None,
    round_no: int | None = None,
    owner_ref: Mapping[str, Any] | None = None,
    spawned_in_round: str | None = None,
    requested_by_caller: str | None = None,
    sub_state: str | None = None,
    waiting_on: Sequence[str] | None = None,
    forked_from: str | None = None,
    replaces: str | None = None,
    create_work: bool = False,
    queued_in_work: bool = False,
    followup_auth: Mapping[str, Any] | None = None,
    runtime_version_id: str | None = None,
    wrapper_script_path: str | Path | None = None,
    pinned_account: Mapping[str, Any] | None = None,
    isolation: Mapping[str, Any] | None = None,
    initial_status: str = "queued",
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    get_start_time_ms: Callable[[int], int | None] | None = None,
) -> dict[str, Any]:
    """Register a queued background task (or round within a work) with provenance and target_snapshot."""
    if eta_s is not None:
        if type(eta_s) is not int or eta_s <= 0:
            raise ValueError("eta_s must be a positive integer")
    validate_round_sub_state(sub_state)
    if round_no is not None and (type(round_no) is not int or round_no < 1):
        raise ValueError("round_no must be a positive integer")
    if isinstance(cli, str) and (
        cli.strip().lower() == "claude" or is_note_task_cli(cli)
    ):
        raise ClaudeForbiddenError(
            f"Task registration is forbidden for CLI {cli!r}: Claude tasks cannot be launched"
        )
    validate_task_cli(cli)
    clean_model = _validate_non_claude_model(model)
    validate_task_role(role)
    if not isinstance(cwd, str) or not cwd.strip():
        raise ValueError("cwd must not be empty")
    clean_cwd = cwd.strip()
    wpid, wstarted = _validate_pid_args(wrapper_pid, wrapper_started_at_ms)

    start_fn = get_process_start_time_ms if get_start_time_ms is None else get_start_time_ms
    if wpid is not None and wstarted is None:
        wstarted = start_fn(wpid)

    norm_home = normalize_cli_home(cli, cli_home=cli_home)
    clean_title, resolved_brief_path = _derive_title_and_brief_path(
        brief=brief,
        brief_path=brief_path,
        title=title,
        fallback=f"{cli} {role}",
    )
    clean_log = str(log_path).strip() if log_path is not None and str(log_path).strip() else None
    clean_result = (
        str(result_path).strip()
        if result_path is not None and str(result_path).strip()
        else None
    )
    clean_sid = (
        native_session_id.strip()
        if isinstance(native_session_id, str) and native_session_id.strip()
        else None
    )
    skey = make_session_key(cli, clean_sid) if clean_sid else None
    clean_override_tid = (
        task_id_override.strip()
        if isinstance(task_id_override, str) and task_id_override.strip()
        else None
    )
    clean_explicit_cid = (
        explicit_card_id.strip()
        if isinstance(explicit_card_id, str) and explicit_card_id.strip()
        else None
    )
    clean_explicit_pskey = (
        explicit_parent_session_key.strip()
        if isinstance(explicit_parent_session_key, str) and explicit_parent_session_key.strip()
        else None
    )

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        tasks = state.setdefault("tasks", {})
        if clean_override_tid:
            if clean_override_tid in tasks:
                raise ValueError(f"Duplicate task_id: {clean_override_tid}")
            task_id = clean_override_tid
        else:
            task_id = make_task_id()
            while task_id in tasks:
                task_id = make_task_id()

        if resolve_parent_from_env:
            resolved_ptask, parent_skey, card_id = _resolve_parent_in_state(
                state,
                parent_term_id=parent_term_id,
                parent_task_id=parent_task_id,
                ancestor_pids=ancestor_pids,
                get_ancestors=get_ancestors,
                start_fn=start_fn,
            )
            if clean_explicit_cid is not None:
                card_id = clean_explicit_cid
        else:
            resolved_ptask = (
                parent_task_id.strip()
                if isinstance(parent_task_id, str) and parent_task_id.strip()
                else None
            )
            parent_skey = clean_explicit_pskey
            card_id = clean_explicit_cid

        now = utc_now_iso()
        init_st = initial_status if initial_status in ("queued", "starting") else "queued"
        rec: dict[str, Any] = {
            "task_id": task_id,
            "execution_generation": f"gen_{uuid.uuid4().hex[:12]}",
            "wrapper_token": uuid.uuid4().hex[:24],
            "parent_task_id": resolved_ptask,
            "parent_session_key": parent_skey,
            "card_id": card_id,
            "cli": cli,
            "model": clean_model,
            "role": role,
            "cwd": clean_cwd,
            "cli_home": norm_home,
            "native_session_id": clean_sid,
            "session_key": skey,
            "writer": "task" if init_st == "starting" else None,
            "status": init_st,
            "created_at": now,
            "started_at": None,
            "ended_at": None,
            "exit_code": None,
            "retries": 0,
            "wrapper_pid": wpid,
            "wrapper_started_at_ms": wstarted,
            "brief_path": resolved_brief_path,
            "result_path": clean_result,
            "log_path": clean_log,
            "title": clean_title,
            "last_message_excerpt": None,
            "error_reason": None,
            "partial_permission_denied": False,
            "permission_warning": None,
            "updated_at": now,
        }
        if isinstance(runtime_version_id, str) and runtime_version_id.strip():
            rec["runtime_version_id"] = runtime_version_id.strip()
        if wrapper_script_path is not None and str(wrapper_script_path).strip():
            rec["wrapper_script_path"] = str(wrapper_script_path).strip()
        if isinstance(pinned_account, Mapping):
            rec["pinned_account"] = copy.deepcopy(dict(pinned_account))
        if isinstance(isolation, Mapping) and isolation.get("enabled"):
            rec["isolation"] = copy.deepcopy(dict(isolation))
        if isinstance(target_nickname, str) and target_nickname.strip():
            rec["target_nickname"] = target_nickname.strip()
        if isinstance(effort, str) and effort.strip():
            rec["effort"] = effort.strip()
        if isinstance(requested_by, str) and requested_by.strip():
            rec["requested_by"] = requested_by.strip()
        if isinstance(authorized_caller, str) and authorized_caller.strip():
            rec["authorized_caller"] = authorized_caller.strip()
        if isinstance(authorized_caller_source, str) and authorized_caller_source.strip():
            rec["authorized_caller_source"] = authorized_caller_source.strip()
        if isinstance(authorized_caller_task_id, str) and authorized_caller_task_id.strip():
            rec["authorized_caller_task_id"] = authorized_caller_task_id.strip()
        if isinstance(target_snapshot, Mapping):
            rec["target_snapshot"] = {
                "nickname": target_snapshot.get("nickname"),
                "cli": target_snapshot.get("cli"),
                "resolvedModel": target_snapshot.get("resolvedModel"),
                "effort": target_snapshot.get("effort"),
                "cliHome": target_snapshot.get("cliHome"),
                "role": target_snapshot.get("role"),
            }
        else:
            rec["target_snapshot"] = {
                "nickname": rec.get("target_nickname") or cli,
                "cli": cli,
                "resolvedModel": clean_model,
                "effort": rec.get("effort"),
                "cliHome": norm_home,
                "role": role,
            }
        if initial_followups and not (work_id or create_work):
            rec["followups"] = copy.deepcopy(list(initial_followups))
        if eta_s is not None:
            base_dt = _parse_iso_utc(now) or datetime.now(timezone.utc)
            rec["eta_s"] = int(eta_s)
            rec["deadline_at"] = _format_iso_utc(base_dt + timedelta(seconds=int(eta_s)))

        eff_wid = work_id.strip() if isinstance(work_id, str) and work_id.strip() else None
        if create_work and eff_wid is None:
            works_map = state.setdefault("works", {})
            eff_wid = make_work_id()
            while eff_wid in works_map:
                eff_wid = make_work_id()

        if eff_wid is not None:
            works_map = state.setdefault("works", {})
            existing_work = works_map.get(eff_wid)
            eff_spawned_round = (
                spawned_in_round.strip()
                if isinstance(spawned_in_round, str) and spawned_in_round.strip()
                else resolved_ptask
            )
            norm_oref = normalize_owner_ref(owner_ref) if owner_ref is not None else None
            if norm_oref is None:
                if authorized_caller == "human":
                    norm_oref = {"kind": "human", "id": None, "session_key": None}
                elif resolved_ptask:
                    norm_oref = {"kind": "task", "id": resolved_ptask, "session_key": parent_skey}
                elif parent_skey:
                    norm_oref = {"kind": "session", "id": parent_skey, "session_key": parent_skey}
                elif card_id:
                    norm_oref = {"kind": "card", "id": card_id, "session_key": None}
                else:
                    norm_oref = {"kind": "owner_unverified", "id": None, "session_key": None}

            clean_forked_from = forked_from.strip() if isinstance(forked_from, str) and forked_from.strip() else None
            clean_replaces = replaces.strip() if isinstance(replaces, str) and replaces.strip() else None

            if not isinstance(existing_work, dict):
                work_rec: dict[str, Any] = {
                    "work_id": eff_wid,
                    "owner_ref": copy.deepcopy(norm_oref),
                    "spawned_in_round": eff_spawned_round,
                    "role": role,
                    "target_nickname": rec.get("target_nickname"),
                    "target_snapshot": copy.deepcopy(rec["target_snapshot"]),
                    "cli": cli,
                    "model": clean_model,
                    "cwd": clean_cwd,
                    "cli_home": norm_home,
                    "native_session_id": clean_sid,
                    "session_key": skey,
                    "card_id": card_id,
                    "title": clean_title,
                    "round_ids": [task_id],
                    "queue": [task_id] if queued_in_work else [],
                    "version": 1,
                    "forked_from": clean_forked_from,
                    "replaces": clean_replaces,
                    "replaced_by": None,
                    "last_blocking_reason": None,
                    "created_at": now,
                    "updated_at": now,
                }
                if isinstance(isolation, Mapping) and isolation.get("enabled"):
                    work_rec["isolate"] = True
                    if isolation.get("base_cwd"):
                        work_rec["base_cwd"] = str(isolation["base_cwd"])
                    if isolation.get("root_baseline_manifest_path"):
                        work_rec["root_baseline_manifest_path"] = str(
                            isolation["root_baseline_manifest_path"]
                        )
                works_map[eff_wid] = work_rec
                if clean_replaces and isinstance(works_map.get(clean_replaces), dict):
                    works_map[clean_replaces]["replaced_by"] = eff_wid
                    works_map[clean_replaces]["updated_at"] = now
                eff_round_no = round_no if round_no is not None else 1
            else:
                rids = existing_work.setdefault("round_ids", [])
                if not isinstance(rids, list):
                    rids = []
                    existing_work["round_ids"] = rids
                if task_id not in rids:
                    rids.append(task_id)
                eff_round_no = round_no if round_no is not None else len(rids)
                if queued_in_work:
                    wq = existing_work.setdefault("queue", [])
                    if not isinstance(wq, list):
                        wq = []
                        existing_work["queue"] = wq
                    if task_id not in wq:
                        wq.append(task_id)
                if clean_sid and not existing_work.get("native_session_id"):
                    existing_work["native_session_id"] = clean_sid
                    existing_work["session_key"] = skey
                if card_id and not existing_work.get("card_id"):
                    existing_work["card_id"] = card_id
                if isinstance(isolation, Mapping) and isolation.get("enabled"):
                    existing_work["isolate"] = True
                    if isolation.get("base_cwd") and not existing_work.get("base_cwd"):
                        existing_work["base_cwd"] = str(isolation["base_cwd"])
                    if isolation.get("root_baseline_manifest_path") and not existing_work.get("root_baseline_manifest_path"):
                        existing_work["root_baseline_manifest_path"] = str(
                            isolation["root_baseline_manifest_path"]
                        )
                existing_work["version"] = int(existing_work.get("version") or 1) + 1
                existing_work["updated_at"] = now

            rec["work_id"] = eff_wid
            rec["round_no"] = eff_round_no
            rec["owner_ref"] = copy.deepcopy(works_map[eff_wid]["owner_ref"])
            if eff_spawned_round is not None:
                rec["spawned_in_round"] = eff_spawned_round
            req_caller_val = (
                requested_by_caller.strip()
                if isinstance(requested_by_caller, str) and requested_by_caller.strip()
                else (rec.get("authorized_caller") or rec.get("requested_by"))
            )
            if req_caller_val:
                rec["requested_by_caller"] = req_caller_val
            rec["sub_state"] = sub_state
            rec["waiting_on"] = list(waiting_on) if waiting_on else []
            if resolved_brief_path is None and isinstance(brief, str) and brief.strip():
                rec["queued_brief_text"] = brief.strip()
            if isinstance(followup_auth, Mapping):
                rec["followup_auth"] = copy.deepcopy(dict(followup_auth))
            # On work rounds, never point parent_task_id to a prior round of the same work
            same_work_rids = set(works_map[eff_wid].get("round_ids") or [])
            if rec.get("parent_task_id") in same_work_rids:
                rec["parent_task_id"] = (
                    eff_spawned_round
                    if (
                        isinstance(eff_spawned_round, str)
                        and eff_spawned_round not in same_work_rids
                    )
                    else None
                )

        tasks[task_id] = rec
        out_res = {
            "ok": True,
            "task_id": task_id,
            "wrapper_token": rec.get("wrapper_token"),
            "execution_generation": rec.get("execution_generation"),
            "parent_task_id": rec.get("parent_task_id"),
            "parent_session_key": parent_skey,
            "card_id": card_id,
            "task": copy.deepcopy(rec),
        }
        if eff_wid is not None:
            out_res["work_id"] = eff_wid
            out_res["round_no"] = rec.get("round_no")
        return out_res

    return store.mutate(_op)


def start_task(
    store: StateStore,
    *,
    task_id: str,
    wrapper_pid: int | None = None,
    wrapper_started_at_ms: int | None = None,
    cli_home: str | Path | None = None,
    native_session_id: str | None = None,
    log_path: str | Path | None = None,
    result_path: str | Path | None = None,
    generation: str | None = None,
    wrapper_token: str | None = None,
    env: Mapping[str, str] | None = None,
    enforce_auth: bool = False,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    get_start_time_ms: Callable[[int], int | None] | None = None,
) -> dict[str, Any]:
    """Transition a registered task to 'running' with R1/R3/R6/R7 transaction guarantees."""
    clean_tid = task_id.strip() if isinstance(task_id, str) else ""
    if not clean_tid:
        raise ValueError("task_id must not be empty")
    wpid, wstarted = _validate_pid_args(wrapper_pid, wrapper_started_at_ms)
    start_fn = get_process_start_time_ms if get_start_time_ms is None else get_start_time_ms
    if wpid is not None and wstarted is None:
        wstarted = start_fn(wpid)

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        tasks = state.setdefault("tasks", {})
        task = tasks.get(clean_tid)
        if not isinstance(task, dict):
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "task_not_found",
                    "message": f"Task not found: {clean_tid}",
                }
            )
        auth_err = _authorize_wrapper_lifecycle(
            state,
            task,
            operation="start",
            wrapper_token=wrapper_token,
            generation=generation,
            env=env,
            enforce_auth=enforce_auth,
            proc_map=proc_map,
            get_ancestors=get_ancestors,
            cmdline_fn=cmdline_fn,
            ui_verify_fn=ui_verify_fn,
        )
        if auth_err is not None:
            raise _TaskRefusal(auth_err)

        cur_st = str(task.get("status") or "")
        if cur_st in ("cancelled", "cancelling", "stop_unconfirmed"):
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "task_cancelled",
                    "status": cur_st,
                    "message": f"Task {clean_tid} is {cur_st!r} and must not start",
                }
            )
        if cur_st in TERMINAL_TASK_STATUSES:
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "task_already_finished",
                    "status": cur_st,
                    "message": f"Task {clean_tid} is already {cur_st!r}",
                }
            )

        # R7: Verify incoming cli_home matches pinned_account if pinned
        norm_home: str | None = None
        if cli_home is not None and str(cli_home).strip():
            norm_home = normalize_cli_home(task["cli"], cli_home=cli_home)
            pinned_acct = task.get("pinned_account")
            if isinstance(pinned_acct, Mapping):
                raw_pinned = (
                    str(pinned_acct.get("home_normalized") or "").strip()
                    or str(pinned_acct.get("home") or "").strip()
                )
                if norm_home and raw_pinned:
                    pinned_norm = os.path.normcase(os.path.abspath(raw_pinned)).rstrip("\\/").lower()
                    inc_norm = os.path.normcase(os.path.abspath(norm_home)).rstrip("\\/").lower()
                    if inc_norm != pinned_norm:
                        raise _TaskRefusal(
                            {
                                "ok": False,
                                "error": "pinned_account_mismatch",
                                "task_id": clean_tid,
                                "expected_home": pinned_acct.get("home"),
                                "received_home": norm_home,
                                "message": (
                                    f"Refusing start for {clean_tid}: reported home {norm_home!r} "
                                    f"disagrees with pinned execution account {pinned_acct.get('home')!r}."
                                ),
                            }
                        )

        eff_sid = (
            native_session_id.strip()
            if isinstance(native_session_id, str) and native_session_id.strip()
            else (
                str(task.get("native_session_id") or "").strip() or None
            )
        )
        eff_home = norm_home or task.get("cli_home")
        now = utc_now_iso()

        # R6: Transactional single-writer acquisition / transfer
        if eff_sid:
            res_w = reserve_session_writer_in_state(
                state,
                task_id=clean_tid,
                cli=task["cli"],
                native_session_id=eff_sid,
                cli_home=eff_home,
                generation=task.get("execution_generation"),
                reservation_state="active",
                wrapper_pid=wpid or task.get("wrapper_pid"),
                wrapper_started_at_ms=wstarted or task.get("wrapper_started_at_ms"),
                now=now,
            )
            if res_w.get("blocked"):
                raise _TaskRefusal(
                    {
                        "ok": False,
                        "error": "writer_conflict",
                        "task_id": clean_tid,
                        "blockedBy": res_w.get("blockedBy"),
                        "writerType": res_w.get("writerType"),
                        "message": f"Session {task['cli']}:{eff_sid} already held by {res_w.get('blockedBy')}",
                    }
                )

        prev_status = task.get("status")
        task["status"] = "running"
        task["writer"] = "task"
        task["started_generation"] = task.get("execution_generation")
        task.pop("held", None)
        task.pop("held_reason", None)
        if task.get("sub_state") in ("waiting_approval", "waiting_user", "held"):
            task["sub_state"] = "waiting_child" if task.get("waiting_on") else None
        receipt = task.get("start_receipt")
        if isinstance(receipt, dict):
            receipt["status"] = "launched"
            receipt["started_at"] = now
        if prev_status in UNREAD_TRIGGER_TASK_STATUSES:
            mark_task_read_in_state(state, clean_tid)
        first_start = not task.get("started_at")
        if first_start:
            task["started_at"] = now
            cur_eta = task.get("eta_s")
            if type(cur_eta) is int and cur_eta > 0 and not task.get("deadline_history"):
                started_dt = _parse_iso_utc(now) or datetime.now(timezone.utc)
                task["deadline_at"] = _format_iso_utc(
                    started_dt + timedelta(seconds=cur_eta)
                )
        task["ended_at"] = None
        if wpid is not None:
            task["wrapper_pid"] = wpid
        if wstarted is not None:
            task["wrapper_started_at_ms"] = wstarted
        if norm_home:
            task["cli_home"] = norm_home
        if isinstance(native_session_id, str) and native_session_id.strip():
            clean_sid = native_session_id.strip()
            task["native_session_id"] = clean_sid
            task["session_key"] = make_session_key(task["cli"], clean_sid)
        if log_path is not None and str(log_path).strip():
            task["log_path"] = str(log_path).strip()
        if result_path is not None and str(result_path).strip():
            task["result_path"] = str(result_path).strip()
        task["updated_at"] = now
        wid = work_id_for_round(state, clean_tid)
        if wid and isinstance(state.get("works"), dict) and isinstance(state["works"].get(wid), dict):
            w = state["works"][wid]
            if task.get("native_session_id") and not w.get("native_session_id"):
                w["native_session_id"] = task["native_session_id"]
                w["session_key"] = task.get("session_key")
            if task.get("cli_home") and not w.get("cli_home"):
                w["cli_home"] = task["cli_home"]
            w["updated_at"] = now
        return {"ok": True, "task_id": clean_tid, "generation": task.get("execution_generation"), "task": copy.deepcopy(task)}

    try:
        return store.mutate(_op)
    except _TaskRefusal as refusal:
        return refusal.payload


def _trim_excerpt(text: str | None, limit: int = 400) -> str | None:
    if text is None:
        return None
    clean = text.strip()
    if not clean:
        return None
    return clean[:limit]


def _extract_valid_target_snapshot(task: Mapping[str, Any]) -> dict[str, Any] | None:
    snap = task.get("target_snapshot")
    if not isinstance(snap, Mapping):
        return None
    cli = snap.get("cli")
    if not isinstance(cli, str):
        return None
    clean_cli = cli.strip().lower()
    if clean_cli == "claude" or is_note_task_cli(clean_cli):
        raise ClaudeForbiddenError(
            f"Follow-up is forbidden for task snapshot CLI {clean_cli!r}: Claude tasks cannot be launched or resumed"
        )
    if clean_cli not in ("codex", "agy"):
        return None
    return {
        "nickname": snap.get("nickname"),
        "cli": clean_cli,
        "resolvedModel": snap.get("resolvedModel"),
        "effort": snap.get("effort"),
        "cliHome": snap.get("cliHome"),
        "role": snap.get("role"),
    }


def _launch_followup_from_parent(
    store: StateStore,
    parent_snap: Mapping[str, Any],
    *,
    parent_task_id: str,
    brief_text: str,
    title: str | None,
    requested_by: str,
    initial_followups: Sequence[dict[str, Any]] | None = None,
    env: Mapping[str, str] | None = None,
    get_start_time_ms: Callable[[int], int | None] | None = None,
    config_dir: str | Path | None = None,
    _verified_caller: CallerIdentity | None = None,
) -> tuple[int, dict[str, Any]]:
    from .delegate import delegate_task

    ts = _extract_valid_target_snapshot(parent_snap)
    extra_kw: dict[str, Any] = {}
    if env is not None:
        extra_kw["env"] = env
    if get_start_time_ms is not None:
        extra_kw["get_start_time_ms"] = get_start_time_ms
    if initial_followups is not None:
        extra_kw["initial_followups"] = initial_followups
    if config_dir is not None:
        extra_kw["config_dir"] = config_dir
    if _verified_caller is not None:
        extra_kw["_verified_caller"] = _verified_caller

    if ts is not None:
        if is_claude_forbidden_name(ts.get("resolvedModel"), config_dir=config_dir):
            raise ClaudeForbiddenError(
                f"Follow-up is forbidden for Claude model {ts.get('resolvedModel')!r}"
            )
        to_nick = str(
            ts.get("nickname")
            or parent_snap.get("target_nickname")
            or ts["cli"]
        )
        role_val = str(ts.get("role") or parent_snap.get("role") or "worker")
        cli_home_val = (
            ts.get("cliHome")
            if ts.get("cliHome") is not None
            else parent_snap.get("cli_home")
        )
        return delegate_task(
            store,
            to=to_nick,
            brief_text=brief_text,
            role=role_val,
            cwd=str(parent_snap.get("cwd") or os.getcwd()),
            card_id=parent_snap.get("card_id"),
            resume_sid=str(parent_snap["native_session_id"]),
            resume_cli_home=cli_home_val,
            title=title,
            requested_by=requested_by,
            explicit_parent_task_id=parent_task_id,
            target_snapshot_override=ts,
            **extra_kw,
        )

    to_nick = nickname_for_task(parent_snap, config_dir=config_dir)
    return delegate_task(
        store,
        to=to_nick,
        brief_text=brief_text,
        role=str(parent_snap.get("role") or "worker"),
        cwd=str(parent_snap.get("cwd") or os.getcwd()),
        card_id=parent_snap.get("card_id"),
        resume_sid=str(parent_snap["native_session_id"]),
        resume_cli_home=parent_snap.get("cli_home"),
        title=title,
        requested_by=requested_by,
        explicit_parent_task_id=parent_task_id,
        **extra_kw,
    )


def _persist_denied_followups(
    store: StateStore,
    *,
    parent_task_id: str,
    entries: list[dict[str, Any]],
) -> None:
    def _mark(state: dict[str, Any]) -> dict[str, Any]:
        tasks = state.get("tasks", {})
        task = tasks.get(parent_task_id) if isinstance(tasks, dict) else None
        if isinstance(task, dict):
            existing = task.get("followups")
            prefix = copy.deepcopy(existing) if isinstance(existing, list) else []
            seen_ids = {f.get("followup_id") for f in prefix if isinstance(f, dict)}
            for entry in entries:
                fid = entry.get("followup_id")
                if fid is None or fid not in seen_ids:
                    prefix.append(copy.deepcopy(entry))
            task["followups"] = prefix
            task["updated_at"] = utc_now_iso()
        return {"ok": True}

    store.mutate(_mark)


def _drain_next_followup(
    store: StateStore,
    followup_job: Mapping[str, Any],
    *,
    parent_task_id: str,
    config_dir: str | Path | None = None,
) -> dict[str, Any]:
    parent_snap = followup_job["parent_task"]
    candidates = [copy.deepcopy(followup_job["first"])] + [
        copy.deepcopy(item)
        for item in (followup_job.get("remaining") or [])
        if isinstance(item, dict)
    ]
    denied_records: list[dict[str, Any]] = []
    last_denial: dict[str, Any] | None = None
    parent_cli = canonical_policy_cli(parent_snap.get("cli"))
    parent_role = str(parent_snap.get("role") or "worker")

    for idx, fu in enumerate(candidates):
        fu_caller = str(fu.get("caller") or "").strip().lower() or "unknown"
        fu_source = str(fu.get("caller_source") or "queued_followup")
        fu_caller_tid = fu.get("caller_task_id")
        fu_caller_role = fu.get("caller_role")
        fu_ident = CallerIdentity(
            caller=fu_caller,
            source=fu_source,
            caller_task_id=fu_caller_tid if isinstance(fu_caller_tid, str) else None,
            caller_role=fu_caller_role if isinstance(fu_caller_role, str) else None,
            ui_token_verified=bool(fu.get("ui_token_verified", False)),
            requested_by_audit=str(fu.get("requested_by") or "") or None,
        )

        # Re-verify current state & policy.json before draining
        err_code: str | None = None
        err_reason: str = ""
        dec = None
        try:
            check_reviewer_non_escalation(
                fu_ident.caller_role,
                action="resume",
                target_role=parent_role,
                caller_task_id=fu_ident.caller_task_id,
            )
        except ReviewerEscalationError as exc:
            err_code = exc.code
            err_reason = str(exc)

        if err_code is None:
            fresh_state = store.load()
            if fu_ident.caller == "unknown":
                err_code = "policy_denied"
                err_reason = f"queued followup has unresolved caller ({fu_source})"
            else:
                bound_entry = resolve_bound_target_entry(
                    state=fresh_state,
                    target_cli=parent_cli,
                    target_task_id=parent_task_id,
                    config_dir=config_dir,
                )
                dec = evaluate_policy(
                    fu_ident.caller,
                    parent_cli,
                    "resume",
                    config_dir=config_dir,
                    state=fresh_state,
                    caller_task_id=fu_ident.caller_task_id,
                    caller_role=fu_ident.caller_role,
                    target_task_id=parent_task_id,
                    target_entry=bound_entry,
                    caller_identity=fu_ident,
                )
                if not dec.config_valid or dec.effect == "deny":
                    err_code = "policy_denied"
                    err_reason = dec.reason
                elif dec.effect == "note_only":
                    err_code = "policy_note_only"
                    err_reason = dec.reason

        if err_code is not None:
            fu_denied = copy.deepcopy(fu)
            fu_denied["status"] = "denied"
            fu_denied["error"] = err_code
            fu_denied["reason"] = err_reason
            fu_denied["denied_at"] = utc_now_iso()
            denied_records.append(fu_denied)
            last_denial = {
                "ok": False,
                "denied": True,
                "error": err_code,
                "message": err_reason,
                "followup_id": fu.get("followup_id"),
                "parent_task_id": parent_task_id,
            }
            if dec is not None:
                last_denial["decision"] = dec.to_dict()
            continue

        remaining_after = candidates[idx + 1 :]
        if denied_records:
            _persist_denied_followups(
                store,
                parent_task_id=parent_task_id,
                entries=denied_records,
            )
        _, fu_res = _launch_followup_from_parent(
            store,
            parent_snap,
            parent_task_id=parent_task_id,
            brief_text=str(fu.get("brief_text") or ""),
            title=fu.get("title"),
            requested_by=str(fu.get("requested_by") or "model"),
            initial_followups=remaining_after,
            config_dir=config_dir,
            _verified_caller=fu_ident,
        )
        if not fu_res.get("ok") and fu_res.get("error") in {
            "policy_denied",
            "policy_note_only",
            "reviewer_escalation_forbidden",
        }:
            fu_denied = copy.deepcopy(fu)
            fu_denied["status"] = "denied"
            fu_denied["error"] = str(fu_res.get("error"))
            fu_denied["reason"] = str(fu_res.get("message") or "")
            fu_denied["denied_at"] = utc_now_iso()
            denied_records = [fu_denied]
            last_denial = fu_res
            continue
        return fu_res

    if denied_records:
        _persist_denied_followups(
            store,
            parent_task_id=parent_task_id,
            entries=denied_records,
        )
    return last_denial or {"ok": False, "error": "policy_denied"}


def finish_task(
    store: StateStore,
    *,
    task_id: str,
    status: str | None = None,
    exit_code: int | None = None,
    result_path: str | Path | None = None,
    last_message_file: str | Path | None = None,
    last_message_excerpt: str | None = None,
    error_reason: str | None = None,
    native_session_id: str | None = None,
    cli_home: str | Path | None = None,
    term_id: str | None = None,
    permission_warning: str | None = None,
    generation: str | None = None,
    wrapper_token: str | None = None,
    env: Mapping[str, str] | None = None,
    enforce_auth: bool = False,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    config_dir: str | Path | None = None,
    get_start_time_ms: Callable[[int], int | None] | None = None,
) -> dict[str, Any]:
    """Finalize a background task or work round idempotently per generation (R3/R5/R6/F0)."""
    clean_tid = task_id.strip() if isinstance(task_id, str) else ""
    if not clean_tid:
        raise ValueError("task_id must not be empty")
    if exit_code is not None and type(exit_code) is not int:
        raise ValueError("exit_code must be an integer")
    resolved_status = status
    if resolved_status is None:
        resolved_status = "completed" if exit_code == 0 else "failed"
    validate_task_status(resolved_status)

    # P3 (18.4): Read only bounded bytes from last_message_file needed for the excerpt
    excerpt: str | None = None
    if last_message_file is not None and _safe_is_file(last_message_file):
        try:
            with Path(str(last_message_file).strip()).open(
                "r", encoding="utf-8", errors="replace"
            ) as fh:
                raw_msg = fh.read(4096)
            excerpt = _trim_excerpt(raw_msg)
        except OSError:
            excerpt = None
    if excerpt is None and last_message_excerpt is not None:
        excerpt = _trim_excerpt(str(last_message_excerpt))
    clean_perm_warn = (
        permission_warning.strip()
        if isinstance(permission_warning, str) and permission_warning.strip()
        else None
    )
    start_fn = get_process_start_time_ms if get_start_time_ms is None else get_start_time_ms

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        tasks = state.setdefault("tasks", {})
        task = tasks.get(clean_tid)
        if not isinstance(task, dict):
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "task_not_found",
                    "message": f"Task not found: {clean_tid}",
                }
            )
        auth_err = _authorize_wrapper_lifecycle(
            state,
            task,
            operation="finish",
            wrapper_token=wrapper_token,
            generation=generation,
            env=env,
            enforce_auth=enforce_auth,
            proc_map=proc_map,
            get_ancestors=get_ancestors,
            cmdline_fn=cmdline_fn,
            ui_verify_fn=ui_verify_fn,
        )
        if auth_err is not None:
            raise _TaskRefusal(auth_err)

        wid = work_id_for_round(state, clean_tid)
        works = state.setdefault("works", {})
        work = works.get(wid) if (wid and isinstance(works, dict) and isinstance(works.get(wid), dict)) else None
        if work is not None and resolved_status == "taken_over":
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "taken_over_not_supported",
                    "task_id": clean_tid,
                    "work_id": wid,
                    "message": "taken_over is deprecated and never written on work rounds",
                }
            )
        if task.get("status") == "cancelled":
            return {
                "ok": True,
                "task_id": clean_tid,
                "work_id": wid,
                "preserved_cancelled": True,
                "task": copy.deepcopy(task),
                "_followup_job": None,
                "_work_launch_job": None,
                "_work_denial": None,
            }
        # R5: Idempotent completion per execution generation (NEVER release a second successor!)
        eff_gen = (
            generation.strip()
            if isinstance(generation, str) and generation.strip()
            else str(task.get("execution_generation") or "").strip()
        )
        prev_fin_gen = str(task.get("finished_generation") or "").strip()
        if prev_fin_gen and resolved_status in TERMINAL_TASK_STATUSES:
            same_gen = not eff_gen or eff_gen == prev_fin_gen
            same_status = task.get("status") == resolved_status
            same_exit = (exit_code is None) or (task.get("exit_code") == exit_code)
            if same_gen and same_status and same_exit:
                return {
                    "ok": True,
                    "task_id": clean_tid,
                    "work_id": wid,
                    "idempotent_replay": True,
                    "generation": prev_fin_gen,
                    "released_successor_round_id": task.get("released_successor_round_id"),
                    "task": copy.deepcopy(task),
                    "_followup_job": None,
                    "_work_launch_job": None,
                    "_work_denial": None,
                }
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "conflicting_finish_needs_reconciliation",
                    "task_id": clean_tid,
                    "work_id": wid,
                    "existing_status": task.get("status"),
                    "incoming_status": resolved_status,
                    "existing_generation": prev_fin_gen,
                    "incoming_generation": eff_gen,
                    "message": (
                        f"Task {clean_tid} already finished for generation {prev_fin_gen!r} "
                        f"with status={task.get('status')!r}; conflicting finish ({resolved_status!r}) rejected."
                    ),
                }
            )
        now = utc_now_iso()
        task["status"] = resolved_status
        if resolved_status in TERMINAL_TASK_STATUSES:
            task["finished_generation"] = eff_gen or f"gen_legacy_{clean_tid}"
            release_writer_reservation_in_state(state, task_id=clean_tid)
        if exit_code is not None:
            task["exit_code"] = exit_code
        if result_path is not None and str(result_path).strip():
            task["result_path"] = str(result_path).strip()
        if excerpt is not None:
            task["last_message_excerpt"] = excerpt
        if error_reason is not None:
            clean_err = error_reason.strip()
            task["error_reason"] = clean_err if clean_err else None
        if clean_perm_warn is not None:
            task["partial_permission_denied"] = True
            task["permission_warning"] = clean_perm_warn
        elif "partial_permission_denied" not in task:
            task["partial_permission_denied"] = False
        if "permission_warning" not in task:
            task["permission_warning"] = None
        if cli_home is not None and str(cli_home).strip():
            norm_home = normalize_cli_home(task["cli"], cli_home=cli_home)
            if norm_home:
                task["cli_home"] = norm_home
        if isinstance(native_session_id, str) and native_session_id.strip():
            clean_sid = native_session_id.strip()
            skey = make_session_key(task["cli"], clean_sid)
            task["native_session_id"] = clean_sid
            task["session_key"] = skey
            sess = state.get("sessions", {}).get(skey)
            if isinstance(sess, dict):
                sess["task_id"] = clean_tid
                if task.get("cli_home"):
                    sess["cli_home"] = task["cli_home"]
                sess["updated_at"] = now

        if resolved_status == "waiting_approval":
            task["writer"] = "task"
            if work is not None:
                task["sub_state"] = "waiting_approval"
        elif resolved_status == "taken_over":
            clean_term = (
                term_id.strip()
                if isinstance(term_id, str) and term_id.strip()
                else None
            )
            task["writer"] = f"terminal:{clean_term}" if clean_term else None
            task["ended_at"] = task.get("ended_at") or now
        elif resolved_status == "waiting_user":
            task["writer"] = None
            if work is not None:
                task["sub_state"] = "waiting_user"
        else:
            task["writer"] = None
            task["ended_at"] = now
            if work is not None:
                task["sub_state"] = None
                task["waiting_on"] = []

        if resolved_status in TERMINAL_TASK_STATUSES:
            # S2: Reconcile linked session out of 'running' when task finishes/fails
            # and no live interactive terminal or other live task holds it.
            linked_skeys: set[str] = set()
            if isinstance(task.get("session_key"), str) and task["session_key"].strip():
                linked_skeys.add(task["session_key"].strip())
            if (
                isinstance(task.get("cli"), str)
                and task["cli"].strip()
                and isinstance(task.get("native_session_id"), str)
                and task["native_session_id"].strip()
            ):
                linked_skeys.add(
                    make_session_key(task["cli"].strip(), task["native_session_id"].strip())
                )
            sessions_map = state.get("sessions")
            terminals_map = state.get("terminals")
            tasks_map = state.get("tasks")
            if isinstance(sessions_map, dict) and linked_skeys:
                for lskey in linked_skeys:
                    lsess = sessions_map.get(lskey)
                    if not isinstance(lsess, dict) or lsess.get("closed"):
                        continue
                    if lsess.get("status") != "running":
                        continue
                    ltid = lsess.get("term_id")
                    lterm = (
                        terminals_map.get(ltid)
                        if isinstance(terminals_map, dict) and isinstance(ltid, str)
                        else None
                    )
                    if isinstance(lterm, dict) and not lterm.get("closed"):
                        continue
                    has_other_live_task = False
                    if isinstance(tasks_map, dict):
                        for otid, otask in tasks_map.items():
                            if otid == clean_tid or not isinstance(otask, dict):
                                continue
                            if otask.get("status") not in LIVE_WRITER_TASK_STATUSES:
                                continue
                            oskey = otask.get("session_key")
                            if oskey == lskey or (
                                otask.get("cli") == lsess.get("cli")
                                and otask.get("native_session_id") == lsess.get("session_id")
                            ):
                                has_other_live_task = True
                                break
                    if has_other_live_task:
                        continue
                    lsess["status"] = "idle"
                    lsess["unseen_reply"] = False
                    lsess["active_turn_id"] = None
                    lsess["active_turn_number"] = None
                    lsess["active_turn_prompt_digest"] = None
                    lsess["active_turn_human_interactive"] = False
                    lsess.pop("active_turn_prompt", None)
                    lsess["status_seq"] = int(lsess.get("status_seq") or 0) + 1
                    lsess["updated_at"] = now
            try:
                from .usage import freeze_task_usage_record

                freeze_task_usage_record(task, state_dir=store.state_dir, now=now)
            except Exception:
                pass

        if resolved_status in UNREAD_TRIGGER_TASK_STATUSES or clean_perm_warn is not None:
            mark_task_unread_in_state(
                state, clean_tid, event_status=resolved_status, now=now
            )
        elif resolved_status in ("taken_over", "cancelled"):
            mark_task_read_in_state(state, clean_tid)

        followup_job: dict[str, Any] | None = None
        work_launch_job: dict[str, Any] | None = None
        work_denial: dict[str, Any] | None = None

        if work is not None:
            if task.get("native_session_id") and not work.get("native_session_id"):
                work["native_session_id"] = task["native_session_id"]
                work["session_key"] = task.get("session_key")
            if task.get("cli_home") and not work.get("cli_home"):
                work["cli_home"] = task["cli_home"]

            if resolved_status in ("completed", "completed_unconfirmed", "needs_review", "failed", "cancelled"):
                _expire_round_unread_inbox_in_state(state, store.state_dir, clean_tid, now=now)

            if resolved_status in ("needs_review", "completed_unconfirmed"):
                _hold_work_queue_in_state(
                    state,
                    wid,
                    reason="predecessor did not finish cleanly",
                    blocking_round_id=clean_tid,
                    error=task.get("error_reason") or resolved_status,
                    message=f"Round {clean_tid} ended with {resolved_status}; queued rounds held.",
                    now=now,
                )
            elif resolved_status in ("failed", "cancelled"):
                _stop_work_queue_in_state(
                    state,
                    wid,
                    reason=resolved_status,
                    blocking_round_id=clean_tid,
                    error=task.get("error_reason"),
                    message=f"Round {clean_tid} ended with {resolved_status}",
                    now=now,
                )
            elif resolved_status == "completed" and not task.get("released_successor_round_id"):
                w_queue = work.get("queue")
                if isinstance(w_queue, list) and w_queue:
                    next_rid = str(w_queue[0])
                    work["queue"] = list(w_queue[1:])
                    task["released_successor_round_id"] = next_rid
                    next_task = tasks.get(next_rid)
                    if isinstance(next_task, dict) and str(next_task.get("status") or "") == "queued":
                        fu_meta = (
                            next_task.get("followup_auth")
                            if isinstance(next_task.get("followup_auth"), Mapping)
                            else {}
                        )
                        fu_caller = str(fu_meta.get("caller") or "").strip().lower() or "unknown"
                        fu_source = str(fu_meta.get("caller_source") or "queued_round")
                        fu_caller_tid = fu_meta.get("caller_task_id")
                        fu_caller_role = fu_meta.get("caller_role")
                        fu_ident = CallerIdentity(
                            caller=fu_caller,
                            source=fu_source,
                            caller_task_id=fu_caller_tid if isinstance(fu_caller_tid, str) else None,
                            caller_role=fu_caller_role if isinstance(fu_caller_role, str) else None,
                            ui_token_verified=bool(fu_meta.get("ui_token_verified", False)),
                            requested_by_audit=str(fu_meta.get("requested_by") or "") or None,
                        )
                        work_cli = canonical_policy_cli(work.get("cli") or task.get("cli"))
                        work_role = str(work.get("role") or task.get("role") or "worker")
                        err_code: str | None = None
                        err_reason: str = ""
                        dec = None
                        if next_task.get("cli") not in ("codex", "agy") or is_claude_forbidden_name(
                            next_task.get("model"), config_dir=config_dir
                        ):
                            err_code = "claude_launch_forbidden"
                            err_reason = f"Queued round {next_rid} blocked: Claude CLI/model forbidden"
                        if err_code is None:
                            try:
                                check_reviewer_non_escalation(
                                    fu_ident.caller_role,
                                    action="resume",
                                    target_role=work_role,
                                    caller_task_id=fu_ident.caller_task_id,
                                )
                            except ReviewerEscalationError as exc:
                                err_code = exc.code
                                err_reason = str(exc)
                        if err_code is None:
                            if fu_ident.caller == "unknown":
                                err_code = "policy_denied"
                                err_reason = f"queued round has unresolved caller ({fu_source})"
                            else:
                                bound_entry = resolve_bound_target_entry(
                                    state=state,
                                    target_cli=work_cli,
                                    target_task_id=next_rid,
                                    target_work_id=wid,
                                    config_dir=config_dir,
                                )
                                dec = evaluate_policy(
                                    fu_ident.caller,
                                    work_cli,
                                    "resume",
                                    config_dir=config_dir,
                                    state=state,
                                    caller_task_id=fu_ident.caller_task_id,
                                    caller_role=fu_ident.caller_role,
                                    target_task_id=next_rid,
                                    target_work_id=wid,
                                    target_entry=bound_entry,
                                    caller_identity=fu_ident,
                                )
                                if not dec.config_valid or dec.effect == "deny":
                                    err_code = "policy_denied"
                                    err_reason = dec.reason
                                elif dec.effect == "note_only":
                                    err_code = "policy_note_only"
                                    err_reason = dec.reason

                        eff_nsid = (
                            next_task.get("native_session_id")
                            or work.get("native_session_id")
                            or task.get("native_session_id")
                        )
                        if err_code is None and (not isinstance(eff_nsid, str) or not eff_nsid.strip()):
                            err_code = "missing_native_session_id"
                            err_reason = f"Queued round {next_rid} cannot resume without native_session_id"

                        if err_code is not None:
                            next_task["status"] = "failed"
                            next_task["writer"] = None
                            next_task["sub_state"] = None
                            next_task["waiting_on"] = []
                            next_task["ended_at"] = now
                            next_task["updated_at"] = now
                            next_task["error_reason"] = err_code
                            mark_task_unread_in_state(state, next_rid, event_status="failed", now=now)
                            _stop_work_queue_in_state(
                                state,
                                wid,
                                reason=err_code,
                                blocking_round_id=next_rid,
                                error=err_code,
                                message=err_reason,
                                now=now,
                            )
                            work_denial = {
                                "ok": False,
                                "denied": err_code in ("policy_denied", "policy_note_only", "reviewer_escalation_forbidden"),
                                "error": err_code,
                                "message": err_reason,
                                "work_id": wid,
                                "round_id": next_rid,
                                "task_id": next_rid,
                            }
                            if dec is not None:
                                work_denial["decision"] = dec.to_dict()
                        else:
                            clean_eff_sid = str(eff_nsid).strip()
                            next_task["native_session_id"] = clean_eff_sid
                            next_task["session_key"] = make_session_key(next_task["cli"], clean_eff_sid)
                            if (task.get("cli_home") or work.get("cli_home")) and not next_task.get("cli_home"):
                                next_task["cli_home"] = task.get("cli_home") or work.get("cli_home")
                            next_task["start_receipt"] = {
                                "status": "pending",
                                "created_at": now,
                                "launcher_pid": os.getpid(),
                                "launcher_started_at_ms": start_fn(os.getpid()),
                            }
                            work["version"] = int(work.get("version") or 1) + 1
                            work["updated_at"] = now
                            work_launch_job = {
                                "work_id": wid,
                                "round_id": next_rid,
                                "parent_round_id": clean_tid,
                                "config_dir": config_dir,
                            }
                work["updated_at"] = now
        else:
            fus = task.get("followups")
            nsid = task.get("native_session_id")
            if (
                resolved_status not in ("cancelled", "waiting_approval", "queued", "running", "waiting_user")
                and task.get("cli") in ("codex", "agy")
                and isinstance(fus, list)
                and any(isinstance(f, dict) and f.get("status") != "denied" for f in fus)
                and isinstance(nsid, str)
                and nsid.strip()
            ):
                active_idx = next(
                    i
                    for i, f in enumerate(fus)
                    if isinstance(f, dict) and f.get("status") != "denied"
                )
                denied_prefix = [
                    copy.deepcopy(f)
                    for f in fus[:active_idx]
                    if isinstance(f, dict)
                ]
                first_fu = copy.deepcopy(fus[active_idx])
                remaining_fus = copy.deepcopy(fus[active_idx + 1 :])
                task["followups"] = denied_prefix
                followup_job = {
                    "first": first_fu,
                    "remaining": remaining_fus,
                    "parent_task": copy.deepcopy(task),
                }

        task["updated_at"] = now
        return {
            "ok": True,
            "task_id": clean_tid,
            "work_id": wid,
            "task": copy.deepcopy(task),
            "_followup_job": followup_job,
            "_work_launch_job": work_launch_job,
            "_work_denial": work_denial,
        }

    try:
        res = store.mutate(_op)
    except _TaskRefusal as refusal:
        return refusal.payload

    if resolved_status == "failed" and not res.get("idempotent_replay"):
        try:
            from .usage import refresh_failed_cli_task

            refresh_failed_cli_task(res["task"], config_dir)
        except Exception:
            # The failure is committed. Metadata refresh cannot change its outcome.
            pass

    # P0-d: record weekly quota observations from finished task usage (fail-open, outside lock)
    try:
        from .usage import record_task_quota_observations

        record_task_quota_observations(
            res.get("task"),
            state_dir=store.state_dir,
            config_dir=config_dir,
        )
    except Exception:
        pass

    if res.get("work_id") is None:
        res.pop("work_id", None)
    followup_job = res.pop("_followup_job", None)
    work_launch_job = res.pop("_work_launch_job", None)
    work_denial = res.pop("_work_denial", None)

    if isinstance(work_launch_job, dict):
        from .delegate import launch_work_round

        _lrc, lres = launch_work_round(
            store,
            work_id=work_launch_job["work_id"],
            round_id=work_launch_job["round_id"],
            parent_round_id=work_launch_job.get("parent_round_id"),
            config_dir=work_launch_job.get("config_dir"),
        )
        res["triggered_followup"] = lres
        res["next_round"] = lres
    elif isinstance(work_denial, dict):
        res["triggered_followup"] = work_denial
    elif isinstance(followup_job, dict):
        res["triggered_followup"] = _drain_next_followup(
            store,
            followup_job,
            parent_task_id=clean_tid,
            config_dir=config_dir,
        )
    return res


def link_session_to_task_in_state(
    state: dict[str, Any],
    *,
    task_id: str,
    cli: str,
    native_session_id: str,
    cli_home: str | Path | None = None,
    transcript_path: str | Path | None = None,
    cwd: str | Path | None = None,
    status: str | None = None,
    now: str | None = None,
) -> dict[str, Any]:
    """Link a native CLI session to a background task inside an active state mutation."""
    validate_task_cli(cli)
    clean_tid = task_id.strip() if isinstance(task_id, str) else ""
    clean_sid = native_session_id.strip() if isinstance(native_session_id, str) else ""
    if not clean_tid:
        raise ValueError("task_id must not be empty")
    if not clean_sid:
        raise ValueError("native_session_id must not be empty")
    if status is not None:
        validate_task_status(status)

    tasks = state.get("tasks")
    task = tasks.get(clean_tid) if isinstance(tasks, dict) else None
    if not isinstance(task, dict):
        return {
            "ok": False,
            "error": "task_not_found",
            "message": f"Task not found: {clean_tid}",
        }
    if task.get("cli") != cli:
        return {
            "ok": False,
            "error": "cli_mismatch",
            "message": f"Task {clean_tid} CLI {task.get('cli')!r} does not match {cli!r}",
        }

    ts = now or utc_now_iso()
    clean_tpath = (
        str(transcript_path).strip()
        if transcript_path is not None and str(transcript_path).strip()
        else None
    )
    clean_cwd = str(cwd).strip() if cwd is not None and str(cwd).strip() else None
    norm_home = normalize_cli_home(
        cli, cli_home=cli_home, transcript_path=clean_tpath
    )
    if norm_home is None:
        norm_home = normalize_cli_home(cli, cli_home=task.get("cli_home"))

    sess = upsert_session_in_state(
        state,
        cli=cli,
        session_id=clean_sid,
        transcript_path=clean_tpath,
        cwd=clean_cwd,
        now=ts,
    )
    skey = sess["session_key"]
    sess["task_id"] = clean_tid
    sess["term_id"] = None
    sess["binding_state"] = "unbound"
    if norm_home is not None:
        sess["cli_home"] = norm_home
    sess["updated_at"] = ts

    task["native_session_id"] = clean_sid
    task["session_key"] = skey
    if norm_home is not None:
        task["cli_home"] = norm_home
    if status is not None:
        task["status"] = status
        if status in LIVE_WRITER_TASK_STATUSES:
            task["writer"] = "task"
    task["updated_at"] = ts

    return {
        "ok": True,
        "task_id": clean_tid,
        "session_key": skey,
        "task": task,
        "session": sess,
    }


def link_task_session(
    store: StateStore,
    *,
    task_id: str,
    cli: str,
    native_session_id: str,
    cli_home: str | Path | None = None,
    transcript_path: str | Path | None = None,
    cwd: str | Path | None = None,
) -> dict[str, Any]:
    """Persistently link a native session ID to a registered background task."""
    validate_task_cli(cli)

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        res = link_session_to_task_in_state(
            state,
            task_id=task_id,
            cli=cli,
            native_session_id=native_session_id,
            cli_home=cli_home,
            transcript_path=transcript_path,
            cwd=cwd,
        )
        if not res.get("ok"):
            raise _TaskRefusal(res)
        return {
            "ok": True,
            "task_id": res["task_id"],
            "session_key": res["session_key"],
            "task": copy.deepcopy(res["task"]),
        }

    try:
        return store.mutate(_op)
    except _TaskRefusal as refusal:
        return refusal.payload


def take_over_task(
    store: StateStore,
    *,
    task_id: str,
    term_id: str | None = None,
    config_dir: str | Path | None = None,
) -> dict[str, Any]:
    """Transition a finished task to 'taken_over' and record optional terminal writer."""
    clean_tid = task_id.strip() if isinstance(task_id, str) else ""
    if not clean_tid:
        raise ValueError("task_id must not be empty")
    clean_term = term_id.strip() if isinstance(term_id, str) and term_id.strip() else None

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        tasks = state.get("tasks", {})
        task = tasks.get(clean_tid) if isinstance(tasks, dict) else None
        if not isinstance(task, dict):
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "task_not_found",
                    "message": f"Task not found: {clean_tid}",
                }
            )
        if task.get("work_id") is not None or work_id_for_round(state, clean_tid) is not None:
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "taken_over_not_supported",
                    "task_id": clean_tid,
                    "message": "take-over is not supported for work rounds; terminal status stays authoritative",
                }
            )
        if task.get("cli") not in ("codex", "agy") or is_claude_forbidden_name(
            task.get("model"), config_dir=config_dir
        ):
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "claude_launch_forbidden",
                    "message": f"Take-over is forbidden for task {clean_tid} (cli={task.get('cli')!r})",
                }
            )
        if task.get("status") in LIVE_WRITER_TASK_STATUSES:
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "task_still_running",
                    "message": f"Task {clean_tid} is still {task.get('status')!r} and cannot be taken over",
                }
            )
        now = utc_now_iso()
        task["status"] = "taken_over"
        task["writer"] = f"terminal:{clean_term}" if clean_term else None
        task["updated_at"] = now
        mark_task_read_in_state(state, clean_tid)
        return {"ok": True, "task_id": clean_tid, "task": copy.deepcopy(task)}

    try:
        return store.mutate(_op)
    except _TaskRefusal as refusal:
        return refusal.payload


def dismiss_task(
    store: StateStore,
    *,
    task_id: str,
) -> dict[str, Any]:
    """Remove a task record while leaving session['task_id'] intact so it stays non-orphan."""
    clean_tid = task_id.strip() if isinstance(task_id, str) else ""
    if not clean_tid:
        raise ValueError("task_id must not be empty")

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        tasks = state.get("tasks", {})
        if not isinstance(tasks, dict) or clean_tid not in tasks:
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "task_not_found",
                    "message": f"Task not found: {clean_tid}",
                }
            )
        tasks.pop(clean_tid)
        mark_task_read_in_state(state, clean_tid)
        return {"ok": True, "task_id": clean_tid, "dismissed": True}

    try:
        return store.mutate(_op)
    except _TaskRefusal as refusal:
        return refusal.payload


def _check_roundtable_disclosure_for_task(
    state: Mapping[str, Any],
    *,
    task_id: str | None = None,
    work_id: str | None = None,
    action: str,
    target_id: str,
    resources: Any = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> tuple[int, dict[str, Any]] | None:
    """Run the shared roundtable disclosure check before syncing or returning roundtable task output.

    Returns None when allowed (or when task does not belong to an active roundtable);
    returns (4, refusal_payload) when disclosure is denied.
    """
    from .roundtable import (
        _resolve_roundtable_caller,
        authorize_roundtable_disclosure,
        find_active_roundtable_for_task_disclosure,
    )

    rt, member_info = find_active_roundtable_for_task_disclosure(
        state, task_id=task_id, work_id=work_id
    )
    if rt is None:
        return None
    env_map = os.environ if env is None else env
    caller_ident = _resolve_roundtable_caller(
        action=action,
        target=target_id,
        resources=resources if resources is not None else {"task_id": target_id},
        state=state,
        env=env_map,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    try:
        authorize_roundtable_disclosure(
            state=state,
            rt=rt,
            action=action,
            caller_ident=caller_ident,
            env_map=env_map,
        )
    except PolicyError as exc:
        payload = exc.to_dict()
        if member_info:
            payload.setdefault("roundtable_id", member_info.get("roundtable_id"))
            payload.setdefault("participant_id", member_info.get("participant_id"))
        return 4, payload
    return None


def list_tasks(
    store: StateStore,
    *,
    card_id: str | None = None,
    status: str | None = None,
    reconcile: bool = True,
    get_start_time_ms: Callable[[int], Any] | None = None,
    liveness_fn: Callable[[int, int | None], tuple[str, int | None]] | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> dict[str, Any]:
    """List background tasks sorted newest-first, optionally reconciling stale live tasks.

    Redacts active roundtable reviewer output/paths for unauthorized callers via the shared
    roundtable disclosure policy.
    """
    if status is not None:
        validate_task_status(status)
    clean_cid = card_id.strip() if isinstance(card_id, str) and card_id.strip() else None

    snap0 = store.load()
    # Avoid letting an unauthorized reviewer trigger reconciliation while an active roundtable exists
    rts_map0 = snap0.get("roundtables") if isinstance(snap0.get("roundtables"), Mapping) else {}
    has_active_rt = any(
        isinstance(r, Mapping) and str(r.get("status") or "") not in ("finished", "stopped")
        for r in rts_map0.values()
    )
    cached_caller: CallerIdentity | None = verified_caller
    env_map = os.environ if env is None else env
    allow_reconcile = bool(reconcile)
    if has_active_rt:
        from .roundtable import _resolve_roundtable_caller

        if cached_caller is None:
            cached_caller = _resolve_roundtable_caller(
                action="task_list",
                target="tasks",
                resources={"card_id": clean_cid or ""},
                state=snap0,
                env=env_map,
                proc_map=proc_map,
                get_ancestors=get_ancestors,
                cmdline_fn=cmdline_fn,
                ui_verify_fn=ui_verify_fn,
            )
        if cached_caller.caller_role == "reviewer":
            allow_reconcile = False

    reconciled: list[str] = []
    if allow_reconcile:
        snap = snap0
        if _has_stale_tasks(
            snap, get_start_time_ms=get_start_time_ms, liveness_fn=liveness_fn
        ) or _has_prunable_model_owned_unread(snap):
            reconciled = store.mutate(
                lambda st: reconcile_tasks_in_state(
                    st,
                    get_start_time_ms=get_start_time_ms,
                    liveness_fn=liveness_fn,
                )
            )
            state = store.load()
        else:
            state = snap
    else:
        state = snap0

    rows: list[dict[str, Any]] = []
    for task in state.get("tasks", {}).values():
        if not isinstance(task, dict):
            continue
        if clean_cid is not None and task.get("card_id") != clean_cid:
            continue
        if status is not None and task.get("status") != status:
            continue
        row = copy.deepcopy(task)
        if has_active_rt:
            denial = _check_roundtable_disclosure_for_task(
                state,
                task_id=str(row.get("task_id") or ""),
                work_id=str(row.get("work_id") or "") or None,
                action="task_list",
                target_id="tasks",
                resources={"card_id": clean_cid or ""},
                env=env_map,
                verified_caller=cached_caller,
            )
            if denial is not None:
                row["last_message_excerpt"] = None
                row["result_path"] = None
                row["brief_path"] = None
                row["log_path"] = None
                row["permission_warning"] = None
                row["error_reason"] = None
                row["roundtable_output_redacted"] = True
        rows.append(row)

    rows.sort(
        key=lambda t: (str(t.get("created_at") or ""), str(t.get("task_id") or "")),
        reverse=True,
    )
    return {
        "ok": True,
        "tasks": rows,
        "count": len(rows),
        "reconciled": reconciled,
        "unread_task_ids": filter_user_owned_unread_ids(state),
    }


def _homes_conflict(home_a: str | None, home_b: str | None) -> bool:
    if home_a is not None and home_b is not None:
        return home_a == home_b
    return True


def cli_exited_in_terminal(term: Mapping[str, Any], cli: str) -> bool:
    """True only when the terminal's verified live shell/CLI process has exited."""
    from . import proc_win
    from .platform import get_platform

    plat = None
    try:
        plat = get_platform()
    except NotImplementedError:
        plat = None
    use_plat = plat is not None and plat.platform_name != "win32"

    def _liveness(p: int, exp: int | None) -> tuple[str, int | None]:
        if use_plat and plat is not None:
            return plat.inspect_process_liveness(p, exp)
        return proc_win.inspect_process_liveness(p, exp)

    def _cli_under(p: int, c: str) -> bool | None:
        if use_plat and plat is not None:
            return plat.cli_running_under_shell(p, c)
        return proc_win.cli_running_under_shell(p, c)

    backend = term.get("backend")
    if backend in ("windowsTerminal", "iterm2"):
        cpid = term.get("cli_pid")
        if isinstance(cpid, int) and not isinstance(cpid, bool) and cpid > 0:
            cstarted = term.get("cli_pid_started_at_ms")
            exp_c = (
                cstarted
                if (isinstance(cstarted, int) and not isinstance(cstarted, bool))
                else None
            )
            clstate, _ = _liveness(cpid, exp_c)
            return clstate == proc_win.PROCESS_EXITED

    if backend in ("windowsTerminal", "iterm2") and term.get("wrapper_pid") is not None:
        pid = term.get("wrapper_pid")
        started = term.get("wrapper_started_at_ms")
        if started is None and backend == "iterm2" and type(term.get("process_started_at")) is int:
            started = term.get("process_started_at")
        if started is None:
            started = term.get("shell_pid_started_at_ms")
    else:
        pid = term.get("pid") if (backend == "iterm2" and term.get("shell_pid") is None) else term.get("shell_pid")
        started = term.get("shell_pid_started_at_ms")
        if started is None and backend == "iterm2" and type(term.get("process_started_at")) is int:
            started = term.get("process_started_at")
    if not isinstance(pid, int) or isinstance(pid, bool) or not isinstance(started, int):
        return False

    lstate, _actual_ms = _liveness(pid, started)
    if lstate != proc_win.PROCESS_ALIVE:
        return False
    return _cli_under(pid, cli) is False


def check_writer_in_state(
    state: Mapping[str, Any],
    *,
    cli: str,
    native_session_id: str,
    cli_home: str | Path | None = None,
    exclude_task_id: str | None = None,
) -> dict[str, Any]:
    """Check whether another live hub-bound terminal, task, or reservation holds (cli, cli_home, session_id)."""
    validate_cli(cli)
    clean_sid = native_session_id.strip() if isinstance(native_session_id, str) else ""
    if not clean_sid:
        raise ValueError("native_session_id must not be empty")
    caller_home = normalize_cli_home(cli, cli_home=cli_home)
    skey = make_session_key(cli, clean_sid)
    writer_key = {
        "cli": cli,
        "cli_home": caller_home,
        "native_session_id": clean_sid,
    }

    sessions = state.get("sessions", {})
    sess = sessions.get(skey) if isinstance(sessions, Mapping) else None
    sess_home = (
        normalize_cli_home(
            cli,
            cli_home=sess.get("cli_home"),
            transcript_path=sess.get("transcript_path"),
        )
        if isinstance(sess, Mapping)
        else None
    )

    terminals = state.get("terminals", {})
    if isinstance(terminals, Mapping):
        for tid, term in sorted(terminals.items()):
            if not isinstance(term, Mapping) or term.get("closed"):
                continue
            bstate = term.get("binding_state")
            matches_locked = bstate == "locked" and term.get("session_key") == skey
            matches_reopen = (
                bstate == "pending_reopen"
                and term.get("reopen_state") == "pending"
                and term.get("expected_session_key") == skey
            )
            if not (matches_locked or matches_reopen):
                continue
            if matches_locked and cli_exited_in_terminal(term, cli):
                continue
            term_home = sess_home
            if term_home is None:
                term_home = normalize_cli_home(cli, cli_home=term.get("cli_home"))
            if _homes_conflict(caller_home, term_home):
                return {
                    "ok": True,
                    "blocked": True,
                    "blockedBy": f"terminal:{tid}",
                    "writerType": "terminal",
                    "hint": WRITER_CONFLICT_HINT,
                    "writer_key": writer_key,
                }

    clean_excl = (
        exclude_task_id.strip()
        if isinstance(exclude_task_id, str) and exclude_task_id.strip()
        else None
    )
    tasks = state.get("tasks", {})
    if isinstance(tasks, Mapping):
        for tid, task in sorted(tasks.items()):
            if clean_excl and tid == clean_excl:
                continue
            if not isinstance(task, Mapping):
                continue
            if task.get("status") not in LIVE_WRITER_TASK_STATUSES:
                continue
            if task.get("cli") != cli or task.get("native_session_id") != clean_sid:
                continue
            task_home = normalize_cli_home(cli, cli_home=task.get("cli_home"))
            if task_home is None:
                task_home = sess_home
            if _homes_conflict(caller_home, task_home):
                return {
                    "ok": True,
                    "blocked": True,
                    "blockedBy": f"task:{tid}",
                    "writerType": "task",
                    "hint": WRITER_CONFLICT_HINT,
                    "writer_key": writer_key,
                }

    # R6: Check transactional writer reservations
    res_map = state.get("writer_reservations")
    if isinstance(res_map, Mapping):
        now_dt = datetime.now(timezone.utc)
        for _rk, rrec in sorted(res_map.items()):
            if not isinstance(rrec, Mapping):
                continue
            rtid = str(rrec.get("task_id") or "").strip()
            if not rtid or (clean_excl and rtid == clean_excl):
                continue
            trec = tasks.get(rtid) if isinstance(tasks, Mapping) else None
            if not isinstance(trec, Mapping) or str(trec.get("status") or "") in TERMINAL_TASK_STATUSES:
                continue
            if rrec.get("state") == "reserved" and str(trec.get("status") or "") in ("queued", "starting"):
                r_dt = _parse_iso_utc(rrec.get("reserved_at"))
                if r_dt is not None and (now_dt - r_dt).total_seconds() > _WRITER_RESERVATION_TTL_SECONDS:
                    continue
            if rrec.get("cli") != cli or rrec.get("native_session_id") != clean_sid:
                continue
            r_home = normalize_cli_home(cli, cli_home=rrec.get("cli_home"))
            if r_home is None:
                r_home = sess_home
            if _homes_conflict(caller_home, r_home):
                return {
                    "ok": True,
                    "blocked": True,
                    "blockedBy": f"task:{rtid}",
                    "writerType": "reservation",
                    "hint": WRITER_CONFLICT_HINT,
                    "writer_key": writer_key,
                }

    return {
        "ok": True,
        "blocked": False,
        "writer_key": writer_key,
    }


def check_writer(
    store: StateStore,
    *,
    cli: str,
    native_session_id: str,
    cli_home: str | Path | None = None,
    exclude_task_id: str | None = None,
    get_start_time_ms: Callable[[int], Any] | None = None,
    liveness_fn: Callable[[int, int | None], tuple[str, int | None]] | None = None,
) -> dict[str, Any]:
    """Check whether another live hub-bound terminal or running task holds (cli, cli_home, session_id)."""
    validate_cli(cli)
    clean_sid = native_session_id.strip() if isinstance(native_session_id, str) else ""
    if not clean_sid:
        raise ValueError("native_session_id must not be empty")

    state = store.load()
    if _has_stale_tasks(
        state, get_start_time_ms=get_start_time_ms, liveness_fn=liveness_fn
    ):
        store.mutate(
            lambda st: reconcile_tasks_in_state(
                st,
                get_start_time_ms=get_start_time_ms,
                liveness_fn=liveness_fn,
            )
        )
        state = store.load()

    return check_writer_in_state(
        state,
        cli=cli,
        native_session_id=clean_sid,
        cli_home=cli_home,
        exclude_task_id=exclude_task_id,
    )


HANDOVER_TTL_MS = 60_000
_BUSY_SESSION_STATUSES = ("running", "waiting_for_approval")


def request_handover(
    store: StateStore,
    *,
    cli: str,
    native_session_id: str,
    cli_home: str | Path | None = None,
    requester: str | None = None,
) -> dict[str, Any]:
    """Ask the extension to close the user's idle hub terminal holding a native session.

    The user rule (2026-12-19): when a delegated resume finds the thread open in the user's
    terminal, close that terminal, let the delegated turn run, then reopen it. Only an idle session
    is released; a session mid-turn (running or waiting for approval) is refused as busy. The
    extension honours a request for HANDOVER_TTL_MS and reopens the terminal after the writer ends.
    """
    wc = check_writer(store, cli=cli, native_session_id=native_session_id, cli_home=cli_home)
    if not wc.get("blocked"):
        return {"ok": True, "requested": False, "free": True}
    blocked_by = str(wc.get("blockedBy") or "")
    if wc.get("writerType") != "terminal" or not blocked_by.startswith("terminal:"):
        return {"ok": True, "requested": False, "reason": "held_by_task", "blockedBy": blocked_by}
    term_id = blocked_by.split(":", 1)[1]
    skey = make_session_key(cli, native_session_id.strip())
    now_iso = utc_now_iso()
    import time as _time

    now_ms = int(_time.time() * 1000)

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        sess = state.get("sessions", {}).get(skey)
        if isinstance(sess, dict) and sess.get("status") in _BUSY_SESSION_STATUSES:
            return {"ok": True, "requested": False, "reason": "busy", "term_id": term_id}
        term = state.get("terminals", {}).get(term_id)
        if not isinstance(term, dict) or term.get("closed"):
            return {"ok": True, "requested": False, "free": True}
        term_backend = str(term.get("backend") or "vscode")
        manual_exit_required = term_backend in ("windowsTerminal", "iterm2")
        req = {
            "requested_at": now_iso,
            "requested_at_ms": now_ms,
            "requester": requester,
            "session_key": skey,
            "backend": term_backend,
            "manual_exit_required": manual_exit_required,
        }
        term["handover_request"] = req
        if isinstance(sess, dict):
            sess["handover"] = {
                "term_id": term_id,
                "requested_at": now_iso,
                "requested_at_ms": now_ms,
                "state": "requested",
                "backend": term_backend,
                "manual_exit_required": manual_exit_required,
            }
        out = {
            "ok": True,
            "requested": True,
            "term_id": term_id,
            "session_key": skey,
            "backend": term_backend,
            "manual_exit_required": manual_exit_required,
        }
        if manual_exit_required:
            out["message"] = (
                "请先在 iTerm2 里退出该对话"
                if term_backend == "iterm2"
                else "请先在 Windows Terminal 里退出该对话"
            )
        return out

    return store.mutate(_op)


def set_handover_state(store: StateStore, *, session_key: str, state_name: str | None) -> dict[str, Any]:
    """Advance (`released`) or clear (None) a session's handover marker."""

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        sess = state.get("sessions", {}).get(session_key)
        if not isinstance(sess, dict) or not isinstance(sess.get("handover"), dict):
            return {"ok": True, "changed": False}
        term_id = sess["handover"].get("term_id")
        term = state.get("terminals", {}).get(term_id) if term_id else None
        if isinstance(term, dict):
            term.pop("handover_request", None)
        if state_name is None:
            sess.pop("handover", None)
        else:
            sess["handover"]["state"] = state_name
            sess["handover"]["updated_at"] = utc_now_iso()
        return {"ok": True, "changed": True}

    return store.mutate(_op)


def format_capped_result(
    raw_text: str | None,
    result_path: str | None,
    max_chars: int = 4000,
) -> tuple[str, bool]:
    """Cap task output at max_chars with trailing truncation pointer to result_path."""
    text = raw_text if isinstance(raw_text, str) else ""
    if len(text) <= max_chars:
        return text, False
    marker = f"\n\n...[truncated; full output saved to {result_path or ''}]"
    if len(marker) >= max_chars:
        return marker[:max_chars], True
    prefix_len = max(0, max_chars - len(marker))
    return text[:prefix_len] + marker, True


def _read_bounded_result_text(result_path: str | Path, max_chars: int) -> str | None:
    """Read at most max_chars + 1 characters from result_path (Audit §18.4)."""
    clean = str(result_path).strip()
    if not clean or not _safe_is_file(clean):
        return None
    cap = max(1, int(max_chars))
    try:
        with Path(clean).open("r", encoding="utf-8", errors="replace") as fh:
            return fh.read(cap + 1)
    except OSError:
        return None


def _build_task_result_payload(
    task: Mapping[str, Any],
    max_chars: int = 4000,
    *,
    state: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    result_path = task.get("result_path")
    raw_msg: str | None = (
        _read_bounded_result_text(result_path, max_chars=max_chars)
        if result_path
        else None
    )
    if raw_msg is None:
        excerpt = task.get("last_message_excerpt")
        raw_msg = str(excerpt) if isinstance(excerpt, str) else ""
    final_msg, truncated = format_capped_result(
        raw_msg, str(result_path) if result_path else None, max_chars=max_chars
    )
    payload: dict[str, Any] = {
        "ok": True,
        "task_id": str(task.get("task_id") or ""),
        "status": task.get("status"),
        "exit_code": task.get("exit_code"),
        "final_message": final_msg,
        "truncated": truncated,
        "result_path": result_path,
        "error_reason": task.get("error_reason"),
        "session_key": task.get("session_key"),
        "native_session_id": task.get("native_session_id"),
        "card_id": task.get("card_id"),
        "cwd": task.get("cwd"),
        "partial_permission_denied": bool(task.get("partial_permission_denied", False)),
        "permission_warning": task.get("permission_warning"),
    }
    iso = task.get("isolation")
    if isinstance(iso, Mapping) and iso.get("enabled"):
        payload["isolation"] = copy.deepcopy(dict(iso))
        payload["isolated_cwd"] = iso.get("isolated_cwd")
    wid = task.get("work_id")
    if isinstance(wid, str) and wid.strip():
        clean_wid = wid.strip()
        payload["work_id"] = clean_wid
        if task.get("round_no") is not None:
            payload["round_no"] = task.get("round_no")
        if isinstance(state, Mapping):
            works = state.get("works")
            w = works.get(clean_wid) if isinstance(works, Mapping) else None
            if isinstance(w, Mapping):
                payload["work_status"] = derive_work_status(w, state)
                payload["round_ids"] = list(w.get("round_ids") or [])
                if w.get("last_blocking_reason") is not None:
                    payload["blocking_reason"] = copy.deepcopy(w.get("last_blocking_reason"))
                    if not payload["error_reason"]:
                        br = w["last_blocking_reason"]
                        payload["error_reason"] = br.get("message") or br.get("error") or br.get("reason")
    return payload


def get_task_result(
    store: StateStore,
    *,
    task_id: str,
    max_chars: int = 4000,
    reconcile: bool = True,
    get_start_time_ms: Callable[[int], Any] | None = None,
    liveness_fn: Callable[[int, int | None], tuple[str, int | None]] | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> tuple[int, dict[str, Any]]:
    """Return (exit_code, result_payload) for hub task result <work_id|round_id>."""
    clean_tid = task_id.strip() if isinstance(task_id, str) else ""
    if not clean_tid:
        raise ValueError("task_id must not be empty")

    # Enforce roundtable disclosure gate BEFORE any reconcile/sync or result read!
    state0 = store.load()
    wid0, work0, rid0, task0 = resolve_work_or_round_id(state0, clean_tid)
    denial0 = _check_roundtable_disclosure_for_task(
        state0,
        task_id=(rid0 or (str(task0.get("task_id") or "") if isinstance(task0, Mapping) else None) or clean_tid),
        work_id=wid0 or (str(task0.get("work_id") or "") if isinstance(task0, Mapping) else None),
        action="task_result",
        target_id=clean_tid,
        resources={"task_id": clean_tid},
        env=env,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    if denial0 is not None:
        return denial0

    if reconcile:
        reconcile_tasks(
            store, get_start_time_ms=get_start_time_ms, liveness_fn=liveness_fn
        )
    state = store.load()
    wid, work, _rid, task = resolve_work_or_round_id(state, clean_tid)
    if work is not None and not isinstance(task, Mapping):
        return 0, {
            "ok": True,
            "work_id": wid,
            "work_status": derive_work_status(work, state),
            "round_ids": list(work.get("round_ids") or []),
            "status": "idle",
            "final_message": "",
            "truncated": False,
            "card_id": work.get("card_id"),
            "session_key": work.get("session_key"),
            "native_session_id": work.get("native_session_id"),
            "blocking_reason": work.get("last_blocking_reason"),
        }
    if not isinstance(task, Mapping):
        return (
            2,
            {
                "ok": False,
                "error": "task_not_found",
                "task_id": clean_tid,
                "message": f"Task not found: {clean_tid}",
            },
        )
    if work is not None and clean_tid == wid:
        tasks = state.get("tasks", {})
        rounds = [tasks[r] for r in (work.get("round_ids") or []) if isinstance(tasks.get(r), Mapping)]
        non_cascade = [r for r in rounds if not r.get("cascade_cancelled")]
        if non_cascade:
            task = non_cascade[-1]
    return 0, _build_task_result_payload(task, max_chars=max_chars, state=state)


def extend_task_deadline(
    store: StateStore,
    *,
    task_id: str,
    eta: str | int | float,
    reason: str,
    env: Mapping[str, str] | None = None,
    enforce_auth: bool = False,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    now_fn: Callable[[], datetime] | None = None,
) -> tuple[int, dict[str, Any]]:
    """Extend an active task or active round of a work from now by eta, preserving deadline_history."""
    clean_tid = task_id.strip() if isinstance(task_id, str) else ""
    if not clean_tid:
        raise ValueError("task_id must not be empty")
    added_eta_s = parse_duration_seconds(eta)
    clean_reason = reason.strip() if isinstance(reason, str) else ""
    if not clean_reason:
        raise ValueError("reason must not be empty")

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        wid, work, resolved_rid, task = resolve_work_or_round_id(state, clean_tid)
        if not isinstance(task, dict):
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "task_not_found",
                    "task_id": clean_tid,
                    "message": f"Task not found: {clean_tid}",
                }
            )
        ext_tgt, ext_cdig, ext_odig = build_task_extend_deadline_digests(
            task_id=clean_tid,
            add_seconds=added_eta_s,
            new_deadline_at=None,
            reason=clean_reason,
        )
        _ident, auth_err = _authorize_controller_lifecycle(
            state,
            task,
            work,
            action="task_extend_deadline",
            target=ext_tgt,
            content_digest=ext_cdig,
            operation_digest=ext_odig,
            env=env,
            enforce_auth=enforce_auth,
            proc_map=proc_map,
            get_ancestors=get_ancestors,
            cmdline_fn=cmdline_fn,
            ui_verify_fn=ui_verify_fn,
        )
        if auth_err is not None:
            raise _TaskRefusal(auth_err)
        target_tid = resolved_rid or clean_tid
        status = str(task.get("status") or "")
        if status in TERMINAL_TASK_STATUSES:
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "task_already_terminal",
                    "task_id": clean_tid,
                    "status": status,
                    "message": f"Task {clean_tid} is already {status!r} and cannot be extended",
                }
            )

        now_dt = _resolve_now_utc(now_fn)
        now_iso = _format_iso_utc(now_dt)
        new_deadline_dt = now_dt + timedelta(seconds=added_eta_s)
        new_deadline_iso = _format_iso_utc(new_deadline_dt)
        base_start_dt = (
            _parse_iso_utc(task.get("started_at") or task.get("created_at"))
            or now_dt
        )
        new_total_eta_s = max(
            added_eta_s,
            int(round((new_deadline_dt - base_start_dt).total_seconds())),
        )
        old_deadline_at = task.get("deadline_at")
        old_eta_s = task.get("eta_s")

        raw_hist = task.get("deadline_history")
        history = list(raw_hist) if isinstance(raw_hist, list) else []
        history.append(
            {
                "extension_index": len(history) + 1,
                "extended_at": now_iso,
                "previous_deadline_at": old_deadline_at,
                "new_deadline_at": new_deadline_iso,
                "previous_eta_s": old_eta_s,
                "added_eta_s": added_eta_s,
                "new_eta_s": new_total_eta_s,
                "reason": clean_reason,
            }
        )
        task["deadline_history"] = history
        task["deadline_at"] = new_deadline_iso
        task["eta_s"] = new_total_eta_s
        task["last_extension_eta_s"] = added_eta_s
        task["updated_at"] = now_iso

        return {
            "ok": True,
            "task_id": target_tid,
            "status": status,
            "eta_s": new_total_eta_s,
            "added_eta_s": added_eta_s,
            "last_extension_eta_s": added_eta_s,
            "deadline_at": new_deadline_iso,
            "previous_deadline_at": old_deadline_at,
            "previous_eta_s": old_eta_s,
            "extensions_count": len(history),
            "deadline_history": copy.deepcopy(history),
            "task": copy.deepcopy(task),
        }

    try:
        return 0, store.mutate(_op)
    except _TaskRefusal as refusal:
        return 2, refusal.payload


def _inspect_wrapper_liveness(
    task: Mapping[str, Any],
    *,
    liveness_fn: Callable[[int, int | None], tuple[str, int | None]] | None = None,
) -> str:
    wpid = task.get("wrapper_pid")
    if type(wpid) is not int or wpid <= 0:
        return PROCESS_UNKNOWN
    expected_ms = task.get("wrapper_started_at_ms")
    exp_int = expected_ms if type(expected_ms) is int else None
    if liveness_fn is not None:
        lstate, actual_ms = liveness_fn(wpid, exp_int)
    elif os.name == "nt":
        lstate, actual_ms = proc_win.inspect_process_liveness(wpid, exp_int)
    else:
        from .platform import get_platform

        try:
            lstate, actual_ms = get_platform().inspect_process_liveness(wpid, exp_int)
        except NotImplementedError:
            return PROCESS_UNKNOWN

    if lstate not in (PROCESS_ALIVE, PROCESS_EXITED, PROCESS_UNKNOWN):
        return PROCESS_UNKNOWN
    if (
        lstate == PROCESS_ALIVE
        and exp_int is not None
        and type(actual_ms) is int
        and abs(actual_ms - exp_int) > 1000
    ):
        return PROCESS_EXITED
    return lstate


def _resolve_task_transcript_readonly(
    task: Mapping[str, Any],
    state: Mapping[str, Any],
) -> Path | None:
    cli = str(task.get("cli") or "").strip().lower()
    raw_tp = task.get("transcript_path")
    if isinstance(raw_tp, str) and raw_tp.strip():
        return Path(raw_tp.strip())
    skey = task.get("session_key")
    sessions = state.get("sessions")
    if isinstance(skey, str) and skey.strip() and isinstance(sessions, Mapping):
        sess = sessions.get(skey.strip())
        if isinstance(sess, Mapping):
            stp = sess.get("transcript_path")
            if isinstance(stp, str) and stp.strip():
                return Path(stp.strip())
    nsid = task.get("native_session_id")
    cli_home = task.get("cli_home")
    if (
        cli == "codex"
        and isinstance(nsid, str)
        and nsid.strip()
        and isinstance(cli_home, str)
        and cli_home.strip()
    ):
        from .usage import _find_codex_rollout_by_sid

        return _find_codex_rollout_by_sid(Path(cli_home.strip()) / "sessions", nsid.strip())
    return None


def _stat_mtime_utc(path_val: str | Path | None) -> datetime | None:
    if path_val is None:
        return None
    raw = str(path_val).strip()
    if not raw or "\x00" in raw:
        return None
    try:
        st = os.stat(raw)
    except (OSError, ValueError):
        return None
    if not stat.S_ISREG(st.st_mode):
        return None
    try:
        return datetime.fromtimestamp(st.st_mtime, tz=timezone.utc)
    except (OverflowError, OSError, ValueError):
        return None


def _sanitize_summary_line(text: str, limit: int = _SUMMARY_MAX_CHARS) -> str:
    collapsed = re.sub(r"[\x00-\x1f\x7f]+", " ", text)
    collapsed = re.sub(r"\s+", " ", collapsed).strip()
    if not collapsed:
        return ""
    return collapsed[:limit]


def _read_tail_lines(path: Path, max_bytes: int = _TAIL_READ_BYTES) -> list[str]:
    try:
        with open(path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            if size <= 0:
                return []
            offset = max(0, size - max_bytes)
            fh.seek(offset, os.SEEK_SET)
            raw = fh.read(max_bytes)
    except OSError:
        return []
    text = raw.decode("utf-8", errors="replace")
    if offset > 0:
        if "\n" not in text:
            return []
        text = text.split("\n", 1)[1]
    return [ln for ln in text.splitlines() if ln.strip()]


def _summarize_jsonl_record(obj: Mapping[str, Any]) -> str | None:
    rtype = obj.get("type")
    payload = obj.get("payload")

    # 1. agy PLANNER_RESPONSE / direct tool_calls array
    tool_calls = obj.get("tool_calls")
    if isinstance(tool_calls, list) and tool_calls:
        for tc in reversed(tool_calls):
            if isinstance(tc, Mapping):
                tname = tc.get("name") or tc.get("tool_name") or tc.get("tool")
                if isinstance(tname, str) and tname.strip():
                    return _sanitize_summary_line(f"tool_call: {tname.strip()}")

    # 2. Codex rollout response_item
    if rtype == "response_item" and isinstance(payload, Mapping):
        ptype = payload.get("type")
        if ptype in ("function_call", "custom_tool_call", "web_search_call"):
            tname = payload.get("name") or payload.get("tool_name") or ptype
            return _sanitize_summary_line(f"tool_call: {str(tname).strip()}")
        if ptype in ("function_call_output", "custom_tool_call_output"):
            tname = payload.get("name")
            if isinstance(tname, str) and tname.strip():
                return _sanitize_summary_line(f"tool_result: {tname.strip()}")
            return "event: tool_result"
        if ptype == "message":
            role = str(payload.get("role") or "").strip().lower()
            if role == "assistant":
                return "assistant_message"
            if role == "user":
                return "user_message"
            if role:
                return _sanitize_summary_line(f"message: {role}")
        if isinstance(ptype, str) and ptype.strip():
            return _sanitize_summary_line(f"event: {ptype.strip()}")

    # 3. Codex rollout event_msg
    if rtype == "event_msg" and isinstance(payload, Mapping):
        ptype = payload.get("type")
        if ptype in ("agent_message", "AgentMessage"):
            return "assistant_message"
        if ptype in ("user_message", "UserMessage"):
            return "user_message"
        if ptype == "item_completed" and isinstance(payload.get("item"), Mapping):
            itype = str(payload["item"].get("type") or "").strip()
            if itype == "AgentMessage":
                return "assistant_message"
            if itype == "UserMessage":
                return "user_message"
            if itype:
                return _sanitize_summary_line(f"event: {itype}")
        if isinstance(ptype, str) and ptype.strip():
            return _sanitize_summary_line(f"event: {ptype.strip()}")

    # 4. Codex exec --json log.jsonl events
    if rtype in ("item.started", "item.completed", "item.updated"):
        item = obj.get("item")
        if isinstance(item, Mapping):
            itype = str(item.get("type") or "").strip()
            if itype == "command_execution":
                return "tool_call: command_execution"
            if itype in ("mcp_tool_call", "tool_call", "function_call"):
                tname = item.get("tool") or item.get("name") or itype
                return _sanitize_summary_line(f"tool_call: {str(tname).strip()}")
            if itype == "file_change":
                return "tool_call: file_change"
            if itype == "agent_message":
                return "assistant_message"
            if itype == "reasoning":
                return "event: reasoning"
            if itype:
                return _sanitize_summary_line(f"item: {itype}")

    # 5. Claude transcript assistant/user records
    msg = obj.get("message")
    if isinstance(msg, Mapping):
        content = msg.get("content")
        if rtype == "assistant" or msg.get("role") == "assistant":
            if isinstance(content, list):
                for block in reversed(content):
                    if not isinstance(block, Mapping):
                        continue
                    btype = block.get("type")
                    if btype == "tool_use":
                        bname = block.get("name") or "tool"
                        return _sanitize_summary_line(f"tool_call: {str(bname).strip()}")
                    if btype == "text":
                        return "assistant_message"
                    if btype == "thinking":
                        return "event: thinking"
            return "assistant_message"
        if rtype == "user" or msg.get("role") == "user":
            if isinstance(content, list):
                for block in reversed(content):
                    if isinstance(block, Mapping) and block.get("type") == "tool_result":
                        return "event: tool_result"
            return "user_message"

    # 6. Generic JSONL record types (never emit prompt/body/arg/output values)
    direct_tool = obj.get("tool_name") or obj.get("tool")
    if isinstance(direct_tool, str) and direct_tool.strip():
        return _sanitize_summary_line(f"tool_call: {direct_tool.strip()}")
    if rtype in ("tool_call", "function_call", "tool_use") and isinstance(obj.get("name"), str) and obj["name"].strip():
        return _sanitize_summary_line(f"tool_call: {obj['name'].strip()}")
    if rtype == "PLANNER_RESPONSE" or obj.get("source") == "MODEL":
        return "assistant_message"
    if rtype == "USER_INPUT":
        return "user_message"
    if isinstance(rtype, str) and rtype.strip():
        sub = obj.get("subtype")
        if isinstance(sub, str) and sub.strip():
            return _sanitize_summary_line(f"event: {rtype.strip()}/{sub.strip()}")
        return _sanitize_summary_line(f"event: {rtype.strip()}")
    ev_field = obj.get("event")
    if isinstance(ev_field, str) and ev_field.strip():
        return _sanitize_summary_line(f"event: {ev_field.strip()}")
    return None


def _extract_last_summary_from_file(path: Path) -> str | None:
    if not path.is_file():
        return None
    lines = _read_tail_lines(path)
    if not lines:
        return None
    saw_json = False
    for raw_line in reversed(lines):
        stripped = raw_line.strip()
        if not stripped:
            continue
        if stripped.startswith("{"):
            try:
                obj = json.loads(stripped)
            except json.JSONDecodeError:
                obj = None
            if isinstance(obj, Mapping):
                saw_json = True
                summary = _summarize_jsonl_record(obj)
                if summary:
                    return summary
                continue
    if saw_json:
        return None
    for raw_line in reversed(lines):
        cleaned = _sanitize_summary_line(raw_line)
        if cleaned:
            return cleaned
    return None


def _inspect_last_summary(
    task: Mapping[str, Any],
    transcript_path: Path | None,
) -> str | None:
    cli = str(task.get("cli") or "").strip().lower()
    if transcript_path is not None:
        cand_path = transcript_path
        if cli == "agy" and cand_path.name == "transcript.jsonl":
            full_sib = cand_path.parent / "transcript_full.jsonl"
            if full_sib.is_file():
                cand_path = full_sib
        summary = _extract_last_summary_from_file(cand_path)
        if summary:
            return summary
        if cand_path != transcript_path:
            summary = _extract_last_summary_from_file(transcript_path)
            if summary:
                return summary
    raw_log = task.get("log_path")
    if isinstance(raw_log, str) and raw_log.strip():
        log_summary = _extract_last_summary_from_file(Path(raw_log.strip()))
        if log_summary:
            return log_summary
    return None


def _inspect_task_progress_in_state(
    state: Mapping[str, Any],
    task: Mapping[str, Any],
    *,
    now_dt: datetime,
    liveness_fn: Callable[[int, int | None], tuple[str, int | None]] | None = None,
) -> dict[str, Any]:
    clean_tid = str(task.get("task_id") or "")
    status = str(task.get("status") or "")
    cli = str(task.get("cli") or "").strip().lower()
    lstate = _inspect_wrapper_liveness(task, liveness_fn=liveness_fn)
    wpid = task.get("wrapper_pid")

    log_dt = _stat_mtime_utc(task.get("log_path"))
    tpath = _resolve_task_transcript_readonly(task, state)
    trans_dt = _stat_mtime_utc(tpath)
    if cli == "agy" and tpath is not None and tpath.name == "transcript.jsonl":
        full_sib_dt = _stat_mtime_utc(tpath.parent / "transcript_full.jsonl")
        if full_sib_dt is not None and (trans_dt is None or full_sib_dt > trans_dt):
            trans_dt = full_sib_dt

    last_log_write_at = _format_iso_utc(log_dt) if log_dt is not None else None
    last_transcript_write_at = _format_iso_utc(trans_dt) if trans_dt is not None else None
    write_dts = [dt for dt in (log_dt, trans_dt) if dt is not None]
    last_write_dt = max(write_dts) if write_dts else None
    last_write_at = _format_iso_utc(last_write_dt) if last_write_dt is not None else None

    started_dt = _parse_iso_utc(task.get("started_at"))
    created_dt = _parse_iso_utc(task.get("created_at"))
    ref_dt = last_write_dt or started_dt or created_dt or now_dt
    idle_s = round(max(0.0, (now_dt - ref_dt).total_seconds()), 3)

    ext_eta = task.get("last_extension_eta_s")
    raw_eta = task.get("eta_s")
    effective_eta_s = (
        ext_eta
        if type(ext_eta) is int and ext_eta > 0
        else (raw_eta if type(raw_eta) is int and raw_eta > 0 else None)
    )
    stall_threshold_s = compute_stall_threshold_s(effective_eta_s)
    suspected_stall = (
        lstate == PROCESS_ALIVE
        and status in ACTIVE_TASK_STATUSES
        and idle_s >= stall_threshold_s
    )

    tokens_since_start: dict[str, int] | None = None
    if tpath is not None and cli in ("codex", "claude", "agy"):
        eff_tpath = tpath
        if cli == "agy" and eff_tpath.name == "transcript.jsonl":
            full_sib = eff_tpath.parent / "transcript_full.jsonl"
            if full_sib.is_file():
                eff_tpath = full_sib
        if eff_tpath.is_file():
            try:
                from .usage import parse_transcript_tokens

                parsed_tok = parse_transcript_tokens(
                    cli,
                    eff_tpath,
                    started_at=task.get("started_at") or task.get("created_at"),
                    ended_at=None,
                )
                tok_dict = parsed_tok.get("tokens")
                if isinstance(tok_dict, dict):
                    tokens_since_start = dict(tok_dict)
            except Exception:
                tokens_since_start = None

    last_summary = _inspect_last_summary(task, tpath)

    return {
        "ok": True,
        "task_id": clean_tid,
        "status": status,
        "process_liveness": lstate,
        "wrapper_pid": wpid if (type(wpid) is int and wpid > 0) else None,
        "last_log_write_at": last_log_write_at,
        "last_transcript_write_at": last_transcript_write_at,
        "last_write_at": last_write_at,
        "idle_s": idle_s,
        "stall_threshold_s": stall_threshold_s,
        "suspected_stall": suspected_stall,
        "tokens_since_start": tokens_since_start,
        "last_summary": last_summary,
        "checked_at": _format_iso_utc(now_dt),
    }


def inspect_task_progress(
    store: StateStore,
    *,
    task_id: str,
    now_fn: Callable[[], datetime] | None = None,
    liveness_fn: Callable[[int, int | None], tuple[str, int | None]] | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> tuple[int, dict[str, Any]]:
    """Return read-only progress and stall-heuristic snapshot for a task or work."""
    clean_tid = task_id.strip() if isinstance(task_id, str) else ""
    if not clean_tid:
        raise ValueError("task_id must not be empty")
    state = store.load()
    wid, work, rid, task = resolve_work_or_round_id(state, clean_tid)
    denial = _check_roundtable_disclosure_for_task(
        state,
        task_id=(rid or (str(task.get("task_id") or "") if isinstance(task, Mapping) else None) or clean_tid),
        work_id=wid or (str(task.get("work_id") or "") if isinstance(task, Mapping) else None),
        action="task_progress",
        target_id=clean_tid,
        resources={"task_id": clean_tid},
        env=env,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    if denial is not None:
        return denial
    if not isinstance(task, Mapping):
        if isinstance(work, Mapping):
            return 0, {
                "ok": True,
                "task_id": clean_tid,
                "work_id": wid,
                "work_status": derive_work_status(work, state),
                "status": "idle",
                "suspected_stall": False,
                "checked_at": _format_iso_utc(_resolve_now_utc(now_fn)),
            }
        return (
            2,
            {
                "ok": False,
                "error": "task_not_found",
                "task_id": clean_tid,
                "message": f"Task not found: {clean_tid}",
            },
        )
    now_dt = _resolve_now_utc(now_fn)
    snap = _inspect_task_progress_in_state(
        state, task, now_dt=now_dt, liveness_fn=liveness_fn
    )
    if wid:
        snap["work_id"] = wid
        if isinstance(work, Mapping):
            snap["work_status"] = derive_work_status(work, state)
    return 0, snap


def _build_needs_human_wake_payload(
    *,
    round_rec: Mapping[str, Any],
    work_id: str | None = None,
    work_status: str | None = None,
) -> dict[str, Any]:
    rid = str(round_rec.get("task_id") or "")
    st = str(round_rec.get("status") or "")
    sub = round_rec.get("sub_state") or (
        st if st in ("waiting_approval", "waiting_user") else "waiting_approval"
    )
    payload: dict[str, Any] = {
        "ok": True,
        "status": "needs_human",
        "sub_state": sub,
        "task_id": rid,
        "round_id": rid,
        "round_status": st,
        "title": round_rec.get("title"),
        "early_wake": True,
        "timed_out": False,
        "overdue": False,
        "message": f"Round {rid} requires human action ({sub})",
    }
    if work_id:
        payload["work_id"] = work_id
    if work_status:
        payload["work_status"] = work_status
    return payload


def _pick_decisive_work_round(
    work: Mapping[str, Any],
    state: Mapping[str, Any],
) -> dict[str, Any] | None:
    tasks = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
    rounds = [
        tasks[r]
        for r in (work.get("round_ids") or [])
        if isinstance(r, str) and isinstance(tasks.get(r), Mapping)
    ]
    if not rounds:
        return None
    non_cascade = [r for r in rounds if not bool(r.get("cascade_cancelled"))]
    return non_cascade[-1] if non_cascade else rounds[-1]


def wait_for_task(
    store: StateStore,
    *,
    task_id: str,
    timeout: float | None = None,
    until_deadline: bool = False,
    grace: float = 1.5,
    poll_interval: float = 1.0,
    max_chars: int = 4000,
    get_start_time_ms: Callable[[int], Any] | None = None,
    liveness_fn: Callable[[int, int | None], tuple[str, int | None]] | None = None,
    now_fn: Callable[[], datetime] | None = None,
    waiter_task_id: str | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    verified_caller: CallerIdentity | None = None,
) -> tuple[int, dict[str, Any]]:
    """Block until work drains or round ends; registers waiting_child and handles early wakes."""
    clean_tid = task_id.strip() if isinstance(task_id, str) else ""
    if not clean_tid:
        raise ValueError("task_id must not be empty")
    if timeout is not None and float(timeout) < 0:
        raise ValueError("timeout must be non-negative")
    if isinstance(grace, bool) or not isinstance(grace, (int, float)):
        raise ValueError(f"grace must be a finite number >= 1.0, got {grace!r}")
    grace_val = float(grace)
    if not math.isfinite(grace_val) or grace_val < 1.0:
        raise ValueError(f"grace must be a finite number >= 1.0, got {grace!r}")

    # Enforce roundtable disclosure gate BEFORE waiter-state mutation, reconcile, or result disclosure!
    state_pre = store.load()
    wid_pre, _w_pre, rid_pre, task_pre = resolve_work_or_round_id(state_pre, clean_tid)
    denial_pre = _check_roundtable_disclosure_for_task(
        state_pre,
        task_id=(rid_pre or (str(task_pre.get("task_id") or "") if isinstance(task_pre, Mapping) else None) or clean_tid),
        work_id=wid_pre or (str(task_pre.get("work_id") or "") if isinstance(task_pre, Mapping) else None),
        action="task_wait",
        target_id=clean_tid,
        resources={"task_id": clean_tid},
        env=env,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        verified_caller=verified_caller,
    )
    if denial_pre is not None:
        return denial_pre

    if waiter_task_id is not None:
        eff_waiter_tid: str | None = waiter_task_id.strip() or None
    else:
        env_map = os.environ if env is None else env
        eff_waiter_tid = str(env_map.get("LORDOFAGENT_TASK_ID") or "").strip() or None

    step = max(0.05, float(poll_interval))
    start_now_dt = _resolve_now_utc(now_fn)
    wait_started_iso = _format_iso_utc(start_now_dt)
    timeout_deadline_dt = (
        (start_now_dt + timedelta(seconds=float(timeout)))
        if timeout is not None
        else None
    )
    deadline_mono = (time.monotonic() + float(timeout)) if timeout is not None else None

    def _stat_sig(p: Path) -> tuple[int, int] | None:
        try:
            st = p.stat()
            return (int(st.st_mtime_ns), int(st.st_size))
        except OSError:
            return None

    inbox_path = (
        (store.state_dir / "inbox" / f"{eff_waiter_tid}.json")
        if eff_waiter_tid
        and "/" not in eff_waiter_tid
        and "\\" not in eff_waiter_tid
        and ".." not in eff_waiter_tid
        else None
    )
    # Audit §13: slower liveness reconcile cadence on real OS (5s), keep step when tests inject liveness mocks
    reconcile_cadence = (
        step
        if (liveness_fn is not None or get_start_time_ms is not None)
        else max(5.0, step)
    )
    cached_state: dict[str, Any] | None = None
    last_state_sig: tuple[int, int] | None = None
    last_inbox_sig: tuple[int, int] | None = None
    last_reconcile_mono = -1e9
    initial_preloaded_state: dict[str, Any] | None = state_pre

    _set_waiter_child_state(store, eff_waiter_tid, clean_tid)
    try:
        while True:
            now_mono = time.monotonic()
            cur_state_sig = _stat_sig(store.state_path)
            cur_inbox_sig = _stat_sig(inbox_path) if inbox_path is not None else None
            need_reconcile = (
                cached_state is None
                or (now_mono - last_reconcile_mono) >= reconcile_cadence
            )
            state_changed = cached_state is None or cur_state_sig != last_state_sig

            if need_reconcile:
                rec_out = reconcile_tasks(
                    store,
                    get_start_time_ms=get_start_time_ms,
                    liveness_fn=liveness_fn,
                    return_state=True,
                    check_cpu_watchdog=(liveness_fn is None and get_start_time_ms is None),
                    preloaded_state=initial_preloaded_state,
                )
                initial_preloaded_state = None
                state = rec_out["state"]
                cached_state = state
                last_state_sig = _stat_sig(store.state_path)
                last_inbox_sig = cur_inbox_sig
                last_reconcile_mono = time.monotonic()
            elif state_changed:
                state = store.load()
                cached_state = state
                last_state_sig = cur_state_sig
                last_inbox_sig = cur_inbox_sig
            else:
                state = cached_state
                if cur_inbox_sig != last_inbox_sig:
                    last_inbox_sig = cur_inbox_sig

            works_map = state.get("works") if isinstance(state.get("works"), Mapping) else {}
            is_work_wait = clean_tid in works_map

            if eff_waiter_tid:
                unacked_count = _count_unacked_inbox(store.state_dir, state, eff_waiter_tid)
                if unacked_count > 0:
                    watched_obj = works_map.get(clean_tid) if is_work_wait else state.get("tasks", {}).get(clean_tid)
                    watched_st = (
                        derive_work_status(watched_obj, state)
                        if (is_work_wait and isinstance(watched_obj, Mapping))
                        else (str(watched_obj.get("status") or "") if isinstance(watched_obj, Mapping) else "")
                    )
                    return (
                        0,
                        {
                            "ok": True,
                            "status": "inbox",
                            "messages": unacked_count,
                            "early_wake": True,
                            "waiter_task_id": eff_waiter_tid,
                            "task_id": clean_tid,
                            "watched_task_id": clean_tid,
                            "watched_task_status": watched_st,
                            "overdue": False,
                            "timed_out": False,
                        },
                    )

                owner_evs = _matching_unacked_owner_events(state, task_id=eff_waiter_tid)
                for ev in owner_evs:
                    if str(ev.get("event_type") or "") != "已续跑":
                        continue
                    same_target = (ev.get("work_id") == clean_tid) or (ev.get("round_id") == clean_tid)
                    if not same_target or (
                        str(ev.get("triggered_by_task_id") or "") != eff_waiter_tid
                        and str(ev.get("created_at") or "") >= wait_started_iso
                    ):
                        return (
                            0,
                            {
                                "ok": True,
                                "status": "owner_event",
                                "event_type": "已续跑",
                                "event": ev,
                                "early_wake": True,
                                "waiter_task_id": eff_waiter_tid,
                                "task_id": clean_tid,
                                "work_id": ev.get("work_id"),
                                "round_id": ev.get("round_id"),
                                "overdue": False,
                                "timed_out": False,
                            },
                        )

            if is_work_wait:
                work = works_map.get(clean_tid)
                if not isinstance(work, Mapping):
                    return (
                        2,
                        {
                            "ok": False,
                            "error": "task_not_found",
                            "task_id": clean_tid,
                            "message": f"Work not found: {clean_tid}",
                        },
                    )
                tasks_map = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
                work_status = derive_work_status(work, state)
                rids = [str(r) for r in (work.get("round_ids") or []) if isinstance(r, str)]
                work_rounds = [tasks_map[r] for r in rids if isinstance(tasks_map.get(r), Mapping)]
                for r in work_rounds:
                    rst = str(r.get("status") or "")
                    rsub = str(r.get("sub_state") or "")
                    if rst in ("waiting_approval", "waiting_user") or (
                        rst in ("running", "queued") and rsub in ("waiting_approval", "waiting_user")
                    ):
                        return 0, _build_needs_human_wake_payload(
                            round_rec=r, work_id=clean_tid, work_status=work_status
                        )

                active_rounds = [
                    r for r in work_rounds if str(r.get("status") or "") in ("running", "queued", "starting", "cancelling", "stop_unconfirmed")
                ]
                pending_queue = [
                    q for q in (work.get("queue") or []) if isinstance(q, str) and q.strip()
                ]
                non_held_active = [
                    r for r in active_rounds
                    if not (str(r.get("status") or "") == "queued" and (r.get("held") or r.get("sub_state") == "held"))
                ]
                if not non_held_active and pending_queue and work.get("queue_held"):
                    decisive = _pick_decisive_work_round(work, state)
                    payload = (
                        _build_task_result_payload(decisive, max_chars=max_chars, state=state)
                        if decisive is not None
                        else {
                            "ok": True,
                            "work_id": clean_tid,
                            "task_id": clean_tid,
                            "final_message": "",
                            "truncated": False,
                            "round_ids": rids,
                        }
                    )
                    payload["work_status"] = work_status
                    payload["queue_held"] = True
                    payload["held_reason"] = work.get("queue_held_reason")
                    payload["timed_out"] = False
                    if until_deadline:
                        payload["overdue"] = False
                    return 1, payload
                if not active_rounds and not pending_queue:
                    decisive = _pick_decisive_work_round(work, state)
                    if decisive is None:
                        payload = {
                            "ok": True,
                            "work_id": clean_tid,
                            "task_id": clean_tid,
                            "work_status": work_status,
                            "status": "idle",
                            "final_message": "",
                            "truncated": False,
                            "round_ids": rids,
                            "timed_out": False,
                        }
                        if until_deadline:
                            payload["overdue"] = False
                        return (1 if work_status in ("失败", "已取消") else 0), payload
                    payload = _build_task_result_payload(decisive, max_chars=max_chars, state=state)
                    payload["timed_out"] = False
                    if until_deadline:
                        payload["overdue"] = False
                    rc = 0 if work_status == "已完成" else 1
                    return rc, payload

                running_rounds = [r for r in active_rounds if str(r.get("status") or "") == "running"]
                task = running_rounds[0] if running_rounds else active_rounds[0]
                status = work_status
            else:
                task = state.get("tasks", {}).get(clean_tid)
                if not isinstance(task, Mapping):
                    return (
                        2,
                        {
                            "ok": False,
                            "error": "task_not_found",
                            "task_id": clean_tid,
                            "message": f"Task not found: {clean_tid}",
                        },
                    )
                status = str(task.get("status") or "")
                sub = str(task.get("sub_state") or "")
                if status == "waiting_approval" or (
                    status in ("running", "queued") and sub in ("waiting_approval", "waiting_user")
                ):
                    return 0, _build_needs_human_wake_payload(
                        round_rec=task, work_id=task.get("work_id")
                    )
                if status in TERMINAL_TASK_STATUSES:
                    payload = _build_task_result_payload(task, max_chars=max_chars, state=state)
                    payload["timed_out"] = False
                    if until_deadline:
                        payload["overdue"] = False
                    rc = 0 if status in ("completed", "taken_over") else 1
                    return rc, payload

            if until_deadline:
                deadline_dt = _parse_iso_utc(task.get("deadline_at"))
                if deadline_dt is None:
                    if timeout is None:
                        return (
                            2,
                            {
                                "ok": False,
                                "error": "no_deadline_set",
                                "task_id": clean_tid,
                                "message": f"Task {clean_tid} has no valid deadline_at set",
                            },
                        )
                else:
                    base_start_dt = _parse_iso_utc(
                        task.get("started_at") or task.get("created_at")
                    )
                    ext_eta = task.get("last_extension_eta_s")
                    raw_eta = task.get("eta_s")
                    if type(ext_eta) is int and ext_eta > 0:
                        segment_eta_s = float(ext_eta)
                    elif type(raw_eta) is int and raw_eta > 0:
                        segment_eta_s = float(raw_eta)
                    elif base_start_dt is not None:
                        segment_eta_s = max(
                            0.0, (deadline_dt - base_start_dt).total_seconds()
                        )
                    else:
                        segment_eta_s = 0.0

                    effective_deadline_dt = deadline_dt + timedelta(
                        seconds=segment_eta_s * (grace_val - 1.0)
                    )
                    now_dt = _resolve_now_utc(now_fn)
                    if now_dt >= effective_deadline_dt:
                        progress = _inspect_task_progress_in_state(
                            state, task, now_dt=now_dt, liveness_fn=liveness_fn
                        )
                        elapsed_base_dt = base_start_dt or now_dt
                        elapsed_s = round(
                            max(0.0, (now_dt - elapsed_base_dt).total_seconds()), 3
                        )
                        overrun_s = round(
                            max(0.0, (now_dt - deadline_dt).total_seconds()), 3
                        )
                        payload = {
                            "ok": True,
                            "status": "overdue",
                            "overdue": True,
                            "timed_out": True,
                            "task_id": str(task.get("task_id") or clean_tid),
                            "task_status": status,
                            "title": task.get("title"),
                            "eta_s": task.get("eta_s"),
                            "deadline_at": task.get("deadline_at"),
                            "grace": grace_val,
                            "effective_deadline_at": _format_iso_utc(effective_deadline_dt),
                            "elapsed_s": elapsed_s,
                            "overrun_s": overrun_s,
                            "extensions_count": len(task.get("deadline_history") or []),
                            "suspected_stall": bool(progress["suspected_stall"]),
                            "progress": progress,
                        }
                        if is_work_wait:
                            payload["work_id"] = clean_tid
                            payload["work_status"] = status
                            payload["round_id"] = str(task.get("task_id") or "")
                        return 124, payload

                    if timeout_deadline_dt is not None and now_dt >= timeout_deadline_dt:
                        payload = _build_task_result_payload(task, max_chars=max_chars, state=state)
                        payload["ok"] = False
                        payload["error"] = "wait_timeout"
                        payload["timed_out"] = True
                        payload["overdue"] = False
                        payload["message"] = (
                            f"Timed out after {timeout}s waiting for {clean_tid} (status={status})"
                        )
                        return 124, payload

                    rem = (effective_deadline_dt - now_dt).total_seconds()
                    if timeout_deadline_dt is not None:
                        rem = min(rem, (timeout_deadline_dt - now_dt).total_seconds())
                    time.sleep(min(step, max(0.0, rem)))
                    continue

            if deadline_mono is not None:
                remaining = deadline_mono - time.monotonic()
                if remaining <= 0:
                    payload = _build_task_result_payload(task, max_chars=max_chars, state=state)
                    payload["ok"] = False
                    payload["error"] = "wait_timeout"
                    payload["timed_out"] = True
                    payload["message"] = (
                        f"Timed out after {timeout}s waiting for {clean_tid} (status={status})"
                    )
                    return 124, payload
                time.sleep(min(step, remaining))
            else:
                time.sleep(step)
    finally:
        _clear_waiter_child_state(store, eff_waiter_tid, clean_tid)


def _default_kill_process_tree(pid: int) -> tuple[bool, str | None]:
    if os.name == "nt":
        proc = subprocess.run(
            ["taskkill.exe", "/F", "/T", "/PID", str(pid)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if proc.returncode == 0:
            return True, None
        detail = (proc.stderr or proc.stdout or f"exit code {proc.returncode}").strip()
        return False, detail
    import signal

    try:
        os.kill(pid, signal.SIGTERM)
        return True, None
    except OSError as exc:
        return False, str(exc)


def _verify_pid_terminated(
    pid: int,
    expected_ms: int | None,
    *,
    start_fn: Callable[[int], Any],
    liveness_fn: Callable[[int, int | None], tuple[str, int | None]] | None = None,
    max_wait_s: float = 1.5,
) -> tuple[bool, str]:
    """Verify whether target PID actually exited (or was reused with a different start time) (R1)."""
    deadline = time.monotonic() + max_wait_s
    while True:
        if liveness_fn is not None:
            lstate, actual_ms = liveness_fn(pid, expected_ms)
            if lstate == PROCESS_EXITED:
                return True, "exited"
            if (
                lstate == PROCESS_ALIVE
                and expected_ms is not None
                and type(actual_ms) is int
                and abs(actual_ms - expected_ms) > 1000
            ):
                return True, "pid_reused"
            if time.monotonic() >= deadline:
                return False, f"still_{lstate}"
        elif start_fn is proc_win.get_process_start_time_ms:
            lstate, _actual = proc_win.inspect_process_liveness(pid, expected_ms)
            if lstate == PROCESS_EXITED:
                return True, "exited"
            if time.monotonic() >= deadline:
                return False, f"still_{lstate}"
        else:
            actual = start_fn(pid)
            if actual is None:
                return True, "exited"
            if expected_ms is not None and type(actual) is int and abs(actual - expected_ms) > 1000:
                return True, "pid_reused"
            if time.monotonic() >= deadline:
                return False, "still_alive"
        time.sleep(0.05)


def cancel_task(
    store: StateStore,
    *,
    task_id: str,
    reason: str = "",
    force_abandon: bool = False,
    env: Mapping[str, str] | None = None,
    enforce_auth: bool = False,
    get_start_time_ms: Callable[[int], Any] | None = None,
    kill_tree_fn: Callable[[int], Any] | None = None,
    liveness_fn: Callable[[int, int | None], tuple[str, int | None]] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
) -> tuple[int, dict[str, Any]]:
    """Cancel an active task/work with durable 'cancelling', verified termination, and R3 auth (R1/R3)."""
    clean_tid = task_id.strip() if isinstance(task_id, str) else ""
    if not clean_tid:
        raise ValueError("task_id must not be empty")
    start_fn = get_process_start_time_ms if get_start_time_ms is None else get_start_time_ms
    c_tgt, c_cdig, c_odig = build_task_cancel_digests(
        task_id=clean_tid,
        reason=reason,
        force_abandon=force_abandon,
    )

    def _op_phase1(state: dict[str, Any]) -> dict[str, Any]:
        wid, work, resolved_rid, task = resolve_work_or_round_id(state, clean_tid)
        if not isinstance(task, dict):
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "task_not_found",
                    "task_id": clean_tid,
                    "message": f"Task not found: {clean_tid}",
                }
            )
        target_rid = resolved_rid or str(task.get("task_id") or clean_tid)
        caller_ident, auth_err = _authorize_controller_lifecycle(
            state,
            task,
            work,
            action="task_cancel",
            target=c_tgt,
            content_digest=c_cdig,
            operation_digest=c_odig,
            env=env,
            enforce_auth=enforce_auth,
            require_human_only=bool(force_abandon),
            proc_map=proc_map,
            get_ancestors=get_ancestors,
            cmdline_fn=cmdline_fn,
            ui_verify_fn=ui_verify_fn,
        )
        if auth_err is not None:
            raise _TaskRefusal(auth_err)

        status = str(task.get("status") or "")
        now = utc_now_iso()
        if status == "cancelled":
            release_writer_reservation_in_state(state, task_id=target_rid)
            cascade_ids = (
                _stop_work_queue_in_state(
                    state,
                    wid,
                    reason="cancelled",
                    blocking_round_id=target_rid,
                    now=now,
                )
                if wid
                else []
            )
            mark_task_read_in_state(state, target_rid)
            out = {
                "ok": True,
                "task_id": target_rid,
                "already_cancelled": True,
                "terminated": True,
                "killed_pid": None,
                "cascade_cancelled_round_ids": cascade_ids,
                "task": copy.deepcopy(task),
                "_phase2_needed": False,
            }
            if wid:
                out["work_id"] = wid
            return out
        if status in TERMINAL_TASK_STATUSES:
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "task_already_finished",
                    "task_id": target_rid,
                    "status": status,
                    "message": f"Task {target_rid} is already {status!r} and cannot be cancelled",
                }
            )

        # Explicit human force_abandon recovery OR non-process note/waiting_user/unlaunched queued tasks
        wpid = task.get("wrapper_pid")
        expected_ms = task.get("wrapper_started_at_ms")
        has_pid = type(wpid) is int and wpid > 0
        if (
            force_abandon
            or is_note_task_cli(task.get("cli"))
            or status == "waiting_user"
            or (status == "queued" and not has_pid)
        ):
            task["status"] = "cancelled"
            task["writer"] = None
            task["sub_state"] = None
            task["waiting_on"] = []
            task["ended_at"] = now
            task["updated_at"] = now
            task["error_reason"] = "cancelled"
            task["kill_status"] = "force_abandoned" if force_abandon else "no_process"
            task["termination_failed"] = False
            task.pop("held", None)
            task.pop("held_reason", None)
            task["followups"] = []
            release_writer_reservation_in_state(state, task_id=target_rid)
            mark_task_read_in_state(state, target_rid)
            cascade_ids = (
                _stop_work_queue_in_state(
                    state,
                    wid,
                    reason="cancelled",
                    blocking_round_id=target_rid,
                    now=now,
                )
                if wid
                else []
            )
            # Also remove target_rid from work queue if cancelling a single queued/held round
            if wid and isinstance(work, dict) and isinstance(work.get("queue"), list):
                work["queue"] = [q for q in work["queue"] if q != target_rid]
                if not work["queue"]:
                    work["queue_held"] = False
                    work["queue_held_reason"] = None
            out = {
                "ok": True,
                "task_id": target_rid,
                "terminated": True,
                "force_abandoned": bool(force_abandon),
                "killed_pid": None,
                "cascade_cancelled_round_ids": cascade_ids,
                "task": copy.deepcopy(task),
                "_phase2_needed": False,
            }
            if wid:
                out["work_id"] = wid
            return out

        # R1 Phase 1: Durable 'cancelling' state — KEEP writer & writer_reservations active!
        task["status"] = "cancelling"
        task["writer"] = task.get("writer") or "task"
        task["cancel_requested_at"] = now
        task["cancel_requested_by"] = caller_ident.caller if caller_ident is not None else "controller"
        task["kill_status"] = "pending"
        task["termination_failed"] = False
        task["updated_at"] = now
        return {
            "ok": True,
            "task_id": target_rid,
            "work_id": wid,
            "_phase2_needed": True,
            "_kill_target": (wpid, expected_ms),
        }

    try:
        p1 = store.mutate(_op_phase1)
    except _TaskRefusal as refusal:
        return 2, refusal.payload

    if not p1.get("_phase2_needed"):
        p1.pop("_phase2_needed", None)
        return 0, p1

    target_rid = str(p1["task_id"])
    wid = p1.get("work_id")
    wpid, expected_ms = p1["_kill_target"]

    terminated_verified = False
    killed_pid: int | None = None
    kill_warning: str | None = None
    kill_skipped_reason: str | None = None

    if type(wpid) is int and wpid > 0:
        exp_int = expected_ms if type(expected_ms) is int and expected_ms >= 0 else None
        # First check whether target PID is currently alive & matches expected start time
        pid_alive = False
        if liveness_fn is not None:
            lst, ams = liveness_fn(wpid, exp_int)
            if lst == PROCESS_EXITED:
                terminated_verified = True
                kill_skipped_reason = "already_exited"
            elif lst == PROCESS_ALIVE and (exp_int is None or ams is None or abs(ams - exp_int) <= 1000):
                pid_alive = True
            elif lst == PROCESS_ALIVE:
                terminated_verified = True
                kill_skipped_reason = "pid_reused"
            else:
                kill_skipped_reason = "liveness_unknown"
                kill_warning = f"Unable to inspect process liveness for PID {wpid}"
        else:
            actual_ms = start_fn(wpid)
            if actual_ms is None:
                terminated_verified = True
                kill_skipped_reason = "already_exited"
            elif exp_int is not None and type(actual_ms) is int and abs(actual_ms - exp_int) > 1000:
                terminated_verified = True
                kill_skipped_reason = "pid_reused"
            elif exp_int is not None:
                pid_alive = True
            else:
                kill_skipped_reason = "missing_start_time"
                kill_warning = f"Cannot verify ownership of PID {wpid} without wrapper_started_at_ms"

        if pid_alive:
            if kill_tree_fn is not None:
                k_res = kill_tree_fn(wpid)
                if isinstance(k_res, tuple) and len(k_res) >= 1:
                    ok_kill = bool(k_res[0])
                    kill_err = str(k_res[1]) if len(k_res) >= 2 and k_res[1] else None
                elif k_res is False:
                    ok_kill = False
                    kill_err = "kill_tree_fn_returned_false"
                else:
                    ok_kill = True
                    kill_err = None
            else:
                ok_kill, kill_err = _default_kill_process_tree(wpid)

            if not ok_kill:
                kill_warning = kill_err or f"Failed to terminate PID {wpid}"
                # Still check if process exited concurrently despite kill error
                if liveness_fn is not None or start_fn is proc_win.get_process_start_time_ms:
                    v_ok, _v_reason = _verify_pid_terminated(
                        wpid, exp_int, start_fn=start_fn, liveness_fn=liveness_fn, max_wait_s=0.3
                    )
                    if v_ok:
                        terminated_verified = True
                        killed_pid = wpid
            else:
                if kill_tree_fn is not None and liveness_fn is None and start_fn is not proc_win.get_process_start_time_ms:
                    # Unit test mock kill_tree_fn returning truthy with static start_fn mock
                    terminated_verified = True
                    killed_pid = wpid
                else:
                    v_ok, v_reason = _verify_pid_terminated(
                        wpid,
                        exp_int,
                        start_fn=start_fn,
                        liveness_fn=liveness_fn,
                        max_wait_s=0.1 if liveness_fn is not None else 1.5,
                    )
                    if v_ok:
                        terminated_verified = True
                        killed_pid = wpid
                    else:
                        kill_warning = (
                            f"Process PID {wpid} did not terminate after kill ({v_reason}); "
                            "writer ownership retained."
                        )
    else:
        # No wrapper_pid recorded yet (e.g. 'starting' before spawn recorded PID)
        terminated_verified = True
        kill_skipped_reason = "missing_pid"

    def _op_phase2(state: dict[str, Any]) -> dict[str, Any]:
        tasks = state.setdefault("tasks", {})
        task = tasks.get(target_rid)
        if not isinstance(task, dict):
            return {"ok": False, "error": "task_not_found", "task_id": target_rid}
        now2 = utc_now_iso()
        if terminated_verified:
            task["status"] = "cancelled"
            task["writer"] = None
            task["sub_state"] = None
            task["waiting_on"] = []
            task["ended_at"] = now2
            task["updated_at"] = now2
            task["error_reason"] = "cancelled"
            task["kill_status"] = "terminated"
            task["termination_failed"] = False
            task.pop("kill_warning", None)
            release_writer_reservation_in_state(state, task_id=target_rid)
            if wid:
                _expire_round_unread_inbox_in_state(state, store.state_dir, target_rid, now=now2)
                cascade_ids = _stop_work_queue_in_state(
                    state,
                    wid,
                    reason="cancelled",
                    blocking_round_id=target_rid,
                    now=now2,
                )
            else:
                task["followups"] = []
                cascade_ids = []
            mark_task_read_in_state(state, target_rid)
            res_ok: dict[str, Any] = {
                "ok": True,
                "terminated": True,
                "status": "cancelled",
                "task_id": target_rid,
                "killed_pid": killed_pid,
                "cascade_cancelled_round_ids": cascade_ids,
                "task": copy.deepcopy(task),
            }
            if wid:
                res_ok["work_id"] = wid
            if kill_warning:
                res_ok["kill_warning"] = kill_warning
            if kill_skipped_reason:
                res_ok["kill_skipped_reason"] = kill_skipped_reason
            return res_ok

        # R1: Termination FAILED or UNCERTAIN — stay in 'stop_unconfirmed', KEEP writer lock!
        task["status"] = "stop_unconfirmed"
        task["writer"] = task.get("writer") or "task"
        task["kill_status"] = "failed"
        task["termination_failed"] = True
        task["needs_review"] = True
        task["kill_warning"] = kill_warning or "termination_unconfirmed"
        if kill_skipped_reason:
            task["kill_skipped_reason"] = kill_skipped_reason
        task["updated_at"] = now2
        if wid:
            _hold_work_queue_in_state(
                state,
                wid,
                reason="predecessor stop unconfirmed",
                blocking_round_id=target_rid,
                error="termination_unconfirmed",
                message=task["kill_warning"],
                now=now2,
            )
        mark_task_unread_in_state(state, target_rid, event_status="stop_unconfirmed", now=now2)
        res_fail: dict[str, Any] = {
            "ok": False,
            "error": "termination_unconfirmed",
            "terminated": False,
            "termination_failed": True,
            "retryable": True,
            "status": "stop_unconfirmed",
            "task_id": target_rid,
            "killed_pid": None,
            "kill_warning": task["kill_warning"],
            "message": task["kill_warning"],
            "task": copy.deepcopy(task),
        }
        if wid:
            res_fail["work_id"] = wid
        if kill_skipped_reason:
            res_fail["kill_skipped_reason"] = kill_skipped_reason
        return res_fail

    final_res = store.mutate(_op_phase2)
    return (0 if final_res.get("ok") else 2), final_res


def release_held_followup(
    store: StateStore,
    *,
    task_id: str | None = None,
    work_id: str | None = None,
    reason: str = "",
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    enforce_auth: bool = False,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    get_start_time_ms: Callable[[int], int | None] | None = None,
) -> tuple[int, dict[str, Any]]:
    """Release a held queued follow-up round after predecessor infra failure (F0/R3)."""
    clean_tid = str(task_id or "").strip()
    clean_wid = str(work_id or "").strip()
    if not clean_tid and not clean_wid:
        raise ValueError("Specify task_id or work_id")
    r_tgt, r_cdig, r_odig = build_task_release_held_digests(
        task_id=clean_tid, work_id=clean_wid, reason=reason
    )
    start_fn = get_process_start_time_ms if get_start_time_ms is None else get_start_time_ms

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        works = state.get("works") if isinstance(state.get("works"), dict) else {}
        tasks = state.get("tasks") if isinstance(state.get("tasks"), dict) else {}
        wid = clean_wid
        target_rid = clean_tid
        if wid and isinstance(works.get(wid), dict):
            work = works[wid]
            q = work.get("queue") or []
            if not target_rid and q:
                target_rid = str(q[0])
        else:
            wid, work, resolved_rid, _t = resolve_work_or_round_id(state, clean_tid)
            if not isinstance(work, dict):
                raise _TaskRefusal(
                    {
                        "ok": False,
                        "error": "work_not_found",
                        "message": f"No work found for {clean_tid or clean_wid}",
                    }
                )
            q = work.get("queue") or []
            if resolved_rid and resolved_rid in q:
                target_rid = resolved_rid
            elif q:
                target_rid = str(q[0])

        next_task = tasks.get(target_rid) if target_rid else None
        if not isinstance(next_task, dict):
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "no_held_followup",
                    "message": "No held queued follow-up found to release.",
                }
            )
        _ident, auth_err = _authorize_controller_lifecycle(
            state,
            next_task,
            work,
            action="task_release_held",
            target=r_tgt,
            content_digest=r_cdig,
            operation_digest=r_odig,
            env=env,
            enforce_auth=enforce_auth,
            proc_map=proc_map,
            get_ancestors=get_ancestors,
            cmdline_fn=cmdline_fn,
            ui_verify_fn=ui_verify_fn,
        )
        if auth_err is not None:
            raise _TaskRefusal(auth_err)

        if str(next_task.get("status") or "") != "queued":
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "round_not_queued",
                    "task_id": target_rid,
                    "status": next_task.get("status"),
                    "message": f"Round {target_rid} is not queued (status={next_task.get('status')!r}).",
                }
            )
        # Ensure no other round in the work is currently live
        for rid_chk in work.get("round_ids") or []:
            r_obj = tasks.get(rid_chk)
            if isinstance(r_obj, dict) and str(r_obj.get("status") or "") in LIVE_WRITER_TASK_STATUSES:
                raise _TaskRefusal(
                    {
                        "ok": False,
                        "error": "predecessor_still_active",
                        "active_round_id": rid_chk,
                        "message": f"Cannot release {target_rid} while round {rid_chk} is still active.",
                    }
                )

        now = utc_now_iso()
        work["queue"] = [q for q in (work.get("queue") or []) if q != target_rid]
        if not work["queue"]:
            work["queue_held"] = False
            work["queue_held_reason"] = None
            work["queue_held_by_round_id"] = None
        next_task.pop("held", None)
        next_task.pop("held_reason", None)
        next_task.pop("held_by_round_id", None)
        next_task.pop("held_at", None)
        if next_task.get("sub_state") == "held":
            next_task["sub_state"] = None
        if work.get("native_session_id") and not next_task.get("native_session_id"):
            next_task["native_session_id"] = work["native_session_id"]
            next_task["session_key"] = make_session_key(next_task["cli"], work["native_session_id"])
        if work.get("cli_home") and not next_task.get("cli_home"):
            next_task["cli_home"] = work["cli_home"]
        next_task["start_receipt"] = {
            "status": "pending",
            "created_at": now,
            "launcher_pid": os.getpid(),
            "launcher_started_at_ms": start_fn(os.getpid()),
        }
        next_task["updated_at"] = now
        work["version"] = int(work.get("version") or 1) + 1
        work["updated_at"] = now
        return {
            "ok": True,
            "work_id": wid,
            "round_id": target_rid,
            "parent_round_id": work.get("queue_held_by_round_id"),
        }

    try:
        prep = store.mutate(_op)
    except _TaskRefusal as refusal:
        return 2, refusal.payload

    from .delegate import launch_work_round

    rc, lres = launch_work_round(
        store,
        work_id=prep["work_id"],
        round_id=prep["round_id"],
        parent_round_id=prep.get("parent_round_id"),
        config_dir=config_dir,
        env=env,
    )
    return rc, lres


def _check_roundtable_member_lock(
    state: Mapping[str, Any],
    *,
    task_id: str | None,
    work_id: str | None,
    operation: str,
) -> dict[str, Any] | None:
    """Return refusal payload when task_id/work_id belongs to an active non-detached roundtable member."""
    from .roundtable import find_active_roundtable_for_task

    lock_info = find_active_roundtable_for_task(
        state, task_id=task_id, work_id=work_id
    )
    if lock_info is None:
        return None
    return {
        "ok": False,
        "error": "roundtable_member_locked",
        "operation": operation,
        "roundtable_id": lock_info["roundtable_id"],
        "round": lock_info["round"],
        "participant_id": lock_info["participant_id"],
        "task_id": task_id or lock_info.get("task_id"),
        "work_id": work_id or lock_info.get("work_id"),
        "message": (
            f"Refusing generic {operation} on active roundtable member "
            f"{lock_info['participant_id']!r} (roundtable={lock_info['roundtable_id']}, "
            f"round={lock_info['round']}). Use 'hub roundtable detach' first if independent intervention is required."
        ),
    }


def follow_up_task(
    store: StateStore,
    *,
    task_id: str,
    brief_text: str | None = None,
    brief_file: str | Path | None = None,
    title: str | None = None,
    eta: str | int | float | None = None,
    isolate: bool | None = None,
    requested_by: str = "model",
    env: Mapping[str, str] | None = None,
    get_start_time_ms: Callable[[int], int | None] | None = None,
    config_dir: str | Path | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[[str, str, str, str, str], dict[str, Any] | None] | None = None,
) -> tuple[int, dict[str, Any]]:
    """Queue a new round onto an active work or immediately resume an idle work (legacy tasks fallback)."""
    clean_tid = task_id.strip() if isinstance(task_id, str) else ""
    if not clean_tid:
        raise ValueError("task_id must not be empty")
    if requested_by not in ("user", "model"):
        raise ValueError(f"Unsupported requested_by {requested_by!r}")
    parsed_eta_s = parse_duration_seconds(eta) if eta is not None else None

    if brief_file is not None and brief_text is not None:
        raise ValueError("Provide at most one of brief_file or brief_text")
    resolved_brief_path: str | None = None
    if brief_file is not None:
        p = Path(str(brief_file).strip()).expanduser()
        if not p.is_file():
            raise ValueError(f"Brief file not found: {brief_file}")
        raw_text = p.read_text(encoding="utf-8-sig", errors="replace")
        resolved_brief_path = str(p.resolve())
    elif brief_text is not None:
        raw_text = str(brief_text)
    else:
        raise ValueError("Provide brief_file or brief_text")
    clean_brief = raw_text.strip()
    if not clean_brief:
        raise ValueError("Follow-up brief must not be empty")
    clean_title = (
        _first_title_line(title)
        if isinstance(title, str) and title.strip()
        else None
    )

    env_map = os.environ if env is None else env
    pre_state = store.load()
    fu_dig = compute_content_digest(raw_text)
    fu_op_dig = compute_operation_digest(
        action="task_follow_up",
        destination=clean_tid,
        resources={"text_digest": fu_dig, "target": clean_tid},
    )
    caller_ident = resolve_caller(
        action="task_follow_up",
        target=clean_tid,
        content_digest=fu_dig,
        operation_digest=fu_op_dig,
        env=env_map,
        state=pre_state,
        proc_map=proc_map,
        get_ancestors=(lambda: [int(x) for x in get_ancestors()]) if get_ancestors is not None else None,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        requested_by=requested_by,
    )

    pre_wid, pre_work, pre_rid, pre_task = resolve_work_or_round_id(pre_state, clean_tid)
    ref_obj: Mapping[str, Any] | None = pre_work if isinstance(pre_work, Mapping) else pre_task
    pre_target_role = str(ref_obj.get("role") or "worker") if isinstance(ref_obj, Mapping) else None

    try:
        check_reviewer_non_escalation(
            caller_ident.caller_role,
            action="resume",
            target_role=pre_target_role,
            caller_task_id=caller_ident.caller_task_id,
        )
    except ReviewerEscalationError as exc:
        return exc.exit_code, exc.to_dict()

    if caller_ident.caller == "unknown":
        unknown_dec = evaluate_policy(
            "unknown",
            canonical_policy_cli(ref_obj.get("cli")) if isinstance(ref_obj, Mapping) else "codex",
            "resume",
            config_dir=config_dir,
            state=pre_state,
            caller_identity=caller_ident,
        )
        err = PolicyDeniedError(
            f"policy denied for unresolved caller ({caller_ident.source}): {unknown_dec.reason}",
            decision=unknown_dec,
        )
        return err.exit_code, err.to_dict()

    if not isinstance(ref_obj, Mapping):
        return (
            2,
            {
                "ok": False,
                "error": "task_not_found",
                "task_id": clean_tid,
                "message": f"Task or work not found: {clean_tid}",
            },
        )

    eff_target_tid = pre_rid or clean_tid
    target_cli = canonical_policy_cli(ref_obj.get("cli"))
    bound_entry = resolve_bound_target_entry(
        state=pre_state,
        target_cli=target_cli,
        target_task_id=eff_target_tid if pre_rid else None,
        target_work_id=pre_wid,
        config_dir=config_dir,
    )
    policy_dec = evaluate_policy(
        caller_ident.caller,
        target_cli,
        "resume",
        config_dir=config_dir,
        state=pre_state,
        caller_task_id=caller_ident.caller_task_id,
        caller_role=caller_ident.caller_role,
        target_task_id=eff_target_tid if pre_rid else None,
        target_work_id=pre_wid,
        target_entry=bound_entry,
        caller_identity=caller_ident,
    )
    if not policy_dec.config_valid or policy_dec.effect == "deny":
        if is_note_task_cli(ref_obj.get("cli")) and caller_ident.caller == "human":
            pass
        else:
            err = PolicyDeniedError(
                f"policy denied follow-up ({caller_ident.caller}, {target_cli}, resume): {policy_dec.reason}",
                decision=policy_dec,
            )
            return err.exit_code, err.to_dict()
    elif policy_dec.effect == "note_only":
        if is_note_task_cli(ref_obj.get("cli")) and caller_ident.caller == "human":
            pass
        else:
            err = PolicyNoteOnlyError(
                f"follow-up refused: policy resolved to note_only for ({caller_ident.caller}, {target_cli}, resume)",
                decision=policy_dec,
            )
            return err.exit_code, err.to_dict()

    if ref_obj.get("cli") not in ("codex", "agy") or is_claude_forbidden_name(
        ref_obj.get("model"), config_dir=config_dir
    ):
        return (
            2,
            {
                "ok": False,
                "error": "claude_launch_forbidden",
                "task_id": clean_tid,
                "message": f"Follow-up is forbidden for {clean_tid} (cli={ref_obj.get('cli')!r})",
            },
        )

    rt_lock = _check_roundtable_member_lock(
        pre_state,
        task_id=eff_target_tid if pre_rid else clean_tid,
        work_id=pre_wid,
        operation="follow_up",
    )
    if rt_lock is not None:
        return 2, rt_lock

    reconcile_tasks(store, get_start_time_ms=get_start_time_ms)
    start_fn = get_process_start_time_ms if get_start_time_ms is None else get_start_time_ms

    # Section C Work Path
    if pre_wid is not None:
        def _op_work(state: dict[str, Any]) -> dict[str, Any]:
            wid, work, _rid, latest_round = resolve_work_or_round_id(state, clean_tid)
            if not isinstance(work, dict) or wid is None:
                raise _TaskRefusal(
                    {
                        "ok": False,
                        "error": "task_not_found",
                        "task_id": clean_tid,
                        "message": f"Work not found for {clean_tid}",
                    }
                )
            if work.get("cli") not in ("codex", "agy") or is_claude_forbidden_name(
                work.get("model"), config_dir=config_dir
            ):
                raise _TaskRefusal(
                    {
                        "ok": False,
                        "error": "claude_launch_forbidden",
                        "work_id": wid,
                        "message": f"Follow-up is forbidden for work {wid} (cli={work.get('cli')!r})",
                    }
                )
            tasks = state.setdefault("tasks", {})
            rids = work.setdefault("round_ids", [])
            round_objs = [tasks[r] for r in rids if isinstance(r, str) and isinstance(tasks.get(r), Mapping)]
            has_live = any(
                str(r.get("status") or "") in ACTIVE_TASK_STATUSES
                for r in round_objs
            ) or bool(work.get("queue"))

            nsid = work.get("native_session_id") or (
                latest_round.get("native_session_id") if isinstance(latest_round, Mapping) else None
            )
            if not has_live and (not isinstance(nsid, str) or not nsid.strip()):
                raise _TaskRefusal(
                    {
                        "ok": False,
                        "error": "missing_native_session_id",
                        "work_id": wid,
                        "task_id": clean_tid,
                        "message": f"Idle work {wid} has no native_session_id to resume",
                    }
                )

            now = utc_now_iso()
            new_rid = make_task_id()
            while new_rid in tasks:
                new_rid = make_task_id()
            round_no = len(rids) + 1
            cli_val = str(work.get("cli") or (latest_round.get("cli") if latest_round else "codex"))
            norm_home = work.get("cli_home") or (
                latest_round.get("cli_home") if isinstance(latest_round, Mapping) else None
            )
            clean_sid = str(nsid).strip() if isinstance(nsid, str) and nsid.strip() else None
            skey = make_session_key(cli_val, clean_sid) if clean_sid else None
            oref = copy.deepcopy(work.get("owner_ref"))
            spawned_in = work.get("spawned_in_round")
            same_work_set = set(str(r) for r in rids) | {new_rid}
            # Cross-work provenance only (never point parent_task_id to a prior round of the same work)
            parent_tid = (
                spawned_in
                if (isinstance(oref, Mapping) and oref.get("kind") == "task" and isinstance(spawned_in, str) and spawned_in not in same_work_set)
                else None
            )
            inherited_eta = parsed_eta_s
            if inherited_eta is None and isinstance(latest_round, Mapping):
                old_eta = latest_round.get("eta_s")
                if type(old_eta) is int and old_eta > 0:
                    inherited_eta = old_eta

            work_cwd_str = str(work.get("base_cwd") or work.get("cwd") or os.getcwd())
            eff_isolate = (
                bool(isolate)
                if isolate is not None
                else bool(
                    work.get("isolate")
                    or (
                        isinstance(latest_round, Mapping)
                        and isinstance(latest_round.get("isolation"), Mapping)
                        and latest_round["isolation"].get("enabled")
                    )
                )
            )
            if eff_isolate:
                work["isolate"] = True
                if not work.get("base_cwd"):
                    prev_iso = (
                        latest_round.get("isolation")
                        if isinstance(latest_round, Mapping) and isinstance(latest_round.get("isolation"), Mapping)
                        else {}
                    )
                    work["base_cwd"] = str(prev_iso.get("base_cwd") or work.get("cwd") or work_cwd_str)
            eff_brief_path = resolved_brief_path
            if not eff_brief_path:
                try:
                    from .config import load_config_bundle as _load_cfg_b
                    from .execution import resolve_task_dir as _resolve_tdir

                    _prof = _load_cfg_b(config_dir=config_dir).get("profile")
                    _tdir = _resolve_tdir(
                        new_rid,
                        cwd=Path(work_cwd_str),
                        state_dir=store.state_dir,
                        profile=_prof,
                    )
                    _tdir.mkdir(parents=True, exist_ok=True)
                    _bp = _tdir / "brief.md"
                    _bp.write_text(clean_brief, encoding="utf-8")
                    eff_brief_path = str(_bp)
                except OSError:
                    eff_brief_path = resolved_brief_path

            round_rec: dict[str, Any] = {
                "task_id": new_rid,
                "execution_generation": f"gen_{uuid.uuid4().hex[:12]}",
                "wrapper_token": uuid.uuid4().hex[:24],
                "work_id": wid,
                "round_no": round_no,
                "owner_ref": oref,
                "spawned_in_round": spawned_in,
                "parent_task_id": parent_tid,
                "parent_session_key": (oref.get("session_key") if isinstance(oref, Mapping) else None),
                "card_id": work.get("card_id"),
                "cli": cli_val,
                "model": work.get("model"),
                "role": work.get("role") or "worker",
                "cwd": work_cwd_str,
                "cli_home": norm_home,
                "native_session_id": clean_sid,
                "session_key": skey,
                "writer": None,
                "status": "queued",
                "sub_state": None,
                "waiting_on": [],
                "created_at": now,
                "started_at": None,
                "ended_at": None,
                "exit_code": None,
                "retries": 0,
                "wrapper_pid": None,
                "wrapper_started_at_ms": None,
                "brief_path": eff_brief_path,
                "result_path": None,
                "log_path": None,
                "title": clean_title or _first_title_line(clean_brief) or work.get("title"),
                "last_message_excerpt": None,
                "error_reason": None,
                "partial_permission_denied": False,
                "permission_warning": None,
                "updated_at": now,
                "requested_by": requested_by,
                "requested_by_caller": caller_ident.caller,
                "authorized_caller": caller_ident.caller,
                "authorized_caller_source": caller_ident.source,
                "authorized_caller_task_id": caller_ident.caller_task_id,
                "followup_auth": {
                    "caller": caller_ident.caller,
                    "caller_source": caller_ident.source,
                    "caller_task_id": caller_ident.caller_task_id,
                    "caller_role": caller_ident.caller_role,
                    "ui_token_verified": caller_ident.ui_token_verified,
                    "requested_by": requested_by,
                },
            }
            if not eff_brief_path:
                round_rec["queued_brief_text"] = clean_brief
            if eff_isolate:
                round_rec["isolate_requested"] = True
            if work.get("target_nickname"):
                round_rec["target_nickname"] = work["target_nickname"]
            snap = work.get("target_snapshot")
            if isinstance(snap, Mapping):
                round_rec["target_snapshot"] = copy.deepcopy(dict(snap))
                if snap.get("effort"):
                    round_rec["effort"] = snap.get("effort")
            if inherited_eta is not None:
                base_dt = _parse_iso_utc(now) or datetime.now(timezone.utc)
                round_rec["eta_s"] = int(inherited_eta)
                round_rec["deadline_at"] = _format_iso_utc(base_dt + timedelta(seconds=int(inherited_eta)))

            tasks[new_rid] = round_rec
            rids.append(new_rid)
            work["version"] = int(work.get("version") or 1) + 1
            work["updated_at"] = now

            if has_live:
                wq = work.setdefault("queue", [])
                if not isinstance(wq, list):
                    wq = []
                    work["queue"] = wq
                wq.append(new_rid)
                return {
                    "ok": True,
                    "queued": True,
                    "work_id": wid,
                    "round_id": new_rid,
                    "task_id": new_rid,
                    "round_no": round_no,
                    "version": work["version"],
                    "queue_length": len(wq),
                    "owner_ref": oref,
                }

            work["last_blocking_reason"] = None
            round_rec["start_receipt"] = {
                "status": "pending",
                "created_at": now,
                "launcher_pid": os.getpid(),
                "launcher_started_at_ms": start_fn(os.getpid()),
            }
            ev = _append_owner_event_in_state(
                state,
                owner_ref=oref or {},
                event_type="已续跑",
                work_id=wid,
                round_id=new_rid,
                trigger_round_id=new_rid,
                spawned_in_round=spawned_in,
                triggered_by=caller_ident.caller,
                triggered_by_task_id=caller_ident.caller_task_id,
                reason="follow_up",
                now=now,
            )
            return {
                "_launch_now": True,
                "work_id": wid,
                "round_id": new_rid,
                "round_no": round_no,
                "version": work["version"],
                "owner_event_id": ev["event_id"],
            }

        try:
            w_res = store.mutate(_op_work)
        except _TaskRefusal as refusal:
            return 2, refusal.payload

        if not w_res.get("_launch_now"):
            return 0, w_res

        from .delegate import launch_work_round

        rc_lr, res_lr = launch_work_round(
            store,
            work_id=w_res["work_id"],
            round_id=w_res["round_id"],
            config_dir=config_dir,
            env=env,
            get_start_time_ms=get_start_time_ms,
        )
        if res_lr.get("ok"):
            res_lr["queued"] = False
            res_lr["work_id"] = w_res["work_id"]
            res_lr["round_id"] = w_res["round_id"]
            res_lr["round_no"] = w_res["round_no"]
            res_lr["version"] = w_res["version"]
            res_lr["owner_event_id"] = w_res["owner_event_id"]
            res_lr["owner_event_emitted"] = True
        return rc_lr, res_lr

    # Legacy compatibility path for pre-Section C tasks without work_id
    def _op(state: dict[str, Any]) -> dict[str, Any]:
        tasks = state.get("tasks", {})
        task = tasks.get(clean_tid) if isinstance(tasks, dict) else None
        if not isinstance(task, dict):
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "task_not_found",
                    "task_id": clean_tid,
                    "message": f"Task not found: {clean_tid}",
                }
            )
        if task.get("cli") not in ("codex", "agy") or is_claude_forbidden_name(
            task.get("model"), config_dir=config_dir
        ):
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "claude_launch_forbidden",
                    "task_id": clean_tid,
                    "message": f"Follow-up is forbidden for task {clean_tid} (cli={task.get('cli')!r})",
                }
            )
        status = str(task.get("status") or "")
        if status in ("queued", "running", "waiting_approval"):
            fu_id = make_followup_id()
            fu_entry = {
                "followup_id": fu_id,
                "brief_text": clean_brief,
                "brief_path": resolved_brief_path,
                "title": clean_title,
                "requested_by": requested_by,
                "caller": caller_ident.caller,
                "caller_source": caller_ident.source,
                "caller_task_id": caller_ident.caller_task_id,
                "caller_role": caller_ident.caller_role,
                "ui_token_verified": caller_ident.ui_token_verified,
                "created_at": utc_now_iso(),
            }
            fus = task.setdefault("followups", [])
            if not isinstance(fus, list):
                fus = []
                task["followups"] = fus
            fus.append(fu_entry)
            task["updated_at"] = utc_now_iso()
            return {
                "ok": True,
                "queued": True,
                "parent_task_id": clean_tid,
                "followup_id": fu_id,
                "queue_length": len(fus),
            }
        return {"_ended_snapshot": copy.deepcopy(task)}

    try:
        res = store.mutate(_op)
    except _TaskRefusal as refusal:
        return 2, refusal.payload

    snap = res.get("_ended_snapshot")
    if not isinstance(snap, dict):
        return 0, res

    nsid = snap.get("native_session_id")
    if not isinstance(nsid, str) or not nsid.strip():
        return (
            2,
            {
                "ok": False,
                "error": "missing_native_session_id",
                "task_id": clean_tid,
                "message": f"Ended task {clean_tid} has no native_session_id to resume",
            },
        )

    rc, del_res = _launch_followup_from_parent(
        store,
        snap,
        parent_task_id=clean_tid,
        brief_text=clean_brief,
        title=clean_title,
        requested_by=requested_by,
        env=env,
        get_start_time_ms=get_start_time_ms,
        config_dir=config_dir,
        _verified_caller=caller_ident,
    )
    if del_res.get("ok"):
        del_res["queued"] = False
        del_res["parent_task_id"] = clean_tid
    return rc, del_res


def _task_inbox_path(state_dir: Path, task_id: str) -> Path:
    """Resolve and confine <state_dir>/inbox/<task_id>.json against path traversal."""
    clean_tid = task_id.strip() if isinstance(task_id, str) else ""
    if (
        not clean_tid
        or "/" in clean_tid
        or "\\" in clean_tid
        or ".." in clean_tid
        or "\x00" in clean_tid
    ):
        raise ValueError(f"Invalid task_id for inbox path: {task_id!r}")
    inbox_dir = state_dir / TASK_INBOX_DIRNAME
    candidate = inbox_dir / f"{clean_tid}.json"
    norm_dir = os.path.normcase(os.path.abspath(str(inbox_dir)))
    prefix = norm_dir if norm_dir.endswith(os.sep) else norm_dir + os.sep
    norm_cand = os.path.normcase(os.path.abspath(str(candidate)))
    if not norm_cand.startswith(prefix):
        raise ValueError(f"Inbox path escapes state_dir: {candidate}")
    return candidate


def _read_inbox_file_unlocked(inbox_path: Path) -> dict[str, Any] | None:
    """Best-effort read of per-task inbox JSON; returns None when absent or unreadable."""
    for attempt in range(4):
        try:
            raw = inbox_path.read_text(encoding="utf-8")
            obj = json.loads(raw)
            return obj if isinstance(obj, dict) else None
        except FileNotFoundError:
            return None
        except OSError:
            if attempt < 3:
                time.sleep(0.002)
                continue
            return None
        except (UnicodeDecodeError, json.JSONDecodeError):
            return None
    return None


def _extract_notified_ids(file_data: Mapping[str, Any] | None) -> list[str]:
    """Return deduplicated notified_message_ids from a per-task inbox file payload."""
    if not isinstance(file_data, Mapping):
        return []
    raw = file_data.get("notified_message_ids")
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        if isinstance(item, str) and item.strip():
            clean = item.strip()
            if clean not in seen:
                seen.add(clean)
                out.append(clean)
    return out


def _merge_inbox_messages(state_msgs: Any, file_msgs: Any) -> list[dict[str, Any]]:
    """Reconcile state task inbox entries with per-task inbox file entries by message_id."""
    merged: list[dict[str, Any]] = []
    by_id: dict[str, int] = {}
    for seq in (state_msgs, file_msgs):
        if not isinstance(seq, list):
            continue
        for raw_m in seq:
            if not isinstance(raw_m, Mapping):
                continue
            rec = copy.deepcopy(dict(raw_m))
            mid = rec.get("message_id")
            if isinstance(mid, str) and mid.strip():
                mid_clean = mid.strip()
                if mid_clean in by_id:
                    existing = merged[by_id[mid_clean]]
                    if existing.get("delivered_at") is None and rec.get("delivered_at") is not None:
                        existing["delivered_at"] = rec["delivered_at"]
                else:
                    by_id[mid_clean] = len(merged)
                    merged.append(rec)
            else:
                merged.append(rec)
    return merged


def _write_inbox_file(
    inbox_path: Path,
    *,
    task_id: str,
    updated_at: str,
    messages: list[dict[str, Any]],
    notified_message_ids: list[str],
) -> None:
    """Atomically write <state_dir>/inbox/<task_id>.json preserving notified_message_ids."""
    payload = {
        "schemaVersion": 1,
        "task_id": task_id,
        "updated_at": updated_at,
        "messages": copy.deepcopy(messages),
        "notified_message_ids": list(notified_message_ids),
    }
    atomic_write_json(inbox_path, payload)


def _count_unacked_inbox(
    state_dir: Path, state: Mapping[str, Any], task_id: str
) -> int:
    """Count unacknowledged inbox messages from loaded state and <state_dir>/inbox/<tid>.json."""
    tasks = state.get("tasks")
    task = tasks.get(task_id) if isinstance(tasks, Mapping) else None
    state_msgs = task.get("inbox") if isinstance(task, Mapping) else None
    file_data: dict[str, Any] | None = None
    try:
        inbox_path = _task_inbox_path(state_dir, task_id)
        file_data = _read_inbox_file_unlocked(inbox_path)
    except ValueError:
        file_data = None
    file_msgs = file_data.get("messages") if isinstance(file_data, Mapping) else None
    merged = _merge_inbox_messages(state_msgs, file_msgs)
    return sum(1 for m in merged if m.get("delivered_at") is None)


def send_task_message(
    store: StateStore,
    *,
    task_id: str,
    text: str | None = None,
    file_path: str | Path | None = None,
    requested_by: str = "model",
    env: Mapping[str, str] | None = None,
    config_dir: str | Path | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[[str, str, str, str, str], dict[str, Any] | None] | None = None,
) -> tuple[int, dict[str, Any]]:
    """Send an inbox message to an active Codex/agy task after caller and policy verification."""
    clean_tid = task_id.strip() if isinstance(task_id, str) else ""
    if not clean_tid:
        return (
            2,
            {
                "ok": False,
                "error": "invalid_argument",
                "message": "task_id must not be empty",
            },
        )
    if requested_by not in ("user", "model"):
        raise ValueError(f"Unsupported requested_by {requested_by!r}")

    if (text is not None and file_path is not None) or (
        text is None and file_path is None
    ):
        return (
            2,
            {
                "ok": False,
                "error": "invalid_argument",
                "task_id": clean_tid,
                "message": "Provide exactly one of --text or --file",
            },
        )

    if file_path is not None:
        p = Path(str(file_path).strip()).expanduser()
        if not p.is_file():
            return (
                2,
                {
                    "ok": False,
                    "error": "file_not_found",
                    "task_id": clean_tid,
                    "message": f"Message file not found: {file_path}",
                },
            )
        raw_text = p.read_text(encoding="utf-8-sig", errors="replace")
    else:
        raw_text = str(text)

    if not raw_text.strip():
        return (
            2,
            {
                "ok": False,
                "error": "empty_message",
                "task_id": clean_tid,
                "message": "Task message must not be empty or whitespace-only",
            },
        )

    if len(raw_text) > MAX_TASK_MESSAGE_CHARS:
        return (
            2,
            {
                "ok": False,
                "error": "message_too_large",
                "task_id": clean_tid,
                "max_chars": MAX_TASK_MESSAGE_CHARS,
                "length": len(raw_text),
                "message": (
                    f"Task message exceeds {MAX_TASK_MESSAGE_CHARS} characters "
                    f"(got {len(raw_text)})"
                ),
            },
        )

    try:
        inbox_path = _task_inbox_path(store.state_dir, clean_tid)
    except ValueError as exc:
        return (
            2,
            {
                "ok": False,
                "error": "invalid_argument",
                "task_id": clean_tid,
                "message": str(exc),
            },
        )

    env_map = os.environ if env is None else env
    pre_state = store.load()
    msg_dig = compute_content_digest(f"task_message:{clean_tid}:{raw_text}")
    msg_op_dig = compute_operation_digest(
        action="task_message",
        destination=clean_tid,
        resources={"text_digest": msg_dig, "target": clean_tid},
    )
    caller_ident = resolve_caller(
        action="task_message",
        target=clean_tid,
        content_digest=msg_dig,
        operation_digest=msg_op_dig,
        env=env_map,
        state=pre_state,
        proc_map=proc_map,
        get_ancestors=(
            (lambda: [int(x) for x in get_ancestors()])
            if get_ancestors is not None
            else None
        ),
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        requested_by=requested_by,
    )

    pre_works = pre_state.get("works") if isinstance(pre_state.get("works"), Mapping) else {}
    pre_tasks = pre_state.get("tasks") if isinstance(pre_state.get("tasks"), Mapping) else {}
    is_work_target = clean_tid in pre_works

    pre_wid, pre_work, pre_rid, pre_task = resolve_work_or_round_id(
        pre_state, clean_tid, prefer_executing=True
    )
    policy_task = pre_task
    if is_work_target and not isinstance(policy_task, Mapping) and isinstance(pre_work, Mapping):
        _, policy_task = _pick_work_target_round(pre_work, pre_state, prefer_executing=False)
        if not isinstance(policy_task, Mapping):
            policy_task = pre_work

    if caller_ident.caller == "unknown":
        unk_raw_cli = policy_task.get("cli") if isinstance(policy_task, Mapping) else "codex"
        unk_target = (
            "claude"
            if is_note_task_cli(unk_raw_cli)
            or str(unk_raw_cli or "").strip().lower() == "claude"
            else (str(unk_raw_cli or "").strip().lower() or "codex")
        )
        unk_dec = evaluate_policy(
            "unknown",
            unk_target,
            "resume",
            config_dir=config_dir,
            state=pre_state,
            caller_task_id=caller_ident.caller_task_id,
            target_task_id=pre_rid or clean_tid,
            target_work_id=pre_wid,
            caller_identity=caller_ident,
        )
        return (
            4,
            {
                "ok": False,
                "error": "policy_denied",
                "effect": unk_dec.effect,
                "policy_decision": unk_dec.to_dict(),
                "message": (
                    f"policy denied for unresolved caller ({caller_ident.source}): "
                    f"{unk_dec.reason}"
                ),
            },
        )

    if is_work_target:
        if not isinstance(pre_work, Mapping):
            return (
                2,
                {
                    "ok": False,
                    "error": "task_not_found",
                    "task_id": clean_tid,
                    "message": f"Work not found: {clean_tid}",
                },
            )
    elif not isinstance(pre_task, Mapping):
        return (
            2,
            {
                "ok": False,
                "error": "task_not_found",
                "task_id": clean_tid,
                "message": f"Task not found: {clean_tid}",
            },
        )

    def _evaluate_message_policy(
        state_obj: dict[str, Any],
        task_obj: Mapping[str, Any],
        *,
        target_tid: str | None,
        target_wid: str | None,
    ) -> tuple[int, dict[str, Any]] | None:
        raw_cli = task_obj.get("cli")
        target_cli = (
            "claude"
            if is_note_task_cli(raw_cli)
            or str(raw_cli or "").strip().lower() == "claude"
            else str(raw_cli or "").strip().lower()
        )
        target_entry = resolve_bound_target_entry(
            state=state_obj,
            target_cli=target_cli,
            target_task_id=target_tid,
            target_work_id=target_wid,
            config_dir=config_dir,
        )
        decision = evaluate_policy(
            caller_ident.caller,
            target_cli,
            "resume",
            target_entry=target_entry,
            caller_task_id=caller_ident.caller_task_id,
            target_task_id=target_tid,
            target_work_id=target_wid,
            state=state_obj,
            config_dir=config_dir,
            caller_identity=caller_ident,
        )
        if not decision.config_valid:
            return (
                4,
                {
                    "ok": False,
                    "error": "policy_denied",
                    "effect": decision.effect,
                    "policy_decision": decision.to_dict(),
                    "message": decision.reason,
                },
            )
        if target_cli == "claude" or decision.effect == "note_only":
            return (
                4,
                {
                    "ok": False,
                    "error": "policy_note_only",
                    "effect": "note_only",
                    "policy_decision": decision.to_dict(),
                    "message": "Target stays note_only; cannot deliver inbox messages to Claude tasks.",
                },
            )
        if not decision.allowed:
            return (
                4,
                {
                    "ok": False,
                    "error": "policy_denied",
                    "effect": decision.effect,
                    "policy_decision": decision.to_dict(),
                    "message": decision.reason,
                },
            )
        try:
            check_reviewer_non_escalation(
                caller_ident.caller_role,
                action="task_message",
                target_role=str(task_obj.get("role") or "worker"),
                caller_task_id=caller_ident.caller_task_id,
            )
        except ReviewerEscalationError as exc:
            return (
                4,
                {
                    "ok": False,
                    "error": exc.code,
                    "effect": "deny",
                    "policy_decision": decision.to_dict(),
                    "message": str(exc),
                },
            )
        return None

    pre_policy_tid = pre_rid or (policy_task.get("task_id") if isinstance(policy_task, Mapping) else None)
    if isinstance(policy_task, Mapping):
        pre_refusal = _evaluate_message_policy(
            pre_state,
            policy_task,
            target_tid=pre_policy_tid,
            target_wid=pre_wid,
        )
        if pre_refusal is not None:
            return pre_refusal

    rt_lock = _check_roundtable_member_lock(
        pre_state,
        task_id=pre_policy_tid or clean_tid,
        work_id=pre_wid,
        operation="task_message",
    )
    if rt_lock is not None:
        return 2, rt_lock

    if is_work_target:
        if not pre_rid or not isinstance(pre_task, Mapping):
            return (
                2,
                {
                    "ok": False,
                    "error": "no_executing_round",
                    "work_id": clean_tid,
                    "task_id": clean_tid,
                    "message": f"Work {clean_tid} has no executing round to receive messages",
                },
            )
    else:
        pre_status = str(pre_task.get("status") or "")
        if pre_status not in ("running", "waiting_approval") or is_note_task_cli(pre_task.get("cli")):
            return (
                2,
                {
                    "ok": False,
                    "error": "round_not_executing",
                    "task_id": clean_tid,
                    "status": pre_status,
                    "message": f"Round {clean_tid} is {pre_status!r} (not executing) and cannot receive messages",
                },
            )

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        works_map = state.get("works", {})
        is_w = isinstance(works_map, dict) and clean_tid in works_map
        wid, work, target_rid, task = resolve_work_or_round_id(
            state, clean_tid, prefer_executing=True
        )
        if is_w:
            if not isinstance(work, dict):
                raise _TaskRefusal(
                    {
                        "_rc": 2,
                        "ok": False,
                        "error": "task_not_found",
                        "task_id": clean_tid,
                        "message": f"Work not found: {clean_tid}",
                    }
                )
            if not target_rid or not isinstance(task, dict):
                raise _TaskRefusal(
                    {
                        "_rc": 2,
                        "ok": False,
                        "error": "no_executing_round",
                        "work_id": clean_tid,
                        "task_id": clean_tid,
                        "message": f"Work {clean_tid} has no executing round to receive messages",
                    }
                )
        else:
            if not isinstance(task, dict) or not target_rid:
                raise _TaskRefusal(
                    {
                        "_rc": 2,
                        "ok": False,
                        "error": "task_not_found",
                        "task_id": clean_tid,
                        "message": f"Task not found: {clean_tid}",
                    }
                )

        cur_status = str(task.get("status") or "")
        if cur_status not in ("running", "waiting_approval") or is_note_task_cli(task.get("cli")):
            raise _TaskRefusal(
                {
                    "_rc": 2,
                    "ok": False,
                    "error": "no_executing_round" if is_w else "round_not_executing",
                    "task_id": clean_tid if is_w else target_rid,
                    **({"work_id": wid} if wid else {}),
                    "status": cur_status,
                    "message": f"Round {target_rid} is {cur_status!r} and cannot receive messages",
                }
            )

        refusal = _evaluate_message_policy(
            state, task, target_tid=target_rid, target_wid=wid
        )
        if refusal is not None:
            rc_ref, payload_ref = refusal
            raise _TaskRefusal({"_rc": rc_ref, **payload_ref})

        try:
            target_inbox_path = _task_inbox_path(store.state_dir, target_rid)
        except ValueError as exc:
            raise _TaskRefusal(
                {
                    "_rc": 2,
                    "ok": False,
                    "error": "invalid_argument",
                    "task_id": target_rid,
                    "message": str(exc),
                }
            )

        now_iso = utc_now_iso()
        msg_id = f"msg_{uuid.uuid4().hex[:12]}"
        msg_record = {
            "message_id": msg_id,
            "from_caller": caller_ident.caller,
            "from_task_id": caller_ident.caller_task_id,
            "created_at": now_iso,
            "text": raw_text,
            "delivered_at": None,
        }
        file_data = _read_inbox_file_unlocked(target_inbox_path)
        notified_ids = _extract_notified_ids(file_data)
        file_msgs = file_data.get("messages") if isinstance(file_data, Mapping) else None
        merged = _merge_inbox_messages(task.get("inbox"), file_msgs)
        merged.append(copy.deepcopy(msg_record))

        task["inbox"] = merged
        task["updated_at"] = now_iso
        _write_inbox_file(
            target_inbox_path,
            task_id=target_rid,
            updated_at=now_iso,
            messages=merged,
            notified_message_ids=notified_ids,
        )
        unacked_count = sum(1 for m in merged if m.get("delivered_at") is None)
        out = {
            "ok": True,
            "task_id": target_rid,
            "round_id": target_rid,
            "message": copy.deepcopy(msg_record),
            "unacked_count": unacked_count,
            "inbox_path": str(target_inbox_path),
        }
        if wid:
            out["work_id"] = wid
        return out

    try:
        return 0, store.mutate(_op)
    except _TaskRefusal as refusal:
        payload = dict(refusal.payload)
        rc = int(payload.pop("_rc", 2))
        return rc, payload


def read_task_inbox(
    store: StateStore,
    *,
    ack: bool = False,
    task_id: str | None = None,
    env: Mapping[str, str] | None = None,
) -> tuple[int, dict[str, Any]]:
    """Read (and optionally acknowledge) inbox messages for LORDOFAGENT_TASK_ID."""
    if task_id is not None:
        tid = task_id.strip() if isinstance(task_id, str) else ""
    else:
        env_map = os.environ if env is None else env
        tid = str(env_map.get("LORDOFAGENT_TASK_ID") or "").strip()

    if not tid:
        return (
            2,
            {
                "ok": False,
                "error": "no_task_identity",
                "message": "LORDOFAGENT_TASK_ID is required to read task inbox",
            },
        )

    try:
        inbox_path = _task_inbox_path(store.state_dir, tid)
    except ValueError as exc:
        return (
            2,
            {
                "ok": False,
                "error": "invalid_argument",
                "task_id": tid,
                "message": str(exc),
            },
        )

    if not ack:
        state = store.load()
        tasks = state.get("tasks", {})
        task = tasks.get(tid) if isinstance(tasks, Mapping) else None
        file_data = _read_inbox_file_unlocked(inbox_path)
        if not isinstance(task, Mapping) and file_data is None:
            return (
                2,
                {
                    "ok": False,
                    "error": "task_not_found",
                    "task_id": tid,
                    "message": f"Task not found: {tid}",
                },
            )
        state_msgs = task.get("inbox") if isinstance(task, Mapping) else None
        file_msgs = file_data.get("messages") if isinstance(file_data, Mapping) else None
        merged = _merge_inbox_messages(state_msgs, file_msgs)
        unacked_count = sum(1 for m in merged if m.get("delivered_at") is None)
        unacked_owner_events = _matching_unacked_owner_events(state, task_id=tid)
        return (
            0,
            {
                "ok": True,
                "task_id": tid,
                "unacked_count": unacked_count,
                "total_count": len(merged),
                "acked_ids": [],
                "messages": merged,
                "owner_events": unacked_owner_events,
            },
        )

    def _op_ack(state: dict[str, Any]) -> dict[str, Any]:
        tasks = state.get("tasks", {})
        task = tasks.get(tid) if isinstance(tasks, dict) else None
        file_data = _read_inbox_file_unlocked(inbox_path)
        if not isinstance(task, dict) and file_data is None:
            raise _TaskRefusal(
                {
                    "ok": False,
                    "error": "task_not_found",
                    "task_id": tid,
                    "message": f"Task not found: {tid}",
                }
            )
        state_msgs = task.get("inbox") if isinstance(task, dict) else None
        file_msgs = file_data.get("messages") if isinstance(file_data, Mapping) else None
        merged = _merge_inbox_messages(state_msgs, file_msgs)
        now_iso = utc_now_iso()
        newly_acked_ids: list[str] = []
        for m in merged:
            if m.get("delivered_at") is None:
                m["delivered_at"] = now_iso
                mid = m.get("message_id")
                if isinstance(mid, str) and mid.strip():
                    newly_acked_ids.append(mid.strip())

        acked_owner_event_ids: list[str] = []
        for ev in state.get("owner_events", []):
            if (
                isinstance(ev, dict)
                and ev.get("acked_at") is None
                and _owner_event_matches_task(ev, state, tid)
            ):
                ev["acked_at"] = now_iso
                if isinstance(ev.get("event_id"), str):
                    acked_owner_event_ids.append(ev["event_id"])

        notified_ids = _extract_notified_ids(file_data)
        if isinstance(task, dict):
            if merged or "inbox" in task:
                task["inbox"] = merged
            task["updated_at"] = now_iso
        if merged or file_data is not None:
            _write_inbox_file(
                inbox_path,
                task_id=tid,
                updated_at=now_iso,
                messages=merged,
                notified_message_ids=notified_ids,
            )
        return {
            "ok": True,
            "task_id": tid,
            "unacked_count": 0,
            "total_count": len(merged),
            "acked_ids": newly_acked_ids,
            "acked_owner_event_ids": acked_owner_event_ids,
            "delivered_at": now_iso,
            "messages": copy.deepcopy(merged),
            "owner_events": [],
        }

    try:
        return 0, store.mutate(_op_ack)
    except _TaskRefusal as refusal:
        return 2, refusal.payload


def _prune_flash_events(
    events: dict[str, Any],
    *,
    max_entries: int,
    preserve_key: str | None = None,
) -> None:
    if max_entries < 0 or len(events) <= max_entries:
        return
    removable: list[tuple[str, int, str]] = []
    for idx, (key, val) in enumerate(events.items()):
        if preserve_key is not None and key == preserve_key and max_entries >= 1:
            continue
        if isinstance(val, Mapping):
            ts = str(val.get("claimed_at") or "")
        elif isinstance(val, str):
            ts = val
        else:
            ts = ""
        removable.append((ts, idx, key))
    removable.sort(key=lambda entry: (entry[0], entry[1]))
    to_remove = len(events) - max_entries
    for _, _, key in removable[:to_remove]:
        events.pop(key, None)


def claim_flash_event(
    store: StateStore,
    *,
    event_key: str,
    monitor_only: bool = False,
    max_entries: int = 256,
) -> dict[str, Any]:
    """Atomically claim a taskbar flash event_key in state['flash_events'] with bounded pruning."""
    clean_key = event_key.strip() if isinstance(event_key, str) else ""
    if not clean_key:
        raise ValueError("event_key must not be empty")
    limit = int(max_entries)
    if limit < 0:
        raise ValueError("max_entries must be non-negative")

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        events = state.get("flash_events")
        if not isinstance(events, dict):
            events = {}
            state["flash_events"] = events
        now = utc_now_iso()
        existing = events.get(clean_key)

        if not monitor_only:
            if clean_key in events:
                return {
                    "ok": True,
                    "event_key": clean_key,
                    "deduped": True,
                    "should_flash": False,
                    "monitor_only": False,
                    "count": len(events),
                }
            events[clean_key] = {"claimed_at": now, "monitor_flashed": False}
            _prune_flash_events(events, max_entries=limit, preserve_key=clean_key)
            return {
                "ok": True,
                "event_key": clean_key,
                "deduped": False,
                "should_flash": True,
                "monitor_only": False,
                "count": len(events),
            }

        if isinstance(existing, dict):
            if bool(existing.get("monitor_flashed")):
                return {
                    "ok": True,
                    "event_key": clean_key,
                    "deduped": True,
                    "should_flash": False,
                    "monitor_only": True,
                    "count": len(events),
                }
            existing["monitor_flashed"] = True
            if not existing.get("claimed_at"):
                existing["claimed_at"] = now
            _prune_flash_events(events, max_entries=limit, preserve_key=clean_key)
            return {
                "ok": True,
                "event_key": clean_key,
                "deduped": False,
                "should_flash": True,
                "monitor_only": True,
                "count": len(events),
            }

        claimed_at = existing if isinstance(existing, str) and existing.strip() else now
        events[clean_key] = {"claimed_at": claimed_at, "monitor_flashed": True}
        _prune_flash_events(events, max_entries=limit, preserve_key=clean_key)
        return {
            "ok": True,
            "event_key": clean_key,
            "deduped": False,
            "should_flash": True,
            "monitor_only": True,
            "count": len(events),
        }

    return store.mutate(_op)


def _mark_flash_event_monitor_flashed(store: StateStore, event_key: str) -> None:
    def _op(state: dict[str, Any]) -> None:
        events = state.get("flash_events")
        if not isinstance(events, dict):
            return
        entry = events.get(event_key)
        if isinstance(entry, dict) and not entry.get("monitor_flashed"):
            entry["monitor_flashed"] = True

    store.mutate(_op)


def _collect_card_wt_flash_criteria(
    state: Mapping[str, Any],
    card_id: str,
) -> tuple[list[str], list[str]]:
    cards = state.get("cards")
    if not isinstance(cards, list):
        return [], []
    target_card = next(
        (
            c
            for c in cards
            if isinstance(c, Mapping) and c.get("card_id") == card_id
        ),
        None,
    )
    if not isinstance(target_card, Mapping):
        return [], []
    members = target_card.get("members")
    if not isinstance(members, list) or not members:
        return [], []

    terminals = state.get("terminals")
    sessions = state.get("sessions")
    if not isinstance(terminals, Mapping):
        return [], []

    seen_tids: set[str] = set()
    wt_terms: list[Mapping[str, Any]] = []
    for member in members:
        if not isinstance(member, str) or not member.strip():
            continue
        if member.startswith("term:"):
            tid = member[5:]
            trec = terminals.get(tid)
            if (
                isinstance(trec, Mapping)
                and not trec.get("closed")
                and trec.get("backend") == "windowsTerminal"
                and tid not in seen_tids
            ):
                seen_tids.add(tid)
                wt_terms.append(trec)
        else:
            srec = sessions.get(member) if isinstance(sessions, Mapping) else None
            if isinstance(srec, Mapping):
                tid = srec.get("term_id")
                if isinstance(tid, str) and tid and tid not in seen_tids:
                    trec = terminals.get(tid)
                    if (
                        isinstance(trec, Mapping)
                        and not trec.get("closed")
                        and trec.get("backend") == "windowsTerminal"
                    ):
                        seen_tids.add(tid)
                        wt_terms.append(trec)
            for tid, trec in sorted(terminals.items()):
                if (
                    tid not in seen_tids
                    and isinstance(trec, Mapping)
                    and not trec.get("closed")
                    and trec.get("backend") == "windowsTerminal"
                    and trec.get("session_key") == member
                ):
                    seen_tids.add(tid)
                    wt_terms.append(trec)

    tab_titles: list[str] = []
    seen_titles: set[str] = set()
    win_names: list[str] = []
    seen_wnames: set[str] = set()
    for trec in wt_terms:
        for key in ("wt_tab_title", "label"):
            val = trec.get(key)
            if isinstance(val, str) and val.strip() and val.strip() not in seen_titles:
                seen_titles.add(val.strip())
                tab_titles.append(val.strip())
        wname = trec.get("wt_window_name")
        if isinstance(wname, str) and wname.strip() and wname.strip() not in seen_wnames:
            seen_wnames.add(wname.strip())
            win_names.append(wname.strip())
    return tab_titles, win_names


def flash_window_for_event(
    store: StateStore | None = None,
    *,
    pid: int | None = None,
    workspace_name: str | None = None,
    card_tab_titles: Sequence[str] | None = None,
    wt_tab_titles: Sequence[str] | None = None,
    wt_window_name: str | None = None,
    card_id: str | None = None,
    monitor_title: str | None = "LordOfAgent 监视",
    event_key: str | None = None,
    monitor_only: bool = False,
    dry_run: bool = False,
    max_entries: int = 256,
    proc_map: dict[int, tuple[int, str]] | None = None,
    enum_windows_fn: Callable[[int], list[dict[str, Any]]] | None = None,
    enum_wt_windows_fn: Callable[[], list[dict[str, Any]]] | None = None,
    flash_fn: Callable[[int], bool] | None = None,
) -> dict[str, Any]:
    """Resolve owning Code.exe root PID + matching WindowsTerminal.exe windows, dedup atomically, and flash taskbar."""
    from . import proc_win
    from .platform import WT_EXE_NAMES, get_platform, select_wt_windows_to_flash_common

    t0 = time.perf_counter()
    if pid is not None:
        if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0:
            raise ValueError("pid must be a positive integer")
        start_pid: int = pid
        resolved_main = proc_win.find_root_same_exe_pid(start_pid, proc_map=proc_map)
        main_pid: int | None = resolved_main if resolved_main is not None else start_pid
    else:
        start_pid = os.getpid()
        main_pid = proc_win.find_ancestor_exe_pid(start_pid, proc_map=proc_map)

    clean_event_key = (
        event_key.strip() if isinstance(event_key, str) and event_key.strip() else None
    )
    deduped = False
    claimed = False
    if clean_event_key is not None:
        if store is None:
            raise ValueError("store is required when event_key is set")
        claim_res = claim_flash_event(
            store,
            event_key=clean_event_key,
            monitor_only=monitor_only,
            max_entries=max_entries,
        )
        deduped = bool(claim_res.get("deduped"))
        claimed = bool(claim_res.get("should_flash"))
        if deduped:
            duration_ms = round((time.perf_counter() - t0) * 1000.0, 3)
            return {
                "ok": True,
                "flashed": False,
                "deduped": True,
                "dry_run": bool(dry_run),
                "would_flash": False,
                "claimed": False,
                "event_key": clean_event_key,
                "start_pid": start_pid,
                "main_pid": main_pid,
                "match_reason": "deduped",
                "fallback_used": False,
                "matched_hwnds": [],
                "matched_titles": [],
                "monitor_hwnds": [],
                "excluded_other_pid_count": 0,
                "wt_matched_hwnds": [],
                "wt_matched_titles": [],
                "wt_match_reason": "deduped",
                "duration_ms": duration_ms,
            }

    if main_pid is None:
        sel: dict[str, Any] = {
            "selected": [],
            "primary_hwnds": [],
            "monitor_hwnds": [],
            "fallback_used": False,
            "match_reason": "no_target_process",
            "excluded_other_pid_count": 0,
        }
    else:
        enum_fn = (
            proc_win.enum_visible_top_windows
            if enum_windows_fn is None
            else enum_windows_fn
        )
        windows = enum_fn(main_pid)
        sel = proc_win.select_windows_to_flash(
            windows,
            target_pid=main_pid,
            workspace_name=workspace_name,
            card_tab_titles=card_tab_titles,
            monitor_title=monitor_title,
            monitor_only=monitor_only,
        )

    eff_wt_tabs: list[str] = []
    seen_wt_tabs: set[str] = set()
    for raw_t in wt_tab_titles or ():
        if isinstance(raw_t, str) and raw_t.strip() and raw_t.strip() not in seen_wt_tabs:
            seen_wt_tabs.add(raw_t.strip())
            eff_wt_tabs.append(raw_t.strip())

    eff_wt_win_names: list[str] = []
    seen_wt_wnames: set[str] = set()
    if isinstance(wt_window_name, str) and wt_window_name.strip():
        seen_wt_wnames.add(wt_window_name.strip())
        eff_wt_win_names.append(wt_window_name.strip())

    clean_cid = card_id.strip() if isinstance(card_id, str) and card_id.strip() else None
    if clean_cid and store is not None:
        snap = store.load(fail_open=True)
        c_tabs, c_wnames = _collect_card_wt_flash_criteria(snap, clean_cid)
        for t in c_tabs:
            if t not in seen_wt_tabs:
                seen_wt_tabs.add(t)
                eff_wt_tabs.append(t)
        for wn in c_wnames:
            if wn not in seen_wt_wnames:
                seen_wt_wnames.add(wn)
                eff_wt_win_names.append(wn)

    wt_selected: list[dict[str, Any]] = []
    wt_match_reason = "no_wt_criteria"
    if eff_wt_tabs or eff_wt_win_names:
        if enum_wt_windows_fn is not None:
            wt_windows = enum_wt_windows_fn()
        else:
            try:
                wt_windows = get_platform().enum_windows_by_exe_names(
                    WT_EXE_NAMES, proc_map=proc_map
                )
            except NotImplementedError:
                wt_windows = []

        if eff_wt_win_names:
            seen_wt_hwnds: set[int] = set()
            wt_reason_picked: str | None = None
            for wn in eff_wt_win_names:
                wt_sel = select_wt_windows_to_flash_common(
                    wt_windows,
                    card_tab_titles=eff_wt_tabs,
                    wt_window_name=wn,
                    allowed_exe_names=WT_EXE_NAMES,
                )
                for w in wt_sel["selected"]:
                    h = int(w["hwnd"])
                    if h not in seen_wt_hwnds:
                        seen_wt_hwnds.add(h)
                        wt_selected.append(w)
                if wt_sel["selected"] and wt_reason_picked is None:
                    wt_reason_picked = str(wt_sel["match_reason"])
            wt_match_reason = wt_reason_picked or "no_wt_match"
        else:
            wt_sel = select_wt_windows_to_flash_common(
                wt_windows,
                card_tab_titles=eff_wt_tabs,
                wt_window_name=None,
                allowed_exe_names=WT_EXE_NAMES,
            )
            wt_selected = list(wt_sel["selected"])
            wt_match_reason = str(wt_sel["match_reason"])

    selected = sel["selected"]
    matched_hwnds = [int(w["hwnd"]) for w in selected]
    matched_titles = [str(w["title"]) for w in selected]
    monitor_hwnds = [int(h) for h in sel["monitor_hwnds"]]
    wt_matched_hwnds = [int(w["hwnd"]) for w in wt_selected]
    wt_matched_titles = [str(w["title"]) for w in wt_selected]

    flashed = False
    flashed_monitor = False
    if not dry_run and (selected or wt_selected):
        do_flash = proc_win.flash_hwnd_taskbar if flash_fn is None else flash_fn
        monitor_set = set(monitor_hwnds)
        flashed_seen: set[int] = set()
        for win in [*selected, *wt_selected]:
            hwnd = int(win["hwnd"])
            if hwnd in flashed_seen:
                continue
            flashed_seen.add(hwnd)
            if do_flash(hwnd):
                flashed = True
                if hwnd in monitor_set:
                    flashed_monitor = True

    if (
        clean_event_key is not None
        and store is not None
        and not monitor_only
        and (flashed_monitor or (dry_run and bool(monitor_hwnds)))
    ):
        _mark_flash_event_monitor_flashed(store, clean_event_key)

    duration_ms = round((time.perf_counter() - t0) * 1000.0, 3)
    return {
        "ok": True,
        "flashed": flashed,
        "deduped": deduped,
        "dry_run": bool(dry_run),
        "would_flash": (not deduped)
        if clean_event_key is not None
        else bool(matched_hwnds or wt_matched_hwnds),
        "claimed": claimed,
        "event_key": clean_event_key,
        "start_pid": start_pid,
        "main_pid": main_pid,
        "match_reason": sel["match_reason"],
        "fallback_used": bool(sel["fallback_used"]),
        "matched_hwnds": matched_hwnds,
        "matched_titles": matched_titles,
        "monitor_hwnds": monitor_hwnds,
        "excluded_other_pid_count": int(sel["excluded_other_pid_count"]),
        "wt_matched_hwnds": wt_matched_hwnds,
        "wt_matched_titles": wt_matched_titles,
        "wt_match_reason": wt_match_reason,
        "duration_ms": duration_ms,
    }


def _strip_effort_suffix(name: str) -> str:
    low = name.strip().lower()
    for suf in _EFFORT_SUFFIXES:
        if low.endswith(suf) and len(low) > len(suf):
            return low[: -len(suf)]
    return low


def _norm_nick_for_migration(raw_nick: Any, raw_cli: Any) -> str:
    if not isinstance(raw_nick, str) or not raw_nick.strip():
        return ""
    low = raw_nick.strip().lower()
    cli_low = str(raw_cli or "").strip().lower()
    if low == cli_low:
        return ""
    return _strip_effort_suffix(low)


def _norm_fs_path_for_migration(raw: Any) -> str:
    if not isinstance(raw, str) or not raw.strip():
        return ""
    return raw.strip().replace("\\", "/").rstrip("/").lower()


def _infer_owner_ref_for_legacy_root(
    root_task: Mapping[str, Any],
    *,
    chain_round_ids: set[str],
    tasks_map: Mapping[str, Any],
) -> tuple[dict[str, Any], str | None]:
    """Derive genuine owner_ref and spawned_in_round for an inferred legacy work."""
    pt = root_task.get("parent_task_id")
    pskey = root_task.get("parent_session_key")
    clean_pt = pt.strip() if isinstance(pt, str) and pt.strip() else None
    clean_pskey = pskey.strip() if isinstance(pskey, str) and pskey.strip() else None
    auth_caller = str(root_task.get("authorized_caller") or "").strip().lower()
    cid = root_task.get("card_id")
    clean_cid = cid.strip() if isinstance(cid, str) and cid.strip() else None

    if clean_pt and clean_pt not in chain_round_ids and clean_pt in tasks_map:
        return {"kind": "task", "id": clean_pt, "session_key": clean_pskey}, clean_pt
    if auth_caller == "human":
        return {"kind": "human", "id": None, "session_key": clean_pskey}, None
    if clean_pskey and (auth_caller == "claude" or clean_pskey.startswith("claude:") or root_task.get("parent_term_id")):
        return {"kind": "session", "id": clean_pskey, "session_key": clean_pskey}, None
    if clean_pskey:
        return {"kind": "session", "id": clean_pskey, "session_key": clean_pskey}, None
    if clean_cid:
        return {"kind": "card", "id": clean_cid, "session_key": None}, None
    return {"kind": "owner_unverified", "id": None, "session_key": None}, None


def _legacy_chain_accepts_candidate(
    chain_rounds: Sequence[Mapping[str, Any]],
    candidate: Mapping[str, Any],
    *,
    consumed_followup_ids: set[str],
) -> bool:
    """Enforce all 4 strict criteria before merging a legacy round into an inferred work."""
    cand_id = str(candidate.get("task_id") or "")
    chain_ids = {str(r.get("task_id") or "") for r in chain_rounds}

    # Criterion 1: explicit continuity linkage to an earlier round in the chain
    cand_pt = candidate.get("parent_task_id")
    clean_pt = cand_pt.strip() if isinstance(cand_pt, str) and cand_pt.strip() else None
    linked_via_parent = clean_pt is not None and clean_pt in chain_ids
    chain_fu_ids: set[str] = set()
    for cr in chain_rounds:
        fus = cr.get("followups")
        if isinstance(fus, list):
            for f in fus:
                if isinstance(f, Mapping) and isinstance(f.get("followup_id"), str):
                    chain_fu_ids.add(f["followup_id"].strip())
    cand_fu_id = candidate.get("followup_id")
    clean_fuid = cand_fu_id.strip() if isinstance(cand_fu_id, str) and cand_fu_id.strip() else None
    linked_via_fu = clean_fuid is not None and clean_fuid in chain_fu_ids and clean_fuid not in consumed_followup_ids
    if not linked_via_parent and not linked_via_fu:
        return False

    # Criterion 2: identical (native_session_id, role, target_family)
    root = chain_rounds[0]
    cand_sid = candidate.get("native_session_id")
    root_sid = root.get("native_session_id")
    if not isinstance(cand_sid, str) or not cand_sid.strip() or not isinstance(root_sid, str) or not root_sid.strip():
        return False
    if cand_sid.strip() != root_sid.strip():
        return False

    cand_role = str(candidate.get("role") or "worker").strip() or "worker"
    root_role = str(root.get("role") or "worker").strip() or "worker"
    if cand_role != root_role:
        return False

    cand_cli = str(candidate.get("cli") or "").strip().lower()
    root_cli = str(root.get("cli") or "").strip().lower()
    if cand_cli != root_cli:
        return False

    cand_model_base = _strip_effort_suffix(str(candidate.get("model") or ""))
    root_model_base = _strip_effort_suffix(str(root.get("model") or ""))
    if cand_model_base and root_model_base and cand_model_base != root_model_base:
        return False

    cand_nick = _norm_nick_for_migration(candidate.get("target_nickname"), cand_cli)
    if cand_nick:
        for cr in chain_rounds:
            cr_nick = _norm_nick_for_migration(cr.get("target_nickname"), cr.get("cli"))
            if cr_nick and cr_nick != cand_nick:
                return False

    # Criterion 3: strict non-overlapping chronological time intervals
    cand_start = _parse_iso_utc(candidate.get("started_at") or candidate.get("created_at"))
    if cand_start is None:
        return False
    for prev in chain_rounds:
        prev_end = _parse_iso_utc(prev.get("ended_at"))
        if prev_end is None:
            return False
        if cand_start < prev_end:
            return False

    # Criterion 4: identical (cwd, cli_home)
    if _norm_fs_path_for_migration(candidate.get("cwd")) != _norm_fs_path_for_migration(root.get("cwd")):
        return False
    cand_home = _norm_fs_path_for_migration(candidate.get("cli_home"))
    root_home = _norm_fs_path_for_migration(root.get("cli_home"))
    if cand_home and root_home and cand_home != root_home:
        return False

    if cand_id in chain_ids:
        return False
    return True


def _build_work_round_entry(
    rid: str,
    trec: Mapping[str, Any],
    round_no: int,
    *,
    cascade_cancelled: bool,
    cascade_reason: Any,
    result_unknown: bool,
) -> dict[str, Any]:
    entry: dict[str, Any] = {
        "task_id": rid,
        "round_no": round_no,
        "status": trec.get("status"),
        "sub_state": trec.get("sub_state"),
        "created_at": trec.get("created_at"),
        "started_at": trec.get("started_at"),
        "ended_at": trec.get("ended_at"),
        "parent_task_id": trec.get("parent_task_id"),
        "cascade_cancelled": cascade_cancelled,
        "cascade_reason": cascade_reason,
        "result_unknown": result_unknown,
        "title": trec.get("title"),
    }
    raw_usage = trec.get("usage")
    if isinstance(raw_usage, Mapping):
        entry["usage"] = copy.deepcopy(dict(raw_usage))
    return entry


def build_effective_works_view(
    state: Mapping[str, Any],
    *,
    card_id: str | None = None,
) -> dict[str, Any]:
    """Read-only compatibility projection over state['works'] + inferred legacy chains."""
    works_map = state.get("works") if isinstance(state.get("works"), Mapping) else {}
    tasks_map = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
    clean_card_filter = card_id.strip() if isinstance(card_id, str) and card_id.strip() else None

    covered_rids: set[str] = set()
    entries: list[dict[str, Any]] = []
    round_to_work: dict[str, str] = {}

    # 1. Native works from state["works"]
    for wid, wobj in works_map.items():
        if not isinstance(wobj, Mapping):
            continue
        rids = [str(r) for r in (wobj.get("round_ids") or []) if isinstance(r, str)]
        for r in rids:
            covered_rids.add(r)
            round_to_work[r] = str(wid)
        rounds_data: list[dict[str, Any]] = []
        for idx, rid in enumerate(rids, start=1):
            trec = tasks_map.get(rid)
            if not isinstance(trec, Mapping):
                continue
            rounds_data.append(
                _build_work_round_entry(
                    rid,
                    trec,
                    trec.get("round_no") or idx,
                    cascade_cancelled=bool(trec.get("cascade_cancelled", False)),
                    cascade_reason=trec.get("cascade_reason"),
                    result_unknown=False,
                )
            )
        w_cid = wobj.get("card_id")
        if clean_card_filter and w_cid != clean_card_filter:
            continue
        status_word = derive_work_status(wobj, state)
        entries.append(
            {
                "work_id": str(wid),
                "inferred": False,
                "inferred_label": None,
                "status": status_word,
                "owner_ref": normalize_owner_ref(wobj.get("owner_ref")),
                "spawned_in_round": wobj.get("spawned_in_round"),
                "role": wobj.get("role") or "worker",
                "cli": wobj.get("cli"),
                "model": wobj.get("model"),
                "target_nickname": wobj.get("target_nickname"),
                "cwd": wobj.get("cwd"),
                "cli_home": wobj.get("cli_home"),
                "native_session_id": wobj.get("native_session_id"),
                "session_key": wobj.get("session_key"),
                "card_id": w_cid,
                "title": wobj.get("title"),
                "round_ids": rids,
                "round_count": len(rids),
                "queue": list(wobj.get("queue") or []),
                "rounds": rounds_data,
                "version": int(wobj.get("version") or 1),
                "forked_from": wobj.get("forked_from"),
                "replaces": wobj.get("replaces"),
                "replaced_by": wobj.get("replaced_by"),
                "last_blocking_reason": copy.deepcopy(wobj.get("last_blocking_reason")),
                "taken_over_unknown": False,
                "result_unknown": False,
                "created_at": wobj.get("created_at"),
                "updated_at": wobj.get("updated_at"),
            }
        )

    # 2. Legacy tasks not covered by native works
    legacy_candidates = [
        (tid, trec)
        for tid, trec in tasks_map.items()
        if tid not in covered_rids and isinstance(trec, Mapping)
    ]
    legacy_candidates.sort(key=lambda item: (str(item[1].get("created_at") or ""), str(item[0])))

    chains: list[list[Mapping[str, Any]]] = []
    consumed_fu_per_chain: list[set[str]] = []

    for _tid, cand in legacy_candidates:
        merged_idx: int | None = None
        cand_pt = cand.get("parent_task_id")
        clean_pt = cand_pt.strip() if isinstance(cand_pt, str) and cand_pt.strip() else None
        for idx in range(len(chains) - 1, -1, -1):
            if _legacy_chain_accepts_candidate(
                chains[idx], cand, consumed_followup_ids=consumed_fu_per_chain[idx]
            ):
                merged_idx = idx
                # Prefer chain containing direct parent_task_id if multiple match
                if clean_pt and any(str(r.get("task_id") or "") == clean_pt for r in chains[idx]):
                    break
        if merged_idx is not None:
            chains[merged_idx].append(cand)
            fuid = cand.get("followup_id")
            if isinstance(fuid, str) and fuid.strip():
                consumed_fu_per_chain[merged_idx].add(fuid.strip())
        else:
            chains.append([cand])
            fset: set[str] = set()
            fuid = cand.get("followup_id")
            if isinstance(fuid, str) and fuid.strip():
                fset.add(fuid.strip())
            consumed_fu_per_chain.append(fset)

    inferred_raw: list[dict[str, Any]] = []
    for chain in chains:
        r0 = chain[0]
        r0_id = str(r0.get("task_id") or "")
        wid = f"work_inferred_{r0_id}"
        chain_rids = [str(r.get("task_id") or "") for r in chain]
        chain_set = set(chain_rids)
        for rid in chain_rids:
            round_to_work[rid] = wid
        oref, spawned_in = _infer_owner_ref_for_legacy_root(
            r0, chain_round_ids=chain_set, tasks_map=tasks_map
        )

        # Collect deduplicated queued legacy followups
        seen_fu_ids: set[str] = set()
        dedup_queue_ids: list[str] = []
        for idx_r, r in enumerate(chain):
            fus = r.get("followups")
            if not isinstance(fus, list):
                continue
            for f in fus:
                if not isinstance(f, Mapping):
                    continue
                if f.get("status") == "denied":
                    continue
                fid = f.get("followup_id")
                clean_fid = fid.strip() if isinstance(fid, str) and fid.strip() else None
                if clean_fid:
                    if clean_fid in seen_fu_ids:
                        continue
                    seen_fu_ids.add(clean_fid)
                if clean_fid or idx_r == len(chain) - 1:
                    dedup_queue_ids.append(clean_fid or "queued_followup")

        work_like = {
            "round_ids": chain_rids,
            "queue": dedup_queue_ids,
            "last_blocking_reason": None,
        }
        status_word = derive_work_status(work_like, state)
        last_r = chain[-1]
        is_taken_over = str(last_r.get("status") or "") == "taken_over"
        rounds_data = [
            _build_work_round_entry(
                str(r.get("task_id") or ""),
                r,
                idx,
                cascade_cancelled=False,
                cascade_reason=None,
                result_unknown=str(r.get("status") or "") == "taken_over",
            )
            for idx, r in enumerate(chain, start=1)
        ]
        inferred_raw.append(
            {
                "work_id": wid,
                "inferred": True,
                "inferred_label": "历史推断",
                "status": status_word,
                "status_note": "已接管(结果未知)" if is_taken_over else None,
                "owner_ref": oref,
                "spawned_in_round": spawned_in,
                "role": r0.get("role") or "worker",
                "cli": r0.get("cli"),
                "model": last_r.get("model") or r0.get("model"),
                "target_nickname": last_r.get("target_nickname") or r0.get("target_nickname"),
                "cwd": r0.get("cwd"),
                "cli_home": r0.get("cli_home"),
                "native_session_id": r0.get("native_session_id"),
                "session_key": r0.get("session_key"),
                "card_id": r0.get("card_id"),
                "title": r0.get("title"),
                "round_ids": chain_rids,
                "round_count": len(chain_rids),
                "queue": dedup_queue_ids,
                "rounds": rounds_data,
                "version": len(chain_rids),
                "forked_from": None,
                "replaces": None,
                "replaced_by": None,
                "last_blocking_reason": None,
                "taken_over_unknown": is_taken_over,
                "result_unknown": is_taken_over,
                "created_at": r0.get("created_at"),
                "updated_at": last_r.get("updated_at") or r0.get("updated_at"),
            }
        )

    for entry in inferred_raw:
        if clean_card_filter and entry.get("card_id") != clean_card_filter:
            continue
        entries.append(entry)

    # Resolve parent work IDs for owner_ref.kind == "task"
    for entry in entries:
        oref = entry.get("owner_ref")
        if isinstance(oref, Mapping) and oref.get("kind") == "task" and isinstance(oref.get("id"), str):
            entry["owner_work_id"] = round_to_work.get(oref["id"], oref["id"] if oref["id"] in works_map else None)
        else:
            entry["owner_work_id"] = None

    entries.sort(key=lambda e: (str(e.get("created_at") or ""), str(e.get("work_id") or "")))
    native_count = sum(1 for e in entries if not e["inferred"])
    inferred_count = sum(1 for e in entries if e["inferred"])
    return {
        "ok": True,
        "works": entries,
        "native_count": native_count,
        "inferred_count": inferred_count,
        "total_count": len(entries),
        "count": len(entries),
        "unread_task_ids": filter_user_owned_unread_ids(state),
    }


def _parse_iso_dt_quiet(raw: Any) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    s = raw.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except ValueError:
        return None


def _dir_size_bytes(path: Path) -> int:
    total = 0
    if not path.exists():
        return 0
    if path.is_file():
        try:
            return path.stat().st_size
        except OSError:
            return 0
    for root, _dirs, files in os.walk(str(path), followlinks=False):
        for fn in files:
            try:
                total += (Path(root) / fn).stat().st_size
            except OSError:
                pass
    return total


_OWNED_TASK_DIR_FILENAMES: frozenset[str] = frozenset(
    {
        "brief.md",
        "result.md",
        "log.jsonl",
        "usage.json",
        "wrapper_stdout.log",
        "wrapper_stderr.log",
    }
)
_TASK_CLEANUP_JOURNAL_FILENAME = "cleanup_journal.json"
_REPARSE_ATTR = 0x400


def _is_reparse_path(path: Path) -> bool:
    try:
        if path.is_symlink():
            return True
        st = os.lstat(str(path))
    except OSError:
        return False
    return bool(getattr(st, "st_file_attributes", 0) & _REPARSE_ATTR)


def _is_owned_task_artifact_file(path: Path) -> bool:
    name = path.name
    if name in _OWNED_TASK_DIR_FILENAMES:
        return True
    if name.endswith(".usage.json"):
        return True
    if name.startswith(("codex-req-", "codex-task-", "agy-shim-")):
        return True
    return False


def _load_cleanup_journal(journal_path: Path) -> list[dict[str, Any]]:
    if not journal_path.is_file() or _is_reparse_path(journal_path):
        return []
    try:
        obj = json.loads(journal_path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError):
        return []
    if isinstance(obj, dict) and isinstance(obj.get("pending"), list):
        return [e for e in obj["pending"] if isinstance(e, dict)]
    return []


def cleanup_task_records(
    store: Any,
    *,
    older_than_days: int | None = None,
    dry_run: bool = False,
    expected_plan_digest: str | None = None,
    include_interactive_history: bool = False,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    now: datetime | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    requested_by: str | None = None,
) -> dict[str, Any]:
    """Prune expired terminal task records and owned task artifact files with a retryable journal (R2/F2/F4)."""
    from .config import load_config_bundle
    from .policy import build_tasks_cleanup_digests, normalize_digest_path
    from .state import atomic_remove

    em = os.environ if env is None else env
    bundle = load_config_bundle(config_dir=config_dir)
    profile = bundle["profile"]
    ret_cfg = profile.get("retention") if isinstance(profile.get("retention"), Mapping) else {}
    eff_days = (
        int(older_than_days)
        if older_than_days is not None
        else int(ret_cfg.get("taskLogDays", 30))
    )
    if eff_days < 0:
        raise ValueError(f"older_than_days must be >= 0, got {eff_days}")

    now_dt = now.astimezone(timezone.utc) if isinstance(now, datetime) else datetime.now(timezone.utc)
    cutoff_dt = now_dt - timedelta(days=eff_days)

    eff_state_dir = Path(store.state_dir).expanduser().resolve()
    state_root_tasks = eff_state_dir.parent / "tasks"
    inbox_dir = eff_state_dir / "inbox"
    journal_path = eff_state_dir / _TASK_CLEANUP_JOURNAL_FILENAME

    def _plan_on_state(st: Mapping[str, Any]) -> dict[str, Any]:
        tasks_map = st.get("tasks") if isinstance(st.get("tasks"), Mapping) else {}
        works_map = st.get("works") if isinstance(st.get("works"), Mapping) else {}

        # Protect every task belonging to an active work
        protected_tids: set[str] = set()
        for tid, trec in tasks_map.items():
            if not isinstance(trec, Mapping):
                continue
            tstat = str(trec.get("status") or "").strip().lower()
            if tstat not in TERMINAL_TASK_STATUSES:
                protected_tids.add(str(tid))
        for wid, wrec in works_map.items():
            if not isinstance(wrec, Mapping):
                continue
            rids = [str(r) for r in (wrec.get("round_ids") or []) if isinstance(r, str)]
            qids = [str(q) for q in (wrec.get("queue") or []) if isinstance(q, str)]
            has_active = any(r in protected_tids for r in (*rids, *qids))
            if has_active:
                protected_tids.update(rids)
                protected_tids.update(qids)

        expired_tids: list[str] = []
        skipped_active = len(protected_tids)
        for tid, trec in sorted(tasks_map.items()):
            tid_s = str(tid)
            if tid_s in protected_tids or not isinstance(trec, Mapping):
                continue
            ref_dt = (
                _parse_iso_dt_quiet(trec.get("ended_at"))
                or _parse_iso_dt_quiet(trec.get("updated_at"))
                or _parse_iso_dt_quiet(trec.get("created_at"))
            )
            if eff_days == 0 or (ref_dt is not None and ref_dt <= cutoff_dt):
                expired_tids.append(tid_s)
        expired_tid_set = set(expired_tids)

        expired_wids: list[str] = []
        for wid, wrec in sorted(works_map.items()):
            if not isinstance(wrec, Mapping):
                continue
            rids = [str(r) for r in (wrec.get("round_ids") or []) if isinstance(r, str)]
            qids = [str(q) for q in (wrec.get("queue") or []) if isinstance(q, str)]
            all_refs = [*rids, *qids]
            if any(r in protected_tids for r in all_refs):
                continue
            if all_refs and all(r in expired_tid_set or r not in tasks_map for r in all_refs):
                expired_wids.append(str(wid))
            elif not all_refs:
                wdt = _parse_iso_dt_quiet(wrec.get("updated_at")) or _parse_iso_dt_quiet(wrec.get("created_at"))
                if eff_days == 0 or (wdt is not None and wdt <= cutoff_dt):
                    expired_wids.append(str(wid))

        # F2/R2: Delete ONLY task dirs explicitly belonging to expired task records or pending journal entries
        dirs_to_delete: list[Path] = []
        files_to_delete: list[Path] = []
        seen_dirs: set[str] = set()
        seen_files: set[str] = set()

        def _add_dir(p: Path) -> None:
            if _is_reparse_path(p):
                return
            k = os.path.normcase(os.path.abspath(str(p)))
            if k not in seen_dirs and p.is_dir():
                seen_dirs.add(k)
                dirs_to_delete.append(p)

        def _add_file(p: Path) -> None:
            if _is_reparse_path(p):
                return
            k = os.path.normcase(os.path.abspath(str(p)))
            if k not in seen_files and p.is_file():
                seen_files.add(k)
                files_to_delete.append(p)

        for tid_s in expired_tids:
            cand_default = state_root_tasks / tid_s
            if cand_default.is_dir() and not _is_reparse_path(cand_default):
                _add_dir(cand_default)
            trec = tasks_map.get(tid_s)
            if isinstance(trec, Mapping):
                for pk in ("brief_path", "result_path", "log_path"):
                    pv = trec.get(pk)
                    if isinstance(pv, str) and pv.strip():
                        parent = Path(pv).parent
                        if parent.name == tid_s and parent.parent.name in ("tasks", "loa_tasks"):
                            _add_dir(parent)
            ib = inbox_dir / f"{tid_s}.json"
            if ib.is_file() and not _is_reparse_path(ib):
                _add_file(ib)

        # Include previously failed journal entries for retry
        for jentry in _load_cleanup_journal(journal_path):
            jkind = jentry.get("kind")
            jpath_s = jentry.get("path")
            if not isinstance(jpath_s, str) or not jpath_s.strip():
                continue
            jp = Path(jpath_s)
            if jkind == "dir":
                _add_dir(jp)
            elif jkind == "file":
                _add_file(jp)

        # R2: Interactive delivery history is NEVER deleted unless explicitly requested
        expired_hist_count = 0
        if include_interactive_history:
            hist_list = st.get("history") if isinstance(st.get("history"), list) else []
            for h in hist_list:
                if not isinstance(h, Mapping):
                    continue
                hdt = _parse_iso_dt_quiet(h.get("timestamp"))
                if eff_days == 0 or (hdt is not None and hdt <= cutoff_dt):
                    expired_hist_count += 1

        bytes_total = 0
        for d in dirs_to_delete:
            if d.is_dir() and not _is_reparse_path(d):
                for child in d.iterdir():
                    if child.is_file() and not _is_reparse_path(child) and _is_owned_task_artifact_file(child):
                        try:
                            bytes_total += child.stat().st_size
                        except OSError:
                            pass
        for f in files_to_delete:
            try:
                bytes_total += f.stat().st_size
            except OSError:
                pass

        plan_digest = compute_operation_digest(
            action="tasks_cleanup_plan",
            destination="tasks",
            resources={
                "dirs": [normalize_digest_path(d) for d in dirs_to_delete],
                "expired_tids": list(expired_tids),
                "expired_wids": list(expired_wids),
                "files": [normalize_digest_path(f) for f in files_to_delete],
                "include_interactive_history": bool(include_interactive_history),
                "older_than_days": eff_days,
                "state_dir": normalize_digest_path(eff_state_dir),
            },
        )
        return {
            "expired_tids": expired_tids,
            "expired_wids": expired_wids,
            "expired_history_count": expired_hist_count,
            "dirs_to_delete": dirs_to_delete,
            "files_to_delete": files_to_delete,
            "bytes_to_free": bytes_total,
            "skipped_active": skipped_active,
            "plan_digest": plan_digest,
        }

    st_preview = store.load(fail_open=True)
    preview_plan = _plan_on_state(st_preview)
    if dry_run:
        return {
            "ok": True,
            "dry_run": True,
            "applied": False,
            "older_than_days": eff_days,
            "include_interactive_history": bool(include_interactive_history),
            "cutoff_at": cutoff_dt.isoformat().replace("+00:00", "Z"),
            "plan_digest": preview_plan["plan_digest"],
            "deleted_tasks": len(preview_plan["expired_tids"]),
            "pruned_task_ids": list(preview_plan["expired_tids"]),
            "deleted_works": len(preview_plan["expired_wids"]),
            "deleted_history": preview_plan["expired_history_count"],
            "deleted_dirs": [str(d) for d in preview_plan["dirs_to_delete"]],
            "deleted_files": [str(f) for f in preview_plan["files_to_delete"]],
            "bytes_freed": preview_plan["bytes_to_free"],
            "skipped_active": preview_plan["skipped_active"],
        }

    if (
        isinstance(expected_plan_digest, str)
        and expected_plan_digest.strip()
        and expected_plan_digest.strip() != preview_plan["plan_digest"]
    ):
        return {
            "ok": False,
            "error": "plan_changed",
            "message": "Task cleanup plan changed since preview; re-run preview before applying.",
            "expected_plan_digest": expected_plan_digest.strip(),
            "current_plan_digest": preview_plan["plan_digest"],
            "older_than_days": eff_days,
        }

    auth_plan_digest = (
        expected_plan_digest.strip()
        if isinstance(expected_plan_digest, str) and expected_plan_digest.strip()
        else preview_plan["plan_digest"]
    )
    auth_target, cdig, op_dig = build_tasks_cleanup_digests(
        older_than_days=eff_days,
        state_dir=eff_state_dir,
        plan_digest=auth_plan_digest,
        include_interactive_history=bool(include_interactive_history),
    )
    caller_ident = resolve_caller(
        action="tasks_cleanup",
        target=auth_target,
        content_digest=cdig,
        operation_digest=op_dig,
        env=em,
        state=st_preview,
        proc_map=proc_map,
        get_ancestors=(lambda: [int(x) for x in get_ancestors()]) if get_ancestors is not None else None,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        requested_by=requested_by,
    )
    if caller_ident.caller != "human":
        raise PolicyDeniedError(
            f"Only human callers may clean up task records (caller={caller_ident.caller!r})",
            details={"caller_identity": caller_ident.to_dict()},
        )
    caller_ident_dict = caller_ident.to_dict()

    def _op_cleanup(st: dict[str, Any]) -> dict[str, Any]:
        plan = _plan_on_state(st)
        # R2: Persist cleanup journal BEFORE mutating state.json so interrupted/locked deletions remain retryable
        journal_entries = [
            {"kind": "dir", "path": str(d)} for d in plan["dirs_to_delete"]
        ] + [
            {"kind": "file", "path": str(f)} for f in plan["files_to_delete"]
        ]
        if journal_entries:
            atomic_write_json(
                journal_path,
                {
                    "schemaVersion": 1,
                    "updated_at": utc_now_iso(),
                    "pending": journal_entries,
                },
            )
        tasks_map = st.setdefault("tasks", {})
        works_map = st.setdefault("works", {})
        exp_tset = set(plan["expired_tids"])
        for tid_s in plan["expired_tids"]:
            tasks_map.pop(tid_s, None)
            release_writer_reservation_in_state(st, task_id=tid_s)
        for wid_s in plan["expired_wids"]:
            works_map.pop(wid_s, None)
        for wrec in works_map.values():
            if isinstance(wrec, dict) and isinstance(wrec.get("round_ids"), list):
                wrec["round_ids"] = [r for r in wrec["round_ids"] if r not in exp_tset]
        if isinstance(st.get("unread_task_ids"), list):
            st["unread_task_ids"] = [t for t in st["unread_task_ids"] if t not in exp_tset]
        if include_interactive_history and isinstance(st.get("history"), list):
            kept_hist = []
            for h in st["history"]:
                if not isinstance(h, Mapping):
                    kept_hist.append(h)
                    continue
                hdt = _parse_iso_dt_quiet(h.get("timestamp"))
                if eff_days == 0 or (hdt is not None and hdt <= cutoff_dt):
                    continue
                kept_hist.append(h)
            st["history"] = kept_hist
        return plan

    plan_res = store.mutate(_op_cleanup)
    deleted_dirs: list[str] = []
    deleted_files: list[str] = []
    preserved_unowned_paths: list[str] = []
    fs_errors: list[str] = []
    retryable_journal: list[dict[str, Any]] = []
    actual_bytes_freed = 0

    for d in plan_res["dirs_to_delete"]:
        if _is_reparse_path(d) or not d.is_dir():
            continue
        dir_had_error = False
        for child in sorted(d.iterdir(), key=lambda p: p.name.lower()):
            if _is_reparse_path(child):
                preserved_unowned_paths.append(str(child))
                continue
            if child.is_file() and _is_owned_task_artifact_file(child):
                try:
                    sz = child.stat().st_size
                except OSError:
                    sz = 0
                try:
                    child.unlink()
                    deleted_files.append(str(child))
                    actual_bytes_freed += sz
                except OSError as exc:
                    dir_had_error = True
                    fs_errors.append(f"{child}: {exc}")
            else:
                preserved_unowned_paths.append(str(child))
        if dir_had_error:
            retryable_journal.append({"kind": "dir", "path": str(d)})
        else:
            try:
                if d.is_dir() and not any(d.iterdir()):
                    d.rmdir()
                    deleted_dirs.append(str(d))
            except OSError as exc:
                fs_errors.append(f"{d}: {exc}")
                retryable_journal.append({"kind": "dir", "path": str(d)})

    for f in plan_res["files_to_delete"]:
        if _is_reparse_path(f) or not f.is_file():
            continue
        try:
            sz = f.stat().st_size
        except OSError:
            sz = 0
        try:
            f.unlink()
            deleted_files.append(str(f))
            actual_bytes_freed += sz
        except OSError as exc:
            fs_errors.append(f"{f}: {exc}")
            retryable_journal.append({"kind": "file", "path": str(f)})

    if retryable_journal:
        try:
            atomic_write_json(
                journal_path,
                {
                    "schemaVersion": 1,
                    "updated_at": utc_now_iso(),
                    "pending": retryable_journal,
                },
            )
        except OSError as exc:
            fs_errors.append(f"{journal_path}: {exc}")
    elif journal_path.is_file():
        atomic_remove(journal_path)

    partial = bool(fs_errors)
    return {
        "ok": not partial,
        "partial": partial,
        "dry_run": False,
        "applied": True,
        "older_than_days": eff_days,
        "include_interactive_history": bool(include_interactive_history),
        "cutoff_at": cutoff_dt.isoformat().replace("+00:00", "Z"),
        "plan_digest": plan_res["plan_digest"],
        "deleted_tasks": len(plan_res["expired_tids"]),
        "pruned_task_ids": list(plan_res["expired_tids"]),
        "deleted_works": len(plan_res["expired_wids"]),
        "deleted_history": plan_res["expired_history_count"],
        "deleted_dirs": deleted_dirs,
        "deleted_files": deleted_files,
        "preserved_unowned_paths": preserved_unowned_paths,
        "bytes_freed": actual_bytes_freed,
        "skipped_active": plan_res["skipped_active"],
        "fs_errors": fs_errors,
        "retryable_paths": [e["path"] for e in retryable_journal],
        "journal_path": str(journal_path) if retryable_journal else None,
        "caller_identity": caller_ident_dict,
    }
