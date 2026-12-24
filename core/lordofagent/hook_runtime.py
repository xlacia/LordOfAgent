"""Shared fail-open hook event runtime for Claude, Codex, and agy."""

from __future__ import annotations

import hashlib
import json
import math
import os
from pathlib import Path
import time
from typing import Any, Mapping, NamedTuple, Sequence

from .schema import (
    PACKING_MODES,
    SESSION_STATUSES,
    SUPPORTED_CLIS,
    TASK_CLIS,
    make_marker,
    make_session_key,
    mode_family_for,
    utc_now_iso,
)
from .state import StateLock, StateStore, atomic_write_json

_VALID_POLICY_CALLERS: tuple[str, ...] = (
    "human",
    "claude",
    "codex",
    "agy",
    "unknown",
)
_RECEIPT_TEXT_VERIFYING = "提交待核对…"
_CLAUDE_HARD_LIMIT = 10_000
_CODEX_HARD_LIMIT = 10_000
_AGY_WRAPPER_OVERHEAD_BYTES = 245
_AGY_HARD_LIMIT_BYTES = 48 * 1024


def _is_containment_error(exc: BaseException) -> bool:
    """Return True when exc is a confined-loader security error that must never be swallowed."""
    return (
        type(exc).__name__ == "_CoreContainmentError"
        or bool(getattr(exc, "_is_loa_containment_error", False))
    )


def _is_over_budget_local(target_cli: str, text: str) -> bool:
    """Mirror budget.measure_text(target_cli, text).over_budget without importing budget.py."""
    if target_cli == "claude":
        return len(text) > _CLAUDE_HARD_LIMIT
    if target_cli == "codex":
        ascii_chars = sum(1 for ch in text if ord(ch) < 128)
        non_ascii = len(text) - ascii_chars
        return (math.ceil(ascii_chars / 4) + non_ascii) > _CODEX_HARD_LIMIT
    if target_cli == "agy":
        return (len(text.encode("utf-8")) + _AGY_WRAPPER_OVERHEAD_BYTES) > _AGY_HARD_LIMIT_BYTES
    raise ValueError(f"Unsupported CLI: {target_cli!r}")


def _upsert_session_in_state_local(
    state: dict[str, Any],
    *,
    cli: str,
    session_id: str,
    transcript_path: str | None = None,
    cwd: str | None = None,
    status: str | None = None,
    turn_count: int | None = None,
    turn_id: str | None = None,
    last_event_name: str | None = None,
    last_event_at: str | None = None,
    extra: dict[str, Any] | None = None,
    now: str | None = None,
) -> dict[str, Any]:
    """Mirror binding.upsert_session_in_state (label=None) without importing binding.py."""
    session_key = make_session_key(cli, session_id)
    if status is not None and status not in SESSION_STATUSES:
        raise ValueError(f"Unsupported session status {status!r}")
    ts = now or utc_now_iso()
    sessions = state.setdefault("sessions", {})
    existing = sessions.get(session_key)
    if isinstance(existing, dict):
        sess = existing
        sess.setdefault("claim_seq", 0)
        sess.setdefault("status_seq", 0)
        sess.setdefault("submit_seq", 0)
        if not isinstance(sess.get("recent_submits"), list):
            sess["recent_submits"] = []
        if not isinstance(sess.get("completed_turn_ids"), list):
            sess["completed_turn_ids"] = []
        sess.setdefault("active_turn_id", None)
        sess.setdefault("active_turn_number", None)
        sess.setdefault("active_turn_prompt_digest", None)
    else:
        sess = {
            "session_key": session_key,
            "cli": cli,
            "session_id": session_id.strip(),
            "label": session_id.strip()[:8],
            "transcript_path": transcript_path,
            "cwd": cwd,
            "term_id": None,
            "binding_state": "unbound",
            "status": status or "idle",
            "turn_count": int(turn_count or 0),
            "turn_id": turn_id,
            "active_turn_id": None,
            "active_turn_number": None,
            "active_turn_prompt_digest": None,
            "claim_seq": 0,
            "status_seq": 0,
            "submit_seq": 0,
            "recent_submits": [],
            "completed_turn_ids": [],
            "unseen_reply": (status == "your_turn"),
            "approval_pending": (status == "waiting_for_approval"),
            "approval_summary": None,
            "approval_since": ts if status == "waiting_for_approval" else None,
            "compacted": False,
            "compacted_at": None,
            "closed": (status == "closed"),
            "last_event_name": last_event_name,
            "last_event_at": last_event_at,
            "created_at": ts,
            "updated_at": ts,
            "extra": dict(extra or {}),
        }
        sessions[session_key] = sess

    if transcript_path is not None:
        sess["transcript_path"] = transcript_path
    if cwd is not None:
        sess["cwd"] = cwd
    if status is not None:
        sess["status"] = status
        sess["unseen_reply"] = status == "your_turn"
        sess["approval_pending"] = status == "waiting_for_approval"
        if status == "waiting_for_approval" and not sess.get("approval_since"):
            sess["approval_since"] = ts
        elif status != "waiting_for_approval":
            sess["approval_since"] = None
        if status == "closed":
            sess["closed"] = True
    if turn_count is not None:
        sess["turn_count"] = int(turn_count)
    if turn_id is not None:
        sess["turn_id"] = turn_id
    if last_event_name is not None:
        sess["last_event_name"] = last_event_name
    if last_event_at is not None:
        sess["last_event_at"] = last_event_at
    if extra:
        sess.setdefault("extra", {}).update(extra)
    sess["updated_at"] = ts
    return sess


def _is_live_loa_interactive_session_local(
    state: dict[str, Any],
    sess: dict[str, Any] | None,
) -> bool:
    """Mirror binding.is_live_loa_interactive_session without importing binding.py."""
    if not isinstance(sess, dict) or sess.get("closed"):
        return False
    tid_task = sess.get("task_id")
    if isinstance(tid_task, str) and tid_task.strip():
        tasks_map = state.get("tasks")
        linked = tasks_map.get(tid_task.strip()) if isinstance(tasks_map, dict) else None
        if isinstance(linked, dict) and linked.get("status") in (
            "queued",
            "running",
            "waiting_approval",
            "waiting_user",
        ):
            return False
    if sess.get("parent_session_key"):
        return False
    extra = sess.get("extra")
    if isinstance(extra, dict):
        if extra.get("parent_conversation_id"):
            return False
        rcid = extra.get("root_conversation_id")
        sid = sess.get("session_id")
        if (
            sess.get("cli") == "agy"
            and isinstance(rcid, str)
            and rcid.strip()
            and isinstance(sid, str)
            and sid.strip()
            and rcid.strip() != sid.strip()
        ):
            return False

    skey = sess.get("session_key")
    terminals = state.get("terminals")
    if isinstance(terminals, dict):
        tid = sess.get("term_id")
        if isinstance(tid, str) and tid.strip():
            term = terminals.get(tid.strip())
            if (
                isinstance(term, dict)
                and not term.get("closed")
                and term.get("binding_state") == "locked"
                and term.get("session_key") == skey
            ):
                return True
        reopen_tid = sess.get("reopen_term_id")
        if isinstance(reopen_tid, str) and reopen_tid.strip():
            rterm = terminals.get(reopen_tid.strip())
            if (
                isinstance(rterm, dict)
                and not rterm.get("closed")
                and rterm.get("created_by_hub")
                and rterm.get("binding_state") == "pending_reopen"
                and rterm.get("reopen_state") == "pending"
                and rterm.get("expected_session_key") == skey
            ):
                return True
    return False


def _validate_claimable_batch_local(
    batch: Any,
    *,
    expected_target_key: str,
    expected_cli: str,
    bound_term_id: str | None = None,
) -> tuple[bool, str]:
    """Mirror batch.validate_claimable_batch using only schema constants."""
    if not isinstance(batch, dict):
        return False, ""
    if batch.get("status") != "staged":
        return False, ""
    batch_id = batch.get("batch_id")
    if not isinstance(batch_id, str) or not batch_id.strip():
        return False, ""
    if not isinstance(expected_target_key, str) or not expected_target_key.strip():
        return False, ""
    if batch.get("target_key") != expected_target_key:
        return False, ""
    if batch.get("target_cli") != expected_cli:
        return False, ""
    batch_tid = batch.get("target_term_id")
    if batch_tid is not None:
        if not isinstance(batch_tid, str):
            return False, ""
        if bound_term_id is not None and batch_tid != bound_term_id:
            return False, ""
    mode_family = batch.get("mode_family")
    if mode_family not in ("normal", "review"):
        return False, ""
    items = batch.get("items")
    if not isinstance(items, list) or not items:
        return False, ""
    if mode_family == "review" and len(items) != 1:
        return False, ""

    seen_item_ids: set[str] = set()
    seen_markers: set[str] = set()
    for item in items:
        if not isinstance(item, dict):
            return False, ""
        if item.get("item_status") != "staged":
            return False, ""
        item_id = item.get("item_id")
        if not isinstance(item_id, str) or not item_id.strip():
            return False, ""
        clean_iid = item_id.strip()
        if clean_iid in seen_item_ids:
            return False, ""
        seen_item_ids.add(clean_iid)
        try:
            expected_marker = make_marker(clean_iid)
        except ValueError:
            return False, ""
        marker = item.get("marker")
        if marker != expected_marker or marker in seen_markers:
            return False, ""
        seen_markers.add(marker)
        source_key = item.get("source_key")
        if not isinstance(source_key, str) or not source_key.strip():
            return False, ""
        mode = item.get("mode")
        if not isinstance(mode, str) or mode not in PACKING_MODES:
            return False, ""
        if mode_family_for(mode) != mode_family:
            return False, ""
        turns = item.get("turns")
        if (
            not isinstance(turns, list)
            or not turns
            or not all(type(t) is int and t >= 1 for t in turns)
        ):
            return False, ""
        rendered_item = item.get("rendered_text")
        if not isinstance(rendered_item, str) or not rendered_item.strip():
            return False, ""
        if not rendered_item.startswith(expected_marker):
            return False, ""

    rendered = "\n\n".join(
        str(item["rendered_text"])
        for item in items
        if isinstance(item, dict) and item.get("rendered_text")
    )
    if not rendered.strip():
        return False, ""
    if _is_over_budget_local(expected_cli, rendered):
        return False, ""
    return True, rendered


def _transcript_tail_complete_lazy(cli: str, transcript_path: str | None) -> bool:
    if not transcript_path or not str(transcript_path).strip():
        return False
    from .transcripts import transcript_tail_is_turn_complete

    return transcript_tail_is_turn_complete(cli, transcript_path)

_CLAUDE_ALLOWED_USER_ORIGINS = frozenset(
    {"user", "interactive", "human", "tui", "cli_user"}
)
_CLAUDE_AUTONOMOUS_BOOL_OR_ID_KEYS = (
    "is_sidechain",
    "isSidechain",
    "agent_id",
    "subagent_id",
    "parent_session_id",
    "scheduled_task_id",
    "cron_id",
    "trigger_id",
    "channel_id",
)
_CLAUDE_ORIGIN_KEYS = (
    "source",
    "origin",
    "prompt_source",
    "trigger",
    "initiator",
    "event_source",
)
_CLAUDE_DISALLOWED_PROMPT_PREFIXES = (
    "/",
    "<task-notification>",
    "<system-reminder>",
    "<scheduled-task",
    "<subagent",
    "<channel",
)
_CODEX_SUBAGENT_KEYS = (
    "is_subagent",
    "subagent",
    "subagent_id",
    "parent_session_id",
)
_HANDLED_EVENTS = frozenset(
    {
        "SessionStart",
        "UserPromptSubmit",
        "PreInvocation",
        "PostToolUse",
        "Stop",
        "StopFailure",
        "PermissionRequest",
        "Notification",
        "Interrupt",
        "PreCompact",
        "PostCompact",
    }
)


class _AbortNoWrite(Exception):
    """Internal signal to abort a state mutation cleanly without writing disk."""


class _NeedClaudeOriginCheck(Exception):
    """Internal signal to inspect Claude transcript turnOrigin outside StateLock."""


def _has_staged_batch_for_submit(
    state: Mapping[str, Any],
    *,
    session_key: str,
    env_map: Mapping[str, str],
) -> bool:
    batches = state.get("batches", {})
    if not isinstance(batches, Mapping):
        return False
    keys = [session_key]
    env_tid = str(env_map.get("CLI_HUB_TERM_ID") or "").strip()
    if env_tid:
        keys.append(f"term:{env_tid}")
        terminals = state.get("terminals", {})
        if isinstance(terminals, Mapping):
            term = terminals.get(env_tid)
            if (
                isinstance(term, Mapping)
                and term.get("binding_state") == "pending_reopen"
            ):
                exp_skey = term.get("expected_session_key")
                if isinstance(exp_skey, str) and exp_skey.strip():
                    keys.append(exp_skey.strip())
    for key in keys:
        batch = batches.get(key)
        if (
            isinstance(batch, Mapping)
            and batch.get("status") == "staged"
            and batch.get("items")
        ):
            return True
    return False


def _prompt_digest(text: str | None) -> str | None:
    if isinstance(text, str):
        clean = text.strip()
        if clean:
            return hashlib.sha256(clean.encode("utf-8")).hexdigest()[:32]
    return None


def _is_truthy_or_nonempty(val: Any) -> bool:
    if isinstance(val, str):
        return bool(val.strip())
    return bool(val)


def _extract_event_name(cli: str, payload: Mapping[str, Any]) -> str:
    if cli == "agy":
        raw = (
            payload.get("hookEventName")
            if "hookEventName" in payload
            else payload.get("hook_event_name")
        )
    else:
        raw = (
            payload.get("hook_event_name")
            if "hook_event_name" in payload
            else payload.get("event")
        )
    if not isinstance(raw, str):
        return ""
    return raw.strip()


def _extract_session_id(cli: str, payload: Mapping[str, Any]) -> str | None:
    if cli == "agy":
        cid = payload.get("conversationId")
        root_cid = payload.get("rootConversationId")
        if not isinstance(cid, str) or not isinstance(root_cid, str):
            return None
        clean_cid = cid.strip()
        clean_root = root_cid.strip()
        if not clean_cid or not clean_root or clean_cid != clean_root:
            return None
        return clean_root

    raw_sid = payload.get("session_id")
    if not isinstance(raw_sid, str):
        return None
    clean_sid = raw_sid.strip()
    return clean_sid or None


def _extract_transcript_path(cli: str, payload: Mapping[str, Any]) -> str | None:
    raw = (
        payload.get("transcriptPath") or payload.get("transcript_path")
        if cli == "agy"
        else payload.get("transcript_path")
    )
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return None


def _extract_cwd(payload: Mapping[str, Any]) -> str | None:
    raw = payload.get("cwd")
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    ws_paths = payload.get("workspacePaths")
    if isinstance(ws_paths, list) and ws_paths:
        first = ws_paths[0]
        if isinstance(first, str) and first.strip():
            return first.strip()
    return None


def _extract_turn_id(cli: str, payload: Mapping[str, Any]) -> str | None:
    if cli == "agy":
        return None
    raw = payload.get("turn_id")
    if raw is None:
        raw = payload.get("uuid")
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return None


def _extract_extra(cli: str, payload: Mapping[str, Any]) -> dict[str, Any]:
    extra: dict[str, Any] = {}
    model = payload.get("modelName") if cli == "agy" else payload.get("model")
    if isinstance(model, str) and model.strip():
        extra["model"] = model.strip()
    if cli == "agy":
        root_cid = payload.get("rootConversationId")
        if isinstance(root_cid, str) and root_cid.strip():
            extra["root_conversation_id"] = root_cid.strip()
    return extra


def _normalize_fs_path(raw: str, *, require_abs: bool = False) -> str:
    s = raw.strip()
    if not s:
        return ""
    if s.startswith("\\\\?\\UNC\\") or s.startswith("//?/UNC/"):
        s = "\\\\" + s[8:]
    elif s.startswith("\\\\?\\") or s.startswith("//?/"):
        s = s[4:]
    if require_abs and not os.path.isabs(s):
        return ""
    return os.path.normcase(os.path.normpath(os.path.abspath(s)))


def _resolve_codex_home(env_map: Mapping[str, str] | None = None) -> str:
    em = os.environ if env_map is None else env_map
    raw = em.get("CODEX_HOME")
    if isinstance(raw, str) and raw.strip():
        val = raw.strip()
        if "~" in val:
            val = os.path.expanduser(val)
        return val
    home = (
        (em.get("USERPROFILE") or em.get("HOME"))
        if os.name == "nt"
        else (em.get("HOME") or em.get("USERPROFILE"))
    )
    if isinstance(home, str) and home.strip():
        return os.path.join(home.strip(), ".codex")
    if env_map is not None:
        proc_codex = os.environ.get("CODEX_HOME", "").strip()
        if proc_codex:
            return os.path.expanduser(proc_codex) if "~" in proc_codex else proc_codex
    return os.path.join(os.path.expanduser("~"), ".codex")


