"""Terminal registration, session upsert, and terminal-session binding logic."""

from __future__ import annotations

import copy
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import time
from typing import Any

from .schema import (
    BINDING_STATES,
    LIVE_WRITER_TASK_STATUSES,
    SESSION_STATUSES,
    make_history_id,
    make_session_key,
    make_term_target_key,
    mode_family_for,
    utc_now_iso,
    validate_cli,
    validate_terminal_backend,
)
from .state import StateStore

VALID_BINDING_SOURCES: tuple[str, ...] = ("hub_env", "auto_pid", "manual")


def transcript_tail_is_turn_complete(
    cli: str, transcript_path: str | Path | None
) -> bool:
    """Lazy proxy to transcripts.transcript_tail_is_turn_complete without eager import."""
    from .transcripts import transcript_tail_is_turn_complete as _impl

    return _impl(cli, transcript_path)


class _BindRefusal(Exception):
    """Internal control flow to abort a refused binding without touching disk."""

    def __init__(self, payload: dict[str, Any]) -> None:
        super().__init__(payload.get("message", "binding refused"))
        self.payload = payload


class _CloseOwnershipMismatch(Exception):
    """Internal control flow to abort close_terminal on ownership mismatch without touching disk."""

    def __init__(self, result: dict[str, Any]) -> None:
        super().__init__(result.get("reason", "ownership_mismatch"))
        self.result = result


class _RegisterOwnershipMismatch(Exception):
    """Internal control flow to abort register_terminal on CAS mismatch without touching disk."""

    def __init__(self, result: dict[str, Any]) -> None:
        super().__init__(result.get("reason", "ownership_mismatch"))
        self.result = result


def _register_terminal_impl(
    store: StateStore,
    *,
    term_id: str,
    cli: str | None = None,
    label: str | None = None,
    created_by_hub: bool = True,
    shell_pid: int | None = None,
    shell_pid_started_at_ms: int | None = None,
    cli_pid: int | None = None,
    expected_session_key: str | None = None,
    only_if_absent: bool = False,
    require_existing_open: bool = False,
    expected_current_shell_pid: int | None = None,
    allow_empty_current_shell_pid: bool = False,
    expect_empty_current_shell_pid_started_at: bool = False,
    expected_current_shell_pid_started_at_ms: int | None = None,
    backend: str | None = None,
    launch_id: str | None = None,
    wrapper_pid: int | None = None,
    wrapper_started_at_ms: int | None = None,
    cli_pid_started_at_ms: int | None = None,
    wt_window_name: str | None = None,
    wt_tab_title: str | None = None,
    card_id: str | None = None,
    window_id_hint: str | None = None,
    iterm_session_id: str | None = None,
    pid: int | None = None,
    process_started_at: int | str | None = None,
    assign_card_id: str | None = None,
) -> dict[str, Any]:
    """Register or update a terminal record, optionally assigning term:<id> to a card in one transaction."""
    clean_assign_card: str | None = None
    if assign_card_id is not None:
        if not isinstance(assign_card_id, str) or not assign_card_id.strip():
            raise ValueError("card_id must not be empty")
        clean_assign_card = assign_card_id.strip()
    clean_id = term_id.strip()
    if not clean_id:
        raise ValueError("term_id must not be empty")
    if cli is not None:
        validate_cli(cli)
    if backend is not None:
        validate_terminal_backend(backend)
    if pid is not None and (type(pid) is not int or pid <= 0):
        raise ValueError("pid must be a positive integer")
    if wrapper_pid is not None and (type(wrapper_pid) is not int or wrapper_pid <= 0):
        raise ValueError("wrapper_pid must be a positive integer")
    if shell_pid_started_at_ms is not None and (
        type(shell_pid_started_at_ms) is not int or shell_pid_started_at_ms < 0
    ):
        raise ValueError("shell_pid_started_at_ms must be a non-negative integer")
    if wrapper_started_at_ms is not None and (
        type(wrapper_started_at_ms) is not int or wrapper_started_at_ms < 0
    ):
        raise ValueError("wrapper_started_at_ms must be a non-negative integer")
    if cli_pid_started_at_ms is not None and (
        type(cli_pid_started_at_ms) is not int or cli_pid_started_at_ms < 0
    ):
        raise ValueError("cli_pid_started_at_ms must be a non-negative integer")
    clean_expected_skey: str | None = None
    if expected_session_key is not None:
        if not isinstance(expected_session_key, str) or not expected_session_key.strip():
            raise ValueError("expected_session_key must not be empty when provided")
        clean_expected_skey = expected_session_key.strip()

    eff_wrapper_pid = pid if (wrapper_pid is None and pid is not None) else wrapper_pid
    eff_shell_pid = eff_wrapper_pid if (shell_pid is None and eff_wrapper_pid is not None) else shell_pid
    eff_wrapper_started = (
        process_started_at
        if (wrapper_started_at_ms is None and type(process_started_at) is int)
        else wrapper_started_at_ms
    )
    eff_shell_started = (
        eff_wrapper_started
        if (shell_pid_started_at_ms is None and shell_pid is None and eff_wrapper_pid is not None)
        else shell_pid_started_at_ms
    )

    def _apply_optional_runtime_fields(target_term: dict[str, Any]) -> None:
        if backend is not None:
            target_term["backend"] = backend
        if launch_id is not None and str(launch_id).strip():
            target_term["launch_id"] = str(launch_id).strip()
        if eff_wrapper_pid is not None:
            if (
                target_term.get("wrapper_pid") != eff_wrapper_pid
                and eff_wrapper_started is None
            ):
                target_term.pop("wrapper_started_at_ms", None)
            target_term["wrapper_pid"] = eff_wrapper_pid
        if eff_wrapper_started is not None:
            target_term["wrapper_started_at_ms"] = eff_wrapper_started
        if cli_pid is not None:
            if (
                target_term.get("cli_pid") != cli_pid
                and cli_pid_started_at_ms is None
            ):
                target_term.pop("cli_pid_started_at_ms", None)
            target_term["cli_pid"] = cli_pid
        if cli_pid_started_at_ms is not None:
            target_term["cli_pid_started_at_ms"] = cli_pid_started_at_ms
        if wt_window_name is not None and str(wt_window_name).strip():
            target_term["wt_window_name"] = str(wt_window_name).strip()
        if wt_tab_title is not None and str(wt_tab_title).strip():
            target_term["wt_tab_title"] = str(wt_tab_title).strip()

        is_iterm2 = target_term.get("backend") == "iterm2"
        if card_id is not None and str(card_id).strip():
            target_term["card_id"] = str(card_id).strip()
        elif is_iterm2:
            target_term.setdefault("card_id", None)
        if window_id_hint is not None and str(window_id_hint).strip():
            target_term["window_id_hint"] = str(window_id_hint).strip()
        elif is_iterm2:
            target_term.setdefault("window_id_hint", None)
        if iterm_session_id is not None and str(iterm_session_id).strip():
            target_term["iterm_session_id"] = str(iterm_session_id).strip()
        elif is_iterm2:
            target_term.setdefault("iterm_session_id", None)
        if pid is not None:
            target_term["pid"] = pid
        elif is_iterm2:
            if eff_wrapper_pid is not None:
                target_term["pid"] = eff_wrapper_pid
            elif eff_shell_pid is not None:
                target_term["pid"] = eff_shell_pid
            else:
                target_term.setdefault("pid", None)
        if process_started_at is not None:
            target_term["process_started_at"] = process_started_at
        elif is_iterm2:
            if eff_wrapper_started is not None:
                target_term["process_started_at"] = eff_wrapper_started
            elif eff_shell_started is not None:
                target_term["process_started_at"] = eff_shell_started
            else:
                target_term.setdefault("process_started_at", None)
        if is_iterm2:
            if clean_expected_skey is not None:
                target_term["expected_session_key"] = clean_expected_skey
            else:
                target_term.setdefault("expected_session_key", None)

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        if (
            expect_empty_current_shell_pid_started_at
            and expected_current_shell_pid_started_at_ms is not None
        ):
            raise _RegisterOwnershipMismatch(
                {
                    "ok": True,
                    "term_id": clean_id,
                    "updated": False,
                    "skipped_ownership_mismatch": True,
                    "reason": "conflicting_started_at_expectation",
                }
            )
        now = utc_now_iso()
        terminals = state.setdefault("terminals", {})
        existing = terminals.get(clean_id)

        if only_if_absent and isinstance(existing, dict):
            raise _RegisterOwnershipMismatch(
                {
                    "ok": True,
                    "term_id": clean_id,
                    "updated": False,
                    "skipped_ownership_mismatch": True,
                    "reason": "terminal_already_exists",
                    "terminal": copy.deepcopy(existing),
                }
            )
        if require_existing_open:
            if not isinstance(existing, dict) or existing.get("closed"):
                raise _RegisterOwnershipMismatch(
                    {
                        "ok": True,
                        "term_id": clean_id,
                        "updated": False,
                        "skipped_ownership_mismatch": True,
                        "reason": "terminal_missing_or_closed",
                    }
                )
        if expected_current_shell_pid is not None and isinstance(existing, dict):
            cur_pid = existing.get("shell_pid")
            pid_ok = (type(cur_pid) is int and cur_pid == expected_current_shell_pid) or (
                allow_empty_current_shell_pid and cur_pid is None
            )
            if existing.get("closed") or not pid_ok:
                raise _RegisterOwnershipMismatch(
                    {
                        "ok": True,
                        "term_id": clean_id,
                        "updated": False,
                        "skipped_ownership_mismatch": True,
                        "reason": "current_shell_pid_mismatch",
                        "expected_current_shell_pid": expected_current_shell_pid,
                        "actual_shell_pid": cur_pid,
                        "closed": bool(existing.get("closed")),
                    }
                )
        if isinstance(existing, dict):
            if expect_empty_current_shell_pid_started_at:
                if existing.get("shell_pid_started_at_ms") is not None:
                    raise _RegisterOwnershipMismatch(
                        {
                            "ok": True,
                            "term_id": clean_id,
                            "updated": False,
                            "skipped_ownership_mismatch": True,
                            "reason": "current_shell_pid_started_at_not_empty",
                            "actual_shell_pid_started_at_ms": existing.get(
                                "shell_pid_started_at_ms"
                            ),
                        }
                    )
            if expected_current_shell_pid_started_at_ms is not None:
                cur_started = existing.get("shell_pid_started_at_ms")
                if (
                    type(cur_started) is not int
                    or abs(cur_started - expected_current_shell_pid_started_at_ms) > 1000
                ):
                    raise _RegisterOwnershipMismatch(
                        {
                            "ok": True,
                            "term_id": clean_id,
                            "updated": False,
                            "skipped_ownership_mismatch": True,
                            "reason": "current_shell_pid_started_at_mismatch",
                            "expected_current_shell_pid_started_at_ms": expected_current_shell_pid_started_at_ms,
                            "actual_shell_pid_started_at_ms": cur_started,
                        }
                    )

        if clean_expected_skey is not None:
            if not created_by_hub:
                raise _BindRefusal(
                    {
                        "ok": False,
                        "error": "reopen_requires_hub_terminal",
                        "message": "Reopen terminals must have created_by_hub=True",
                    }
                )
            sess = state.get("sessions", {}).get(clean_expected_skey)
            if not isinstance(sess, dict):
                raise _BindRefusal(
                    {
                        "ok": False,
                        "error": "session_not_found",
                        "message": f"Expected session not found: {clean_expected_skey}",
                    }
                )
            resolved_cli = sess["cli"] if cli is None else cli
            if resolved_cli != sess["cli"]:
                raise _BindRefusal(
                    {
                        "ok": False,
                        "error": "cli_mismatch",
                        "message": f"Terminal CLI {resolved_cli!r} does not match expected session CLI {sess['cli']!r}",
                    }
                )

            prev_tid = sess.get("reopen_term_id")
            if isinstance(prev_tid, str) and prev_tid.strip() and prev_tid != clean_id:
                prev_term = terminals.get(prev_tid)
                if (
                    isinstance(prev_term, dict)
                    and not prev_term.get("closed")
                    and prev_term.get("reopen_state") == "pending"
                ):
                    return {
                        "ok": True,
                        "already_pending": True,
                        "term_id": prev_tid,
                        "terminal": copy.deepcopy(prev_term),
                    }

            if isinstance(existing, dict):
                if (
                    existing.get("binding_state") == "pending_reopen"
                    and existing.get("expected_session_key") == clean_expected_skey
                ):
                    existing["cli"] = resolved_cli
                    if label is not None:
                        existing["label"] = label
                    if eff_shell_pid is not None:
                        if (
                            existing.get("shell_pid") != eff_shell_pid
                            and eff_shell_started is None
                        ):
                            existing.pop("shell_pid_started_at_ms", None)
                        existing["shell_pid"] = eff_shell_pid
                    if eff_shell_started is not None:
                        existing["shell_pid_started_at_ms"] = eff_shell_started
                    _apply_optional_runtime_fields(existing)
                    existing["closed"] = False
                    existing["closed_at"] = None
                    existing["updated_at"] = now
                    return {
                        "ok": True,
                        "already_pending": False,
                        "term_id": clean_id,
                        "terminal": copy.deepcopy(existing),
                    }
                raise _BindRefusal(
                    {
                        "ok": False,
                        "error": "terminal_already_exists",
                        "message": f"Terminal {clean_id} already exists with incompatible binding state",
                    }
                )

            term = {
                "term_id": clean_id,
                "cli": resolved_cli,
                "label": label or sess.get("label") or clean_id,
                "backend": backend or "vscode",
                "created_by_hub": True,
                "binding_state": "pending_reopen",
                "session_key": None,
                "expected_session_key": clean_expected_skey,
                "reopen_state": "pending",
                "reopen_reason": None,
                "deferred_session_start": False,
                "shell_pid": eff_shell_pid,
                "cli_pid": cli_pid,
                "closed": False,
                "closed_at": None,
                "focused": False,
                "created_at": now,
                "updated_at": now,
            }
            if eff_shell_started is not None:
                term["shell_pid_started_at_ms"] = eff_shell_started
            _apply_optional_runtime_fields(term)
            terminals[clean_id] = term
            sess["reopen_term_id"] = clean_id
            sess["reopen_status"] = "pending"
            sess.pop("reopen_notice", None)
            sess.pop("last_unattached_notice", None)
            sess["updated_at"] = now
            return {
                "ok": True,
                "already_pending": False,
                "updated": True,
                "term_id": clean_id,
                "terminal": copy.deepcopy(term),
            }

        if isinstance(existing, dict):
            term = existing
            if cli is not None:
                term["cli"] = cli
            if label is not None:
                term["label"] = label
            if eff_shell_pid is not None:
                if (
                    term.get("shell_pid") != eff_shell_pid
                    and eff_shell_started is None
                ):
                    term.pop("shell_pid_started_at_ms", None)
                term["shell_pid"] = eff_shell_pid
            if eff_shell_started is not None:
                term["shell_pid_started_at_ms"] = eff_shell_started
            _apply_optional_runtime_fields(term)
            term["closed"] = False
            term["closed_at"] = None
            term["updated_at"] = now
        else:
            binding_state = "pending_first_turn" if created_by_hub else "unbound"
            if binding_state not in BINDING_STATES:
                raise ValueError(f"Invalid binding_state: {binding_state}")
            term = {
                "term_id": clean_id,
                "cli": cli,
                "label": label or clean_id,
                "backend": backend or "vscode",
                "created_by_hub": bool(created_by_hub),
                "binding_state": binding_state,
                "session_key": None,
                "shell_pid": eff_shell_pid,
                "cli_pid": cli_pid,
                "closed": False,
                "closed_at": None,
                "focused": False,
                "created_at": now,
                "updated_at": now,
            }
            if eff_shell_started is not None:
                term["shell_pid_started_at_ms"] = eff_shell_started
            _apply_optional_runtime_fields(term)
            terminals[clean_id] = term
        reg_result: dict[str, Any] = {
            "ok": True,
            "already_pending": False,
            "updated": True,
            "term_id": clean_id,
            "terminal": copy.deepcopy(term),
        }
        if clean_assign_card is not None:
            from .cards import _CardRefusal, _assign_member_in_state

            try:
                card_res = _assign_member_in_state(
                    state,
                    card_id=clean_assign_card,
                    member_key=make_term_target_key(clean_id),
                )
            except _CardRefusal as exc:
                # Keep the registered terminal committed; report card refusal to caller.
                card_res = exc.payload
            reg_result["card_assign"] = card_res
        return reg_result

    try:
        return store.mutate(_op)
    except _BindRefusal as refusal:
        return refusal.payload
    except _RegisterOwnershipMismatch as skip:
        return skip.result


