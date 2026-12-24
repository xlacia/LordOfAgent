"""Manual card grouping, membership invariants, and batch-safe removal for LordOfAgent v2."""

from __future__ import annotations

import copy
from typing import Any, Sequence

from .schema import (
    is_term_target_key,
    make_card_id,
    parse_session_key,
    utc_now_iso,
)
from .state import StateStore

VALID_STAGED_POLICIES: tuple[str, ...] = ("refuse", "withdraw", "keep")
IN_FLIGHT_CLAIMED_STATUSES: frozenset[str] = frozenset({"verifying", "unconfirmed"})


class _CardRefusal(Exception):
    """Internal control-flow exception to abort a refused card mutation without touching disk."""

    def __init__(self, payload: dict[str, Any]) -> None:
        super().__init__(payload.get("message", "card operation refused"))
        self.payload = payload


def _normalize_card_orders_in_state(state: dict[str, Any]) -> list[dict[str, Any]]:
    raw_cards = state.setdefault("cards", [])
    indexed = [
        (int(card.get("order", idx)), idx, card)
        for idx, card in enumerate(raw_cards)
        if isinstance(card, dict)
    ]
    indexed.sort(key=lambda item: (item[0], item[1]))
    ordered = [item[2] for item in indexed]
    for pos, card in enumerate(ordered):
        card["order"] = pos
    state["cards"] = ordered
    return ordered


def _find_card(cards: Sequence[dict[str, Any]], card_id: str) -> tuple[int, dict[str, Any]] | None:
    for idx, card in enumerate(cards):
        if isinstance(card, dict) and card.get("card_id") == card_id:
            return idx, card
    return None


def find_card_for_member(state: dict[str, Any], member_key: str) -> dict[str, Any] | None:
    """Return the card record currently containing member_key, or None if uncarded."""
    for card in sorted(
        (c for c in state.get("cards", []) if isinstance(c, dict)),
        key=lambda c: int(c.get("order", 0)),
    ):
        members = card.get("members")
        if isinstance(members, list) and member_key in members:
            return card
    return None


def _normalize_member_key(state: dict[str, Any], member_key: str) -> str:
    if not isinstance(member_key, str):
        raise ValueError("member_key must be a string")
    clean = member_key.strip()
    if not clean:
        raise ValueError("member_key must not be empty")
    if parse_session_key(clean) is None and not is_term_target_key(clean):
        raise ValueError(
            f"Invalid member_key {member_key!r}; expected '<cli>:<session_id>' or 'term:<term_id>'"
        )
    if is_term_target_key(clean):
        tid = clean[5:]
        term = state.get("terminals", {}).get(tid)
        if (
            isinstance(term, dict)
            and term.get("closed") is False
            and term.get("binding_state") == "locked"
            and isinstance(term.get("session_key"), str)
            and term["session_key"] in state.get("sessions", {})
        ):
            return term["session_key"]
        if (
            not isinstance(term, dict)
            or term.get("closed") is not False
            or term.get("created_by_hub") is not True
            or term.get("binding_state") != "pending_first_turn"
            or term.get("session_key") is not None
        ):
            raise _CardRefusal(
                {
                    "ok": False,
                    "error": "invalid_card_member",
                    "message": f"Terminal {tid} is not eligible as a pending card member",
                    "member_key": clean,
                }
            )
        return clean

    sess = state.get("sessions", {}).get(clean)
    if not isinstance(sess, dict):
        raise _CardRefusal(
            {
                "ok": False,
                "error": "member_not_found",
                "message": f"Session not found: {clean}",
                "member_key": clean,
            }
        )
    return clean


def upgrade_card_term_member_in_state(
    state: dict[str, Any],
    *,
    term_id: str,
    session_key: str,
    now: str | None = None,
) -> bool:
    """Replace 'term:<term_id>' with session_key in-place while preserving one-card membership."""
    clean_tid = term_id.strip()
    if not clean_tid:
        return False
    term_member_key = f"term:{clean_tid}"
    cards = state.get("cards")
    if not isinstance(cards, list) or not cards:
        return False

    holder_card: dict[str, Any] | None = None
    for card in cards:
        if (
            isinstance(card, dict)
            and isinstance(card.get("members"), list)
            and term_member_key in card["members"]
        ):
            holder_card = card
            break

    if holder_card is None:
        return False

    ts = now or utc_now_iso()
    changed = False
    for card in cards:
        if not isinstance(card, dict) or not isinstance(card.get("members"), list):
            continue
        if card is holder_card:
            new_members: list[str] = []
            seen: set[str] = set()
            for member in card["members"]:
                resolved = session_key if member == term_member_key else member
                if resolved not in seen:
                    new_members.append(resolved)
                    seen.add(resolved)
            if new_members != card["members"]:
                card["members"] = new_members
                card["updated_at"] = ts
                changed = True
        elif session_key in card["members"]:
            card["members"] = [m for m in card["members"] if m != session_key]
            card["updated_at"] = ts
            changed = True
    return changed


