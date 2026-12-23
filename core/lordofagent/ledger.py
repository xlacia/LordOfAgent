"""Delivery ledger, turn classification, and compaction tracking for LordOfAgent v1."""

from __future__ import annotations

from typing import Any, Mapping, Sequence

from .budget import BudgetCheck, format_target_unit_estimate
from .schema import (
    IN_FLIGHT_ITEM_STATUSES,
    parse_session_key,
    validate_mode,
)


def record_delivery(
    state: dict[str, Any],
    source_key: str,
    target_key: str,
    turns: Sequence[int],
    mode: str,
    target_turn: int | None,
    batch_id: str,
    item_id: str,
    timestamp: str,
    *,
    turn_fingerprints: Mapping[int | str, str] | None = None,
) -> list[int]:
    """Record confirmed delivery of turns from source_key to target_key."""
    validate_mode(mode)
    ledger = state.setdefault("ledger", {})
    by_source = ledger.setdefault(source_key, {})
    by_target = by_source.setdefault(target_key, {})

    recorded: list[int] = []
    for raw_turn in sorted(set(int(t) for t in turns)):
        t_key = str(raw_turn)
        fp: str | None = None
        if isinstance(turn_fingerprints, Mapping):
            raw_fp = turn_fingerprints.get(raw_turn) or turn_fingerprints.get(t_key)
            if isinstance(raw_fp, str) and raw_fp:
                fp = raw_fp
        entry = by_target.get(t_key)
        receipt = {
            "mode": mode,
            "target_turn": target_turn,
            "batch_id": batch_id,
            "item_id": item_id,
            "timestamp": timestamp,
        }
        if entry is None:
            entry = {
                "source_key": source_key,
                "target_key": target_key,
                "turn": raw_turn,
                "modes": [mode],
                "latest_mode": mode,
                "deliveries": [receipt],
                "possibly_compacted": False,
                "compacted_at": None,
                "first_delivered_at": timestamp,
                "last_delivered_at": timestamp,
            }
            if fp is not None:
                entry["source_turn_fp"] = fp
            by_target[t_key] = entry
        else:
            modes = entry.setdefault("modes", [])
            if mode not in modes:
                modes.append(mode)
            entry["latest_mode"] = mode
            entry.setdefault("deliveries", []).append(receipt)
            entry["possibly_compacted"] = False
            entry["compacted_at"] = None
            entry["last_delivered_at"] = timestamp
            if fp is not None:
                entry["source_turn_fp"] = fp
        recorded.append(raw_turn)
    return recorded


def _compute_ledger_divergence_point(
    target_entries: Mapping[str, Any],
    active_turn_fps: Sequence[str] | None,
) -> int | None:
    if active_turn_fps is None or not isinstance(target_entries, Mapping):
        return None
    fps = [str(fp) if fp is not None else "" for fp in active_turn_fps]
    div_point: int | None = None
    for t_str, entry in target_entries.items():
        try:
            t_num = int(t_str)
        except ValueError:
            continue
        if t_num < 1 or t_num > len(fps):
            div_point = t_num if div_point is None else min(div_point, t_num)
            continue
        if isinstance(entry, Mapping):
            stored_fp = entry.get("source_turn_fp")
            active_fp = fps[t_num - 1]
            if (
                isinstance(stored_fp, str)
                and stored_fp
                and active_fp
                and stored_fp != active_fp
            ):
                div_point = t_num if div_point is None else min(div_point, t_num)
    return div_point


