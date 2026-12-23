"""Batch staging, conflict enforcement, retargeting, and receipt verification."""

from __future__ import annotations

import copy
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
from typing import AbstractSet, Any, Callable, Mapping, Sequence

from .accounts import resolve_cli_account
from .budget import (
    format_over_budget_message,
    measure_text,
    over_budget_options,
)
from .ledger import (
    build_target_detail,
    classify_turns,
    collect_in_flight_source_turns,
    prior_exposure_warning,
    reconcile_source_rewind,
    record_delivery,
)
from .packer import pack_item, render_batch
from .policy import (
    CallerIdentity,
    ReviewerEscalationError,
    build_batch_edit_digests,
    build_stage_digests,
    canonical_policy_cli,
    check_reviewer_non_escalation,
    compute_content_digest,
    compute_operation_digest,
    evaluate_policy,
    resolve_bound_target_entry,
    resolve_caller,
)
from .schema import (
    PACKING_MODES,
    SUPPORTED_CLIS,
    is_term_target_key,
    make_batch_id,
    make_history_id,
    make_item_id,
    make_marker,
    make_term_target_key,
    mode_family_for,
    parse_term_target_key,
    utc_now_iso,
    validate_mode,
)
from .state import StateStore
from .tasks import is_session_task_linked
from .transcripts import (
    MarkerMatch,
    TranscriptTurnList,
    find_markers_for_specs,
    inspect_latest_complete_turn,
    inspect_pre_submit_transcript,
    read_transcript,
)

_collect_in_flight_source_turns = collect_in_flight_source_turns

REVIEW_CONFLICT_MESSAGE = "独立审查要单独成批 · 这一项没加入"
REVIEW_CONFLICT_OPTIONS: tuple[str, ...] = ("retarget", "cancel", "replace_batch")


def format_receipt_text(
    item_status: str,
    attached_turn: int | None = None,
    target_label: str | None = None,
) -> str:
    """Format DESIGN §9 delivery receipt text for a batch item."""
    if item_status == "staged":
        return "待附加"
    if item_status == "verifying":
        return "提交待核对…"
    if item_status == "attached":
        prefix = f"已附到 {target_label}" if target_label else "已附到"
        if attached_turn is not None:
            return f"{prefix} 第 {attached_turn} 轮"
        return prefix
    if item_status == "unconfirmed":
        return "交接未确认"
    if item_status == "interrupted":
        return "已附、生成中断"
    return str(item_status or "")


class _StageRefusal(Exception):
    """Internal control-flow exception to abort a mutation without writing state."""

    def __init__(self, payload: dict[str, Any]) -> None:
        super().__init__(payload.get("message", "refused"))
        self.payload = payload


class _NeedRescan(Exception):
    """Internal control-flow signal to abort locked commit and rescan outside StateLock."""


def _resolve_target_info(
    state: dict[str, Any], target_key: str
) -> dict[str, Any]:
    """Validate target_key and return resolved key, cli, label, and term_id."""
    if is_term_target_key(target_key):
        term_id = parse_term_target_key(target_key)
        term = state.get("terminals", {}).get(term_id)
        if not isinstance(term, dict):
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "target_not_found",
                    "message": f"Terminal not found: {target_key}",
                }
            )
        if term.get("closed"):
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "target_closed",
                    "message": f"Terminal {term_id} is closed and cannot accept new staged batches",
                }
            )
        if not term.get("created_by_hub"):
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "pre_turn_1_not_allowed",
                    "message": "Pre-turn-1 staging is allowed strictly for Hub-created terminals",
                }
            )
        bound_session_key = term.get("session_key")
        if bound_session_key and bound_session_key in state.get("sessions", {}):
            sess = state["sessions"][bound_session_key]
            return {
                "target_key": bound_session_key,
                "cli": sess["cli"],
                "label": sess.get("label") or bound_session_key,
                "term_id": term_id,
            }
        if term.get("binding_state") == "pending_reopen":
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "pending_reopen_not_targetable",
                    "message": f"Reopening terminal {term_id} is awaiting session confirmation",
                }
            )
        cli = term.get("cli")
        if cli not in SUPPORTED_CLIS:
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "target_cli_unknown",
                    "message": f"Hub terminal {term_id} has unsupported or unset CLI {cli!r}",
                }
            )
        return {
            "target_key": target_key,
            "cli": cli,
            "label": term.get("label") or term_id,
            "term_id": term_id,
        }

    session = state.get("sessions", {}).get(target_key)
    if not isinstance(session, dict):
        raise _StageRefusal(
            {
                "ok": False,
                "error": "target_not_found",
                "message": f"Target session not found: {target_key}",
            }
        )
    if session.get("closed") or session.get("status") == "closed":
        raise _StageRefusal(
            {
                "ok": False,
                "error": "target_closed",
                "message": f"Target session {target_key} is closed",
            }
        )
    return {
        "target_key": target_key,
        "cli": session["cli"],
        "label": session.get("label") or target_key,
        "term_id": session.get("term_id"),
    }


def _load_source_selection_with_turns(
    state: dict[str, Any],
    source_key: str,
    turns: Sequence[int],
) -> tuple[dict[str, Any], list[Any], TranscriptTurnList]:
    session = state.get("sessions", {}).get(source_key)
    if not isinstance(session, dict):
        raise _StageRefusal(
            {
                "ok": False,
                "error": "source_not_found",
                "message": f"Source session not found: {source_key}",
            }
        )
    transcript_path = session.get("transcript_path")
    if not transcript_path:
        raise _StageRefusal(
            {
                "ok": False,
                "error": "missing_transcript",
                "message": f"Source session {source_key} has no transcript_path",
            }
        )
    try:
        all_turns = read_transcript(session["cli"], transcript_path)
    except FileNotFoundError as exc:
        raise _StageRefusal(
            {
                "ok": False,
                "error": "transcript_not_found",
                "message": f"Transcript file not found: {transcript_path}",
            }
        ) from exc

    turn_map = {t.turn: t for t in all_turns}
    requested = sorted(set(int(t) for t in turns))
    if not requested:
        raise _StageRefusal(
            {
                "ok": False,
                "error": "empty_turns",
                "message": "At least one turn must be selected",
            }
        )
    missing = [t for t in requested if t not in turn_map]
    if missing:
        raise _StageRefusal(
            {
                "ok": False,
                "error": "turns_not_found",
                "message": f"Requested turn(s) {missing} not found in {source_key}",
            }
        )
    selected = [turn_map[t] for t in requested]
    return session, selected, all_turns


def _load_source_selection(
    state: dict[str, Any],
    source_key: str,
    turns: Sequence[int],
) -> tuple[dict[str, Any], list[Any], int]:
    session, selected, all_turns = _load_source_selection_with_turns(
        state, source_key, turns
    )
    return session, selected, len(all_turns)


def _derive_batch_status(items: Sequence[dict[str, Any]]) -> str:
    statuses = [str(it.get("item_status") or "staged") for it in items]
    if not statuses:
        return "staged"
    if all(s == "attached" for s in statuses):
        return "attached"
    if any(s == "interrupted" for s in statuses):
        return "interrupted"
    if any(s == "verifying" for s in statuses):
        return "verifying"
    if any(s == "unconfirmed" for s in statuses):
        return "unconfirmed"
    return "staged"


def _normalize_snapshot_evidence(raw_ev: Any) -> list[dict[str, Any]]:
    if raw_ev is None:
        return []
    if not isinstance(raw_ev, list):
        raise ValueError("evidence_files must be a list")
    normalized: list[dict[str, Any]] = []
    for ev in raw_ev:
        if not isinstance(ev, dict):
            raise ValueError("evidence_files entry must be an object")
        raw_path = str(ev.get("path") or ev.get("display_path") or "").strip()
        display_path = str(ev.get("display_path") or raw_path).strip()
        if not display_path:
            continue
        normalized.append(
            {
                "path": raw_path,
                "display_path": display_path,
                "include_content": bool(ev.get("include_content", False)),
            }
        )
    return normalized


def snapshot_digest(snapshot_fields: Mapping[str, Any]) -> str:
    """Compute canonical SHA-256 over bound snapshot metadata and rendered_text."""
    item_id = str(snapshot_fields.get("item_id") or "").strip()
    marker = str(snapshot_fields.get("marker") or "")
    source_key = str(snapshot_fields.get("source_key") or "")
    mode = str(snapshot_fields.get("mode") or "")
    turns = sorted(set(int(t) for t in (snapshot_fields.get("turns") or [])))
    neutral_prompt = str(snapshot_fields.get("neutral_prompt") or "").strip()
    evidence_files = _normalize_snapshot_evidence(snapshot_fields.get("evidence_files"))
    rendered_text = str(snapshot_fields.get("rendered_text") or "")
    canonical_payload = {
        "item_id": item_id,
        "marker": marker,
        "source_key": source_key,
        "mode": mode,
        "turns": turns,
        "neutral_prompt": neutral_prompt,
        "evidence_files": evidence_files,
        "rendered_text": rendered_text,
    }
    encoded = json.dumps(
        canonical_payload,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _validate_snapshot_mode_consistency(mode: str, rendered_text: str) -> bool:
    if mode == "independent_review":
        return (
            "[独立审查题目 · 来自会话 " in rendered_text
            and "hub read " not in rendered_text
        )
    if mode == "full_qa":
        return (
            "[引用资料 · 来自会话 " in rendered_text
            and "[所选轮次的问答已附全。仅需核查时：hub read " in rendered_text
        )
    if mode == "index_only":
        return (
            "[引用资料 · 来自会话 " in rendered_text
            and "[以上仅附每轮问题首行。如需查看原文：hub read " in rendered_text
        )
    return False


def _validate_expected_dest(
    dest_batch: Any,
    dest_has_staged: bool,
    expected_dest_batch_id: str | None,
    expected_dest_revision: int | None,
    expected_dest_empty: bool = False,
) -> None:
    expect_empty = (
        bool(expected_dest_empty)
        or expected_dest_batch_id == ""
        or expected_dest_revision == 0
    )
    if expect_empty:
        if dest_has_staged:
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "batch_changed",
                    "message": "Destination batch changed from empty to staged",
                }
            )
        return
    if expected_dest_batch_id is None and expected_dest_revision is None:
        return
    if not dest_has_staged or not isinstance(dest_batch, dict):
        raise _StageRefusal(
            {
                "ok": False,
                "error": "batch_changed",
                "message": "Destination staged batch changed or is no longer staged",
            }
        )
    if (
        expected_dest_batch_id is not None
        and dest_batch.get("batch_id") != expected_dest_batch_id
    ):
        raise _StageRefusal(
            {
                "ok": False,
                "error": "batch_changed",
                "message": f"Destination batch changed (expected {expected_dest_batch_id}, got {dest_batch.get('batch_id')})",
            }
        )
    if expected_dest_revision is not None and int(
        dest_batch.get("revision", 1)
    ) != int(expected_dest_revision):
        raise _StageRefusal(
            {
                "ok": False,
                "error": "batch_changed",
                "message": f"Destination batch revision changed (expected {expected_dest_revision}, got {dest_batch.get('revision', 1)})",
            }
        )


def _check_no_duplicate_items(
    existing_items: Sequence[dict[str, Any]],
    incoming_items: Sequence[dict[str, Any]],
) -> None:
    seen_ids = {
        it.get("item_id")
        for it in existing_items
        if isinstance(it, dict) and it.get("item_id")
    }
    seen_markers = {
        it.get("marker")
        for it in existing_items
        if isinstance(it, dict) and it.get("marker")
    }
    for it in incoming_items:
        if not isinstance(it, dict):
            continue
        iid = it.get("item_id")
        mk = it.get("marker")
        if iid in seen_ids or mk in seen_markers:
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "duplicate_item",
                    "message": f"Duplicate item_id or marker in batch: {iid}",
                }
            )
        if iid:
            seen_ids.add(iid)
        if mk:
            seen_markers.add(mk)


def _validate_and_build_item_from_snapshot(
    state: dict[str, Any],
    snapshot: dict[str, Any],
    *,
    source_key: str,
    mode: str,
    turns: Sequence[int],
    now: str,
) -> dict[str, Any]:
    if not isinstance(snapshot, dict):
        raise _StageRefusal(
            {
                "ok": False,
                "error": "snapshot_mismatch",
                "message": "Preview snapshot must be a JSON object",
            }
        )
    snap_item_id = snapshot.get("item_id")
    snap_marker = snapshot.get("marker")
    snap_rendered = snapshot.get("rendered_text")
    snap_digest = snapshot.get("digest")
    if (
        not isinstance(snap_item_id, str)
        or not snap_item_id.strip()
        or snap_item_id.strip() == "preview"
    ):
        raise _StageRefusal(
            {
                "ok": False,
                "error": "snapshot_mismatch",
                "message": "Preview snapshot has invalid item_id",
            }
        )
    try:
        expected_marker = make_marker(snap_item_id)
    except ValueError as exc:
        raise _StageRefusal(
            {
                "ok": False,
                "error": "snapshot_mismatch",
                "message": f"Invalid snapshot item_id: {exc}",
            }
        ) from exc
    if snap_marker != expected_marker:
        raise _StageRefusal(
            {
                "ok": False,
                "error": "snapshot_mismatch",
                "message": "Preview snapshot marker does not match item_id",
            }
        )
    if not isinstance(snap_rendered, str) or not snap_rendered.startswith(expected_marker):
        raise _StageRefusal(
            {
                "ok": False,
                "error": "snapshot_mismatch",
                "message": "Preview snapshot rendered_text must start with its marker",
            }
        )
    if snapshot.get("source_key") != source_key or snapshot.get("mode") != mode:
        raise _StageRefusal(
            {
                "ok": False,
                "error": "snapshot_mismatch",
                "message": "Preview snapshot source_key or mode does not match",
            }
        )
    raw_turns = snapshot.get("turns")
    try:
        req_turns = sorted(set(int(t) for t in turns))
        snap_turns = sorted(set(int(t) for t in (raw_turns or [])))
    except (TypeError, ValueError) as exc:
        raise _StageRefusal(
            {
                "ok": False,
                "error": "snapshot_mismatch",
                "message": "Preview snapshot turns are invalid",
            }
        ) from exc
    if not req_turns or snap_turns != req_turns:
        raise _StageRefusal(
            {
                "ok": False,
                "error": "snapshot_mismatch",
                "message": "Preview snapshot turns do not match requested turns",
            }
        )
    try:
        norm_ev = _normalize_snapshot_evidence(snapshot.get("evidence_files"))
        actual_digest = snapshot_digest(snapshot)
    except (TypeError, ValueError) as exc:
        raise _StageRefusal(
            {
                "ok": False,
                "error": "snapshot_mismatch",
                "message": f"Preview snapshot metadata is invalid: {exc}",
            }
        ) from exc
    if not isinstance(snap_digest, str) or snap_digest != actual_digest:
        raise _StageRefusal(
            {
                "ok": False,
                "error": "snapshot_mismatch",
                "message": "Preview snapshot metadata/content digest mismatch",
            }
        )
    if not _validate_snapshot_mode_consistency(mode, snap_rendered):
        raise _StageRefusal(
            {
                "ok": False,
                "error": "snapshot_mismatch",
                "message": "Preview snapshot rendered_text is inconsistent with mode",
            }
        )

    source_sess = state.get("sessions", {}).get(source_key)
    snap_cli = snapshot.get("source_cli")
    if isinstance(source_sess, dict):
        if snap_cli and snap_cli != source_sess.get("cli"):
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "snapshot_mismatch",
                    "message": "Preview snapshot source_cli mismatch",
                }
            )
        source_cli = source_sess["cli"]
        source_label = str(
            snapshot.get("source_label") or source_sess.get("label") or source_key
        )
    else:
        if snap_cli not in SUPPORTED_CLIS:
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "source_not_found",
                    "message": f"Source session not found: {source_key}",
                }
            )
        source_cli = snap_cli
        source_label = str(snapshot.get("source_label") or source_key)

    turn_count_at_stage = int(snapshot.get("source_turn_count_at_stage") or 0)
    neutral = str(snapshot.get("neutral_prompt") or "").strip()
    raw_fps = snapshot.get("source_turn_fps")
    source_turn_fps = (
        {
            str(k): str(v)
            for k, v in raw_fps.items()
            if isinstance(v, str) and v
        }
        if isinstance(raw_fps, Mapping)
        else {}
    )

    built_item = {
        "item_id": snap_item_id.strip(),
        "marker": expected_marker,
        "source_key": source_key,
        "source_label": source_label,
        "source_cli": source_cli,
        "mode": mode,
        "turns": snap_turns,
        "source_turn_count_at_stage": turn_count_at_stage,
        "neutral_prompt": neutral,
        "evidence_files": norm_ev,
        "rendered_text": snap_rendered,
        "item_status": "staged",
        "receipt_text": format_receipt_text("staged"),
        "attached_turn": None,
        "attached_turn_id": None,
        "attached_line": None,
        "verified_at": None,
        "staged_at": now,
    }
    if source_turn_fps:
        built_item["source_turn_fps"] = source_turn_fps
    return built_item