def _is_codex_internal_task(
    payload: Mapping[str, Any], env_map: Mapping[str, str] | None = None
) -> bool:
    """Detect Codex internal memories* background tasks (null/empty transcript_path + memories* cwd)."""
    tpath = payload.get("transcript_path")
    if isinstance(tpath, str) and tpath.strip():
        return False
    cwd = payload.get("cwd")
    if not isinstance(cwd, str) or not cwd.strip():
        return False
    norm_cwd = _normalize_fs_path(cwd, require_abs=True)
    if not norm_cwd:
        return False
    norm_home = _normalize_fs_path(_resolve_codex_home(env_map), require_abs=False)
    if not norm_home:
        return False
    prefix = norm_home if norm_home.endswith(os.sep) else norm_home + os.sep
    if not norm_cwd.startswith(prefix):
        return False
    rel = norm_cwd[len(prefix):]
    if not rel:
        return False
    first_seg = rel.split(os.sep, 1)[0]
    return first_seg.lower().startswith("memories")


def _should_skip_submit(cli: str, payload: Mapping[str, Any]) -> bool:
    if cli == "agy":
        if "invocationNum" not in payload:
            return True
        raw_inv = payload.get("invocationNum")
        if type(raw_inv) is not int or raw_inv != 0:
            return True
        prompt = payload.get("lastUserInput")
        if not isinstance(prompt, str) or not prompt.strip():
            return True
        return prompt.lstrip().startswith("/")

    if cli == "claude":
        for key in _CLAUDE_AUTONOMOUS_BOOL_OR_ID_KEYS:
            if _is_truthy_or_nonempty(payload.get(key)):
                return True
        for key in _CLAUDE_ORIGIN_KEYS:
            if key in payload:
                val = payload[key]
                if not isinstance(val, str):
                    return True
                if val.strip().lower() not in _CLAUDE_ALLOWED_USER_ORIGINS:
                    return True
        prompt = payload.get("prompt")
        if not isinstance(prompt, str) or not prompt.strip():
            return True
        lowered = prompt.lstrip().lower()
        return any(lowered.startswith(prefix) for prefix in _CLAUDE_DISALLOWED_PROMPT_PREFIXES)

    # codex
    for key in _CODEX_SUBAGENT_KEYS:
        if _is_truthy_or_nonempty(payload.get(key)):
            return True
    prompt = payload.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        return True
    return prompt.lstrip().startswith("/")


def _is_permission_notification(payload: Mapping[str, Any]) -> bool:
    raw_ntype = payload.get("notification_type")
    raw_msg = payload.get("message")
    ntype = raw_ntype.strip().lower() if isinstance(raw_ntype, str) else ""
    msg = raw_msg.strip().lower() if isinstance(raw_msg, str) else ""
    return ntype == "permission_prompt" or "permission" in ntype or "permission" in msg


def _build_approval_summary(payload: Mapping[str, Any]) -> str:
    raw_tn = payload.get("tool_name")
    tool_name = raw_tn.strip() if isinstance(raw_tn, str) else ""
    tool_input = payload.get("tool_input")
    raw_msg = payload.get("message")
    if not isinstance(raw_msg, str):
        raw_msg = payload.get("title")
    message = raw_msg.strip() if isinstance(raw_msg, str) else ""
    if tool_name and isinstance(tool_input, dict):
        detail = (
            tool_input.get("command")
            or tool_input.get("file_path")
            or tool_input.get("path")
            or tool_input.get("description")
        )
        if isinstance(detail, str) and detail.strip():
            return f"{tool_name}: {detail.strip()[:80]}"
        return tool_name[:120]
    if tool_name:
        return tool_name[:120]
    if message:
        return message[:120]
    return "等待审批"


def _safe_transcript_meta(
    cli: str, transcript_path: str | None
) -> tuple[int, list[str], list[str | None]] | None:
    if not transcript_path:
        return None
    p = Path(transcript_path)
    if cli == "agy" and p.name == "transcript.jsonl":
        full_p = p.parent / "transcript_full.jsonl"
        if full_p.exists():
            p = full_p
    if not p.exists():
        return None
    try:
        from .transcripts import read_transcript

        turns = read_transcript(cli, p)
        return (
            len(turns),
            turns.turn_fingerprints,
            [t.turn_id for t in turns],
        )
    except Exception as exc:
        if _is_containment_error(exc):
            raise
        return None


def _safe_turn_count(cli: str, transcript_path: str | None) -> int | None:
    meta = _safe_transcript_meta(cli, transcript_path)
    return meta[0] if meta is not None else None


def _sync_session_rewind_in_state(
    state: dict[str, Any],
    session_key: str,
    sess: dict[str, Any],
    active_turn_fps: Sequence[str],
    *,
    active_turn_ids: Sequence[str | None] | None = None,
    completed_count: int | None = None,
    sync_forward: bool = True,
) -> bool:
    fps = [str(fp) if fp is not None else "" for fp in active_turn_fps]
    target_count = (
        len(fps) if completed_count is None else max(0, int(completed_count))
    )
    completed_fps = fps[:target_count]

    old_count = int(sess.get("turn_count") or 0)
    old_fps = sess.get("turn_fingerprints")
    rewound = target_count < old_count
    if not rewound and isinstance(old_fps, list):
        common = min(len(old_fps), len(completed_fps))
        if len(completed_fps) < len(old_fps) or any(
            old_fps[i] and completed_fps[i] and old_fps[i] != completed_fps[i]
            for i in range(common)
        ):
            rewound = True

    from .ledger import reconcile_source_rewind

    reconcile_res = reconcile_source_rewind(
        state,
        session_key,
        completed_fps,
        sync_on_no_diverge=sync_forward,
    )
    if rewound or reconcile_res["diverged"]:
        valid_tids = (
            {tid for tid in active_turn_ids if isinstance(tid, str) and tid}
            if active_turn_ids is not None
            else None
        )
        cur_atid = sess.get("active_turn_id")
        if cur_atid and valid_tids is not None and cur_atid not in valid_tids:
            sess["active_turn_id"] = None
            sess["active_turn_number"] = None
            sess["active_turn_prompt_digest"] = None
        cur_anum = sess.get("active_turn_number")
        if type(cur_anum) is int and cur_anum > target_count + 1:
            sess["active_turn_number"] = None
        recents = sess.get("recent_submits")
        if isinstance(recents, list):
            for entry in recents:
                if not isinstance(entry, dict) or entry.get("completed"):
                    continue
                etid = entry.get("turn_id")
                if etid and valid_tids is not None:
                    if etid not in valid_tids:
                        entry["completed"] = True
                elif rewound:
                    entry["completed"] = True
        ctids = sess.get("completed_turn_ids")
        if isinstance(ctids, list) and valid_tids is not None:
            sess["completed_turn_ids"] = [t for t in ctids if t in valid_tids]

    return bool(rewound or reconcile_res["diverged"])


def _format_task_inbox_notice_output(
    cli: str, unacked_count: int
) -> dict[str, Any] | None:
    notice = f"你有 {unacked_count} 条新消息，运行 hub task inbox"
    if cli == "agy":
        return {
            "injectSteps": [
                {
                    "systemMessage": {
                        "systemMessage": notice,
                        "metadata": {
                            "source": "lordofagent",
                            "kind": "task_inbox_notice",
                        },
                    }
                }
            ]
        }
    if cli == "codex":
        return {
            "hookSpecificOutput": {
                "hookEventName": "PostToolUse",
                "additionalContext": notice,
            }
        }
    return None


def _claim_task_inbox_notice(
    cli: str, task_id: str, store: StateStore
) -> dict[str, Any] | None:
    """Emit and atomically debounce one-line inbox notice for agy PreInvocation or codex PostToolUse."""
    if cli not in ("agy", "codex"):
        return None
    from .tasks import (
        _extract_notified_ids,
        _read_inbox_file_unlocked,
        _task_inbox_path,
    )

    try:
        inbox_path = _task_inbox_path(store.state_dir, task_id)
    except ValueError:
        return None
    if not inbox_path.is_file():
        return None

    pre_data = _read_inbox_file_unlocked(inbox_path)
    if not isinstance(pre_data, dict):
        return None
    pre_msgs = pre_data.get("messages")
    if not isinstance(pre_msgs, list):
        return None
    pre_unacked = [
        m for m in pre_msgs if isinstance(m, dict) and m.get("delivered_at") is None
    ]
    if not pre_unacked:
        return None
    pre_notified = set(_extract_notified_ids(pre_data))
    if not any(
        isinstance(m.get("message_id"), str)
        and m["message_id"].strip()
        and m["message_id"].strip() not in pre_notified
        for m in pre_unacked
    ):
        return None

    with StateLock(store.lock_path, timeout=store.lock_timeout):
        data = _read_inbox_file_unlocked(inbox_path)
        if not isinstance(data, dict):
            return None
        msgs = data.get("messages")
        if not isinstance(msgs, list):
            return None
        unacked = [
            m for m in msgs if isinstance(m, dict) and m.get("delivered_at") is None
        ]
        if not unacked:
            return None
        notified_list = _extract_notified_ids(data)
        notified_set = set(notified_list)
        new_ids: list[str] = []
        for m in unacked:
            raw_mid = m.get("message_id")
            if isinstance(raw_mid, str) and raw_mid.strip():
                mid = raw_mid.strip()
                if mid not in notified_set and mid not in new_ids:
                    new_ids.append(mid)
        if not new_ids:
            return None
        data["notified_message_ids"] = notified_list + new_ids
        atomic_write_json(inbox_path, data)
        return _format_task_inbox_notice_output(cli, len(unacked))


def _handle_task_hook_event(
    *,
    cli: str,
    event_name: str,
    session_id: str,
    session_key: str,
    payload: Mapping[str, Any],
    store: StateStore,
    env_map: Mapping[str, str],
    env_task_id: str,
    transcript_path: str | None,
    cwd: str | None,
    turn_id: str | None,
    extra: dict[str, Any],
    is_submit: bool,
) -> dict[str, Any] | None:
    if cli not in TASK_CLIS:
        return None

    pre_meta: tuple[int, list[str], list[str | None]] | None = None
    pre_inspect: tuple[int, int, int, list[str], list[str | None]] | None = None
    hint_tpath = transcript_path

    if event_name == "SessionStart":
        pre_meta = _safe_transcript_meta(cli, transcript_path)
    elif is_submit or event_name in ("Stop", "Interrupt"):
        pre_snap = store.load(fail_open=True)
        if pre_snap.get("paused") is True:
            return None
        pre_sess = pre_snap.get("sessions", {}).get(session_key)
        if not hint_tpath and isinstance(pre_sess, dict):
            hint_tpath = pre_sess.get("transcript_path")
        if is_submit and hint_tpath and _transcript_exists(cli, hint_tpath):
            try:
                from .transcripts import inspect_transcript_state

                pre_inspect = inspect_transcript_state(cli, hint_tpath)
            except Exception as exc:
                if _is_containment_error(exc):
                    raise
                pre_inspect = None
        elif event_name in ("Stop", "Interrupt"):
            pre_meta = _safe_transcript_meta(cli, hint_tpath)

    approval_summary = (
        _build_approval_summary(payload)
        if event_name in ("PermissionRequest", "Notification")
        else None
    )
    from .binding import upsert_session_in_state
    from .tasks import (
        link_session_to_task_in_state,
        mark_task_read_in_state,
        mark_task_unread_in_state,
        normalize_cli_home,
    )

    resolved_cli_home = normalize_cli_home(
        cli,
        transcript_path=transcript_path or hint_tpath,
        env=env_map,
    )

    def _op_task(state: dict[str, Any]) -> None:
        if state.get("paused") is True:
            raise _AbortNoWrite()
        now = utc_now_iso()
        tasks = state.get("tasks")
        task: dict[str, Any] | None = (
            tasks.get(env_task_id)
            if isinstance(tasks, dict) and isinstance(tasks.get(env_task_id), dict)
            else None
        )
        sess: dict[str, Any]
        if task is not None and task.get("cli") == cli:
            link_res = link_session_to_task_in_state(
                state,
                task_id=env_task_id,
                cli=cli,
                native_session_id=session_id,
                cli_home=resolved_cli_home,
                transcript_path=transcript_path,
                cwd=cwd,
                now=now,
            )
            sess = link_res["session"]
            if extra:
                sess.setdefault("extra", {}).update(extra)
        else:
            sess = upsert_session_in_state(
                state,
                cli=cli,
                session_id=session_id,
                transcript_path=transcript_path,
                cwd=cwd,
                extra=extra,
                now=now,
            )
            sess["task_id"] = env_task_id
            sess["term_id"] = None
            sess["binding_state"] = "unbound"
            if resolved_cli_home is not None:
                sess["cli_home"] = resolved_cli_home

        sess["closed"] = False
        if event_name == "SessionStart":
            sess["status"] = "idle"
            sess["unseen_reply"] = False
            sess["approval_pending"] = False
            sess["approval_summary"] = None
            sess["approval_since"] = None
            sess["last_event_name"] = "SessionStart"
            sess["last_event_at"] = now
            if pre_meta is not None:
                _sync_session_rewind_in_state(
                    state,
                    session_key,
                    sess,
                    pre_meta[1],
                    active_turn_ids=pre_meta[2],
                    completed_count=pre_meta[0],
                )
        elif is_submit:
            sess["status"] = "running"
            sess["unseen_reply"] = False
            sess["approval_pending"] = False
            sess["approval_summary"] = None
            sess["approval_since"] = None
            sess["last_event_name"] = event_name
            sess["last_event_at"] = now
            eff_tpath = sess.get("transcript_path")
            if pre_inspect is not None and eff_tpath == hint_tpath:
                _sync_session_rewind_in_state(
                    state,
                    session_key,
                    sess,
                    pre_inspect[3],
                    active_turn_ids=pre_inspect[4],
                    completed_count=pre_inspect[0],
                    sync_forward=False,
                )
                sess["active_turn_number"] = pre_inspect[2]
            else:
                sess["active_turn_number"] = int(sess.get("turn_count") or 0) + 1
            sess["active_turn_id"] = turn_id
            sess["turn_id"] = turn_id
            if task is not None and task.get("status") in ("queued", "waiting_approval"):
                prev_task_status = task.get("status")
                task["status"] = "running"
                task["writer"] = "task"
                task["sub_state"] = "waiting_child" if task.get("waiting_on") else None
                if not task.get("started_at"):
                    task["started_at"] = now
                task["updated_at"] = now
                if prev_task_status == "waiting_approval":
                    mark_task_read_in_state(state, env_task_id)
        elif event_name in ("PermissionRequest", "Notification"):
            sess["status"] = "waiting_for_approval"
            sess["unseen_reply"] = False
            sess["approval_pending"] = True
            sess["approval_summary"] = approval_summary
            if not sess.get("approval_since"):
                sess["approval_since"] = now
            sess["last_event_name"] = event_name
            sess["last_event_at"] = now
            if task is not None and task.get("status") == "running":
                task["status"] = "waiting_approval"
                task["writer"] = "task"
                task["sub_state"] = "waiting_approval"
                task["updated_at"] = now
                mark_task_unread_in_state(
                    state,
                    env_task_id,
                    event_status="waiting_approval",
                    now=now,
                )
        elif event_name in ("Stop", "Interrupt"):
            sess["status"] = "idle"
            sess["unseen_reply"] = False
            sess["approval_pending"] = False
            sess["approval_summary"] = None
            sess["approval_since"] = None
            sess["active_turn_id"] = None
            sess["active_turn_number"] = None
            sess["active_turn_prompt_digest"] = None
            sess.pop("active_turn_prompt", None)
            sess["last_event_name"] = event_name
            sess["last_event_at"] = now
            if pre_meta is not None:
                _sync_session_rewind_in_state(
                    state,
                    session_key,
                    sess,
                    pre_meta[1],
                    active_turn_ids=pre_meta[2],
                    completed_count=pre_meta[0],
                )
            if task is not None and task.get("status") == "waiting_approval":
                task["status"] = "running"
                task["writer"] = "task"
                task["sub_state"] = "waiting_child" if task.get("waiting_on") else None
                task["updated_at"] = now
                mark_task_read_in_state(state, env_task_id)
        elif event_name in ("PreCompact", "PostCompact"):
            from .ledger import mark_target_compacted

            sess["last_event_name"] = event_name
            sess["last_event_at"] = now
            mark_target_compacted(state, session_key, now)

        sess["updated_at"] = now

    try:
        store.mutate(_op_task)
    except _AbortNoWrite:
        return None
    if cli == "agy" and event_name == "PreInvocation":
        return _claim_task_inbox_notice(cli, env_task_id, store)
    return None


def _transcript_exists(cli: str, transcript_path: str | None) -> bool:
    if not transcript_path:
        return False
    p = Path(transcript_path)
    if cli == "agy" and p.name == "transcript.jsonl":
        full_p = p.parent / "transcript_full.jsonl"
        if full_p.exists():
            return True
    return p.exists()


def _is_paused_flag_fresh(store: StateStore) -> bool:
    paused_path = store.paused_flag_path
    try:
        p_stat = os.stat(paused_path)
    except FileNotFoundError:
        return False
    except OSError:
        return False
    try:
        s_stat = os.stat(store.state_path)
    except FileNotFoundError:
        return True
    except OSError:
        return True
    return p_stat.st_mtime_ns >= s_stat.st_mtime_ns