def reconcile_source_rewind(
    state: dict[str, Any],
    source_key: str,
    active_turn_fps: Sequence[str],
    *,
    sync_on_no_diverge: bool = True,
    transcript_verified: bool = True,
) -> dict[str, Any]:
    """Re-sync source turn_fingerprints, invalidate diverged ledger watermarks, and warn staged items.

    Never marks a turn as rewound solely because recorded hook counts lag behind the transcript:
    when a staged turn exceeds active_turn_fps and the transcript file on disk has newer turns,
    refreshes active_turn_fps from the transcript first, and treats missing fingerprints as unknown.
    """
    fps = [str(fp) if fp is not None else "" for fp in active_turn_fps]
    sessions = state.get("sessions")
    sess = sessions.get(source_key) if isinstance(sessions, dict) else None

    # R12: if any staged item references a turn beyond fps (e.g., notification-started Claude turn
    # where no UserPromptSubmit hook ran), refresh from the source transcript on disk before judging.
    if isinstance(sess, dict):
        max_staged_turn = 0
        batches_pre = state.get("batches")
        if isinstance(batches_pre, dict):
            for _b in batches_pre.values():
                if isinstance(_b, dict) and _b.get("status") == "staged":
                    for _it in _b.get("items", []):
                        if isinstance(_it, dict) and _it.get("source_key") == source_key:
                            for _t in _it.get("turns", []):
                                try:
                                    max_staged_turn = max(max_staged_turn, int(_t))
                                except (TypeError, ValueError):
                                    pass
        tpath = sess.get("transcript_path")
        cli_name = sess.get("cli")
        if (
            max_staged_turn > len(fps)
            and isinstance(tpath, str)
            and tpath.strip()
            and isinstance(cli_name, str)
            and cli_name.strip()
        ):
            try:
                from pathlib import Path
                from .transcripts import read_transcript

                if Path(tpath).is_file():
                    fresh_turns = read_transcript(cli_name, tpath)
                    fresh_fps = [str(fp) if fp is not None else "" for fp in fresh_turns.turn_fingerprints]
                    if len(fresh_fps) >= len(fps):
                        fps = fresh_fps
                        transcript_verified = True
            except Exception:
                pass

    sess_div_point: int | None = None
    if isinstance(sess, dict):
        prev_fps = sess.get("turn_fingerprints")
        if isinstance(prev_fps, list):
            common = min(len(prev_fps), len(fps))
            for idx in range(common):
                if prev_fps[idx] and fps[idx] and prev_fps[idx] != fps[idx]:
                    sess_div_point = idx + 1
                    break
            if sess_div_point is None and transcript_verified and len(fps) < len(prev_fps):
                sess_div_point = len(fps) + 1
        else:
            prev_cnt = int(sess.get("turn_count") or 0)
            if transcript_verified and len(fps) < prev_cnt:
                sess_div_point = len(fps) + 1

    invalidated_targets: dict[str, int] = {}
    ledger = state.get("ledger")
    by_source = ledger.get(source_key) if isinstance(ledger, dict) else None
    if isinstance(by_source, dict):
        for target_key, entries in list(by_source.items()):
            if not isinstance(entries, dict):
                continue
            invalid_turns: list[int] = []
            for t_str, entry in entries.items():
                try:
                    t_num = int(t_str)
                except ValueError:
                    continue
                if t_num < 1:
                    invalid_turns.append(t_num)
                    continue
                if t_num > len(fps):
                    if transcript_verified:
                        invalid_turns.append(t_num)
                    continue
                stored_fp = entry.get("source_turn_fp") if isinstance(entry, dict) else None
                active_fp = fps[t_num - 1]
                fp_matches = (
                    isinstance(stored_fp, str)
                    and bool(stored_fp)
                    and bool(active_fp)
                    and stored_fp == active_fp
                )
                fp_mismatches = (
                    isinstance(stored_fp, str)
                    and bool(stored_fp)
                    and bool(active_fp)
                    and stored_fp != active_fp
                )
                if fp_mismatches or (
                    sess_div_point is not None
                    and t_num >= sess_div_point
                    and not fp_matches
                ):
                    invalid_turns.append(t_num)
            if invalid_turns:
                d = min(invalid_turns)
                invalidated_targets[target_key] = d
                for k in list(entries.keys()):
                    try:
                        if int(k) >= d:
                            del entries[k]
                    except ValueError:
                        continue
                if not entries:
                    del by_source[target_key]

    warned_items: list[dict[str, Any]] = []
    batches = state.get("batches")
    if isinstance(batches, dict):
        for target_key, batch in batches.items():
            if not isinstance(batch, dict) or batch.get("status") != "staged":
                continue
            for item in batch.get("items", []):
                if not isinstance(item, dict) or item.get("source_key") != source_key:
                    continue
                if item.get("handoff_task_id"):
                    continue
                item_turns = [int(t) for t in item.get("turns", [])]
                item_fps = item.get("source_turn_fps")
                rewound_turns: list[int] = []
                for t_num in item_turns:
                    if t_num < 1:
                        rewound_turns.append(t_num)
                        continue
                    if t_num > len(fps):
                        # Only flag as rewound if the transcript itself was verified to have < t_num turns
                        if transcript_verified:
                            rewound_turns.append(t_num)
                        continue
                    stored_fp = (
                        (item_fps.get(str(t_num)) or item_fps.get(t_num))
                        if isinstance(item_fps, Mapping)
                        else None
                    )
                    active_fp = fps[t_num - 1]
                    fp_matches = (
                        isinstance(stored_fp, str)
                        and bool(stored_fp)
                        and bool(active_fp)
                        and stored_fp == active_fp
                    )
                    fp_mismatches = (
                        isinstance(stored_fp, str)
                        and bool(stored_fp)
                        and bool(active_fp)
                        and stored_fp != active_fp
                    )
                    if fp_mismatches or (
                        sess_div_point is not None
                        and t_num >= sess_div_point
                        and not fp_matches
                    ):
                        rewound_turns.append(t_num)
                if rewound_turns:
                    rewound_sorted = sorted(set(rewound_turns))
                    item["rewound_turns"] = rewound_sorted
                    item["rewind_warning"] = (
                        f"来源第 {format_turn_ranges_cn(rewound_sorted)} 轮已被回退或改写，请核对或重新选择"
                    )
                    warned_items.append(
                        {
                            "target_key": target_key,
                            "batch_id": batch.get("batch_id"),
                            "item_id": item.get("item_id"),
                            "rewound_turns": rewound_sorted,
                        }
                    )
                else:
                    item.pop("rewound_turns", None)
                    item.pop("rewind_warning", None)

    diverged = bool(
        sess_div_point is not None or invalidated_targets or warned_items
    )
    if isinstance(sess, dict) and (sync_on_no_diverge or diverged):
        sess["turn_count"] = len(fps)
        sess["turn_fingerprints"] = list(fps)

    return {
        "diverged": diverged,
        "invalidated_targets": invalidated_targets,
        "warned_items": warned_items,
    }