def remove_card_term_member_in_state(
    state: dict[str, Any],
    *,
    term_id: str,
    now: str | None = None,
) -> bool:
    """Remove pending 'term:<term_id>' from any card when closed before binding."""
    clean_tid = term_id.strip()
    if not clean_tid:
        return False
    term_member_key = f"term:{clean_tid}"
    cards = state.get("cards")
    if not isinstance(cards, list) or not cards:
        return False

    ts = now or utc_now_iso()
    changed = False
    for card in cards:
        if (
            isinstance(card, dict)
            and isinstance(card.get("members"), list)
            and term_member_key in card["members"]
        ):
            card["members"] = [m for m in card["members"] if m != term_member_key]
            card["updated_at"] = ts
            changed = True
    return changed


def create_card(
    store: StateStore,
    *,
    name: str,
    note: str = "",
    collapsed: bool = False,
    card_id: str | None = None,
) -> dict[str, Any]:
    """Create a new card appended at the end of the ordered card list."""
    if not isinstance(name, str) or not name.strip():
        raise ValueError("Card name must not be empty")
    if not isinstance(note, str):
        raise ValueError("Card note must be a string")
    clean_name = name.strip()

    resolved_id: str | None = None
    if card_id is not None:
        if not isinstance(card_id, str) or not card_id.strip():
            raise ValueError("card_id must not be empty when provided")
        resolved_id = card_id.strip()

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        cards = _normalize_card_orders_in_state(state)
        cid = resolved_id or make_card_id()
        if _find_card(cards, cid) is not None:
            raise _CardRefusal(
                {
                    "ok": False,
                    "error": "duplicate_card_id",
                    "message": f"Card already exists: {cid}",
                }
            )
        now = utc_now_iso()
        new_card = {
            "card_id": cid,
            "name": clean_name,
            "note": note,
            "order": len(cards),
            "members": [],
            "collapsed": bool(collapsed),
            "created_at": now,
            "updated_at": now,
        }
        cards.append(new_card)
        _normalize_card_orders_in_state(state)
        return {
            "ok": True,
            "card": copy.deepcopy(new_card),
            "cards": copy.deepcopy(cards),
        }

    try:
        return store.mutate(_op)
    except _CardRefusal as refusal:
        return refusal.payload


def list_cards(store: StateStore) -> dict[str, Any]:
    """Return all cards sorted by order with contiguous 0..N-1 normalization."""
    state = store.load()
    cards = copy.deepcopy(_normalize_card_orders_in_state(state))
    return {"ok": True, "cards": cards, "count": len(cards)}


def rename_card(store: StateStore, *, card_id: str, name: str) -> dict[str, Any]:
    """Rename an existing card."""
    clean_id = card_id.strip() if isinstance(card_id, str) else ""
    if not clean_id:
        raise ValueError("card_id must not be empty")
    if not isinstance(name, str) or not name.strip():
        raise ValueError("Card name must not be empty")
    clean_name = name.strip()

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        cards = _normalize_card_orders_in_state(state)
        found = _find_card(cards, clean_id)
        if found is None:
            raise _CardRefusal(
                {
                    "ok": False,
                    "error": "card_not_found",
                    "message": f"Card not found: {clean_id}",
                }
            )
        _, card = found
        card["name"] = clean_name
        card["updated_at"] = utc_now_iso()
        return {"ok": True, "card": copy.deepcopy(card)}

    try:
        return store.mutate(_op)
    except _CardRefusal as refusal:
        return refusal.payload