def register_terminal(
    store: StateStore,
    *,
    term_id: str,
    cli: str | None = None,
    label: str | None = None,
    created_by_hub: bool = True,
    shell_pid: int | None = None,
    shell_pid_started_at_ms: int | None = None,
    cli_pid: int | None = None,
    expected_session_key: str | None = None,
    only_if_absent: bool = False,
    require_existing_open: bool = False,
    expected_current_shell_pid: int | None = None,
    allow_empty_current_shell_pid: bool = False,
    expect_empty_current_shell_pid_started_at: bool = False,
    expected_current_shell_pid_started_at_ms: int | None = None,
    backend: str | None = None,
    launch_id: str | None = None,
    wrapper_pid: int | None = None,
    wrapper_started_at_ms: int | None = None,
    cli_pid_started_at_ms: int | None = None,
    wt_window_name: str | None = None,
    wt_tab_title: str | None = None,
    card_id: str | None = None,
    window_id_hint: str | None = None,
    iterm_session_id: str | None = None,
    pid: int | None = None,
    process_started_at: int | str | None = None,
) -> dict[str, Any]:
    """Register or update a VS Code, Windows Terminal, or iTerm2 terminal record."""
    return _register_terminal_impl(
        store,
        term_id=term_id,
        cli=cli,
        label=label,
        created_by_hub=created_by_hub,
        shell_pid=shell_pid,
        shell_pid_started_at_ms=shell_pid_started_at_ms,
        cli_pid=cli_pid,
        expected_session_key=expected_session_key,
        only_if_absent=only_if_absent,
        require_existing_open=require_existing_open,
        expected_current_shell_pid=expected_current_shell_pid,
        allow_empty_current_shell_pid=allow_empty_current_shell_pid,
        expect_empty_current_shell_pid_started_at=expect_empty_current_shell_pid_started_at,
        expected_current_shell_pid_started_at_ms=expected_current_shell_pid_started_at_ms,
        backend=backend,
        launch_id=launch_id,
        wrapper_pid=wrapper_pid,
        wrapper_started_at_ms=wrapper_started_at_ms,
        cli_pid_started_at_ms=cli_pid_started_at_ms,
        wt_window_name=wt_window_name,
        wt_tab_title=wt_tab_title,
        card_id=card_id,
        window_id_hint=window_id_hint,
        iterm_session_id=iterm_session_id,
        pid=pid,
        process_started_at=process_started_at,
    )


def register_terminal_in_card(
    store: StateStore,
    *,
    assign_card_id: str,
    term_id: str,
    cli: str | None = None,
    label: str | None = None,
    created_by_hub: bool = True,
    shell_pid: int | None = None,
    shell_pid_started_at_ms: int | None = None,
    cli_pid: int | None = None,
    expected_session_key: str | None = None,
    only_if_absent: bool = False,
    require_existing_open: bool = False,
    expected_current_shell_pid: int | None = None,
    allow_empty_current_shell_pid: bool = False,
    expect_empty_current_shell_pid_started_at: bool = False,
    expected_current_shell_pid_started_at_ms: int | None = None,
    backend: str | None = None,
    launch_id: str | None = None,
    wrapper_pid: int | None = None,
    wrapper_started_at_ms: int | None = None,
    cli_pid_started_at_ms: int | None = None,
    wt_window_name: str | None = None,
    wt_tab_title: str | None = None,
    card_id: str | None = None,
    window_id_hint: str | None = None,
    iterm_session_id: str | None = None,
    pid: int | None = None,
    process_started_at: int | str | None = None,
) -> dict[str, Any]:
    """Register a terminal and add term:<term_id> to assign_card_id in one transaction.

    If assign_card_id is missing or refuses the member, the terminal stays registered and
    the card refusal is returned under result['card_assign'].
    """
    if not isinstance(assign_card_id, str) or not assign_card_id.strip():
        raise ValueError("card_id must not be empty")
    return _register_terminal_impl(
        store,
        term_id=term_id,
        cli=cli,
        label=label,
        created_by_hub=created_by_hub,
        shell_pid=shell_pid,
        shell_pid_started_at_ms=shell_pid_started_at_ms,
        cli_pid=cli_pid,
        expected_session_key=expected_session_key,
        only_if_absent=only_if_absent,
        require_existing_open=require_existing_open,
        expected_current_shell_pid=expected_current_shell_pid,
        allow_empty_current_shell_pid=allow_empty_current_shell_pid,
        expect_empty_current_shell_pid_started_at=expect_empty_current_shell_pid_started_at,
        expected_current_shell_pid_started_at_ms=expected_current_shell_pid_started_at_ms,
        backend=backend,
        launch_id=launch_id,
        wrapper_pid=wrapper_pid,
        wrapper_started_at_ms=wrapper_started_at_ms,
        cli_pid_started_at_ms=cli_pid_started_at_ms,
        wt_window_name=wt_window_name,
        wt_tab_title=wt_tab_title,
        card_id=card_id,
        window_id_hint=window_id_hint,
        iterm_session_id=iterm_session_id,
        pid=pid,
        process_started_at=process_started_at,
        assign_card_id=assign_card_id.strip(),
    )