def _stat_transcript_sig(cli: str, transcript_path: Any) -> tuple[int, int] | None:
    """Return (mtime_ns, size) for a session transcript file (resolving agy full sibling)."""
    if not isinstance(transcript_path, str) or not transcript_path.strip():
        return None
    p = Path(transcript_path.strip())
    if cli == "agy" and p.name == "transcript.jsonl":
        full_sib = p.parent / "transcript_full.jsonl"
        if full_sib.is_file():
            p = full_sib
    try:
        st = p.stat()
        return (int(st.st_mtime_ns), int(st.st_size))
    except OSError:
        return None


def _update_session_turn_catchup(
    source_sess: dict[str, Any],
    total_turn_count: int,
    fresh_fps: list[str],
) -> None:
    """Keep recorded session turn_count/turn_fingerprints caught up with freshly-read transcript."""
    if total_turn_count > int(source_sess.get("turn_count") or 0):
        source_sess["turn_count"] = total_turn_count
    prev_fps = source_sess.get("turn_fingerprints")
    if not isinstance(prev_fps, list) or len(fresh_fps) > len(prev_fps):
        prefix_ok = True
        if isinstance(prev_fps, list):
            for idx in range(min(len(prev_fps), len(fresh_fps))):
                if prev_fps[idx] and fresh_fps[idx] and prev_fps[idx] != fresh_fps[idx]:
                    prefix_ok = False
                    break
        if prefix_ok:
            source_sess["turn_fingerprints"] = list(fresh_fps)


def _check_turns_complete(
    source_sess: Mapping[str, Any],
    sel_turns: Sequence[Any],
    total_t: int,
) -> None:
    src_status = source_sess.get("status")
    for st_obj in sel_turns:
        if not (st_obj.user_text or "").strip() or not (st_obj.assistant_text or "").strip():
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "turn_incomplete",
                    "message": f"Turn {st_obj.turn} is not a complete Q&A round",
                }
            )
        if st_obj.turn == total_t and src_status in ("running", "waiting_for_approval"):
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "turn_incomplete",
                    "message": f"Turn {st_obj.turn} is still generating",
                }
            )


def _build_staged_item_from_loaded(
    source_sess: Mapping[str, Any],
    selected_turns: Sequence[Any],
    all_turns: Any,
    *,
    source_key: str,
    mode: str,
    neutral_prompt: str,
    evidence_files: Sequence[dict[str, Any]] | None,
    item_id: str | None,
    now: str,
) -> tuple[dict[str, Any], int, list[str]]:
    total_turn_count = len(all_turns)
    fresh_fps = [str(fp) if fp is not None else "" for fp in all_turns.turn_fingerprints]
    packed = pack_item(
        source_cli=source_sess["cli"],
        source_label=source_sess.get("label") or source_key,
        source_ref=source_key,
        turns=selected_turns,
        mode=mode,
        item_id=item_id,
        neutral_prompt=neutral_prompt,
        evidence_files=evidence_files,
    )
    source_turn_fps = {
        str(t.turn): t.turn_fingerprint
        for t in selected_turns
        if getattr(t, "turn_fingerprint", None)
    }
    built_item: dict[str, Any] = {
        "item_id": packed["item_id"],
        "marker": packed["marker"],
        "source_key": source_key,
        "source_label": source_sess.get("label") or source_key,
        "source_cli": source_sess["cli"],
        "mode": mode,
        "turns": packed["turns"],
        "source_turn_count_at_stage": total_turn_count,
        "neutral_prompt": packed["neutral_prompt"],
        "evidence_files": packed["evidence_files"],
        "rendered_text": packed["rendered_text"],
        "item_status": "staged",
        "receipt_text": format_receipt_text("staged"),
        "attached_turn": None,
        "attached_turn_id": None,
        "attached_line": None,
        "verified_at": None,
        "staged_at": now,
    }
    if source_turn_fps:
        built_item["source_turn_fps"] = source_turn_fps
    return built_item, total_turn_count, fresh_fps


def _build_staged_item(
    state: dict[str, Any],
    *,
    source_key: str,
    mode: str,
    turns: Sequence[int],
    neutral_prompt: str,
    evidence_files: Sequence[dict[str, Any]] | None,
    item_id: str | None,
    snapshot: dict[str, Any] | None,
    now: str,
) -> dict[str, Any]:
    if snapshot is not None:
        return _validate_and_build_item_from_snapshot(
            state,
            snapshot,
            source_key=source_key,
            mode=mode,
            turns=turns,
            now=now,
        )
    source_sess, selected_turns, all_turns = _load_source_selection_with_turns(
        state, source_key, turns
    )
    built_item, total_turn_count, fresh_fps = _build_staged_item_from_loaded(
        source_sess,
        selected_turns,
        all_turns,
        source_key=source_key,
        mode=mode,
        neutral_prompt=neutral_prompt,
        evidence_files=evidence_files,
        item_id=item_id,
        now=now,
    )
    _update_session_turn_catchup(source_sess, total_turn_count, fresh_fps)
    return built_item


def preview_item(
    store: StateStore,
    *,
    source_key: str,
    target_key: str,
    mode: str,
    turns: Sequence[int],
    neutral_prompt: str = "",
    evidence_files: Sequence[dict[str, Any]] | None = None,
    item_id: str | None = None,
    preloaded_state: dict[str, Any] | None = None,
    compact_wire: bool = False,
) -> dict[str, Any]:
    """Build a deterministic preview snapshot with real item_id, SHA-256 digest, and budgets."""
    validate_mode(mode)
    state = preloaded_state if preloaded_state is not None else store.load()
    try:
        target = _resolve_target_info(state, target_key)
        source_sess, selected_turns, all_turns = _load_source_selection_with_turns(
            state, source_key, turns
        )
    except _StageRefusal as refusal:
        return refusal.payload

    total_turn_count = len(all_turns)
    active_fps = all_turns.turn_fingerprints
    rewind_res = reconcile_source_rewind(state, source_key, active_fps)
    if rewind_res["diverged"]:
        store.mutate(
            lambda st: reconcile_source_rewind(st, source_key, active_fps)
        )

    resolved_item_id = (
        item_id.strip() if isinstance(item_id, str) and item_id.strip() else make_item_id()
    )
    packed = pack_item(
        source_cli=source_sess["cli"],
        source_label=source_sess.get("label") or source_key,
        source_ref=source_key,
        turns=selected_turns,
        mode=mode,
        item_id=resolved_item_id,
        neutral_prompt=neutral_prompt,
        evidence_files=evidence_files,
    )
    budget = measure_text(target["cli"], packed["rendered_text"])

    existing = state.get("batches", {}).get(target["target_key"])
    combined_budget = budget
    if (
        isinstance(existing, dict)
        and existing.get("status") == "staged"
        and existing.get("items")
        and mode_family_for(mode) == "normal"
        and existing.get("mode_family") == "normal"
    ):
        combined_text = render_batch(list(existing["items"]) + [packed])
        combined_budget = measure_text(target["cli"], combined_text)

    classification = classify_turns(
        state,
        source_key,
        target["target_key"],
        list(range(1, total_turn_count + 1)),
        active_turn_fps=active_fps,
    )
    exposure = prior_exposure_warning(
        state, source_key, target["target_key"], packed["turns"]
    )
    created_at = utc_now_iso()
    source_turn_fps = {
        str(t.turn): t.turn_fingerprint
        for t in selected_turns
        if getattr(t, "turn_fingerprint", None)
    }
    snapshot = {
        "item_id": packed["item_id"],
        "marker": packed["marker"],
        "source_key": source_key,
        "source_label": source_sess.get("label") or source_key,
        "source_cli": source_sess["cli"],
        "mode": mode,
        "turns": packed["turns"],
        "source_turn_count_at_stage": total_turn_count,
        "neutral_prompt": packed["neutral_prompt"],
        "evidence_files": packed["evidence_files"],
        "rendered_text": packed["rendered_text"],
        "created_at": created_at,
    }
    if source_turn_fps:
        snapshot["source_turn_fps"] = source_turn_fps
    snapshot["digest"] = snapshot_digest(snapshot)
    wire_item = (
        {k: v for k, v in packed.items() if k != "rendered_text"}
        if compact_wire
        else packed
    )
    out: dict[str, Any] = {
        "ok": True,
        "source_key": source_key,
        "target_key": target["target_key"],
        "target_cli": target["cli"],
        "target_label": target["label"],
        "mode": mode,
        "turns": packed["turns"],
        "source_turn_count": total_turn_count,
        "item": wire_item,
        "snapshot": snapshot,
        "budget": budget.to_dict(),
        "combined_budget": combined_budget.to_dict(),
        "classification": classification,
        "prior_exposure": exposure,
    }
    if not compact_wire:
        out["rendered_text"] = packed["rendered_text"]
    return out