def _clear_stale_closed_term(state: dict[str, Any], sess: dict[str, Any]) -> None:
    cur_tid = sess.get("term_id")
    if not cur_tid:
        return
    cur_term = state.get("terminals", {}).get(cur_tid)
    if not isinstance(cur_term, dict) or cur_term.get("closed"):
        sess["term_id"] = None
        sess["binding_state"] = "unbound"


def _reopen_session(state: dict[str, Any], sess: dict[str, Any]) -> None:
    _clear_stale_closed_term(state, sess)
    sess["closed"] = False
    if sess.get("status") == "closed":
        sess["status"] = "idle"


def _terminal_pid_candidates(term: Mapping[str, Any]) -> list[tuple[int, Any]]:
    candidates: list[tuple[int, Any]] = []
    seen_pairs: set[tuple[int, Any]] = set()
    for pid_key, ms_key in (
        ("shell_pid", "shell_pid_started_at_ms"),
        ("wrapper_pid", "wrapper_started_at_ms"),
        ("cli_pid", "cli_pid_started_at_ms"),
    ):
        raw_pid = term.get(pid_key)
        if raw_pid is None or isinstance(raw_pid, bool):
            continue
        try:
            pid_int = int(raw_pid)
        except (TypeError, ValueError):
            continue
        ms_val = term.get(ms_key)
        pair = (pid_int, ms_val)
        if pair not in seen_pairs:
            seen_pairs.add(pair)
            candidates.append(pair)
    return candidates


def _is_valid_terminal_ancestor(
    term: Mapping[str, Any],
    get_ancestors: Any,
) -> bool:
    candidates = _terminal_pid_candidates(term)
    if not candidates:
        return False
    return any(
        _is_valid_shell_pid_ancestor(
            pid_val,
            get_ancestors,
            expected_started_at_ms=started_val,
        )
        for pid_val, started_val in candidates
    )


def _is_valid_shell_pid_ancestor(
    shell_pid: Any,
    get_ancestors: Any,
    *,
    expected_started_at_ms: Any = None,
) -> bool:
    if shell_pid is None or isinstance(shell_pid, bool):
        return False
    try:
        spid = int(shell_pid)
    except (TypeError, ValueError):
        return False
    if spid <= 0:
        return False
    ancestors = get_ancestors()
    if not (bool(ancestors) and spid in ancestors):
        return False
    if expected_started_at_ms is not None:
        if type(expected_started_at_ms) is not int or expected_started_at_ms <= 0:
            return False
        if os.name == "nt":
            from .proc_win import get_process_start_time_ms

            actual_ms = get_process_start_time_ms(spid)
            if actual_ms is None or abs(actual_ms - expected_started_at_ms) > 1000:
                return False
    return True


def _has_other_live_owner(
    terminals: Mapping[str, Any],
    *,
    session_key: str,
    exclude_term_id: str,
    existing_sess: Mapping[str, Any] | None,
    cli: str | None = None,
) -> bool:
    # A user shell whose CLI already exited owns nothing (same rule as check_writer).
    def exited(term: Mapping[str, Any]) -> bool:
        if cli is None:
            return False
        from .tasks import cli_exited_in_terminal

        return cli_exited_in_terminal(term, cli)

    if isinstance(existing_sess, Mapping):
        owner_tid = existing_sess.get("term_id")
        if owner_tid and owner_tid != exclude_term_id:
            owner_term = terminals.get(owner_tid)
            if (
                isinstance(owner_term, Mapping)
                and not owner_term.get("closed")
                and owner_term.get("session_key") == session_key
                and not exited(owner_term)
            ):
                return True
    for other_tid, other_term in terminals.items():
        if other_tid == exclude_term_id or not isinstance(other_term, Mapping):
            continue
        if (
            not other_term.get("closed")
            and other_term.get("session_key") == session_key
            and other_term.get("binding_state") == "locked"
            and not exited(other_term)
        ):
            return True
    return False


def _claude_live_rebind_allowed(cli: str, env_map: Mapping[str, str]) -> bool:
    """Live-evidence rebind applies to Claude user runs only, never task runs."""
    return cli == "claude" and not str(env_map.get("LORDOFAGENT_TASK_ID") or "").strip()


def _has_live_ancestor_user_terminal(
    terminals: Mapping[str, Any], *, cli: str, session_key: str, get_ancestors: Any
) -> bool:
    ancestors = get_ancestors()
    if not ancestors:
        return False
    return any(
        isinstance(t, dict)
        and not t.get("closed")
        and not t.get("created_by_hub")
        and t.get("cli") in (None, cli)
        and t.get("session_key") != session_key
        and _is_valid_shell_pid_ancestor(
            t.get("shell_pid"),
            lambda: ancestors,
            expected_started_at_ms=t.get("shell_pid_started_at_ms"),
        )
        for t in terminals.values()
    )


def _preflight_origin_in_state(
    state: dict[str, Any],
    *,
    cli: str,
    session_key: str,
    existing_sess: dict[str, Any] | None,
    env_map: Mapping[str, str],
    get_ancestors: Any,
    require_env_on_hub_session: bool = True,
    allow_pending_reopen: bool = False,
) -> tuple[bool, str | None, str | None]:
    """Validate terminal origin and exclusive live ownership BEFORE mutating status."""
    env_tid = str(env_map.get("CLI_HUB_TERM_ID") or "").strip()
    terminals = state.get("terminals", {})

    if env_tid:
        term = terminals.get(env_tid)
        if not isinstance(term, dict) or term.get("closed"):
            return False, "closed_or_missing_term", env_tid
        term_cli = term.get("cli")
        term_bstate = term.get("binding_state")

        if term_bstate == "pending_reopen":
            if not allow_pending_reopen:
                return False, "pending_reopen", env_tid
            if term.get("reopen_state") != "pending":
                return False, "reopen_unconfirmed", env_tid
            if not _terminal_pid_candidates(term):
                return False, "pending_reopen_missing_shell_pid", env_tid
            if not _is_valid_terminal_ancestor(term, get_ancestors):
                return False, "pending_reopen_shell_pid_mismatch", env_tid
            expected_skey = term.get("expected_session_key")
            if session_key != expected_skey or term_cli != cli:
                return False, "reopen_session_mismatch", env_tid
            expected_sess = state.get("sessions", {}).get(expected_skey)
            if _has_other_live_owner(
                terminals,
                cli=cli,
                session_key=session_key,
                exclude_term_id=env_tid,
                existing_sess=expected_sess if isinstance(expected_sess, dict) else existing_sess,
            ):
                return False, "live_takeover_rejected", env_tid
            return True, "pending_reopen_match", env_tid

        if term_cli is not None and term_cli != cli:
            return False, "cli_mismatch", env_tid
        if not _is_valid_terminal_ancestor(term, get_ancestors):
            return False, "shell_pid_mismatch", env_tid

        existing_skey = term.get("session_key")
        if (
            term_bstate == "locked"
            and existing_skey
            and existing_skey != session_key
        ):
            if _claude_live_rebind_allowed(cli, env_map):
                return True, "live_rebind", env_tid
            return False, "foreign_locked_term", env_tid

        if existing_skey is None and term_bstate == "pending_first_turn":
            if not term.get("created_by_hub") or term_cli != cli:
                return False, "invalid_pending_term", env_tid
            if _has_other_live_owner(
                terminals,
                cli=cli,
                session_key=session_key,
                exclude_term_id=env_tid,
                existing_sess=existing_sess,
            ):
                return False, "live_takeover_rejected", env_tid
            return True, None, env_tid

        if existing_skey == session_key and term_bstate == "locked":
            if _has_other_live_owner(
                terminals,
                cli=cli,
                session_key=session_key,
                exclude_term_id=env_tid,
                existing_sess=existing_sess,
            ):
                return False, "live_takeover_rejected", env_tid
            return True, None, env_tid

        return False, "invalid_term_binding", env_tid

    def live_user_term() -> bool:
        return _claude_live_rebind_allowed(cli, env_map) and _has_live_ancestor_user_terminal(
            terminals, cli=cli, session_key=session_key, get_ancestors=get_ancestors
        )

    if (
        isinstance(existing_sess, dict)
        and existing_sess.get("binding_state") == "locked"
        and existing_sess.get("term_id")
    ):
        cur_tid = existing_sess["term_id"]
        cur_term = terminals.get(cur_tid)
        if (
            isinstance(cur_term, dict)
            and not cur_term.get("closed")
            and cur_term.get("session_key") == session_key
        ):
            bsource = cur_term.get("binding_source") or existing_sess.get(
                "binding_source"
            )
            if bsource is None:
                bsource = (
                    "hub_env"
                    if cur_term.get("created_by_hub")
                    else ("manual" if cli == "codex" else "auto_pid")
                )
            if bsource == "hub_env":
                if require_env_on_hub_session:
                    return False, "no_hub_env", cur_tid
            elif bsource == "auto_pid":
                if not _is_valid_terminal_ancestor(cur_term, get_ancestors):
                    if live_user_term():
                        return True, "live_rebind", None
                    return False, "shell_pid_mismatch", cur_tid
            elif bsource == "manual" and cli != "codex":
                if _terminal_pid_candidates(cur_term):
                    if not _is_valid_terminal_ancestor(cur_term, get_ancestors):
                        if live_user_term():
                            return True, "live_rebind", None
                        return False, "shell_pid_mismatch", cur_tid
    return True, None, None


def _handle_reopen_rejection(
    state: dict[str, Any],
    *,
    cli: str,
    session_id: str,
    session_key: str,
    existing_sess: dict[str, Any] | None,
    reason: str | None,
    term_id: str | None,
    on_submit: bool,
    now: str,
) -> None:
    term = state.get("terminals", {}).get(term_id) if term_id else None
    if reason == "pending_reopen_missing_shell_pid":
        if isinstance(term, dict):
            if on_submit:
                expected_skey = term.get("expected_session_key")
                exp_sess = (
                    state.get("sessions", {}).get(expected_skey)
                    if expected_skey
                    else None
                )
                if isinstance(exp_sess, dict):
                    exp_sess["last_unattached_notice"] = "本轮未附"
                    exp_sess["updated_at"] = now
            else:
                term["deferred_session_start"] = True
                term["updated_at"] = now
        return

    if reason == "pending_reopen_shell_pid_mismatch":
        if isinstance(term, dict):
            expected_skey = term.get("expected_session_key")
            exp_sess = (
                state.get("sessions", {}).get(expected_skey)
                if expected_skey
                else None
            )
            if isinstance(exp_sess, dict):
                if on_submit:
                    exp_sess["reopen_notice"] = "恢复未确认"
                    exp_sess["last_unattached_notice"] = "本轮未附"
                exp_sess.setdefault("extra", {})["shell_pid_mismatch_term_id"] = term_id
                exp_sess["updated_at"] = now
                return
        _record_rejected_origin(
            state,
            cli=cli,
            session_id=session_id,
            existing_sess=existing_sess,
            reason="shell_pid_mismatch",
            term_id=term_id,
            now=now,
        )
        return

    if (
        reason == "live_takeover_rejected"
        and term_id
        and isinstance(term, dict)
        and term.get("binding_state") == "pending_reopen"
    ):
        _mark_pending_reopen_takeover_rejected(
            state,
            term=term,
            term_id=term_id,
            existing_sess=existing_sess,
            on_submit=on_submit,
            now=now,
        )
        return

    if reason == "reopen_unconfirmed":
        if on_submit and isinstance(term, dict):
            expected_skey = term.get("expected_session_key")
            exp_sess = (
                state.get("sessions", {}).get(expected_skey)
                if expected_skey
                else None
            )
            if isinstance(exp_sess, dict) and session_key == expected_skey:
                exp_sess["last_unattached_notice"] = "本轮未附"
                exp_sess["updated_at"] = now
        return

    if reason == "reopen_session_mismatch" and term_id and isinstance(term, dict):
        from .binding import fail_reopen_mismatch_in_state

        expected_skey = str(term.get("expected_session_key") or "")
        fail_reopen_mismatch_in_state(
            state,
            term_id=term_id,
            expected_session_key=expected_skey,
            actual_session_key=session_key,
            on_submit=on_submit,
            now=now,
        )
        return

    _record_rejected_origin(
        state,
        cli=cli,
        session_id=session_id,
        existing_sess=existing_sess,
        reason=reason,
        term_id=term_id,
        now=now,
    )


def _mark_pending_reopen_takeover_rejected(
    state: dict[str, Any],
    *,
    term: dict[str, Any] | None,
    term_id: str,
    existing_sess: dict[str, Any] | None,
    on_submit: bool,
    now: str,
) -> None:
    exp_sess: dict[str, Any] | None = None
    if isinstance(term, dict):
        expected_skey = term.get("expected_session_key")
        if isinstance(expected_skey, str) and expected_skey:
            cand = state.get("sessions", {}).get(expected_skey)
            if isinstance(cand, dict):
                exp_sess = cand
        if term.get("binding_state") == "pending_reopen":
            term["reopen_state"] = "unconfirmed"
            term["reopen_reason"] = "live_takeover_rejected"
            term["deferred_session_start"] = False
            term["updated_at"] = now
    target_sess = exp_sess if exp_sess is not None else existing_sess
    if isinstance(target_sess, dict):
        target_sess["reopen_status"] = "unconfirmed"
        target_sess["reopen_notice"] = "恢复未确认"
        if target_sess.get("reopen_term_id") == term_id:
            target_sess["reopen_term_id"] = None
        if on_submit:
            target_sess["last_unattached_notice"] = "本轮未附"
        target_sess.setdefault("extra", {})["rejected_takeover_term_id"] = term_id
        target_sess["updated_at"] = now


def _confirm_pending_reopen_if_matched(
    state: dict[str, Any],
    *,
    reason: str | None,
    env_map: Mapping[str, str],
    session_key: str,
    existing_sess: dict[str, Any] | None,
    on_submit: bool,
    now: str,
    reconcile_status_from_transcript: bool = True,
    tail_turn_complete: bool | None = None,
) -> bool:
    if reason != "pending_reopen_match":
        return True
    env_tid = str(env_map.get("CLI_HUB_TERM_ID") or "").strip()
    if not env_tid:
        return False
    eff_reconcile = False if on_submit else bool(reconcile_status_from_transcript)
    from .binding import confirm_reopen_in_state

    conf_res = confirm_reopen_in_state(
        state,
        term_id=env_tid,
        session_key=session_key,
        now=now,
        reconcile_status_from_transcript=eff_reconcile,
        tail_turn_complete=tail_turn_complete if eff_reconcile else None,
    )
    if conf_res.get("ok"):
        return True
    if conf_res.get("error") == "live_takeover_rejected":
        _mark_pending_reopen_takeover_rejected(
            state,
            term=state.get("terminals", {}).get(env_tid),
            term_id=env_tid,
            existing_sess=existing_sess,
            on_submit=on_submit,
            now=now,
        )
    return False


def _record_rejected_origin(
    state: dict[str, Any],
    *,
    cli: str,
    session_id: str,
    existing_sess: dict[str, Any] | None,
    reason: str | None,
    term_id: str | None,
    now: str,
) -> None:
    if reason == "pending_reopen":
        return
    if isinstance(existing_sess, dict):
        extra_map = existing_sess.setdefault("extra", {})
        if reason == "live_takeover_rejected" and term_id:
            extra_map["rejected_takeover_term_id"] = term_id
        elif reason == "foreign_locked_term" and term_id:
            if existing_sess.get("term_id") == term_id:
                existing_sess["term_id"] = None
                existing_sess["binding_state"] = "unbound"
            extra_map["rejected_term_id"] = term_id
            extra_map["identity_mismatch_term_id"] = term_id
        elif reason == "shell_pid_mismatch" and term_id:
            extra_map["shell_pid_mismatch_term_id"] = term_id
        elif reason == "no_hub_env" and term_id:
            extra_map["rejected_no_hub_env"] = term_id
        elif term_id:
            extra_map["rejected_term_id"] = term_id
        existing_sess["updated_at"] = now
        return

    if reason == "foreign_locked_term" and term_id:
        _upsert_session_in_state_local(
            state,
            cli=cli,
            session_id=session_id,
            status="idle",
            extra={
                "rejected_term_id": term_id,
                "identity_mismatch_term_id": term_id,
            },
            now=now,
        )


def _reconcile_rejected_stop_in_state(
    sess: dict[str, Any] | None,
    *,
    cli: str,
    transcript_path: str | None,
    pre_tpath: str | None,
    pre_tail_ended: bool,
    now: str,
) -> None:
    if not isinstance(sess, dict) or sess.get("status") != "running":
        return
    cur_eff_tpath = transcript_path or sess.get("transcript_path")
    eff_tail_ended = (
        pre_tail_ended
        if cur_eff_tpath == pre_tpath
        else _transcript_tail_complete_lazy(cli, cur_eff_tpath)
    )
    if eff_tail_ended:
        from .binding import reconcile_running_session_from_transcript_in_state

        reconcile_running_session_from_transcript_in_state(
            sess,
            now=now,
            tail_turn_complete=True,
        )