def set_card_note(store: StateStore, *, card_id: str, note: str) -> dict[str, Any]:
    """Update the free-text local note on a card."""
    clean_id = card_id.strip() if isinstance(card_id, str) else ""
    if not clean_id:
        raise ValueError("card_id must not be empty")
    if not isinstance(note, str):
        raise ValueError("Card note must be a string")

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        cards = _normalize_card_orders_in_state(state)
        found = _find_card(cards, clean_id)
        if found is None:
            raise _CardRefusal(
                {
                    "ok": False,
                    "error": "card_not_found",
                    "message": f"Card not found: {clean_id}",
                }
            )
        _, card = found
        card["note"] = note
        card["updated_at"] = utc_now_iso()
        return {"ok": True, "card": copy.deepcopy(card)}

    try:
        return store.mutate(_op)
    except _CardRefusal as refusal:
        return refusal.payload


def set_card_collapsed(
    store: StateStore, *, card_id: str, collapsed: bool
) -> dict[str, Any]:
    """Set the collapsed state on a card."""
    clean_id = card_id.strip() if isinstance(card_id, str) else ""
    if not clean_id:
        raise ValueError("card_id must not be empty")
    if not isinstance(collapsed, bool):
        raise ValueError("collapsed must be a boolean")

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        cards = _normalize_card_orders_in_state(state)
        found = _find_card(cards, clean_id)
        if found is None:
            raise _CardRefusal(
                {
                    "ok": False,
                    "error": "card_not_found",
                    "message": f"Card not found: {clean_id}",
                }
            )
        _, card = found
        card["collapsed"] = collapsed
        card["updated_at"] = utc_now_iso()
        return {"ok": True, "card": copy.deepcopy(card)}

    try:
        return store.mutate(_op)
    except _CardRefusal as refusal:
        return refusal.payload


def reorder_card(
    store: StateStore,
    *,
    card_id: str,
    direction: str | None = None,
    order: int | None = None,
) -> dict[str, Any]:
    """Move a card up/down or to an explicit 0-based index and normalize 0..N-1."""
    clean_id = card_id.strip() if isinstance(card_id, str) else ""
    if not clean_id:
        raise ValueError("card_id must not be empty")
    if (direction is None) == (order is None):
        raise ValueError("Provide exactly one of direction or order")
    if direction is not None and direction not in ("up", "down"):
        raise ValueError(f"Invalid direction {direction!r}; expected 'up' or 'down'")
    if order is not None and (type(order) is not int or order < 0):
        raise ValueError("order must be a non-negative integer")

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        cards = _normalize_card_orders_in_state(state)
        found = _find_card(cards, clean_id)
        if found is None:
            raise _CardRefusal(
                {
                    "ok": False,
                    "error": "card_not_found",
                    "message": f"Card not found: {clean_id}",
                }
            )
        cur_idx, card = found
        if direction == "up":
            target_idx = max(0, cur_idx - 1)
        elif direction == "down":
            target_idx = min(len(cards) - 1, cur_idx + 1)
        else:
            target_idx = min(len(cards) - 1, int(order))  # type: ignore[arg-type]

        if target_idx != cur_idx:
            moved = cards.pop(cur_idx)
            cards.insert(target_idx, moved)
        now = utc_now_iso()
        for pos, entry in enumerate(cards):
            if entry.get("order") != pos or entry is card:
                entry["order"] = pos
                entry["updated_at"] = now
        return {
            "ok": True,
            "card": copy.deepcopy(card),
            "cards": copy.deepcopy(cards),
        }

    try:
        return store.mutate(_op)
    except _CardRefusal as refusal:
        return refusal.payload