def get_attach_options(
    store: StateStore,
    *,
    source_key: str,
    target_key: str,
    mode: str = "full_qa",
    modes: Sequence[str] | None = None,
    turns_override: Sequence[int] | None = None,
    neutral_prompt: str = "",
    evidence_files: Sequence[dict[str, Any]] | None = None,
    preloaded_state: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute Step 2 attachment/send option budgets, ranges, warnings, and revisions in one transcript parse."""
    validate_mode(mode)
    req_modes: list[str] = []
    if modes:
        for m in modes:
            validate_mode(m)
            if m not in req_modes:
                req_modes.append(m)
    state = preloaded_state if preloaded_state is not None else store.load()
    try:
        target = _resolve_target_info(state, target_key)
    except _StageRefusal as refusal:
        return refusal.payload
    source_sess = state.get("sessions", {}).get(source_key)
    if not isinstance(source_sess, dict):
        return {
            "ok": False,
            "error": "source_not_found",
            "message": f"Source session not found: {source_key}",
        }
    tpath = source_sess.get("transcript_path")
    if not tpath or not Path(tpath).exists():
        return {
            "ok": False,
            "error": "transcript_not_found",
            "message": f"Transcript missing for {source_key}: {tpath}",
        }
    all_turns = read_transcript(source_sess["cli"], tpath)
    total_turn_count = len(all_turns)
    active_fps = all_turns.turn_fingerprints
    rewind_res = reconcile_source_rewind(state, source_key, active_fps)
    if rewind_res["diverged"]:
        store.mutate(lambda st: reconcile_source_rewind(st, source_key, active_fps))

    turn_by_num = {t.turn: t for t in all_turns}
    all_turn_nums = [t.turn for t in all_turns]
    resolved_tkey = target["target_key"]
    classification = classify_turns(
        state,
        source_key,
        resolved_tkey,
        all_turn_nums,
        active_turn_fps=active_fps,
    )
    in_flight_set = set(classification["in_flight"]["staged"]) | set(
        classification["in_flight"]["verifying"]
    ) | set(classification["in_flight"]["unconfirmed"])
    selectable_all = [n for n in all_turn_nums if n not in in_flight_set]
    existing = state.get("batches", {}).get(resolved_tkey)
    dest_has_staged = (
        isinstance(existing, dict)
        and existing.get("status") == "staged"
        and bool(existing.get("items"))
    )

    def _estimate(cand_mode: str, cand_turns: Sequence[int]) -> dict[str, Any] | None:
        sel = [turn_by_num[n] for n in cand_turns if n in turn_by_num]
        if not sel:
            return None
        packed = pack_item(
            source_cli=source_sess["cli"],
            source_label=source_sess.get("label") or source_key,
            source_ref=source_key,
            turns=sel,
            mode=cand_mode,
            neutral_prompt=neutral_prompt,
            evidence_files=evidence_files,
        )
        budget = measure_text(target["cli"], packed["rendered_text"])
        combined_budget = budget
        if (
            dest_has_staged
            and isinstance(existing, dict)
            and mode_family_for(cand_mode) == "normal"
            and existing.get("mode_family") == "normal"
        ):
            combined_text = render_batch(list(existing["items"]) + [packed])
            combined_budget = measure_text(target["cli"], combined_text)
        exposure = prior_exposure_warning(
            state, source_key, resolved_tkey, packed["turns"]
        )
        return {
            "mode": cand_mode,
            "turns": packed["turns"],
            "budget": budget.to_dict(),
            "combined_budget": combined_budget.to_dict(),
            "prior_exposure": exposure,
        }

    ranges_out: dict[str, Any] = {}
    if classification["incremental"]:
        ranges_out["incremental"] = _estimate(mode, classification["incremental"])
    if classification["upgradeable"]:
        ranges_out["upgradeable"] = _estimate(mode, classification["upgradeable"])
    if selectable_all:
        ranges_out["all"] = _estimate(mode, selectable_all)
        recent_turns = selectable_all[-3:]
        ranges_out["recent"] = _estimate(mode, recent_turns)

    default_turns = (
        [int(n) for n in turns_override if int(n) in turn_by_num]
        if turns_override
        else (
            list(classification["incremental"])
            if classification["incremental"]
            else (selectable_all[-1:] if selectable_all else [])
        )
    )
    mode_budgets: dict[str, Any] = {}
    for m in req_modes:
        if default_turns:
            mode_budgets[m] = _estimate(m, default_turns)

    return {
        "ok": True,
        "source_key": source_key,
        "target_key": resolved_tkey,
        "target_cli": target["cli"],
        "target_label": target["label"],
        "mode": mode,
        "source_turn_count": total_turn_count,
        "all_turns": all_turn_nums,
        "selectable_turns": selectable_all,
        "default_turns": default_turns,
        "classification": classification,
        "ranges": ranges_out,
        "mode_budgets": mode_budgets,
        "dest_empty": not dest_has_staged,
        "dest_batch_id": existing.get("batch_id") if dest_has_staged and isinstance(existing, dict) else None,
        "dest_revision": int(existing.get("revision", 1)) if dest_has_staged and isinstance(existing, dict) else None,
        "dest_mode_family": existing.get("mode_family") if dest_has_staged and isinstance(existing, dict) else None,
    }


def _resolve_destination_provenance(
    state: Mapping[str, Any],
    target_info: Mapping[str, Any],
    *,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Resolve canonical destination session, roster entry, and account home for provenance stamping."""
    target_cli = canonical_policy_cli(target_info.get("cli"))
    resolved_target_key = target_info.get("target_key")
    target_term_id = target_info.get("term_id")
    bound_entry = resolve_bound_target_entry(
        state=state if isinstance(state, dict) else dict(state),
        target_cli=target_cli,
        target_session_key=resolved_target_key if isinstance(resolved_target_key, str) else None,
        target_term_id=target_term_id if isinstance(target_term_id, str) else None,
        config_dir=config_dir,
    )
    explicit_home: str | None = None
    sessions = state.get("sessions") if isinstance(state, Mapping) else None
    if isinstance(sessions, Mapping) and isinstance(resolved_target_key, str):
        tsess = sessions.get(resolved_target_key)
        if isinstance(tsess, Mapping):
            raw_ch = tsess.get("cli_home")
            if isinstance(raw_ch, str) and raw_ch.strip():
                explicit_home = raw_ch.strip()
    account_home: str | None = None
    home_key: str | None = None
    account_id: str | None = None
    acct = resolve_cli_account(
        target_cli,
        config_dir=config_dir,
        env=env,
        explicit_home=explicit_home,
    )
    account_home = str(acct["home"])
    home_key = str(acct["home_key"])
    account_id = acct.get("account_id")
    return {
        "target_cli": target_cli,
        "target_session_key": resolved_target_key if isinstance(resolved_target_key, str) else None,
        "target_entry": bound_entry,
        "target_account_home": account_home,
        "target_home_key": home_key,
        "target_account_id": account_id,
    }


def _stamp_item_provenance(
    item: dict[str, Any],
    *,
    caller_ident: CallerIdentity | None,
    source_key: str | None,
    dest_prov: Mapping[str, Any],
    preserve_existing_caller: bool = False,
) -> None:
    if not preserve_existing_caller and caller_ident is not None:
        item["staged_by_caller"] = caller_ident.caller
        item["staged_by_caller_source"] = caller_ident.source
        item["staged_by_caller_task_id"] = caller_ident.caller_task_id
    if source_key:
        item["staged_source_session"] = source_key
    elif item.get("source_key") and not item.get("staged_source_session"):
        item["staged_source_session"] = item["source_key"]
    item["staged_target_session"] = dest_prov.get("target_session_key")
    item["staged_target_entry"] = dest_prov.get("target_entry")
    item["staged_target_account_home"] = dest_prov.get("target_account_home")
    item["staged_target_home_key"] = dest_prov.get("target_home_key")
    item["staged_target_account_id"] = dest_prov.get("target_account_id")


def _stamp_batch_provenance(
    batch: dict[str, Any],
    *,
    caller_ident: CallerIdentity,
    dest_prov: Mapping[str, Any],
) -> None:
    batch["staged_by_caller"] = caller_ident.caller
    batch["staged_by_caller_source"] = caller_ident.source
    batch["staged_by_caller_task_id"] = caller_ident.caller_task_id
    batch["staged_target_session"] = dest_prov.get("target_session_key")
    batch["staged_target_entry"] = dest_prov.get("target_entry")
    batch["staged_target_account_home"] = dest_prov.get("target_account_home")
    batch["staged_target_home_key"] = dest_prov.get("target_home_key")
    batch["staged_target_account_id"] = dest_prov.get("target_account_id")
    batch.pop("needs_reconfirm", None)
    batch.pop("policy_blocked_reason", None)
    batch.pop("policy_blocked_effect", None)
    batch.pop("policy_blocked_at", None)
    batch.pop("last_observed_home", None)
    batch.pop("last_observed_home_key", None)
    batch.pop("last_observed_account_id", None)


def _enforce_staging_policy(
    store: StateStore,
    *,
    target_key: str,
    auth_action: str,
    auth_target: str,
    auth_digest: str,
    operation_digest: str | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    requested_by: str | None = None,
    preloaded_state: dict[str, Any] | None = None,
) -> tuple[CallerIdentity | None, dict[str, Any] | None, dict[str, Any] | None]:
    env_map = os.environ if env is None else env
    pre_state = preloaded_state if preloaded_state is not None else store.load()
    caller_ident = resolve_caller(
        action=auth_action,
        target=auth_target,
        content_digest=auth_digest,
        operation_digest=operation_digest,
        env=env_map,
        state=pre_state,
        proc_map=proc_map,
        get_ancestors=(lambda: [int(x) for x in get_ancestors()]) if get_ancestors is not None else None,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        requested_by=requested_by,
    )
    try:
        check_reviewer_non_escalation(
            caller_ident.caller_role,
            action="stage_into_interactive",
            caller_task_id=caller_ident.caller_task_id,
        )
    except ReviewerEscalationError as exc:
        return None, None, exc.to_dict()

    if caller_ident.caller == "unknown":
        dec = evaluate_policy(
            "unknown",
            "codex",
            "stage_into_interactive",
            config_dir=config_dir,
            state=pre_state,
            caller_identity=caller_ident,
        )
        return None, None, {
            "ok": False,
            "error": "policy_denied",
            "effect": "deny",
            "decision": dec.to_dict(),
            "message": f"policy denied staging for unresolved caller ({caller_ident.source})",
        }

    try:
        target_info = _resolve_target_info(pre_state, target_key)
    except _StageRefusal as refusal:
        return None, None, refusal.payload

    try:
        dest_prov = _resolve_destination_provenance(
            pre_state,
            target_info,
            config_dir=config_dir,
            env=env_map,
        )
    except Exception as exc:
        return None, None, {
            "ok": False,
            "error": "destination_identity_error",
            "message": f"Failed to resolve destination account identity for staging: {exc}",
        }
    target_cli = dest_prov["target_cli"]
    resolved_target_key = dest_prov["target_session_key"]
    bound_entry = dest_prov["target_entry"]
    decision = evaluate_policy(
        caller_ident.caller,
        target_cli,
        "stage_into_interactive",
        config_dir=config_dir,
        state=pre_state,
        caller_task_id=caller_ident.caller_task_id,
        caller_role=caller_ident.caller_role,
        target_session_key=resolved_target_key,
        target_entry=bound_entry,
        caller_identity=caller_ident,
    )
    if not decision.config_valid or decision.effect == "deny":
        return None, None, {
            "ok": False,
            "error": "policy_denied",
            "effect": "deny",
            "decision": decision.to_dict(),
            "message": (
                f"policy denied stage_into_interactive for ({caller_ident.caller}, {target_cli}): "
                f"{decision.reason}"
            ),
        }
    if decision.effect == "note_only":
        return None, None, {
            "ok": False,
            "error": "policy_note_only",
            "effect": "note_only",
            "decision": decision.to_dict(),
            "message": (
                f"policy resolved to note_only for ({caller_ident.caller}, {target_cli}, stage_into_interactive); "
                "use a note card instead of interactive staging"
            ),
        }
    return caller_ident, dest_prov, None


def get_latest_complete_round(
    store: StateStore,
    source_key: str,
    *,
    target_key: str | None = None,
    include_snapshot: bool = False,
    preloaded_state: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Inspect deterministic latest complete round for a source session in one transcript parse."""
    state = preloaded_state if preloaded_state is not None else store.load()
    sess = state.get("sessions", {}).get(source_key)
    if not isinstance(sess, dict):
        return {
            "ok": False,
            "error": "source_not_found",
            "message": f"Source session not found: {source_key}",
        }
    tpath = sess.get("transcript_path")
    if not tpath:
        return {
            "ok": True,
            "source_key": source_key,
            "has_complete_turn": False,
            "latest_complete_turn": None,
            "latest_complete_turn_id": None,
            "latest_complete_turn_fp": None,
            "total_turns": int(sess.get("turn_count") or 0),
            "is_generating": sess.get("status") in ("running", "waiting_for_approval"),
            "tail_unverified": False,
            "latest_user_prompt": "",
        }
    src_sig = _stat_transcript_sig(sess["cli"], tpath)
    inspected = inspect_latest_complete_turn(
        sess["cli"],
        tpath,
        session_status=sess.get("status"),
        return_turns=True,
    )
    assert isinstance(inspected, tuple)
    info, all_turns = inspected
    out: dict[str, Any] = {
        "ok": True,
        "source_key": source_key,
        **info,
    }
    if src_sig is not None:
        out["source_transcript_sig"] = [src_sig[0], src_sig[1]]
    if target_key:
        tgt_sess = state.get("sessions", {}).get(target_key)
        dest_closed = bool(
            isinstance(tgt_sess, dict)
            and (tgt_sess.get("closed") or tgt_sess.get("status") == "closed")
        )
        dest_batch = state.get("batches", {}).get(target_key)
        dest_has_staged = (
            isinstance(dest_batch, dict)
            and dest_batch.get("status") == "staged"
            and bool(dest_batch.get("items"))
        )
        out["target_key"] = target_key
        out["target_closed"] = dest_closed
        out["dest_empty"] = not dest_has_staged
        out["dest_batch_id"] = dest_batch.get("batch_id") if dest_has_staged else None
        out["dest_revision"] = int(dest_batch.get("revision", 1)) if dest_has_staged else None
        if info["latest_complete_turn"] is not None:
            cls = classify_turns(
                state,
                source_key,
                target_key,
                [info["latest_complete_turn"]],
                active_turn_fps=all_turns.turn_fingerprints,
            )
            lt = info["latest_complete_turn"]
            if lt in cls["in_flight"]["staged"] or lt in cls["in_flight"]["verifying"] or lt in cls["in_flight"]["unconfirmed"]:
                round_state = "in_flight"
            elif lt in cls["upgradeable"]:
                round_state = "upgradeable"
            elif lt in cls["incremental"]:
                round_state = "incremental"
            else:
                round_state = "already_full"
            out["round_state"] = round_state
            out["classification"] = cls
            if (
                include_snapshot
                and not dest_closed
                and round_state in ("incremental", "upgradeable")
                and sess.get("transcript_verified") is not False
            ):
                picked_turn = next((t for t in all_turns if t.turn == lt), None)
                if picked_turn is not None:
                    packed = pack_item(
                        source_cli=sess["cli"],
                        source_label=sess.get("label") or source_key,
                        source_ref=source_key,
                        turns=[picked_turn],
                        mode="full_qa",
                    )
                    src_fps = (
                        {str(picked_turn.turn): picked_turn.turn_fingerprint}
                        if getattr(picked_turn, "turn_fingerprint", None)
                        else {}
                    )
                    snap: dict[str, Any] = {
                        "item_id": packed["item_id"],
                        "marker": packed["marker"],
                        "source_key": source_key,
                        "source_label": sess.get("label") or source_key,
                        "source_cli": sess["cli"],
                        "mode": "full_qa",
                        "turns": packed["turns"],
                        "source_turn_count_at_stage": len(all_turns),
                        "neutral_prompt": packed["neutral_prompt"],
                        "evidence_files": packed["evidence_files"],
                        "rendered_text": packed["rendered_text"],
                        "created_at": utc_now_iso(),
                    }
                    if src_fps:
                        snap["source_turn_fps"] = src_fps
                    snap["digest"] = snapshot_digest(snap)
                    out["snapshot"] = snap
    return out


def stage_item(
    store: StateStore,
    *,
    source_key: str,
    target_key: str,
    mode: str,
    turns: Sequence[int],
    neutral_prompt: str = "",
    evidence_files: Sequence[dict[str, Any]] | None = None,
    replace: bool = False,
    item_id: str | None = None,
    snapshot: dict[str, Any] | None = None,
    expected_dest_batch_id: str | None = None,
    expected_dest_revision: int | None = None,
    expected_dest_empty: bool = False,
    expected_source_turn_fp: str | None = None,
    require_complete_turns: bool = False,
    source_transcript_sig: Sequence[int] | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[[str, str, str, str, str], dict[str, Any] | None] | None = None,
    requested_by: str | None = None,
    preloaded_state: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Stage one packed item (or validated preview snapshot) into target_key's batch.

    Audit §5: prepares source transcript parsing and packing outside StateLock, then revalidates
    source file signature, identity, revision, and policy inside the lock before committing.
    """
    validate_mode(mode)
    new_family = mode_family_for(mode)

    _auth_tgt, auth_digest, op_digest = build_stage_digests(
        source_key=source_key,
        target_key=target_key,
        mode=mode,
        turns=turns,
        neutral_prompt=neutral_prompt,
        replace=replace,
        expected_dest_batch_id=expected_dest_batch_id,
        expected_dest_revision=expected_dest_revision,
        expected_dest_empty=expected_dest_empty,
        snapshot=snapshot,
        evidence_files=evidence_files,
        expected_source_turn_fp=expected_source_turn_fp,
        require_complete_turns=require_complete_turns,
    )
    pre_state = preloaded_state if preloaded_state is not None else store.load()
    caller_ident, dest_prov, policy_err = _enforce_staging_policy(
        store,
        target_key=target_key,
        auth_action="stage",
        auth_target=target_key,
        auth_digest=auth_digest,
        operation_digest=op_digest,
        config_dir=config_dir,
        env=env,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        requested_by=requested_by,
        preloaded_state=pre_state,
    )
    if policy_err is not None or caller_ident is None or dest_prov is None:
        return policy_err or {"ok": False, "error": "policy_denied"}

    # Prepare source item OUTSIDE StateLock (zero transcript parses under lock on normal path)
    prep_now = utc_now_iso()
    prep_item: dict[str, Any] | None = None
    prep_total_turns: int | None = None
    prep_fresh_fps: list[str] | None = None
    prep_tpath: str | None = None
    prep_cli: str | None = None
    prep_label: str | None = None
    prep_sig: tuple[int, int] | None = None
    prep_complete_verified = False

    try:
        pre_src = (pre_state.get("sessions") or {}).get(source_key)
        if isinstance(pre_src, dict) and pre_src.get("transcript_verified") is False:
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "unverified_source_transcript",
                    "source_key": source_key,
                    "message": (
                        f"Source session {source_key} was imported without a verified transcript "
                        "and cannot be used for staging."
                    ),
                }
            )
        if isinstance(pre_src, dict):
            prep_tpath = pre_src.get("transcript_path")
            prep_cli = pre_src.get("cli")
            prep_label = pre_src.get("label")
            prep_sig = _stat_transcript_sig(str(prep_cli or ""), prep_tpath)

        if snapshot is not None:
            prep_item = _validate_and_build_item_from_snapshot(
                pre_state,
                snapshot,
                source_key=source_key,
                mode=mode,
                turns=turns,
                now=prep_now,
            )
            if expected_source_turn_fp is not None and str(expected_source_turn_fp).strip():
                want_fp = str(expected_source_turn_fp).strip()
                item_fps = prep_item.get("source_turn_fps") or {}
                if len(prep_item["turns"]) == 1 and item_fps.get(str(prep_item["turns"][0])) != want_fp:
                    raise _StageRefusal(
                        {
                            "ok": False,
                            "error": "source_turn_changed",
                            "message": (
                                f"Source turn {prep_item['turns'][0]} fingerprint changed "
                                f"(expected {want_fp[:12]}, got {str(item_fps.get(str(prep_item['turns'][0])) or '')[:12]})"
                            ),
                        }
                    )
            if require_complete_turns:
                # If caller passed matching source_transcript_sig from latest-round --include-snapshot
                # and the transcript file has not changed since, skip redundant full parse.
                sig_matches = (
                    isinstance(source_transcript_sig, (list, tuple))
                    and len(source_transcript_sig) == 2
                    and prep_sig is not None
                    and int(source_transcript_sig[0]) == prep_sig[0]
                    and int(source_transcript_sig[1]) == prep_sig[1]
                    and isinstance(pre_src, dict)
                    and pre_src.get("status") not in ("running", "waiting_for_approval")
                    and bool(expected_source_turn_fp)
                )
                if sig_matches:
                    prep_complete_verified = True
                else:
                    src_s, sel_t, all_t = _load_source_selection_with_turns(
                        pre_state, source_key, prep_item["turns"]
                    )
                    _check_turns_complete(src_s, sel_t, len(all_t))
                    prep_complete_verified = True
        else:
            src_s, sel_t, all_t = _load_source_selection_with_turns(
                pre_state, source_key, turns
            )
            prep_item, prep_total_turns, prep_fresh_fps = _build_staged_item_from_loaded(
                src_s,
                sel_t,
                all_t,
                source_key=source_key,
                mode=mode,
                neutral_prompt=neutral_prompt,
                evidence_files=evidence_files,
                item_id=item_id,
                now=prep_now,
            )
            if expected_source_turn_fp is not None and str(expected_source_turn_fp).strip():
                want_fp = str(expected_source_turn_fp).strip()
                item_fps = prep_item.get("source_turn_fps") or {}
                if len(prep_item["turns"]) == 1:
                    got_fp = item_fps.get(str(prep_item["turns"][0]))
                    if got_fp != want_fp:
                        raise _StageRefusal(
                            {
                                "ok": False,
                                "error": "source_turn_changed",
                                "message": (
                                    f"Source turn {prep_item['turns'][0]} fingerprint changed "
                                    f"(expected {want_fp[:12]}, got {str(got_fp or '')[:12]})"
                                ),
                            }
                        )
            if require_complete_turns:
                _check_turns_complete(src_s, sel_t, len(all_t))
                prep_complete_verified = True
    except _StageRefusal as refusal:
        return refusal.payload

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        target = _resolve_target_info(state, target_key)
        resolved_target_key = target["target_key"]
        src_sess_check = (state.get("sessions") or {}).get(source_key)
        if isinstance(src_sess_check, dict) and src_sess_check.get("transcript_verified") is False:
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "unverified_source_transcript",
                    "source_key": source_key,
                    "message": (
                        f"Source session {source_key} was imported without a verified transcript "
                        "and cannot be used for staging."
                    ),
                }
            )
        now = utc_now_iso()

        # Revalidate pre-lock preparation under StateLock (zero transcript parse if unchanged!)
        cur_sig = (
            _stat_transcript_sig(str(src_sess_check.get("cli") or ""), src_sess_check.get("transcript_path"))
            if isinstance(src_sess_check, dict)
            else None
        )
        can_reuse_prep = (
            prep_item is not None
            and (
                snapshot is not None
                or (
                    isinstance(src_sess_check, dict)
                    and src_sess_check.get("transcript_path") == prep_tpath
                    and src_sess_check.get("label") == prep_label
                    and cur_sig == prep_sig
                )
            )
            and (
                not require_complete_turns
                or (
                    prep_complete_verified
                    and cur_sig == prep_sig
                    and (
                        not isinstance(src_sess_check, dict)
                        or src_sess_check.get("status") not in ("running", "waiting_for_approval")
                    )
                )
            )
        )

        if can_reuse_prep and prep_item is not None:
            new_item = copy.deepcopy(prep_item)
            new_item["staged_at"] = now
            if (
                snapshot is None
                and isinstance(src_sess_check, dict)
                and prep_total_turns is not None
                and prep_fresh_fps is not None
            ):
                _update_session_turn_catchup(src_sess_check, prep_total_turns, prep_fresh_fps)
        else:
            # Rare race: source changed between pre-lock prep and StateLock; rebuild/verify cleanly
            if snapshot is not None:
                new_item = _validate_and_build_item_from_snapshot(
                    state,
                    snapshot,
                    source_key=source_key,
                    mode=mode,
                    turns=turns,
                    now=now,
                )
                if require_complete_turns:
                    src_s2, sel_t2, all_t2 = _load_source_selection_with_turns(
                        state, source_key, new_item["turns"]
                    )
                    _check_turns_complete(src_s2, sel_t2, len(all_t2))
                    if expected_source_turn_fp is not None and str(expected_source_turn_fp).strip():
                        want_fp = str(expected_source_turn_fp).strip()
                        if len(sel_t2) == 1 and getattr(sel_t2[0], "turn_fingerprint", None) != want_fp:
                            raise _StageRefusal(
                                {
                                    "ok": False,
                                    "error": "source_turn_changed",
                                    "message": f"Source turn {sel_t2[0].turn} changed concurrently",
                                }
                            )
            else:
                src_s2, sel_t2, all_t2 = _load_source_selection_with_turns(
                    state, source_key, turns
                )
                new_item, tot2, fps2 = _build_staged_item_from_loaded(
                    src_s2,
                    sel_t2,
                    all_t2,
                    source_key=source_key,
                    mode=mode,
                    neutral_prompt=neutral_prompt,
                    evidence_files=evidence_files,
                    item_id=item_id,
                    now=now,
                )
                _update_session_turn_catchup(src_s2, tot2, fps2)
                if expected_source_turn_fp is not None and str(expected_source_turn_fp).strip():
                    want_fp = str(expected_source_turn_fp).strip()
                    item_fps = new_item.get("source_turn_fps") or {}
                    if len(new_item["turns"]) == 1:
                        got_fp = item_fps.get(str(new_item["turns"][0]))
                        if got_fp != want_fp:
                            raise _StageRefusal(
                                {
                                    "ok": False,
                                    "error": "source_turn_changed",
                                    "message": (
                                        f"Source turn {new_item['turns'][0]} fingerprint changed "
                                        f"(expected {want_fp[:12]}, got {str(got_fp or '')[:12]})"
                                    ),
                                }
                            )
                if require_complete_turns:
                    _check_turns_complete(src_s2, sel_t2, len(all_t2))
        _stamp_item_provenance(
            new_item,
            caller_ident=caller_ident,
            source_key=source_key,
            dest_prov=dest_prov,
        )

        existing = state.get("batches", {}).get(resolved_target_key)
        has_active_staged = (
            isinstance(existing, dict)
            and existing.get("status") == "staged"
            and bool(existing.get("items"))
        )
        _validate_expected_dest(
            existing,
            has_active_staged,
            expected_dest_batch_id,
            expected_dest_revision,
            expected_dest_empty=expected_dest_empty,
        )

        replacing_existing = False
        if has_active_staged:
            existing_family = existing.get("mode_family", "normal")
            if new_family == "review" or existing_family == "review":
                if not replace:
                    raise _StageRefusal(
                        {
                            "ok": False,
                            "error": "review_batch_conflict",
                            "message": REVIEW_CONFLICT_MESSAGE,
                            "options": list(REVIEW_CONFLICT_OPTIONS),
                            "existing_batch_id": existing["batch_id"],
                            "existing_batch_revision": int(existing.get("revision", 1)),
                            "existing_batch": copy.deepcopy(existing),
                        }
                    )
                replacing_existing = True
                candidate_items = [new_item]
                reuse_batch = None
            else:
                _check_no_duplicate_items(existing["items"], [new_item])
                candidate_items = list(existing["items"]) + [new_item]
                reuse_batch = existing
        else:
            candidate_items = [new_item]
            reuse_batch = None

        exclude_bid = (
            existing.get("batch_id")
            if replacing_existing and isinstance(existing, dict)
            else None
        )
        in_flight = collect_in_flight_source_turns(
            state,
            resolved_target_key,
            source_key,
            exclude_batch_id=exclude_bid,
        )
        overlap = sorted(set(new_item["turns"]) & in_flight)
        if overlap:
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "turns_in_flight",
                    "conflicting_turns": overlap,
                    "message": f"Turn(s) {overlap} from {source_key} are already staged or in-flight for {resolved_target_key}",
                }
            )

        combined_text = render_batch(candidate_items)
        budget = measure_text(target["cli"], combined_text)
        if budget.over_budget:
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "over_budget",
                    "message": format_over_budget_message(budget),
                    "budget": budget.to_dict(),
                    "options": over_budget_options(),
                    "existing_batch": copy.deepcopy(existing)
                    if isinstance(existing, dict)
                    else None,
                }
            )

        if (
            not has_active_staged
            and isinstance(existing, dict)
            and existing.get("status") in ("verifying", "unconfirmed", "interrupted")
            and existing.get("items")
        ):
            if _is_batch_resolved(existing):
                _archive_resolved_batch_to_history(state, existing)
            else:
                state.setdefault("pending_receipts", {})[
                    existing["batch_id"]
                ] = existing

        if reuse_batch is not None:
            reuse_batch["items"] = candidate_items
            reuse_batch["mode_family"] = new_family
            reuse_batch["combined_budget"] = budget.to_dict()
            _stamp_batch_provenance(reuse_batch, caller_ident=caller_ident, dest_prov=dest_prov)
            reuse_batch["revision"] = int(reuse_batch.get("revision", 1)) + 1
            reuse_batch["updated_at"] = now
            batch = reuse_batch
        else:
            batch = {
                "batch_id": make_batch_id(),
                "target_key": resolved_target_key,
                "target_cli": target["cli"],
                "target_label": target["label"],
                "target_term_id": target["term_id"],
                "status": "staged",
                "mode_family": new_family,
                "revision": 1,
                "items": candidate_items,
                "combined_budget": budget.to_dict(),
                "created_at": now,
                "updated_at": now,
                "claimed_at": None,
                "verified_at": None,
            }
            _stamp_batch_provenance(batch, caller_ident=caller_ident, dest_prov=dest_prov)
            state.setdefault("batches", {})[resolved_target_key] = batch

        state.setdefault("last_source_by_target", {})[
            resolved_target_key
        ] = source_key
        return {
            "ok": True,
            "batch": copy.deepcopy(batch),
            "item": copy.deepcopy(new_item),
            "budget": budget.to_dict(),
        }

    try:
        return store.mutate(_op)
    except _StageRefusal as refusal:
        return refusal.payload