def _resolve_binding_in_state(
    state: dict[str, Any],
    *,
    cli: str,
    session_key: str,
    sess: dict[str, Any],
    env_map: Mapping[str, str],
    get_ancestors: Any,
    now: str,
    allow_first_submit_lock: bool = False,
    allow_auto_pid_bind: bool = False,
    allow_reopen_on_live_event: bool = False,
    reconcile_status_from_transcript: bool | None = None,
    tail_turn_complete: bool | None = None,
) -> bool:
    """Resolve terminal-session binding with strict origin verification."""
    eff_reconcile = (
        (not allow_first_submit_lock)
        if reconcile_status_from_transcript is None
        else (False if allow_first_submit_lock else bool(reconcile_status_from_transcript))
    )
    eff_tail_complete = tail_turn_complete if eff_reconcile else None
    term_id = str(env_map.get("CLI_HUB_TERM_ID") or "").strip()
    if term_id:
        term = state.get("terminals", {}).get(term_id)
        if not isinstance(term, dict) or term.get("closed"):
            return False

        term_cli = term.get("cli")
        if term_cli is not None and term_cli != cli:
            return False

        if not _is_valid_terminal_ancestor(term, get_ancestors):
            sess.setdefault("extra", {})["shell_pid_mismatch_term_id"] = term_id
            return False

        existing_skey = term.get("session_key")
        term_bstate = term.get("binding_state")
        if (
            term_bstate == "locked"
            and existing_skey
            and existing_skey != session_key
        ):
            # Live evidence wins: the CLI verifiably running inside this
            # terminal reports `session_key` (in-place /resume, or a wrong manual binding), so the
            # terminal now belongs to it. Claude only (Codex/agy subagent threads carry their own
            # session ids); delegated task runs never rebind.
            if (
                cli == "claude"
                and allow_auto_pid_bind
                and not str(env_map.get("LORDOFAGENT_TASK_ID") or "").strip()
            ):
                from .binding import bind_session_in_state

                res = bind_session_in_state(
                    state,
                    term_id=term_id,
                    session_key=session_key,
                    binding_source="hub_env",
                    migrate_pre_staged=False,
                    now=now,
                    reconcile_status_from_transcript=eff_reconcile,
                    tail_turn_complete=eff_tail_complete,
                )
                if res.get("ok"):
                    sess.setdefault("extra", {})["live_rebind_from"] = existing_skey
                    sess["closed"] = False
                    return True
            # Preserve valid bindings on other terminals (SH-15); clear only broken self-pointer
            if sess.get("term_id") == term_id:
                sess["term_id"] = None
                sess["binding_state"] = "unbound"
            extra = sess.setdefault("extra", {})
            extra["rejected_term_id"] = term_id
            extra["identity_mismatch_term_id"] = term_id
            return False

        if term_bstate == "pending_reopen":
            if term.get("reopen_state") != "pending":
                return False
            expected_skey = term.get("expected_session_key")
            if session_key != expected_skey or term_cli != cli:
                return False
            from .binding import confirm_reopen_in_state

            res = confirm_reopen_in_state(
                state,
                term_id=term_id,
                session_key=session_key,
                now=now,
                reconcile_status_from_transcript=eff_reconcile,
                tail_turn_complete=eff_tail_complete,
            )
            if not res.get("ok"):
                if res.get("error") == "live_takeover_rejected":
                    sess.setdefault("extra", {})["rejected_takeover_term_id"] = term_id
                return False
            return True

        if existing_skey is None and term_bstate == "pending_first_turn":
            if not term.get("created_by_hub") or term_cli != cli:
                return False
            owner_tid = sess.get("term_id")
            owner_term = (
                state.get("terminals", {}).get(owner_tid)
                if owner_tid and owner_tid != term_id
                else None
            )
            if (
                isinstance(owner_term, dict)
                and not owner_term.get("closed")
                and owner_term.get("session_key") == session_key
            ):
                from .tasks import cli_exited_in_terminal

                if not cli_exited_in_terminal(owner_term, cli):
                    sess.setdefault("extra", {})["rejected_takeover_term_id"] = term_id
                    return False
            if not allow_first_submit_lock:
                sess.setdefault("extra", {})["observed_term_id"] = term_id
                if allow_reopen_on_live_event and sess.get("closed"):
                    _reopen_session(state, sess)
                return False
            from .binding import bind_session_in_state

            res = bind_session_in_state(
                state,
                term_id=term_id,
                session_key=session_key,
                binding_source="hub_env",
                migrate_pre_staged=True,
                now=now,
                reconcile_status_from_transcript=eff_reconcile,
                tail_turn_complete=eff_tail_complete,
            )
            if not res.get("ok"):
                extra = sess.setdefault("extra", {})
                extra["rejected_term_id"] = term_id
                extra["binding_migration_error"] = res.get("error")
                return False
            sess["closed"] = False
            return True

        if existing_skey == session_key and term_bstate == "locked":
            owner_tid = sess.get("term_id")
            owner_term = (
                state.get("terminals", {}).get(owner_tid)
                if owner_tid and owner_tid != term_id
                else None
            )
            if (
                isinstance(owner_term, dict)
                and not owner_term.get("closed")
                and owner_term.get("session_key") == session_key
            ):
                from .tasks import cli_exited_in_terminal

                if not cli_exited_in_terminal(owner_term, cli):
                    sess.setdefault("extra", {})["rejected_takeover_term_id"] = term_id
                    return False
            sess["term_id"] = term_id
            sess["binding_state"] = "locked"
            sess["binding_source"] = term.get("binding_source") or "hub_env"
            sess["closed"] = False
            return True

        return False

    # Without CLI_HUB_TERM_ID
    # Claude only: Codex/agy subagent threads report their own session ids from the same terminal.
    live_rebind_ok = cli == "claude" and not str(env_map.get("LORDOFAGENT_TASK_ID") or "").strip()
    cur_tid = sess.get("term_id")
    if sess.get("binding_state") == "locked" and cur_tid:
        cur_term = state.get("terminals", {}).get(cur_tid)
        if (
            not isinstance(cur_term, dict)
            or cur_term.get("closed")
            or cur_term.get("session_key") != session_key
        ):
            sess["term_id"] = None
            sess["binding_state"] = "unbound"
        else:
            bsource = cur_term.get("binding_source") or sess.get("binding_source")
            if bsource is None:
                bsource = (
                    "hub_env"
                    if cur_term.get("created_by_hub")
                    else ("manual" if cli == "codex" else "auto_pid")
                )
            if bsource == "hub_env":
                sess.setdefault("extra", {})["rejected_no_hub_env"] = cur_tid
                return False
            if bsource == "auto_pid":
                if _is_valid_terminal_ancestor(cur_term, get_ancestors):
                    sess["closed"] = False
                    return True
                # Bound elsewhere but running here: fall through to the live ancestor rebind.
                if not (allow_auto_pid_bind and live_rebind_ok):
                    return False
            elif bsource == "manual":
                if cli == "codex":
                    sess["closed"] = False
                    return True
                if _terminal_pid_candidates(cur_term):
                    if not _is_valid_terminal_ancestor(cur_term, get_ancestors):
                        if not (allow_auto_pid_bind and live_rebind_ok):
                            return False
                    else:
                        sess["closed"] = False
                        return True
                else:
                    sess["closed"] = False
                    return True
            else:
                return False

    if allow_reopen_on_live_event and sess.get("closed"):
        _reopen_session(state, sess)

    if cli == "codex":
        sess["term_id"] = None
        sess["binding_state"] = "unbound"
        return False

    if not allow_auto_pid_bind:
        return False

    ancestors = get_ancestors()
    if not ancestors:
        return False
    matches = [
        t
        for t in state.get("terminals", {}).values()
        if isinstance(t, dict)
        and not t.get("closed")
        and not t.get("created_by_hub")
        and t.get("binding_state") == "unbound"
        and t.get("session_key") is None
        and t.get("cli") in (None, cli)
        and _is_valid_shell_pid_ancestor(
            t.get("shell_pid"),
            lambda: ancestors,
            expected_started_at_ms=t.get("shell_pid_started_at_ms"),
        )
    ]
    if not matches and live_rebind_ok:
        # In-place session switch (/resume, /clear) inside the user's own terminal: the terminal
        # that is our ancestor is bound to the previous session; live evidence moves it here.
        matches = [
            t
            for t in state.get("terminals", {}).values()
            if isinstance(t, dict)
            and not t.get("closed")
            and not t.get("created_by_hub")
            and t.get("binding_state") == "locked"
            and t.get("session_key") not in (None, session_key)
            and t.get("cli") in (None, cli)
            and _is_valid_shell_pid_ancestor(
                t.get("shell_pid"),
                lambda: ancestors,
                expected_started_at_ms=t.get("shell_pid_started_at_ms"),
            )
        ]
    if len(matches) == 1:
        from .binding import bind_session_in_state

        res = bind_session_in_state(
            state,
            term_id=matches[0]["term_id"],
            session_key=session_key,
            binding_source="auto_pid",
            migrate_pre_staged=False,
            now=now,
            reconcile_status_from_transcript=eff_reconcile,
            tail_turn_complete=eff_tail_complete,
        )
        if res.get("ok"):
            sess["closed"] = False
            return True
    return False


def _is_batch_eligible_for_stop(
    batch: Any,
    *,
    session_key: str,
    event_turn_id: str | None,
    max_claim_seq: int,
    active_turn_id: str | None,
) -> bool:
    if not isinstance(batch, dict):
        return False
    if batch.get("target_key") != session_key:
        return False
    if not any(
        isinstance(it, dict) and it.get("item_status") == "verifying"
        for it in batch.get("items", [])
    ):
        return False

    b_seq = batch.get("claim_seq")
    if b_seq is not None and max_claim_seq > 0 and int(b_seq) > max_claim_seq:
        return False

    b_turn_id = batch.get("claimed_turn_id")
    if event_turn_id:
        if b_turn_id:
            return b_turn_id == event_turn_id
        if active_turn_id and event_turn_id != active_turn_id:
            if b_seq is not None and int(b_seq) >= max_claim_seq and max_claim_seq > 0:
                return False
    return True


def _collect_eligible_batches(
    state: dict[str, Any],
    *,
    session_key: str,
    event_turn_id: str | None,
    max_claim_seq: int,
    active_turn_id: str | None,
) -> list[dict[str, Any]]:
    candidates: list[dict[str, Any]] = []
    for pb in state.get("pending_receipts", {}).values():
        if _is_batch_eligible_for_stop(
            pb,
            session_key=session_key,
            event_turn_id=event_turn_id,
            max_claim_seq=max_claim_seq,
            active_turn_id=active_turn_id,
        ):
            candidates.append(pb)
    active = state.get("batches", {}).get(session_key)
    if _is_batch_eligible_for_stop(
        active,
        session_key=session_key,
        event_turn_id=event_turn_id,
        max_claim_seq=max_claim_seq,
        active_turn_id=active_turn_id,
    ):
        candidates.append(active)
    return candidates


class _FinishPlan(NamedTuple):
    scan_batches: list[dict[str, Any]]
    attributed_batch_ids: set[str]
    allow_mark_missing_unconfirmed: bool
    allow_mark_interrupted: bool
    allow_status_update: bool
    completed_submit_seq: int | None
    target_sub_seq: int | None


def _extract_parent_conversation_id(
    cli: str, payload: Mapping[str, Any], session_id: str | None = None
) -> str | None:
    """Return parent conversation ID exposed by agy/codex hooks when distinct from child."""
    if cli == "agy":
        for key in ("parentConversationId", "parent_conversation_id"):
            raw = payload.get(key)
            if isinstance(raw, str) and raw.strip():
                clean = raw.strip()
                if not session_id or clean != session_id:
                    return clean
        cid = payload.get("conversationId")
        root_cid = payload.get("rootConversationId")
        if isinstance(cid, str) and isinstance(root_cid, str):
            c_clean = cid.strip()
            r_clean = root_cid.strip()
            if c_clean and r_clean and c_clean != r_clean:
                return r_clean
        return None
    if cli == "codex":
        for key in (
            "parent_session_id",
            "parentSessionId",
            "parent_conversation_id",
            "parentConversationId",
        ):
            raw = payload.get(key)
            if isinstance(raw, str) and raw.strip():
                clean = raw.strip()
                if not session_id or clean != session_id:
                    return clean
    return None


def _record_nested_subagent_session(
    store: StateStore,
    *,
    cli: str,
    child_session_id: str,
    parent_conversation_id: str,
    event_name: str,
    payload: Mapping[str, Any],
    capture_scope: str,
) -> None:
    """Record a native sub-agent session nested under its parent conversation.

    Never touches parent terminal bindings, never claims parent staged batches,
    and never sets your_turn / unseen_reply (B1 rule).
    """
    parent_skey = make_session_key(cli, parent_conversation_id)
    child_skey = make_session_key(cli, child_session_id)
    tpath = _extract_transcript_path(cli, payload)
    cwd = _extract_cwd(payload)
    extra = _extract_extra(cli, payload)
    extra["parent_conversation_id"] = parent_conversation_id
    is_sub = (
        (cli == "agy" and event_name == "PreInvocation")
        or (cli == "codex" and event_name == "UserPromptSubmit")
    )
    next_status = "running" if is_sub else "idle"

    def _op(state: dict[str, Any]) -> None:
        if state.get("paused") is True:
            raise _AbortNoWrite()
        sessions = state.get("sessions", {})
        if capture_scope == "managed" and parent_skey not in sessions and child_skey not in sessions:
            raise _AbortNoWrite()
        now = utc_now_iso()
        sess = _upsert_session_in_state_local(
            state,
            cli=cli,
            session_id=child_session_id,
            transcript_path=tpath,
            cwd=cwd,
            status=next_status,
            last_event_name=event_name,
            last_event_at=now,
            extra=extra,
            now=now,
        )
        sess["parent_session_key"] = parent_skey
        sess["unseen_reply"] = False
        sess["active_turn_human_interactive"] = False
        sess["approval_pending"] = False
        sess["approval_summary"] = None
        sess["approval_since"] = None
        sess["updated_at"] = now

    try:
        store.mutate(_op)
    except _AbortNoWrite:
        pass


def _record_submit_entry(
    sess: dict[str, Any],
    *,
    submit_seq: int,
    prompt_digest: str | None,
    turn_id: str | None,
    has_claim: bool,
    human_interactive: bool = False,
) -> None:
    recents = sess.get("recent_submits")
    if not isinstance(recents, list):
        recents = []
        sess["recent_submits"] = recents
    recents.append(
        {
            "submit_seq": int(submit_seq),
            "prompt_digest": prompt_digest,
            "turn_id": turn_id,
            "has_claim": bool(has_claim),
            "human_interactive": bool(human_interactive),
            "completed": False,
        }
    )
    if len(recents) > 16:
        del recents[:-16]


def _was_turn_human_interactive(
    state: dict[str, Any],
    sess: dict[str, Any] | None,
    *,
    turn_id: str | None = None,
    submit_seq: int | None = None,
) -> bool:
    """Return True iff the completing turn came from a human prompt in a live LoA interactive terminal."""
    if not _is_live_loa_interactive_session_local(state, sess):
        return False
    assert isinstance(sess, dict)
    recents = sess.get("recent_submits")
    if isinstance(recents, list) and recents:
        matched: dict[str, Any] | None = None
        for entry in reversed(recents):
            if not isinstance(entry, dict):
                continue
            if turn_id and entry.get("turn_id") == turn_id:
                matched = entry
                break
            entry_seq = entry.get("submit_seq")
            if (
                submit_seq is not None
                and not isinstance(entry_seq, bool)
                and entry_seq == submit_seq
            ):
                matched = entry
                break
        if matched is None:
            for entry in reversed(recents):
                if isinstance(entry, dict) and not entry.get("completed"):
                    matched = entry
                    break
        if matched is not None:
            return matched.get("human_interactive") is True
    return sess.get("active_turn_human_interactive") is True


def _mark_submits_completed(
    sess: dict[str, Any] | None,
    *,
    turn_id: str | None = None,
    submit_seq: int | None = None,
) -> bool:
    if not isinstance(sess, dict):
        return False
    recents = sess.get("recent_submits")
    if not isinstance(recents, list) or not recents:
        return False
    changed = False
    for entry in recents:
        if not isinstance(entry, dict) or entry.get("completed"):
            continue
        match_tid = bool(turn_id and entry.get("turn_id") == turn_id)
        entry_seq = entry.get("submit_seq")
        match_seq = bool(
            submit_seq is not None
            and not isinstance(entry_seq, bool)
            and entry_seq == submit_seq
        )
        if match_tid or match_seq:
            entry["completed"] = True
            changed = True
    return changed


def _collect_uncompleted_submits(
    sess: dict[str, Any] | None,
    *,
    verifying_batches: Sequence[dict[str, Any]],
) -> tuple[list[dict[str, Any]], bool]:
    if not isinstance(sess, dict):
        return [], False
    recents = sess.get("recent_submits")
    if isinstance(recents, list) and len(recents) > 0:
        uncompleted = [
            e for e in recents if isinstance(e, dict) and not e.get("completed")
        ]
        return uncompleted, False

    if sess.get("status") == "running" or verifying_batches:
        synth_seq = int(sess.get("submit_seq") or 0)
        synth_digest = sess.get("active_turn_prompt_digest")
        if synth_digest is None and len(verifying_batches) == 1:
            synth_digest = verifying_batches[0].get("claimed_prompt_digest")
        return [
            {
                "submit_seq": synth_seq,
                "prompt_digest": synth_digest,
                "turn_id": sess.get("active_turn_id"),
                "has_claim": bool(verifying_batches),
                "completed": False,
            }
        ], True
    return [], False


