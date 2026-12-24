"""Read-only pull-model conversation listing and reading for LordOfAgent.

Allows any authorized CLI (or human) to read another session's recent or specific
turns directly from disk without waking, messaging, or mutating any state, lock,
or transcript file.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sys
from typing import Any, Callable, Iterator, Mapping, Sequence

from .binding import is_live_loa_interactive_session
from .cards import find_card_for_member
from .execution import get_env_ci
from .packer import format_turns_csv
from .policy import (
    CallerIdentity,
    PolicyDecision,
    PolicyDeniedError,
    PolicyError,
    _load_roster_mapping_for_policy,
    evaluate_policy,
    require_policy_allow,
    resolve_caller,
)
from .proc_win import get_process_start_time_ms, toolhelp32_parent_chain
from .schema import (
    CLI_ASSISTANT_LABELS,
    SUPPORTED_CLIS,
    TERMINAL_TASK_STATUSES,
    validate_cli,
)
from .state import StateStore, default_state
from .tasks import _resolve_parent_in_state
from .titles import resolve_effective_title, resolve_linked_task_title
from .transcripts import (
    _claude_parent_uuid,
    _extract_agy_user_text,
    _extract_claude_assistant_text,
    _extract_claude_user_text,
    _extract_codex_agent_event_text,
    _extract_codex_record_turn_id,
    _extract_codex_response_text,
    _extract_codex_user_event_text,
    _find_codex_ancestor_file,
    read_account_usage_files_enabled,
    _is_codex_user_message_event,
    _is_codex_user_response_item,
    _is_nonzero_uuid,
    _resolve_agy_path,
)

EXIT_CODE_AMBIGUOUS = 6
DEFAULT_LAST_TURNS = 1
DEFAULT_MAX_TURN_CHARS = 4000
DEFAULT_TOOL_ARGS_MAX_CHARS = 120
DEFAULT_TOOL_RESULT_MAX_CHARS = 160

_KNOWN_NON_UNKNOWN_CALLERS: tuple[str, ...] = ("human", "claude", "codex", "agy")

_CLI_ALIASES: dict[str, str] = {
    "claude": "claude",
    "cc": "claude",
    "codex": "codex",
    "agy": "agy",
    "antigravity": "agy",
}

_CODEX_TOOL_CALL_TYPES: frozenset[str] = frozenset(
    {
        "function_call",
        "custom_tool_call",
        "local_shell_call",
        "web_search_call",
    }
)
_CODEX_TOOL_OUTPUT_TYPES: frozenset[str] = frozenset(
    {
        "function_call_output",
        "custom_tool_call_output",
        "local_shell_call_output",
    }
)


@dataclass
class ToolInvocationSummary:
    """Compact one-line representation of a single tool call and its result."""

    name: str
    args_short: str = ""
    result_short: str = ""
    is_error: bool = False
    call_id: str | None = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "name": self.name,
            "args": self.args_short,
            "result": self.result_short,
        }
        if self.is_error:
            out["is_error"] = True
        return out

    def format_markdown(self) -> str:
        args_part = f"({self.args_short})" if self.args_short else "()"
        if self.result_short:
            prefix = "ERR: " if self.is_error else ""
            res_part = f"{prefix}{self.result_short}"
        else:
            res_part = "(no result)"
        return f"- `{self.name}`{args_part} -> {res_part}"


@dataclass
class ConversationTurn:
    """One visible turn extracted for conversation reading."""

    turn: int
    user_text: str
    assistant_text: str
    timestamp: str | None = None
    turn_id: str | None = None
    tools: list[ToolInvocationSummary] = field(default_factory=list)


@dataclass
class CallerContext:
    """Resolved policy caller identity plus optional bound session/card context."""

    identity: CallerIdentity
    caller_task_id: str | None = None
    caller_session_key: str | None = None
    caller_card_id: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "caller": self.identity.caller,
            "source": self.identity.source,
            "caller_task_id": self.caller_task_id,
            "caller_session_key": self.caller_session_key,
            "caller_card_id": self.caller_card_id,
        }


# ---------------------------------------------------------------------------
# CLI normalization & turn spec parsing
# ---------------------------------------------------------------------------


def normalize_conversation_cli(
    raw_cli: str | None,
    *,
    config_dir: str | Path | None = None,
    roster_data: Mapping[str, Any] | None = None,
) -> str:
    """Normalize a CLI name or alias (e.g. 'cc' -> 'claude') to a supported CLI."""
    if not isinstance(raw_cli, str) or not raw_cli.strip():
        raise ValueError("CLI name must not be empty")
    clean = raw_cli.strip().lower()
    if clean in _CLI_ALIASES:
        return _CLI_ALIASES[clean]

    # Fall back to configured roster.json aliases (strictly read-only).
    roster_obj, ok = _load_roster_mapping_for_policy(
        config_dir=config_dir,
        roster_data=roster_data,
    )
    if ok and isinstance(roster_obj, Mapping):
        targets = roster_obj.get("targets")
        if isinstance(targets, Mapping):
            for name, entry in targets.items():
                if not isinstance(entry, Mapping):
                    continue
                e_cli = str(entry.get("cli") or "").strip().lower()
                if e_cli not in SUPPORTED_CLIS:
                    continue
                if isinstance(name, str) and name.strip().lower() == clean:
                    return e_cli
                aliases = entry.get("aliases")
                if isinstance(aliases, list):
                    for al in aliases:
                        if isinstance(al, str) and al.strip().lower() == clean:
                            return e_cli

    raise ValueError(
        f"Unsupported CLI {raw_cli!r}; expected one of {', '.join(SUPPORTED_CLIS)} (or alias 'cc')"
    )


def parse_turns_selector(spec: str | None) -> list[int] | None:
    """Parse turn specification like '3-5,8' into sorted unique positive ints."""
    if spec is None or not spec.strip():
        return None
    turns: set[int] = set()
    for part in spec.split(","):
        token = part.strip()
        if not token:
            continue
        if "-" in token:
            left_s, right_s = token.split("-", 1)
            start = int(left_s.strip())
            end = int(right_s.strip())
            if start < 1 or end < 1:
                raise ValueError(f"Turn numbers must be >= 1: {token!r}")
            if start > end:
                raise ValueError(f"Invalid descending turn range: {token!r}")
            for n in range(start, end + 1):
                turns.add(n)
        else:
            val = int(token)
            if val < 1:
                raise ValueError(f"Turn numbers must be >= 1: {token!r}")
            turns.add(val)
    if not turns:
        raise ValueError("Turn specification produced zero turns")
    return sorted(turns)


# ---------------------------------------------------------------------------
# Strictly read-only state loading, caller resolution, and read policy
# ---------------------------------------------------------------------------


def _load_state_readonly(state_dir: str | Path | None = None) -> dict[str, Any]:
    """Load state.json strictly read-only (no mkdir, no lock, no writes)."""
    store = StateStore(state_dir)
    if not store.state_path.is_file():
        return default_state()
    return store.load()


def resolve_conversation_caller(
    state: Mapping[str, Any],
    *,
    target_cli: str | None = None,
    env: Mapping[str, str] | None = None,
    start_pid: int | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], list[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    start_time_fn: Callable[[int], int | None] | None = None,
) -> CallerContext:
    """Resolve caller identity and (if known) caller session/card strictly read-only."""
    env_map = os.environ if env is None else env
    ident = resolve_caller(
        action="read",
        target=target_cli or "",
        env=env_map,
        state=dict(state),
        start_pid=start_pid,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
    )

    env_tid = (
        (get_env_ci(env_map, "CLI_HUB_TERM_ID") or "").strip()
        or (get_env_ci(env_map, "LORDOFAGENT_TERM_ID") or "").strip()
        or None
    )
    env_task_id = (
        (get_env_ci(env_map, "LORDOFAGENT_TASK_ID") or "").strip()
        or ident.caller_task_id
        or None
    )

    # Unknown callers skip same-card resolution when no bound terminal/task hint exists.
    if ident.caller == "unknown" and env_tid is None and env_task_id is None:
        return CallerContext(identity=ident)

    eff_ancestors: list[int] | None = None
    if ident.ancestor_pids:
        eff_ancestors = list(ident.ancestor_pids)
    elif get_ancestors is not None:
        eff_ancestors = list(get_ancestors())

    eff_start_fn = get_process_start_time_ms if start_time_fn is None else start_time_fn

    caller_tid, caller_skey, caller_cid = _resolve_parent_in_state(
        state,
        parent_term_id=env_tid,
        parent_task_id=env_task_id,
        ancestor_pids=eff_ancestors,
        get_ancestors=(
            get_ancestors
            if get_ancestors is not None
            else (
                (lambda: list(ident.ancestor_pids))
                if proc_map is not None
                else toolhelp32_parent_chain
            )
        ),
        start_fn=eff_start_fn,
    )

    return CallerContext(
        identity=ident,
        caller_task_id=caller_tid,
        caller_session_key=caller_skey,
        caller_card_id=caller_cid,
    )


def check_conversation_read_policy(
    caller_ctx: CallerContext,
    target_cli: str,
    *,
    config_dir: str | Path | None = None,
    policy_data: dict[str, Any] | None = None,
    roster_data: Mapping[str, Any] | None = None,
    state: Mapping[str, Any] | None = None,
) -> PolicyDecision:
    """Enforce policy action 'read' for (caller -> target_cli).

    Known callers evaluate their exact (caller, target_cli, 'read') policy cell.
    An 'unknown' caller (e.g. sandboxed or detached process without parent visibility)
    is permitted ONLY when policy is valid and every known caller is allowed to read
    target_cli — so an unknown caller can never bypass any configured deny rule while
    still working cleanly under default allow-all read policies.
    """
    validate_cli(target_cli)
    ident = caller_ctx.identity
    state_dict = dict(state) if isinstance(state, Mapping) else None

    if ident.caller != "unknown":
        dec = evaluate_policy(
            ident.caller,
            target_cli,
            "read",
            config_dir=config_dir,
            policy_data=policy_data,
            roster_data=roster_data,
            state=state_dict,
            caller_identity=ident,
        )
        return require_policy_allow(dec, allow_note_only=False)

    # Unknown caller: verify policy is valid and unanimously allows read for target_cli.
    known_decisions = [
        evaluate_policy(
            c,
            target_cli,
            "read",
            config_dir=config_dir,
            policy_data=policy_data,
            roster_data=roster_data,
            state=state_dict,
        )
        for c in _KNOWN_NON_UNKNOWN_CALLERS
    ]
    if all(d.config_valid and d.allowed for d in known_decisions):
        ref = known_decisions[0]
        return PolicyDecision(
            allowed=True,
            effect="allow",
            caller="unknown",
            caller_source=ident.source,
            target=target_cli,
            action="read",
            source="unanimous_read_allow",
            reason=(
                f"read of {target_cli} is allowed for all known callers; "
                "unknown caller permitted (strictly read-only)"
            ),
            config_valid=True,
            config_dir=ref.config_dir,
            policy_path=ref.policy_path,
        )

    denied_callers = [d.caller for d in known_decisions if not d.allowed]
    any_invalid = any(not d.config_valid for d in known_decisions)
    base_dec = evaluate_policy(
        "unknown",
        target_cli,
        "read",
        config_dir=config_dir,
        policy_data=policy_data,
        roster_data=roster_data,
        state=state_dict,
        caller_identity=ident,
    )
    if any_invalid:
        msg = f"policy denied for (unknown, {target_cli}, read): policy configuration is invalid or unreadable"
    else:
        msg = (
            f"policy denied for (unknown, {target_cli}, read): "
            f"read of {target_cli} is restricted for caller(s) {', '.join(denied_callers)}"
        )
    raise PolicyDeniedError(msg, decision=base_dec)


# ---------------------------------------------------------------------------
# Candidate discovery & target resolution (never guess silently)
# ---------------------------------------------------------------------------


def _parse_iso_timestamp_epoch(raw: Any) -> float | None:
    if not isinstance(raw, str):
        return None
    clean = raw.strip()
    if not clean:
        return None
    if clean.endswith("Z"):
        clean = clean[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(clean)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def _resolved_transcript_path(cli: str, raw_path: Any) -> Path | None:
    if not isinstance(raw_path, str) or not raw_path.strip():
        return None
    p = Path(raw_path.strip())
    return _resolve_agy_path(p) if cli == "agy" else p


def _is_subagent_session(sess: Mapping[str, Any]) -> bool:
    if sess.get("parent_session_key"):
        return True
    extra = sess.get("extra")
    if isinstance(extra, Mapping):
        if extra.get("parent_conversation_id"):
            return True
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
            return True
    return False


def _is_session_live(state: Mapping[str, Any], skey: str, sess: Mapping[str, Any]) -> bool:
    if sess.get("closed") is True or sess.get("status") == "closed":
        return False
    terminals = state.get("terminals")
    tid = sess.get("term_id")
    if isinstance(tid, str) and tid.strip() and isinstance(terminals, Mapping):
        term = terminals.get(tid.strip())
        if isinstance(term, Mapping) and term.get("closed") is True:
            return False

    # Completed/failed/cancelled background task sessions that have not been
    # taken over into an open interactive terminal are not live sessions.
    task_id = sess.get("task_id")
    if isinstance(task_id, str) and task_id.strip():
        tasks = state.get("tasks")
        trec = tasks.get(task_id.strip()) if isinstance(tasks, Mapping) else None
        if isinstance(trec, Mapping) and trec.get("status") in TERMINAL_TASK_STATUSES:
            if not is_live_loa_interactive_session(dict(state), dict(sess)):
                return False

    return True


def _session_effective_title(
    state: Mapping[str, Any], skey: str, sess: Mapping[str, Any]
) -> str:
    cli = str(sess.get("cli") or "")
    fallback_lbl = (
        sess.get("label")
        if isinstance(sess.get("label"), str) and sess.get("label").strip()
        else str(sess.get("session_id") or skey)
    )
    resolved, _ = resolve_effective_title(
        cli=cli,
        user_label=sess.get("user_label") if isinstance(sess.get("user_label"), str) else None,
        native_title=sess.get("native_title") if isinstance(sess.get("native_title"), str) else None,
        first_prompt_title=(
            sess.get("first_prompt_title")
            if isinstance(sess.get("first_prompt_title"), str)
            else None
        ),
        existing_label=fallback_lbl,
        task_title=resolve_linked_task_title(dict(state), skey, dict(sess)),
    )
    return resolved


def _session_last_active(
    sess: Mapping[str, Any], resolved_tpath: Path | None
) -> tuple[str | None, float | None]:
    for field_name in ("last_event_at", "updated_at"):
        val = sess.get(field_name)
        epoch = _parse_iso_timestamp_epoch(val)
        if epoch is not None:
            return str(val).strip(), epoch

    if resolved_tpath is not None:
        try:
            st = resolved_tpath.stat()
            dt = datetime.fromtimestamp(st.st_mtime, tz=timezone.utc)
            iso = dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")
            return iso, float(st.st_mtime)
        except OSError:
            pass

    val_created = sess.get("created_at")
    epoch_c = _parse_iso_timestamp_epoch(val_created)
    if epoch_c is not None:
        return str(val_created).strip(), epoch_c
    return None, None


def _build_candidate_dict(
    state: Mapping[str, Any],
    skey: str,
    sess: Mapping[str, Any],
    *,
    caller_card_id: str | None = None,
) -> dict[str, Any]:
    cli = str(sess.get("cli") or "")
    tpath = _resolved_transcript_path(cli, sess.get("transcript_path"))
    t_exists = bool(tpath is not None and tpath.is_file())
    card = find_card_for_member(dict(state), skey)
    if card is None:
        tid = sess.get("term_id")
        if isinstance(tid, str) and tid.strip():
            card = find_card_for_member(dict(state), f"term:{tid.strip()}")
    card_id = str(card["card_id"]) if isinstance(card, Mapping) and card.get("card_id") else None
    card_name = str(card["name"]) if isinstance(card, Mapping) and card.get("name") else None

    last_iso, last_epoch = _session_last_active(sess, tpath if t_exists else None)
    live = _is_session_live(state, skey, sess)
    turn_count = int(sess.get("turn_count") or 0)
    title = _session_effective_title(state, skey, sess)

    return {
        "session_key": skey,
        "session_id": str(sess.get("session_id") or ""),
        "cli": cli,
        "title": title,
        "card_id": card_id,
        "card_name": card_name,
        "last_active": last_iso,
        "_last_active_epoch": last_epoch,
        "turn_count": turn_count,
        "status": str(sess.get("status") or "unknown"),
        "live": live,
        "same_card": bool(caller_card_id and card_id == caller_card_id),
        "transcript_path": str(tpath) if tpath is not None else None,
        "transcript_exists": t_exists,
        "_is_subagent": _is_subagent_session(sess),
    }


def _public_candidate(cand: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "session_key": cand["session_key"],
        "session_id": cand["session_id"],
        "cli": cand["cli"],
        "title": cand["title"],
        "card_id": cand["card_id"],
        "card_name": cand["card_name"],
        "last_active": cand["last_active"],
        "turn_count": cand["turn_count"],
        "status": cand["status"],
        "live": cand["live"],
        "same_card": cand["same_card"],
        "transcript_exists": cand["transcript_exists"],
    }


def _candidate_sort_key(cand: Mapping[str, Any]) -> tuple[int, int, float, str]:
    epoch = cand.get("_last_active_epoch")
    return (
        0 if cand.get("same_card") else 1,
        0 if cand.get("live") else 1,
        -(float(epoch) if isinstance(epoch, (int, float)) else -1.0),
        str(cand.get("session_key") or ""),
    )


def _recency_sort_key(cand: Mapping[str, Any]) -> tuple[int, float, str]:
    epoch = cand.get("_last_active_epoch")
    has_ts = 0 if isinstance(epoch, (int, float)) else 1
    return (
        has_ts,
        -(float(epoch) if isinstance(epoch, (int, float)) else -1.0),
        str(cand.get("session_key") or ""),
    )


def list_conversation_candidates(
    state: Mapping[str, Any],
    *,
    cli: str | None = None,
    caller_ctx: CallerContext | None = None,
    include_closed: bool = False,
    include_subagents: bool = False,
) -> list[dict[str, Any]]:
    """List candidate sessions sorted same-card first, live first, then last_active desc."""
    sessions = state.get("sessions")
    if not isinstance(sessions, Mapping):
        return []
    caller_cid = caller_ctx.caller_card_id if caller_ctx is not None else None
    out: list[dict[str, Any]] = []
    for skey, sess in sessions.items():
        if not isinstance(sess, Mapping):
            continue
        s_cli = str(sess.get("cli") or "").strip().lower()
        if s_cli not in SUPPORTED_CLIS:
            continue
        if cli is not None and s_cli != cli:
            continue
        cand = _build_candidate_dict(state, str(skey), sess, caller_card_id=caller_cid)
        if not include_subagents and cand["_is_subagent"]:
            continue
        if not include_closed and not cand["live"]:
            continue
        out.append(cand)
    out.sort(key=_candidate_sort_key)
    return out


def resolve_target_session(
    state: Mapping[str, Any],
    *,
    target_cli: str | None = None,
    session_ref: str | None = None,
    caller_ctx: CallerContext | None = None,
) -> tuple[str, dict[str, Any] | None, list[dict[str, Any]], str]:
    """Resolve the target session inside the caller's own card only.

    Model callers may read only sessions bound to the same card as their own
    session. A human caller may name any session explicitly with --session.

    Returns (outcome, selected_candidate, candidates_list, reason) where outcome is:
      - 'resolved': selected_candidate is set; reason is 'explicit_session' or 'same_card'.
      - 'ambiguous': the card holds >=2 matching sessions; caller must ask the user.
      - 'not_found': no eligible session in the card (or caller card unknown).
    """
    sessions = state.get("sessions")
    if not isinstance(sessions, Mapping):
        return "not_found", None, [], "no_sessions"

    caller_cid = caller_ctx.caller_card_id if caller_ctx is not None else None
    caller_skey = caller_ctx.caller_session_key if caller_ctx is not None else None
    is_human = caller_ctx is not None and caller_ctx.identity.caller == "human"
    has_ref = isinstance(session_ref, str) and bool(session_ref.strip())

    if not is_human and not caller_cid:
        return "not_found", None, [], "caller_card_unknown"
    if target_cli is None and not has_ref:
        return "not_found", None, [], "missing_cli_or_session"

    def _in_scope(c: dict[str, Any]) -> bool:
        return is_human and has_ref or c["same_card"]

    all_cands = [
        _build_candidate_dict(state, str(skey), sess, caller_card_id=caller_cid)
        for skey, sess in sessions.items()
        if isinstance(sess, Mapping)
        and str(sess.get("cli") or "").strip().lower() in SUPPORTED_CLIS
        and (
            target_cli is None
            or str(sess.get("cli") or "").strip().lower() == target_cli
        )
    ]
    scoped = [c for c in all_cands if _in_scope(c)]

    # 1. Explicit --session <id>, matched within scope.
    if has_ref:
        ref = session_ref.strip()
        ref_low = ref.lower()
        matchers = (
            lambda c: c["session_key"] == ref
            or (target_cli is not None and c["session_key"] == f"{target_cli}:{ref}"),
            lambda c: c["session_id"] == ref,
            lambda c: len(ref_low) >= 6 and c["session_id"].lower().startswith(ref_low),
            lambda c: c["title"].lower() == ref_low
            or str((sessions.get(c["session_key"]) or {}).get("label") or "").strip().lower() == ref_low
            or str((sessions.get(c["session_key"]) or {}).get("user_label") or "").strip().lower() == ref_low,
        )
        for match in matchers:
            hits = [c for c in scoped if match(c)]
            if len(hits) == 1:
                return "resolved", hits[0], hits, "explicit_session"
            if len(hits) > 1:
                hits.sort(key=_candidate_sort_key)
                return "ambiguous", None, hits, "multiple_matching_sessions"
        return "not_found", None, [], "session_not_found"

    # 2. --from <cli>: the other session(s) of that CLI in the caller's card.
    pool = [
        c
        for c in scoped
        if c["session_key"] != caller_skey and not c["_is_subagent"]
    ]
    live = [c for c in pool if c["live"]]
    if live:
        pool = live
    pool = [c for c in pool if c["transcript_exists"]] or pool
    if not pool:
        return "not_found", None, [], "no_same_card_session"
    if len(pool) == 1:
        return "resolved", pool[0], pool, "same_card"
    pool.sort(key=_recency_sort_key)
    return "ambiguous", None, pool, "multiple_same_card_sessions"


# ---------------------------------------------------------------------------
# Bounded-memory streaming transcript parsing & compact tool extraction
# ---------------------------------------------------------------------------


def _compact_single_line(text: str, max_chars: int) -> str:
    collapsed = " ".join(text.split())
    if len(collapsed) <= max_chars:
        return collapsed
    if max_chars <= 1:
        return collapsed[:max_chars]
    return collapsed[: max_chars - 1].rstrip() + "…"


def _format_tool_args_short(args: Any, max_chars: int = DEFAULT_TOOL_ARGS_MAX_CHARS) -> str:
    if args is None or args == "" or args == {}:
        return ""
    if isinstance(args, str):
        stripped = args.strip()
        if not stripped:
            return ""
        # Try parsing JSON-encoded arguments (common in Codex function_call).
        if stripped.startswith("{") and stripped.endswith("}"):
            try:
                parsed = json.loads(stripped)
                if isinstance(parsed, dict):
                    return _format_tool_args_short(parsed, max_chars=max_chars)
            except ValueError:
                pass
        return _compact_single_line(stripped, max_chars)
    if isinstance(args, Mapping):
        parts: list[str] = []
        budget = max_chars + 40
        used = 0
        for k, v in args.items():
            if isinstance(v, str):
                v_str = json.dumps(_compact_single_line(v, 80), ensure_ascii=False)
            elif isinstance(v, (int, float, bool)) or v is None:
                v_str = json.dumps(v, ensure_ascii=False)
            else:
                try:
                    raw = json.dumps(v, ensure_ascii=False, separators=(",", ":"))
                except TypeError:
                    raw = str(v)
                v_str = _compact_single_line(raw, 80)
            piece = f"{k}={v_str}"
            parts.append(piece)
            used += len(piece) + 2
            if used >= budget:
                break
        return _compact_single_line(", ".join(parts), max_chars)
    try:
        raw = json.dumps(args, ensure_ascii=False, separators=(",", ":"))
    except TypeError:
        raw = str(args)
    return _compact_single_line(raw, max_chars)


def _format_tool_result_short(
    result: Any, max_chars: int = DEFAULT_TOOL_RESULT_MAX_CHARS
) -> str:
    if result is None:
        return ""
    if isinstance(result, str):
        return _compact_single_line(result, max_chars)
    if isinstance(result, list):
        parts: list[str] = []
        used = 0
        for item in result:
            if isinstance(item, Mapping):
                txt = item.get("text")
                if isinstance(txt, str) and txt.strip():
                    piece = _compact_single_line(txt, max_chars)
                    parts.append(piece)
                    used += len(piece)
                elif item.get("type"):
                    parts.append(f"[{item.get('type')}]")
                    used += len(str(item.get("type"))) + 2
            elif isinstance(item, str) and item.strip():
                piece = _compact_single_line(item, max_chars)
                parts.append(piece)
                used += len(piece)
            if used >= max_chars + 20:
                break
        return _compact_single_line(" ".join(parts), max_chars)
    if isinstance(result, Mapping):
        for key in ("stdout", "output", "content", "text", "error", "message"):
            val = result.get(key)
            if isinstance(val, str) and val.strip():
                return _compact_single_line(val, max_chars)
        try:
            raw = json.dumps(result, ensure_ascii=False, separators=(",", ":"))
        except TypeError:
            raw = str(result)
        return _compact_single_line(raw, max_chars)
    return _compact_single_line(str(result), max_chars)


def _iter_jsonl_offsets(
    path: Path,
) -> Iterator[tuple[int, int, int, dict[str, Any]]]:
    """Stream UTF-8 JSONL records yielding (1-based line_no, byte_start, byte_end, dict).

    Strictly read-only; skips blank lines and partial/malformed trailing JSON lines.
    """
    with open(path, "rb") as fh:
        offset = 0
        for line_no, raw_line in enumerate(fh, start=1):
            byte_start = offset
            offset += len(raw_line)
            byte_end = offset
            stripped = raw_line.strip()
            if not stripped:
                continue
            try:
                obj = json.loads(stripped.decode("utf-8", errors="replace"))
            except (ValueError, RecursionError):
                continue
            if isinstance(obj, dict):
                yield line_no, byte_start, byte_end, obj


def _read_json_at(fh: Any, byte_start: int, byte_end: int) -> dict[str, Any] | None:
    fh.seek(byte_start)
    raw = fh.read(byte_end - byte_start).strip()
    if not raw:
        return None
    try:
        obj = json.loads(raw.decode("utf-8", errors="replace"))
    except (ValueError, RecursionError):
        return None
    return obj if isinstance(obj, dict) else None


def _select_turn_numbers(
    total_turns: int,
    *,
    last_n: int | None = None,
    turns_spec: Sequence[int] | None = None,
) -> tuple[list[int], list[int]]:
    """Return (selected_existing_turns, missing_requested_turns) for 1..total_turns."""
    if total_turns <= 0:
        missing = sorted(set(int(n) for n in (turns_spec or [])))
        return [], missing
    if turns_spec is not None:
        requested = sorted(set(int(n) for n in turns_spec))
        existing = [n for n in requested if 1 <= n <= total_turns]
        missing = [n for n in requested if n < 1 or n > total_turns]
        return existing, missing
    count = DEFAULT_LAST_TURNS if last_n is None else max(1, int(last_n))
    start = max(1, total_turns - count + 1)
    return list(range(start, total_turns + 1)), []


# --- Claude bounded two-pass reader ---


@dataclass(slots=True)
class _ClaudeMeta:
    rec_idx: int
    line_no: int
    byte_start: int
    byte_end: int
    uid: str | None
    parent_uid: str | None
    has_parent_key: bool
    parent_is_null: bool
    is_user_turn: bool
    has_asst_text: bool
    has_tool_rec: bool


def _claude_record_flags(
    rec: Mapping[str, Any], *, include_tools: bool
) -> tuple[bool, bool, bool]:
    is_user_turn = bool(_extract_claude_user_text(dict(rec)))
    if is_user_turn:
        return True, False, False
    rec_type = rec.get("type")
    if rec_type == "assistant" and not rec.get("isSidechain"):
        msg = rec.get("message")
        content = msg.get("content") if isinstance(msg, Mapping) else rec.get("content")
        has_text = False
        has_tool = False
        if isinstance(content, str):
            has_text = bool(content.strip())
        elif isinstance(content, list):
            for block in content:
                if not isinstance(block, Mapping):
                    continue
                btype = block.get("type")
                if btype == "text":
                    txt = block.get("text")
                    if isinstance(txt, str) and txt.strip():
                        has_text = True
                elif include_tools and btype == "tool_use":
                    has_tool = True
        return False, has_text, has_tool
    if include_tools and rec_type == "user" and not rec.get("isSidechain"):
        msg = rec.get("message")
        content = msg.get("content") if isinstance(msg, Mapping) else rec.get("content")
        if isinstance(content, list):
            for block in content:
                if isinstance(block, Mapping) and block.get("type") == "tool_result":
                    return False, False, True
        if rec.get("tool_use_result"):
            return False, False, True
    return False, False, False


def _extract_claude_turn_tools(
    fh: Any,
    tool_metas: Sequence[_ClaudeMeta],
    *,
    args_max: int = DEFAULT_TOOL_ARGS_MAX_CHARS,
    result_max: int = DEFAULT_TOOL_RESULT_MAX_CHARS,
) -> list[ToolInvocationSummary]:
    tools: list[ToolInvocationSummary] = []
    by_id: dict[str, ToolInvocationSummary] = {}

    for meta in tool_metas:
        rec = _read_json_at(fh, meta.byte_start, meta.byte_end)
        if rec is None or rec.get("isSidechain"):
            continue
        rec_type = rec.get("type")
        msg = rec.get("message")
        content = msg.get("content") if isinstance(msg, Mapping) else rec.get("content")
        if rec_type == "assistant" and isinstance(content, list):
            for block in content:
                if not isinstance(block, Mapping) or block.get("type") != "tool_use":
                    continue
                name = str(block.get("name") or "tool").strip() or "tool"
                call_id = str(block.get("id") or "").strip() or None
                args_short = _format_tool_args_short(block.get("input"), max_chars=args_max)
                summary = ToolInvocationSummary(
                    name=name,
                    args_short=args_short,
                    call_id=call_id,
                )
                tools.append(summary)
                if call_id:
                    by_id[call_id] = summary
        elif rec_type == "user":
            matched_any = False
            if isinstance(content, list):
                for block in content:
                    if not isinstance(block, Mapping) or block.get("type") != "tool_result":
                        continue
                    matched_any = True
                    tuid = str(block.get("tool_use_id") or "").strip() or None
                    res_short = _format_tool_result_short(
                        block.get("content"), max_chars=result_max
                    )
                    is_err = bool(block.get("is_error"))
                    if tuid and tuid in by_id:
                        by_id[tuid].result_short = res_short
                        by_id[tuid].is_error = is_err
                    else:
                        tools.append(
                            ToolInvocationSummary(
                                name="tool_result",
                                result_short=res_short,
                                is_error=is_err,
                                call_id=tuid,
                            )
                        )
            if not matched_any and rec.get("tool_use_result"):
                res_short = _format_tool_result_short(
                    rec.get("tool_use_result"), max_chars=result_max
                )
                if tools and not tools[-1].result_short:
                    tools[-1].result_short = res_short
                elif res_short:
                    tools.append(
                        ToolInvocationSummary(name="tool_result", result_short=res_short)
                    )
    return tools


def _read_claude_turns_bounded(
    path: Path,
    *,
    last_n: int | None = None,
    turns_spec: Sequence[int] | None = None,
    include_tools: bool = False,
) -> tuple[list[ConversationTurn], int, list[int]]:
    by_uuid: dict[str, _ClaudeMeta] = {}
    non_sidechain: list[_ClaudeMeta] = []
    last_prompts: list[tuple[int, Any]] = []
    last_tree_idx = -1
    last_tree_uuid: str | None = None
    has_parent_field = False

    for rec_idx, (line_no, b_start, b_end, rec) in enumerate(_iter_jsonl_offsets(path)):
        if rec.get("type") == "last-prompt":
            last_prompts.append((rec_idx, rec.get("leafUuid")))
        if rec.get("isSidechain"):
            continue
        raw_uid = rec.get("uuid")
        clean_uid = raw_uid.strip() if isinstance(raw_uid, str) and raw_uid.strip() else None
        parent_uid = _claude_parent_uuid(rec)
        has_pk = "parentUuid" in rec or "logicalParentUuid" in rec
        p_is_null = "parentUuid" in rec and rec.get("parentUuid") is None
        is_user, has_text, has_tool = _claude_record_flags(
            rec, include_tools=include_tools
        )
        meta = _ClaudeMeta(
            rec_idx=rec_idx,
            line_no=line_no,
            byte_start=b_start,
            byte_end=b_end,
            uid=clean_uid,
            parent_uid=parent_uid,
            has_parent_key=has_pk,
            parent_is_null=p_is_null,
            is_user_turn=is_user,
            has_asst_text=has_text,
            has_tool_rec=has_tool,
        )
        non_sidechain.append(meta)
        if clean_uid is not None:
            by_uuid[clean_uid] = meta
            last_tree_idx = rec_idx
            last_tree_uuid = clean_uid
            if has_pk:
                has_parent_field = True

    # Resolve active branch (exact parity with transcripts._extract_claude_active_records).
    if not by_uuid or not has_parent_field:
        active = non_sidechain
    else:
        resolved_edges = 0
        has_null_root = False
        for m in by_uuid.values():
            if m.parent_uid is not None:
                if m.parent_uid in by_uuid:
                    resolved_edges += 1
            elif m.parent_is_null:
                has_null_root = True

        if resolved_edges == 0 and not has_null_root and len(by_uuid) > 1:
            active = non_sidechain
        else:
            assert last_tree_uuid is not None
            last_tree_ancestors: set[str] = set()
            cur: str | None = last_tree_uuid
            while cur and cur not in last_tree_ancestors:
                last_tree_ancestors.add(cur)
                entry = by_uuid.get(cur)
                if entry is None:
                    break
                cur = entry.parent_uid

            active_leaf = last_tree_uuid
            for lp_idx, cand in reversed(last_prompts):
                if lp_idx <= last_tree_idx:
                    break
                if (
                    _is_nonzero_uuid(cand)
                    and str(cand).strip() in by_uuid
                    and str(cand).strip() not in last_tree_ancestors
                ):
                    active_leaf = str(cand).strip()
                break

            chain: list[_ClaudeMeta] = []
            visited: set[str] = set()
            cur = active_leaf
            while cur and cur not in visited:
                visited.add(cur)
                entry = by_uuid.get(cur)
                if entry is None:
                    break
                chain.append(entry)
                cur = entry.parent_uid
            chain.reverse()
            active = chain

    # Group active branch into turns 1..N.
    turn_spans: list[tuple[_ClaudeMeta, list[_ClaudeMeta], list[_ClaudeMeta]]] = []
    cur_span: tuple[_ClaudeMeta, list[_ClaudeMeta], list[_ClaudeMeta]] | None = None
    for m in active:
        if m.is_user_turn:
            cur_span = (m, [], [])
            turn_spans.append(cur_span)
            continue
        if cur_span is not None:
            if m.has_asst_text:
                cur_span[1].append(m)
            if include_tools and m.has_tool_rec:
                cur_span[2].append(m)

    total_turns = len(turn_spans)
    selected_nums, missing_nums = _select_turn_numbers(
        total_turns, last_n=last_n, turns_spec=turns_spec
    )
    if not selected_nums:
        return [], total_turns, missing_nums

    out_turns: list[ConversationTurn] = []
    with open(path, "rb") as fh:
        for tnum in selected_nums:
            user_meta, asst_metas, tool_metas = turn_spans[tnum - 1]
            u_rec = _read_json_at(fh, user_meta.byte_start, user_meta.byte_end) or {}
            user_text = _extract_claude_user_text(u_rec)
            ts = u_rec.get("timestamp")
            uid_val = u_rec.get("uuid")

            msg_text_order: list[str] = []
            msg_text_chunks: dict[str, list[str]] = {}
            for a_idx, a_meta in enumerate(asst_metas):
                a_rec = _read_json_at(fh, a_meta.byte_start, a_meta.byte_end)
                if a_rec is None:
                    continue
                msg_id, text = _extract_claude_assistant_text(a_rec)
                if text:
                    gkey = msg_id if msg_id else f"_rec_{a_idx}"
                    if gkey not in msg_text_chunks:
                        msg_text_order.append(gkey)
                        msg_text_chunks[gkey] = []
                    msg_text_chunks[gkey].append(text)

            final_assistant = ""
            for gkey in reversed(msg_text_order):
                joined = "\n".join(msg_text_chunks[gkey]).strip()
                if joined:
                    final_assistant = joined
                    break

            tools = (
                _extract_claude_turn_tools(fh, tool_metas) if include_tools else []
            )
            out_turns.append(
                ConversationTurn(
                    turn=tnum,
                    user_text=user_text,
                    assistant_text=final_assistant,
                    timestamp=str(ts) if ts is not None else None,
                    turn_id=str(uid_val) if uid_val is not None else None,
                    tools=tools,
                )
            )
    return out_turns, total_turns, missing_nums


# --- Codex bounded two-pass reader ---


@dataclass(slots=True)
class _CodexMeta:
    file_idx: int
    byte_start: int
    byte_end: int
    ordinal: int | None
    kind: str  # rollback, um_event, um_empty, user_resp, asst, tool
    turn_id: str | None = None
    aux: int = 0  # rollback num_turns or assistant tier (0..3)


def _classify_codex_record(
    rec: Mapping[str, Any], *, include_tools: bool
) -> tuple[str | None, str | None, int]:
    rec_type = rec.get("type")
    if rec_type == "event_msg":
        payload = rec.get("payload")
        if isinstance(payload, Mapping) and payload.get("type") == "thread_rolled_back":
            num_turns = payload.get("num_turns")
            if type(num_turns) is int and num_turns > 0:
                return "rollback", None, num_turns
            return None, None, 0

    tid = _extract_codex_record_turn_id(dict(rec))
    if _is_codex_user_message_event(dict(rec)):
        utext = _extract_codex_user_event_text(dict(rec))
        return ("um_event" if utext else "um_empty"), tid, 0

    if _is_codex_user_response_item(dict(rec)):
        utext = _extract_codex_response_text(
            dict(rec["payload"]), skip_system_wrappers=True
        )
        if utext:
            return "user_resp", tid, 0
        return None, None, 0

    if rec_type == "response_item":
        payload = rec.get("payload")
        if isinstance(payload, Mapping):
            ptype = payload.get("type")
            if ptype == "message":
                role = payload.get("role")
                if role == "assistant":
                    txt = _extract_codex_response_text(dict(payload))
                    if txt:
                        phase = payload.get("phase")
                        if phase == "final_answer":
                            return "asst", tid, 0
                        if phase is None:
                            return "asst", tid, 1
            elif include_tools and (
                ptype in _CODEX_TOOL_CALL_TYPES or ptype in _CODEX_TOOL_OUTPUT_TYPES
            ):
                return "tool", tid, 0
    elif rec_type == "event_msg":
        txt, phase = _extract_codex_agent_event_text(dict(rec))
        if txt:
            if phase == "final_answer":
                return "asst", tid, 2
            if phase is None:
                return "asst", tid, 3
        if include_tools:
            payload = rec.get("payload")
            if isinstance(payload, Mapping) and payload.get("type") == "item_completed":
                item = payload.get("item")
                if isinstance(item, Mapping) and item.get("type") in (
                    "mcp_tool_call",
                    "tool_call",
                    "function_call",
                ):
                    return "tool", tid, 1

    return None, None, 0


def _scan_codex_segment_metas(
    path: Path,
    *,
    file_table: list[Path],
    include_tools: bool,
    end_ordinal_exclusive: Any = None,
    end_byte_offset: Any = None,
    depth: int = 0,
    seen: set[str] | None = None,
    allow_recursive_search: bool = False,
    lookup_budget: dict[str, Any] | None = None,
    status_out: dict[str, Any] | None = None,
) -> list[_CodexMeta]:
    if depth >= 32 or not path.exists():
        if status_out is not None:
            status_out["earlier_history_missing"] = True
        return []
    if seen is None:
        seen = set()
    try:
        real_p = os.path.normcase(os.path.realpath(str(path)))
    except OSError:
        real_p = os.path.normcase(os.path.abspath(str(path)))
    if real_p in seen:
        return []
    seen.add(real_p)

    file_idx = len(file_table)
    file_table.append(path)

    end_ord = end_ordinal_exclusive if type(end_ordinal_exclusive) is int else None
    end_byte = end_byte_offset if type(end_byte_offset) is int else None

    first_session_meta_seen = False
    history_base: dict[str, Any] | None = None
    has_ordinals = False
    raw_own: list[_CodexMeta] = []

    try:
        for _, b_start, b_end, rec in _iter_jsonl_offsets(path):
            ord_val = rec.get("ordinal")
            rec_ord = ord_val if type(ord_val) is int else None
            if rec_ord is not None:
                has_ordinals = True
            if not first_session_meta_seen and rec.get("type") == "session_meta":
                first_session_meta_seen = True
                payload = rec.get("payload")
                if isinstance(payload, dict) and isinstance(payload.get("history_base"), dict):
                    history_base = payload["history_base"]
            kind, tid, aux = _classify_codex_record(rec, include_tools=include_tools)
            if kind is not None:
                raw_own.append(
                    _CodexMeta(
                        file_idx=file_idx,
                        byte_start=b_start,
                        byte_end=b_end,
                        ordinal=rec_ord,
                        kind=kind,
                        turn_id=tid,
                        aux=aux,
                    )
                )
    except OSError:
        if status_out is not None:
            status_out["earlier_history_missing"] = True
        return []

    earlier: list[_CodexMeta] = []
    if isinstance(history_base, dict) and isinstance(history_base.get("thread_id"), str):
        anc_path = _find_codex_ancestor_file(
            path,
            history_base["thread_id"],
            allow_recursive_search=allow_recursive_search,
            lookup_budget=lookup_budget,
        )
        if anc_path is not None:
            earlier = _scan_codex_segment_metas(
                anc_path,
                file_table=file_table,
                include_tools=include_tools,
                end_ordinal_exclusive=history_base.get("end_ordinal_exclusive"),
                end_byte_offset=history_base.get("end_byte_offset"),
                depth=depth + 1,
                seen=seen,
                allow_recursive_search=allow_recursive_search,
                lookup_budget=lookup_budget,
                status_out=status_out,
            )
            if end_ord is not None:
                earlier = [
                    m for m in earlier if m.ordinal is None or m.ordinal < end_ord
                ]
        elif status_out is not None:
            status_out["earlier_history_missing"] = True

    if depth == 0:
        return earlier + raw_own

    own_sliced: list[_CodexMeta] = []
    for m in raw_own:
        if end_ord is not None and has_ordinals:
            if m.ordinal is not None:
                if m.ordinal < end_ord:
                    own_sliced.append(m)
            elif end_byte is not None and m.byte_start < end_byte:
                own_sliced.append(m)
        elif end_byte is not None:
            if m.byte_start < end_byte:
                own_sliced.append(m)
        else:
            own_sliced.append(m)

    return earlier + own_sliced


def _extract_codex_turn_tools(
    open_files: dict[int, Any],
    file_table: Sequence[Path],
    tool_metas: Sequence[_CodexMeta],
    *,
    args_max: int = DEFAULT_TOOL_ARGS_MAX_CHARS,
    result_max: int = DEFAULT_TOOL_RESULT_MAX_CHARS,
) -> list[ToolInvocationSummary]:
    tools: list[ToolInvocationSummary] = []
    by_call_id: dict[str, ToolInvocationSummary] = {}

    def _get_fh(fidx: int) -> Any:
        fh = open_files.get(fidx)
        if fh is None:
            fh = open(file_table[fidx], "rb")
            open_files[fidx] = fh
        return fh

    for meta in tool_metas:
        rec = _read_json_at(_get_fh(meta.file_idx), meta.byte_start, meta.byte_end)
        if rec is None:
            continue
        rec_type = rec.get("type")
        payload = rec.get("payload")
        if not isinstance(payload, Mapping):
            continue

        if rec_type == "response_item":
            ptype = payload.get("type")
            call_id = str(payload.get("call_id") or payload.get("id") or "").strip() or None
            if ptype in _CODEX_TOOL_CALL_TYPES:
                name = str(payload.get("name") or "").strip()
                if not name:
                    if ptype == "local_shell_call":
                        name = "shell"
                    elif ptype == "web_search_call":
                        name = "web_search"
                    else:
                        name = str(ptype)
                raw_args = (
                    payload.get("arguments")
                    if payload.get("arguments") is not None
                    else (
                        payload.get("input")
                        if payload.get("input") is not None
                        else payload.get("action")
                    )
                )
                summary = ToolInvocationSummary(
                    name=name,
                    args_short=_format_tool_args_short(raw_args, max_chars=args_max),
                    call_id=call_id,
                )
                tools.append(summary)
                if call_id:
                    by_call_id[call_id] = summary
            elif ptype in _CODEX_TOOL_OUTPUT_TYPES:
                res_short = _format_tool_result_short(
                    payload.get("output"), max_chars=result_max
                )
                if call_id and call_id in by_call_id:
                    by_call_id[call_id].result_short = res_short
                else:
                    tools.append(
                        ToolInvocationSummary(
                            name=str(payload.get("name") or "tool_output"),
                            result_short=res_short,
                            call_id=call_id,
                        )
                    )
        elif rec_type == "event_msg" and payload.get("type") == "item_completed":
            item = payload.get("item")
            if not isinstance(item, Mapping):
                continue
            call_id = str(item.get("call_id") or item.get("id") or "").strip() or None
            if call_id and call_id in by_call_id:
                continue
            name = str(item.get("name") or item.get("tool_name") or item.get("type") or "tool")
            raw_args = item.get("arguments") or item.get("input") or item.get("args")
            raw_res = item.get("output") or item.get("result")
            summary = ToolInvocationSummary(
                name=name,
                args_short=_format_tool_args_short(raw_args, max_chars=args_max),
                result_short=_format_tool_result_short(raw_res, max_chars=result_max),
                call_id=call_id,
            )
            tools.append(summary)
            if call_id:
                by_call_id[call_id] = summary

    return tools


def _read_codex_turns_bounded(
    path: Path,
    *,
    last_n: int | None = None,
    turns_spec: Sequence[int] | None = None,
    include_tools: bool = False,
    allow_recursive_search: bool = False,
    lookup_budget: dict[str, Any] | None = None,
    status_out: dict[str, Any] | None = None,
) -> tuple[list[ConversationTurn], int, list[int]]:
    file_table: list[Path] = []
    metas = _scan_codex_segment_metas(
        path,
        file_table=file_table,
        include_tools=include_tools,
        allow_recursive_search=allow_recursive_search,
        lookup_budget=lookup_budget,
        status_out=status_out,
    )

    um_turn_ids: set[str] = {
        m.turn_id
        for m in metas
        if m.kind in ("um_event", "um_empty") and m.turn_id
    }

    # Each turn span: (user_meta, best_asst_by_tier[4], tool_metas)
    turn_spans: list[tuple[_CodexMeta, list[_CodexMeta | None], list[_CodexMeta]]] = []
    cur_span: tuple[_CodexMeta, list[_CodexMeta | None], list[_CodexMeta]] | None = None

    for m in metas:
        if m.kind == "rollback":
            pop_count = min(m.aux, len(turn_spans))
            if pop_count > 0:
                del turn_spans[-pop_count:]
            cur_span = None
            continue

        if m.kind == "um_event":
            cur_span = (m, [None, None, None, None], [])
            turn_spans.append(cur_span)
            continue

        if m.kind == "um_empty":
            continue

        if m.kind == "user_resp":
            if m.turn_id and m.turn_id in um_turn_ids:
                continue
            cur_span = (m, [None, None, None, None], [])
            turn_spans.append(cur_span)
            continue

        if cur_span is None:
            continue

        if m.kind == "asst":
            tier = m.aux
            if 0 <= tier <= 3:
                cur_span[1][tier] = m
        elif include_tools and m.kind == "tool":
            cur_span[2].append(m)

    total_turns = len(turn_spans)
    selected_nums, missing_nums = _select_turn_numbers(
        total_turns, last_n=last_n, turns_spec=turns_spec
    )
    if not selected_nums:
        return [], total_turns, missing_nums

    out_turns: list[ConversationTurn] = []
    open_files: dict[int, Any] = {}
    try:
        def _get_fh(fidx: int) -> Any:
            fh = open_files.get(fidx)
            if fh is None:
                fh = open(file_table[fidx], "rb")
                open_files[fidx] = fh
            return fh

        for tnum in selected_nums:
            user_meta, asst_tiers, tool_metas = turn_spans[tnum - 1]
            u_rec = (
                _read_json_at(
                    _get_fh(user_meta.file_idx), user_meta.byte_start, user_meta.byte_end
                )
                or {}
            )
            if user_meta.kind == "um_event":
                user_text = _extract_codex_user_event_text(u_rec)
            else:
                user_text = _extract_codex_response_text(
                    u_rec.get("payload") or {}, skip_system_wrappers=True
                )
            ts = u_rec.get("timestamp")
            tid = user_meta.turn_id

            winning_asst: _CodexMeta | None = None
            for cand in asst_tiers:
                if cand is not None:
                    winning_asst = cand
                    break

            assistant_text = ""
            if winning_asst is not None:
                a_rec = (
                    _read_json_at(
                        _get_fh(winning_asst.file_idx),
                        winning_asst.byte_start,
                        winning_asst.byte_end,
                    )
                    or {}
                )
                if winning_asst.aux in (0, 1):
                    assistant_text = _extract_codex_response_text(
                        a_rec.get("payload") or {}
                    )
                else:
                    assistant_text, _ = _extract_codex_agent_event_text(a_rec)

            tools = (
                _extract_codex_turn_tools(open_files, file_table, tool_metas)
                if include_tools
                else []
            )
            out_turns.append(
                ConversationTurn(
                    turn=tnum,
                    user_text=user_text,
                    assistant_text=assistant_text,
                    timestamp=str(ts) if ts is not None else None,
                    turn_id=tid,
                    tools=tools,
                )
            )
    finally:
        for fh in open_files.values():
            try:
                fh.close()
            except OSError:
                pass

    return out_turns, total_turns, missing_nums


# --- agy bounded two-pass reader ---


@dataclass(slots=True)
class _AgyMeta:
    byte_start: int
    byte_end: int
    kind: str  # user_turn, asst_final, tool_call, tool_res


def _extract_agy_turn_tools(
    fh: Any,
    tool_metas: Sequence[_AgyMeta],
    *,
    args_max: int = DEFAULT_TOOL_ARGS_MAX_CHARS,
    result_max: int = DEFAULT_TOOL_RESULT_MAX_CHARS,
) -> list[ToolInvocationSummary]:
    tools: list[ToolInvocationSummary] = []
    pending_fifo: list[ToolInvocationSummary] = []
    by_id: dict[str, ToolInvocationSummary] = {}

    for meta in tool_metas:
        rec = _read_json_at(fh, meta.byte_start, meta.byte_end)
        if rec is None:
            continue
        if meta.kind == "tool_call":
            raw_calls = rec.get("tool_calls")
            if isinstance(raw_calls, list):
                for tc in raw_calls:
                    if not isinstance(tc, Mapping):
                        continue
                    name = str(tc.get("name") or "tool").strip() or "tool"
                    raw_args = (
                        tc.get("args")
                        if tc.get("args") is not None
                        else (
                            tc.get("arguments")
                            if tc.get("arguments") is not None
                            else tc.get("input")
                        )
                    )
                    cid = str(tc.get("id") or "").strip() or None
                    summary = ToolInvocationSummary(
                        name=name,
                        args_short=_format_tool_args_short(raw_args, max_chars=args_max),
                        call_id=cid,
                    )
                    tools.append(summary)
                    pending_fifo.append(summary)
                    if cid:
                        by_id[cid] = summary
        elif meta.kind == "tool_res":
            res_short = _format_tool_result_short(
                rec.get("content") if rec.get("content") is not None else rec.get("result"),
                max_chars=result_max,
            )
            cid = str(rec.get("tool_call_id") or rec.get("call_id") or "").strip() or None
            if cid and cid in by_id:
                target = by_id[cid]
                target.result_short = res_short
                if target in pending_fifo:
                    pending_fifo.remove(target)
            elif pending_fifo:
                target = pending_fifo.pop(0)
                target.result_short = res_short
            elif res_short:
                tools.append(ToolInvocationSummary(name="tool_result", result_short=res_short))

    return tools


def _read_agy_turns_bounded(
    path: Path,
    *,
    last_n: int | None = None,
    turns_spec: Sequence[int] | None = None,
    include_tools: bool = False,
) -> tuple[list[ConversationTurn], int, list[int]]:
    resolved = _resolve_agy_path(path)
    has_any_step = False
    max_step = -1
    active_by_step: dict[int, _AgyMeta] = {}
    unindexed: list[_AgyMeta] = []
    raw_order: list[_AgyMeta] = []

    for _, b_start, b_end, rec in _iter_jsonl_offsets(resolved):
        rec_type = rec.get("type")
        source = rec.get("source")
        step_idx = rec.get("step_index")
        is_int_step = type(step_idx) is int
        if is_int_step:
            has_any_step = True

        is_user_explicit = rec_type == "USER_INPUT" and source == "USER_EXPLICIT"
        kind: str | None = None
        if is_user_explicit:
            if _extract_agy_user_text(rec):
                kind = "user_turn"
        elif rec_type == "PLANNER_RESPONSE":
            if rec.get("tool_calls"):
                if include_tools:
                    kind = "tool_call"
            else:
                content = rec.get("content")
                if isinstance(content, str) and content.strip():
                    kind = "asst_final"
        elif include_tools and rec_type in ("GENERIC", "TOOL_RESULT", "tool_result"):
            kind = "tool_res"

        meta = (
            _AgyMeta(byte_start=b_start, byte_end=b_end, kind=kind)
            if kind is not None
            else None
        )
        if meta is not None:
            raw_order.append(meta)

        if not is_int_step:
            if meta is not None:
                unindexed.append(meta)
            continue

        if is_user_explicit and step_idx <= max_step:
            for k in [k for k in active_by_step if k >= step_idx]:
                del active_by_step[k]
            if meta is not None:
                active_by_step[step_idx] = meta
            max_step = step_idx
        else:
            if meta is not None:
                active_by_step[step_idx] = meta
            else:
                active_by_step.pop(step_idx, None)
            if step_idx > max_step:
                max_step = step_idx

    if not has_any_step:
        active = raw_order
    else:
        active = [active_by_step[k] for k in sorted(active_by_step)] + unindexed

    # Group into turns 1..N: (user_meta, last_asst_meta, tool_metas)
    turn_spans: list[list[Any]] = []
    cur_span: list[Any] | None = None
    for m in active:
        if m.kind == "user_turn":
            cur_span = [m, None, []]
            turn_spans.append(cur_span)
            continue
        if cur_span is None:
            continue
        if m.kind == "asst_final":
            cur_span[1] = m
        elif include_tools and m.kind in ("tool_call", "tool_res"):
            cur_span[2].append(m)

    total_turns = len(turn_spans)
    selected_nums, missing_nums = _select_turn_numbers(
        total_turns, last_n=last_n, turns_spec=turns_spec
    )
    if not selected_nums:
        return [], total_turns, missing_nums

    out_turns: list[ConversationTurn] = []
    with open(resolved, "rb") as fh:
        for tnum in selected_nums:
            user_meta, asst_meta, tool_metas = turn_spans[tnum - 1]
            u_rec = _read_json_at(fh, user_meta.byte_start, user_meta.byte_end) or {}
            user_text = _extract_agy_user_text(u_rec)
            ts = u_rec.get("created_at") or u_rec.get("timestamp")

            assistant_text = ""
            if asst_meta is not None:
                a_rec = _read_json_at(fh, asst_meta.byte_start, asst_meta.byte_end) or {}
                content = a_rec.get("content")
                if isinstance(content, str):
                    assistant_text = content.strip()

            tools = (
                _extract_agy_turn_tools(fh, tool_metas) if include_tools else []
            )
            out_turns.append(
                ConversationTurn(
                    turn=tnum,
                    user_text=user_text,
                    assistant_text=assistant_text,
                    timestamp=str(ts) if ts is not None else None,
                    turn_id=None,
                    tools=tools,
                )
            )
    return out_turns, total_turns, missing_nums


def read_transcript_turns_bounded(
    cli: str,
    path: str | Path,
    *,
    last_n: int | None = None,
    turns_spec: Sequence[int] | None = None,
    include_tools: bool = False,
    allow_recursive_search: bool = False,
    lookup_budget: dict[str, Any] | None = None,
    status_out: dict[str, Any] | None = None,
) -> tuple[list[ConversationTurn], int, list[int]]:
    """Read selected visible turns with bounded memory and exact turn-picker numbering."""
    validate_cli(cli)
    p = Path(path)
    if cli == "claude":
        return _read_claude_turns_bounded(
            p, last_n=last_n, turns_spec=turns_spec, include_tools=include_tools
        )
    if cli == "codex":
        return _read_codex_turns_bounded(
            p,
            last_n=last_n,
            turns_spec=turns_spec,
            include_tools=include_tools,
            allow_recursive_search=allow_recursive_search,
            lookup_budget=lookup_budget,
            status_out=status_out,
        )
    return _read_agy_turns_bounded(
        p, last_n=last_n, turns_spec=turns_spec, include_tools=include_tools
    )


# ---------------------------------------------------------------------------
# Per-turn truncation & Markdown / JSON rendering
# ---------------------------------------------------------------------------


def _apply_turn_char_cap(
    turn: ConversationTurn,
    *,
    max_turn_chars: int,
    full: bool,
) -> dict[str, Any]:
    u_orig = turn.user_text
    a_orig = turn.assistant_text
    orig_total = len(u_orig) + len(a_orig)

    if full or max_turn_chars <= 0 or orig_total <= max_turn_chars:
        u_out = u_orig
        a_out = a_orig
        truncated = False
    else:
        truncated = True
        u_len = len(u_orig)
        a_len = len(a_orig)
        if u_len <= max_turn_chars // 3:
            u_cap = u_len
            a_cap = max(0, max_turn_chars - u_cap)
        elif a_len <= max_turn_chars // 2:
            a_cap = a_len
            u_cap = max(0, max_turn_chars - a_cap)
        else:
            u_cap = max(1, (max_turn_chars * 2) // 5)
            a_cap = max(1, max_turn_chars - u_cap)

        u_out = u_orig if u_len <= u_cap else (u_orig[:u_cap].rstrip() + "…")
        a_out = a_orig if a_len <= a_cap else (a_orig[:a_cap].rstrip() + "…")

    shown_total = len(u_out) + len(a_out)
    item: dict[str, Any] = {
        "turn": turn.turn,
        "user_text": u_out,
        "assistant_text": a_out,
        "timestamp": turn.timestamp,
        "turn_id": turn.turn_id,
        "truncated": truncated,
        "original_chars": orig_total,
        "shown_chars": shown_total,
    }
    if truncated:
        item["truncation_hint"] = f"truncated, use --turns {turn.turn} --full"
    if turn.tools:
        item["tools"] = [t.to_dict() for t in turn.tools]
    return item


def render_conversation_markdown(
    *,
    session_info: Mapping[str, Any],
    turns_rendered: Sequence[Mapping[str, Any]],
    total_turns: int,
    include_tools: bool,
    resolution: str,
    missing_turns: Sequence[int] = (),
    earlier_history_missing: bool = False,
) -> str:
    cli = str(session_info.get("cli") or "")
    assistant_label = CLI_ASSISTANT_LABELS.get(cli, cli)
    title = str(session_info.get("title") or session_info.get("session_key") or "")
    skey = str(session_info.get("session_key") or "")
    card_name = session_info.get("card_name")
    card_id = session_info.get("card_id")
    card_disp = (
        f"{card_name} (`{card_id}`)"
        if card_name and card_id
        else (str(card_name or card_id or "none"))
    )
    shown_nums = [int(t["turn"]) for t in turns_rendered]
    turns_disp = format_turns_csv(shown_nums) if shown_nums else "none"
    mode_disp = "with compact tools" if include_tools else "tool-free"

    lines: list[str] = [
        f"# Conversation: {title} ({cli}, `{skey}`)",
        f"- Card: {card_disp} | Turns: {turns_disp} of {total_turns} | Mode: {mode_disp} | Match: {resolution}",
        "- Read-only snapshot (target session was not woken or messaged).",
    ]
    if earlier_history_missing:
        lines.append(
            "- Note: earlier inherited conversation history is missing (ancestor rollout not found)."
        )
    if missing_turns:
        lines.append(
            f"- Note: requested turn(s) out of range (1..{total_turns}): {format_turns_csv(missing_turns)}"
        )

    if not turns_rendered:
        lines.append("")
        lines.append("*(no visible turns)*")
        return "\n".join(lines)

    for t in turns_rendered:
        tnum = int(t["turn"])
        lines.append("")
        lines.append(f"## Turn {tnum}")
        lines.append("**User:**")
        lines.append(str(t["user_text"]))

        if include_tools and t.get("tools"):
            tlist = t["tools"]
            lines.append("")
            lines.append(f"**Tools ({len(tlist)}):**")
            for tool_entry in tlist:
                summ = ToolInvocationSummary(
                    name=str(tool_entry.get("name") or "tool"),
                    args_short=str(tool_entry.get("args") or ""),
                    result_short=str(tool_entry.get("result") or ""),
                    is_error=bool(tool_entry.get("is_error")),
                )
                lines.append(summ.format_markdown())

        lines.append("")
        lines.append(f"**{assistant_label}:**")
        asst_txt = str(t.get("assistant_text") or "")
        lines.append(asst_txt if asst_txt else "*(no final reply yet)*")

        if t.get("truncated"):
            orig_c = int(t.get("original_chars") or 0)
            shown_c = int(t.get("shown_chars") or 0)
            lines.append("")
            lines.append(
                f"> [truncated ({shown_c}/{orig_c} chars), use --turns {tnum} --full]"
            )

    return "\n".join(lines)


def render_candidates_markdown(
    candidates: Sequence[Mapping[str, Any]],
    *,
    header: str,
) -> str:
    lines: list[str] = [header, ""]
    if not candidates:
        lines.append("*(no matching sessions)*")
        return "\n".join(lines)

    lines.append("| # | Session | CLI | Title | Card | Last Active | Turns | Status |")
    lines.append("|---|---------|-----|-------|------|-------------|-------|--------|")
    for idx, c in enumerate(candidates, start=1):
        title = str(c.get("title") or "").replace("|", "\\|")
        card = str(c.get("card_name") or c.get("card_id") or "-").replace("|", "\\|")
        last_act = str(c.get("last_active") or "-")
        tcnt = int(c.get("turn_count") or 0)
        status = str(c.get("status") or "-")
        skey = str(c.get("session_key") or "")
        cli = str(c.get("cli") or "")
        lines.append(
            f"| {idx} | `{skey}` | {cli} | {title} | {card} | {last_act} | {tcnt} | {status} |"
        )
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Public high-level operations (list_conversations, read_conversation)
# ---------------------------------------------------------------------------


def list_conversations(
    *,
    cli: str | None = None,
    include_closed: bool = False,
    state_dir: str | Path | None = None,
    config_dir: str | Path | None = None,
    policy_data: dict[str, Any] | None = None,
    roster_data: Mapping[str, Any] | None = None,
    env: Mapping[str, str] | None = None,
    start_pid: int | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], list[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    start_time_fn: Callable[[int], int | None] | None = None,
) -> tuple[int, dict[str, Any], str]:
    """List readable candidate sessions strictly read-only, enforcing 'read' policy."""
    target_cli = (
        normalize_conversation_cli(cli, config_dir=config_dir, roster_data=roster_data)
        if cli is not None and str(cli).strip()
        else None
    )
    state = _load_state_readonly(state_dir)
    caller_ctx = resolve_conversation_caller(
        state,
        target_cli=target_cli,
        env=env,
        start_pid=start_pid,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        start_time_fn=start_time_fn,
    )

    denied_clis: list[str] = []
    if target_cli is not None:
        check_conversation_read_policy(
            caller_ctx,
            target_cli,
            config_dir=config_dir,
            policy_data=policy_data,
            roster_data=roster_data,
            state=state,
        )
        allowed_clis = {target_cli}
    else:
        allowed_clis = set()
        for c in SUPPORTED_CLIS:
            try:
                check_conversation_read_policy(
                    caller_ctx,
                    c,
                    config_dir=config_dir,
                    policy_data=policy_data,
                    roster_data=roster_data,
                    state=state,
                )
                allowed_clis.add(c)
            except PolicyError:
                denied_clis.append(c)

    raw_cands = list_conversation_candidates(
        state,
        cli=target_cli,
        caller_ctx=caller_ctx,
        include_closed=include_closed,
        include_subagents=False,
    )
    filtered = [c for c in raw_cands if c["cli"] in allowed_clis]
    if caller_ctx.identity.caller != "human":
        # Model callers only see sessions in their own card.
        filtered = [c for c in filtered if c["same_card"]]
    public_cands = [_public_candidate(c) for c in filtered]

    payload: dict[str, Any] = {
        "ok": True,
        "cli": target_cli,
        "caller": caller_ctx.to_dict(),
        "candidates": public_cands,
        "count": len(public_cands),
    }
    if denied_clis:
        payload["denied_clis"] = denied_clis

    scope_lbl = f"{target_cli} " if target_cli else ""
    header = f"Candidate {scope_lbl}sessions ({len(public_cands)}):"
    md = render_candidates_markdown(public_cands, header=header)
    return 0, payload, md


def read_conversation(
    *,
    from_cli: str | None = None,
    session_ref: str | None = None,
    last_n: int | None = None,
    turns_spec: str | Sequence[int] | None = None,
    include_tools: bool = False,
    full: bool = False,
    max_turn_chars: int = DEFAULT_MAX_TURN_CHARS,
    state_dir: str | Path | None = None,
    config_dir: str | Path | None = None,
    policy_data: dict[str, Any] | None = None,
    roster_data: Mapping[str, Any] | None = None,
    env: Mapping[str, str] | None = None,
    start_pid: int | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], list[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    start_time_fn: Callable[[int], int | None] | None = None,
) -> tuple[int, dict[str, Any], str]:
    """Read turns from another conversation strictly read-only, enforcing 'read' policy."""
    if last_n is not None and turns_spec is not None:
        raise ValueError("Specify at most one of --last or --turns")
    if last_n is not None and (type(last_n) is not int or last_n < 1):
        raise ValueError("--last must be an integer >= 1")

    parsed_turns: list[int] | None
    if isinstance(turns_spec, str):
        parsed_turns = parse_turns_selector(turns_spec)
    elif turns_spec is not None:
        parsed_turns = sorted(set(int(n) for n in turns_spec))
        if not parsed_turns or any(n < 1 for n in parsed_turns):
            raise ValueError("Turn numbers must be positive integers")
    else:
        parsed_turns = None

    explicit_cli = (
        normalize_conversation_cli(
            from_cli, config_dir=config_dir, roster_data=roster_data
        )
        if from_cli is not None and str(from_cli).strip()
        else None
    )
    if explicit_cli is None and not (isinstance(session_ref, str) and session_ref.strip()):
        raise ValueError("Provide --from <cli> or --session <id>")

    state = _load_state_readonly(state_dir)
    caller_ctx = resolve_conversation_caller(
        state,
        target_cli=explicit_cli,
        env=env,
        start_pid=start_pid,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        start_time_fn=start_time_fn,
    )

    # Check read policy BEFORE inspecting/revealing candidate sessions when CLI is known.
    policy_dec: PolicyDecision | None = None
    if explicit_cli is not None:
        policy_dec = check_conversation_read_policy(
            caller_ctx,
            explicit_cli,
            config_dir=config_dir,
            policy_data=policy_data,
            roster_data=roster_data,
            state=state,
        )

    outcome, selected, cands, reason = resolve_target_session(
        state,
        target_cli=explicit_cli,
        session_ref=session_ref,
        caller_ctx=caller_ctx,
    )

    if outcome == "ambiguous":
        # If explicit_cli was None (e.g. bare --session matched multiple CLIs),
        # filter out any CLIs denied by read policy so denied metadata is never leaked.
        pub_cands: list[dict[str, Any]] = []
        for c in cands:
            if explicit_cli is None:
                try:
                    check_conversation_read_policy(
                        caller_ctx,
                        c["cli"],
                        config_dir=config_dir,
                        policy_data=policy_data,
                        roster_data=roster_data,
                        state=state,
                    )
                except PolicyError:
                    continue
            pub_cands.append(_public_candidate(c))

        if explicit_cli is None and not pub_cands:
            raise PolicyDeniedError(
                f"policy denied reading matching session(s) for {session_ref!r}"
            )

        msg = (
            f"Multiple candidate {explicit_cli or ''} sessions match ({reason}); "
            "ask the user which session to read and re-run with --session <session_key>."
        ).replace("  ", " ")
        payload: dict[str, Any] = {
            "ok": False,
            "error": "ambiguous_session",
            "exit_code": EXIT_CODE_AMBIGUOUS,
            "reason": reason,
            "cli": explicit_cli,
            "message": msg,
            "caller": caller_ctx.to_dict(),
            "candidates": pub_cands,
        }
        md = render_candidates_markdown(pub_cands, header=msg)
        return EXIT_CODE_AMBIGUOUS, payload, md

    if outcome != "resolved" or selected is None:
        hints = [_public_candidate(c) for c in cands]
        if reason == "caller_card_unknown":
            msg = (
                "Cannot tell which LordOfAgent card this caller belongs to; "
                "conversation read only covers sessions in the caller's own card."
            )
        elif reason == "no_same_card_session":
            msg = f"No {explicit_cli} session in this card."
        else:
            msg = f"Session not found: {session_ref or explicit_cli}"
        payload = {
            "ok": False,
            "error": reason,
            "cli": explicit_cli,
            "message": msg,
            "caller": caller_ctx.to_dict(),
        }
        if hints:
            payload["closed_candidates"] = hints
            md = render_candidates_markdown(hints, header=msg)
        else:
            md = msg
        return 2, payload, md

    resolved_cli = selected["cli"]
    if policy_dec is None:
        policy_dec = check_conversation_read_policy(
            caller_ctx,
            resolved_cli,
            config_dir=config_dir,
            policy_data=policy_data,
            roster_data=roster_data,
            state=state,
        )

    tpath_str = selected.get("transcript_path")
    if not tpath_str or not Path(tpath_str).is_file():
        msg = f"Transcript file missing for {selected['session_key']}: {tpath_str}"
        payload = {
            "ok": False,
            "error": "transcript_not_found",
            "session": _public_candidate(selected),
            "message": msg,
            "caller": caller_ctx.to_dict(),
        }
        return 2, payload, msg

    allow_recursive_ancestors = read_account_usage_files_enabled(config_dir, env=env)
    read_status: dict[str, Any] = {"earlier_history_missing": False}
    turns, total_turns, missing_turns = read_transcript_turns_bounded(
        resolved_cli,
        Path(tpath_str),
        last_n=last_n,
        turns_spec=parsed_turns,
        include_tools=include_tools,
        allow_recursive_search=allow_recursive_ancestors,
        status_out=read_status,
    )
    earlier_history_missing = bool(read_status["earlier_history_missing"])

    if parsed_turns is not None and not turns:
        msg = (
            f"Requested turn(s) {format_turns_csv(parsed_turns)} out of range "
            f"for {selected['session_key']} (total turns: {total_turns})."
        )
        payload = {
            "ok": False,
            "error": "turns_out_of_range",
            "session": _public_candidate(selected),
            "total_turns": total_turns,
            "requested_turns": parsed_turns,
            "earlier_history_missing": earlier_history_missing,
            "message": msg,
            "caller": caller_ctx.to_dict(),
        }
        return 2, payload, msg

    rendered_turns = [
        _apply_turn_char_cap(t, max_turn_chars=max_turn_chars, full=full)
        for t in turns
    ]
    pub_sess = _public_candidate(selected)
    pub_sess["turn_count"] = total_turns

    md = render_conversation_markdown(
        session_info=pub_sess,
        turns_rendered=rendered_turns,
        total_turns=total_turns,
        include_tools=include_tools,
        resolution=reason,
        missing_turns=missing_turns,
        earlier_history_missing=earlier_history_missing,
    )
    payload = {
        "ok": True,
        "read_only": True,
        "resolution": reason,
        "session": pub_sess,
        "caller": caller_ctx.to_dict(),
        "policy": policy_dec.to_dict(),
        "total_turns": total_turns,
        "turns_included": [int(t["turn"]) for t in rendered_turns],
        "missing_turns": missing_turns,
        "earlier_history_missing": earlier_history_missing,
        "include_tools": bool(include_tools),
        "full": bool(full),
        "max_turn_chars": max_turn_chars,
        "turns": rendered_turns,
        "markdown": md,
    }
    return 0, payload, md


# ---------------------------------------------------------------------------
# CLI subparser registration & dispatch
# ---------------------------------------------------------------------------


def register_conversation_subparser(
    subparsers: Any,
    parents: Sequence[Any] | None = None,
) -> Any:
    """Register 'hub conversation {read,list}' subcommands on an argparse subparsers object."""
    if parents is None:
        common = argparse.ArgumentParser(add_help=False)
        common.add_argument("--state-dir", default=argparse.SUPPRESS)
        common.add_argument("--config-dir", default=argparse.SUPPRESS)
        common.add_argument("--json", action="store_true", default=argparse.SUPPRESS)
        eff_parents: list[Any] = [common]
    else:
        eff_parents = list(parents)

    p_conv = subparsers.add_parser(
        "conversation",
        parents=eff_parents,
        help="Read-only inspection of another CLI conversation (pull model)",
    )
    conv_sub = p_conv.add_subparsers(dest="conversation_cmd", required=True)

    p_read = conv_sub.add_parser(
        "read",
        parents=eff_parents,
        help="Read recent or selected turns from another conversation (strictly read-only)",
    )
    p_read.add_argument(
        "--from",
        dest="from_cli",
        default=None,
        help="Target CLI (claude/cc, codex, agy)",
    )
    p_read.add_argument(
        "--session",
        dest="session_ref",
        default=None,
        help="Explicit session key, session ID, unique prefix, or label",
    )
    sel_grp = p_read.add_mutually_exclusive_group()
    sel_grp.add_argument(
        "--last",
        dest="last_n",
        type=int,
        default=None,
        help=f"Read the last N visible turns (default {DEFAULT_LAST_TURNS} if --turns omitted)",
    )
    sel_grp.add_argument(
        "--turns",
        dest="turns_spec",
        default=None,
        help="Read specific 1-based turns matching turn picker numbering, e.g. '3-5,8'",
    )
    p_read.add_argument(
        "--tools",
        dest="include_tools",
        action="store_true",
        default=False,
        help="Include compact per-tool lines (name, short args, short result) for selected turns",
    )
    p_read.add_argument(
        "--full",
        action="store_true",
        default=False,
        help="Disable per-turn character truncation for selected turns",
    )
    p_read.add_argument(
        "--max-turn-chars",
        type=int,
        default=DEFAULT_MAX_TURN_CHARS,
        help=f"Per-turn character cap unless --full is set (default {DEFAULT_MAX_TURN_CHARS})",
    )

    p_list = conv_sub.add_parser(
        "list",
        parents=eff_parents,
        help="List candidate sessions for pull-model reading (strictly read-only)",
    )
    p_list.add_argument(
        "--cli",
        default=None,
        help="Filter by CLI (claude/cc, codex, agy)",
    )
    p_list.add_argument(
        "--all",
        dest="include_closed",
        action="store_true",
        default=False,
        help="Include closed and finished background-task sessions",
    )

    return p_conv


def handle_conversation_command(
    args: Any,
    *,
    as_json: bool = False,
) -> int:
    """Dispatch 'hub conversation {read,list}'."""
    subcmd = getattr(args, "conversation_cmd", None)
    state_dir = getattr(args, "state_dir", None)
    config_dir = getattr(args, "config_dir", None)

    if subcmd == "list":
        rc, payload, md = list_conversations(
            cli=getattr(args, "cli", None),
            include_closed=bool(getattr(args, "include_closed", False)),
            state_dir=state_dir,
            config_dir=config_dir,
        )
    elif subcmd == "read":
        rc, payload, md = read_conversation(
            from_cli=getattr(args, "from_cli", None),
            session_ref=getattr(args, "session_ref", None),
            last_n=getattr(args, "last_n", None),
            turns_spec=getattr(args, "turns_spec", None),
            include_tools=bool(getattr(args, "include_tools", False)),
            full=bool(getattr(args, "full", False)),
            max_turn_chars=int(getattr(args, "max_turn_chars", DEFAULT_MAX_TURN_CHARS)),
            state_dir=state_dir,
            config_dir=config_dir,
        )
    else:
        raise ValueError(f"Unsupported conversation subcommand: {subcmd!r}")

    if as_json:
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
    else:
        sys.stdout.write(md)
        if md and not md.endswith("\n"):
            sys.stdout.write("\n")
    return rc