def unstage_item(
    store: StateStore,
    target_key: str,
    item_id: str | None = None,
    *,
    expected_batch_id: str | None = None,
    expected_revision: int | None = None,
) -> dict[str, Any]:
    """Remove a single item or clear the entire staged batch for target_key."""

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        batches = state.get("batches", {})
        resolved_key = target_key
        if is_term_target_key(target_key) and target_key not in batches:
            term = state.get("terminals", {}).get(parse_term_target_key(target_key))
            if isinstance(term, dict) and term.get("session_key") in batches:
                resolved_key = term["session_key"]

        batch = batches.get(resolved_key)
        if expected_batch_id is not None or expected_revision is not None:
            has_staged = (
                isinstance(batch, dict)
                and batch.get("status") == "staged"
                and bool(batch.get("items"))
            )
            _validate_expected_dest(
                batch, has_staged, expected_batch_id, expected_revision
            )
        if not isinstance(batch, dict):
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "batch_not_found",
                    "message": f"No active batch for {target_key}",
                }
            )
        if batch.get("status") != "staged":
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "batch_not_staged",
                    "message": f"Batch {batch.get('batch_id')} for {resolved_key} is {batch.get('status')!r}, not 'staged'",
                }
            )

        if item_id is None:
            removed = batches.pop(resolved_key)
            return {
                "ok": True,
                "removed_all": True,
                "target_key": resolved_key,
                "removed_batch_id": removed.get("batch_id"),
                "batch": None,
            }

        remaining = [it for it in batch.get("items", []) if it.get("item_id") != item_id]
        if len(remaining) == len(batch.get("items", [])):
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "item_not_found",
                    "message": f"Item {item_id} not found in batch for {resolved_key}",
                }
            )

        if not remaining:
            batches.pop(resolved_key, None)
            return {
                "ok": True,
                "removed_all": True,
                "removed_item_id": item_id,
                "target_key": resolved_key,
                "batch": None,
            }

        now = utc_now_iso()
        batch["items"] = remaining
        batch["mode_family"] = (
            "review"
            if any(it.get("mode") == "independent_review" for it in remaining)
            else "normal"
        )
        batch["status"] = _derive_batch_status(remaining)
        budget = measure_text(batch["target_cli"], render_batch(remaining))
        batch["combined_budget"] = budget.to_dict()
        batch["revision"] = int(batch.get("revision", 1)) + 1
        batch["updated_at"] = now
        return {
            "ok": True,
            "removed_all": False,
            "removed_item_id": item_id,
            "target_key": resolved_key,
            "batch": copy.deepcopy(batch),
            "budget": budget.to_dict(),
        }

    try:
        return store.mutate(_op)
    except _StageRefusal as refusal:
        return refusal.payload