def _select_finish_batches(
    state: dict[str, Any],
    *,
    session_key: str,
    pre_sess: dict[str, Any] | None,
    event_turn_id: str | None,
    max_claim_seq: int,
    active_turn_id: str | None,
    stop_digest: str | None,
    stop_steps: int | None,
    sess_claim_seq: int,
    snapshot_submit_seq: int,
    is_stale_turn: bool,
) -> _FinishPlan:
    """Separate current-session status eligibility from batch receipt attribution."""
    candidates = _collect_eligible_batches(
        state,
        session_key=session_key,
        event_turn_id=event_turn_id,
        max_claim_seq=max_claim_seq,
        active_turn_id=active_turn_id,
    )
    if event_turn_id is not None:
        attributed_ids = {str(b["batch_id"]) for b in candidates if b.get("batch_id")}
        completed_seq = (
            snapshot_submit_seq
            if (not is_stale_turn and snapshot_submit_seq > 0)
            else None
        )
        return _FinishPlan(
            scan_batches=candidates,
            attributed_batch_ids=attributed_ids,
            allow_mark_missing_unconfirmed=bool(attributed_ids),
            allow_mark_interrupted=bool(attributed_ids),
            allow_status_update=(not is_stale_turn),
            completed_submit_seq=completed_seq,
            target_sub_seq=None,
        )

    uncompleted_submits, is_legacy = _collect_uncompleted_submits(
        pre_sess, verifying_batches=candidates
    )
    cur_submit_seq = int(pre_sess.get("submit_seq") or 0) if isinstance(pre_sess, dict) else 0

    def _ambiguous() -> _FinishPlan:
        return _FinishPlan(
            scan_batches=candidates,
            attributed_batch_ids=set(),
            allow_mark_missing_unconfirmed=False,
            allow_mark_interrupted=False,
            allow_status_update=False,
            completed_submit_seq=None,
            target_sub_seq=None,
        )

    if stop_digest:
        matched_submits = [
            e for e in uncompleted_submits if e.get("prompt_digest") == stop_digest
        ]
        if len(matched_submits) != 1:
            return _ambiguous()

        target_sub_seq = int(matched_submits[0].get("submit_seq") or 0)
        if not is_legacy:
            attributed = [
                b
                for b in candidates
                if b.get("claimed_submit_seq") is not None
                and int(b["claimed_submit_seq"]) == target_sub_seq
            ]
        elif len(candidates) == 1:
            c = candidates[0]
            c_digest = c.get("claimed_prompt_digest")
            c_seq_ok = int(c.get("claim_seq") or 0) == int(sess_claim_seq)
            digest_ok = (
                not isinstance(c_digest, str)
                or not c_digest
                or c_digest == stop_digest
            )
            attributed = [c] if (c_seq_ok and digest_ok) else []
        elif len(candidates) > 1:
            digest_matched = [
                b for b in candidates if b.get("claimed_prompt_digest") == stop_digest
            ]
            attributed = digest_matched if len(digest_matched) == 1 else []
        else:
            attributed = []

        if stop_steps is not None and any(
            type(b.get("claimed_initial_steps")) is int
            and b["claimed_initial_steps"] != stop_steps
            for b in attributed
        ):
            return _ambiguous()

        attributed_ids = {str(b["batch_id"]) for b in attributed if b.get("batch_id")}
        return _FinishPlan(
            scan_batches=candidates,
            attributed_batch_ids=attributed_ids,
            allow_mark_missing_unconfirmed=bool(attributed_ids),
            allow_mark_interrupted=bool(attributed_ids),
            allow_status_update=(target_sub_seq == cur_submit_seq),
            completed_submit_seq=None if is_legacy else target_sub_seq,
            target_sub_seq=None if is_legacy else target_sub_seq,
        )

    # Case 2: stop_digest is absent / None
    single_uncompleted = (
        len(uncompleted_submits) == 1
        and int(uncompleted_submits[0].get("submit_seq") or 0) == cur_submit_seq
    )
    if not is_legacy:
        all_batches_current = all(
            b.get("claimed_submit_seq") is not None
            and int(b["claimed_submit_seq"]) == cur_submit_seq
            for b in candidates
        )
    else:
        all_batches_current = len(candidates) == 0 or (
            len(candidates) == 1
            and int(candidates[0].get("claim_seq") or 0) == int(sess_claim_seq)
        )
    steps_ok = stop_steps is None or all(
        type(b.get("claimed_initial_steps")) is not int
        or b["claimed_initial_steps"] == stop_steps
        for b in candidates
    )
    if single_uncompleted and all_batches_current and steps_ok:
        attributed_ids = {str(b["batch_id"]) for b in candidates if b.get("batch_id")}
        return _FinishPlan(
            scan_batches=candidates,
            attributed_batch_ids=attributed_ids,
            allow_mark_missing_unconfirmed=bool(attributed_ids),
            allow_mark_interrupted=bool(attributed_ids),
            allow_status_update=True,
            completed_submit_seq=None if is_legacy else cur_submit_seq,
            target_sub_seq=None if is_legacy else cur_submit_seq,
        )
    return _ambiguous()


def _record_completed_turn_id(sess: dict[str, Any], turn_id: str | None) -> None:
    if not turn_id:
        return
    ctids = sess.get("completed_turn_ids")
    if not isinstance(ctids, list):
        ctids = []
        sess["completed_turn_ids"] = ctids
    if turn_id in ctids:
        ctids.remove(turn_id)
    ctids.append(turn_id)
    if len(ctids) > 32:
        del ctids[:-32]


def _find_batches_by_ids(
    state: dict[str, Any], session_key: str, batch_ids: set[str]
) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []
    for pb in state.get("pending_receipts", {}).values():
        if (
            isinstance(pb, dict)
            and pb.get("target_key") == session_key
            and pb.get("batch_id") in batch_ids
        ):
            found.append(pb)
    active = state.get("batches", {}).get(session_key)
    if (
        isinstance(active, dict)
        and active.get("target_key") == session_key
        and active.get("batch_id") in batch_ids
    ):
        found.append(active)
    return found


def _build_inject_output(cli: str, rendered_text: str) -> dict[str, Any]:
    if cli == "agy":
        return {
            "injectSteps": [
                {
                    "systemMessage": {
                        "systemMessage": rendered_text,
                        "metadata": {"source": "lordofagent"},
                    }
                }
            ]
        }
    return {
        "hookSpecificOutput": {
            "hookEventName": "UserPromptSubmit",
            "additionalContext": rendered_text,
        }
    }