def _assign_member_in_state(
    state: dict[str, Any], *, card_id: str, member_key: str
) -> dict[str, Any]:
    raw_cards = state.get("cards")
    if not isinstance(raw_cards, list) or _find_card(raw_cards, card_id) is None:
        raise _CardRefusal(
            {
                "ok": False,
                "error": "card_not_found",
                "message": f"Card not found: {card_id}",
            }
        )
    resolved_member = _normalize_member_key(state, member_key)
    cards = _normalize_card_orders_in_state(state)
    found = _find_card(cards, card_id)
    assert found is not None
    _, dest_card = found
    raw_clean_member = member_key.strip()
    stale_term_alias = (
        raw_clean_member
        if is_term_target_key(raw_clean_member) and resolved_member != raw_clean_member
        else None
    )

    now = utc_now_iso()
    if stale_term_alias:
        for c in cards:
            c_members = c.get("members")
            if isinstance(c_members, list) and stale_term_alias in c_members:
                c["members"] = [m for m in c_members if m != stale_term_alias]
                c["updated_at"] = now

    members = dest_card.setdefault("members", [])
    if resolved_member in members:
        return {
            "ok": True,
            "already_in_card": True,
            "moved_from_card_id": None,
            "moved_from_card_name": None,
            "member_key": resolved_member,
            "card": copy.deepcopy(dest_card),
        }

    moved_from_card_id: str | None = None
    moved_from_card_name: str | None = None
    for other in cards:
        if other is dest_card:
            continue
        other_members = other.get("members")
        if isinstance(other_members, list) and resolved_member in other_members:
            other["members"] = [m for m in other_members if m != resolved_member]
            other["updated_at"] = now
            moved_from_card_id = other["card_id"]
            moved_from_card_name = other["name"]

    members.append(resolved_member)
    dest_card["updated_at"] = now
    return {
        "ok": True,
        "already_in_card": False,
        "moved_from_card_id": moved_from_card_id,
        "moved_from_card_name": moved_from_card_name,
        "member_key": resolved_member,
        "card": copy.deepcopy(dest_card),
    }


def add_card_member(
    store: StateStore, *, card_id: str, member_key: str
) -> dict[str, Any]:
    """Add member_key to card_id, moving it atomically if already in another card."""
    clean_id = card_id.strip() if isinstance(card_id, str) else ""
    if not clean_id:
        raise ValueError("card_id must not be empty")
    if not isinstance(member_key, str) or not member_key.strip():
        raise ValueError("member_key must not be empty")

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        return _assign_member_in_state(state, card_id=clean_id, member_key=member_key)

    try:
        return store.mutate(_op)
    except _CardRefusal as refusal:
        return refusal.payload


def move_card_member(
    store: StateStore, *, member_key: str, to_card_id: str
) -> dict[str, Any]:
    """Move member_key to to_card_id (or add if uncarded) leaving batches attached."""
    clean_id = to_card_id.strip() if isinstance(to_card_id, str) else ""
    if not clean_id:
        raise ValueError("to_card_id must not be empty")
    if not isinstance(member_key, str) or not member_key.strip():
        raise ValueError("member_key must not be empty")

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        res = _assign_member_in_state(state, card_id=clean_id, member_key=member_key)
        res["to_card_id"] = clean_id
        return res

    try:
        return store.mutate(_op)
    except _CardRefusal as refusal:
        return refusal.payload