def edit_staged_item(
    store: StateStore,
    *,
    expected_batch_id: str,
    item_id: str,
    old_target_key: str,
    new_target_key: str | None = None,
    source_key: str,
    mode: str,
    turns: Sequence[int],
    neutral_prompt: str = "",
    evidence_files: Sequence[dict[str, Any]] | None = None,
    replace: bool = False,
    snapshot: dict[str, Any] | None = None,
    expected_dest_batch_id: str | None = None,
    expected_dest_revision: int | None = None,
    expected_dest_empty: bool = False,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[[str, str, str, str, str], dict[str, Any] | None] | None = None,
    requested_by: str | None = None,
) -> dict[str, Any]:
    """Atomically edit or move one staged item after full conflict/budget validation."""
    validate_mode(mode)
    new_family = mode_family_for(mode)

    dest_raw_check, auth_digest, op_digest = build_batch_edit_digests(
        expected_batch_id=expected_batch_id,
        item_id=item_id,
        old_target_key=old_target_key,
        new_target_key=new_target_key,
        source_key=source_key,
        mode=mode,
        turns=turns,
        neutral_prompt=neutral_prompt,
        replace=replace,
        expected_dest_batch_id=expected_dest_batch_id,
        expected_dest_revision=expected_dest_revision,
        expected_dest_empty=expected_dest_empty,
        snapshot=snapshot,
        evidence_files=evidence_files,
    )
    caller_ident, dest_prov, policy_err = _enforce_staging_policy(
        store,
        target_key=dest_raw_check,
        auth_action="batch_edit_item",
        auth_target=dest_raw_check,
        auth_digest=auth_digest,
        operation_digest=op_digest,
        config_dir=config_dir,
        env=env,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        requested_by=requested_by,
    )
    if policy_err is not None or caller_ident is None or dest_prov is None:
        return policy_err or {"ok": False, "error": "policy_denied"}

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        batches = state.setdefault("batches", {})
        old_batch = batches.get(old_target_key)
        if (
            not isinstance(old_batch, dict)
            or old_batch.get("batch_id") != expected_batch_id
            or old_batch.get("status") != "staged"
        ):
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "batch_changed",
                    "message": f"Expected staged batch {expected_batch_id} at {old_target_key} is no longer staged",
                }
            )
        old_items = old_batch.get("items", [])
        item_idx = next(
            (
                idx
                for idx, it in enumerate(old_items)
                if isinstance(it, dict) and it.get("item_id") == item_id
            ),
            None,
        )
        if item_idx is None:
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "batch_changed",
                    "message": f"Item {item_id} is no longer in batch {expected_batch_id}",
                }
            )

        dest_raw = new_target_key if new_target_key is not None else old_target_key
        dest_target = _resolve_target_info(state, dest_raw)
        resolved_dest_key = dest_target["target_key"]
        is_move = resolved_dest_key != old_target_key

        now = utc_now_iso()
        new_item = _build_staged_item(
            state,
            source_key=source_key,
            mode=mode,
            turns=turns,
            neutral_prompt=neutral_prompt,
            evidence_files=evidence_files,
            item_id=item_id,
            snapshot=snapshot,
            now=now,
        )
        _stamp_item_provenance(
            new_item,
            caller_ident=caller_ident,
            source_key=source_key,
            dest_prov=dest_prov,
        )

        dest_batch = batches.get(resolved_dest_key)
        dest_has_staged = (
            isinstance(dest_batch, dict)
            and dest_batch.get("status") == "staged"
            and bool(dest_batch.get("items"))
        )
        if not is_move:
            _validate_expected_dest(
                old_batch, True, expected_dest_batch_id, expected_dest_revision
            )
        else:
            _validate_expected_dest(
                dest_batch,
                dest_has_staged,
                expected_dest_batch_id,
                expected_dest_revision,
                expected_dest_empty=expected_dest_empty,
            )
        replacing_dest_review = False

        if not is_move:
            other_items = [
                copy.deepcopy(it)
                for idx, it in enumerate(old_items)
                if idx != item_idx
            ]
            if other_items:
                other_family = (
                    "review"
                    if any(
                        isinstance(it, dict) and it.get("mode") == "independent_review"
                        for it in other_items
                    )
                    else "normal"
                )
                if new_family == "review" or other_family == "review":
                    if not replace:
                        raise _StageRefusal(
                            {
                                "ok": False,
                                "error": "review_batch_conflict",
                                "message": REVIEW_CONFLICT_MESSAGE,
                                "options": list(REVIEW_CONFLICT_OPTIONS),
                                "existing_batch_id": old_batch["batch_id"],
                                "existing_batch_revision": int(old_batch.get("revision", 1)),
                                "existing_batch": copy.deepcopy(old_batch),
                            }
                        )
                    replacing_dest_review = True
                    dest_candidate_items = [new_item]
                else:
                    _check_no_duplicate_items(other_items, [new_item])
                    dest_candidate_items = copy.deepcopy(list(old_items))
                    dest_candidate_items[item_idx] = new_item
            else:
                dest_candidate_items = [new_item]
            reuse_dest = old_batch if not replacing_dest_review else None
        else:
            if dest_has_staged:
                dest_family = dest_batch.get("mode_family", "normal")
                if new_family == "review" or dest_family == "review":
                    if not replace:
                        raise _StageRefusal(
                            {
                                "ok": False,
                                "error": "review_batch_conflict",
                                "message": REVIEW_CONFLICT_MESSAGE,
                                "options": list(REVIEW_CONFLICT_OPTIONS),
                                "existing_batch_id": dest_batch["batch_id"],
                                "existing_batch_revision": int(dest_batch.get("revision", 1)),
                                "existing_batch": copy.deepcopy(dest_batch),
                            }
                        )
                    replacing_dest_review = True
                    dest_candidate_items = [new_item]
                    reuse_dest = None
                else:
                    _check_no_duplicate_items(dest_batch["items"], [new_item])
                    dest_candidate_items = copy.deepcopy(list(dest_batch["items"])) + [
                        new_item
                    ]
                    reuse_dest = dest_batch
            else:
                dest_candidate_items = [new_item]
                reuse_dest = None

        exclude_iid = item_id if not is_move else None
        exclude_bid = (
            dest_batch.get("batch_id")
            if is_move and replacing_dest_review and isinstance(dest_batch, dict)
            else (
                old_batch.get("batch_id")
                if (not is_move and replacing_dest_review)
                else None
            )
        )
        in_flight = collect_in_flight_source_turns(
            state,
            resolved_dest_key,
            source_key,
            exclude_item_id=exclude_iid,
            exclude_batch_id=exclude_bid,
        )
        overlap = sorted(set(new_item["turns"]) & in_flight)
        if overlap:
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "turns_in_flight",
                    "conflicting_turns": overlap,
                    "message": f"Turn(s) {overlap} from {source_key} are already staged or in-flight for {resolved_dest_key}",
                }
            )

        budget = measure_text(dest_target["cli"], render_batch(dest_candidate_items))
        if budget.over_budget:
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "over_budget",
                    "message": format_over_budget_message(budget),
                    "budget": budget.to_dict(),
                    "options": over_budget_options(),
                    "existing_batch": copy.deepcopy(dest_batch)
                    if is_move and isinstance(dest_batch, dict)
                    else copy.deepcopy(old_batch),
                }
            )

        # All checks passed: commit mutation atomically
        if not is_move:
            if reuse_dest is not None:
                reuse_dest["items"] = dest_candidate_items
                reuse_dest["mode_family"] = (
                    "review"
                    if any(
                        isinstance(it, dict) and it.get("mode") == "independent_review"
                        for it in dest_candidate_items
                    )
                    else "normal"
                )
                reuse_dest["combined_budget"] = budget.to_dict()
                _stamp_batch_provenance(reuse_dest, caller_ident=caller_ident, dest_prov=dest_prov)
                reuse_dest["revision"] = int(reuse_dest.get("revision", 1)) + 1
                reuse_dest["updated_at"] = now
                final_batch = reuse_dest
            else:
                final_batch = {
                    "batch_id": make_batch_id(),
                    "target_key": resolved_dest_key,
                    "target_cli": dest_target["cli"],
                    "target_label": dest_target["label"],
                    "target_term_id": dest_target["term_id"],
                    "status": "staged",
                    "mode_family": new_family,
                    "revision": 1,
                    "items": dest_candidate_items,
                    "combined_budget": budget.to_dict(),
                    "created_at": now,
                    "updated_at": now,
                    "claimed_at": None,
                    "verified_at": None,
                }
                _stamp_batch_provenance(final_batch, caller_ident=caller_ident, dest_prov=dest_prov)
                batches[resolved_dest_key] = final_batch
        else:
            if (
                not dest_has_staged
                and isinstance(dest_batch, dict)
                and dest_batch.get("status")
                in ("verifying", "unconfirmed", "interrupted")
                and dest_batch.get("items")
            ):
                if _is_batch_resolved(dest_batch):
                    _archive_resolved_batch_to_history(state, dest_batch)
                else:
                    state.setdefault("pending_receipts", {})[
                        dest_batch["batch_id"]
                    ] = dest_batch

            old_remaining = [
                copy.deepcopy(it) for idx, it in enumerate(old_items) if idx != item_idx
            ]
            if not old_remaining:
                batches.pop(old_target_key, None)
            else:
                old_batch["items"] = old_remaining
                old_batch["mode_family"] = (
                    "review"
                    if any(
                        isinstance(it, dict) and it.get("mode") == "independent_review"
                        for it in old_remaining
                    )
                    else "normal"
                )
                old_batch["combined_budget"] = measure_text(
                    old_batch["target_cli"], render_batch(old_remaining)
                ).to_dict()
                old_batch["revision"] = int(old_batch.get("revision", 1)) + 1
                old_batch["updated_at"] = now

            if reuse_dest is not None:
                reuse_dest["items"] = dest_candidate_items
                reuse_dest["mode_family"] = new_family
                reuse_dest["combined_budget"] = budget.to_dict()
                _stamp_batch_provenance(reuse_dest, caller_ident=caller_ident, dest_prov=dest_prov)
                reuse_dest["revision"] = int(reuse_dest.get("revision", 1)) + 1
                reuse_dest["updated_at"] = now
                final_batch = reuse_dest
            else:
                final_batch = {
                    "batch_id": make_batch_id(),
                    "target_key": resolved_dest_key,
                    "target_cli": dest_target["cli"],
                    "target_label": dest_target["label"],
                    "target_term_id": dest_target["term_id"],
                    "status": "staged",
                    "mode_family": new_family,
                    "revision": 1,
                    "items": dest_candidate_items,
                    "combined_budget": budget.to_dict(),
                    "created_at": now,
                    "updated_at": now,
                    "claimed_at": None,
                    "verified_at": None,
                }
                _stamp_batch_provenance(final_batch, caller_ident=caller_ident, dest_prov=dest_prov)
                batches[resolved_dest_key] = final_batch

        state.setdefault("last_source_by_target", {})[resolved_dest_key] = source_key
        return {
            "ok": True,
            "old_target_key": old_target_key,
            "target_key": resolved_dest_key,
            "batch": copy.deepcopy(final_batch),
            "item": copy.deepcopy(new_item),
            "budget": budget.to_dict(),
        }

    try:
        return store.mutate(_op)
    except _StageRefusal as refusal:
        return refusal.payload


def retarget_batch(
    store: StateStore,
    old_target_key: str,
    new_target_key: str,
    replace: bool = False,
    *,
    expected_dest_batch_id: str | None = None,
    expected_dest_revision: int | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[[str, str, str, str, str], dict[str, Any] | None] | None = None,
    requested_by: str | None = None,
) -> dict[str, Any]:
    """Move a staged batch from old_target_key to new_target_key with conflict & budget checks."""
    auth_digest = compute_content_digest(f"{old_target_key}->{new_target_key}|{'true' if replace else 'false'}")
    op_digest = compute_operation_digest(
        action="batch_retarget",
        destination=new_target_key,
        resources={
            "old_target_key": old_target_key,
            "new_target_key": new_target_key,
            "replace": bool(replace),
            "expected_dest_batch_id": expected_dest_batch_id,
            "expected_dest_revision": expected_dest_revision,
        },
    )
    caller_ident, dest_prov, policy_err = _enforce_staging_policy(
        store,
        target_key=new_target_key,
        auth_action="batch_retarget",
        auth_target=new_target_key,
        auth_digest=auth_digest,
        operation_digest=op_digest,
        config_dir=config_dir,
        env=env,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        requested_by=requested_by,
    )
    if policy_err is not None or caller_ident is None or dest_prov is None:
        return policy_err or {"ok": False, "error": "policy_denied"}

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        batches = state.get("batches", {})
        old_batch = batches.get(old_target_key)
        if (
            not isinstance(old_batch, dict)
            or old_batch.get("status") != "staged"
            or not old_batch.get("items")
        ):
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "batch_not_found",
                    "message": f"No staged batch to retarget at {old_target_key}",
                }
            )

        target = _resolve_target_info(state, new_target_key)
        resolved_new_key = target["target_key"]
        if resolved_new_key == old_target_key:
            _validate_expected_dest(
                old_batch, True, expected_dest_batch_id, expected_dest_revision
            )
            return {
                "ok": True,
                "target_key": resolved_new_key,
                "batch": copy.deepcopy(old_batch),
                "budget": copy.deepcopy(old_batch.get("combined_budget")),
            }

        dest_batch = batches.get(resolved_new_key)
        dest_has_staged = (
            isinstance(dest_batch, dict)
            and dest_batch.get("status") == "staged"
            and bool(dest_batch.get("items"))
        )
        _validate_expected_dest(
            dest_batch,
            dest_has_staged,
            expected_dest_batch_id,
            expected_dest_revision,
        )
        old_family = old_batch.get("mode_family", "normal")
        replacing_dest_review = False

        # Verify every existing item's original author is also permitted on the new destination
        tasks_map = state.get("tasks", {}) if isinstance(state.get("tasks"), Mapping) else {}
        new_cli = dest_prov["target_cli"]
        new_entry = dest_prov["target_entry"]
        for orig_item in old_batch.get("items", []):
            if not isinstance(orig_item, dict):
                continue
            item_caller_raw = orig_item.get("staged_by_caller") or old_batch.get("staged_by_caller")
            item_caller = (
                item_caller_raw.strip().lower()
                if isinstance(item_caller_raw, str) and item_caller_raw.strip()
                else ""
            )
            if not item_caller or item_caller == "unknown":
                raise _StageRefusal(
                    {
                        "ok": False,
                        "error": "policy_denied",
                        "effect": "deny",
                        "message": "retarget refused: item lacks verified caller provenance",
                    }
                )
            item_ctid_raw = orig_item.get("staged_by_caller_task_id")
            item_ctid = (
                item_ctid_raw.strip()
                if isinstance(item_ctid_raw, str) and item_ctid_raw.strip()
                else None
            )
            item_role = None
            if item_ctid and isinstance(tasks_map.get(item_ctid), Mapping):
                raw_r = tasks_map[item_ctid].get("role")
                item_role = str(raw_r).strip().lower() if raw_r else None
            item_dec = evaluate_policy(
                item_caller,
                new_cli,
                "stage_into_interactive",
                config_dir=config_dir,
                state=state,
                caller_task_id=item_ctid,
                caller_role=item_role,
                target_session_key=resolved_new_key,
                target_entry=new_entry,
            )
            if not item_dec.config_valid or item_dec.effect != "allow":
                raise _StageRefusal(
                    {
                        "ok": False,
                        "error": "policy_note_only" if item_dec.effect == "note_only" else "policy_denied",
                        "effect": item_dec.effect,
                        "decision": item_dec.to_dict(),
                        "message": (
                            f"retarget denied: item authored by {item_caller!r} is not allowed on "
                            f"{resolved_new_key} ({item_dec.effect}: {item_dec.reason})"
                        ),
                    }
                )

        # Update destination provenance on moved items while preserving each item's original caller
        moved_items = copy.deepcopy(old_batch["items"])
        for mv_it in moved_items:
            if isinstance(mv_it, dict):
                _stamp_item_provenance(
                    mv_it,
                    caller_ident=None,
                    source_key=mv_it.get("source_key"),
                    dest_prov=dest_prov,
                    preserve_existing_caller=True,
                )

        if dest_has_staged:
            dest_family = dest_batch.get("mode_family", "normal")
            if old_family == "review" or dest_family == "review":
                if not replace:
                    raise _StageRefusal(
                        {
                            "ok": False,
                            "error": "review_batch_conflict",
                            "message": REVIEW_CONFLICT_MESSAGE,
                            "options": list(REVIEW_CONFLICT_OPTIONS),
                            "existing_batch_id": dest_batch["batch_id"],
                            "existing_batch_revision": int(dest_batch.get("revision", 1)),
                            "existing_batch": copy.deepcopy(dest_batch),
                        }
                    )
                replacing_dest_review = True
                candidate_items = moved_items
                reuse_dest = None
            else:
                _check_no_duplicate_items(dest_batch["items"], moved_items)
                candidate_items = copy.deepcopy(dest_batch["items"]) + moved_items
                reuse_dest = dest_batch
        else:
            candidate_items = moved_items
            reuse_dest = None

        exclude_bid = (
            dest_batch.get("batch_id")
            if replacing_dest_review and isinstance(dest_batch, dict)
            else None
        )
        for it in old_batch.get("items", []):
            if not isinstance(it, dict):
                continue
            src_key = it.get("source_key")
            it_turns = set(int(t) for t in it.get("turns", []))
            if not src_key or not it_turns:
                continue
            in_flight = collect_in_flight_source_turns(
                state,
                resolved_new_key,
                src_key,
                exclude_batch_id=exclude_bid,
            )
            overlap = sorted(it_turns & in_flight)
            if overlap:
                raise _StageRefusal(
                    {
                        "ok": False,
                        "error": "turns_in_flight",
                        "conflicting_turns": overlap,
                        "message": f"Turn(s) {overlap} from {src_key} are already staged or in-flight for {resolved_new_key}",
                    }
                )

        budget = measure_text(target["cli"], render_batch(candidate_items))
        if budget.over_budget:
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "over_budget",
                    "message": format_over_budget_message(budget),
                    "budget": budget.to_dict(),
                    "options": over_budget_options(),
                    "existing_batch": copy.deepcopy(dest_batch)
                    if isinstance(dest_batch, dict)
                    else None,
                }
            )

        if (
            not dest_has_staged
            and isinstance(dest_batch, dict)
            and dest_batch.get("status")
            in ("verifying", "unconfirmed", "interrupted")
            and dest_batch.get("items")
        ):
            if _is_batch_resolved(dest_batch):
                _archive_resolved_batch_to_history(state, dest_batch)
            else:
                state.setdefault("pending_receipts", {})[
                    dest_batch["batch_id"]
                ] = dest_batch

        now = utc_now_iso()
        batches.pop(old_target_key, None)
        if reuse_dest is not None:
            reuse_dest["items"] = candidate_items
            reuse_dest["mode_family"] = old_family
            reuse_dest["combined_budget"] = budget.to_dict()
            _stamp_batch_provenance(reuse_dest, caller_ident=caller_ident, dest_prov=dest_prov)
            reuse_dest["revision"] = int(reuse_dest.get("revision", 1)) + 1
            reuse_dest["updated_at"] = now
            final_batch = reuse_dest
        else:
            final_batch = copy.deepcopy(old_batch)
            final_batch["target_key"] = resolved_new_key
            final_batch["target_cli"] = target["cli"]
            final_batch["target_label"] = target["label"]
            final_batch["target_term_id"] = target["term_id"]
            final_batch["items"] = candidate_items
            final_batch["combined_budget"] = budget.to_dict()
            _stamp_batch_provenance(final_batch, caller_ident=caller_ident, dest_prov=dest_prov)
            final_batch["revision"] = int(old_batch.get("revision", 1)) + 1
            final_batch["updated_at"] = now
            batches[resolved_new_key] = final_batch

        if candidate_items:
            state.setdefault("last_source_by_target", {})[resolved_new_key] = (
                candidate_items[-1]["source_key"]
            )
        return {
            "ok": True,
            "old_target_key": old_target_key,
            "target_key": resolved_new_key,
            "batch": copy.deepcopy(final_batch),
            "budget": budget.to_dict(),
        }

    try:
        return store.mutate(_op)
    except _StageRefusal as refusal:
        return refusal.payload