def upsert_session_in_state(
    state: dict[str, Any],
    *,
    cli: str,
    session_id: str,
    label: str | None = None,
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
    """Create or update a native CLI session record inside an active state dict."""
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
            "label": label or session_id.strip()[:8],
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

    if label is not None:
        from .titles import is_generic_label

        has_user_pin = (
            isinstance(sess.get("user_label"), str) and bool(sess["user_label"].strip())
        )
        has_resolved_title = (
            sess.get("title_source") in ("user", "native", "first_prompt", "task")
            or not is_generic_label(sess.get("label"), session_id=sess.get("session_id"))
        )
        incoming_generic = is_generic_label(label, session_id=sess.get("session_id"))
        if not has_user_pin and not (incoming_generic and has_resolved_title):
            sess["label"] = label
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


def _extract_transcript_native_session_id(cli: str, transcript_path: Path) -> str | None:
    """Extract provider-native session ID from a transcript file for import integrity (R12)."""
    try:
        if not transcript_path.is_file():
            return None
        with transcript_path.open("r", encoding="utf-8-sig", errors="replace") as fh:
            for idx, line in enumerate(fh):
                if idx >= 400:
                    break
                s = line.strip()
                if not s or not s.startswith("{"):
                    continue
                try:
                    obj = json.loads(s)
                except json.JSONDecodeError:
                    continue
                if not isinstance(obj, dict):
                    continue
                if cli == "claude":
                    sid = obj.get("sessionId") or obj.get("session_id")
                    if isinstance(sid, str) and sid.strip():
                        return sid.strip()
                elif cli == "codex":
                    if obj.get("type") == "session_meta" and isinstance(obj.get("payload"), dict):
                        sid = obj["payload"].get("id") or obj["payload"].get("session_id")
                        if isinstance(sid, str) and sid.strip():
                            return sid.strip()
                    sid = obj.get("session_id") or obj.get("sessionId")
                    if isinstance(sid, str) and sid.strip():
                        return sid.strip()
                elif cli == "agy":
                    sid = obj.get("conversation_id") or obj.get("conversationId") or obj.get("session_id")
                    if isinstance(sid, str) and sid.strip():
                        return sid.strip()
    except OSError:
        return None
    if cli == "agy":
        parts = transcript_path.parts
        for i in range(len(parts) - 1):
            if parts[i].lower() == "brain" and i + 1 < len(parts):
                cand = parts[i + 1].strip()
                if cand and cand != ".system_generated":
                    return cand
    return None


def import_session(
    store: StateStore,
    *,
    cli: str,
    session_id: str,
    transcript_path: str | None = None,
    cwd: str | None = None,
    label: str | None = None,
    card_id: str | None = None,
    cli_home: str | None = None,
    metadata_only: bool = False,
    replace_existing: bool = False,
) -> dict[str, Any]:
    """Manually import an external session as Hub-managed with transcript identity verification (R12)."""
    clean_cli = validate_cli(cli)
    if not isinstance(session_id, str) or not session_id.strip():
        raise ValueError("session_id must not be empty")
    clean_sid = session_id.strip()
    session_key = make_session_key(clean_cli, clean_sid)

    clean_tpath = (
        transcript_path.strip()
        if isinstance(transcript_path, str) and transcript_path.strip()
        else None
    )
    clean_cwd = cwd.strip() if isinstance(cwd, str) and cwd.strip() else None
    clean_label = label.strip() if isinstance(label, str) and label.strip() else None
    clean_card = card_id.strip() if isinstance(card_id, str) and card_id.strip() else None
    clean_cli_home = (
        cli_home.strip() if isinstance(cli_home, str) and cli_home.strip() else None
    )

    detected_turns: int | None = None
    transcript_verified = False
    import_kind = "metadata_only"
    detected_native_sid: str | None = None

    if clean_tpath:
        tpath_obj = Path(clean_tpath)
        if not tpath_obj.is_file():
            return {
                "ok": False,
                "error": "transcript_not_found",
                "session_key": session_key,
                "transcript_path": clean_tpath,
                "message": f"Transcript file does not exist: {clean_tpath}",
            }
        # Validate JSONL readability (reject corrupted / non-JSON transcript files)
        valid_json_lines = 0
        malformed_lines = 0
        try:
            with tpath_obj.open("r", encoding="utf-8-sig", errors="replace") as fh:
                for idx, raw_line in enumerate(fh):
                    if idx >= 200:
                        break
                    s = raw_line.strip()
                    if not s:
                        continue
                    try:
                        obj = json.loads(s)
                        if isinstance(obj, dict):
                            valid_json_lines += 1
                        else:
                            malformed_lines += 1
                    except json.JSONDecodeError:
                        malformed_lines += 1
        except OSError as exc:
            return {
                "ok": False,
                "error": "transcript_unreadable",
                "session_key": session_key,
                "transcript_path": clean_tpath,
                "message": f"Unable to read transcript file {clean_tpath}: {exc}",
            }
        if valid_json_lines == 0 and malformed_lines > 0:
            return {
                "ok": False,
                "error": "transcript_malformed",
                "session_key": session_key,
                "transcript_path": clean_tpath,
                "message": f"Transcript file contains malformed JSON records: {clean_tpath}",
            }
        detected_native_sid = _extract_transcript_native_session_id(clean_cli, tpath_obj)
        if detected_native_sid is not None and detected_native_sid != clean_sid:
            return {
                "ok": False,
                "error": "transcript_session_mismatch",
                "session_key": session_key,
                "expected_session_id": clean_sid,
                "actual_session_id": detected_native_sid,
                "transcript_path": clean_tpath,
                "message": (
                    f"Transcript belongs to session {detected_native_sid!r}, "
                    f"which does not match requested session_id {clean_sid!r}."
                ),
            }
        try:
            from .transcripts import read_transcript

            detected_turns = len(read_transcript(clean_cli, tpath_obj))
        except Exception as exc:
            if getattr(exc, "_is_loa_containment_error", False) or type(exc).__name__ == "_CoreContainmentError":
                raise
            return {
                "ok": False,
                "error": "transcript_parse_failed",
                "session_key": session_key,
                "transcript_path": clean_tpath,
                "message": f"Failed to parse transcript {clean_tpath}: {exc}",
            }
        transcript_verified = True
        import_kind = "verified_transcript"
    elif metadata_only:
        transcript_verified = False
        import_kind = "metadata_only"

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        now = utc_now_iso()
        sessions = state.get("sessions", {})
        existing = sessions.get(session_key) if isinstance(sessions, dict) else None
        existed = isinstance(existing, dict)
        if existed and isinstance(existing, dict) and not replace_existing:
            existing_tp = (
                str(existing.get("transcript_path") or "").strip() or None
            )
            incoming_differs = False
            if clean_tpath and existing_tp:
                if os.path.normcase(os.path.abspath(clean_tpath)) != os.path.normcase(
                    os.path.abspath(existing_tp)
                ):
                    incoming_differs = True
            elif clean_tpath and existing.get("binding_state") == "locked" and not existing_tp:
                incoming_differs = True
            if incoming_differs:
                raise _BindRefusal(
                    {
                        "ok": False,
                        "error": "session_already_exists",
                        "session_key": session_key,
                        "existing_transcript_path": existing_tp,
                        "requested_transcript_path": clean_tpath,
                        "requires_replace_confirmation": True,
                        "message": (
                            f"Session {session_key} is already bound to a different transcript "
                            f"({existing_tp!r}). Pass --replace-existing to confirm replacement."
                        ),
                    }
                )

        cur_turns = (
            int(existing.get("turn_count") or 0)
            if existed and isinstance(existing, dict)
            else 0
        )
        eff_turns = (
            max(cur_turns, detected_turns)
            if detected_turns is not None
            else (None if existed else 0)
        )
        sess = upsert_session_in_state(
            state,
            cli=clean_cli,
            session_id=clean_sid,
            label=clean_label,
            transcript_path=clean_tpath,
            cwd=clean_cwd,
            turn_count=eff_turns,
            now=now,
        )
        sess["managed"] = True
        sess["imported"] = True
        sess["imported_at"] = now
        sess["transcript_verified"] = transcript_verified if clean_tpath else bool(
            existed and existing.get("transcript_verified", False)
        )
        sess["import_kind"] = import_kind
        if clean_cli_home is not None:
            sess["cli_home"] = clean_cli_home
        if clean_label is not None:
            sess["user_label"] = clean_label
            sess["label"] = clean_label
            sess["title_source"] = "user"
        sess["updated_at"] = now

        assigned_card_id: str | None = None
        if clean_card is not None:
            from .cards import _CardRefusal, _assign_member_in_state

            try:
                assign_res = _assign_member_in_state(
                    state, card_id=clean_card, member_key=session_key
                )
            except _CardRefusal as exc:
                raise _BindRefusal(exc.payload) from exc
            assigned_card_id = str((assign_res.get("card") or {}).get("card_id") or clean_card)

        return {
            "ok": True,
            "session_key": session_key,
            "created": not existed,
            "managed": True,
            "imported": True,
            "imported_at": now,
            "transcript_verified": sess["transcript_verified"],
            "import_kind": import_kind,
            "detected_native_session_id": detected_native_sid,
            "card_id": assigned_card_id,
            "session": copy.deepcopy(sess),
        }

    try:
        res = store.mutate(_op)
    except _BindRefusal as refusal:
        return refusal.payload

    try:
        from .titles import refresh_session_titles

        refresh_session_titles(store, session_keys=[session_key], force=True)
        latest = store.load().get("sessions", {}).get(session_key)
        if isinstance(latest, dict):
            res["session"] = copy.deepcopy(latest)
    except Exception as exc:
        if getattr(exc, "_is_loa_containment_error", False) or type(exc).__name__ == "_CoreContainmentError":
            raise
    return res


def set_session_note(
    store: StateStore,
    *,
    session_key: str,
    note: str,
) -> dict[str, Any]:
    """Update the free-text local note on a session record."""
    clean_skey = session_key.strip() if isinstance(session_key, str) else ""
    if not clean_skey:
        raise ValueError("session_key must not be empty")
    if not isinstance(note, str):
        raise ValueError("Session note must be a string")

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        sess = state.get("sessions", {}).get(clean_skey)
        if not isinstance(sess, dict):
            raise _BindRefusal(
                {
                    "ok": False,
                    "error": "session_not_found",
                    "message": f"Session not found: {clean_skey}",
                }
            )
        now = utc_now_iso()
        sess["note"] = note
        sess["updated_at"] = now
        return {
            "ok": True,
            "session_key": clean_skey,
            "note": note,
            "session": copy.deepcopy(sess),
        }

    try:
        return store.mutate(_op)
    except _BindRefusal as refusal:
        return refusal.payload


def set_session_user_label(
    store: StateStore,
    *,
    session_key: str,
    label: str | None,
) -> dict[str, Any]:
    """Set or clear explicit user_label (priority 1 title) and recompute effective label."""
    clean_skey = session_key.strip() if isinstance(session_key, str) else ""
    if not clean_skey:
        raise ValueError("session_key must not be empty")
    clean_label: str | None = None
    if label is not None:
        if not isinstance(label, str) or not label.strip():
            raise ValueError("label must not be empty; pass label=None to clear")
        clean_label = label.strip()

    planned_entry = None
    if clean_label is None:
        from .titles import plan_title_refresh

        snap = store.load(fail_open=True)
        pre_sess = snap.get("sessions", {}).get(clean_skey)
        if isinstance(pre_sess, dict) and not (
            pre_sess.get("native_title") or pre_sess.get("first_prompt_title")
        ):
            plan = plan_title_refresh(snap, session_keys=[clean_skey], force=True)
            if plan.entries:
                planned_entry = plan.entries[0]

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        sess = state.get("sessions", {}).get(clean_skey)
        if not isinstance(sess, dict):
            raise _BindRefusal(
                {
                    "ok": False,
                    "error": "session_not_found",
                    "message": f"Session not found: {clean_skey}",
                }
            )
        now = utc_now_iso()
        if clean_label is not None:
            sess["user_label"] = clean_label
            sess["label"] = clean_label
            sess["title_source"] = "user"
            sess["updated_at"] = now
        else:
            old_user = sess.pop("user_label", None)
            eff_native = sess.get("native_title") or (
                planned_entry.native_title if planned_entry is not None else None
            )
            eff_prompt = sess.get("first_prompt_title") or (
                planned_entry.first_prompt_title
                if planned_entry is not None
                else None
            )
            if planned_entry is not None:
                sess["native_title"] = planned_entry.native_title
                sess["first_prompt_title"] = planned_entry.first_prompt_title
                sess["title_source_mtimes"] = dict(planned_entry.source_mtimes)
            prev_existing = sess.get("label") if sess.get("label") != old_user else None
            from .titles import resolve_effective_title, resolve_linked_task_title

            resolved, resolved_source = resolve_effective_title(
                cli=str(sess.get("cli") or ""),
                user_label=None,
                native_title=eff_native if isinstance(eff_native, str) else None,
                first_prompt_title=eff_prompt if isinstance(eff_prompt, str) else None,
                existing_label=prev_existing if isinstance(prev_existing, str) else None,
                task_title=resolve_linked_task_title(state, clean_skey, sess),
                clear_user_label=True,
            )
            sess["label"] = resolved
            sess["title_source"] = resolved_source
            sess["updated_at"] = now
        return {
            "ok": True,
            "session_key": clean_skey,
            "user_label": sess.get("user_label"),
            "label": sess.get("label"),
            "title_source": sess.get("title_source"),
            "session": copy.deepcopy(sess),
        }

    try:
        return store.mutate(_op)
    except _BindRefusal as refusal:
        return refusal.payload


def upsert_session(
    store: StateStore,
    *,
    cli: str,
    session_id: str,
    label: str | None = None,
    transcript_path: str | None = None,
    cwd: str | None = None,
    status: str | None = None,
    turn_count: int | None = None,
    turn_id: str | None = None,
    last_event_name: str | None = None,
    last_event_at: str | None = None,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Create or update a native CLI session record."""
    make_session_key(cli, session_id)
    if status is not None and status not in SESSION_STATUSES:
        raise ValueError(f"Unsupported session status {status!r}")

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        sess = upsert_session_in_state(
            state,
            cli=cli,
            session_id=session_id,
            label=label,
            transcript_path=transcript_path,
            cwd=cwd,
            status=status,
            turn_count=turn_count,
            turn_id=turn_id,
            last_event_name=last_event_name,
            last_event_at=last_event_at,
            extra=extra,
        )
        return {"ok": True, "session": copy.deepcopy(sess)}

    return store.mutate(_op)


def reconcile_running_session_from_transcript_in_state(
    sess: dict[str, Any],
    *,
    now: str | None = None,
    transcript_path: str | Path | None = None,
    tail_turn_complete: bool | None = None,
) -> bool:
    """Reconcile a stuck 'running' session to 'idle' when its transcript tail ended."""
    if not isinstance(sess, dict) or sess.get("status") != "running":
        return False
    eff_tpath = (
        transcript_path
        if transcript_path is not None and str(transcript_path).strip()
        else sess.get("transcript_path")
    )
    if tail_turn_complete is not None:
        done = bool(tail_turn_complete)
    elif eff_tpath and str(eff_tpath).strip():
        done = transcript_tail_is_turn_complete(str(sess.get("cli") or ""), eff_tpath)
    else:
        done = False
    if not done:
        return False
    ts = now or utc_now_iso()
    sess["status"] = "idle"
    sess["unseen_reply"] = False
    sess["active_turn_id"] = None
    sess["active_turn_number"] = None
    sess["active_turn_prompt_digest"] = None
    sess.pop("active_turn_prompt", None)
    sess["approval_pending"] = False
    sess["approval_summary"] = None
    sess["approval_since"] = None
    sess["status_seq"] = int(sess.get("status_seq") or 0) + 1
    sess["updated_at"] = ts
    return True


def bind_session_in_state(
    state: dict[str, Any],
    *,
    term_id: str,
    session_key: str,
    binding_source: str = "manual",
    migrate_pre_staged: bool = False,
    now: str | None = None,
    reconcile_status_from_transcript: bool = True,
    tail_turn_complete: bool | None = None,
) -> dict[str, Any]:
    """Bind a terminal to a session transactionally, migrating pre-turn batches only when requested."""
    clean_tid = term_id.strip()
    term = state.get("terminals", {}).get(clean_tid)
    if not isinstance(term, dict):
        return {
            "ok": False,
            "error": "terminal_not_found",
            "message": f"Terminal not found: {clean_tid}",
        }
    if term.get("closed"):
        return {
            "ok": False,
            "error": "terminal_closed",
            "message": f"Terminal {clean_tid} is closed and cannot be bound",
        }
    if term.get("binding_state") == "pending_reopen":
        return {
            "ok": False,
            "error": "pending_reopen_locked",
            "message": "该终端为恢复专用终端，不能普通绑定或解绑；请关闭该恢复终端后重试",
        }
    sess = state.get("sessions", {}).get(session_key)
    if not isinstance(sess, dict):
        return {
            "ok": False,
            "error": "session_not_found",
            "message": f"Session not found: {session_key}",
        }

    sess_cli = sess["cli"]
    term_cli = term.get("cli")
    if term_cli is not None and term_cli != sess_cli:
        return {
            "ok": False,
            "error": "cli_mismatch",
            "message": f"Terminal CLI {term_cli!r} does not match session CLI {sess_cli!r}",
        }

    resolved_source = (binding_source or "manual").strip()
    if resolved_source not in VALID_BINDING_SOURCES:
        raise ValueError(
            f"Unsupported binding_source {resolved_source!r}; expected one of {VALID_BINDING_SOURCES}"
        )

    term_target_key = make_term_target_key(clean_tid)
    batches = state.setdefault("batches", {})
    raw_pre_batch = batches.get(term_target_key)
    if not migrate_pre_staged:
        if (
            isinstance(raw_pre_batch, dict)
            and raw_pre_batch.get("status") == "staged"
            and raw_pre_batch.get("items")
        ):
            return {
                "ok": False,
                "error": "pending_pre_stage_conflict",
                "message": "该终端已有预登记附件，请先撤销或改投，或显式迁移后再绑定",
                "term_target_key": term_target_key,
            }
    pre_batch = raw_pre_batch if migrate_pre_staged else None
    migration_plan: tuple[str, Any, list[dict[str, Any]] | None] | None = None

    if isinstance(pre_batch, dict) and pre_batch.get("items"):
        pre_cli = pre_batch.get("target_cli")
        if pre_cli is not None and pre_cli != sess_cli:
            return {
                "ok": False,
                "error": "cli_mismatch",
                "message": f"Pre-staged batch CLI {pre_cli!r} does not match session CLI {sess_cli!r}",
            }
        if pre_batch.get("status") != "staged":
            return {
                "ok": False,
                "error": "batch_not_staged",
                "message": f"Pre-terminal batch at {term_target_key} is not staged",
            }

        existing = batches.get(session_key)
        existing_has_items = isinstance(existing, dict) and bool(existing.get("items"))
        existing_status = existing.get("status") if isinstance(existing, dict) else None
        if existing_has_items and existing_status == "staged":
            existing_tid = existing.get("target_term_id")
            if existing_tid is not None and str(existing_tid).strip() != clean_tid:
                return {
                    "ok": False,
                    "error": "foreign_target_term_batch",
                    "message": "该会话在其他终端保留有待附批次，需先明确改投或撤销",
                    "existing_batch_id": existing.get("batch_id"),
                    "existing_target_term_id": existing_tid,
                }

        from .budget import (
            format_over_budget_message,
            measure_text,
            over_budget_options,
        )
        from .ledger import collect_in_flight_source_turns
        from .packer import render_batch

        pre_items = list(pre_batch["items"])
        for idx, it in enumerate(pre_items):
            if not isinstance(it, dict):
                continue
            src_key = it.get("source_key")
            it_turns = set(int(t) for t in it.get("turns", []))
            if not src_key or not it_turns:
                continue
            in_flight = collect_in_flight_source_turns(state, session_key, src_key)
            for earlier in pre_items[:idx]:
                if isinstance(earlier, dict) and earlier.get("source_key") == src_key:
                    in_flight.update(int(t) for t in earlier.get("turns", []))
            overlap = sorted(it_turns & in_flight)
            if overlap:
                return {
                    "ok": False,
                    "error": "turns_in_flight",
                    "conflicting_turns": overlap,
                    "message": f"Turn(s) {overlap} from {src_key} are already in-flight for {session_key}",
                }

        if existing_has_items and existing_status == "staged":
            existing_family = existing.get("mode_family") or (
                "review"
                if any(
                    isinstance(it, dict) and it.get("mode") == "independent_review"
                    for it in existing["items"]
                )
                else "normal"
            )
            pre_family = pre_batch.get("mode_family") or (
                "review"
                if any(
                    isinstance(it, dict) and it.get("mode") == "independent_review"
                    for it in pre_items
                )
                else "normal"
            )
            if existing_family == "review" or pre_family == "review":
                return {
                    "ok": False,
                    "error": "review_batch_conflict",
                    "message": "独立审查要单独成批 · 这一项没加入",
                    "options": ["retarget", "cancel", "replace_batch"],
                    "existing_batch_id": existing["batch_id"],
                    "existing_batch_revision": int(existing.get("revision", 1)),
                    "existing_batch": copy.deepcopy(existing),
                }
            seen_iids = {
                it.get("item_id")
                for it in existing["items"]
                if isinstance(it, dict) and it.get("item_id")
            }
            seen_markers = {
                it.get("marker")
                for it in existing["items"]
                if isinstance(it, dict) and it.get("marker")
            }
            for it in pre_items:
                if not isinstance(it, dict):
                    continue
                if it.get("item_id") in seen_iids or it.get("marker") in seen_markers:
                    return {
                        "ok": False,
                        "error": "duplicate_item",
                        "message": f"Duplicate item_id or marker during migration: {it.get('item_id')}",
                    }
                if it.get("item_id"):
                    seen_iids.add(it["item_id"])
                if it.get("marker"):
                    seen_markers.add(it["marker"])
            combined_items = copy.deepcopy(list(existing["items"])) + copy.deepcopy(pre_items)
            budget = measure_text(sess_cli, render_batch(combined_items))
            if budget.over_budget:
                return {
                    "ok": False,
                    "error": "over_budget",
                    "message": format_over_budget_message(budget),
                    "budget": budget.to_dict(),
                    "options": over_budget_options(),
                    "existing_batch": copy.deepcopy(existing),
                }
            migration_plan = ("merge_into_existing", budget, combined_items)
        else:
            budget = measure_text(sess_cli, render_batch(pre_items))
            if budget.over_budget:
                return {
                    "ok": False,
                    "error": "over_budget",
                    "message": format_over_budget_message(budget),
                    "budget": budget.to_dict(),
                    "options": over_budget_options(),
                }
            if existing_has_items and existing_status in (
                "verifying",
                "unconfirmed",
                "interrupted",
            ):
                existing_items = existing.get("items", [])
                all_resolved = bool(existing_items) and all(
                    isinstance(it, dict)
                    and it.get("item_status") in ("attached", "interrupted")
                    for it in existing_items
                )
                if all_resolved:
                    migration_plan = ("archive_resolved_and_move", budget, None)
                else:
                    migration_plan = ("archive_existing_and_move", budget, None)
            elif existing_has_items and existing_status == "attached":
                migration_plan = ("drop_attached_and_move", budget, None)
            else:
                migration_plan = ("move", budget, None)

    ts = now or utc_now_iso()
    old_sess_key = term.get("session_key")
    if old_sess_key and old_sess_key != session_key:
        old_sess = state.get("sessions", {}).get(old_sess_key)
        if isinstance(old_sess, dict) and old_sess.get("term_id") == clean_tid:
            old_sess["term_id"] = None
            old_sess["binding_state"] = "unbound"
            old_sess["updated_at"] = ts

    old_term_id = sess.get("term_id")
    if old_term_id and old_term_id != clean_tid:
        old_term = state.get("terminals", {}).get(old_term_id)
        if isinstance(old_term, dict) and old_term.get("session_key") == session_key:
            old_term["session_key"] = None
            old_term["binding_state"] = (
                "pending_first_turn" if old_term.get("created_by_hub") else "unbound"
            )
            old_term["updated_at"] = ts

    term["cli"] = sess_cli
    term["session_key"] = session_key
    term["binding_state"] = "locked"
    term["binding_source"] = resolved_source
    term["updated_at"] = ts

    sess["term_id"] = clean_tid
    sess["binding_state"] = "locked"
    sess["binding_source"] = resolved_source
    sess.setdefault("extra", {})["binding_source"] = resolved_source
    sess["closed"] = False
    if sess.get("status") == "closed":
        sess["status"] = "idle"
    if (
        sess.get("title_source") not in ("user", "native", "first_prompt", "task")
        and not (isinstance(sess.get("user_label"), str) and sess["user_label"].strip())
        and term.get("label")
    ):
        from .titles import is_generic_label

        if (
            is_generic_label(sess.get("label"), session_id=sess.get("session_id"))
            and not is_generic_label(term.get("label"), session_id=sess.get("session_id"))
        ):
            sess["label"] = term["label"]
    if reconcile_status_from_transcript and sess.get("status") == "running":
        reconcile_running_session_from_transcript_in_state(
            sess,
            now=ts,
            tail_turn_complete=tail_turn_complete,
        )
    sess["updated_at"] = ts

    if state.get("cards"):
        from .cards import upgrade_card_term_member_in_state

        upgrade_card_term_member_in_state(
            state, term_id=clean_tid, session_key=session_key, now=ts
        )

    migrated_batch_id: str | None = None
    if migrate_pre_staged and migration_plan is not None:
        plan_kind, budget, combined_items = migration_plan
        migrated_pre = batches.pop(term_target_key)
        if plan_kind == "merge_into_existing":
            existing = batches[session_key]
            for it in combined_items:
                if isinstance(it, dict) and it.get("staged_target_session") == term_target_key:
                    it["staged_target_session"] = session_key
            existing["items"] = combined_items
            existing["mode_family"] = mode_family_for(
                str(combined_items[0].get("mode") or "full_qa")
            )
            existing["target_term_id"] = clean_tid
            if existing.get("staged_target_session") == term_target_key:
                existing["staged_target_session"] = session_key
            existing["combined_budget"] = budget.to_dict()
            existing["revision"] = int(existing.get("revision", 1)) + 1
            existing["updated_at"] = ts
            migrated_batch_id = existing.get("batch_id")
        else:
            if plan_kind == "archive_existing_and_move":
                existing = batches.pop(session_key)
                state.setdefault("pending_receipts", {})[
                    existing["batch_id"]
                ] = existing
            elif plan_kind == "archive_resolved_and_move":
                existing = batches.pop(session_key)
                existing_hist = {
                    (h.get("batch_id"), h.get("item_id"))
                    for h in state.get("history", [])
                    if isinstance(h, dict)
                }
                for it in existing.get("items", []):
                    if not isinstance(it, dict):
                        continue
                    if (
                        it.get("item_status") == "interrupted"
                        and (existing.get("batch_id"), it.get("item_id"))
                        not in existing_hist
                    ):
                        state.setdefault("history", []).append(
                            {
                                "history_id": make_history_id(),
                                "timestamp": existing.get("updated_at") or ts,
                                "batch_id": existing.get("batch_id"),
                                "item_id": it.get("item_id") or "",
                                "source_key": it.get("source_key") or "",
                                "source_label": it.get("source_label")
                                or it.get("source_key")
                                or "",
                                "source_cli": it.get("source_cli"),
                                "target_key": session_key,
                                "target_label": existing.get("target_label")
                                or session_key,
                                "target_cli": sess_cli,
                                "mode": it.get("mode") or "full_qa",
                                "turns": list(it.get("turns") or []),
                                "attached_turn": it.get("attached_turn"),
                                "interrupted": True,
                                "archived": True,
                            }
                        )
            elif plan_kind == "drop_attached_and_move":
                batches.pop(session_key, None)

            migrated_pre["target_key"] = session_key
            migrated_pre["target_cli"] = sess_cli
            migrated_pre["target_label"] = sess.get("label") or session_key
            migrated_pre["target_term_id"] = clean_tid
            if migrated_pre.get("staged_target_session") == term_target_key:
                migrated_pre["staged_target_session"] = session_key
            for it in migrated_pre.get("items", []):
                if isinstance(it, dict) and it.get("staged_target_session") == term_target_key:
                    it["staged_target_session"] = session_key
            migrated_pre["combined_budget"] = budget.to_dict()
            migrated_pre["revision"] = int(migrated_pre.get("revision", 1)) + 1
            migrated_pre["updated_at"] = ts
            batches[session_key] = migrated_pre
            migrated_batch_id = migrated_pre.get("batch_id")

        last_src = state.setdefault("last_source_by_target", {})
        if term_target_key in last_src:
            src_val = last_src.pop(term_target_key)
            last_src.setdefault(session_key, src_val)

        migrated_batch_obj = batches.get(session_key)
        if isinstance(migrated_batch_obj, dict):
            tasks_map = state.get("tasks")
            if isinstance(tasks_map, dict):
                for it in migrated_batch_obj.get("items", []):
                    htid = it.get("handoff_task_id") if isinstance(it, dict) else None
                    if isinstance(htid, str) and htid in tasks_map and isinstance(tasks_map[htid], dict):
                        htask = tasks_map[htid]
                        htask["session_key"] = session_key
                        htask["native_session_id"] = sess["session_id"]
                        htask["handoff_target_key"] = session_key
                        htask["updated_at"] = ts

    return {
        "ok": True,
        "terminal": term,
        "session": sess,
        "migrated_batch_id": migrated_batch_id,
    }


def bind_session(
    store: StateStore,
    *,
    term_id: str,
    session_key: str,
    binding_source: str = "manual",
    migrate_pre_staged: bool = False,
    reconcile_status_from_transcript: bool = True,
) -> dict[str, Any]:
    """Bind a terminal to a session; pre-turn-1 migration requires migrate_pre_staged=True."""
    pre_tpath: Any = None
    pre_tail_complete: bool | None = None
    if reconcile_status_from_transcript:
        pre_state = store.load(fail_open=True)
        pre_sess = pre_state.get("sessions", {}).get(session_key)
        if isinstance(pre_sess, dict) and pre_sess.get("status") == "running":
            pre_tpath = pre_sess.get("transcript_path")
            if pre_tpath and str(pre_tpath).strip():
                pre_tail_complete = transcript_tail_is_turn_complete(
                    str(pre_sess.get("cli") or ""), pre_tpath
                )
            else:
                pre_tail_complete = False

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        tail_complete: bool | None = None
        if reconcile_status_from_transcript:
            cur_sess = state.get("sessions", {}).get(session_key)
            if (
                isinstance(cur_sess, dict)
                and cur_sess.get("status") == "running"
                and pre_tail_complete is not None
                and cur_sess.get("transcript_path") == pre_tpath
            ):
                tail_complete = pre_tail_complete
        res = bind_session_in_state(
            state,
            term_id=term_id,
            session_key=session_key,
            binding_source=binding_source,
            migrate_pre_staged=migrate_pre_staged,
            reconcile_status_from_transcript=reconcile_status_from_transcript,
            tail_turn_complete=tail_complete,
        )
        if not res.get("ok"):
            raise _BindRefusal(res)
        return {
            "ok": True,
            "terminal": copy.deepcopy(res["terminal"]),
            "session": copy.deepcopy(res["session"]),
            "migrated_batch_id": res["migrated_batch_id"],
        }

    try:
        return store.mutate(_op)
    except _BindRefusal as refusal:
        return refusal.payload


def unbind(
    store: StateStore,
    *,
    term_id: str | None = None,
    session_key: str | None = None,
) -> dict[str, Any]:
    """Unbind a terminal and/or session without discarding staged batches."""
    if not term_id and not session_key:
        raise ValueError("Provide term_id or session_key")

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        now = utc_now_iso()
        terminals = state.get("terminals", {})
        sessions = state.get("sessions", {})

        resolved_tid = (
            term_id.strip() if isinstance(term_id, str) and term_id.strip() else None
        )
        resolved_skey = (
            session_key.strip()
            if isinstance(session_key, str) and session_key.strip()
            else None
        )
        if resolved_tid and resolved_tid in terminals and not resolved_skey:
            resolved_skey = terminals[resolved_tid].get("session_key")
        if resolved_skey and resolved_skey in sessions and not resolved_tid:
            resolved_tid = sessions[resolved_skey].get("term_id")

        if resolved_tid and resolved_tid in terminals:
            t = terminals[resolved_tid]
            if t.get("binding_state") == "pending_reopen":
                raise _BindRefusal(
                    {
                        "ok": False,
                        "error": "pending_reopen_locked",
                        "message": "该终端为恢复专用终端，不能普通绑定或解绑；请关闭该恢复终端后重试",
                        "term_id": resolved_tid,
                    }
                )
            t["session_key"] = None
            t["binding_state"] = (
                "pending_first_turn" if t.get("created_by_hub") else "unbound"
            )
            t["updated_at"] = now

        if resolved_skey and resolved_skey in sessions:
            s = sessions[resolved_skey]
            s["term_id"] = None
            s["binding_state"] = "unbound"
            s["updated_at"] = now

        return {
            "ok": True,
            "term_id": resolved_tid,
            "session_key": resolved_skey,
        }

    try:
        return store.mutate(_op)
    except _BindRefusal as refusal:
        return refusal.payload


def focus_terminal(store: StateStore, *, term_id: str) -> dict[str, Any]:
    """Mark term_id focused and clear 'your_turn' unseen reply state on its bound session.

    Audit §11.2: returns without mutating state when focus is already unchanged and no
    unseen reply needs clearing (zero canonical writes).
    """
    clean_tid = term_id.strip()

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        terminals = state.get("terminals", {})
        if clean_tid not in terminals:
            return {
                "ok": False,
                "error": "terminal_not_found",
                "message": f"Terminal not found: {clean_tid}",
            }
        target_term = terminals[clean_tid]
        skey = target_term.get("session_key")
        sess = state.get("sessions", {}).get(skey) if skey else None
        needs_clear = bool(
            isinstance(sess, dict)
            and (sess.get("unseen_reply") or sess.get("status") == "your_turn")
        )
        focus_changed = (target_term.get("focused") is not True) or any(
            (tid != clean_tid and bool(t.get("focused")))
            for tid, t in terminals.items()
            if isinstance(t, dict)
        )
        if not focus_changed and not needs_clear:
            return {
                "ok": True,
                "term_id": clean_tid,
                "session_key": skey,
                "cleared_unseen_reply": False,
                "changed": False,
            }

        now = utc_now_iso()
        for tid, term in terminals.items():
            if not isinstance(term, dict):
                continue
            want_focused = tid == clean_tid
            if bool(term.get("focused")) != want_focused:
                term["focused"] = want_focused
            if want_focused:
                term["updated_at"] = now

        cleared_session = False
        if needs_clear and isinstance(sess, dict):
            sess["unseen_reply"] = False
            if sess.get("status") == "your_turn":
                sess["status"] = "idle"
            sess["updated_at"] = now
            cleared_session = True

        return {
            "ok": True,
            "term_id": clean_tid,
            "session_key": skey,
            "cleared_unseen_reply": cleared_session,
            "changed": True,
        }

    return store.mutate(_op)


def close_terminal(
    store: StateStore,
    *,
    term_id: str,
    expected_shell_pid: int | None = None,
    expected_shell_pid_started_at_ms: int | None = None,
    expected_wrapper_pid: int | None = None,
    expect_no_shell_pid: bool = False,
    expect_empty_shell_pid_started_at: bool = False,
) -> dict[str, Any]:
    """Mark terminal closed and mark bound session closed while retaining staged batches."""
    clean_tid = term_id.strip()

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        if (
            expect_no_shell_pid
            and (
                expected_shell_pid is not None
                or expected_shell_pid_started_at_ms is not None
            )
        ) or (
            expect_empty_shell_pid_started_at
            and (
                expected_shell_pid_started_at_ms is not None
                or expect_no_shell_pid
            )
        ):
            raise _CloseOwnershipMismatch(
                {
                    "ok": True,
                    "term_id": clean_tid,
                    "closed": False,
                    "skipped_ownership_mismatch": True,
                    "reason": "conflicting_close_expectation",
                    "session_key": None,
                }
            )
        terminals = state.get("terminals", {})
        term = terminals.get(clean_tid)
        if not isinstance(term, dict):
            return {
                "ok": False,
                "error": "terminal_not_found",
                "message": f"Terminal not found: {clean_tid}",
            }
        if expect_no_shell_pid:
            if term.get("shell_pid") is not None:
                raise _CloseOwnershipMismatch(
                    {
                        "ok": True,
                        "term_id": clean_tid,
                        "closed": False,
                        "skipped_ownership_mismatch": True,
                        "reason": "unexpected_shell_pid_present",
                        "actual_shell_pid": term.get("shell_pid"),
                        "session_key": None,
                    }
                )
        if expected_shell_pid is not None:
            actual_pid = term.get("shell_pid")
            if type(actual_pid) is not int or actual_pid != expected_shell_pid:
                raise _CloseOwnershipMismatch(
                    {
                        "ok": True,
                        "term_id": clean_tid,
                        "closed": False,
                        "skipped_ownership_mismatch": True,
                        "reason": "shell_pid_mismatch",
                        "expected_shell_pid": expected_shell_pid,
                        "actual_shell_pid": actual_pid,
                        "session_key": None,
                    }
                )
        if expected_wrapper_pid is not None:
            actual_wpid = term.get("wrapper_pid")
            if type(actual_wpid) is not int or actual_wpid != expected_wrapper_pid:
                raise _CloseOwnershipMismatch(
                    {
                        "ok": True,
                        "term_id": clean_tid,
                        "closed": False,
                        "skipped_ownership_mismatch": True,
                        "reason": "wrapper_pid_mismatch",
                        "expected_wrapper_pid": expected_wrapper_pid,
                        "actual_wrapper_pid": actual_wpid,
                        "session_key": None,
                    }
                )
        if expect_empty_shell_pid_started_at:
            if term.get("shell_pid_started_at_ms") is not None:
                raise _CloseOwnershipMismatch(
                    {
                        "ok": True,
                        "term_id": clean_tid,
                        "closed": False,
                        "skipped_ownership_mismatch": True,
                        "reason": "shell_pid_started_at_not_empty",
                        "actual_shell_pid_started_at_ms": term.get(
                            "shell_pid_started_at_ms"
                        ),
                        "session_key": None,
                    }
                )
        if expected_shell_pid_started_at_ms is not None:
            actual_started = term.get("shell_pid_started_at_ms")
            if (
                type(actual_started) is not int
                or abs(actual_started - expected_shell_pid_started_at_ms) > 1000
            ):
                raise _CloseOwnershipMismatch(
                    {
                        "ok": True,
                        "term_id": clean_tid,
                        "closed": False,
                        "skipped_ownership_mismatch": True,
                        "reason": "shell_pid_started_at_mismatch",
                        "expected_shell_pid_started_at_ms": expected_shell_pid_started_at_ms,
                        "actual_shell_pid_started_at_ms": actual_started,
                        "session_key": None,
                    }
                )
        now = utc_now_iso()
        term["closed"] = True
        term["focused"] = False
        term["closed_at"] = now
        term["updated_at"] = now

        skey = term.get("session_key")
        if skey and skey in state.get("sessions", {}):
            sess = state["sessions"][skey]
            sess["closed"] = True
            sess["status"] = "closed"
            sess["unseen_reply"] = False
            sess["approval_pending"] = False
            sess["updated_at"] = now

        if (
            term.get("binding_state") == "pending_reopen"
            and term.get("reopen_state") == "pending"
        ):
            term["reopen_state"] = "unconfirmed"
            term["reopen_reason"] = "closed_before_confirm"
            expected_skey = term.get("expected_session_key")
            if expected_skey and expected_skey in state.get("sessions", {}):
                exp_sess = state["sessions"][expected_skey]
                exp_sess["reopen_status"] = "unconfirmed"
                exp_sess["reopen_notice"] = "恢复未确认"
                if exp_sess.get("reopen_term_id") == clean_tid:
                    exp_sess["reopen_term_id"] = None
                exp_sess["updated_at"] = now
        elif skey is None and term.get("binding_state") != "pending_reopen":
            if state.get("cards"):
                from .cards import remove_card_term_member_in_state

                remove_card_term_member_in_state(state, term_id=clean_tid, now=now)

        return {
            "ok": True,
            "term_id": clean_tid,
            "closed": True,
            "session_key": skey,
        }

    try:
        return store.mutate(_op)
    except _CloseOwnershipMismatch as skip:
        return skip.result


def mark_reopen_failed(
    store: StateStore,
    *,
    session_key: str,
    term_id: str | None = None,
    reason: str = "launch_failed",
) -> dict[str, Any]:
    """Mark a pending reopen attempt unconfirmed when CLI launch or verification fails."""
    clean_skey = session_key.strip() if isinstance(session_key, str) else ""
    if not clean_skey:
        raise ValueError("session_key must not be empty")
    clean_reason = (reason or "launch_failed").strip()

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        sess = state.get("sessions", {}).get(clean_skey)
        if not isinstance(sess, dict):
            raise _BindRefusal(
                {
                    "ok": False,
                    "error": "session_not_found",
                    "message": f"Session not found: {clean_skey}",
                }
            )
        explicit_tid = (
            term_id.strip() if isinstance(term_id, str) and term_id.strip() else None
        )
        terminals = state.get("terminals", {})
        if explicit_tid is not None:
            term = terminals.get(explicit_tid)
            if isinstance(term, dict) and (
                term.get("binding_state") == "locked"
                or term.get("reopen_state") == "confirmed"
            ):
                raise _BindRefusal(
                    {
                        "ok": False,
                        "error": "reopen_already_confirmed",
                        "message": f"Reopen terminal {explicit_tid} is already confirmed",
                        "session_key": clean_skey,
                        "term_id": explicit_tid,
                    }
                )
            if (
                isinstance(term, dict)
                and term.get("expected_session_key") not in (None, clean_skey)
            ):
                raise _BindRefusal(
                    {
                        "ok": False,
                        "error": "stale_reopen_attempt",
                        "message": f"Terminal {explicit_tid} belongs to a different session",
                        "session_key": clean_skey,
                        "term_id": explicit_tid,
                    }
                )
            cur_reopen_tid = sess.get("reopen_term_id")
            if (
                isinstance(cur_reopen_tid, str)
                and cur_reopen_tid.strip()
                and cur_reopen_tid != explicit_tid
            ):
                cur_term = terminals.get(cur_reopen_tid)
                if (
                    isinstance(cur_term, dict)
                    and not cur_term.get("closed")
                    and cur_term.get("binding_state") == "pending_reopen"
                    and cur_term.get("reopen_state") == "pending"
                ):
                    raise _BindRefusal(
                        {
                            "ok": False,
                            "error": "stale_reopen_attempt",
                            "message": f"Stale reopen attempt {explicit_tid}; newer attempt {cur_reopen_tid} is pending",
                            "session_key": clean_skey,
                            "term_id": explicit_tid,
                            "active_reopen_term_id": cur_reopen_tid,
                        }
                    )
            if sess.get("reopen_status") == "confirmed":
                cur_tid = sess.get("term_id")
                cur_owner = terminals.get(cur_tid) if cur_tid else None
                if cur_tid == explicit_tid:
                    raise _BindRefusal(
                        {
                            "ok": False,
                            "error": "reopen_already_confirmed",
                            "message": f"Reopen terminal {explicit_tid} is already confirmed",
                            "session_key": clean_skey,
                            "term_id": explicit_tid,
                        }
                    )
                if (isinstance(cur_owner, dict) and not cur_owner.get("closed")) or (
                    isinstance(term, dict)
                    and term.get("reopen_state") == "unconfirmed"
                ):
                    raise _BindRefusal(
                        {
                            "ok": False,
                            "error": "stale_reopen_attempt",
                            "message": f"Reopen for {clean_skey} already confirmed; ignoring stale attempt {explicit_tid}",
                            "session_key": clean_skey,
                            "term_id": explicit_tid,
                            "confirmed_term_id": cur_tid,
                        }
                    )

        else:
            cur_reopen_tid = sess.get("reopen_term_id")
            if isinstance(cur_reopen_tid, str) and cur_reopen_tid.strip():
                clean_reopen_tid = cur_reopen_tid.strip()
                cur_term = terminals.get(clean_reopen_tid)
                if (
                    isinstance(cur_term, dict)
                    and not cur_term.get("closed")
                    and cur_term.get("binding_state") == "pending_reopen"
                    and cur_term.get("reopen_state") == "pending"
                ):
                    raise _BindRefusal(
                        {
                            "ok": False,
                            "error": "stale_reopen_attempt",
                            "message": "会话已有正在进行的恢复尝试，忽略无终端标识的过期失败请求",
                            "session_key": clean_skey,
                            "active_reopen_term_id": clean_reopen_tid,
                        }
                    )
            cur_tid = sess.get("term_id")
            cur_owner = (
                terminals.get(cur_tid.strip())
                if isinstance(cur_tid, str) and cur_tid.strip()
                else None
            )
            has_live_owner = isinstance(cur_owner, dict) and not cur_owner.get("closed")
            if has_live_owner and (
                (not sess.get("closed") and sess.get("binding_state") == "locked")
                or sess.get("reopen_status") == "confirmed"
            ):
                raise _BindRefusal(
                    {
                        "ok": False,
                        "error": "reopen_already_confirmed",
                        "message": "会话已在有效终端恢复确认，忽略过期失败请求",
                        "session_key": clean_skey,
                        "confirmed_term_id": cur_tid,
                    }
                )

        resolved_tid = explicit_tid if explicit_tid is not None else sess.get("reopen_term_id")
        now = utc_now_iso()
        if resolved_tid:
            term = terminals.get(resolved_tid)
            if isinstance(term, dict) and term.get("binding_state") == "pending_reopen":
                term["reopen_state"] = "unconfirmed"
                term["reopen_reason"] = clean_reason
                term["deferred_session_start"] = False
                term["updated_at"] = now

        sess["reopen_status"] = "unconfirmed"
        sess["reopen_notice"] = "恢复未确认"
        if resolved_tid is None or sess.get("reopen_term_id") == resolved_tid:
            sess["reopen_term_id"] = None
        sess["updated_at"] = now
        return {
            "ok": True,
            "session_key": clean_skey,
            "term_id": resolved_tid,
            "reason": clean_reason,
            "session": copy.deepcopy(sess),
        }

    try:
        return store.mutate(_op)
    except _BindRefusal as refusal:
        return refusal.payload


def confirm_reopen_in_state(
    state: dict[str, Any],
    *,
    term_id: str,
    session_key: str,
    now: str | None = None,
    reconcile_status_from_transcript: bool = True,
    tail_turn_complete: bool | None = None,
) -> dict[str, Any]:
    """Verify reopen invariants and atomically lock term_id <-> session_key plus staged batch."""
    clean_tid = term_id.strip()
    terminals = state.get("terminals", {})
    term = terminals.get(clean_tid)
    if not isinstance(term, dict) or term.get("closed"):
        return {
            "ok": False,
            "error": "terminal_closed_or_missing",
            "message": f"Reopen terminal {clean_tid} is closed or missing",
        }
    if term.get("binding_state") != "pending_reopen":
        return {
            "ok": False,
            "error": "invalid_reopen_state",
            "message": f"Terminal {clean_tid} is not in pending_reopen state",
        }
    if term.get("expected_session_key") != session_key:
        return {
            "ok": False,
            "error": "session_mismatch",
            "message": f"Terminal {clean_tid} expected {term.get('expected_session_key')}, got {session_key}",
        }
    sess = state.get("sessions", {}).get(session_key)
    if not isinstance(sess, dict):
        return {
            "ok": False,
            "error": "session_not_found",
            "message": f"Session not found: {session_key}",
        }
    if term.get("cli") != sess.get("cli"):
        return {
            "ok": False,
            "error": "cli_mismatch",
            "message": f"Terminal CLI {term.get('cli')!r} does not match session CLI {sess.get('cli')!r}",
        }

    owner_tid = sess.get("term_id")
    if owner_tid and owner_tid != clean_tid:
        owner_term = terminals.get(owner_tid)
        if (
            isinstance(owner_term, dict)
            and not owner_term.get("closed")
            and owner_term.get("session_key") == session_key
        ):
            return {
                "ok": False,
                "error": "live_takeover_rejected",
                "message": f"Session {session_key} is already owned by live terminal {owner_tid}",
            }
    for other_tid, other_term in terminals.items():
        if other_tid == clean_tid or not isinstance(other_term, dict):
            continue
        if (
            not other_term.get("closed")
            and other_term.get("session_key") == session_key
            and other_term.get("binding_state") == "locked"
        ):
            return {
                "ok": False,
                "error": "live_takeover_rejected",
                "message": f"Session {session_key} is already owned by live terminal {other_tid}",
            }

    ts = now or utc_now_iso()
    if owner_tid and owner_tid != clean_tid:
        old_term = terminals.get(owner_tid)
        if isinstance(old_term, dict) and old_term.get("session_key") == session_key:
            old_term["session_key"] = None
            old_term["binding_state"] = (
                "pending_first_turn" if old_term.get("created_by_hub") else "unbound"
            )
            old_term["updated_at"] = ts

    term["session_key"] = session_key
    term["binding_state"] = "locked"
    term["binding_source"] = "hub_env"
    term["reopen_state"] = "confirmed"
    term["reopen_reason"] = None
    term["deferred_session_start"] = False
    term["updated_at"] = ts

    sess["term_id"] = clean_tid
    sess["binding_state"] = "locked"
    sess["binding_source"] = "hub_env"
    sess.setdefault("extra", {})["binding_source"] = "hub_env"
    sess["closed"] = False
    if sess.get("status") == "closed":
        sess["status"] = "idle"
    sess["reopen_term_id"] = None
    sess["reopen_status"] = "confirmed"
    sess.pop("last_unattached_notice", None)
    if reconcile_status_from_transcript and sess.get("status") == "running":
        reconcile_running_session_from_transcript_in_state(
            sess,
            now=ts,
            tail_turn_complete=tail_turn_complete,
        )
    sess["updated_at"] = ts

    if state.get("cards"):
        from .cards import upgrade_card_term_member_in_state

        upgrade_card_term_member_in_state(
            state, term_id=clean_tid, session_key=session_key, now=ts
        )

    migrated_batch_id: str | None = None
    batch = state.get("batches", {}).get(session_key)
    if (
        isinstance(batch, dict)
        and batch.get("status") == "staged"
        and batch.get("items")
    ):
        old_batch_tid = batch.get("target_term_id")
        batch["target_term_id"] = clean_tid
        batch["migrated_from_term_id"] = old_batch_tid
        batch["revision"] = int(batch.get("revision", 1)) + 1
        batch["updated_at"] = ts
        sess["reopen_notice"] = "附件已跟到新窗口"
        migrated_batch_id = batch.get("batch_id")
    else:
        sess.pop("reopen_notice", None)

    return {
        "ok": True,
        "migrated_batch_id": migrated_batch_id,
        "terminal": term,
        "session": sess,
    }


def fail_reopen_mismatch_in_state(
    state: dict[str, Any],
    *,
    term_id: str,
    expected_session_key: str,
    actual_session_key: str,
    on_submit: bool = False,
    now: str | None = None,
) -> dict[str, Any]:
    """Record session identity mismatch on a pending_reopen terminal without locking or claiming."""
    ts = now or utc_now_iso()
    clean_tid = term_id.strip()
    term = state.get("terminals", {}).get(clean_tid)
    if isinstance(term, dict):
        term["reopen_state"] = "unconfirmed"
        term["reopen_reason"] = "session_mismatch"
        term["reopen_actual_session_key"] = actual_session_key
        term["deferred_session_start"] = False
        term["updated_at"] = ts

    expected_sess = state.get("sessions", {}).get(expected_session_key)
    if isinstance(expected_sess, dict):
        expected_sess["reopen_status"] = "unconfirmed"
        expected_sess["reopen_notice"] = "恢复未确认"
        if expected_sess.get("reopen_term_id") == clean_tid:
            expected_sess["reopen_term_id"] = None
        if on_submit:
            expected_sess["last_unattached_notice"] = "本轮未附"
        expected_sess["updated_at"] = ts

    return {
        "ok": True,
        "term_id": clean_tid,
        "expected_session_key": expected_session_key,
        "actual_session_key": actual_session_key,
    }


def _parse_iso_utc_epoch(value: Any) -> float | None:
    if not isinstance(value, str) or not value.strip():
        return None
    raw = value.strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(raw)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def _collect_live_writer_sets(state: dict[str, Any]) -> tuple[set[str], set[str]]:
    live_writer_skeys: set[str] = set()
    live_writer_tids: set[str] = set()
    tasks = state.get("tasks")
    if not isinstance(tasks, dict):
        return live_writer_skeys, live_writer_tids
    for task_id, task in tasks.items():
        if not isinstance(task, dict):
            continue
        if task.get("status") not in LIVE_WRITER_TASK_STATUSES:
            continue
        if isinstance(task_id, str) and task_id:
            live_writer_tids.add(task_id)
        rec_tid = task.get("task_id")
        if isinstance(rec_tid, str) and rec_tid.strip():
            live_writer_tids.add(rec_tid.strip())
        skey = task.get("session_key")
        if isinstance(skey, str) and skey.strip():
            live_writer_skeys.add(skey.strip())
        cli = task.get("cli")
        nsid = task.get("native_session_id")
        if (
            isinstance(cli, str)
            and cli.strip()
            and isinstance(nsid, str)
            and nsid.strip()
        ):
            live_writer_skeys.add(f"{cli.strip()}:{nsid.strip()}")
    return live_writer_skeys, live_writer_tids


def _is_live_task_writer_session(
    skey: str,
    sess: dict[str, Any],
    live_skeys: set[str],
    live_tids: set[str],
) -> bool:
    if skey in live_skeys:
        return True
    cli = sess.get("cli")
    sid = sess.get("session_id")
    if isinstance(cli, str) and isinstance(sid, str) and f"{cli}:{sid}" in live_skeys:
        return True
    sess_tid = sess.get("task_id")
    if isinstance(sess_tid, str) and sess_tid and sess_tid in live_tids:
        return True
    return False


def _is_live_pending_reopen_terminal(
    state: dict[str, Any],
    sess: dict[str, Any],
) -> dict[str, Any] | None:
    """Return open LoA pending_reopen terminal matching sess, or None."""
    reopen_tid = sess.get("reopen_term_id")
    if not isinstance(reopen_tid, str) or not reopen_tid.strip():
        return None
    terminals = state.get("terminals")
    if not isinstance(terminals, dict):
        return None
    term = terminals.get(reopen_tid.strip())
    if not isinstance(term, dict) or term.get("closed"):
        return None
    if not term.get("created_by_hub"):
        return None
    if term.get("binding_state") != "pending_reopen":
        return None
    if term.get("reopen_state") != "pending":
        return None
    if term.get("expected_session_key") != sess.get("session_key"):
        return None
    return term


def is_live_loa_interactive_session(
    state: dict[str, Any],
    sess: dict[str, Any] | None,
) -> bool:
    """Return True iff sess is bound or pending-reopen to a live LoA interactive terminal
    and is NOT a task wrapper or native sub-agent (B1 blue-dot eligibility rule).
    """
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
        if _is_live_pending_reopen_terminal(state, sess) is not None:
            return True
    return False


def migrate_v84_unseen_sessions_in_state(
    state: dict[str, Any],
    *,
    now: str | None = None,
) -> list[str]:
    """B1 migration: clear unseen_reply / your_turn on sessions that fail the LoA interactive terminal rule."""
    sessions = state.get("sessions")
    if not isinstance(sessions, dict):
        return []
    ts = now or utc_now_iso()
    cleared: list[str] = []
    for skey, sess in sorted(sessions.items()):
        if not isinstance(sess, dict):
            continue
        has_dot = bool(sess.get("unseen_reply")) or sess.get("status") == "your_turn"
        if not has_dot:
            continue
        if is_live_loa_interactive_session(state, sess):
            continue
        sess["unseen_reply"] = False
        if sess.get("status") == "your_turn":
            sess["status"] = "closed" if sess.get("closed") else "idle"
        sess["active_turn_human_interactive"] = False
        sess["status_seq"] = int(sess.get("status_seq") or 0) + 1
        sess["updated_at"] = ts
        cleared.append(skey)
    return cleared


def _collect_card_member_keys(state: dict[str, Any]) -> set[str]:
    members: set[str] = set()
    cards = state.get("cards")
    if not isinstance(cards, list):
        return members
    for c in cards:
        if not isinstance(c, dict):
            continue
        raw_m = c.get("members")
        if isinstance(raw_m, list):
            for m in raw_m:
                if isinstance(m, str) and m.strip():
                    members.add(m.strip())
    return members


def _session_has_terminal_linked_task(
    state: dict[str, Any],
    skey: str,
    sess: dict[str, Any],
) -> bool:
    tasks = state.get("tasks")
    if not isinstance(tasks, dict):
        return False
    sess_tid = sess.get("task_id")
    cli = sess.get("cli")
    sid = sess.get("session_id")
    for tid, task in tasks.items():
        if not isinstance(task, dict):
            continue
        if task.get("status") in LIVE_WRITER_TASK_STATUSES:
            continue
        if (
            (isinstance(sess_tid, str) and sess_tid and (tid == sess_tid or task.get("task_id") == sess_tid))
            or task.get("session_key") == skey
            or (
                isinstance(cli, str)
                and isinstance(sid, str)
                and task.get("cli") == cli
                and task.get("native_session_id") == sid
            )
        ):
            return True
    return False


def reap_dead_terminals(
    store: StateStore,
    *,
    start_time_fn: Any = None,
    liveness_fn: Any = None,
    now_epoch: float | None = None,
    stale_running_seconds: float = 300.0,
    stale_abandoned_seconds: float = 3600.0,
    refresh_titles: bool = True,
) -> dict[str, Any]:
    """Close open terminal records whose shell/wrapper process exited, sweep stale running sessions, and refresh mtime-gated titles.

    A VS Code restart (persistent sessions off) or a crash ends every terminal without an
    onDidCloseTerminal the extension can act on, so their records stay open and the card keeps
    showing the session as live. Tri-state liveness reaps only when the shell/wrapper PID is
    confirmed exited or reused (recorded start time differs by more than 1 s); 'unknown' liveness
    (such as ERROR_ACCESS_DENIED across an elevation boundary) preserves the binding and is
    reported in 'skipped_unknown'. Terminals of other VS Code windows keep live shells, so they
    are left alone.

    After closing dead terminals, any non-closed session stuck in 'running' with last_event_at at
    least stale_running_seconds old and not held by a live task writer is checked via the O(1)
    transcript-tail probe outside StateLock, and native conversation titles are refreshed via
    mtime-gated read-only extraction outside StateLock; both commit in one batched mutation.
    """
    from .platform import get_platform
    from .proc_win import (
        PROCESS_ALIVE,
        PROCESS_EXITED,
        PROCESS_UNKNOWN,
        inspect_process_liveness,
    )

    active_plat = None
    try:
        active_plat = get_platform()
    except NotImplementedError:
        active_plat = None

    state = store.load()
    candidates: list[tuple[str, int, int | None, bool]] = []
    skipped_unknown: list[dict[str, Any]] = []
    for tid, rec in sorted(state.get("terminals", {}).items()):
        if not isinstance(rec, dict) or rec.get("closed"):
            continue
        is_wt_wrapper = (
            rec.get("backend") in ("windowsTerminal", "iterm2")
            and type(rec.get("wrapper_pid")) is int
            and rec["wrapper_pid"] > 0
        )
        if is_wt_wrapper:
            pid = rec["wrapper_pid"]
            rec_start = rec.get("wrapper_started_at_ms")
            if type(rec_start) is not int and rec.get("backend") == "iterm2":
                proc_start = rec.get("process_started_at")
                rec_start = proc_start if type(proc_start) is int else None
            if type(rec_start) is not int:
                shell_start = rec.get("shell_pid_started_at_ms")
                rec_start = shell_start if type(shell_start) is int else None
        else:
            raw_pid = rec.get("pid") if rec.get("backend") == "iterm2" and rec.get("shell_pid") is None else rec.get("shell_pid")
            pid = raw_pid
            if type(pid) is not int or pid <= 0:
                continue
            rec_start = rec.get("shell_pid_started_at_ms")
            if type(rec_start) is not int and rec.get("backend") == "iterm2":
                proc_start = rec.get("process_started_at")
                rec_start = proc_start if type(proc_start) is int else None
            rec_start = rec_start if type(rec_start) is int else None

        if liveness_fn is not None:
            lstate, actual_ms = liveness_fn(pid, rec_start)
            if lstate == PROCESS_EXITED or (
                lstate == PROCESS_ALIVE
                and rec_start is not None
                and type(actual_ms) is int
                and abs(actual_ms - rec_start) > 1000
            ):
                candidates.append((tid, pid, rec_start, is_wt_wrapper))
            elif lstate == PROCESS_UNKNOWN:
                skipped_unknown.append({"term_id": tid, "shell_pid": pid})
        elif start_time_fn is None:
            if active_plat is not None and active_plat.platform_name != "win32":
                lstate, _actual_ms = active_plat.inspect_process_liveness(pid, rec_start)
            else:
                lstate, _actual_ms = inspect_process_liveness(pid, rec_start)
            if lstate == PROCESS_EXITED:
                candidates.append((tid, pid, rec_start, is_wt_wrapper))
            elif lstate == PROCESS_UNKNOWN:
                skipped_unknown.append({"term_id": tid, "shell_pid": pid})
        else:
            actual = start_time_fn(pid)
            if (
                isinstance(actual, tuple)
                and len(actual) == 2
                and actual[0] in (PROCESS_ALIVE, PROCESS_EXITED, PROCESS_UNKNOWN)
            ):
                lstate, actual_ms = actual
                if lstate == PROCESS_EXITED or (
                    lstate == PROCESS_ALIVE
                    and rec_start is not None
                    and type(actual_ms) is int
                    and abs(actual_ms - rec_start) > 1000
                ):
                    candidates.append((tid, pid, rec_start, is_wt_wrapper))
                elif lstate == PROCESS_UNKNOWN:
                    skipped_unknown.append({"term_id": tid, "shell_pid": pid})
            elif actual is None or (
                rec_start is not None and abs(actual - rec_start) > 1000
            ):
                candidates.append((tid, pid, rec_start, is_wt_wrapper))

    closed: list[dict[str, Any]] = []
    if candidates:
        # Audit §9.3: Close all dead terminal candidates in ONE single transaction
        # with per-record PID identity revalidation.
        terminals_map = state.get("terminals", {})
        close_specs: list[tuple[str, int, bool]] = []
        for tid, pid, _rec_start, is_wt_wrapper in candidates:
            rec = terminals_map.get(tid) if isinstance(terminals_map, dict) else None
            use_wrapper = bool(
                is_wt_wrapper and not (isinstance(rec, dict) and rec.get("shell_pid") == pid)
            )
            close_specs.append((tid, pid, use_wrapper))

        def _batch_close_op(cur_state: dict[str, Any]) -> list[dict[str, Any]]:
            cur_terms = cur_state.get("terminals", {})
            cur_sessions = cur_state.get("sessions", {})
            now = utc_now_iso()
            out_closed: list[dict[str, Any]] = []
            for tid, pid, use_wrapper in close_specs:
                term = cur_terms.get(tid)
                if not isinstance(term, dict) or term.get("closed"):
                    continue
                if use_wrapper:
                    if type(term.get("wrapper_pid")) is not int or term.get("wrapper_pid") != pid:
                        continue
                else:
                    if type(term.get("shell_pid")) is not int or term.get("shell_pid") != pid:
                        continue
                term["closed"] = True
                term["focused"] = False
                term["closed_at"] = now
                term["updated_at"] = now
                skey = term.get("session_key")
                if skey and skey in cur_sessions and isinstance(cur_sessions[skey], dict):
                    sess = cur_sessions[skey]
                    sess["closed"] = True
                    sess["status"] = "closed"
                    sess["unseen_reply"] = False
                    sess["approval_pending"] = False
                    sess["updated_at"] = now
                if (
                    term.get("binding_state") == "pending_reopen"
                    and term.get("reopen_state") == "pending"
                ):
                    term["reopen_state"] = "unconfirmed"
                    term["reopen_reason"] = "closed_before_confirm"
                    expected_skey = term.get("expected_session_key")
                    if expected_skey and expected_skey in cur_sessions:
                        exp_sess = cur_sessions[expected_skey]
                        if isinstance(exp_sess, dict):
                            exp_sess["reopen_status"] = "unconfirmed"
                            exp_sess["reopen_notice"] = "恢复未确认"
                            if exp_sess.get("reopen_term_id") == tid:
                                exp_sess["reopen_term_id"] = None
                out_closed.append({"term_id": tid, "shell_pid": pid, "session_key": skey})
            return out_closed

        closed = store.mutate(_batch_close_op)
        if closed:
            state = store.load()

    now_ts = time.time() if now_epoch is None else float(now_epoch)
    stale_limit = float(stale_running_seconds)
    abandoned_limit = float(stale_abandoned_seconds)
    live_skeys, live_tids = _collect_live_writer_sets(state)
    card_members = _collect_card_member_keys(state)
    stale_to_reconcile: list[tuple[str, int, Any, Any, str]] = []
    sessions = state.get("sessions", {})
    terminals_now = state.get("terminals", {})
    if isinstance(sessions, dict):
        for skey, sess in sorted(sessions.items()):
            if not isinstance(sess, dict) or sess.get("closed") or sess.get("status") != "running":
                continue
            if _is_live_task_writer_session(skey, sess, live_skeys, live_tids):
                continue
            raw_last_ev = sess.get("last_event_at")
            last_ev_epoch = _parse_iso_utc_epoch(raw_last_ev)
            if last_ev_epoch is None or (now_ts - last_ev_epoch) < stale_limit:
                continue
            tpath = sess.get("transcript_path")
            cli = str(sess.get("cli") or "")
            if tpath and str(tpath).strip():
                if transcript_tail_is_turn_complete(cli, tpath):
                    stale_to_reconcile.append(
                        (skey, int(sess.get("status_seq") or 0), tpath, raw_last_ev, "idle")
                    )
                    continue

            # S2: Reconcile stale cardless / dead-process sessions stuck in 'running'
            # (e.g., turn_count=0 with no live terminal, no live pending_reopen terminal,
            # no live task writer, and either terminal linked task or abandoned >= stale_abandoned_seconds).
            tid_bound = sess.get("term_id")
            bound_term = (
                terminals_now.get(tid_bound)
                if isinstance(terminals_now, dict) and isinstance(tid_bound, str)
                else None
            )
            has_live_term = isinstance(bound_term, dict) and not bound_term.get("closed")
            has_live_reopen = _is_live_pending_reopen_terminal(state, sess) is not None
            if has_live_term or has_live_reopen:
                continue
            has_ended_task = _session_has_terminal_linked_task(state, skey, sess)
            is_cardless_abandoned = (
                skey not in card_members
                and (now_ts - last_ev_epoch) >= abandoned_limit
                and int(sess.get("turn_count") or 0) == 0
            )
            if has_ended_task or is_cardless_abandoned:
                # Confirm transcript file isn't actively being written right now
                t_active_write = False
                if tpath and str(tpath).strip():
                    try:
                        tp_obj = Path(str(tpath).strip())
                        if tp_obj.is_file():
                            if (now_ts - tp_obj.stat().st_mtime) < stale_limit:
                                t_active_write = True
                    except OSError:
                        pass
                if not t_active_write:
                    target_st = (
                        "closed"
                        if (skey not in card_members and int(sess.get("turn_count") or 0) == 0)
                        else "idle"
                    )
                    stale_to_reconcile.append(
                        (skey, int(sess.get("status_seq") or 0), tpath, raw_last_ev, target_st)
                    )

    # Check if any session fails B1 unseen/your_turn rule and needs migration
    needs_b1_migration = False
    if isinstance(sessions, dict):
        for _skey, _sess in sessions.items():
            if not isinstance(_sess, dict):
                continue
            if (bool(_sess.get("unseen_reply")) or _sess.get("status") == "your_turn") and not is_live_loa_interactive_session(state, _sess):
                needs_b1_migration = True
                break

    title_plan = None
    if refresh_titles:
        from .titles import plan_title_refresh

        title_plan = plan_title_refresh(state, state_dir=store.state_dir)
    has_title_updates = bool(title_plan is not None and title_plan.has_updates)

    reconciled_sessions: list[str] = []
    refreshed_titles: list[dict[str, Any]] = []
    cleared_unseen_sessions: list[str] = []
    if stale_to_reconcile or has_title_updates or needs_b1_migration:
        def _reconcile_and_refresh_op(cur_state: dict[str, Any]) -> tuple[list[str], list[dict[str, Any]], list[str]]:
            ts = utc_now_iso()
            committed_reconcile: list[str] = []
            if stale_to_reconcile:
                cur_live_skeys, cur_live_tids = _collect_live_writer_sets(cur_state)
                cur_sessions = cur_state.get("sessions")
                if isinstance(cur_sessions, dict):
                    for skey, expected_seq, expected_tpath, expected_last_ev, target_st in stale_to_reconcile:
                        cur = cur_sessions.get(skey)
                        if not isinstance(cur, dict) or cur.get("closed") or cur.get("status") != "running":
                            continue
                        if int(cur.get("status_seq") or 0) != expected_seq:
                            continue
                        if cur.get("transcript_path") != expected_tpath:
                            continue
                        if cur.get("last_event_at") != expected_last_ev:
                            continue
                        if _is_live_task_writer_session(skey, cur, cur_live_skeys, cur_live_tids):
                            continue
                        if target_st == "closed":
                            cur["status"] = "closed"
                            cur["closed"] = True
                            cur["unseen_reply"] = False
                            cur["approval_pending"] = False
                            cur["approval_summary"] = None
                            cur["approval_since"] = None
                            cur["active_turn_id"] = None
                            cur["active_turn_number"] = None
                            cur["active_turn_prompt_digest"] = None
                            cur["active_turn_human_interactive"] = False
                            cur.pop("active_turn_prompt", None)
                            cur["status_seq"] = int(cur.get("status_seq") or 0) + 1
                            cur["updated_at"] = ts
                            committed_reconcile.append(skey)
                        elif reconcile_running_session_from_transcript_in_state(
                            cur, now=ts, tail_turn_complete=True
                        ):
                            committed_reconcile.append(skey)

            committed_b1 = migrate_v84_unseen_sessions_in_state(cur_state, now=ts)

            committed_titles: list[dict[str, Any]] = []
            if title_plan is not None and title_plan.has_updates:
                from .titles import apply_title_refresh_in_state

                committed_titles = apply_title_refresh_in_state(
                    cur_state, title_plan, now=ts
                )
            return committed_reconcile, committed_titles, committed_b1

        reconciled_sessions, refreshed_titles, cleared_unseen_sessions = store.mutate(
            _reconcile_and_refresh_op
        )

    return {
        "ok": True,
        "checked": len(candidates),
        "closed": closed,
        "reconciled_sessions": reconciled_sessions,
        "cleared_unseen_sessions": cleared_unseen_sessions,
        "refreshed_titles": refreshed_titles,
        "skipped_unknown": skipped_unknown,
    }