def _resolve_config_dir_fast_hook(
    explicit: str | Path | None,
) -> Path:
    if explicit is not None and str(explicit).strip():
        return Path(str(explicit).strip()).expanduser().resolve()
    env_dir = os.environ.get("LORDOFAGENT_CONFIG_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    from .platform import get_platform

    try:
        return get_platform().default_config_dir(lexical=False)
    except TypeError:
        return get_platform().default_config_dir()
    except (NotImplementedError, OSError):
        local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
        if local_app_data:
            return Path(local_app_data) / "LordOfAgent" / "config"
        return Path.home() / ".config" / "LordOfAgent"


def _resolve_capture_scope(
    config_dir: str | Path | None, env_map: Mapping[str, str]
) -> str:
    eff_cfg_dir = config_dir or (
        str(env_map.get("LORDOFAGENT_CONFIG_DIR") or "").strip() or None
    )
    # Fast path: only import full config.py validation when profile.json requests scope="all".
    # Missing profile.json, unreadable JSON, or any scope != "all" always resolves to "managed".
    try:
        cfg_dir = _resolve_config_dir_fast_hook(eff_cfg_dir)
        prof_path = cfg_dir / "profile.json"
        if not prof_path.is_file():
            return "managed"
        raw = prof_path.read_bytes()
        if raw.startswith(b"\xef\xbb\xbf"):
            raw = raw[3:]
        parsed = json.loads(raw.decode("utf-8"))
        if not isinstance(parsed, dict):
            return "managed"
        cap = parsed.get("capture")
        if not isinstance(cap, dict):
            return "managed"
        if str(cap.get("scope") or "managed").strip().lower() != "all":
            return "managed"
    except Exception as exc:
        if _is_containment_error(exc):
            raise
        return "managed"

    from .config import ConfigError, load_config_bundle

    try:
        bundle = load_config_bundle(eff_cfg_dir)
    except ConfigError:
        return "managed"
    scope = str(
        ((bundle.get("profile") or {}).get("capture") or {}).get("scope") or "managed"
    ).strip().lower()
    return "all" if scope == "all" else "managed"


def _is_session_managed_in_state(
    state: Mapping[str, Any],
    *,
    cli: str,
    session_key: str,
    env_map: Mapping[str, str],
    get_ancestors: Any,
) -> bool:
    """Return True iff session_key or caller terminal is Hub-managed under capture.scope='managed'."""
    if str(env_map.get("LORDOFAGENT_TASK_ID") or "").strip():
        return True

    sessions = state.get("sessions")
    sess = sessions.get(session_key) if isinstance(sessions, Mapping) else None
    sess_managed = isinstance(sess, Mapping) and (
        sess.get("managed") is True
        or sess.get("binding_state") == "locked"
        or (isinstance(sess.get("term_id"), str) and bool(sess["term_id"].strip()))
        or (isinstance(sess.get("task_id"), str) and bool(sess["task_id"].strip()))
    )

    terminals = state.get("terminals")
    if not isinstance(terminals, Mapping):
        terminals = {}

    env_tid = str(env_map.get("CLI_HUB_TERM_ID") or "").strip()
    if env_tid:
        term = terminals.get(env_tid)
        if not isinstance(term, Mapping):
            return False
        if not term.get("closed"):
            return True
        return sess_managed

    env_reopen = str(env_map.get("CLI_HUB_REOPEN_ID") or "").strip()
    if env_reopen:
        if sess_managed:
            return True
        for t in terminals.values():
            if (
                isinstance(t, Mapping)
                and not t.get("closed")
                and t.get("binding_state") == "pending_reopen"
            ):
                exp = t.get("expected_session_key")
                if exp == session_key or exp == f"{cli}:{env_reopen}":
                    return True
        return False

    if sess_managed:
        return True

    for t in terminals.values():
        if not isinstance(t, Mapping) or t.get("closed"):
            continue
        if (
            t.get("binding_state") == "pending_reopen"
            and t.get("expected_session_key") == session_key
        ):
            return True
        if t.get("session_key") == session_key and t.get("binding_state") == "locked":
            return True
        if (
            t.get("created_by_hub") is True
            and t.get("cli") in (None, cli)
            and _is_valid_terminal_ancestor(t, get_ancestors)
        ):
            return True
    return False


def _resolve_store(
    state_dir: str | Path | None, env_map: Mapping[str, str]
) -> StateStore:
    if state_dir is not None and str(state_dir).strip():
        return StateStore(state_dir)
    env_dir = str(env_map.get("LORDOFAGENT_STATE_DIR") or "").strip()
    if env_dir:
        return StateStore(env_dir)
    return StateStore()


def _record_agy_native_subagent_activity(
    store: StateStore,
    *,
    env_task_id: str,
    subagent_id: str,
    root_conversation_id: str,
    event_name: str,
) -> None:
    """Capture trusted agy native sub-agent activity on the owning round without spawning tasks/sessions/costs."""
    def _op(state: dict[str, Any]) -> None:
        if state.get("paused") is True:
            raise _AbortNoWrite()
        tasks = state.get("tasks")
        task = tasks.get(env_task_id) if isinstance(tasks, dict) else None
        if not isinstance(task, dict):
            raise _AbortNoWrite()
        existing_nsid = task.get("native_session_id")
        if isinstance(existing_nsid, str) and existing_nsid.strip() and existing_nsid.strip() != root_conversation_id:
            raise _AbortNoWrite()
        now = utc_now_iso()
        act_list = task.setdefault("native_activity", [])
        if not isinstance(act_list, list):
            act_list = []
            task["native_activity"] = act_list
        is_end = event_name in ("Stop", "Interrupt")
        st_word = "completed" if is_end else "running"
        for item in act_list:
            if isinstance(item, dict) and item.get("subagent_id") == subagent_id:
                item["status"] = st_word
                item["last_event_name"] = event_name
                item["updated_at"] = now
                if is_end:
                    item["ended_at"] = now
                else:
                    item.pop("ended_at", None)
                task["updated_at"] = now
                return
        rec: dict[str, Any] = {
            "subagent_id": subagent_id,
            "root_conversation_id": root_conversation_id,
            "status": st_word,
            "last_event_name": event_name,
            "started_at": now,
            "updated_at": now,
        }
        if is_end:
            rec["ended_at"] = now
        act_list.append(rec)
        task["updated_at"] = now

    try:
        store.mutate(_op)
    except _AbortNoWrite:
        pass


def handle_hook_event(
    cli: str,
    payload: Mapping[str, Any],
    *,
    state_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    ancestor_pids: Sequence[int] | None = None,
    config_dir: str | Path | None = None,
) -> dict[str, Any] | None:
    """Process one CLI hook payload fail-open and return optional stdout JSON."""
    try:
        if cli not in SUPPORTED_CLIS or not isinstance(payload, Mapping):
            return None

        event_name = _extract_event_name(cli, payload)
        if event_name not in _HANDLED_EVENTS:
            return None

        # Reuse interruption reconciliation for failed turns. Do not ingest error text or
        # mistake a failed tool call / user cancellation for a provider failure.
        if event_name == "StopFailure" and cli != "claude":
            return None
        failed_turn = event_name == "StopFailure" or (
            event_name == "Stop" and (
                str(payload.get("status") or "").lower() in ("failed", "error")
                or str(payload.get("terminationReason") or "").upper() in ("FAILED", "ERROR")
                or payload.get("is_error") is True
            ) and payload.get("terminationReason") != "USER_CANCELED"
        )
        if failed_turn:
            event_name = "Interrupt"

        env_map = os.environ if env is None else env
        env_task_id = str(env_map.get("LORDOFAGENT_TASK_ID") or "").strip()

        if cli == "agy" and env_task_id:
            raw_cid = payload.get("conversationId")
            raw_root = payload.get("rootConversationId")
            if isinstance(raw_cid, str) and isinstance(raw_root, str):
                clean_cid = raw_cid.strip()
                clean_root = raw_root.strip()
                if clean_cid and clean_root and clean_cid != clean_root:
                    store = _resolve_store(state_dir, env_map)
                    if not _is_paused_flag_fresh(store):
                        _record_agy_native_subagent_activity(
                            store,
                            env_task_id=env_task_id,
                            subagent_id=clean_cid,
                            root_conversation_id=clean_root,
                            event_name=event_name,
                        )
                    return None

        if event_name == "PostToolUse":
            if not (env_task_id and cli == "codex"):
                return None
            if _is_codex_internal_task(payload, env_map):
                return None
            if any(_is_truthy_or_nonempty(payload.get(k)) for k in _CODEX_SUBAGENT_KEYS):
                return None
            store = _resolve_store(state_dir, env_map)
            if _is_paused_flag_fresh(store):
                return None
            if store.state_path.is_file():
                snap = store.load(fail_open=True)
                if snap.get("paused") is True:
                    return None
            return _claim_task_inbox_notice(cli, env_task_id, store)

        # B1: Nested native sub-agent sessions when agy/codex exposes a parent conversation ID
        if not env_task_id and cli in ("agy", "codex"):
            raw_child_id = (
                payload.get("conversationId") if cli == "agy" else payload.get("session_id")
            )
            clean_child_id = (
                raw_child_id.strip()
                if isinstance(raw_child_id, str) and raw_child_id.strip()
                else None
            )
            parent_cid = (
                _extract_parent_conversation_id(cli, payload, clean_child_id)
                if clean_child_id
                else None
            )
            if clean_child_id and parent_cid:
                store = _resolve_store(state_dir, env_map)
                if not _is_paused_flag_fresh(store):
                    capture_scope_sub = _resolve_capture_scope(config_dir, env_map)
                    _record_nested_subagent_session(
                        store,
                        cli=cli,
                        child_session_id=clean_child_id,
                        parent_conversation_id=parent_cid,
                        event_name=event_name,
                        payload=payload,
                        capture_scope=capture_scope_sub,
                    )
                return None

        session_id = _extract_session_id(cli, payload)
        if not session_id:
            return None

        if cli == "codex" and _is_codex_internal_task(payload, env_map):
            return None

        if cli == "agy" and event_name == "PreInvocation" and env_task_id:
            raw_inv = payload.get("invocationNum")
            if type(raw_inv) is not int or raw_inv < 0:
                return None
            if raw_inv >= 1:
                store = _resolve_store(state_dir, env_map)
                if _is_paused_flag_fresh(store):
                    return None
                if store.state_path.is_file():
                    snap = store.load(fail_open=True)
                    if snap.get("paused") is True:
                        return None
                return _claim_task_inbox_notice(cli, env_task_id, store)

        is_submit = (
            (cli == "agy" and event_name == "PreInvocation")
            or (cli in ("claude", "codex") and event_name == "UserPromptSubmit")
        )
        if is_submit and _should_skip_submit(cli, payload):
            return None
        if event_name == "Notification":
            if cli != "claude" or not _is_permission_notification(payload):
                return None
        if event_name in ("PreCompact", "PostCompact") and cli not in ("claude", "codex"):
            return None

        store = _resolve_store(state_dir, env_map)
        if _is_paused_flag_fresh(store):
            return None

        cached_ancestors: list[int] | None = (
            [int(p) for p in ancestor_pids] if ancestor_pids is not None else None
        )

        def _get_ancestors() -> list[int]:
            nonlocal cached_ancestors
            if cached_ancestors is None:
                from .proc_win import toolhelp32_parent_chain

                cached_ancestors = toolhelp32_parent_chain()
            return cached_ancestors

        session_key = make_session_key(cli, session_id)
        transcript_path = _extract_transcript_path(cli, payload)
        cwd = _extract_cwd(payload)
        turn_id = _extract_turn_id(cli, payload)
        extra = _extract_extra(cli, payload)

        if env_task_id:
            return _handle_task_hook_event(
                cli=cli,
                event_name=event_name,
                session_id=session_id,
                session_key=session_key,
                payload=payload,
                store=store,
                env_map=env_map,
                env_task_id=env_task_id,
                transcript_path=transcript_path,
                cwd=cwd,
                turn_id=turn_id,
                extra=extra,
                is_submit=is_submit,
            )

        capture_scope = _resolve_capture_scope(config_dir, env_map)
        scope_pre_snap: dict[str, Any] | None = None
        if capture_scope == "managed":
            if not store.state_path.is_file():
                return None
            scope_pre_snap = store.load(fail_open=True)
            if scope_pre_snap.get("paused") is True:
                return None
            if not _is_session_managed_in_state(
                scope_pre_snap,
                cli=cli,
                session_key=session_key,
                env_map=env_map,
                get_ancestors=_get_ancestors,
            ):
                return None

        if event_name == "SessionStart":
            turn_meta_hint = _safe_transcript_meta(cli, transcript_path)
            turn_count_hint = turn_meta_hint[0] if turn_meta_hint is not None else None
            ss_tail_complete = (
                _transcript_tail_complete_lazy(cli, transcript_path)
                if transcript_path
                else None
            )

            def _op_session_start(state: dict[str, Any]) -> None:
                if state.get("paused") is True:
                    raise _AbortNoWrite()
                if capture_scope == "managed" and not _is_session_managed_in_state(
                    state,
                    cli=cli,
                    session_key=session_key,
                    env_map=env_map,
                    get_ancestors=_get_ancestors,
                ):
                    raise _AbortNoWrite()
                now = utc_now_iso()
                existing_sess = state.get("sessions", {}).get(session_key)
                if not isinstance(existing_sess, dict):
                    existing_sess = None
                origin_ok, reason, bad_tid = _preflight_origin_in_state(
                    state,
                    cli=cli,
                    session_key=session_key,
                    existing_sess=existing_sess,
                    env_map=env_map,
                    get_ancestors=_get_ancestors,
                    require_env_on_hub_session=True,
                    allow_pending_reopen=True,
                )
                if not origin_ok:
                    _handle_reopen_rejection(
                        state,
                        cli=cli,
                        session_id=session_id,
                        session_key=session_key,
                        existing_sess=existing_sess,
                        reason=reason,
                        term_id=bad_tid,
                        on_submit=False,
                        now=now,
                    )
                    return

                ss_tail_arg = (
                    ss_tail_complete
                    if (
                        transcript_path
                        and existing_sess is not None
                        and existing_sess.get("transcript_path") in (None, transcript_path)
                    )
                    else None
                )
                if not _confirm_pending_reopen_if_matched(
                    state,
                    reason=reason,
                    env_map=env_map,
                    session_key=session_key,
                    existing_sess=existing_sess,
                    on_submit=False,
                    now=now,
                    reconcile_status_from_transcript=True,
                    tail_turn_complete=ss_tail_arg,
                ):
                    return

                sess = _upsert_session_in_state_local(
                    state,
                    cli=cli,
                    session_id=session_id,
                    transcript_path=transcript_path,
                    cwd=cwd,
                    status="idle",
                    turn_count=turn_count_hint,
                    last_event_name="SessionStart",
                    last_event_at=now,
                    extra=extra,
                    now=now,
                )
                sess["approval_summary"] = None
                if turn_meta_hint is not None:
                    _sync_session_rewind_in_state(
                        state,
                        session_key,
                        sess,
                        turn_meta_hint[1],
                        active_turn_ids=turn_meta_hint[2],
                        completed_count=turn_meta_hint[0],
                    )
                _resolve_binding_in_state(
                    state,
                    cli=cli,
                    session_key=session_key,
                    sess=sess,
                    env_map=env_map,
                    get_ancestors=_get_ancestors,
                    now=now,
                    allow_first_submit_lock=False,
                    allow_auto_pid_bind=True,
                    allow_reopen_on_live_event=True,
                    reconcile_status_from_transcript=True,
                    tail_turn_complete=ss_tail_arg,
                )

            try:
                store.mutate(_op_session_start)
            except _AbortNoWrite:
                return None
            return None

        if is_submit:
            pre_snapshot = (
                scope_pre_snap
                if scope_pre_snap is not None
                else store.load(fail_open=True)
            )
            if pre_snapshot.get("paused") is True:
                return None
            pre_sess = pre_snapshot.get("sessions", {}).get(session_key)
            hint_tpath = transcript_path or (
                pre_sess.get("transcript_path")
                if isinstance(pre_sess, dict)
                else None
            )
            pre_inspect: tuple[int, int, int, list[str], list[str | None]] | None = None
            if hint_tpath and _transcript_exists(cli, hint_tpath):
                try:
                    from .transcripts import inspect_transcript_state

                    pre_inspect = inspect_transcript_state(cli, hint_tpath)
                except Exception as exc:
                    if _is_containment_error(exc):
                        raise
                    pre_inspect = None

            raw_submit_prompt = (
                payload.get("lastUserInput")
                if cli == "agy"
                else payload.get("prompt")
            )
            submit_prompt_digest = _prompt_digest(
                raw_submit_prompt if isinstance(raw_submit_prompt, str) else None
            )
            raw_initial_steps = (
                payload.get("initialNumSteps") if cli == "agy" else None
            )
            submit_initial_steps = (
                raw_initial_steps if type(raw_initial_steps) is int else None
            )

            claude_origin_checked = False
            if cli == "claude" and _has_staged_batch_for_submit(
                pre_snapshot, session_key=session_key, env_map=env_map
            ):
                from .transcripts import claude_turn_origin

                origin = claude_turn_origin(
                    payload, time.sleep, fallback_transcript_path=hint_tpath
                )
                claude_origin_checked = True
                if origin is not None and origin != "human":
                    return None

            def _op_submit(state: dict[str, Any]) -> dict[str, Any] | None:
                if state.get("paused") is True:
                    raise _AbortNoWrite()
                if capture_scope == "managed" and not _is_session_managed_in_state(
                    state,
                    cli=cli,
                    session_key=session_key,
                    env_map=env_map,
                    get_ancestors=_get_ancestors,
                ):
                    raise _AbortNoWrite()
                if (
                    cli == "claude"
                    and not claude_origin_checked
                    and _has_staged_batch_for_submit(
                        state, session_key=session_key, env_map=env_map
                    )
                ):
                    raise _NeedClaudeOriginCheck()
                now = utc_now_iso()

                existing_sess = state.get("sessions", {}).get(session_key)
                if not isinstance(existing_sess, dict):
                    existing_sess = None

                origin_ok, reason, bad_tid = _preflight_origin_in_state(
                    state,
                    cli=cli,
                    session_key=session_key,
                    existing_sess=existing_sess,
                    env_map=env_map,
                    get_ancestors=_get_ancestors,
                    require_env_on_hub_session=True,
                    allow_pending_reopen=True,
                )
                if not origin_ok:
                    _handle_reopen_rejection(
                        state,
                        cli=cli,
                        session_id=session_id,
                        session_key=session_key,
                        existing_sess=existing_sess,
                        reason=reason,
                        term_id=bad_tid,
                        on_submit=True,
                        now=now,
                    )
                    return None

                if not _confirm_pending_reopen_if_matched(
                    state,
                    reason=reason,
                    env_map=env_map,
                    session_key=session_key,
                    existing_sess=existing_sess,
                    on_submit=True,
                    now=now,
                    reconcile_status_from_transcript=False,
                ):
                    return None

                sess = _upsert_session_in_state_local(
                    state,
                    cli=cli,
                    session_id=session_id,
                    transcript_path=transcript_path,
                    cwd=cwd,
                    status="running",
                    turn_id=turn_id,
                    last_event_name=event_name,
                    last_event_at=now,
                    extra=extra,
                    now=now,
                )
                sess["approval_summary"] = None

                eff_tpath = sess.get("transcript_path")
                if pre_inspect is not None and eff_tpath == hint_tpath:
                    pre_turns, pre_lines, active_turn_num, pre_fps, pre_tids = pre_inspect
                    _sync_session_rewind_in_state(
                        state,
                        session_key,
                        sess,
                        pre_fps,
                        active_turn_ids=pre_tids,
                        completed_count=pre_turns,
                        sync_forward=False,
                    )
                else:
                    pre_turns = int(sess.get("turn_count") or 0)
                    pre_lines = 0
                    active_turn_num = pre_turns + 1
                sess["active_turn_id"] = turn_id
                sess["active_turn_number"] = active_turn_num
                sess["active_turn_prompt_digest"] = submit_prompt_digest
                sess.pop("active_turn_prompt", None)
                sess["status_seq"] = int(sess.get("status_seq") or 0) + 1
                cur_submit_seq = int(sess.get("submit_seq") or 0) + 1
                sess["submit_seq"] = cur_submit_seq

                verified = _resolve_binding_in_state(
                    state,
                    cli=cli,
                    session_key=session_key,
                    sess=sess,
                    env_map=env_map,
                    get_ancestors=_get_ancestors,
                    now=now,
                    allow_first_submit_lock=True,
                    allow_auto_pid_bind=True,
                    allow_reopen_on_live_event=True,
                    reconcile_status_from_transcript=False,
                )
                base_human_interactive = _is_live_loa_interactive_session_local(state, sess)
                if not verified or sess.get("binding_state") != "locked":
                    sess["active_turn_human_interactive"] = base_human_interactive
                    _record_submit_entry(
                        sess,
                        submit_seq=cur_submit_seq,
                        prompt_digest=submit_prompt_digest,
                        turn_id=turn_id,
                        has_claim=False,
                        human_interactive=base_human_interactive,
                    )
                    return None

                batch = state.get("batches", {}).get(session_key)
                if not isinstance(batch, dict) or batch.get("status") != "staged" or not batch.get("items"):
                    sess["active_turn_human_interactive"] = base_human_interactive
                    _record_submit_entry(
                        sess,
                        submit_seq=cur_submit_seq,
                        prompt_digest=submit_prompt_digest,
                        turn_id=turn_id,
                        has_claim=False,
                        human_interactive=base_human_interactive,
                    )
                    return None
                valid, rendered = _validate_claimable_batch_local(
                    batch,
                    expected_target_key=session_key,
                    expected_cli=cli,
                    bound_term_id=sess.get("term_id"),
                )
                if not valid or not isinstance(batch, dict):
                    sess["active_turn_human_interactive"] = base_human_interactive
                    _record_submit_entry(
                        sess,
                        submit_seq=cur_submit_seq,
                        prompt_digest=submit_prompt_digest,
                        turn_id=turn_id,
                        has_claim=False,
                        human_interactive=base_human_interactive,
                    )
                    return None

                # F3: A paused/needs_reconfirm batch MUST stay blocked until an explicit
                # human reconfirm approves its current revision or removes it.
                if batch.get("needs_reconfirm") is True:
                    sess["active_turn_human_interactive"] = base_human_interactive
                    _record_submit_entry(
                        sess,
                        submit_seq=cur_submit_seq,
                        prompt_digest=submit_prompt_digest,
                        turn_id=turn_id,
                        has_claim=False,
                        human_interactive=base_human_interactive,
                    )
                    return None

                from .accounts import resolve_observed_hook_identity
                from .policy import (
                    ReviewerEscalationError,
                    canonical_policy_cli,
                    check_reviewer_non_escalation,
                    evaluate_policy,
                    resolve_bound_target_entry,
                )

                eff_cfg_dir = (
                    config_dir
                    or (str(env_map.get("LORDOFAGENT_CONFIG_DIR") or "").strip() or None)
                    or (str(os.environ.get("LORDOFAGENT_CONFIG_DIR") or "").strip() or None)
                )
                target_cli_canon = canonical_policy_cli(cli)
                bound_tid = sess.get("term_id")
                allowed_target_sessions = {session_key}
                if isinstance(bound_tid, str) and bound_tid.strip():
                    allowed_target_sessions.add(f"term:{bound_tid.strip()}")

                current_target_entry = resolve_bound_target_entry(
                    state=state,
                    target_cli=target_cli_canon,
                    target_session_key=session_key,
                    target_term_id=bound_tid if isinstance(bound_tid, str) else None,
                    config_dir=eff_cfg_dir,
                )
                # F3: Compare observed hook process home & account directly against staged binding
                # (configured profile.json home must NOT mask a different hook process environment).
                current_home_key: str | None = None
                current_home_path: str | None = None
                current_account_id: str | None = None
                identity_resolution_error: str | None = None
                try:
                    acct_env = dict(env_map)
                    _HOME_ENV_KEYS = (
                        "HOME",
                        "USERPROFILE",
                        "CLAUDE_CONFIG_DIR",
                        "CLAUDE_HOME",
                        "CODEX_HOME",
                        "AGY_HOME",
                        "LORDOFAGENT_REAL_HOME",
                    )
                    if not any(k.upper() in _HOME_ENV_KEYS for k in acct_env):
                        for hk in _HOME_ENV_KEYS:
                            hv = os.environ.get(hk)
                            if hv:
                                acct_env[hk] = hv
                    obs_ident = resolve_observed_hook_identity(
                        cli,
                        env=acct_env,
                        transcript_path=transcript_path,
                    )
                    current_home_key = str(obs_ident["home_key"])
                    current_home_path = str(obs_ident["home"])
                    raw_obs_aid = obs_ident.get("account_id")
                    current_account_id = (
                        str(raw_obs_aid).strip()
                        if isinstance(raw_obs_aid, str) and raw_obs_aid.strip()
                        else None
                    )
                except Exception as exc:
                    if _is_containment_error(exc):
                        raise
                    current_home_key = None
                    identity_resolution_error = f"{type(exc).__name__}: {exc}"

                blocked_reason: str | None = None
                blocked_effect: str | None = None
                policy_callers: list[tuple[str, str | None]] = []
                seen_caller_pairs: set[tuple[str, str | None]] = set()

                if identity_resolution_error is not None or not current_home_key:
                    blocked_effect = "reconfirm_required"
                    blocked_reason = (
                        "provenance_missing_or_ambiguous: failed to resolve observed hook identity "
                        f"({identity_resolution_error or 'missing_home_key'})"
                    )

                staged_items = [
                    it
                    for it in batch.get("items", [])
                    if isinstance(it, dict) and it.get("item_status", "staged") == "staged"
                ]
                if blocked_reason is None and not staged_items:
                    blocked_effect = "reconfirm_required"
                    blocked_reason = "provenance_missing_or_ambiguous: batch contains no staged items"

                if blocked_reason is None:
                    b_caller_raw = batch.get("staged_by_caller")
                    if not (isinstance(b_caller_raw, str) and b_caller_raw.strip()):
                        blocked_effect = "reconfirm_required"
                        blocked_reason = "provenance_missing_or_ambiguous: batch missing staged_by_caller"
                    else:
                        b_caller = b_caller_raw.strip().lower()
                        if b_caller not in _VALID_POLICY_CALLERS or b_caller == "unknown":
                            blocked_effect = "reconfirm_required"
                            blocked_reason = f"provenance_missing_or_ambiguous: invalid batch caller {b_caller!r}"
                        else:
                            b_ctid = (
                                str(batch.get("staged_by_caller_task_id")).strip()
                                if isinstance(batch.get("staged_by_caller_task_id"), str)
                                and str(batch.get("staged_by_caller_task_id")).strip()
                                else None
                            )
                            seen_caller_pairs.add((b_caller, b_ctid))
                            policy_callers.append((b_caller, b_ctid))

                if blocked_reason is None:
                    b_target_sess = batch.get("staged_target_session")
                    b_home_key = batch.get("staged_target_home_key")
                    b_has_acct_id_field = "staged_target_account_id" in batch
                    b_acct_id_raw = batch.get("staged_target_account_id")
                    b_acct_id = (
                        str(b_acct_id_raw).strip()
                        if isinstance(b_acct_id_raw, str) and b_acct_id_raw.strip()
                        else None
                    )
                    if not (isinstance(b_target_sess, str) and b_target_sess.strip()):
                        blocked_effect = "reconfirm_required"
                        blocked_reason = "provenance_missing_or_ambiguous: batch missing staged_target_session"
                    elif b_target_sess.strip() not in allowed_target_sessions:
                        blocked_effect = "reconfirm_required"
                        blocked_reason = (
                            f"provenance_missing_or_ambiguous: batch destination {b_target_sess!r} "
                            f"does not match {session_key!r}"
                        )
                    elif not (isinstance(b_home_key, str) and b_home_key.strip()):
                        blocked_effect = "reconfirm_required"
                        blocked_reason = (
                            "provenance_missing_or_ambiguous: batch missing staged_target_home_key"
                        )
                    elif b_home_key.strip() != current_home_key:
                        blocked_effect = "reconfirm_required"
                        blocked_reason = (
                            "provenance_missing_or_ambiguous: destination account home changed "
                            f"since staging ({b_home_key} != {current_home_key})"
                        )
                    elif b_has_acct_id_field and b_acct_id != current_account_id:
                        blocked_effect = "reconfirm_required"
                        blocked_reason = (
                            "provenance_missing_or_ambiguous: destination account identity changed "
                            f"within home since staging ({b_acct_id!r} != {current_account_id!r})"
                        )
                    elif "staged_target_entry" not in batch:
                        blocked_effect = "reconfirm_required"
                        blocked_reason = (
                            "provenance_missing_or_ambiguous: batch missing staged_target_entry"
                        )
                    elif batch.get("staged_target_entry") != current_target_entry:
                        blocked_effect = "reconfirm_required"
                        blocked_reason = (
                            "provenance_missing_or_ambiguous: destination roster entry changed "
                            f"since staging ({batch.get('staged_target_entry')!r} != {current_target_entry!r})"
                        )

                if blocked_reason is None:
                    for item_entry in staged_items:
                        ic_raw = item_entry.get("staged_by_caller")
                        if not (isinstance(ic_raw, str) and ic_raw.strip()):
                            blocked_effect = "reconfirm_required"
                            blocked_reason = (
                                f"provenance_missing_or_ambiguous: item {item_entry.get('item_id')!r} "
                                "missing staged_by_caller"
                            )
                            break
                        ic_caller = ic_raw.strip().lower()
                        if ic_caller not in _VALID_POLICY_CALLERS or ic_caller == "unknown":
                            blocked_effect = "reconfirm_required"
                            blocked_reason = (
                                f"provenance_missing_or_ambiguous: item {item_entry.get('item_id')!r} "
                                f"has invalid caller {ic_caller!r}"
                            )
                            break
                        src_sess = item_entry.get("staged_source_session")
                        if not (isinstance(src_sess, str) and src_sess.strip()):
                            blocked_effect = "reconfirm_required"
                            blocked_reason = (
                                f"provenance_missing_or_ambiguous: item {item_entry.get('item_id')!r} "
                                "missing staged_source_session"
                            )
                            break
                        it_target_sess = item_entry.get("staged_target_session")
                        if not (isinstance(it_target_sess, str) and it_target_sess.strip()):
                            blocked_effect = "reconfirm_required"
                            blocked_reason = (
                                f"provenance_missing_or_ambiguous: item {item_entry.get('item_id')!r} "
                                "missing staged_target_session"
                            )
                            break
                        if it_target_sess.strip() not in allowed_target_sessions:
                            blocked_effect = "reconfirm_required"
                            blocked_reason = (
                                f"provenance_missing_or_ambiguous: item {item_entry.get('item_id')!r} "
                                f"destination {it_target_sess!r} != {session_key!r}"
                            )
                            break
                        it_home_key = item_entry.get("staged_target_home_key")
                        if not (isinstance(it_home_key, str) and it_home_key.strip()):
                            blocked_effect = "reconfirm_required"
                            blocked_reason = (
                                f"provenance_missing_or_ambiguous: item {item_entry.get('item_id')!r} "
                                "missing staged_target_home_key"
                            )
                            break
                        if it_home_key.strip() != current_home_key:
                            blocked_effect = "reconfirm_required"
                            blocked_reason = (
                                f"provenance_missing_or_ambiguous: item {item_entry.get('item_id')!r} "
                                "account home changed since staging"
                            )
                            break
                        if "staged_target_account_id" in item_entry:
                            it_aid_raw = item_entry.get("staged_target_account_id")
                            it_aid = (
                                str(it_aid_raw).strip()
                                if isinstance(it_aid_raw, str) and it_aid_raw.strip()
                                else None
                            )
                            if it_aid != current_account_id:
                                blocked_effect = "reconfirm_required"
                                blocked_reason = (
                                    f"provenance_missing_or_ambiguous: item {item_entry.get('item_id')!r} "
                                    "account identity changed within home since staging"
                                )
                                break
                        if "staged_target_entry" not in item_entry:
                            blocked_effect = "reconfirm_required"
                            blocked_reason = (
                                f"provenance_missing_or_ambiguous: item {item_entry.get('item_id')!r} "
                                "missing staged_target_entry"
                            )
                            break
                        if item_entry.get("staged_target_entry") != current_target_entry:
                            blocked_effect = "reconfirm_required"
                            blocked_reason = (
                                f"provenance_missing_or_ambiguous: item {item_entry.get('item_id')!r} "
                                "roster entry changed since staging"
                            )
                            break
                        ic_tid = (
                            str(item_entry.get("staged_by_caller_task_id")).strip()
                            if isinstance(item_entry.get("staged_by_caller_task_id"), str)
                            and str(item_entry.get("staged_by_caller_task_id")).strip()
                            else None
                        )
                        if (ic_caller, ic_tid) not in seen_caller_pairs:
                            seen_caller_pairs.add((ic_caller, ic_tid))
                            policy_callers.append((ic_caller, ic_tid))

                tasks_map = state.get("tasks", {})
                if blocked_reason is None:
                    for p_caller, p_ctid in policy_callers:
                        p_role: str | None = None
                        if p_ctid and isinstance(tasks_map, dict):
                            trec = tasks_map.get(p_ctid)
                            if isinstance(trec, dict):
                                raw_r = trec.get("role")
                                p_role = str(raw_r).strip().lower() if raw_r else None
                        try:
                            check_reviewer_non_escalation(
                                p_role,
                                action="stage_into_interactive",
                                caller_task_id=p_ctid,
                            )
                        except ReviewerEscalationError as exc:
                            blocked_effect = "deny"
                            blocked_reason = str(exc)
                            break

                        p_dec = evaluate_policy(
                            p_caller,
                            target_cli_canon,
                            "stage_into_interactive",
                            config_dir=eff_cfg_dir,
                            state=state,
                            caller_task_id=p_ctid,
                            caller_role=p_role,
                            target_session_key=session_key,
                            target_entry=current_target_entry,
                        )
                        if not p_dec.config_valid or p_dec.effect != "allow":
                            blocked_effect = p_dec.effect
                            blocked_reason = (
                                f"policy_blocked ({p_caller}, {cli}, "
                                f"entry={current_target_entry or '-'}, stage_into_interactive -> {p_dec.effect}): "
                                f"{p_dec.reason}"
                            )
                            break

                if blocked_reason is not None:
                    batch["needs_reconfirm"] = True
                    batch["policy_blocked_reason"] = blocked_reason
                    batch["policy_blocked_effect"] = blocked_effect
                    batch["policy_blocked_at"] = now
                    if current_home_path is not None:
                        batch["last_observed_home"] = current_home_path
                    if current_home_key is not None:
                        batch["last_observed_home_key"] = current_home_key
                    batch["last_observed_account_id"] = current_account_id
                    batch["updated_at"] = now
                    sess["active_turn_human_interactive"] = base_human_interactive
                    _record_submit_entry(
                        sess,
                        submit_seq=cur_submit_seq,
                        prompt_digest=submit_prompt_digest,
                        turn_id=turn_id,
                        has_claim=False,
                        human_interactive=base_human_interactive,
                    )
                    return None

                # B1: staged batch delivery initiated by a model (not human) must not trigger a blue dot
                claimed_is_human_interactive = base_human_interactive and all(
                    p_caller == "human" for p_caller, _ in policy_callers
                )
                sess["active_turn_human_interactive"] = claimed_is_human_interactive

                new_seq = int(sess.get("claim_seq") or 0) + 1
                sess["claim_seq"] = new_seq
                batch["status"] = "verifying"
                batch["claimed_at"] = now
                batch["updated_at"] = now
                batch["claim_seq"] = new_seq
                batch["claimed_submit_seq"] = cur_submit_seq
                batch["pre_submit_turn_count"] = pre_turns
                batch["pre_submit_transcript_lines"] = pre_lines
                batch["claimed_turn_id"] = turn_id
                batch["claimed_prompt_digest"] = submit_prompt_digest
                batch.pop("claimed_prompt", None)
                batch["claimed_initial_steps"] = submit_initial_steps
                for item in batch.get("items", []):
                    if isinstance(item, dict) and item.get("item_status") == "staged":
                        item["item_status"] = "verifying"
                        item["receipt_text"] = _RECEIPT_TEXT_VERIFYING
                _record_submit_entry(
                    sess,
                    submit_seq=cur_submit_seq,
                    prompt_digest=submit_prompt_digest,
                    turn_id=turn_id,
                    has_claim=True,
                    human_interactive=claimed_is_human_interactive,
                )
                return _build_inject_output(cli, rendered)

            for _ in range(2):
                try:
                    return store.mutate(_op_submit)
                except _NeedClaudeOriginCheck:
                    from .transcripts import claude_turn_origin

                    origin = claude_turn_origin(
                        payload, time.sleep, fallback_transcript_path=hint_tpath
                    )
                    claude_origin_checked = True
                    if origin is not None and origin != "human":
                        return None
                except _AbortNoWrite:
                    return None
            return None

        if event_name in ("PermissionRequest", "Notification"):
            summary = _build_approval_summary(payload)

            def _op_approval(state: dict[str, Any]) -> None:
                if state.get("paused") is True:
                    raise _AbortNoWrite()
                if capture_scope == "managed" and not _is_session_managed_in_state(
                    state,
                    cli=cli,
                    session_key=session_key,
                    env_map=env_map,
                    get_ancestors=_get_ancestors,
                ):
                    raise _AbortNoWrite()
                now = utc_now_iso()
                existing_sess = state.get("sessions", {}).get(session_key)
                if not isinstance(existing_sess, dict):
                    existing_sess = None
                completed_tids = (
                    existing_sess.get("completed_turn_ids", [])
                    if isinstance(existing_sess, dict)
                    and isinstance(existing_sess.get("completed_turn_ids"), list)
                    else []
                )
                is_stale_turn = bool(
                    turn_id
                    and isinstance(existing_sess, dict)
                    and (
                        turn_id in completed_tids
                        or (
                            existing_sess.get("active_turn_id") is not None
                            and turn_id != existing_sess.get("active_turn_id")
                        )
                    )
                )
                if is_stale_turn:
                    return

                origin_ok, reason, bad_tid = _preflight_origin_in_state(
                    state,
                    cli=cli,
                    session_key=session_key,
                    existing_sess=existing_sess,
                    env_map=env_map,
                    get_ancestors=_get_ancestors,
                    require_env_on_hub_session=True,
                )
                if not origin_ok:
                    _record_rejected_origin(
                        state,
                        cli=cli,
                        session_id=session_id,
                        existing_sess=existing_sess,
                        reason=reason,
                        term_id=bad_tid,
                        now=now,
                    )
                    return

                sess = _upsert_session_in_state_local(
                    state,
                    cli=cli,
                    session_id=session_id,
                    transcript_path=transcript_path,
                    cwd=cwd,
                    status="waiting_for_approval",
                    turn_id=turn_id,
                    last_event_name=event_name,
                    last_event_at=now,
                    extra=extra,
                    now=now,
                )
                sess["approval_summary"] = summary
                sess["status_seq"] = int(sess.get("status_seq") or 0) + 1
                _resolve_binding_in_state(
                    state,
                    cli=cli,
                    session_key=session_key,
                    sess=sess,
                    env_map=env_map,
                    get_ancestors=_get_ancestors,
                    now=now,
                    allow_first_submit_lock=False,
                    allow_auto_pid_bind=False,
                    allow_reopen_on_live_event=True,
                    reconcile_status_from_transcript=False,
                )

            try:
                store.mutate(_op_approval)
            except _AbortNoWrite:
                return None
            return None

        if event_name in ("Stop", "Interrupt"):
            is_interrupted = (
                event_name == "Interrupt"
                or (
                    cli == "agy"
                    and str(payload.get("terminationReason") or "").strip()
                    == "USER_CANCELED"
                )
            )
            raw_stop_prompt = payload.get("lastUserInput") if cli == "agy" else None
            stop_digest = _prompt_digest(
                raw_stop_prompt if isinstance(raw_stop_prompt, str) else None
            )
            raw_stop_steps = payload.get("initialNumSteps") if cli == "agy" else None
            stop_steps = raw_stop_steps if type(raw_stop_steps) is int else None

            pre_snap = (
                scope_pre_snap
                if scope_pre_snap is not None
                else store.load(fail_open=True)
            )
            if pre_snap.get("paused") is True:
                return None
            pre_sess = pre_snap.get("sessions", {}).get(session_key)
            if not isinstance(pre_sess, dict):
                pre_sess = None
            eff_tpath = transcript_path or (
                pre_sess.get("transcript_path") if pre_sess is not None else None
            )

            pre_ok, _, _ = _preflight_origin_in_state(
                pre_snap,
                cli=cli,
                session_key=session_key,
                existing_sess=pre_sess,
                env_map=env_map,
                get_ancestors=_get_ancestors,
                require_env_on_hub_session=True,
            )
            if not pre_ok:
                tail_ended = _transcript_tail_complete_lazy(cli, eff_tpath)

                def _op_reject_stop(state: dict[str, Any]) -> None:
                    if state.get("paused") is True:
                        raise _AbortNoWrite()
                    if capture_scope == "managed" and not _is_session_managed_in_state(
                        state,
                        cli=cli,
                        session_key=session_key,
                        env_map=env_map,
                        get_ancestors=_get_ancestors,
                    ):
                        raise _AbortNoWrite()
                    now = utc_now_iso()
                    cur_s = state.get("sessions", {}).get(session_key)
                    if not isinstance(cur_s, dict):
                        cur_s = None
                    ok2, reason2, bad_tid2 = _preflight_origin_in_state(
                        state,
                        cli=cli,
                        session_key=session_key,
                        existing_sess=cur_s,
                        env_map=env_map,
                        get_ancestors=_get_ancestors,
                        require_env_on_hub_session=True,
                    )
                    if not ok2:
                        _record_rejected_origin(
                            state,
                            cli=cli,
                            session_id=session_id,
                            existing_sess=cur_s,
                            reason=reason2,
                            term_id=bad_tid2,
                            now=now,
                        )
                        _reconcile_rejected_stop_in_state(
                            cur_s,
                            cli=cli,
                            transcript_path=transcript_path,
                            pre_tpath=eff_tpath,
                            pre_tail_ended=tail_ended,
                            now=now,
                        )

                try:
                    store.mutate(_op_reject_stop)
                except _AbortNoWrite:
                    pass
                return None

            existed_before = pre_sess is not None
            snapshot_status_seq = (
                int(pre_sess.get("status_seq") or 0) if pre_sess is not None else 0
            )
            snapshot_claim_seq = (
                int(pre_sess.get("claim_seq") or 0) if pre_sess is not None else 0
            )
            snapshot_submit_seq = (
                int(pre_sess.get("submit_seq") or 0) if pre_sess is not None else 0
            )
            active_tid_before = (
                pre_sess.get("active_turn_id") if pre_sess is not None else None
            )
            completed_before = (
                pre_sess.get("completed_turn_ids", [])
                if pre_sess is not None
                and isinstance(pre_sess.get("completed_turn_ids"), list)
                else []
            )
            active_digest_before = (
                pre_sess.get("active_turn_prompt_digest")
                if pre_sess is not None
                else None
            )
            is_stale_turn = bool(
                (
                    turn_id
                    and (
                        turn_id in completed_before
                        or (
                            active_tid_before is not None
                            and turn_id != active_tid_before
                        )
                    )
                )
                or (
                    turn_id is None
                    and stop_digest
                    and isinstance(active_digest_before, str)
                    and active_digest_before
                    and stop_digest != active_digest_before
                )
            )
            plan = _select_finish_batches(
                pre_snap,
                session_key=session_key,
                pre_sess=pre_sess,
                event_turn_id=turn_id,
                max_claim_seq=snapshot_claim_seq,
                active_turn_id=active_tid_before,
                stop_digest=stop_digest,
                stop_steps=stop_steps,
                sess_claim_seq=snapshot_claim_seq,
                snapshot_submit_seq=snapshot_submit_seq,
                is_stale_turn=is_stale_turn,
            )
            specs: list[dict[str, Any]] = []
            if plan.scan_batches:
                from .batch import _build_batch_verify_spec

                specs = [
                    s
                    for b in plan.scan_batches
                    if (s := _build_batch_verify_spec(b, only_verifying=True)) is not None
                ]
            scan_ids = {str(s["id"]) for s in specs}

            t_exists = bool(eff_tpath) and _transcript_exists(cli, eff_tpath)
            matches_by_bid: dict[str, dict[str, Any]] = {}
            parsed_tcount_raw: Any = None
            parsed_tcount: int | None = None
            parsed_fps: list[str] | None = None
            parsed_tids: list[str | None] | None = None
            if t_exists and eff_tpath:
                try:
                    from .transcripts import find_markers_for_specs

                    matches_by_bid, parsed_tcount_raw = find_markers_for_specs(
                        cli, eff_tpath, specs
                    )
                    if parsed_tcount_raw is not None:
                        parsed_tcount = int(parsed_tcount_raw)
                        parsed_fps = getattr(parsed_tcount_raw, "turn_fingerprints", None)
                        parsed_tids = getattr(parsed_tcount_raw, "turn_ids", None)
                except Exception as exc:
                    if _is_containment_error(exc):
                        raise
                    matches_by_bid, parsed_tcount = {}, None
                    parsed_fps, parsed_tids = None, None
            tail_ended = _transcript_tail_complete_lazy(cli, eff_tpath) if t_exists else False

            def _op_commit_pass1(state: dict[str, Any]) -> dict[str, Any]:
                if state.get("paused") is True:
                    raise _AbortNoWrite()
                if capture_scope == "managed" and not _is_session_managed_in_state(
                    state,
                    cli=cli,
                    session_key=session_key,
                    env_map=env_map,
                    get_ancestors=_get_ancestors,
                ):
                    raise _AbortNoWrite()
                now = utc_now_iso()
                cur_sess = state.get("sessions", {}).get(session_key)
                if not isinstance(cur_sess, dict):
                    cur_sess = None

                ok_live, reason_live, bad_tid_live = _preflight_origin_in_state(
                    state,
                    cli=cli,
                    session_key=session_key,
                    existing_sess=cur_sess,
                    env_map=env_map,
                    get_ancestors=_get_ancestors,
                    require_env_on_hub_session=True,
                    allow_pending_reopen=True,
                )
                if not ok_live:
                    _record_rejected_origin(
                        state,
                        cli=cli,
                        session_id=session_id,
                        existing_sess=cur_sess,
                        reason=reason_live,
                        term_id=bad_tid_live,
                        now=now,
                    )
                    _reconcile_rejected_stop_in_state(
                        cur_sess,
                        cli=cli,
                        transcript_path=transcript_path,
                        pre_tpath=eff_tpath,
                        pre_tail_ended=tail_ended,
                        now=now,
                    )
                    return {"retry_specs": [], "allow_status_update": False}

                if reason_live == "pending_reopen_match":
                    _confirm_pending_reopen_if_matched(
                        state,
                        reason=reason_live,
                        env_map=env_map,
                        session_key=session_key,
                        existing_sess=cur_sess,
                        on_submit=False,
                        now=now,
                        reconcile_status_from_transcript=False,
                    )

                if existed_before:
                    cur_status_seq = (
                        int(cur_sess.get("status_seq") or 0)
                        if cur_sess is not None
                        else -1
                    )
                    cur_claim_seq = (
                        int(cur_sess.get("claim_seq") or 0)
                        if cur_sess is not None
                        else -1
                    )
                    cur_submit_seq = (
                        int(cur_sess.get("submit_seq") or 0)
                        if cur_sess is not None
                        else -1
                    )
                    generation_unchanged = (
                        cur_status_seq == snapshot_status_seq
                        and cur_claim_seq == snapshot_claim_seq
                        and cur_submit_seq == snapshot_submit_seq
                    )
                else:
                    generation_unchanged = cur_sess is None or (
                        int(cur_sess.get("status_seq") or 0) == 0
                        and int(cur_sess.get("claim_seq") or 0) == 0
                        and int(cur_sess.get("submit_seq") or 0) == 0
                    )

                live_active_tid = (
                    cur_sess.get("active_turn_id") if cur_sess is not None else None
                )
                live_completed = (
                    cur_sess.get("completed_turn_ids", [])
                    if cur_sess is not None
                    and isinstance(cur_sess.get("completed_turn_ids"), list)
                    else []
                )
                live_active_digest = (
                    cur_sess.get("active_turn_prompt_digest")
                    if cur_sess is not None
                    else None
                )
                is_stale_live = is_stale_turn or bool(
                    (
                        turn_id
                        and (
                            turn_id in live_completed
                            or (
                                live_active_tid is not None
                                and turn_id != live_active_tid
                            )
                        )
                    )
                    or (
                        turn_id is None
                        and stop_digest
                        and isinstance(live_active_digest, str)
                        and live_active_digest
                        and stop_digest != live_active_digest
                    )
                )

                allow_status_update = (
                    (not is_stale_live)
                    and generation_unchanged
                    and plan.allow_status_update
                )
                commit_status_seq = (
                    int(cur_sess.get("status_seq") or 0) if cur_sess is not None else 0
                )

                if allow_status_update:
                    sess = _upsert_session_in_state_local(
                        state,
                        cli=cli,
                        session_id=session_id,
                        transcript_path=transcript_path,
                        cwd=cwd,
                        turn_count=parsed_tcount,
                        turn_id=turn_id,
                        last_event_name=event_name,
                        last_event_at=now,
                        extra=extra,
                        now=now,
                    )
                    if parsed_fps is not None and parsed_tcount is not None:
                        _sync_session_rewind_in_state(
                            state,
                            session_key,
                            sess,
                            parsed_fps,
                            active_turn_ids=parsed_tids,
                            completed_count=parsed_tcount,
                        )
                    verified = _resolve_binding_in_state(
                        state,
                        cli=cli,
                        session_key=session_key,
                        sess=sess,
                        env_map=env_map,
                        get_ancestors=_get_ancestors,
                        now=now,
                        allow_first_submit_lock=False,
                        allow_auto_pid_bind=False,
                        allow_reopen_on_live_event=False,
                        reconcile_status_from_transcript=False,
                    )
                    if not sess.get("closed") or verified:
                        if event_name == "Interrupt":
                            next_status = "idle"
                        elif cli == "agy" and payload.get("fullyIdle") is False:
                            next_status = "running"
                        else:
                            bound_tid = sess.get("term_id")
                            bound_term = (
                                state.get("terminals", {}).get(bound_tid)
                                if bound_tid
                                else None
                            )
                            focused = (
                                isinstance(bound_term, dict)
                                and not bound_term.get("closed")
                                and bool(bound_term.get("focused"))
                            )
                            allow_blue_dot = _was_turn_human_interactive(
                                state,
                                sess,
                                turn_id=turn_id,
                                submit_seq=plan.completed_submit_seq,
                            )
                            next_status = (
                                "your_turn" if (allow_blue_dot and not focused) else "idle"
                            )

                        sess["status"] = next_status
                        sess["unseen_reply"] = next_status == "your_turn"
                        sess["approval_pending"] = False
                        sess["approval_summary"] = None
                        sess["approval_since"] = None
                        if next_status != "running":
                            sess["active_turn_id"] = None
                            sess["active_turn_number"] = None
                            sess["active_turn_prompt_digest"] = None
                            sess["active_turn_human_interactive"] = False
                            sess.pop("active_turn_prompt", None)
                            _record_completed_turn_id(sess, turn_id)
                            if (
                                event_name != "Interrupt"
                                and parsed_tcount is not None
                                and int(parsed_tcount) > 0
                            ):
                                sess["latest_complete_turn"] = int(parsed_tcount)
                                if (
                                    isinstance(parsed_fps, list)
                                    and len(parsed_fps) >= int(parsed_tcount)
                                ):
                                    sess["latest_complete_turn_fp"] = parsed_fps[
                                        int(parsed_tcount) - 1
                                    ]
                        if next_status != "running" or is_interrupted:
                            _mark_submits_completed(
                                sess,
                                turn_id=turn_id,
                                submit_seq=plan.completed_submit_seq,
                            )
                        sess["status_seq"] = int(sess.get("status_seq") or 0) + 1
                        sess["updated_at"] = now
                    commit_status_seq = int(sess.get("status_seq") or 0)
                else:
                    if cur_sess is not None:
                        if turn_id:
                            _record_completed_turn_id(cur_sess, turn_id)
                        changed_stop = False
                        if not cur_sess.get("closed"):
                            if parsed_fps is not None and parsed_tcount is not None:
                                if _sync_session_rewind_in_state(
                                    state,
                                    session_key,
                                    cur_sess,
                                    parsed_fps,
                                    active_turn_ids=parsed_tids,
                                    completed_count=parsed_tcount,
                                    sync_forward=False,
                                ):
                                    changed_stop = True
                            if _mark_submits_completed(
                                cur_sess,
                                turn_id=turn_id,
                                submit_seq=plan.completed_submit_seq,
                            ):
                                changed_stop = True
                        if changed_stop:
                            cur_sess["updated_at"] = now

                live_claim_seq = (
                    int(cur_sess.get("claim_seq") or 0) if cur_sess is not None else 0
                )
                same_claim_seq_now = live_claim_seq == snapshot_claim_seq

                retry_specs: list[dict[str, Any]] = []
                if scan_ids:
                    from .batch import (
                        _build_batch_verify_spec,
                        _prune_attached_pending,
                        apply_marker_matches_to_batch,
                    )

                    for b in _find_batches_by_ids(state, session_key, scan_ids):
                        bid = b["batch_id"]
                        b_sub_seq = b.get("claimed_submit_seq")
                        if b_sub_seq is not None:
                            is_attributed_live = (
                                bid in plan.attributed_batch_ids
                                and (
                                    turn_id is not None
                                    or (
                                        plan.target_sub_seq is not None
                                        and int(b_sub_seq) == plan.target_sub_seq
                                    )
                                )
                            )
                        else:
                            is_attributed_live = bid in plan.attributed_batch_ids and (
                                turn_id is not None or same_claim_seq_now
                            )
                        b_allow_missing = (
                            is_attributed_live and plan.allow_mark_missing_unconfirmed
                        )
                        b_eff_mark_missing = (not t_exists) and b_allow_missing
                        b_eff_interrupted = bool(
                            is_interrupted
                            and is_attributed_live
                            and plan.allow_mark_interrupted
                            and (
                                turn_id is not None
                                or b_sub_seq is not None
                                or same_claim_seq_now
                            )
                        )
                        apply_marker_matches_to_batch(
                            state,
                            b,
                            matches_by_bid.get(bid, {}),
                            mark_missing_unconfirmed=b_eff_mark_missing,
                            now=now,
                            interrupted=b_eff_interrupted,
                            only_verifying=True,
                        )
                        if t_exists and b_allow_missing:
                            rem = _build_batch_verify_spec(b, only_verifying=True)
                            if rem is not None:
                                retry_specs.append(rem)
                    _prune_attached_pending(state, session_key)

                return {
                    "retry_specs": retry_specs,
                    "allow_status_update": allow_status_update,
                    "commit_status_seq": commit_status_seq,
                }

            try:
                commit1 = store.mutate(_op_commit_pass1)
            except _AbortNoWrite:
                return None

            if failed_turn and commit1.get("allow_status_update"):
                try:
                    from .usage import refresh_failed_cli_task

                    session = pre_sess or {}
                    refresh_failed_cli_task({
                        "cli": cli, "status": "failed", "model": extra.get("model") or session.get("model"),
                        "cli_home": session.get("cli_home"),
                    }, config_dir or env_map.get("LORDOFAGENT_CONFIG_DIR"))
                except Exception as exc:
                    if _is_containment_error(exc):
                        raise

            retry_specs: list[dict[str, Any]] = commit1.get("retry_specs") or []
            if retry_specs and eff_tpath:
                time.sleep(0.08)
                try:
                    from .transcripts import find_markers_for_specs

                    matches_by_bid2, parsed_tcount2 = find_markers_for_specs(
                        cli, eff_tpath, retry_specs
                    )
                except Exception as exc:
                    if _is_containment_error(exc):
                        raise
                    matches_by_bid2, parsed_tcount2 = {}, None
                retry_ids = {str(s["id"]) for s in retry_specs}

                def _op_commit_pass2(state: dict[str, Any]) -> None:
                    if state.get("paused") is True:
                        raise _AbortNoWrite()
                    if capture_scope == "managed" and not _is_session_managed_in_state(
                        state,
                        cli=cli,
                        session_key=session_key,
                        env_map=env_map,
                        get_ancestors=_get_ancestors,
                    ):
                        raise _AbortNoWrite()
                    now = utc_now_iso()
                    sess = state.get("sessions", {}).get(session_key)
                    if (
                        isinstance(sess, dict)
                        and parsed_tcount2 is not None
                        and commit1.get("allow_status_update")
                        and int(sess.get("status_seq") or 0)
                        == commit1.get("commit_status_seq")
                        and int(sess.get("claim_seq") or 0) == snapshot_claim_seq
                        and int(sess.get("submit_seq") or 0) == snapshot_submit_seq
                    ):
                        parsed_fps2 = getattr(parsed_tcount2, "turn_fingerprints", None)
                        parsed_tids2 = getattr(parsed_tcount2, "turn_ids", None)
                        if parsed_fps2 is not None:
                            _sync_session_rewind_in_state(
                                state,
                                session_key,
                                sess,
                                parsed_fps2,
                                active_turn_ids=parsed_tids2,
                                completed_count=int(parsed_tcount2),
                            )
                        else:
                            sess["turn_count"] = int(parsed_tcount2)
                        sess["updated_at"] = now

                    from .batch import (
                        _prune_attached_pending,
                        apply_marker_matches_to_batch,
                    )

                    live_claim_seq2 = (
                        int(sess.get("claim_seq") or 0)
                        if isinstance(sess, dict)
                        else 0
                    )
                    for b in _find_batches_by_ids(state, session_key, retry_ids):
                        bid = b["batch_id"]
                        b_sub_seq = b.get("claimed_submit_seq")
                        if b_sub_seq is not None:
                            is_attributed2 = (
                                bid in plan.attributed_batch_ids
                                and (
                                    turn_id is not None
                                    or (
                                        plan.target_sub_seq is not None
                                        and int(b_sub_seq) == plan.target_sub_seq
                                    )
                                )
                            )
                        else:
                            is_attributed2 = bid in plan.attributed_batch_ids and (
                                turn_id is not None
                                or live_claim_seq2 == snapshot_claim_seq
                            )
                        if not is_attributed2:
                            continue
                        eff_interrupted2 = bool(
                            is_interrupted
                            and plan.allow_mark_interrupted
                            and (
                                turn_id is not None
                                or b_sub_seq is not None
                                or live_claim_seq2 == snapshot_claim_seq
                            )
                        )
                        apply_marker_matches_to_batch(
                            state,
                            b,
                            matches_by_bid2.get(bid, {}),
                            mark_missing_unconfirmed=plan.allow_mark_missing_unconfirmed,
                            now=now,
                            interrupted=eff_interrupted2,
                            only_verifying=True,
                        )
                    _prune_attached_pending(state, session_key)

                try:
                    store.mutate(_op_commit_pass2)
                except _AbortNoWrite:
                    return None
            return None

        if event_name in ("PreCompact", "PostCompact"):
            def _op_compact(state: dict[str, Any]) -> None:
                if state.get("paused") is True:
                    raise _AbortNoWrite()
                if capture_scope == "managed" and not _is_session_managed_in_state(
                    state,
                    cli=cli,
                    session_key=session_key,
                    env_map=env_map,
                    get_ancestors=_get_ancestors,
                ):
                    raise _AbortNoWrite()
                now = utc_now_iso()
                existing_sess = state.get("sessions", {}).get(session_key)
                if not isinstance(existing_sess, dict):
                    existing_sess = None
                origin_ok, reason, bad_tid = _preflight_origin_in_state(
                    state,
                    cli=cli,
                    session_key=session_key,
                    existing_sess=existing_sess,
                    env_map=env_map,
                    get_ancestors=_get_ancestors,
                    require_env_on_hub_session=True,
                )
                if not origin_ok:
                    _record_rejected_origin(
                        state,
                        cli=cli,
                        session_id=session_id,
                        existing_sess=existing_sess,
                        reason=reason,
                        term_id=bad_tid,
                        now=now,
                    )
                    return
                from .ledger import mark_target_compacted

                sess = _upsert_session_in_state_local(
                    state,
                    cli=cli,
                    session_id=session_id,
                    transcript_path=transcript_path,
                    cwd=cwd,
                    last_event_name=event_name,
                    last_event_at=now,
                    extra=extra,
                    now=now,
                )
                _resolve_binding_in_state(
                    state,
                    cli=cli,
                    session_key=session_key,
                    sess=sess,
                    env_map=env_map,
                    get_ancestors=_get_ancestors,
                    now=now,
                    allow_first_submit_lock=False,
                    allow_auto_pid_bind=False,
                    allow_reopen_on_live_event=False,
                    reconcile_status_from_transcript=False,
                )
                mark_target_compacted(state, session_key, now)

            try:
                store.mutate(_op_compact)
            except _AbortNoWrite:
                return None
            return None

        return None
    except Exception as exc:
        if _is_containment_error(exc):
            raise
        return None