def reconfirm_batch(
    store: StateStore,
    target_key: str,
    *,
    expected_batch_id: str | None = None,
    expected_revision: int | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    requested_by: str | None = None,
) -> dict[str, Any]:
    """Human reconfirmation for a staged batch blocked at claim or lacking provenance."""
    env_map = os.environ if env is None else env
    auth_digest = compute_content_digest(
        f"reconfirm|{target_key}|{expected_batch_id or ''}|{expected_revision if expected_revision is not None else ''}"
    )
    op_digest = compute_operation_digest(
        action="batch_reconfirm",
        destination=target_key,
        resources={
            "target_key": target_key,
            "expected_batch_id": expected_batch_id,
            "expected_revision": expected_revision,
        },
    )
    caller_ident, dest_prov, policy_err = _enforce_staging_policy(
        store,
        target_key=target_key,
        auth_action="batch_reconfirm",
        auth_target=target_key,
        auth_digest=auth_digest,
        operation_digest=op_digest,
        config_dir=config_dir,
        env=env_map,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        requested_by=requested_by,
    )
    if policy_err is not None or caller_ident is None or dest_prov is None:
        return policy_err or {"ok": False, "error": "policy_denied"}
    if caller_ident.caller != "human":
        return {
            "ok": False,
            "error": "human_reconfirm_required",
            "message": f"Only a verified human can reconfirm a blocked batch (caller={caller_ident.caller!r})",
        }

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        batches = state.get("batches", {})
        batch = batches.get(target_key)
        if (
            not isinstance(batch, dict)
            or batch.get("status") != "staged"
            or not batch.get("items")
        ):
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "batch_not_found",
                    "message": f"No staged batch found at {target_key}",
                }
            )
        _validate_expected_dest(batch, True, expected_batch_id, expected_revision)
        target_info = _resolve_target_info(state, target_key)
        # If the batch was blocked due to an observed home shift and no explicit env override was
        # passed to reconfirm, allow re-stamping against the verified observed home or current env.
        reconf_env = env_map
        obs_home = batch.get("last_observed_home")
        if (
            isinstance(obs_home, str)
            and obs_home.strip()
            and not any(
                k.upper() in ("CODEX_HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_HOME", "AGY_HOME")
                for k in env_map
            )
        ):
            t_sess = (state.get("sessions") or {}).get(target_key)
            if isinstance(t_sess, dict):
                t_sess["cli_home"] = obs_home.strip()
        live_prov = _resolve_destination_provenance(
            state,
            target_info,
            config_dir=config_dir,
            env=reconf_env,
        )
        now = utc_now_iso()
        for it in batch.get("items", []):
            if isinstance(it, dict):
                _stamp_item_provenance(
                    it,
                    caller_ident=caller_ident,
                    source_key=it.get("source_key"),
                    dest_prov=live_prov,
                )
        _stamp_batch_provenance(batch, caller_ident=caller_ident, dest_prov=live_prov)
        batch["reconfirmed_at"] = now
        batch["revision"] = int(batch.get("revision", 1)) + 1
        batch["updated_at"] = now
        return {
            "ok": True,
            "target_key": target_key,
            "batch": copy.deepcopy(batch),
        }

    try:
        return store.mutate(_op)
    except _StageRefusal as refusal:
        return refusal.payload


def validate_claimable_batch(
    batch: Any,
    *,
    expected_target_key: str,
    expected_cli: str,
    bound_term_id: str | None = None,
) -> tuple[bool, str]:
    """Validate nested batch metadata, unique items/markers, and final budget before claiming."""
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
    rendered = render_batch(items)
    if not rendered.strip():
        return False, ""
    budget = measure_text(expected_cli, rendered)
    if budget.over_budget:
        return False, ""
    return True, rendered


def claim_batch(
    store: StateStore,
    target_key: str,
    *,
    claimed_turn_id: str | None = None,
) -> dict[str, Any]:
    """Transition a target's staged batch to 'verifying' upon hook submission."""

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        batch = state.get("batches", {}).get(target_key)
        if not isinstance(batch, dict) or batch.get("status") != "staged":
            return {"ok": False, "error": "no_staged_batch", "batch": None}
        sess = state.get("sessions", {}).get(target_key)
        target_cli = sess["cli"] if isinstance(sess, dict) else batch.get("target_cli")
        bound_tid = sess.get("term_id") if isinstance(sess, dict) else None
        valid, rendered = validate_claimable_batch(
            batch,
            expected_target_key=target_key,
            expected_cli=str(target_cli or ""),
            bound_term_id=bound_tid,
        )
        if not valid:
            return {"ok": False, "error": "invalid_or_over_budget_batch", "batch": None}

        now = utc_now_iso()
        pre_turns = int(sess.get("turn_count") or 0) if isinstance(sess, dict) else 0
        pre_lines = 0
        if isinstance(sess, dict) and sess.get("transcript_path"):
            pre_turns, pre_lines, _ = inspect_pre_submit_transcript(
                str(target_cli), sess["transcript_path"]
            )
        new_seq = 1
        new_submit_seq = 1
        if isinstance(sess, dict):
            new_seq = int(sess.get("claim_seq") or 0) + 1
            sess["claim_seq"] = new_seq
            new_submit_seq = int(sess.get("submit_seq") or 0) + 1
            sess["submit_seq"] = new_submit_seq
            sess["status_seq"] = int(sess.get("status_seq") or 0) + 1
            sess["active_turn_id"] = claimed_turn_id
            recents = sess.get("recent_submits")
            if not isinstance(recents, list):
                recents = []
                sess["recent_submits"] = recents
            recents.append(
                {
                    "submit_seq": new_submit_seq,
                    "prompt_digest": None,
                    "turn_id": claimed_turn_id,
                    "has_claim": True,
                    "completed": False,
                }
            )
            if len(recents) > 16:
                del recents[:-16]

        batch["status"] = "verifying"
        batch["claimed_at"] = now
        batch["updated_at"] = now
        batch["claim_seq"] = new_seq
        batch["claimed_submit_seq"] = new_submit_seq
        batch["pre_submit_turn_count"] = pre_turns
        batch["pre_submit_transcript_lines"] = pre_lines
        batch["claimed_turn_id"] = claimed_turn_id
        for item in batch.get("items", []):
            if item.get("item_status") == "staged":
                item["item_status"] = "verifying"
                item["receipt_text"] = format_receipt_text("verifying")
        return {
            "ok": True,
            "batch": copy.deepcopy(batch),
            "rendered_text": rendered,
        }

    return store.mutate(_op)