def _inspect_affected_batches(
    state: dict[str, Any], affected_members: Sequence[str]
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    affected_set = set(affected_members)
    staged_targets: list[dict[str, Any]] = []
    claimed_targets: list[dict[str, Any]] = []

    if not affected_set:
        return staged_targets, claimed_targets

    for tkey, batch in sorted(state.get("batches", {}).items()):
        if tkey not in affected_set or not isinstance(batch, dict):
            continue
        items = batch.get("items")
        if batch.get("status") == "staged" and isinstance(items, list) and items:
            staged_targets.append(
                {
                    "target_key": tkey,
                    "target_label": batch.get("target_label") or tkey,
                    "batch_id": batch.get("batch_id"),
                    "revision": int(batch.get("revision", 1)),
                    "item_count": len(items),
                    "items": copy.deepcopy(items),
                }
            )

    for loc_name in ("batches", "pending_receipts"):
        container = state.get(loc_name, {})
        for key, batch in container.items():
            if not isinstance(batch, dict):
                continue
            tkey = batch.get("target_key") or key
            if tkey not in affected_set:
                continue
            items = batch.get("items") if isinstance(batch.get("items"), list) else []
            has_claimed_status = batch.get("status") in IN_FLIGHT_CLAIMED_STATUSES or any(
                isinstance(it, dict) and it.get("item_status") in IN_FLIGHT_CLAIMED_STATUSES
                for it in items
            )
            if has_claimed_status:
                claimed_targets.append(
                    {
                        "target_key": tkey,
                        "target_label": batch.get("target_label") or tkey,
                        "batch_id": batch.get("batch_id"),
                        "status": batch.get("status"),
                        "item_count": len(items),
                        "items": copy.deepcopy(items),
                        "location": loc_name,
                    }
                )

    return staged_targets, claimed_targets


def _canonical_staged_batches(
    staged_targets: Sequence[dict[str, Any]],
) -> list[dict[str, Any]]:
    return [
        {
            "target_key": str(entry["target_key"]),
            "batch_id": entry.get("batch_id"),
            "revision": int(entry.get("revision", 1)),
        }
        for entry in sorted(staged_targets, key=lambda item: str(item["target_key"]))
    ]


def _normalize_expected_staged_batches(
    raw: Any,
) -> list[tuple[str, str, int]] | None:
    if raw is None:
        return None
    if not isinstance(raw, list):
        raise ValueError("expected_staged_batches must be a list")
    tuples: list[tuple[str, str, int]] = []
    for entry in raw:
        if not isinstance(entry, dict):
            raise ValueError("expected_staged_batches entries must be JSON objects")
        tkey = entry.get("target_key")
        bid = entry.get("batch_id")
        rev = entry.get("revision")
        if not isinstance(tkey, str) or not tkey.strip():
            raise ValueError("expected_staged_batches entry missing non-empty target_key")
        if not isinstance(bid, str) or not bid.strip():
            raise ValueError("expected_staged_batches entry missing non-empty batch_id")
        if type(rev) is not int or rev < 1:
            raise ValueError(
                "expected_staged_batches entry must have integer revision >= 1"
            )
        tuples.append((tkey.strip(), bid.strip(), rev))
    tuples.sort(key=lambda item: item[0])
    return tuples


def _normalize_expected_members(raw: Any) -> list[str] | None:
    if raw is None:
        return None
    if not isinstance(raw, list) or not all(
        isinstance(m, str) and m.strip() for m in raw
    ):
        raise ValueError("expected_members must be a list of non-empty strings")
    return [m.strip() for m in raw]


def _apply_staged_policy(
    state: dict[str, Any],
    *,
    card_id: str,
    staged_policy: str,
    staged_targets: list[dict[str, Any]],
    claimed_targets: list[dict[str, Any]],
    norm_expected_staged: list[tuple[str, str, int]] | None = None,
    norm_expected_members: list[str] | None = None,
    current_members: list[str] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    current_expected_staged = _canonical_staged_batches(staged_targets)
    if staged_policy in ("withdraw", "keep") and (
        norm_expected_staged is not None or norm_expected_members is not None
    ):
        current_tuples = [
            (
                str(entry["target_key"]),
                str(entry.get("batch_id") or ""),
                int(entry.get("revision", 1)),
            )
            for entry in current_expected_staged
        ]
        staged_mismatch = (
            norm_expected_staged is not None and current_tuples != norm_expected_staged
        )
        members_mismatch = (
            norm_expected_members is not None
            and list(current_members or []) != norm_expected_members
        )
        if staged_mismatch or members_mismatch:
            raise _CardRefusal(
                {
                    "ok": False,
                    "error": "batch_changed",
                    "message": "待附批次或卡片成员已发生变化，请重新确认",
                    "card_id": card_id,
                    "staged_targets": staged_targets,
                    "claimed_targets": claimed_targets,
                    "expected_staged_batches": current_expected_staged,
                    "expected_members": list(current_members)
                    if current_members is not None
                    else None,
                }
            )

    if staged_targets and staged_policy == "refuse":
        payload: dict[str, Any] = {
            "ok": False,
            "error": "staged_batches_present",
            "message": "受影响成员仍有待附批次，请确认撤销或保留后再操作",
            "card_id": card_id,
            "staged_targets": staged_targets,
            "claimed_targets": claimed_targets,
            "expected_staged_batches": current_expected_staged,
            "choices": ["withdraw", "keep", "cancel"],
        }
        if current_members is not None:
            payload["expected_members"] = list(current_members)
        raise _CardRefusal(payload)

    withdrawn_batches: list[dict[str, Any]] = []
    kept_staged_batches: list[dict[str, Any]] = []
    if staged_policy == "withdraw":
        batches = state.get("batches", {})
        for target_entry in staged_targets:
            tkey = target_entry["target_key"]
            cur = batches.get(tkey)
            if (
                isinstance(cur, dict)
                and cur.get("status") == "staged"
                and cur.get("batch_id") == target_entry.get("batch_id")
            ):
                batches.pop(tkey, None)
                withdrawn_batches.append(copy.deepcopy(target_entry))
    elif staged_policy == "keep":
        kept_staged_batches = copy.deepcopy(staged_targets)

    return withdrawn_batches, kept_staged_batches


def remove_card_member(
    store: StateStore,
    *,
    card_id: str,
    member_key: str,
    staged_policy: str = "refuse",
    expected_staged_batches: Sequence[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Remove member_key from card_id subject to staged_policy; preserve sessions and claimed batches."""
    if staged_policy not in VALID_STAGED_POLICIES:
        raise ValueError(
            f"Unsupported staged_policy {staged_policy!r}; expected one of {VALID_STAGED_POLICIES}"
        )
    clean_id = card_id.strip() if isinstance(card_id, str) else ""
    if not clean_id:
        raise ValueError("card_id must not be empty")
    if not isinstance(member_key, str) or not member_key.strip():
        raise ValueError("member_key must not be empty")
    clean_member = member_key.strip()
    norm_expected_staged = _normalize_expected_staged_batches(expected_staged_batches)

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        cards = _normalize_card_orders_in_state(state)
        found = _find_card(cards, clean_id)
        if found is None:
            raise _CardRefusal(
                {
                    "ok": False,
                    "error": "card_not_found",
                    "message": f"Card not found: {clean_id}",
                }
            )
        _, card = found
        members = card.get("members") or []
        if clean_member not in members:
            raise _CardRefusal(
                {
                    "ok": False,
                    "error": "member_not_in_card",
                    "message": f"Member {clean_member} is not in card {clean_id}",
                }
            )

        staged_targets, claimed_targets = _inspect_affected_batches(state, [clean_member])
        withdrawn_batches, kept_staged_batches = _apply_staged_policy(
            state,
            card_id=clean_id,
            staged_policy=staged_policy,
            staged_targets=staged_targets,
            claimed_targets=claimed_targets,
            norm_expected_staged=norm_expected_staged,
        )

        card["members"] = [m for m in members if m != clean_member]
        card["updated_at"] = utc_now_iso()
        return {
            "ok": True,
            "card_id": clean_id,
            "removed_member": clean_member,
            "staged_policy": staged_policy,
            "withdrawn_batches": withdrawn_batches,
            "kept_staged_batches": kept_staged_batches,
            "preserved_claimed_batches": claimed_targets,
            "card": copy.deepcopy(card),
        }

    try:
        return store.mutate(_op)
    except _CardRefusal as refusal:
        return refusal.payload


def delete_card(
    store: StateStore,
    *,
    card_id: str,
    staged_policy: str = "refuse",
    expected_staged_batches: Sequence[dict[str, Any]] | None = None,
    expected_members: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Delete card_id subject to staged_policy; preserve all session records and claimed batches."""
    if staged_policy not in VALID_STAGED_POLICIES:
        raise ValueError(
            f"Unsupported staged_policy {staged_policy!r}; expected one of {VALID_STAGED_POLICIES}"
        )
    clean_id = card_id.strip() if isinstance(card_id, str) else ""
    if not clean_id:
        raise ValueError("card_id must not be empty")
    norm_expected_staged = _normalize_expected_staged_batches(expected_staged_batches)
    norm_expected_members = _normalize_expected_members(expected_members)

    def _op(state: dict[str, Any]) -> dict[str, Any]:
        cards = _normalize_card_orders_in_state(state)
        found = _find_card(cards, clean_id)
        if found is None:
            raise _CardRefusal(
                {
                    "ok": False,
                    "error": "card_not_found",
                    "message": f"Card not found: {clean_id}",
                }
            )
        idx, card = found
        affected = list(card.get("members") or [])
        staged_targets, claimed_targets = _inspect_affected_batches(state, affected)
        withdrawn_batches, kept_staged_batches = _apply_staged_policy(
            state,
            card_id=clean_id,
            staged_policy=staged_policy,
            staged_targets=staged_targets,
            claimed_targets=claimed_targets,
            norm_expected_staged=norm_expected_staged,
            norm_expected_members=norm_expected_members,
            current_members=affected,
        )

        deleted_card = cards.pop(idx)
        _normalize_card_orders_in_state(state)
        return {
            "ok": True,
            "card_id": clean_id,
            "deleted_card": copy.deepcopy(deleted_card),
            "staged_policy": staged_policy,
            "withdrawn_batches": withdrawn_batches,
            "kept_staged_batches": kept_staged_batches,
            "preserved_claimed_batches": claimed_targets,
            "cards": copy.deepcopy(cards),
        }

    try:
        return store.mutate(_op)
    except _CardRefusal as refusal:
        return refusal.payload
