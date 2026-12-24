"""Transcript readers and marker lookup for Claude, Codex, and agy."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile
import time
from typing import Any, Mapping, Sequence

from .schema import (
    MARKER_PREFIX,
    SUPPORTED_CLIS,
    extract_marker_id,
    validate_cli,
)

_SYSTEM_REMINDER_RE = re.compile(
    r"<system-reminder>.*?</system-reminder>", re.DOTALL | re.IGNORECASE
)
_AGY_USER_REQUEST_RE = re.compile(
    r"<USER_REQUEST>\r?\n?(.*?)\r?\n?</USER_REQUEST>", re.DOTALL
)
_CODEX_SYSTEM_PREFIXES = (
    "# AGENTS.md instructions",
    "<environment_context>",
    "<permissions instructions>",
    "<user_instructions>",
    "<collaboration_mode>",
)


@dataclass
class VisibleTurn:
    """One visible user+assistant exchange extracted from a native transcript."""

    turn: int
    user_text: str
    assistant_text: str
    timestamp: str | None = None
    turn_id: str | None = None
    raw_entries: list[dict[str, Any]] = field(default_factory=list)
    turn_fingerprint: str | None = None


def compute_turn_fingerprint(cli: str, native_key: str, user_text: str) -> str:
    """Compute a deterministic per-turn fingerprint '<native_key>|<sha256_16>'."""
    del cli  # Reserved for caller clarity; native_key already encodes CLI-specific key.
    digest = hashlib.sha256(
        user_text.encode("utf-8", errors="replace")
    ).hexdigest()[:16]
    return f"{native_key}|{digest}"


@dataclass
class MarkerMatch:
    """Result of searching a target transcript for a Hub item marker."""

    found: bool
    item_id: str
    marker: str
    turn_number: int | None = None
    turn_id: str | None = None
    line_number: int | None = None


class _ScanTurnCount(int):
    """Integer visible-turn count carrying active-branch fingerprints and IDs."""

    def __new__(
        cls,
        value: int,
        *,
        turn_fingerprints: list[str] | None = None,
        turn_ids: list[str | None] | None = None,
    ) -> _ScanTurnCount:
        obj = super().__new__(cls, value)
        obj.turn_fingerprints = list(turn_fingerprints or [])
        obj.turn_ids = list(turn_ids or [])
        return obj


class TranscriptTurnList(list):
    """List of VisibleTurn items with optional transcript metadata."""

    def __init__(
        self,
        turns: list[VisibleTurn] | None = None,
        *,
        compact_boundaries: list[str] | None = None,
        earlier_history_missing: bool = False,
    ) -> None:
        super().__init__(turns or [])
        self.compact_boundaries: list[str] = list(compact_boundaries or [])
        self.earlier_history_missing: bool = bool(earlier_history_missing)

    @property
    def turn_fingerprints(self) -> list[str]:
        return [
            t.turn_fingerprint
            if isinstance(t.turn_fingerprint, str) and t.turn_fingerprint
            else compute_turn_fingerprint("", f"idx:{t.turn}", t.user_text)
            for t in self
        ]


_HUB_ATTACHMENT_LINE2_PREFIXES = (
    "[引用资料 · 来自会话 ",
    "[独立审查题目 · 来自会话 ",
)


def _is_hub_attachment_block(text: str) -> bool:
    if not text.startswith(MARKER_PREFIX):
        return False
    lines = text.splitlines()
    if len(lines) < 2:
        return False
    line2 = lines[1].lstrip()
    return any(line2.startswith(prefix) for prefix in _HUB_ATTACHMENT_LINE2_PREFIXES)


def _iter_jsonl_records_from_lines(
    raw_lines: Sequence[str],
) -> list[tuple[int, dict[str, Any]]]:
    """Parse JSONL lines into (1-based line_no, dict) ignoring blank or partial lines."""
    records: list[tuple[int, dict[str, Any]]] = []
    for line_no, raw_line in enumerate(raw_lines, start=1):
        stripped = raw_line.strip()
        if not stripped:
            continue
        try:
            obj = json.loads(stripped)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict):
            records.append((line_no, obj))
    return records


def _iter_jsonl_records(path: Path) -> list[tuple[int, dict[str, Any]]]:
    """Read UTF-8 JSONL lines, ignoring blank or incomplete non-JSON lines."""
    with open(path, "r", encoding="utf-8", errors="replace") as fh:
        return _iter_jsonl_records_from_lines(fh.readlines())


def _strip_claude_user_text_block(text: str) -> str:
    """Strip <system-reminder> wrappers and drop Hub attachment blocks."""
    cleaned = _SYSTEM_REMINDER_RE.sub("", text).strip()
    if not cleaned:
        return ""
    if _is_hub_attachment_block(cleaned):
        return ""
    if cleaned.lower().startswith("<system-reminder>"):
        return ""
    return cleaned


def _extract_claude_user_text(rec: dict[str, Any]) -> str:
    if rec.get("type") != "user":
        return ""
    if rec.get("isMeta") or rec.get("isCompactSummary") or rec.get("isSidechain"):
        return ""
    msg = rec.get("message")
    content = msg.get("content") if isinstance(msg, dict) else rec.get("content")
    if isinstance(content, str):
        return _strip_claude_user_text_block(content)
    if isinstance(content, list):
        parts: list[str] = []
        for block in content:
            if not isinstance(block, dict) or block.get("type") != "text":
                continue
            raw_text = block.get("text")
            if not isinstance(raw_text, str):
                continue
            cleaned = _strip_claude_user_text_block(raw_text)
            if cleaned:
                parts.append(cleaned)
        return "\n".join(parts).strip()
    return ""


def _extract_claude_assistant_text(rec: dict[str, Any]) -> tuple[str | None, str]:
    msg = rec.get("message")
    msg_id = msg.get("id") if isinstance(msg, dict) else None
    content = msg.get("content") if isinstance(msg, dict) else rec.get("content")
    if isinstance(content, str):
        return (str(msg_id) if msg_id else None), content.strip()
    if isinstance(content, list):
        parts: list[str] = []
        for block in content:
            if not isinstance(block, dict) or block.get("type") != "text":
                continue
            txt = block.get("text")
            if isinstance(txt, str) and txt.strip():
                parts.append(txt.strip())
        return (str(msg_id) if msg_id else None), "\n".join(parts).strip()
    return (str(msg_id) if msg_id else None), ""


def _is_nonzero_uuid(val: Any) -> bool:
    if not isinstance(val, str):
        return False
    clean = val.strip()
    if not clean:
        return False
    return bool(clean.replace("-", "").strip("0"))


def _claude_parent_uuid(rec: dict[str, Any]) -> str | None:
    p_uid = rec.get("parentUuid")
    if isinstance(p_uid, str) and p_uid.strip():
        return p_uid.strip()
    if (
        p_uid is None
        and rec.get("type") == "system"
        and rec.get("subtype") in ("compact_boundary", "microcompact_boundary")
    ):
        l_uid = rec.get("logicalParentUuid")
        if isinstance(l_uid, str) and l_uid.strip():
            return l_uid.strip()
    return None


def _extract_claude_active_records(
    records: Sequence[tuple[int, dict[str, Any]]],
) -> list[tuple[int, dict[str, Any]]]:
    """Extract chronological active-branch records from a Claude uuid/parentUuid tree."""
    by_uuid: dict[str, tuple[int, dict[str, Any]]] = {}
    parent_children_seen: set[str] = set()
    last_tree_idx = -1
    last_tree_uuid: str | None = None
    has_parent_field = False
    resolved_parent_edges = 0
    has_null_root = False

    for idx, (line_no, rec) in enumerate(records):
        if rec.get("isSidechain"):
            continue
        uid = rec.get("uuid")
        if isinstance(uid, str) and uid.strip():
            clean_uid = uid.strip()
            by_uuid[clean_uid] = (line_no, rec)
            last_tree_idx = idx
            last_tree_uuid = clean_uid
            if "parentUuid" in rec or "logicalParentUuid" in rec:
                has_parent_field = True

    if not by_uuid or not has_parent_field:
        return [(ln, r) for ln, r in records if not r.get("isSidechain")]

    for _, rec in by_uuid.values():
        parent_id = _claude_parent_uuid(rec)
        if parent_id is not None:
            parent_children_seen.add(parent_id)
            if parent_id in by_uuid:
                resolved_parent_edges += 1
        elif rec.get("parentUuid") is None and "parentUuid" in rec:
            has_null_root = True

    if resolved_parent_edges == 0 and not has_null_root and len(by_uuid) > 1:
        return [(ln, r) for ln, r in records if not r.get("isSidechain")]

    assert last_tree_uuid is not None
    last_tree_ancestors: set[str] = set()
    cur: str | None = last_tree_uuid
    while cur and cur not in last_tree_ancestors:
        last_tree_ancestors.add(cur)
        entry = by_uuid.get(cur)
        if entry is None:
            break
        cur = _claude_parent_uuid(entry[1])

    active_leaf = last_tree_uuid
    for idx in range(len(records) - 1, last_tree_idx, -1):
        _, rec = records[idx]
        if rec.get("type") != "last-prompt":
            continue
        cand = rec.get("leafUuid")
        if (
            _is_nonzero_uuid(cand)
            and str(cand).strip() in by_uuid
            and str(cand).strip() not in last_tree_ancestors
        ):
            active_leaf = str(cand).strip()
        break

    chain: list[tuple[int, dict[str, Any]]] = []
    visited: set[str] = set()
    cur = active_leaf
    while cur and cur not in visited:
        visited.add(cur)
        entry = by_uuid.get(cur)
        if entry is None:
            break
        chain.append(entry)
        cur = _claude_parent_uuid(entry[1])

    chain.reverse()
    active_uuids = {
        str(r["uuid"]).strip()
        for _, r in chain
        if isinstance(r.get("uuid"), str) and r["uuid"].strip()
    }
    leaf_line_no = by_uuid[active_leaf][0]

    sidecar_meta: list[tuple[int, dict[str, Any]]] = []
    for line_no, rec in records:
        if rec.get("isSidechain") or rec.get("isCompactSummary"):
            continue
        if rec.get("type") != "user" or rec.get("isMeta") is not True:
            continue
        uid = rec.get("uuid")
        if not isinstance(uid, str) or not uid.strip():
            continue
        clean_uid = uid.strip()
        if clean_uid in active_uuids or clean_uid in parent_children_seen:
            continue
        p_uid = rec.get("parentUuid")
        if (
            isinstance(p_uid, str)
            and p_uid.strip() in active_uuids
            and line_no <= leaf_line_no
        ):
            sidecar_meta.append((line_no, rec))

    if sidecar_meta:
        combined = chain + sidecar_meta
        combined.sort(key=lambda item: item[0])
        return combined
    return chain


def read_claude_compact_boundaries(path: str | Path) -> list[str]:
    """Return timestamps of active-branch system/compact_boundary records in a Claude JSONL file."""
    records = _extract_claude_active_records(_iter_jsonl_records(Path(path)))
    boundaries: list[str] = []
    for _, rec in records:
        if rec.get("type") == "system" and rec.get("subtype") == "compact_boundary":
            ts = rec.get("timestamp")
            boundaries.append(str(ts) if ts is not None else "")
    return boundaries


def _parse_claude_records(
    records: Sequence[tuple[int, dict[str, Any]]],
) -> TranscriptTurnList:
    active_records = _extract_claude_active_records(records)
    turns: list[VisibleTurn] = []
    compact_boundaries: list[str] = []

    current_turn: VisibleTurn | None = None
    msg_text_order: list[str] = []
    msg_text_chunks: dict[str, list[str]] = {}

    def _finalize_current() -> None:
        nonlocal current_turn, msg_text_order, msg_text_chunks
        if current_turn is None:
            return
        final_assistant = ""
        for key in reversed(msg_text_order):
            joined = "\n".join(msg_text_chunks[key]).strip()
            if joined:
                final_assistant = joined
                break
        current_turn.assistant_text = final_assistant
        turns.append(current_turn)
        current_turn = None
        msg_text_order = []
        msg_text_chunks = {}

    for idx, (_, rec) in enumerate(active_records):
        rec_type = rec.get("type")
        if rec_type == "system" and rec.get("subtype") == "compact_boundary":
            ts = rec.get("timestamp")
            compact_boundaries.append(str(ts) if ts is not None else "")

        user_text = _extract_claude_user_text(rec)
        if user_text:
            _finalize_current()
            turn_id = rec.get("uuid")
            tid_str = str(turn_id) if turn_id is not None else None
            ts = rec.get("timestamp")
            turn_num = len(turns) + 1
            current_turn = VisibleTurn(
                turn=turn_num,
                user_text=user_text,
                assistant_text="",
                timestamp=str(ts) if ts is not None else None,
                turn_id=tid_str,
                raw_entries=[rec],
                turn_fingerprint=compute_turn_fingerprint(
                    "claude", tid_str or f"idx:{turn_num}", user_text
                ),
            )
            continue

        if current_turn is not None:
            current_turn.raw_entries.append(rec)
            if rec_type == "assistant" and not rec.get("isSidechain"):
                msg_id, text = _extract_claude_assistant_text(rec)
                if text:
                    group_key = msg_id if msg_id else f"_rec_{idx}"
                    if group_key not in msg_text_chunks:
                        msg_text_order.append(group_key)
                        msg_text_chunks[group_key] = []
                    msg_text_chunks[group_key].append(text)

    _finalize_current()
    return TranscriptTurnList(turns, compact_boundaries=compact_boundaries)


def read_claude_transcript(path: str | Path) -> TranscriptTurnList:
    """Read visible turns and compact boundary timestamps from a Claude JSONL file."""
    return _parse_claude_records(_iter_jsonl_records(Path(path)))


def _strip_marker_lines(text: str) -> str:
    stripped = text.strip()
    if not stripped or _is_hub_attachment_block(stripped):
        return ""
    return stripped


def _extract_codex_record_turn_id(rec: dict[str, Any]) -> str | None:
    payload = rec.get("payload")
    if not isinstance(payload, dict):
        return None
    if isinstance(payload.get("turn_id"), str) and payload["turn_id"]:
        return payload["turn_id"]
    meta = payload.get("internal_chat_message_metadata_passthrough")
    if isinstance(meta, dict) and isinstance(meta.get("turn_id"), str) and meta["turn_id"]:
        return meta["turn_id"]
    return None


def _is_codex_user_message_event(rec: dict[str, Any]) -> bool:
    if rec.get("type") != "event_msg":
        return False
    payload = rec.get("payload")
    if not isinstance(payload, dict) or payload.get("type") != "item_completed":
        return False
    item = payload.get("item")
    return isinstance(item, dict) and item.get("type") == "UserMessage"


def _extract_codex_user_event_text(rec: dict[str, Any]) -> str:
    item = rec["payload"]["item"]
    content = item.get("content")
    if isinstance(content, str):
        return _strip_marker_lines(content)
    if isinstance(content, list):
        parts: list[str] = []
        for blk in content:
            if not isinstance(blk, dict):
                continue
            if blk.get("type") in ("text", "input_text"):
                txt = blk.get("text")
                if isinstance(txt, str):
                    cleaned = _strip_marker_lines(txt)
                    if cleaned:
                        parts.append(cleaned)
        return "\n".join(parts).strip()
    return ""


def _is_codex_user_response_item(rec: dict[str, Any]) -> bool:
    if rec.get("type") != "response_item":
        return False
    payload = rec.get("payload")
    if not isinstance(payload, dict):
        return False
    if payload.get("type") != "message" or payload.get("role") != "user":
        return False
    meta = payload.get("internal_chat_message_metadata_passthrough")
    if isinstance(meta, dict) and "content_item_kinds" in meta:
        kinds = meta.get("content_item_kinds")
        if isinstance(kinds, list):
            return "user.text" in kinds
    return True


def _extract_codex_response_text(payload: dict[str, Any], *, skip_system_wrappers: bool = False) -> str:
    content = payload.get("content")
    parts: list[str] = []
    if isinstance(content, str):
        txt = _strip_marker_lines(content)
        if txt and not (skip_system_wrappers and txt.lstrip().startswith(_CODEX_SYSTEM_PREFIXES)):
            parts.append(txt)
    elif isinstance(content, list):
        for blk in content:
            if not isinstance(blk, dict):
                continue
            if blk.get("type") in ("input_text", "output_text", "text"):
                txt = blk.get("text")
                if not isinstance(txt, str):
                    continue
                cleaned = _strip_marker_lines(txt)
                if not cleaned:
                    continue
                if skip_system_wrappers and cleaned.lstrip().startswith(_CODEX_SYSTEM_PREFIXES):
                    continue
                parts.append(cleaned)
    return "\n".join(parts).strip()


def _extract_codex_agent_event_text(rec: dict[str, Any]) -> tuple[str, str | None]:
    payload = rec.get("payload")
    if not isinstance(payload, dict) or payload.get("type") != "item_completed":
        return "", None
    item = payload.get("item")
    if not isinstance(item, dict) or item.get("type") != "AgentMessage":
        return "", None
    phase = item.get("phase")
    parts: list[str] = []
    for blk in item.get("content") or []:
        if isinstance(blk, dict) and isinstance(blk.get("text"), str):
            txt = blk["text"].strip()
            if txt:
                parts.append(txt)
    return "\n".join(parts).strip(), (str(phase) if phase is not None else None)


def _iter_codex_records_with_offsets(
    path: Path,
) -> list[tuple[int, int, dict[str, Any]]]:
    """Read Codex JSONL returning (1-based line_no, start_byte_offset, dict)."""
    entries: list[tuple[int, int, dict[str, Any]]] = []
    offset = 0
    with open(path, "rb") as fh:
        for line_no, raw_line in enumerate(fh, start=1):
            line_start = offset
            offset += len(raw_line)
            stripped = raw_line.strip()
            if not stripped:
                continue
            try:
                obj = json.loads(stripped.decode("utf-8", errors="replace"))
            except json.JSONDecodeError:
                continue
            if isinstance(obj, dict):
                entries.append((line_no, line_start, obj))
    return entries


def _matches_codex_thread_filename(path: Path, thread_id: str) -> bool:
    name = path.name
    return (
        name.endswith(f"-{thread_id}.jsonl")
        or name.endswith(f"_{thread_id}.jsonl")
        or name == f"{thread_id}.jsonl"
    )


_UUIDV7_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
)


def read_account_usage_files_enabled(
    config_dir: str | Path | None = None,
    *,
    env: Mapping[str, str] | None = None,
) -> bool:
    """Return True iff profile.privacy.readAccountUsageFiles is enabled (fail-closed False).

    Never reads the live OS known-folder config in test mode when no explicit config_dir
    or LORDOFAGENT_CONFIG_DIR is provided.
    """
    em = os.environ if env is None else env
    explicit_cfg = (
        str(config_dir).strip()
        if config_dir is not None and str(config_dir).strip()
        else ""
    )
    if not explicit_cfg:
        for k, v in em.items():
            if k.upper() == "LORDOFAGENT_CONFIG_DIR" and str(v).strip():
                explicit_cfg = str(v).strip()
                break
    if not explicit_cfg:
        for k, v in em.items():
            if k.upper() in ("LORDOFAGENT_TEST_MODE", "LOA_TEST_HARNESS"):
                if str(v).strip().lower() in ("1", "true", "yes", "on"):
                    return False
    try:
        from .config import load_config_bundle

        bundle = load_config_bundle(config_dir=explicit_cfg or None)
        priv = (bundle.get("profile") or {}).get("privacy")
        return bool(isinstance(priv, Mapping) and priv.get("readAccountUsageFiles", False))
    except Exception:
        return False


def _codex_uuidv7_utc_date(thread_id: str) -> date | None:
    """Extract the UTC calendar date embedded in a UUIDv7 thread ID, or None."""
    clean = thread_id.strip().lower() if isinstance(thread_id, str) else ""
    if not _UUIDV7_RE.match(clean):
        return None
    hex_digits = clean.replace("-", "")
    ts_ms = int(hex_digits[:12], 16)
    # Sanity range: 2000-01-01 .. 2150-01-01 UTC
    if ts_ms < 946684800000 or ts_ms > 5680281600000:
        return None
    try:
        return datetime.fromtimestamp(ts_ms / 1000.0, tz=timezone.utc).date()
    except (OverflowError, OSError, ValueError):
        return None


def _scan_dir_for_codex_thread(
    directory: Path,
    clean_tid: str,
    *,
    exclude_real_path: str | None = None,
) -> Path | None:
    """Scan direct regular files inside one directory (non-recursive) for clean_tid."""
    if not directory.is_dir():
        return None
    valid: list[Path] = []
    try:
        with os.scandir(directory) as it:
            for entry in it:
                try:
                    if not entry.is_file(follow_symlinks=True):
                        continue
                except OSError:
                    continue
                if clean_tid not in entry.name or not entry.name.lower().endswith(".jsonl"):
                    continue
                cand = Path(entry.path)
                if not _matches_codex_thread_filename(cand, clean_tid):
                    continue
                if exclude_real_path:
                    try:
                        cand_real = os.path.normcase(os.path.realpath(str(cand)))
                    except OSError:
                        cand_real = os.path.normcase(os.path.abspath(str(cand)))
                    if cand_real == exclude_real_path:
                        continue
                valid.append(cand)
    except OSError:
        return None
    if not valid:
        return None
    valid.sort(key=lambda p: str(p))
    return valid[0]


def find_codex_rollout_in_day_folders(
    sessions_dir: Path,
    thread_id: str,
    *,
    exclude_real_path: str | None = None,
    skip_dirs: set[str] | None = None,
) -> Path | None:
    """Look up a Codex rollout file ONLY in the UUIDv7 timestamp day folders (±1 day). No recursion."""
    clean_tid = thread_id.strip() if isinstance(thread_id, str) else ""
    if (
        not clean_tid
        or "/" in clean_tid
        or "\\" in clean_tid
        or ".." in clean_tid
        or "\x00" in clean_tid
    ):
        return None
    utc_day = _codex_uuidv7_utc_date(clean_tid)
    if utc_day is None or not sessions_dir.is_dir():
        return None
    for delta_days in (0, -1, 1):
        day = utc_day + timedelta(days=delta_days)
        day_dir = sessions_dir / f"{day.year:04d}" / f"{day.month:02d}" / f"{day.day:02d}"
        if skip_dirs is not None:
            dk = os.path.normcase(os.path.abspath(str(day_dir)))
            if dk in skip_dirs:
                continue
        hit = _scan_dir_for_codex_thread(
            day_dir, clean_tid, exclude_real_path=exclude_real_path
        )
        if hit is not None:
            return hit
    return None


def _derive_codex_date_roots(current_path: Path, stop_roots: set[str]) -> list[Path]:
    """Derive candidate YYYY/MM/DD root directories from current_path without listing any directory."""
    roots: list[Path] = []
    seen: set[str] = set()

    def _add(p: Path) -> None:
        if p == p.parent:
            return
        try:
            real_k = os.path.normcase(os.path.realpath(str(p)))
        except OSError:
            real_k = os.path.normcase(os.path.abspath(str(p)))
        if real_k in stop_roots or real_k in seen:
            return
        seen.add(real_k)
        roots.append(p)

    parents = list(current_path.parents)
    # Match .../YYYY/MM/DD/<file>.jsonl layout lexically without touching disk
    if (
        len(parents) >= 4
        and len(parents[0].name) == 2 and parents[0].name.isdigit()
        and len(parents[1].name) == 2 and parents[1].name.isdigit()
        and len(parents[2].name) == 4 and parents[2].name.isdigit()
    ):
        _add(parents[3])

    for anc in parents[:4]:
        if anc == anc.parent:
            break
        try:
            anc_real = os.path.normcase(os.path.realpath(str(anc)))
        except OSError:
            break
        if anc_real in stop_roots:
            break
        if anc.name.lower() == "sessions":
            _add(anc)
            break

    return roots


def _find_codex_ancestor_file(
    current_path: Path,
    thread_id: str,
    *,
    allow_recursive_search: bool = False,
    lookup_budget: dict[str, Any] | None = None,
) -> Path | None:
    clean_tid = thread_id.strip() if isinstance(thread_id, str) else ""
    if (
        not clean_tid
        or "/" in clean_tid
        or "\\" in clean_tid
        or ".." in clean_tid
        or "\x00" in clean_tid
    ):
        return None

    try:
        cur_real = os.path.normcase(os.path.realpath(str(current_path)))
    except OSError:
        cur_real = os.path.normcase(os.path.abspath(str(current_path)))

    # 1. Always check the known file's own folder (non-recursive).
    parent = current_path.parent
    checked_dirs: set[str] = {os.path.normcase(os.path.abspath(str(parent)))}
    hit = _scan_dir_for_codex_thread(parent, clean_tid, exclude_real_path=cur_real)
    if hit is not None:
        return hit

    stop_roots = {
        os.path.normcase(os.path.realpath(str(Path(tempfile.gettempdir())))),
        os.path.normcase(os.path.realpath(str(Path.home()))),
    }

    # 2. Check ONLY the ancestor UUIDv7 timestamp day folders (±1 day for time zones). No recursion.
    date_roots = _derive_codex_date_roots(current_path, stop_roots)
    for root_dir in date_roots:
        hit = find_codex_rollout_in_day_folders(
            root_dir,
            clean_tid,
            exclude_real_path=cur_real,
            skip_dirs=checked_dirs,
        )
        if hit is not None:
            return hit

    # 3. Recursive search stays strictly opt-in (privacy.readAccountUsageFiles) with discovery budget.
    if not allow_recursive_search:
        return None

    from .usage import _find_codex_rollout_by_sid, _new_lookup_budget

    budget = lookup_budget if lookup_budget is not None else _new_lookup_budget(non_blocking=True)
    recursive_roots: list[Path] = []
    seen_roots: set[str] = set()

    def _add_rec_root(p: Path) -> None:
        if not p.is_dir():
            return
        try:
            rk = os.path.normcase(os.path.realpath(str(p)))
        except OSError:
            rk = os.path.normcase(os.path.abspath(str(p)))
        if rk in stop_roots or rk in seen_roots:
            return
        seen_roots.add(rk)
        recursive_roots.append(p)

    for root_dir in date_roots:
        _add_rec_root(root_dir)

    for anc in list(current_path.parents)[1:5]:
        try:
            anc_real = os.path.normcase(os.path.realpath(str(anc)))
        except OSError:
            break
        if anc == anc.parent or anc_real in stop_roots:
            break
        if anc.name.lower() == "sessions":
            _add_rec_root(anc)
            break
        sessions_sub = anc / "sessions"
        if sessions_sub.is_dir():
            _add_rec_root(sessions_sub)
        try:
            has_date_sub = any(
                child.is_dir() and child.name.isdigit() and len(child.name) == 4
                for child in anc.iterdir()
            )
            if has_date_sub:
                _add_rec_root(anc)
        except OSError:
            pass

    env_codex_home = os.environ.get("CODEX_HOME", "").strip()
    if env_codex_home:
        _add_rec_root(Path(os.path.expanduser(env_codex_home)) / "sessions")

    for rroot in recursive_roots:
        if budget.get("exhausted"):
            break
        hit = _find_codex_rollout_by_sid(
            rroot,
            clean_tid,
            lookup_budget=budget,
            exclude_real_path=cur_real,
        )
        if hit is not None:
            return hit

    return None


def _extract_codex_history_base(
    entries: Sequence[tuple[int, int, dict[str, Any]]],
) -> dict[str, Any] | None:
    for _, _, rec in entries:
        if rec.get("type") == "session_meta":
            payload = rec.get("payload")
            if isinstance(payload, dict) and isinstance(payload.get("history_base"), dict):
                return payload["history_base"]
            return None
    return None


def _load_codex_ancestor_sliced(
    path: Path,
    *,
    end_ordinal_exclusive: Any,
    end_byte_offset: Any,
    depth: int,
    seen: set[str],
    allow_recursive_search: bool = False,
    lookup_budget: dict[str, Any] | None = None,
    status_out: dict[str, Any] | None = None,
) -> list[tuple[bool, int, dict[str, Any]]]:
    if depth >= 32 or not path.exists():
        if status_out is not None:
            status_out["earlier_history_missing"] = True
        return []
    try:
        real_p = os.path.normcase(os.path.realpath(str(path)))
    except OSError:
        real_p = os.path.normcase(os.path.abspath(str(path)))
    if real_p in seen:
        return []
    seen.add(real_p)

    try:
        own_entries = _iter_codex_records_with_offsets(path)
    except OSError:
        if status_out is not None:
            status_out["earlier_history_missing"] = True
        return []

    end_ord = (
        end_ordinal_exclusive
        if type(end_ordinal_exclusive) is int
        else None
    )
    end_byte = end_byte_offset if type(end_byte_offset) is int else None

    earlier_records: list[tuple[bool, int, dict[str, Any]]] = []
    hb = _extract_codex_history_base(own_entries)
    if isinstance(hb, dict) and isinstance(hb.get("thread_id"), str):
        parent_path = _find_codex_ancestor_file(
            path,
            hb["thread_id"],
            allow_recursive_search=allow_recursive_search,
            lookup_budget=lookup_budget,
        )
        if parent_path is not None:
            earlier_records = _load_codex_ancestor_sliced(
                parent_path,
                end_ordinal_exclusive=hb.get("end_ordinal_exclusive"),
                end_byte_offset=hb.get("end_byte_offset"),
                depth=depth + 1,
                seen=seen,
                allow_recursive_search=allow_recursive_search,
                lookup_budget=lookup_budget,
                status_out=status_out,
            )
            if end_ord is not None:
                earlier_records = [
                    item
                    for item in earlier_records
                    if type(item[2].get("ordinal")) is not int
                    or item[2]["ordinal"] < end_ord
                ]
        elif status_out is not None:
            status_out["earlier_history_missing"] = True

    has_ordinals = any(type(rec.get("ordinal")) is int for _, _, rec in own_entries)
    own_sliced: list[tuple[bool, int, dict[str, Any]]] = []
    for line_no, byte_offset, rec in own_entries:
        if end_ord is not None and has_ordinals:
            ord_val = rec.get("ordinal")
            if type(ord_val) is int:
                if ord_val < end_ord:
                    own_sliced.append((False, line_no, rec))
            elif end_byte is not None and byte_offset < end_byte:
                own_sliced.append((False, line_no, rec))
        elif end_byte is not None:
            if byte_offset < end_byte:
                own_sliced.append((False, line_no, rec))
        else:
            own_sliced.append((False, line_no, rec))

    return earlier_records + own_sliced


def _resolve_codex_active_records(
    path: Path,
    *,
    allow_recursive_search: bool = False,
    lookup_budget: dict[str, Any] | None = None,
    status_out: dict[str, Any] | None = None,
) -> list[tuple[bool, int, dict[str, Any]]]:
    """Load Codex active records tagged as (is_terminal_segment, line_no, rec)."""
    own_entries = _iter_codex_records_with_offsets(path)
    try:
        real_p = os.path.normcase(os.path.realpath(str(path)))
    except OSError:
        real_p = os.path.normcase(os.path.abspath(str(path)))
    seen: set[str] = {real_p}

    ancestor_records: list[tuple[bool, int, dict[str, Any]]] = []
    hb = _extract_codex_history_base(own_entries)
    if isinstance(hb, dict) and isinstance(hb.get("thread_id"), str):
        anc_path = _find_codex_ancestor_file(
            path,
            hb["thread_id"],
            allow_recursive_search=allow_recursive_search,
            lookup_budget=lookup_budget,
        )
        if anc_path is not None:
            ancestor_records = _load_codex_ancestor_sliced(
                anc_path,
                end_ordinal_exclusive=hb.get("end_ordinal_exclusive"),
                end_byte_offset=hb.get("end_byte_offset"),
                depth=1,
                seen=seen,
                allow_recursive_search=allow_recursive_search,
                lookup_budget=lookup_budget,
                status_out=status_out,
            )
        elif status_out is not None:
            status_out["earlier_history_missing"] = True

    terminal_records = [(True, ln, rec) for ln, _, rec in own_entries]
    return ancestor_records + terminal_records


def _parse_codex_records(
    records: Sequence[tuple[int, dict[str, Any]]],
) -> TranscriptTurnList:
    um_turn_ids: set[str] = set()
    for _, rec in records:
        if _is_codex_user_message_event(rec):
            tid = _extract_codex_record_turn_id(rec)
            if tid:
                um_turn_ids.add(tid)

    turns: list[VisibleTurn] = []
    buffered_by_turn_id: dict[str, list[dict[str, Any]]] = {}
    current_turn: VisibleTurn | None = None
    final_answer_candidates: list[str] = []
    fallback_assistant_candidates: list[str] = []
    agent_event_final_candidates: list[str] = []
    agent_event_fallback_candidates: list[str] = []

    def _reset_candidates() -> None:
        nonlocal current_turn, final_answer_candidates, fallback_assistant_candidates
        nonlocal agent_event_final_candidates, agent_event_fallback_candidates
        current_turn = None
        final_answer_candidates = []
        fallback_assistant_candidates = []
        agent_event_final_candidates = []
        agent_event_fallback_candidates = []

    def _finalize_current() -> None:
        if current_turn is None:
            return
        if final_answer_candidates:
            current_turn.assistant_text = final_answer_candidates[-1]
        elif fallback_assistant_candidates:
            current_turn.assistant_text = fallback_assistant_candidates[-1]
        elif agent_event_final_candidates:
            current_turn.assistant_text = agent_event_final_candidates[-1]
        elif agent_event_fallback_candidates:
            current_turn.assistant_text = agent_event_fallback_candidates[-1]
        turns.append(current_turn)
        _reset_candidates()

    def _start_turn(
        user_text: str, tid: str | None, ts: Any, raw: list[dict[str, Any]]
    ) -> None:
        nonlocal current_turn
        _finalize_current()
        turn_num = len(turns) + 1
        sub_idx = sum(1 for t in turns if t.turn_id == tid) if tid else 0
        fp_key = f"{tid}#{sub_idx}" if tid else f"idx:{turn_num}#{sub_idx}"
        current_turn = VisibleTurn(
            turn=turn_num,
            user_text=user_text,
            assistant_text="",
            timestamp=str(ts) if ts is not None else None,
            turn_id=tid,
            raw_entries=raw,
            turn_fingerprint=compute_turn_fingerprint("codex", fp_key, user_text),
        )

    for _, rec in records:
        if rec.get("type") == "event_msg":
            payload = rec.get("payload")
            if isinstance(payload, dict) and payload.get("type") == "thread_rolled_back":
                num_turns = payload.get("num_turns")
                if type(num_turns) is int and num_turns > 0:
                    if current_turn is not None and current_turn.user_text:
                        _finalize_current()
                    else:
                        _reset_candidates()
                    pop_count = min(num_turns, len(turns))
                    if pop_count > 0:
                        del turns[-pop_count:]
                    buffered_by_turn_id.clear()
                continue

        tid = _extract_codex_record_turn_id(rec)

        if _is_codex_user_message_event(rec):
            user_text = _extract_codex_user_event_text(rec)
            if user_text:
                raw = buffered_by_turn_id.pop(tid, []) if tid else []
                raw.append(rec)
                _start_turn(user_text, tid, rec.get("timestamp"), raw)
            elif current_turn is not None:
                current_turn.raw_entries.append(rec)
            continue

        if _is_codex_user_response_item(rec):
            if tid and tid in um_turn_ids:
                buffered_by_turn_id.setdefault(tid, []).append(rec)
                continue
            user_text = _extract_codex_response_text(
                rec["payload"], skip_system_wrappers=True
            )
            if user_text:
                raw = buffered_by_turn_id.pop(tid, []) if tid else []
                raw.append(rec)
                _start_turn(user_text, tid, rec.get("timestamp"), raw)
                continue

        if current_turn is None:
            if tid and tid in um_turn_ids:
                buffered_by_turn_id.setdefault(tid, []).append(rec)
            continue

        current_turn.raw_entries.append(rec)
        rec_type = rec.get("type")
        if rec_type == "response_item":
            payload = rec.get("payload")
            if isinstance(payload, dict) and payload.get("type") == "message":
                role = payload.get("role")
                if role == "developer":
                    continue
                if role == "assistant":
                    txt = _extract_codex_response_text(payload)
                    if txt:
                        phase = payload.get("phase")
                        if phase == "final_answer":
                            final_answer_candidates.append(txt)
                        elif phase is None:
                            fallback_assistant_candidates.append(txt)
        elif rec_type == "event_msg":
            txt, phase = _extract_codex_agent_event_text(rec)
            if txt:
                if phase == "final_answer":
                    agent_event_final_candidates.append(txt)
                elif phase is None:
                    agent_event_fallback_candidates.append(txt)

    _finalize_current()
    return TranscriptTurnList(turns)


def read_codex_transcript(
    path: str | Path,
    *,
    allow_recursive_search: bool = False,
    lookup_budget: dict[str, Any] | None = None,
) -> TranscriptTurnList:
    """Read visible turns from a Codex rollout JSONL file (resolving history_base segments)."""
    status: dict[str, Any] = {"earlier_history_missing": False}
    active_tagged = _resolve_codex_active_records(
        Path(path),
        allow_recursive_search=allow_recursive_search,
        lookup_budget=lookup_budget,
        status_out=status,
    )
    turns = _parse_codex_records([(ln, rec) for _, ln, rec in active_tagged])
    turns.earlier_history_missing = bool(status["earlier_history_missing"])
    return turns


def _resolve_agy_path(path: str | Path) -> Path:
    p = Path(path)
    if p.name == "transcript.jsonl":
        full_sibling = p.parent / "transcript_full.jsonl"
        if full_sibling.exists():
            return full_sibling
    return p


def _extract_agy_user_text(rec: dict[str, Any]) -> str:
    content = rec.get("content")
    if not isinstance(content, str):
        return ""
    match = _AGY_USER_REQUEST_RE.search(content)
    inner = match.group(1) if match else content
    return _strip_marker_lines(inner)


def _extract_agy_active_records(
    records: Sequence[tuple[int, dict[str, Any]]],
) -> list[tuple[int, dict[str, Any]]]:
    """Resolve agy step_index backward rewinds on USER_INPUT/USER_EXPLICIT."""
    if not any(type(rec.get("step_index")) is int for _, rec in records):
        return list(records)

    active_by_step: dict[int, tuple[int, dict[str, Any]]] = {}
    unindexed: list[tuple[int, dict[str, Any]]] = []
    max_step = -1

    for line_no, rec in records:
        step_idx = rec.get("step_index")
        if type(step_idx) is not int:
            unindexed.append((line_no, rec))
            continue
        if (
            rec.get("type") == "USER_INPUT"
            and rec.get("source") == "USER_EXPLICIT"
            and step_idx <= max_step
        ):
            for k in [k for k in active_by_step if k >= step_idx]:
                del active_by_step[k]
            active_by_step[step_idx] = (line_no, rec)
            max_step = step_idx
        else:
            active_by_step[step_idx] = (line_no, rec)
            if step_idx > max_step:
                max_step = step_idx

    out = [active_by_step[k] for k in sorted(active_by_step)]
    if unindexed:
        out.extend(unindexed)
    return out


def _parse_agy_records(
    records: Sequence[tuple[int, dict[str, Any]]],
) -> TranscriptTurnList:
    active_records = _extract_agy_active_records(records)
    turns: list[VisibleTurn] = []
    current_turn: VisibleTurn | None = None
    planner_final_candidates: list[str] = []

    def _finalize_current() -> None:
        nonlocal current_turn, planner_final_candidates
        if current_turn is None:
            return
        if planner_final_candidates:
            current_turn.assistant_text = planner_final_candidates[-1]
        turns.append(current_turn)
        current_turn = None
        planner_final_candidates = []

    for _, rec in active_records:
        rec_type = rec.get("type")
        source = rec.get("source")
        if rec_type == "USER_INPUT" and source == "USER_EXPLICIT":
            user_text = _extract_agy_user_text(rec)
            if user_text:
                _finalize_current()
                ts = rec.get("created_at") or rec.get("timestamp")
                ts_str = str(ts) if ts is not None else ""
                step_idx = rec.get("step_index")
                turn_num = len(turns) + 1
                step_key = (
                    f"step:{step_idx}" if type(step_idx) is int else f"idx:{turn_num}"
                )
                current_turn = VisibleTurn(
                    turn=turn_num,
                    user_text=user_text,
                    assistant_text="",
                    timestamp=str(ts) if ts is not None else None,
                    turn_id=None,
                    raw_entries=[rec],
                    turn_fingerprint=compute_turn_fingerprint(
                        "agy", f"{step_key}@{ts_str}", user_text
                    ),
                )
            elif current_turn is not None:
                current_turn.raw_entries.append(rec)
            continue

        if current_turn is None:
            continue

        current_turn.raw_entries.append(rec)
        if rec_type in ("SYSTEM_MESSAGE", "GENERIC"):
            continue
        if rec_type == "PLANNER_RESPONSE":
            content = rec.get("content")
            if isinstance(content, str) and content.strip() and not rec.get("tool_calls"):
                planner_final_candidates.append(content.strip())

    _finalize_current()
    return TranscriptTurnList(turns)


def read_agy_transcript(path: str | Path) -> TranscriptTurnList:
    """Read visible turns from an agy transcript_full.jsonl file."""
    resolved = _resolve_agy_path(path)
    return _parse_agy_records(_iter_jsonl_records(resolved))


def read_transcript(
    cli: str,
    path: str | Path,
    *,
    allow_recursive_search: bool = False,
    lookup_budget: dict[str, Any] | None = None,
) -> TranscriptTurnList:
    """Dispatch transcript reading to the appropriate CLI reader."""
    validate_cli(cli)
    from .state import record_perf_counter

    resolved = _resolve_agy_path(path) if cli == "agy" else Path(path)
    record_perf_counter("transcript_full_parses", 1)
    try:
        if resolved.is_file():
            record_perf_counter("transcript_bytes_read", resolved.stat().st_size)
    except OSError:
        pass
    if cli == "claude":
        return read_claude_transcript(path)
    if cli == "codex":
        return read_codex_transcript(
            path,
            allow_recursive_search=allow_recursive_search,
            lookup_budget=lookup_budget,
        )
    return read_agy_transcript(path)


def _extract_text_blocks(content: Any) -> list[str]:
    texts: list[str] = []
    if isinstance(content, str):
        texts.append(content)
    elif isinstance(content, list):
        for block in content:
            if not isinstance(block, dict):
                continue
            btype = block.get("type")
            if btype in (None, "text", "input_text", "output_text"):
                txt = block.get("text")
                if isinstance(txt, str):
                    texts.append(txt)
    return texts


def _extract_attachment_texts(attachment: Any) -> list[str]:
    texts: list[str] = []
    if isinstance(attachment, dict):
        for field_name in ("content", "text"):
            val = attachment.get(field_name)
            if isinstance(val, str):
                texts.append(val)
            elif isinstance(val, list):
                # Live Claude Code stores hook context as a list of plain strings.
                texts.extend(v for v in val if isinstance(v, str))
                texts.extend(_extract_text_blocks(val))
    elif isinstance(attachment, str):
        texts.append(attachment)
    return texts


_CLAUDE_HOOK_ATTACHMENT_TYPES = frozenset(
    {
        "hook_additional_context",
        "user_prompt_submit_hook",
        "hook_context",
    }
)
_CLAUDE_HOOK_SYSTEM_SUBTYPES = frozenset(
    {
        "hook_additional_context",
        "hook_context",
        "user_prompt_submit",
    }
)


def _unwrap_claude_meta_block(text: str) -> str:
    stripped = text.strip()
    lowered = stripped.lower()
    if lowered.startswith("<system-reminder>") and lowered.endswith("</system-reminder>"):
        return stripped[len("<system-reminder>") : len(stripped) - len("</system-reminder>")].strip()
    return stripped


def _claude_attachment_has_hook_provenance(rec: dict[str, Any]) -> bool:
    if rec.get("isSidechain") or rec.get("isCompactSummary"):
        return False
    att = rec.get("attachment")
    if not isinstance(att, dict):
        return False
    return (
        att.get("type") in _CLAUDE_HOOK_ATTACHMENT_TYPES
        or att.get("hookEventName") == "UserPromptSubmit"
        or att.get("hookEvent") == "UserPromptSubmit"
        or att.get("source") == "hook"
    )


def _claude_system_has_hook_provenance(rec: dict[str, Any]) -> bool:
    if rec.get("isSidechain") or rec.get("isCompactSummary"):
        return False
    return (
        rec.get("subtype") in _CLAUDE_HOOK_SYSTEM_SUBTYPES
        or rec.get("hookEventName") == "UserPromptSubmit"
        or rec.get("isHookContext") is True
    )


def _is_delivery_record_for_cli(cli: str, rec: dict[str, Any]) -> bool:
    if cli == "codex":
        if rec.get("type") != "response_item":
            return False
        payload = rec.get("payload")
        if (
            not isinstance(payload, dict)
            or payload.get("type") != "message"
            or payload.get("role") != "developer"
        ):
            return False
        meta = payload.get("internal_chat_message_metadata_passthrough")
        if not isinstance(meta, dict):
            return False
        kinds = meta.get("content_item_kinds")
        return isinstance(kinds, list) and "hooks.additional_context" in kinds
    if cli == "agy":
        return rec.get("type") == "SYSTEM_MESSAGE" and rec.get("source") == "SYSTEM_SDK"
    # claude: strictly accept attachment (hook context), system (hook context), or user with isMeta is True
    rec_type = rec.get("type")
    if rec_type == "attachment":
        return _claude_attachment_has_hook_provenance(rec)
    if rec_type == "system":
        return _claude_system_has_hook_provenance(rec)
    if rec_type == "user":
        if rec.get("isMeta") is not True:
            return False
        if rec.get("isSidechain") or rec.get("isCompactSummary"):
            return False
        return True
    return False


def _extract_delivery_texts(cli: str, rec: dict[str, Any]) -> list[str]:
    if cli == "codex":
        payload = rec.get("payload")
        if not isinstance(payload, dict):
            return []
        content = payload.get("content")
        meta = payload.get("internal_chat_message_metadata_passthrough")
        kinds = meta.get("content_item_kinds") if isinstance(meta, dict) else None
        if (
            not isinstance(kinds, list)
            or not isinstance(content, list)
            or len(kinds) != len(content)
            or "hooks.additional_context" not in kinds
        ):
            return []
        texts: list[str] = []
        for kind, block in zip(kinds, content):
            if kind != "hooks.additional_context" or not isinstance(block, dict):
                continue
            if block.get("type") in (None, "text", "input_text", "output_text"):
                txt = block.get("text")
                if isinstance(txt, str):
                    texts.append(txt)
        return texts

    if cli == "agy":
        content = rec.get("content")
        return [content] if isinstance(content, str) else []

    # claude
    rec_type = rec.get("type")
    if rec_type == "attachment":
        if not _claude_attachment_has_hook_provenance(rec):
            return []
        return _extract_attachment_texts(rec.get("attachment"))

    if rec_type == "system":
        if not _claude_system_has_hook_provenance(rec):
            return []
        sys_texts: list[str] = []
        if isinstance(rec.get("content"), (str, list)):
            sys_texts.extend(_extract_text_blocks(rec.get("content")))
        if isinstance(rec.get("text"), (str, list)):
            sys_texts.extend(_extract_text_blocks(rec.get("text")))
        return sys_texts

    if rec_type == "user" and rec.get("isMeta") is True:
        if rec.get("isSidechain") or rec.get("isCompactSummary"):
            return []
        msg = rec.get("message")
        content = msg.get("content") if isinstance(msg, dict) else rec.get("content")
        out: list[str] = []
        for txt in _extract_text_blocks(content):
            unwrapped = _unwrap_claude_meta_block(txt)
            if _is_hub_attachment_block(unwrapped):
                out.append(unwrapped)
        return out

    return []


def _record_matches_delivery_marker(cli: str, rec: dict[str, Any], marker: str) -> bool:
    if not _is_delivery_record_for_cli(cli, rec):
        return False
    return any(marker in t for t in _extract_delivery_texts(cli, rec))


def inspect_transcript_state(
    cli: str, path: str | Path
) -> tuple[int, int, int, list[str], list[str | None]]:
    """Return (completed_turns, terminal_lines, active_turn_number, completed_fps, active_turn_ids)."""
    validate_cli(cli)
    resolved = _resolve_agy_path(path) if cli == "agy" else Path(path)
    if not resolved.exists():
        return 0, 0, 1, [], []
    if cli == "codex":
        with open(resolved, "r", encoding="utf-8", errors="replace") as fh:
            total_lines = sum(1 for _ in fh)
        active_tagged = _resolve_codex_active_records(resolved)
        turns = _parse_codex_records([(ln, rec) for _, ln, rec in active_tagged])
    else:
        with open(resolved, "r", encoding="utf-8", errors="replace") as fh:
            raw_lines = fh.readlines()
        total_lines = len(raw_lines)
        records = _iter_jsonl_records_from_lines(raw_lines)
        if cli == "claude":
            turns = _parse_claude_records(records)
        else:
            turns = _parse_agy_records(records)
    if not turns:
        return 0, total_lines, 1, [], []
    last_turn = turns[-1]
    has_unanswered_current_user = False
    if cli == "agy":
        has_unanswered_current_user = (
            not last_turn.assistant_text
            and not any(
                e.get("type") in ("PLANNER_RESPONSE", "SYSTEM_MESSAGE")
                for e in last_turn.raw_entries
            )
        )
    elif not last_turn.assistant_text and len(last_turn.raw_entries) == 1:
        only_entry = last_turn.raw_entries[0]
        if cli == "claude" and only_entry.get("type") == "user":
            has_unanswered_current_user = True
        elif cli == "codex" and (
            _is_codex_user_message_event(only_entry)
            or _is_codex_user_response_item(only_entry)
        ):
            has_unanswered_current_user = True

    active_turn_ids = [t.turn_id for t in turns]
    fps = turns.turn_fingerprints
    if has_unanswered_current_user:
        completed = len(turns) - 1
        return completed, total_lines, len(turns), fps[:completed], active_turn_ids
    return len(turns), total_lines, len(turns) + 1, fps, active_turn_ids


def inspect_latest_complete_turn(
    cli: str,
    path: str | Path,
    *,
    session_status: str | None = None,
    turns: TranscriptTurnList | None = None,
    return_turns: bool = False,
) -> dict[str, Any] | tuple[dict[str, Any], TranscriptTurnList]:
    """Deterministically locate the latest turn with both a human prompt and a finished visible reply.

    Avoids relying solely on `turn_count` tail inference:
    - Requires non-empty `user_text` and non-empty visible `assistant_text`.
    - When the session is generating (`running` / `waiting_for_approval`) or the tail turn
      does not have confirmed completion, excludes the in-flight tail turn and returns the
      previous complete turn instead (`is_generating=True` or `tail_unverified=True`).
    """
    validate_cli(cli)
    resolved = _resolve_agy_path(path) if cli == "agy" else Path(path)
    if not resolved.exists():
        empty_res = {
            "has_complete_turn": False,
            "latest_complete_turn": None,
            "latest_complete_turn_id": None,
            "latest_complete_turn_fp": None,
            "total_turns": 0,
            "is_generating": session_status in ("running", "waiting_for_approval"),
            "tail_unverified": False,
            "latest_user_prompt": "",
        }
        return (empty_res, TranscriptTurnList([])) if return_turns else empty_res

    parsed_turns = turns if turns is not None else read_transcript(cli, resolved)
    total = len(parsed_turns)
    if total == 0:
        empty_res = {
            "has_complete_turn": False,
            "latest_complete_turn": None,
            "latest_complete_turn_id": None,
            "latest_complete_turn_fp": None,
            "total_turns": 0,
            "is_generating": session_status in ("running", "waiting_for_approval"),
            "tail_unverified": False,
            "latest_user_prompt": "",
        }
        return (empty_res, parsed_turns) if return_turns else empty_res

    tail_complete = transcript_tail_is_turn_complete(cli, resolved)
    is_live_gen = session_status in ("running", "waiting_for_approval")
    last_turn = parsed_turns[-1]
    latest_prompt = (last_turn.user_text or "").strip()

    # Check if the tail turn itself is incomplete/in-flight
    last_has_qa = bool((last_turn.user_text or "").strip()) and bool(
        (last_turn.assistant_text or "").strip()
    )
    tail_is_inflight = is_live_gen or (not last_has_qa)
    tail_unverified = (not is_live_gen) and last_has_qa and (not tail_complete)

    # Search backward for the latest deterministic complete turn
    picked = None
    for idx in range(total - 1, -1, -1):
        t = parsed_turns[idx]
        if idx == total - 1 and (tail_is_inflight or tail_unverified):
            continue
        if (t.user_text or "").strip() and (t.assistant_text or "").strip():
            picked = t
            break

    # If the transcript has no explicit completion marker (e.g., synthetic test fixtures
    # without event_msg/DONE tail), fall back to the last turn with full user+assistant text
    # ONLY when the session is NOT actively running/generating and the turn has visible reply text.
    if picked is None and not is_live_gen and last_has_qa and tail_unverified:
        # Check whether the transcript format normally uses completion markers; for a single-turn
        # or idle transcript that has explicit visible assistant_text and no pending tool_calls,
        # distinguish genuinely interrupted turns (e.g. error/abort/tool-only) from finished replies.
        raw_entries = getattr(last_turn, "raw_entries", []) or []
        has_pending_tool = False
        if cli == "agy":
            has_pending_tool = any(
                isinstance(e, dict)
                and e.get("type") == "PLANNER_RESPONSE"
                and bool(e.get("tool_calls"))
                and e.get("status") != "DONE"
                for e in raw_entries
            )
        elif cli == "claude":
            last_raw = raw_entries[-1] if raw_entries else None
            if isinstance(last_raw, dict):
                msg = last_raw.get("message")
                if isinstance(msg, dict) and msg.get("stop_reason") == "tool_use":
                    has_pending_tool = True
        if not has_pending_tool:
            picked = last_turn
            tail_unverified = False

    res = {
        "has_complete_turn": picked is not None,
        "latest_complete_turn": picked.turn if picked is not None else None,
        "latest_complete_turn_id": picked.turn_id if picked is not None else None,
        "latest_complete_turn_fp": picked.turn_fingerprint if picked is not None else None,
        "total_turns": total,
        "is_generating": tail_is_inflight,
        "tail_unverified": tail_unverified,
        "latest_user_prompt": latest_prompt,
    }
    return (res, parsed_turns) if return_turns else res


def inspect_pre_submit_transcript(cli: str, path: str | Path) -> tuple[int, int, int]:
    """Return (completed_turns, total_lines, active_turn_number) in one file read."""
    completed, total_lines, active_turn_number, _, _ = inspect_transcript_state(
        cli, path
    )
    return completed, total_lines, active_turn_number


def find_markers_for_specs(
    cli: str,
    path: str | Path,
    specs: Sequence[dict[str, Any]],
) -> tuple[dict[str, dict[str, MarkerMatch]], _ScanTurnCount]:
    """Single-pass active-branch transcript scan verifying markers and counting visible turns.

    Each spec is a dict with keys:
      - 'id': str
      - 'markers': Sequence[str]
      - 'expected_turn_id': str | None (optional)
      - 'min_line_number': int (optional, default 0)
      - 'min_turn_number': int (optional, default 0)

    Returns (results_by_spec_id, _ScanTurnCount(visible_turn_count)).
    """
    validate_cli(cli)
    results: dict[str, dict[str, MarkerMatch]] = {}
    for spec in specs:
        sid = str(spec["id"])
        results[sid] = {
            m: MarkerMatch(found=False, item_id=extract_marker_id(m) or "", marker=m)
            for m in spec.get("markers", [])
        }

    resolved = _resolve_agy_path(path) if cli == "agy" else Path(path)
    if not resolved.exists():
        return results, _ScanTurnCount(0)

    if cli == "claude":
        tagged_records: list[tuple[bool, int, dict[str, Any]]] = [
            (True, ln, r)
            for ln, r in _extract_claude_active_records(_iter_jsonl_records(resolved))
        ]
    elif cli == "codex":
        tagged_records = _resolve_codex_active_records(resolved)
    else:
        tagged_records = [
            (True, ln, r)
            for ln, r in _extract_agy_active_records(_iter_jsonl_records(resolved))
        ]

    um_turn_ids: set[str] = set()
    if cli == "codex":
        for _, _, rec in tagged_records:
            if _is_codex_user_message_event(rec):
                tid = _extract_codex_record_turn_id(rec)
                if tid:
                    um_turn_ids.add(tid)

    active_turns: list[tuple[str | None, str]] = []
    current_turn_num: int | None = None
    current_turn_id: str | None = None
    turn_id_to_num: dict[str, int] = {}
    # (stack_idx, sid, marker, line_no, matched_turn_id, fallback_turn_num)
    tentative_hits: list[tuple[int, str, str, int, str | None, int | None]] = []

    def _push_active_turn(tid: str | None, fp: str) -> None:
        nonlocal current_turn_num, current_turn_id
        active_turns.append((tid, fp))
        current_turn_num = len(active_turns)
        current_turn_id = tid
        if current_turn_id:
            turn_id_to_num[current_turn_id] = current_turn_num

    for is_terminal_seg, line_no, rec in tagged_records:
        if cli == "claude":
            utext = _extract_claude_user_text(rec)
            if utext:
                raw_tid = rec.get("uuid")
                tid_str = str(raw_tid) if raw_tid is not None else None
                next_num = len(active_turns) + 1
                _push_active_turn(
                    tid_str,
                    compute_turn_fingerprint(
                        "claude", tid_str or f"idx:{next_num}", utext
                    ),
                )
        elif cli == "codex":
            if rec.get("type") == "event_msg":
                payload = rec.get("payload")
                if isinstance(payload, dict) and payload.get("type") == "thread_rolled_back":
                    num_turns = payload.get("num_turns")
                    if type(num_turns) is int and num_turns > 0:
                        pop_count = min(num_turns, len(active_turns))
                        if pop_count > 0:
                            del active_turns[-pop_count:]
                            turn_id_to_num.clear()
                            for idx_t, (t_tid, _) in enumerate(active_turns, start=1):
                                if t_tid:
                                    turn_id_to_num[t_tid] = idx_t
                            cutoff = len(active_turns)
                            tentative_hits = [
                                h for h in tentative_hits if h[0] < cutoff
                            ]
                            current_turn_num = cutoff if cutoff > 0 else None
                            current_turn_id = (
                                active_turns[-1][0] if active_turns else None
                            )
                    continue
            tid = _extract_codex_record_turn_id(rec)
            if _is_codex_user_message_event(rec):
                utext = _extract_codex_user_event_text(rec)
                if utext:
                    sub_idx = (
                        sum(1 for t_tid, _ in active_turns if t_tid == tid)
                        if tid
                        else 0
                    )
                    fp_key = (
                        f"{tid}#{sub_idx}"
                        if tid
                        else f"idx:{len(active_turns) + 1}#{sub_idx}"
                    )
                    _push_active_turn(
                        tid, compute_turn_fingerprint("codex", fp_key, utext)
                    )
            elif _is_codex_user_response_item(rec) and not (
                tid and tid in um_turn_ids
            ):
                utext = _extract_codex_response_text(
                    rec["payload"], skip_system_wrappers=True
                )
                if utext:
                    sub_idx = (
                        sum(1 for t_tid, _ in active_turns if t_tid == tid)
                        if tid
                        else 0
                    )
                    fp_key = (
                        f"{tid}#{sub_idx}"
                        if tid
                        else f"idx:{len(active_turns) + 1}#{sub_idx}"
                    )
                    _push_active_turn(
                        tid, compute_turn_fingerprint("codex", fp_key, utext)
                    )
        else:
            if rec.get("type") == "USER_INPUT" and rec.get("source") == "USER_EXPLICIT":
                utext = _extract_agy_user_text(rec)
                if utext:
                    step_idx = rec.get("step_index")
                    ts = rec.get("created_at") or rec.get("timestamp")
                    ts_str = str(ts) if ts is not None else ""
                    next_num = len(active_turns) + 1
                    step_key = (
                        f"step:{step_idx}"
                        if type(step_idx) is int
                        else f"idx:{next_num}"
                    )
                    _push_active_turn(
                        None,
                        compute_turn_fingerprint("agy", f"{step_key}@{ts_str}", utext),
                    )

        if not specs or not _is_delivery_record_for_cli(cli, rec):
            continue

        delivery_texts = _extract_delivery_texts(cli, rec)
        if not delivery_texts:
            continue

        explicit_turn_id: str | None = None
        if cli == "codex":
            explicit_turn_id = _extract_codex_record_turn_id(rec)
        elif cli == "claude":
            raw_rtid = rec.get("turn_id")
            if isinstance(raw_rtid, str) and raw_rtid.strip():
                explicit_turn_id = raw_rtid.strip()
        matched_turn_id = explicit_turn_id or current_turn_id
        stack_idx = len(active_turns) - 1

        for spec in specs:
            sid = str(spec["id"])
            min_line = int(spec.get("min_line_number") or 0)
            if min_line > 0 and (not is_terminal_seg or line_no <= min_line):
                continue
            for marker in spec.get("markers", []):
                if any(marker in txt for txt in delivery_texts):
                    tentative_hits.append(
                        (stack_idx, sid, marker, line_no, matched_turn_id, current_turn_num)
                    )

    spec_by_id = {str(s["id"]): s for s in specs}
    for _, sid, marker, line_no, matched_turn_id, fallback_turn_num in tentative_hits:
        if results[sid][marker].found:
            continue
        spec = spec_by_id[sid]
        expected_tid = spec.get("expected_turn_id")
        min_turn = int(spec.get("min_turn_number") or 0)

        if matched_turn_id is not None:
            matched_turn_num = turn_id_to_num.get(matched_turn_id)
        elif expected_tid is not None:
            matched_turn_num = None
        else:
            matched_turn_num = fallback_turn_num

        if matched_turn_num is None or matched_turn_num < 1:
            continue
        if expected_tid is not None and matched_turn_id != expected_tid:
            continue
        if min_turn > 0 and matched_turn_num <= min_turn:
            continue

        results[sid][marker] = MarkerMatch(
            found=True,
            item_id=extract_marker_id(marker) or "",
            marker=marker,
            turn_number=matched_turn_num,
            turn_id=matched_turn_id,
            line_number=line_no,
        )

    return results, _ScanTurnCount(
        len(active_turns),
        turn_fingerprints=[fp for _, fp in active_turns],
        turn_ids=[tid for tid, _ in active_turns],
    )


def find_markers_in_transcript(
    cli: str,
    path: str | Path,
    markers: Sequence[str],
    *,
    expected_turn_id: str | None = None,
    min_line_number: int = 0,
    min_turn_number: int = 0,
) -> dict[str, MarkerMatch]:
    """Find multiple Hub markers in a single transcript pass with turn/line correlation."""
    unique_markers = list(dict.fromkeys(markers))
    by_spec, _ = find_markers_for_specs(
        cli,
        path,
        [
            {
                "id": "_single",
                "markers": unique_markers,
                "expected_turn_id": expected_turn_id,
                "min_line_number": min_line_number,
                "min_turn_number": min_turn_number,
            }
        ],
    )
    return by_spec["_single"]


def find_marker_in_transcript(
    cli: str,
    path: str | Path,
    marker: str,
    *,
    expected_turn_id: str | None = None,
    min_line_number: int = 0,
    min_turn_number: int = 0,
) -> MarkerMatch:
    """Find an exact Hub marker in a transcript and map it to its visible turn."""
    matches = find_markers_in_transcript(
        cli,
        path,
        [marker],
        expected_turn_id=expected_turn_id,
        min_line_number=min_line_number,
        min_turn_number=min_turn_number,
    )
    return matches[marker]


def format_read_structured(
    turns: list[VisibleTurn],
    selected_turns: list[int] | None = None,
    full: bool = False,
    max_chars: int = 8000,
    offset: int = 0,
) -> dict[str, Any]:
    """Return structured JSON turn objects paged cleanly by turn index and max_chars."""
    if selected_turns is not None:
        selected_set = set(selected_turns)
        filtered = [t for t in turns if t.turn in selected_set]
    else:
        filtered = list(turns)

    total_turns = len(filtered)
    start = max(0, min(int(offset), total_turns))
    limit = max(0, int(max_chars))

    out_turns: list[dict[str, Any]] = []
    used_chars = 0
    if limit > 0:
        for t in filtered[start:]:
            item: dict[str, Any] = {
                "turn": t.turn,
                "user_text": t.user_text,
                "assistant_text": t.assistant_text,
                "timestamp": t.timestamp,
                "turn_id": t.turn_id,
                "user_len": len(t.user_text),
                "assistant_len": len(t.assistant_text),
            }
            if full:
                item["raw_entries"] = list(t.raw_entries)
            item_chars = len(t.user_text) + len(t.assistant_text)
            if out_turns and used_chars + item_chars > limit:
                break
            out_turns.append(item)
            used_chars += item_chars

    returned_turns = len(out_turns)
    next_offset = start + returned_turns
    has_more = next_offset < total_turns

    return {
        "turns": out_turns,
        "total_turns": total_turns,
        "returned_turns": returned_turns,
        "returned_chars": used_chars,
        "offset": start,
        "has_more": has_more,
        "next_offset": next_offset,
        "turns_included": [item["turn"] for item in out_turns],
        "earlier_history_missing": bool(getattr(turns, "earlier_history_missing", False)),
    }


def format_read_output(
    turns: list[VisibleTurn],
    selected_turns: list[int] | None = None,
    *,
    full: bool = False,
    max_chars: int = 8000,
    offset: int = 0,
) -> dict[str, Any]:
    """Render selected visible turns (optionally with raw records) and page by chars."""
    if selected_turns is not None:
        selected_set = set(selected_turns)
        filtered = [t for t in turns if t.turn in selected_set]
    else:
        filtered = list(turns)

    sections: list[str] = []
    for t in filtered:
        lines = [f"第 {t.turn} 轮", f"用户：{t.user_text}"]
        if t.assistant_text:
            lines.append(f"助手：{t.assistant_text}")
        if full:
            lines.append("--- 原始记录 ---")
            for idx, entry in enumerate(t.raw_entries):
                lines.append(
                    f"[{idx}] {json.dumps(entry, ensure_ascii=False)}"
                )
        sections.append("\n".join(lines))

    full_text = "\n\n".join(sections)
    total_chars = len(full_text)
    start = max(0, min(int(offset), total_chars))
    limit = max(0, int(max_chars))
    chunk = full_text[start : start + limit] if limit > 0 else ""
    returned_chars = len(chunk)
    next_offset = start + returned_chars
    has_more = next_offset < total_chars

    return {
        "text": chunk,
        "total_chars": total_chars,
        "offset": start,
        "returned_chars": returned_chars,
        "has_more": has_more,
        "next_offset": next_offset,
        "turns_included": [t.turn for t in filtered],
        "earlier_history_missing": bool(getattr(turns, "earlier_history_missing", False)),
    }


def _scan_claude_origin_lines(tail: bytes, prompt_id: str) -> str | None:
    for line in reversed(tail.splitlines()):
        if b'"promptId"' not in line:
            continue
        try:
            rec = json.loads(line.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            continue
        if (
            not isinstance(rec, dict)
            or rec.get("type") != "user"
            or rec.get("promptId") != prompt_id
        ):
            continue
        origin = rec.get("turnOrigin")
        if not isinstance(origin, str):
            o = rec.get("origin")
            origin = o.get("kind") if isinstance(o, dict) else None
        return origin.strip().lower() if isinstance(origin, str) else ""
    return None


def claude_turn_origin(
    payload: Mapping[str, Any],
    sleep_fn: Any | None = None,
    *,
    fallback_transcript_path: str | None = None,
) -> str | None:
    """Return normalized turnOrigin (or origin.kind) for the matching Claude user record.

    Claude Code writes the user record (with ``promptId`` and ``turnOrigin``) before
    UserPromptSubmit hooks run. Checks up to 256 KiB from the transcript tail first
    (falling back to 1 MiB if not found in 256 KiB), with one 50 ms retry when the
    record is not yet flushed. Returns None when no matching record is found or inputs
    are unavailable, or "" when found without a string origin.
    """
    prompt_id = payload.get("prompt_id")
    tpath = payload.get("transcript_path")
    if not isinstance(tpath, str) or not tpath.strip():
        tpath = fallback_transcript_path
    if (
        not isinstance(prompt_id, str)
        or not prompt_id
        or not isinstance(tpath, str)
        or not tpath.strip()
    ):
        return None
    sleep_cb = time.sleep if sleep_fn is None else sleep_fn

    for attempt in range(2):
        try:
            with open(tpath, "rb") as fh:
                fh.seek(0, 2)
                size = fh.tell()
                fh.seek(max(0, size - 262144))
                tail = fh.read()
                found = _scan_claude_origin_lines(tail, prompt_id)
                if found is not None:
                    return found
                if size > 262144:
                    fh.seek(max(0, size - 1048576))
                    wide_tail = fh.read()
                    found = _scan_claude_origin_lines(wide_tail, prompt_id)
                    if found is not None:
                        return found
        except OSError:
            return None
        if attempt == 0:
            sleep_cb(0.05)
    return None


_TAIL_READ_BYTES_DEFAULT = 65536
_TAIL_READ_BYTES_CLAUDE_INIT = 262144
_TAIL_READ_BYTES_CLAUDE_MAX = 1048576


def _read_tail_complete_lines(path: Path, max_bytes: int) -> tuple[list[bytes], int]:
    """Read complete trailing lines from at most max_bytes at EOF, returning (lines, size)."""
    with open(path, "rb") as fh:
        fh.seek(0, 2)
        size = fh.tell()
        if size <= 0:
            return [], 0
        offset = max(0, size - max_bytes)
        if offset > 0:
            fh.seek(offset - 1)
            prev_byte = fh.read(1)
            raw = fh.read()
            if prev_byte != b"\n":
                nl = raw.find(b"\n")
                if nl == -1:
                    return [], size
                raw = raw[nl + 1 :]
        else:
            fh.seek(0)
            raw = fh.read()
    return raw.splitlines(), size


def _iter_tail_json_dicts_rev(lines: Sequence[bytes]):
    """Yield parsed JSON dict records from lines in reverse order, skipping invalid/blank lines."""
    for raw_line in reversed(lines):
        stripped = raw_line.strip()
        if not stripped:
            continue
        try:
            rec = json.loads(stripped.decode("utf-8", errors="replace"))
        except (ValueError, RecursionError):
            continue
        if isinstance(rec, dict):
            yield rec


def _claude_tail_turn_complete(lines: Sequence[bytes]) -> bool | None:
    """Evaluate reversed Claude lines; return None if no main conversational record is found."""
    for rec in _iter_tail_json_dicts_rev(lines):
        if (
            rec.get("type") in ("user", "assistant")
            and not rec.get("isSidechain")
            and not rec.get("isMeta")
            and not rec.get("isCompactSummary")
        ):
            msg = rec.get("message")
            return (
                rec.get("type") == "assistant"
                and isinstance(msg, dict)
                and msg.get("stop_reason") == "end_turn"
            )
    return None


def transcript_tail_is_turn_complete(
    cli: str, transcript_path: str | Path | None
) -> bool:
    """Return True iff the bounded EOF tail shows the last turn has ended (fail-closed)."""
    if cli not in SUPPORTED_CLIS or transcript_path is None:
        return False
    if isinstance(transcript_path, str):
        clean = transcript_path.strip()
        if not clean:
            return False
        raw_path = Path(clean)
    elif isinstance(transcript_path, Path):
        if not str(transcript_path).strip():
            return False
        raw_path = transcript_path
    else:
        return False

    try:
        resolved = _resolve_agy_path(raw_path) if cli == "agy" else raw_path
        if cli == "claude":
            lines, size = _read_tail_complete_lines(
                resolved, _TAIL_READ_BYTES_CLAUDE_INIT
            )
            verdict = _claude_tail_turn_complete(lines)
            if verdict is not None:
                return verdict
            if size > _TAIL_READ_BYTES_CLAUDE_INIT:
                wide_lines, _ = _read_tail_complete_lines(
                    resolved, _TAIL_READ_BYTES_CLAUDE_MAX
                )
                verdict = _claude_tail_turn_complete(wide_lines)
                if verdict is not None:
                    return verdict
            return False

        lines, _ = _read_tail_complete_lines(resolved, _TAIL_READ_BYTES_DEFAULT)
        if cli == "codex":
            _CODEX_IGNORED_TAIL_EVENTS = frozenset(
                {
                    "token_count",
                    "rate_limits",
                    "context_compacted",
                    "thread_rolled_back",
                }
            )
            for rec in _iter_tail_json_dicts_rev(lines):
                if rec.get("type") == "event_msg":
                    payload = rec.get("payload")
                    if isinstance(payload, dict):
                        ev_type = payload.get("type")
                        if ev_type in _CODEX_IGNORED_TAIL_EVENTS:
                            continue
                        return ev_type in ("task_complete", "turn_aborted")
            return False

        for rec in _iter_tail_json_dicts_rev(lines):
            rec_type = rec.get("type")
            status = rec.get("status")
            return (
                rec_type == "PLANNER_RESPONSE"
                and status == "DONE"
                and not rec.get("tool_calls")
            ) or (rec_type == "ERROR_MESSAGE" and status == "DONE")
        return False
    except (OSError, ValueError):
        return False