def apply_marker_matches_to_batch(
    state: dict[str, Any],
    batch: dict[str, Any],
    matches: dict[str, MarkerMatch],
    *,
    mark_missing_unconfirmed: bool,
    now: str,
    interrupted: bool = False,
    only_verifying: bool = False,
    restrict_item_ids: AbstractSet[str] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Commit pre-computed transcript marker matches to one batch inside state."""
    matched_items: list[dict[str, Any]] = []
    missing_items: list[dict[str, Any]] = []
    target_key = batch["target_key"]
    target_label = batch.get("target_label") or target_key
    target_cli = batch.get("target_cli") or ""

    for item in batch.get("items", []):
        if not isinstance(item, dict):
            continue
        cur_status = item.get("item_status")
        if cur_status in ("attached", "interrupted"):
            matched_items.append(copy.deepcopy(item))
            continue
        if cur_status == "staged":
            # Never confirm an unclaimed staged item
            missing_items.append(copy.deepcopy(item))
            continue
        if only_verifying and cur_status != "verifying":
            continue
        if cur_status not in ("verifying", "unconfirmed"):
            continue
        if restrict_item_ids is not None and item.get("item_id") not in restrict_item_ids:
            continue

        marker = item.get("marker", "")
        match = matches.get(marker)
        if match and match.found and match.turn_number is not None:
            new_status = "interrupted" if interrupted else "attached"
            item["item_status"] = new_status
            item["attached_turn"] = match.turn_number
            item["attached_turn_id"] = match.turn_id
            item["attached_line"] = match.line_number
            item["verified_at"] = now
            item["receipt_text"] = format_receipt_text(
                new_status, attached_turn=match.turn_number
            )

            handoff_tid = item.get("handoff_task_id")
            if not (isinstance(handoff_tid, str) and handoff_tid.strip()):
                record_delivery(
                    state,
                    item["source_key"],
                    target_key,
                    item["turns"],
                    item["mode"],
                    match.turn_number,
                    batch["batch_id"],
                    item["item_id"],
                    now,
                    turn_fingerprints=item.get("source_turn_fps"),
                )
            hist_rec: dict[str, Any] = {
                "history_id": make_history_id(),
                "timestamp": now,
                "batch_id": batch["batch_id"],
                "item_id": item["item_id"],
                "source_key": item["source_key"],
                "source_label": item.get("source_label") or item["source_key"],
                "source_cli": item.get("source_cli"),
                "target_key": target_key,
                "target_label": target_label,
                "target_cli": target_cli,
                "mode": item["mode"],
                "turns": list(item["turns"]),
                "attached_turn": match.turn_number,
            }
            if interrupted:
                hist_rec["interrupted"] = True
            state.setdefault("history", []).append(hist_rec)
            matched_items.append(copy.deepcopy(item))
        else:
            if mark_missing_unconfirmed and cur_status in (
                "verifying",
                "unconfirmed",
            ):
                item["item_status"] = "unconfirmed"
                item["receipt_text"] = format_receipt_text("unconfirmed")
            missing_items.append(copy.deepcopy(item))

    batch["status"] = _derive_batch_status(batch.get("items", []))
    batch["updated_at"] = now
    if batch["status"] == "attached":
        batch["verified_at"] = now
    return matched_items, missing_items


def _build_batch_verify_spec(
    batch: dict[str, Any], *, only_verifying: bool
) -> dict[str, Any] | None:
    markers = [
        it["marker"]
        for it in batch.get("items", [])
        if isinstance(it, dict)
        and it.get("marker")
        and (
            it.get("item_status") == "verifying"
            if only_verifying
            else it.get("item_status") in ("verifying", "unconfirmed")
        )
    ]
    if not markers:
        return None
    return {
        "id": batch["batch_id"],
        "markers": markers,
        "expected_turn_id": batch.get("claimed_turn_id"),
        "min_line_number": int(batch.get("pre_submit_transcript_lines") or 0),
        "min_turn_number": int(batch.get("pre_submit_turn_count") or 0),
    }


def _is_batch_resolved(batch: dict[str, Any]) -> bool:
    items = batch.get("items")
    if not isinstance(items, list) or not items:
        return False
    return all(
        isinstance(it, dict) and it.get("item_status") in ("attached", "interrupted")
        for it in items
    )


def _archive_resolved_batch_to_history(
    state: dict[str, Any], batch: dict[str, Any], *, now: str | None = None
) -> None:
    bid = batch.get("batch_id")
    items = batch.get("items", [])
    if not any(
        isinstance(it, dict) and it.get("item_status") == "interrupted" for it in items
    ):
        return
    existing_hist = {
        (h.get("batch_id"), h.get("item_id"))
        for h in state.get("history", [])
        if isinstance(h, dict)
    }
    ts = batch.get("updated_at") or now or utc_now_iso()
    for it in items:
        if not isinstance(it, dict) or it.get("item_status") != "interrupted":
            continue
        iid = it.get("item_id") or ""
        if (bid, iid) in existing_hist:
            continue
        state.setdefault("history", []).append(
            {
                "history_id": make_history_id(),
                "timestamp": ts,
                "batch_id": bid or "",
                "item_id": iid,
                "source_key": it.get("source_key") or "",
                "source_label": it.get("source_label") or it.get("source_key") or "",
                "source_cli": it.get("source_cli"),
                "target_key": batch.get("target_key") or "",
                "target_label": batch.get("target_label")
                or batch.get("target_key")
                or "",
                "target_cli": batch.get("target_cli"),
                "mode": it.get("mode") or "full_qa",
                "turns": list(it.get("turns") or []),
                "attached_turn": it.get("attached_turn"),
                "interrupted": True,
                "archived": True,
            }
        )
        existing_hist.add((bid, iid))


def _prune_attached_pending(state: dict[str, Any], target_key: str | None = None) -> int:
    pending = state.get("pending_receipts", {})
    to_remove = [
        bid
        for bid, pb in pending.items()
        if isinstance(pb, dict)
        and (
            pb.get("status") == "attached"
            or _is_batch_resolved(pb)
        )
        and (target_key is None or pb.get("target_key") == target_key)
    ]
    for bid in to_remove:
        pb = pending.pop(bid, None)
        if isinstance(pb, dict):
            _archive_resolved_batch_to_history(state, pb)
    return len(to_remove)


def _snapshot_eligible_batch_items(
    batch: Any, *, only_verifying: bool
) -> tuple[int, frozenset[str]] | None:
    if not isinstance(batch, dict):
        return None
    if batch.get("status") not in ("verifying", "unconfirmed", "interrupted"):
        return None
    allowed_statuses = ("verifying",) if only_verifying else ("verifying", "unconfirmed")
    item_ids = frozenset(
        str(it["item_id"])
        for it in batch.get("items", [])
        if isinstance(it, dict)
        and it.get("item_id")
        and it.get("item_status") in allowed_statuses
    )
    if not item_ids:
        return None
    return int(batch.get("claim_seq") or 0), item_ids


def verify_batch_in_state(
    state: dict[str, Any],
    target_key: str,
    *,
    mark_missing_unconfirmed: bool = False,
    interrupted: bool = False,
    only_verifying: bool = False,
    now: str | None = None,
    precomputed_matches_by_bid: dict[str, dict[str, MarkerMatch]] | None = None,
    precomputed_transcript_path: str | None = None,
    restrict_batch_ids: set[str] | None = None,
    eligible_snapshot: Mapping[str, tuple[int, frozenset[str]]] | None = None,
    abort_on_tpath_mismatch: bool = False,
) -> dict[str, Any]:
    """Verify a target's batches inside an active state transaction in one transcript pass."""
    session = state.get("sessions", {}).get(target_key)
    if not isinstance(session, dict):
        return {
            "ok": False,
            "error": "target_not_found",
            "message": f"Target session not found: {target_key}",
        }
    transcript_path = session.get("transcript_path")
    if not transcript_path:
        return {
            "ok": False,
            "error": "missing_transcript",
            "message": f"Target session {target_key} has no transcript_path",
        }
    target_cli = session["cli"]

    if (
        abort_on_tpath_mismatch
        and precomputed_transcript_path is not None
        and transcript_path != precomputed_transcript_path
    ):
        raise _NeedRescan()

    _prune_attached_pending(state, target_key)

    batch = state.get("batches", {}).get(target_key)
    has_unverified_staged = False
    if (
        restrict_batch_ids is not None
        and isinstance(batch, dict)
        and batch.get("batch_id") not in restrict_batch_ids
    ):
        if batch.get("status") == "staged" and not only_verifying:
            has_unverified_staged = True
        elif batch.get("status") == "verifying":
            has_unverified_staged = True
        batch = None
    if isinstance(batch, dict) and eligible_snapshot is not None:
        bid = str(batch.get("batch_id") or "")
        snap_entry = eligible_snapshot.get(bid)
        if snap_entry is None or int(batch.get("claim_seq") or 0) != snap_entry[0]:
            if batch.get("status") in ("staged", "verifying"):
                has_unverified_staged = True
            batch = None
    if only_verifying and isinstance(batch, dict):
        if not any(
            isinstance(it, dict) and it.get("item_status") == "verifying"
            for it in batch.get("items", [])
        ):
            batch = None

    pending: list[dict[str, Any]] = []
    for b in state.get("pending_receipts", {}).values():
        if (
            not isinstance(b, dict)
            or b.get("target_key") != target_key
            or _is_batch_resolved(b)
        ):
            continue
        bid = str(b.get("batch_id") or "")
        if restrict_batch_ids is not None and bid not in restrict_batch_ids:
            continue
        if eligible_snapshot is not None:
            snap_entry = eligible_snapshot.get(bid)
            if snap_entry is None or int(b.get("claim_seq") or 0) != snap_entry[0]:
                continue
        if only_verifying and not any(
            isinstance(it, dict) and it.get("item_status") == "verifying"
            for it in b.get("items", [])
        ):
            continue
        pending.append(b)

    if not isinstance(batch, dict) and not pending and not has_unverified_staged:
        return {
            "ok": False,
            "error": "batch_not_found",
            "message": f"No batch found for {target_key}",
        }

    batches_to_check: list[dict[str, Any]] = list(pending)
    if isinstance(batch, dict):
        batches_to_check.append(batch)

    matches_by_bid: dict[str, dict[str, MarkerMatch]] = {}
    if (
        precomputed_matches_by_bid is not None
        and precomputed_transcript_path == transcript_path
    ):
        matches_by_bid = precomputed_matches_by_bid
    else:
        specs = [
            s
            for b in batches_to_check
            if (s := _build_batch_verify_spec(b, only_verifying=only_verifying))
            is not None
        ]
        if specs:
            matches_by_bid, _ = find_markers_for_specs(target_cli, transcript_path, specs)

    ts = now or utc_now_iso()
    matched_all: list[dict[str, Any]] = []
    missing_all: list[dict[str, Any]] = []

    for b in batches_to_check:
        bid = b["batch_id"]
        restrict_items = (
            eligible_snapshot[bid][1]
            if eligible_snapshot is not None and bid in eligible_snapshot
            else None
        )
        m_items, miss_items = apply_marker_matches_to_batch(
            state,
            b,
            matches_by_bid.get(bid, {}),
            mark_missing_unconfirmed=mark_missing_unconfirmed,
            now=ts,
            interrupted=interrupted,
            only_verifying=only_verifying,
            restrict_item_ids=restrict_items,
        )
        matched_all.extend(m_items)
        missing_all.extend(miss_items)

    _prune_attached_pending(state, target_key)
    all_attached = bool(matched_all) and not missing_all and not has_unverified_staged

    return {
        "ok": True,
        "target_key": target_key,
        "batch": copy.deepcopy(batch) if isinstance(batch, dict) else None,
        "matched_items": matched_all,
        "missing_items": missing_all,
        "all_attached": all_attached,
    }


def verify_batch_receipts(
    store: StateStore,
    target_key: str,
    *,
    mark_missing_unconfirmed: bool = False,
    interrupted: bool = False,
    only_verifying: bool = False,
) -> dict[str, Any]:
    """Verify each item's marker independently in target_key's transcript outside StateLock."""
    for attempt in range(3):
        snap = store.load()
        session = snap.get("sessions", {}).get(target_key)
        if not isinstance(session, dict):
            return {
                "ok": False,
                "error": "target_not_found",
                "message": f"Target session not found: {target_key}",
            }
        transcript_path = session.get("transcript_path")
        if not transcript_path:
            return {
                "ok": False,
                "error": "missing_transcript",
                "message": f"Target session {target_key} has no transcript_path",
            }
        target_cli = session["cli"]

        eligible_snapshot: dict[str, tuple[int, frozenset[str]]] = {}
        batches_to_check: list[dict[str, Any]] = []
        has_staged_batch = False

        for b in snap.get("pending_receipts", {}).values():
            if (
                not isinstance(b, dict)
                or b.get("target_key") != target_key
                or _is_batch_resolved(b)
            ):
                continue
            entry = _snapshot_eligible_batch_items(b, only_verifying=only_verifying)
            if entry is not None and b.get("batch_id"):
                eligible_snapshot[str(b["batch_id"])] = entry
                batches_to_check.append(b)

        batch = snap.get("batches", {}).get(target_key)
        if isinstance(batch, dict):
            if batch.get("status") == "staged" and batch.get("items") and not only_verifying:
                has_staged_batch = True
            else:
                entry = _snapshot_eligible_batch_items(batch, only_verifying=only_verifying)
                if entry is not None and batch.get("batch_id"):
                    eligible_snapshot[str(batch["batch_id"])] = entry
                    batches_to_check.append(batch)

        if not batches_to_check and not has_staged_batch:
            return {
                "ok": False,
                "error": "batch_not_found",
                "message": f"No batch found for {target_key}",
            }

        target_bids = set(eligible_snapshot.keys())
        specs = [
            s
            for b in batches_to_check
            if (s := _build_batch_verify_spec(b, only_verifying=only_verifying))
            is not None
        ]
        matches_by_bid: dict[str, dict[str, MarkerMatch]] = {}
        if specs:
            matches_by_bid, _ = find_markers_for_specs(target_cli, transcript_path, specs)

        def _op(state: dict[str, Any]) -> dict[str, Any]:
            return verify_batch_in_state(
                state,
                target_key,
                mark_missing_unconfirmed=mark_missing_unconfirmed,
                interrupted=interrupted,
                only_verifying=only_verifying,
                precomputed_matches_by_bid=matches_by_bid,
                precomputed_transcript_path=transcript_path,
                restrict_batch_ids=target_bids,
                eligible_snapshot=eligible_snapshot,
                abort_on_tpath_mismatch=True,
            )

        try:
            return store.mutate(_op)
        except _NeedRescan:
            if attempt >= 2:
                break

    return {
        "ok": False,
        "error": "transcript_path_changed",
        "message": f"Transcript path for {target_key} changed repeatedly during verification",
    }


def _locate_batch_by_id(
    state: dict[str, Any], batch_id: str
) -> tuple[str, str, dict[str, Any]] | None:
    for target_key, batch in state.get("batches", {}).items():
        if isinstance(batch, dict) and batch.get("batch_id") == batch_id:
            return "batches", target_key, batch
    for key, batch in state.get("pending_receipts", {}).items():
        if isinstance(batch, dict) and batch.get("batch_id") == batch_id:
            return "pending_receipts", key, batch
    return None


def get_batch_by_id(state: dict[str, Any], batch_id: str) -> dict[str, Any] | None:
    """Locate a batch by immutable batch_id across batches and pending_receipts."""
    found = _locate_batch_by_id(state, batch_id)
    return found[2] if found is not None else None


def copy_batch_by_id(store: StateStore, batch_id: str) -> dict[str, Any]:
    """Render the exact batch text addressed by immutable batch_id."""
    state = store.load()
    batch = get_batch_by_id(state, batch_id)
    if not isinstance(batch, dict) or not batch.get("items"):
        return {
            "ok": False,
            "error": "batch_not_found",
            "message": f"Batch not found: {batch_id}",
        }
    return {
        "ok": True,
        "batch_id": batch_id,
        "target_key": batch.get("target_key"),
        "status": batch.get("status"),
        "text": render_batch(batch["items"]),
        "batch": copy.deepcopy(batch),
    }


def verify_batch_by_id(
    store: StateStore,
    batch_id: str,
    *,
    mark_missing_unconfirmed: bool = False,
) -> dict[str, Any]:
    """Verify exactly one batch addressed by immutable batch_id outside StateLock."""
    for attempt in range(3):
        snap = store.load()
        snap_found = _locate_batch_by_id(snap, batch_id)
        if snap_found is None:
            return {
                "ok": False,
                "error": "batch_not_found",
                "message": f"Batch not found: {batch_id}",
            }
        _, _, snap_batch = snap_found
        if snap_batch.get("status") == "staged":
            return {
                "ok": False,
                "error": "batch_not_claimed",
                "message": f"Batch {batch_id} is still staged and cannot be verified before submission",
            }
        snap_claim_seq = int(snap_batch.get("claim_seq") or 0)
        snap_entry = _snapshot_eligible_batch_items(snap_batch, only_verifying=False)
        snap_tkey = snap_batch["target_key"]
        snap_sess = snap.get("sessions", {}).get(snap_tkey)
        if not isinstance(snap_sess, dict):
            return {
                "ok": False,
                "error": "target_not_found",
                "message": f"Target session not found: {snap_tkey}",
            }
        snap_tpath = snap_sess.get("transcript_path")
        if not snap_tpath:
            return {
                "ok": False,
                "error": "missing_transcript",
                "message": f"Target session {snap_tkey} has no transcript_path",
            }
        spec = _build_batch_verify_spec(snap_batch, only_verifying=False)
        pre_matches: dict[str, MarkerMatch] = {}
        if spec is not None:
            by_spec, _ = find_markers_for_specs(snap_sess["cli"], snap_tpath, [spec])
            pre_matches = by_spec.get(batch_id, {})

        def _op(state: dict[str, Any]) -> dict[str, Any]:
            found = _locate_batch_by_id(state, batch_id)
            if found is None:
                return {
                    "ok": False,
                    "error": "batch_not_found",
                    "message": f"Batch not found: {batch_id}",
                }
            loc, key, batch = found
            if batch.get("status") == "staged":
                return {
                    "ok": False,
                    "error": "batch_not_claimed",
                    "message": f"Batch {batch_id} is still staged and cannot be verified before submission",
                }
            target_key = batch["target_key"]
            session = state.get("sessions", {}).get(target_key)
            if not isinstance(session, dict):
                return {
                    "ok": False,
                    "error": "target_not_found",
                    "message": f"Target session not found: {target_key}",
                }
            transcript_path = session.get("transcript_path")
            if not transcript_path:
                return {
                    "ok": False,
                    "error": "missing_transcript",
                    "message": f"Target session {target_key} has no transcript_path",
                }

            if transcript_path != snap_tpath:
                raise _NeedRescan()
            if int(batch.get("claim_seq") or 0) != snap_claim_seq:
                raise _NeedRescan()

            expected_item_ids = snap_entry[1] if snap_entry is not None else frozenset()
            ts = utc_now_iso()
            matched_items, missing_items = apply_marker_matches_to_batch(
                state,
                batch,
                pre_matches,
                mark_missing_unconfirmed=mark_missing_unconfirmed,
                now=ts,
                interrupted=False,
                only_verifying=False,
                restrict_item_ids=expected_item_ids,
            )
            batch_copy = copy.deepcopy(batch)
            if loc == "pending_receipts":
                _prune_attached_pending(state, target_key)

            return {
                "ok": True,
                "batch_id": batch_id,
                "target_key": target_key,
                "batch": batch_copy,
                "matched_items": matched_items,
                "missing_items": missing_items,
                "all_attached": bool(matched_items) and not missing_items,
            }

        try:
            return store.mutate(_op)
        except _NeedRescan:
            if attempt >= 2:
                break

    return {
        "ok": False,
        "error": "transcript_path_changed",
        "message": f"Batch {batch_id} state or transcript path changed repeatedly during verification",
    }


def dismiss_receipt_by_id(store: StateStore, batch_id: str) -> dict[str, Any]:
    """Remove a non-staged receipt batch by exact batch_id without touching active staged batches."""

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        found = _locate_batch_by_id(state, batch_id)
        if found is None:
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "batch_not_found",
                    "message": f"Batch not found: {batch_id}",
                }
            )
        loc, key, batch = found
        if batch.get("status") == "staged":
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "batch_not_dismissable",
                    "message": f"Batch {batch_id} is currently staged; use unstage instead",
                }
            )
        items = batch.get("items")
        has_verifying_item = isinstance(items, list) and any(
            isinstance(it, dict) and it.get("item_status") == "verifying"
            for it in items
        )
        if batch.get("status") == "verifying" or has_verifying_item:
            raise _StageRefusal(
                {
                    "ok": False,
                    "error": "batch_verifying",
                    "message": "批次仍在核对中，不能停止等待",
                }
            )
        removed = state[loc].pop(key)
        return {
            "ok": True,
            "batch_id": batch_id,
            "target_key": removed.get("target_key"),
            "removed_from": loc,
            "status": removed.get("status"),
        }

    try:
        return store.mutate(_op)
    except _StageRefusal as refusal:
        return refusal.payload