def mark_target_compacted(
    state: dict[str, Any],
    target_key: str,
    timestamp: str,
) -> int:
    """Mark prior ledger entries for target_key as possibly_compacted (Claude/Codex only)."""
    parsed = parse_session_key(target_key)
    cli = parsed[0] if parsed is not None else None
    if cli is None:
        session = state.get("sessions", {}).get(target_key)
        if isinstance(session, dict):
            cli = session.get("cli")
    if cli not in ("claude", "codex"):
        return 0

    session = state.get("sessions", {}).get(target_key)
    if isinstance(session, dict):
        session["compacted"] = True
        session["compacted_at"] = timestamp

    marked = 0
    ledger = state.get("ledger", {})
    for by_target in ledger.values():
        if not isinstance(by_target, dict):
            continue
        entries = by_target.get(target_key)
        if not isinstance(entries, dict):
            continue
        for entry in entries.values():
            if isinstance(entry, dict):
                entry["possibly_compacted"] = True
                entry["compacted_at"] = timestamp
                marked += 1
    return marked


def _iter_target_batches(state: dict[str, Any], target_key: str) -> list[dict[str, Any]]:
    batches: list[dict[str, Any]] = []
    active = state.get("batches", {}).get(target_key)
    if isinstance(active, dict):
        batches.append(active)
    for pending in state.get("pending_receipts", {}).values():
        if isinstance(pending, dict) and pending.get("target_key") == target_key:
            batches.append(pending)
    return batches


def collect_in_flight_source_turns(
    state: dict[str, Any],
    target_key: str,
    source_key: str,
    *,
    exclude_item_id: str | None = None,
    exclude_batch_id: str | None = None,
) -> set[int]:
    """Return turns from source_key currently in-flight (staged/verifying/unconfirmed) for target_key."""
    in_flight: set[int] = set()
    for batch in _iter_target_batches(state, target_key):
        if exclude_batch_id and batch.get("batch_id") == exclude_batch_id:
            continue
        for item in batch.get("items", []):
            if not isinstance(item, dict):
                continue
            if item.get("handoff_task_id"):
                continue
            if item.get("source_key") != source_key:
                continue
            if exclude_item_id and item.get("item_id") == exclude_item_id:
                continue
            if item.get("item_status") in IN_FLIGHT_ITEM_STATUSES:
                for t in item.get("turns", []):
                    in_flight.add(int(t))
    return in_flight


def get_in_flight_turns(
    state: dict[str, Any],
    source_key: str,
    target_key: str,
) -> dict[str, list[int]]:
    """Collect turns currently in staged, verifying, or unconfirmed items."""
    buckets: dict[str, set[int]] = {
        "staged": set(),
        "verifying": set(),
        "unconfirmed": set(),
    }
    for batch in _iter_target_batches(state, target_key):
        for item in batch.get("items", []):
            if not isinstance(item, dict):
                continue
            if item.get("handoff_task_id"):
                continue
            if item.get("source_key") != source_key:
                continue
            status = item.get("item_status")
            if status in IN_FLIGHT_ITEM_STATUSES:
                for t in item.get("turns", []):
                    buckets[status].add(int(t))
    return {k: sorted(v) for k, v in buckets.items()}