def _parse_iso_utc(value: Any) -> datetime | None:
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
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _collect_stale_verifying_candidates(
    state: dict[str, Any], *, grace_seconds: float, now_dt: datetime
) -> list[tuple[str, str, dict[str, Any]]]:
    candidates: list[tuple[str, str, dict[str, Any]]] = []
    for loc_name in ("batches", "pending_receipts"):
        container = state.get(loc_name, {})
        for key, batch in list(container.items()):
            if not isinstance(batch, dict):
                continue
            if not any(
                isinstance(it, dict) and it.get("item_status") == "verifying"
                for it in batch.get("items", [])
            ):
                continue
            ref_dt = _parse_iso_utc(batch.get("claimed_at")) or _parse_iso_utc(
                batch.get("updated_at")
            )
            if ref_dt is None:
                continue
            if (now_dt - ref_dt).total_seconds() >= float(grace_seconds):
                candidates.append((loc_name, key, batch))
    return candidates


def reconcile_stale_verifying_in_state(
    state: dict[str, Any],
    *,
    grace_seconds: float = 300.0,
    mark_missing_unconfirmed: bool = True,
    now: str | None = None,
    precomputed_matches_by_bid: dict[str, dict[str, MarkerMatch]] | None = None,
    precomputed_tpaths: dict[str, str] | None = None,
    restrict_batch_ids: set[str] | None = None,
    eligible_snapshot: Mapping[str, tuple[int, frozenset[str]]] | None = None,
    abort_on_tpath_mismatch: bool = False,
) -> dict[str, Any]:
    """Reconcile stuck 'verifying' batches older than grace_seconds without auto-resending."""
    ts = now or utc_now_iso()
    now_dt = _parse_iso_utc(ts) or datetime.now(timezone.utc)
    sessions = state.get("sessions", {})

    candidates = _collect_stale_verifying_candidates(
        state, grace_seconds=grace_seconds, now_dt=now_dt
    )
    if restrict_batch_ids is not None:
        candidates = [
            c for c in candidates if c[2].get("batch_id") in restrict_batch_ids
        ]
    if eligible_snapshot is not None:
        filtered: list[tuple[str, str, dict[str, Any]]] = []
        for loc_name, key, batch in candidates:
            bid = str(batch.get("batch_id") or "")
            snap_entry = eligible_snapshot.get(bid)
            if snap_entry is None or int(batch.get("claim_seq") or 0) != snap_entry[0]:
                continue
            filtered.append((loc_name, key, batch))
        candidates = filtered

    matches_by_bid: dict[str, dict[str, MarkerMatch]] = dict(
        precomputed_matches_by_bid or {}
    )
    by_tpath: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for _, _, batch in candidates:
        bid = str(batch.get("batch_id") or "")
        tkey = batch.get("target_key")
        sess = sessions.get(tkey)
        tpath = sess.get("transcript_path") if isinstance(sess, dict) else None
        cli = sess.get("cli") if isinstance(sess, dict) else batch.get("target_cli")
        if (
            precomputed_matches_by_bid is not None
            and precomputed_tpaths is not None
            and bid in precomputed_matches_by_bid
            and precomputed_tpaths.get(bid) == tpath
        ):
            continue
        if (
            abort_on_tpath_mismatch
            and precomputed_tpaths is not None
            and precomputed_tpaths.get(bid) != tpath
        ):
            raise _NeedRescan()
        if tpath and cli in SUPPORTED_CLIS:
            by_tpath.setdefault((cli, tpath), []).append(batch)

    for (cli, tpath), grp in by_tpath.items():
        specs = [
            s
            for b in grp
            if (s := _build_batch_verify_spec(b, only_verifying=True)) is not None
        ]
        if specs:
            parsed_matches, _ = find_markers_for_specs(cli, tpath, specs)
            matches_by_bid.update(parsed_matches)

    attached_batches: list[str] = []
    unconfirmed_batches: list[str] = []
    for _, _, batch in candidates:
        bid = batch["batch_id"]
        restrict_items = (
            eligible_snapshot[bid][1]
            if eligible_snapshot is not None and bid in eligible_snapshot
            else None
        )
        apply_marker_matches_to_batch(
            state,
            batch,
            matches_by_bid.get(bid, {}),
            mark_missing_unconfirmed=mark_missing_unconfirmed,
            now=ts,
            interrupted=False,
            only_verifying=True,
            restrict_item_ids=restrict_items,
        )
        if batch.get("status") == "attached":
            attached_batches.append(bid)
        elif batch.get("status") == "unconfirmed":
            unconfirmed_batches.append(bid)

    _prune_attached_pending(state)
    return {
        "ok": True,
        "checked_batches": [b["batch_id"] for _, _, b in candidates],
        "attached_batches": attached_batches,
        "unconfirmed_batches": unconfirmed_batches,
    }


def reconcile_stale_verifying(
    store: StateStore,
    *,
    grace_seconds: float = 300.0,
    mark_missing_unconfirmed: bool = True,
) -> dict[str, Any]:
    """Bounded reconciliation helper scanning transcripts outside StateLock before commit."""
    for attempt in range(3):
        ts = utc_now_iso()
        now_dt = _parse_iso_utc(ts) or datetime.now(timezone.utc)
        snap = store.load()
        candidates = _collect_stale_verifying_candidates(
            snap, grace_seconds=grace_seconds, now_dt=now_dt
        )
        sessions = snap.get("sessions", {})
        by_tpath: dict[tuple[str, str], list[dict[str, Any]]] = {}
        pre_tpaths: dict[str, str] = {}
        eligible_snapshot: dict[str, tuple[int, frozenset[str]]] = {}
        for _, _, batch in candidates:
            bid = str(batch.get("batch_id") or "")
            entry = _snapshot_eligible_batch_items(batch, only_verifying=True)
            if not bid or entry is None:
                continue
            eligible_snapshot[bid] = entry
            tkey = batch.get("target_key")
            sess = sessions.get(tkey)
            tpath = sess.get("transcript_path") if isinstance(sess, dict) else None
            cli = sess.get("cli") if isinstance(sess, dict) else batch.get("target_cli")
            if tpath and cli in SUPPORTED_CLIS:
                by_tpath.setdefault((cli, tpath), []).append(batch)
                pre_tpaths[bid] = tpath

        matches_by_bid: dict[str, dict[str, MarkerMatch]] = {}
        for (cli, tpath), grp in by_tpath.items():
            specs = [
                s
                for b in grp
                if (s := _build_batch_verify_spec(b, only_verifying=True)) is not None
            ]
            if specs:
                parsed_matches, _ = find_markers_for_specs(cli, tpath, specs)
                matches_by_bid.update(parsed_matches)

        candidate_bids = set(eligible_snapshot.keys())

        def _op(state: dict[str, Any]) -> dict[str, Any]:
            return reconcile_stale_verifying_in_state(
                state,
                grace_seconds=grace_seconds,
                mark_missing_unconfirmed=mark_missing_unconfirmed,
                now=ts,
                precomputed_matches_by_bid=matches_by_bid,
                precomputed_tpaths=pre_tpaths,
                restrict_batch_ids=candidate_bids,
                eligible_snapshot=eligible_snapshot,
                abort_on_tpath_mismatch=True,
            )

        try:
            return store.mutate(_op)
        except _NeedRescan:
            if attempt >= 2:
                break

    return {
        "ok": False,
        "error": "transcript_path_changed",
        "message": "Transcript paths changed repeatedly during reconciliation",
    }


def compute_target_summaries(store: StateStore, source_key: str) -> dict[str, Any]:
    """Evaluate target details and target-unit budgets for all candidates in one transcript read."""
    state = store.load()
    source_sess = state.get("sessions", {}).get(source_key)
    if not isinstance(source_sess, dict):
        return {
            "ok": False,
            "error": "source_not_found",
            "message": f"Source session not found: {source_key}",
        }

    source_cli = source_sess["cli"]
    source_label = str(source_sess.get("label") or source_key)
    transcript_path = source_sess.get("transcript_path")
    parsed_turns: TranscriptTurnList | None = None
    if transcript_path:
        try:
            parsed_turns = read_transcript(source_cli, transcript_path)
        except FileNotFoundError:
            parsed_turns = None
    all_turns: list[Any] = list(parsed_turns) if parsed_turns is not None else []
    active_fps: list[str] | None = (
        parsed_turns.turn_fingerprints if parsed_turns is not None else None
    )
    if active_fps is not None:
        rewind_res = reconcile_source_rewind(state, source_key, active_fps)
        if rewind_res["diverged"]:
            store.mutate(
                lambda st: reconcile_source_rewind(st, source_key, active_fps)
            )
    avail_turns = [t.turn for t in all_turns]
    turn_map = {t.turn: t for t in all_turns}

    ordered_cards = sorted(
        (c for c in state.get("cards", []) if isinstance(c, dict)),
        key=lambda c: int(c.get("order", 0)),
    )
    card_info_by_member: dict[str, tuple[str, str, int, int]] = {}
    for card in ordered_cards:
        cid = str(card.get("card_id") or "")
        cname = str(card.get("name") or "")
        corder = int(card.get("order", 0))
        for m_idx, member in enumerate(card.get("members") or []):
            if isinstance(member, str) and member:
                card_info_by_member[member] = (cid, cname, corder, m_idx)

    src_card_info = card_info_by_member.get(source_key)
    src_card_id = src_card_info[0] if src_card_info else None
    src_card_name = src_card_info[1] if src_card_info else None

    candidates: list[dict[str, Any]] = []
    for tkey, sess in state.get("sessions", {}).items():
        if tkey == source_key or not isinstance(sess, dict):
            continue
        if sess.get("closed") or sess.get("status") == "closed":
            continue
        if is_session_task_linked(state, tkey, sess):
            has_live_binding = (
                sess.get("binding_state") == "locked" and bool(sess.get("term_id"))
            )
            has_card = tkey in card_info_by_member
            has_batch_or_ledger = (
                tkey in state.get("batches", {})
                or tkey in state.get("ledger", {}).get(source_key, {})
            )
            if not (has_live_binding or has_card or has_batch_or_ledger):
                continue
        candidates.append(
            {
                "target_key": tkey,
                "target_kind": "session",
                "cli": sess["cli"],
                "label": str(sess.get("label") or tkey),
                "term_id": sess.get("term_id"),
                "status": sess.get("status") or "idle",
            }
        )

    for tid, term in state.get("terminals", {}).items():
        if not isinstance(term, dict) or term.get("closed"):
            continue
        if not term.get("created_by_hub"):
            continue
        if term.get("session_key") is not None:
            continue
        if term.get("binding_state") != "pending_first_turn":
            continue
        t_cli = term.get("cli")
        if t_cli not in SUPPORTED_CLIS:
            continue
        tkey = make_term_target_key(tid)
        candidates.append(
            {
                "target_key": tkey,
                "target_kind": "pending_terminal",
                "cli": t_cli,
                "label": str(term.get("label") or tid),
                "term_id": tid,
                "status": "pending_first_turn",
            }
        )

    packed_text_cache: dict[tuple[int, ...], str] = {}
    records: list[dict[str, Any]] = []
    for cand in candidates:
        tkey = cand["target_key"]
        tcli = cand["cli"]
        cls = classify_turns(
            state,
            source_key,
            tkey,
            avail_turns,
            active_turn_fps=active_fps,
        )
        inc_turns = tuple(cls["incremental"])

        inc_budget = None
        if inc_turns and all(t in turn_map for t in inc_turns):
            rendered = packed_text_cache.get(inc_turns)
            if rendered is None:
                selected = [turn_map[t] for t in inc_turns]
                packed = pack_item(
                    source_cli=source_cli,
                    source_label=source_label,
                    source_ref=source_key,
                    turns=selected,
                    mode="full_qa",
                    item_id="itm_est",
                )
                rendered = packed["rendered_text"]
                packed_text_cache[inc_turns] = rendered
            inc_budget = measure_text(tcli, rendered)

        detail_res = build_target_detail(
            state,
            source_key,
            tkey,
            available_turns=avail_turns,
            incremental_budget=inc_budget,
            active_turn_fps=active_fps,
        )
        cinfo = card_info_by_member.get(tkey)
        if cinfo is not None and cinfo[0] == src_card_id:
            group = "same_card"
            sort_key = (0, 0, cinfo[3], cand["label"], tkey)
        elif cinfo is not None:
            group = "other_card"
            sort_key = (1, cinfo[2], cinfo[3], cand["label"], tkey)
        else:
            group = "uncarded"
            kind_rank = 0 if cand["target_kind"] == "session" else 1
            sort_key = (2, kind_rank, 0, cand["label"], tkey)

        records.append(
            {
                "_sort": sort_key,
                "target_key": tkey,
                "target_kind": cand["target_kind"],
                "cli": tcli,
                "label": cand["label"],
                "term_id": cand["term_id"],
                "status": cand["status"],
                "card_id": cinfo[0] if cinfo else None,
                "card_name": cinfo[1] if cinfo else None,
                "card_order": cinfo[2] if cinfo else None,
                "group": group,
                "detail": detail_res["detail"],
                "action": detail_res["action"],
                "budget": inc_budget.to_dict() if inc_budget is not None else None,
                "estimate_text": detail_res["estimate_text"],
                "has_staged_from_source": detail_res["has_staged_from_source"],
                "staged_batch_id": detail_res["staged_batch_id"],
                "staged_item_ids": detail_res["staged_item_ids"],
                "staged_turns": detail_res["staged_turns"],
                "incremental": detail_res["incremental"],
                "upgradeable": detail_res["upgradeable"],
                "delivered_full": detail_res["delivered_full"],
                "in_flight": detail_res["in_flight"],
                "has_ledger_record": detail_res["has_ledger_record"],
                "default_turns": detail_res["default_turns"],
            }
        )

    records.sort(key=lambda r: r["_sort"])
    for r in records:
        r.pop("_sort", None)

    return {
        "ok": True,
        "source_key": source_key,
        "source_label": source_label,
        "source_cli": source_cli,
        "source_card_id": src_card_id,
        "source_card_name": src_card_name,
        "total_source_turns": len(avail_turns),
        "targets": records,
        "count": len(records),
    }