def classify_turns(
    state: dict[str, Any],
    source_key: str,
    target_key: str,
    available_turns: Sequence[int],
    *,
    active_turn_fps: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Classify available_turns into incremental, upgradeable, delivered_full, and in_flight."""
    avail = sorted(set(int(t) for t in available_turns))
    in_flight = get_in_flight_turns(state, source_key, target_key)
    in_flight_all = (
        set(in_flight["staged"])
        | set(in_flight["verifying"])
        | set(in_flight["unconfirmed"])
    )

    target_entries = (
        state.get("ledger", {}).get(source_key, {}).get(target_key, {})
    )
    div_point = _compute_ledger_divergence_point(target_entries, active_turn_fps)

    incremental: list[int] = []
    upgradeable: list[int] = []
    delivered_full: list[int] = []
    upgradeable_details: dict[int, dict[str, Any]] = {}
    delivered_full_details: dict[int, dict[str, Any]] = {}

    for turn in avail:
        entry = (
            None
            if (div_point is not None and turn >= div_point)
            else target_entries.get(str(turn))
        )
        modes = list(entry.get("modes", [])) if isinstance(entry, dict) else []

        if "full_qa" in modes:
            delivered_full.append(turn)
            delivered_full_details[turn] = {
                "possibly_compacted": bool(entry.get("possibly_compacted", False)),
                "compacted_at": entry.get("compacted_at"),
                "last_delivered_at": entry.get("last_delivered_at"),
                "latest_mode": entry.get("latest_mode"),
            }
            continue

        if turn in in_flight_all:
            continue

        if not modes:
            incremental.append(turn)
        else:
            upgradeable.append(turn)
            upgradeable_details[turn] = {
                "modes": modes,
                "last_delivered_at": entry.get("last_delivered_at"),
                "latest_mode": entry.get("latest_mode"),
            }

    return {
        "incremental": incremental,
        "upgradeable": upgradeable,
        "delivered_full": delivered_full,
        "in_flight": in_flight,
        "upgradeable_details": upgradeable_details,
        "delivered_full_details": delivered_full_details,
    }


def prior_exposure_warning(
    state: dict[str, Any],
    source_key: str,
    target_key: str,
    turns: Sequence[int],
) -> dict[str, Any]:
    """Check whether target_key previously received any of turns as full_qa."""
    target_entries = (
        state.get("ledger", {}).get(source_key, {}).get(target_key, {})
    )
    exposed_turns: list[int] = []
    details: list[dict[str, Any]] = []
    latest_ts: str | None = None

    for turn in sorted(set(int(t) for t in turns)):
        entry = target_entries.get(str(turn))
        if not isinstance(entry, dict):
            continue
        if "full_qa" not in entry.get("modes", []):
            continue
        full_deliveries = [
            d
            for d in entry.get("deliveries", [])
            if isinstance(d, dict) and d.get("mode") == "full_qa"
        ]
        ts = (
            full_deliveries[-1].get("timestamp")
            if full_deliveries
            else entry.get("last_delivered_at")
        )
        if ts and (latest_ts is None or ts > latest_ts):
            latest_ts = ts
        exposed_turns.append(turn)
        details.append(
            {
                "turn": turn,
                "timestamp": ts,
                "possibly_compacted": bool(entry.get("possibly_compacted", False)),
            }
        )

    return {
        "exposed": bool(exposed_turns),
        "exposed_turns": exposed_turns,
        "target_key": target_key,
        "latest_timestamp": latest_ts,
        "details": details,
    }


def format_turn_ranges_cn(turns: Sequence[int]) -> str:
    """Format sorted turn numbers grouping contiguous runs with en-dash and '、'."""
    ordered = sorted(set(int(t) for t in turns))
    if not ordered:
        return ""
    groups: list[str] = []
    start = ordered[0]
    end = ordered[0]
    for num in ordered[1:]:
        if num == end + 1:
            end = num
        else:
            groups.append(f"{start}–{end}" if start != end else str(start))
            start = end = num
    groups.append(f"{start}–{end}" if start != end else str(start))
    return "、".join(groups)


def _format_upgradeable_part(
    upgradeable: Sequence[int],
    upgradeable_details: Mapping[int, Mapping[str, Any]],
) -> str:
    upg_range = format_turn_ranges_cn(upgradeable)
    seen_modes: set[str] = set()
    for turn in upgradeable:
        detail = upgradeable_details.get(turn)
        if isinstance(detail, Mapping):
            for mode in detail.get("modes") or []:
                seen_modes.add(str(mode))
    has_index = "index_only" in seen_modes
    has_review = "independent_review" in seen_modes
    if has_index and has_review:
        return f"{upg_range} 只给过标题和问题，可补正文"
    if has_review:
        return f"{upg_range} 只给过问题，可补正文"
    return f"{upg_range} 只给过标题，可补正文"


def build_target_detail(
    state: dict[str, Any],
    source_key: str,
    target_key: str,
    *,
    available_turns: Sequence[int],
    incremental_budget: BudgetCheck | Mapping[str, Any] | None = None,
    active_turn_fps: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Build target detail line and classification metadata from ledger and batches."""
    avail = sorted(set(int(t) for t in available_turns))
    classification = classify_turns(
        state,
        source_key,
        target_key,
        avail,
        active_turn_fps=active_turn_fps,
    )
    incremental = list(classification["incremental"])
    upgradeable = list(classification["upgradeable"])
    delivered_full = list(classification["delivered_full"])
    in_flight = classification["in_flight"]
    upgradeable_details = classification["upgradeable_details"]

    target_entries = (
        state.get("ledger", {}).get(source_key, {}).get(target_key, {})
    )
    div_point = _compute_ledger_divergence_point(target_entries, active_turn_fps)
    if isinstance(target_entries, dict):
        if div_point is not None:
            has_ledger_record = any(
                k.isdigit() and int(k) < div_point for k in target_entries.keys()
            )
        else:
            has_ledger_record = len(target_entries) > 0
    else:
        has_ledger_record = False
    has_in_flight = bool(
        in_flight["staged"] or in_flight["verifying"] or in_flight["unconfirmed"]
    )
    has_verifying_or_unconfirmed = bool(
        in_flight["verifying"] or in_flight["unconfirmed"]
    )

    estimate_text = (
        format_target_unit_estimate(incremental_budget)
        if (incremental_budget is not None and incremental)
        else None
    )

    staged_batch_id: str | None = None
    staged_item_ids: list[str] = []
    staged_turns_set: set[int] = set()
    active_batch = state.get("batches", {}).get(target_key)
    if isinstance(active_batch, dict) and active_batch.get("status") == "staged":
        for item in active_batch.get("items", []):
            if not isinstance(item, dict) or item.get("source_key") != source_key:
                continue
            iid = item.get("item_id")
            if isinstance(iid, str) and iid:
                staged_item_ids.append(iid)
            for t in item.get("turns", []):
                staged_turns_set.add(int(t))
        if staged_item_ids or staged_turns_set:
            raw_bid = active_batch.get("batch_id")
            staged_batch_id = str(raw_bid) if raw_bid else None

    staged_turns = sorted(staged_turns_set)
    has_staged_from_source = bool(staged_item_ids or staged_turns)

    if has_staged_from_source:
        detail = f"已待附 {len(staged_turns)} 轮 · 查看"
        action = "view_staged"
        default_turns: list[int] = []
    elif not has_ledger_record and not has_in_flight:
        if avail:
            detail = f"从没给过 · 共 {len(avail)} 轮"
            action = "stage_new"
            default_turns = list(avail)
        else:
            detail = "暂无可发送轮次"
            action = "none"
            default_turns = []
    else:
        inc_part = ""
        if incremental:
            inc_range = format_turn_ranges_cn(incremental)
            inc_part = f"新增第 {inc_range} 轮还没给过它"
            if estimate_text:
                inc_part = f"{inc_part} · {estimate_text}"

        upg_part = (
            _format_upgradeable_part(upgradeable, upgradeable_details)
            if upgradeable
            else ""
        )

        if inc_part and upg_part:
            detail = f"{inc_part} · {upg_part}"
        elif inc_part:
            detail = inc_part
        elif upg_part:
            detail = f"无新增轮次 · {upg_part}"
        elif has_verifying_or_unconfirmed:
            detail = "有轮次正在核对中"
        elif not avail:
            detail = "暂无可发送轮次"
        else:
            detail = f"全部 {len(avail)} 轮已给过"

        if incremental:
            action = "stage_new"
        elif not avail and not has_verifying_or_unconfirmed:
            action = "none"
        else:
            action = "preview_only"
        default_turns = list(incremental)

    return {
        "detail": detail,
        "action": action,
        "has_staged_from_source": has_staged_from_source,
        "staged_batch_id": staged_batch_id,
        "staged_item_ids": staged_item_ids,
        "staged_turns": staged_turns,
        "incremental": incremental,
        "upgradeable": upgradeable,
        "delivered_full": delivered_full,
        "in_flight": in_flight,
        "has_ledger_record": has_ledger_record,
        "total_source_turns": len(avail),
        "default_turns": default_turns,
        "estimate_text": estimate_text,
    }
