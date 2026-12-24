"""Locked, atomic JSON state store for LordOfAgent v2."""

from __future__ import annotations

import copy
import json
import os
from pathlib import Path
import re
import stat
import sys
import threading
import time
from typing import Any, Callable, TypeVar
import uuid

from .platform import get_platform
from .schema import (
    SCHEMA_VERSION,
    TERMINAL_BACKENDS,
    WORK_OWNER_KINDS,
    parse_session_key,
    parse_term_target_key,
    utc_now_iso,
)

if os.name == "nt":
    import msvcrt
else:  # pragma: no cover - POSIX fallback
    import fcntl

T = TypeVar("T")

STATE_FILENAME = "state.json"
LOCK_FILENAME = "state.lock"
PAUSED_FLAG_FILENAME = "paused.flag"
STAGED_ACTIVE_FILENAME = "staged_active.json"

_THREAD_LOCKS_GUARD = threading.Lock()
_THREAD_LOCKS: dict[str, threading.RLock] = {}
_VERSION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_CANONICAL_STATE_KEYS: tuple[str, ...] = (
    "schema_version",
    "paused",
    "updated_at",
    "terminals",
    "sessions",
    "tasks",
    "works",
    "roundtables",
    "writer_reservations",
    "batches",
    "pending_receipts",
    "ledger",
    "last_source_by_target",
    "history",
    "owner_events",
    "cards",
    "unread_task_ids",
    "flash_events",
)
# Detect JSON escapes that Python's json.dumps(..., ensure_ascii=False) never emits
# (escaped slash \/ or \uXXXX for codepoints >= 0x20 / uppercase hex).
_NON_CANONICAL_ESCAPE_RE = re.compile(
    r"(?<!\\)(?:\\\\)*\\(?:/|u(?!00[01][0-9a-f]))"
)
_COMPACT_PREFIX = f'{{"schema_version":{SCHEMA_VERSION},"paused":'


def _is_test_mode_active() -> bool:
    for key in ("LORDOFAGENT_TEST_MODE", "LOA_TEST_HARNESS"):
        if os.environ.get(key, "").strip().lower() in ("1", "true", "yes", "on"):
            return True
    if os.environ.get("PYTEST_CURRENT_TEST", "").strip():
        return True
    return "unittest" in sys.modules


def _extract_canonical_raw_body(
    raw: str,
    parsed: Any,
    validated: dict[str, Any],
    orig_schema: int | None,
) -> str | None:
    """Return raw JSON body without trailing newline iff it is guaranteed canonical compact JSON."""
    if orig_schema != SCHEMA_VERSION or not isinstance(parsed, dict):
        return None
    n = len(raw)
    if n < 3 or raw[n - 1] != "\n" or raw[n - 2] != "}":
        return None
    if not raw.startswith(_COMPACT_PREFIX):
        return None
    if tuple(parsed.keys()) != _CANONICAL_STATE_KEYS:
        return None
    if not isinstance(parsed.get("updated_at"), str):
        return None
    raw_unread = parsed.get("unread_task_ids")
    if not isinstance(raw_unread, list) or len(raw_unread) != len(
        validated["unread_task_ids"]
    ):
        return None
    if raw.find("\n") != n - 1:
        return None
    if (r"\u" in raw or r"\/" in raw) and _NON_CANONICAL_ESCAPE_RE.search(raw):
        return None
    return raw[:-1]


def _splice_updated_at_into_compact_json(
    after_json: str,
    *,
    paused: bool,
    old_updated_at: Any,
    new_updated_at: str,
) -> str | None:
    """Replace only the top-level updated_at string inside an already-serialized compact state JSON."""
    if not isinstance(old_updated_at, str):
        return None
    paused_tok = "true" if paused else "false"
    old_u_json = json.dumps(old_updated_at, ensure_ascii=False)
    old_prefix = (
        f'{{"schema_version":{SCHEMA_VERSION},"paused":{paused_tok},'
        f'"updated_at":{old_u_json},'
    )
    if not after_json.startswith(old_prefix):
        return None
    new_u_json = json.dumps(new_updated_at, ensure_ascii=False)
    new_prefix = (
        f'{{"schema_version":{SCHEMA_VERSION},"paused":{paused_tok},'
        f'"updated_at":{new_u_json},'
    )
    return new_prefix + after_json[len(old_prefix) :]

# Test-only performance instrumentation counters (Audit §20.4). Zero overhead when disabled.
_PERF_LOCK = threading.Lock()
_PERF_ENABLED = os.environ.get("LORDOFAGENT_PERF_COUNTERS", "").strip() == "1"
_PERF_COUNTERS: dict[str, float] = {}


def enable_perf_counters(enabled: bool = True, *, reset: bool = False) -> None:
    """Enable or disable in-process performance counters (for tests/benchmarks)."""
    global _PERF_ENABLED
    with _PERF_LOCK:
        _PERF_ENABLED = bool(enabled)
        if reset:
            _PERF_COUNTERS.clear()


def reset_perf_counters() -> None:
    """Reset all in-process performance counters."""
    with _PERF_LOCK:
        _PERF_COUNTERS.clear()


def get_perf_counters() -> dict[str, float]:
    """Return a snapshot dict of all recorded performance counters."""
    with _PERF_LOCK:
        return dict(_PERF_COUNTERS)


def record_perf_counter(name: str, delta: float = 1) -> None:
    """Increment a performance counter if instrumentation is enabled."""
    if not _PERF_ENABLED:
        return
    with _PERF_LOCK:
        _PERF_COUNTERS[name] = _PERF_COUNTERS.get(name, 0) + delta


def _is_valid_version_id(val: Any) -> bool:
    return isinstance(val, str) and ".." not in val and bool(_VERSION_ID_RE.match(val))


def _is_versioned_runtime_layout(p: Path) -> bool:
    return (
        len(p.parents) >= 5
        and p.parents[3].name == "versions"
        and p.parents[1].name == "core"
        and p.parents[0].name == "lordofagent"
    )


class StateError(Exception):
    """Base error for state store operations."""


class CorruptStateError(StateError):
    """Raised when state.json is malformed or has an incompatible schema."""


class StateLockTimeoutError(StateError, TimeoutError):
    """Raised when acquiring state.lock exceeds the configured timeout."""


class ExplicitMutationMismatchError(StateError, AssertionError):
    """Raised in test runs when mutate_explicit() reports a changed flag that disagrees with the actual state diff."""


def _get_thread_lock(lock_path: Path) -> threading.RLock:
    key = os.path.normcase(os.path.abspath(str(lock_path)))
    with _THREAD_LOCKS_GUARD:
        lock = _THREAD_LOCKS.get(key)
        if lock is None:
            lock = threading.RLock()
            _THREAD_LOCKS[key] = lock
        return lock


def resolve_state_dir(
    explicit: str | Path | None = None,
    *,
    lexical: bool = False,
) -> Path:
    """Resolve the state directory from explicit path, env var, or OS default."""
    if explicit is not None and str(explicit).strip():
        raw = str(explicit).strip()
        return _lexical_runtime_path(raw) if lexical else Path(raw).expanduser().resolve()
    env_dir = os.environ.get("LORDOFAGENT_STATE_DIR", "").strip()
    if env_dir:
        return (
            _lexical_runtime_path(env_dir)
            if lexical
            else Path(env_dir).expanduser().resolve()
        )
    try:
        return get_platform().default_state_dir(lexical=lexical)
    except TypeError:
        p = get_platform().default_state_dir()
        return _lexical_runtime_path(str(p)) if lexical else p
    except NotImplementedError:
        local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
        if local_app_data:
            if lexical:
                return _lexical_runtime_path(
                    os.path.join(local_app_data, "LordOfAgent", "state")
                )
            return Path(local_app_data) / "LordOfAgent" / "state"
        if lexical:
            return _lexical_runtime_path("~/.local/share/LordOfAgent/state")
        return Path.home() / ".local" / "share" / "LordOfAgent" / "state"


def _lexical_runtime_path(raw: str) -> Path:
    return Path(os.path.abspath(os.path.expanduser(raw)))


def resolve_runtime_dir(
    explicit: str | Path | None = None,
    *,
    lexical: bool = False,
) -> Path:
    """Resolve the runtime directory from explicit path, env var, or OS default."""
    if explicit is not None and str(explicit).strip():
        raw = str(explicit).strip()
        return _lexical_runtime_path(raw) if lexical else Path(raw).expanduser().resolve()
    env_dir = os.environ.get("LORDOFAGENT_RUNTIME_DIR", "").strip()
    if env_dir:
        return (
            _lexical_runtime_path(env_dir)
            if lexical
            else Path(env_dir).expanduser().resolve()
        )
    try:
        return get_platform().default_runtime_dir(lexical=lexical)
    except NotImplementedError:
        local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
        if local_app_data:
            if lexical:
                return _lexical_runtime_path(
                    os.path.join(local_app_data, "LordOfAgent", "runtime")
                )
            return Path(local_app_data) / "LordOfAgent" / "runtime"
        if lexical:
            return _lexical_runtime_path("~/.local/share/LordOfAgent/runtime")
        return Path.home() / ".local" / "share" / "LordOfAgent" / "runtime"


def default_state() -> dict[str, Any]:
    """Return a clean default schema v2 state dictionary."""
    return {
        "schema_version": SCHEMA_VERSION,
        "paused": False,
        "updated_at": utc_now_iso(),
        "terminals": {},
        "sessions": {},
        "tasks": {},
        "works": {},
        "roundtables": {},
        "writer_reservations": {},
        "owner_events": [],
        "cards": [],
        "batches": {},
        "pending_receipts": {},
        "ledger": {},
        "history": [],
        "unread_task_ids": [],
        "flash_events": {},
        "last_source_by_target": {},
    }


def _validate_cards(cards: Any, *, copy_data: bool = True) -> list[dict[str, Any]]:
    """Validate card records and enforce unique card_ids and one-card membership."""
    if not isinstance(cards, list):
        raise CorruptStateError("Field 'cards' must be a list")

    seen_card_ids: set[str] = set()
    seen_members: set[str] = set()
    validated: list[dict[str, Any]] = []

    for idx, card in enumerate(cards):
        if not isinstance(card, dict):
            raise CorruptStateError(f"Field 'cards[{idx}]' must be an object")

        card_id = card.get("card_id")
        if not isinstance(card_id, str) or not card_id.strip():
            raise CorruptStateError(
                f"Field 'cards[{idx}].card_id' must be a non-empty string"
            )
        if card_id in seen_card_ids:
            raise CorruptStateError(f"Duplicate card_id in 'cards': {card_id!r}")
        seen_card_ids.add(card_id)

        if "name" not in card or not isinstance(card["name"], str):
            raise CorruptStateError(f"Field 'cards[{idx}].name' must be a string")
        if "note" not in card or not isinstance(card["note"], str):
            raise CorruptStateError(f"Field 'cards[{idx}].note' must be a string")

        order = card.get("order")
        if type(order) is not int:
            raise CorruptStateError(
                f"Field 'cards[{idx}].order' must be a non-boolean integer"
            )

        members = card.get("members")
        if not isinstance(members, list):
            raise CorruptStateError(f"Field 'cards[{idx}].members' must be a list")
        for m_idx, member in enumerate(members):
            if not isinstance(member, str) or not member.strip():
                raise CorruptStateError(
                    f"Field 'cards[{idx}].members[{m_idx}]' must be a non-empty string"
                )
            if member in seen_members:
                raise CorruptStateError(
                    f"Member {member!r} appears in multiple card entries"
                )
            seen_members.add(member)

        if "collapsed" not in card or not isinstance(card["collapsed"], bool):
            raise CorruptStateError(
                f"Field 'cards[{idx}].collapsed' must be a boolean"
            )

        for ts_field in ("created_at", "updated_at"):
            if ts_field in card and not isinstance(card[ts_field], str):
                raise CorruptStateError(
                    f"Field 'cards[{idx}].{ts_field}' must be a string"
                )

        if copy_data:
            validated.append(copy.deepcopy(card))

    return validated if copy_data else cards


def migrate_state(data: Any, *, copy_data: bool = True) -> dict[str, Any]:
    """Validate and forward-migrate v1 or v2 state dicts to schema v2 in memory."""
    if not isinstance(data, dict):
        raise CorruptStateError("State root must be a JSON object")

    version = data.get("schema_version")
    if type(version) is not int or version not in (1, 2):
        raise CorruptStateError(
            f"Unsupported schema_version {version!r}; expected one of (1, 2)"
        )

    paused = data.get("paused", False)
    if not isinstance(paused, bool):
        raise CorruptStateError("Field 'paused' must be a boolean")

    dict_fields = (
        "terminals",
        "sessions",
        "tasks",
        "works",
        "roundtables",
        "writer_reservations",
        "batches",
        "pending_receipts",
        "ledger",
        "last_source_by_target",
    )
    for field in dict_fields:
        if field in data and not isinstance(data[field], dict):
            raise CorruptStateError(f"Field '{field}' must be an object")

    rt_container = data.get("roundtables")
    if isinstance(rt_container, dict):
        for rtid, rtrec in rt_container.items():
            if not isinstance(rtid, str) or not rtid.strip():
                raise CorruptStateError("Field 'roundtables' keys must be non-empty strings")
            if not isinstance(rtrec, dict):
                raise CorruptStateError(f"Field 'roundtables[{rtid!r}]' must be an object")

    works_container = data.get("works")
    if isinstance(works_container, dict):
        for wid, wrec in works_container.items():
            if not isinstance(wid, str) or not wid.strip():
                raise CorruptStateError("Field 'works' keys must be non-empty strings")
            if not isinstance(wrec, dict):
                raise CorruptStateError(f"Field 'works[{wid!r}]' must be an object")
            if "owner_ref" in wrec and wrec["owner_ref"] is not None:
                oref = wrec["owner_ref"]
                okind = oref.get("kind") if isinstance(oref, dict) else None
                oid = oref.get("id") if isinstance(oref, dict) else None
                oskey = oref.get("session_key") if isinstance(oref, dict) else None
                if not isinstance(oref, dict) or okind not in WORK_OWNER_KINDS:
                    raise CorruptStateError(
                        f"Field 'works[{wid!r}].owner_ref' must have a valid kind"
                    )
                if okind in ("task", "session", "card") and (
                    (not isinstance(oid, str) or not oid.strip())
                    and not (okind == "session" and isinstance(oskey, str) and oskey.strip())
                ):
                    raise CorruptStateError(
                        f"Field 'works[{wid!r}].owner_ref' with kind {okind!r} must have non-empty id"
                    )
                if oid is not None and not isinstance(oid, str):
                    raise CorruptStateError(
                        f"Field 'works[{wid!r}].owner_ref.id' must be a string or null"
                    )
            if "round_ids" in wrec:
                rids = wrec["round_ids"]
                if not isinstance(rids, list) or not all(
                    isinstance(r, str) and r.strip() for r in rids
                ):
                    raise CorruptStateError(
                        f"Field 'works[{wid!r}].round_ids' must be a list of non-empty strings"
                    )
            if "queue" in wrec:
                qval = wrec["queue"]
                if not isinstance(qval, list) or not all(
                    isinstance(item, (dict, str)) for item in qval
                ):
                    raise CorruptStateError(
                        f"Field 'works[{wid!r}].queue' must be a list of objects or strings"
                    )
            if "version" in wrec:
                wver = wrec["version"]
                if type(wver) is not int or wver < 1:
                    raise CorruptStateError(
                        f"Field 'works[{wid!r}].version' must be a positive integer"
                    )

    tasks_container = data.get("tasks")
    if isinstance(tasks_container, dict):
        for tid, trec in tasks_container.items():
            if not isinstance(tid, str) or not tid.strip():
                raise CorruptStateError("Field 'tasks' keys must be non-empty strings")
            if not isinstance(trec, dict):
                raise CorruptStateError(f"Field 'tasks[{tid!r}]' must be an object")

    sessions_container = data.get("sessions")
    if isinstance(sessions_container, dict):
        for skey, srec in sessions_container.items():
            if not isinstance(skey, str) or not skey.strip():
                raise CorruptStateError("Field 'sessions' keys must be non-empty strings")
            if not isinstance(srec, dict):
                raise CorruptStateError(f"Field 'sessions[{skey!r}]' must be an object")
            for str_field in (
                "note",
                "user_label",
                "native_title",
                "first_prompt_title",
                "title_source",
            ):
                if (
                    str_field in srec
                    and srec[str_field] is not None
                    and not isinstance(srec[str_field], str)
                ):
                    raise CorruptStateError(
                        f"Field 'sessions[{skey!r}].{str_field}' must be a string or null"
                    )
            if (
                "title_source_mtimes" in srec
                and srec["title_source_mtimes"] is not None
            ):
                mtimes_val = srec["title_source_mtimes"]
                if not isinstance(mtimes_val, dict):
                    raise CorruptStateError(
                        f"Field 'sessions[{skey!r}].title_source_mtimes' must be an object"
                    )
                for mk, mv in mtimes_val.items():
                    if not isinstance(mk, str) or not mk.strip():
                        raise CorruptStateError(
                            f"Field 'sessions[{skey!r}].title_source_mtimes' keys must be non-empty strings"
                        )
                    if (
                        not isinstance(mv, (list, tuple))
                        or len(mv) != 2
                        or type(mv[0]) is not int
                        or type(mv[1]) is not int
                    ):
                        raise CorruptStateError(
                            f"Field 'sessions[{skey!r}].title_source_mtimes[{mk!r}]' must be [mtime_ns, size]"
                        )

    terminals_container = data.get("terminals")
    if isinstance(terminals_container, dict):
        for tid, trec in terminals_container.items():
            if not isinstance(tid, str) or not tid.strip():
                raise CorruptStateError("Field 'terminals' keys must be non-empty strings")
            if not isinstance(trec, dict):
                raise CorruptStateError(f"Field 'terminals[{tid!r}]' must be an object")
            if "backend" in trec and trec["backend"] is not None:
                bval = trec["backend"]
                if not isinstance(bval, str) or bval not in TERMINAL_BACKENDS:
                    raise CorruptStateError(
                        f"Field 'terminals[{tid!r}].backend' must be one of {TERMINAL_BACKENDS}"
                    )
            for str_field in ("launch_id", "wt_window_name", "wt_tab_title"):
                if (
                    str_field in trec
                    and trec[str_field] is not None
                    and not isinstance(trec[str_field], str)
                ):
                    raise CorruptStateError(
                        f"Field 'terminals[{tid!r}].{str_field}' must be a string or null"
                    )
            for int_field in (
                "wrapper_pid",
                "wrapper_started_at_ms",
                "cli_pid_started_at_ms",
            ):
                if (
                    int_field in trec
                    and trec[int_field] is not None
                    and type(trec[int_field]) is not int
                ):
                    raise CorruptStateError(
                        f"Field 'terminals[{tid!r}].{int_field}' must be an integer or null"
                    )

    for container_field in ("batches", "pending_receipts"):
        container = data.get(container_field)
        if container is None:
            continue
        for key, batch in container.items():
            if not isinstance(batch, dict):
                raise CorruptStateError(
                    f"Field '{container_field}[{key!r}]' must be an object"
                )
            if "status" in batch and not isinstance(batch["status"], str):
                raise CorruptStateError(
                    f"Field '{container_field}[{key!r}].status' must be a string"
                )
            if "items" in batch:
                items = batch["items"]
                if not isinstance(items, list) or not all(
                    isinstance(it, dict) for it in items
                ):
                    raise CorruptStateError(
                        f"Field '{container_field}[{key!r}].items' must be a list of objects"
                    )

    if "history" in data and not isinstance(data["history"], list):
        raise CorruptStateError("Field 'history' must be a list")

    owner_events_val: list[dict[str, Any]] = []
    if "owner_events" in data:
        raw_oe = data["owner_events"]
        if not isinstance(raw_oe, list) or not all(isinstance(ev, dict) for ev in raw_oe):
            raise CorruptStateError("Field 'owner_events' must be a list of objects")
        owner_events_val = copy.deepcopy(raw_oe) if copy_data else raw_oe

    cards_val: list[dict[str, Any]] = []
    if "cards" in data:
        cards_val = _validate_cards(data["cards"], copy_data=copy_data)

    unread_val: list[str] = []
    if "unread_task_ids" in data:
        raw_unread = data["unread_task_ids"]
        if not isinstance(raw_unread, list):
            raise CorruptStateError("Field 'unread_task_ids' must be a list")
        seen_unread: set[str] = set()
        for idx, tid in enumerate(raw_unread):
            if not isinstance(tid, str) or not tid.strip():
                raise CorruptStateError(
                    f"Field 'unread_task_ids[{idx}]' must be a non-empty string"
                )
            if tid not in seen_unread:
                seen_unread.add(tid)
                unread_val.append(tid)

    flash_val: dict[str, Any] = {}
    if "flash_events" in data:
        raw_flash = data["flash_events"]
        if not isinstance(raw_flash, dict):
            raise CorruptStateError("Field 'flash_events' must be an object")
        for ek, ev in raw_flash.items():
            if not isinstance(ek, str) or not ek.strip():
                raise CorruptStateError(
                    "Field 'flash_events' keys must be non-empty strings"
                )
            if not isinstance(ev, (dict, str)):
                raise CorruptStateError(
                    f"Field 'flash_events[{ek!r}]' must be an object or string"
                )
        flash_val = copy.deepcopy(raw_flash) if copy_data else raw_flash

    # Fast path for freshly decoded current-schema dicts: avoid full deep-copy churn.
    if not copy_data:
        normalized: dict[str, Any] = {
            "schema_version": SCHEMA_VERSION,
            "paused": paused,
            "updated_at": (
                data["updated_at"]
                if isinstance(data.get("updated_at"), str)
                else utc_now_iso()
            ),
        }
        for field in dict_fields:
            normalized[field] = data[field] if field in data else {}
        normalized["history"] = data["history"] if "history" in data else []
        normalized["owner_events"] = owner_events_val
        normalized["cards"] = cards_val
        normalized["unread_task_ids"] = unread_val
        normalized["flash_events"] = flash_val
        return normalized

    normalized = default_state()
    normalized["paused"] = paused
    if isinstance(data.get("updated_at"), str):
        normalized["updated_at"] = data["updated_at"]
    for field in dict_fields:
        if field in data:
            normalized[field] = copy.deepcopy(data[field])
    if "history" in data:
        normalized["history"] = copy.deepcopy(data["history"])
    normalized["owner_events"] = owner_events_val
    normalized["cards"] = cards_val
    normalized["unread_task_ids"] = unread_val
    normalized["flash_events"] = flash_val
    return normalized


def validate_state(data: Any, *, copy_data: bool = True) -> dict[str, Any]:
    """Validate state structure and forward-migrate schema v1 -> v2; raise CorruptStateError on error."""
    return migrate_state(data, copy_data=copy_data)


class StateLock:
    """Cross-process + thread-safe lock around state.lock."""

    def __init__(self, lock_path: str | Path, timeout: float = 5.0) -> None:
        self.lock_path = Path(lock_path)
        self.timeout = max(0.0, float(timeout))
        self._thread_lock = _get_thread_lock(self.lock_path)
        self._fd: int | None = None
        self._locked_os = False
        self._acquired_at_mono: float | None = None

    def __enter__(self) -> StateLock:
        t0 = time.perf_counter() if _PERF_ENABLED else 0.0
        deadline = time.monotonic() + self.timeout
        acquired_thread = self._thread_lock.acquire(timeout=self.timeout)
        if not acquired_thread:
            raise StateLockTimeoutError(
                f"Timed out after {self.timeout:.2f}s waiting for thread lock {self.lock_path}"
            )
        try:
            self.lock_path.parent.mkdir(parents=True, exist_ok=True)
            fd = os.open(str(self.lock_path), os.O_CREAT | os.O_RDWR, 0o600)
            self._fd = fd
            self._acquire_os_lock(fd, deadline=deadline)
            self._locked_os = True
            if _PERF_ENABLED:
                now_p = time.perf_counter()
                record_perf_counter("lock_acquires", 1)
                record_perf_counter("lock_wait_ms", (now_p - t0) * 1000.0)
                self._acquired_at_mono = now_p
            return self
        except Exception:
            self._cleanup_on_error()
            raise

    def _acquire_os_lock(self, fd: int, *, deadline: float | None = None) -> None:
        if deadline is None:
            deadline = time.monotonic() + self.timeout
        attempt = 0
        while True:
            try:
                if os.name == "nt":
                    os.lseek(fd, 0, os.SEEK_SET)
                    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                else:  # pragma: no cover - POSIX fallback
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return
            except OSError as exc:
                now = time.monotonic()
                if now >= deadline:
                    raise StateLockTimeoutError(
                        f"Timed out after {self.timeout:.2f}s waiting for {self.lock_path}"
                    ) from exc
                delay = min(0.015, 0.002 * (1.4 ** min(attempt, 6)))
                attempt += 1
                time.sleep(min(delay, max(0.001, deadline - now)))

    def _cleanup_on_error(self) -> None:
        if self._fd is not None:
            if self._locked_os:
                try:
                    if os.name == "nt":
                        os.lseek(self._fd, 0, os.SEEK_SET)
                        msvcrt.locking(self._fd, msvcrt.LK_UNLCK, 1)
                    else:  # pragma: no cover - POSIX fallback
                        fcntl.flock(self._fd, fcntl.LOCK_UN)
                except OSError:
                    pass
                self._locked_os = False
            try:
                os.close(self._fd)
            except OSError:
                pass
            self._fd = None
        self._thread_lock.release()

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if _PERF_ENABLED and self._acquired_at_mono is not None:
            record_perf_counter(
                "lock_held_ms", (time.perf_counter() - self._acquired_at_mono) * 1000.0
            )
            self._acquired_at_mono = None
        self._cleanup_on_error()


def _is_retryable_win_replace(exc: OSError) -> bool:
    if isinstance(exc, PermissionError):
        return True
    return getattr(exc, "winerror", None) in (5, 32)


def stage_temp_bytes(path: Path, payload: bytes) -> Path:
    """Write payload into a unique fsynced temp file in path's parent directory."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_name = (
        f".{path.name}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:8]}.tmp"
    )
    tmp_path = path.parent / tmp_name
    try:
        with open(tmp_path, "wb") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        return tmp_path
    except Exception:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass
        raise


def replace_with_retry(tmp_path: Path, path: Path, retries: int = 12) -> None:
    """Atomically replace path with tmp_path using Windows sharing-retry backoff."""
    attempts = max(1, int(retries))
    for attempt in range(attempts):
        try:
            os.replace(tmp_path, path)
            return
        except OSError as exc:
            if not _is_retryable_win_replace(exc) or attempt == attempts - 1:
                raise
            time.sleep(min(0.05, 0.005 * (2 ** min(attempt, 4))))


def atomic_write_bytes(path: Path, payload: bytes, retries: int = 12) -> None:
    """Write bytes atomically using temp file + flush + fsync + os.replace."""
    tmp_path = stage_temp_bytes(path, payload)
    try:
        replace_with_retry(tmp_path, path, retries=retries)
    finally:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass


def atomic_write_json(
    path: Path, data: Any, retries: int = 12, *, compact: bool = False
) -> int:
    """Serialize data as UTF-8 JSON without BOM and replace path atomically. Returns byte length."""
    if compact:
        text = json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n"
    else:
        text = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    payload = text.encode("utf-8")
    atomic_write_bytes(path, payload, retries=retries)
    return len(payload)


def atomic_remove(path: Path, retries: int = 12) -> None:
    """Remove a file safely with Windows sharing retry; ignore missing files."""
    attempts = max(1, int(retries))
    for attempt in range(attempts):
        try:
            path.unlink()
            return
        except FileNotFoundError:
            return
        except OSError as exc:
            if not _is_retryable_win_replace(exc) or attempt == attempts - 1:
                raise
            time.sleep(min(0.05, 0.005 * (2 ** min(attempt, 4))))


def build_staged_active_index(state: dict[str, Any]) -> dict[str, Any]:
    """Build lightweight index of targets that currently hold a 'staged' batch."""
    targets: dict[str, dict[str, Any]] = {}
    for target_key, batch in state.get("batches", {}).items():
        if not isinstance(batch, dict):
            continue
        items = batch.get("items")
        if batch.get("status") != "staged" or not isinstance(items, list) or not items:
            continue
        cli = batch.get("target_cli")
        session_id = None
        parsed = parse_session_key(target_key)
        if parsed is not None:
            cli, session_id = parsed
        term_id = batch.get("target_term_id") or parse_term_target_key(target_key)
        targets[target_key] = {
            "batch_id": batch.get("batch_id"),
            "cli": cli,
            "session_id": session_id,
            "term_id": term_id,
            "item_count": len(items),
        }
    return {
        "schema_version": SCHEMA_VERSION,
        "updated_at": state.get("updated_at") or utc_now_iso(),
        "targets": targets,
    }


class StateStore:
    """Manages locked, atomic reads and mutations of LordOfAgent state."""

    def __init__(
        self, state_dir: str | Path | None = None, lock_timeout: float = 5.0
    ) -> None:
        self.state_dir = resolve_state_dir(state_dir)
        self.lock_timeout = lock_timeout
        self.last_sync_warning: str | None = None

    @property
    def state_path(self) -> Path:
        return self.state_dir / STATE_FILENAME

    @property
    def lock_path(self) -> Path:
        return self.state_dir / LOCK_FILENAME

    @property
    def paused_flag_path(self) -> Path:
        return self.state_dir / PAUSED_FLAG_FILENAME

    @property
    def staged_active_path(self) -> Path:
        return self.state_dir / STAGED_ACTIVE_FILENAME

    def _read_for_mutation_unlocked(
        self,
        *,
        need_raw_canonical: bool = False,
    ) -> tuple[dict[str, Any], int | None, bool, str | None]:
        raw_bytes: bytes | None = None
        for attempt in range(8):
            try:
                raw_bytes = self.state_path.read_bytes()
                break
            except FileNotFoundError:
                return default_state(), None, False, None
            except OSError as exc:
                if _is_retryable_win_replace(exc) and attempt < 7:
                    time.sleep(min(0.025, 0.005 * (2 ** min(attempt, 3))))
                    continue
                raise CorruptStateError(
                    f"Failed to parse state file {self.state_path}: {exc}"
                ) from exc
        assert raw_bytes is not None
        if _PERF_ENABLED:
            record_perf_counter("state_reads", 1)
            record_perf_counter("state_read_bytes", len(raw_bytes))
        try:
            raw = raw_bytes.decode("utf-8")
            parsed = json.loads(raw)
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise CorruptStateError(
                f"Failed to parse state file {self.state_path}: {exc}"
            ) from exc
        orig_schema = (
            parsed.get("schema_version")
            if isinstance(parsed, dict) and type(parsed.get("schema_version")) is int
            else None
        )
        validated = validate_state(parsed, copy_data=False)
        raw_canonical = (
            _extract_canonical_raw_body(raw, parsed, validated, orig_schema)
            if need_raw_canonical
            else None
        )
        return validated, orig_schema, True, raw_canonical

    def _read_with_orig_schema_unlocked(self) -> tuple[dict[str, Any], int | None]:
        state, orig_schema, _, _ = self._read_for_mutation_unlocked(
            need_raw_canonical=False
        )
        return state, orig_schema

    def _read_unvalidated_unlocked(self) -> dict[str, Any]:
        state, _ = self._read_with_orig_schema_unlocked()
        return state

    def _check_runtime_allows_schema_upgrade(self, orig_schema: int | None) -> None:
        if orig_schema is not None and orig_schema >= SCHEMA_VERSION and self.state_path.exists():
            return
        lex_file = Path(os.path.abspath(__file__))
        this_file = Path(__file__).resolve()
        lex_match = _is_versioned_runtime_layout(lex_file)
        res_match = _is_versioned_runtime_layout(this_file)
        if not lex_match and not res_match:
            return
        rt_root = lex_file.parents[4] if lex_match else this_file.parents[4]
        versions_dir = rt_root / "versions"
        fail_msg = "Cannot confirm active runtime schema_version; aborting schema upgrade/creation"

        try:
            rt_st = os.lstat(str(rt_root))
            ver_st = os.lstat(str(versions_dir))
        except OSError as exc:
            raise StateError(fail_msg) from exc
        if (
            (getattr(rt_st, "st_file_attributes", 0) & 0x400)
            or not stat.S_ISDIR(rt_st.st_mode)
            or rt_root.is_symlink()
            or (getattr(ver_st, "st_file_attributes", 0) & 0x400)
            or not stat.S_ISDIR(ver_st.st_mode)
            or versions_dir.is_symlink()
        ):
            raise StateError(fail_msg)

        rt_real = os.path.normcase(str(rt_root.resolve())).rstrip("\\/") + os.sep
        versions_real = os.path.normcase(str(versions_dir.resolve())).rstrip("\\/") + os.sep
        if not versions_real.startswith(rt_real):
            raise StateError(fail_msg)

        ptr_path = rt_root / "current.json"
        raw: bytes | None = None
        for attempt in range(10):
            try:
                if ptr_path.is_symlink():
                    raise StateError(fail_msg)
                st = os.lstat(str(ptr_path))
                if (getattr(st, "st_file_attributes", 0) & 0x400) or not stat.S_ISREG(st.st_mode):
                    raise StateError(fail_msg)
                if not os.path.normcase(str(ptr_path.resolve())).startswith(rt_real):
                    raise StateError(fail_msg)
                raw = ptr_path.read_bytes()
                break
            except FileNotFoundError as exc:
                raise StateError(fail_msg) from exc
            except OSError as exc:
                if not _is_retryable_win_replace(exc) or attempt == 9:
                    raise StateError(fail_msg) from exc
                time.sleep(min(0.05, 0.005 * (2 ** min(attempt, 4))))
        if raw is None:
            raise StateError(fail_msg)
        try:
            ptr_obj = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError, RecursionError) as exc:
            raise StateError(fail_msg) from exc
        if not isinstance(ptr_obj, dict):
            raise StateError(fail_msg)

        vid = ptr_obj.get("version_id")
        if not _is_valid_version_id(vid):
            raise StateError(fail_msg)

        def _is_hex64(val: Any) -> bool:
            return (
                isinstance(val, str)
                and len(val) == 64
                and all(ch in "0123456789abcdefABCDEF" for ch in val)
            )

        def _read_committed_manifest(
            cand_vid: str, *, ptr_tree_sha: str | None = None
        ) -> dict[str, Any] | None:
            if not _is_valid_version_id(cand_vid):
                raise StateError(fail_msg)
            vdir = versions_dir / cand_vid
            cpath = vdir / ".committed"
            mpath = vdir / "manifest.json"
            try:
                vst = os.lstat(str(vdir))
            except (FileNotFoundError, NotADirectoryError):
                return None
            except OSError as exc:
                raise StateError(fail_msg) from exc
            if (getattr(vst, "st_file_attributes", 0) & 0x400) or not stat.S_ISDIR(vst.st_mode) or vdir.is_symlink():
                raise StateError(fail_msg)

            try:
                cst = os.lstat(str(cpath))
            except (FileNotFoundError, NotADirectoryError):
                return None
            except OSError as exc:
                raise StateError(fail_msg) from exc
            if (getattr(cst, "st_file_attributes", 0) & 0x400) or not stat.S_ISREG(cst.st_mode) or cpath.is_symlink():
                raise StateError(fail_msg)

            vdir_real = os.path.normcase(str(vdir.resolve())).rstrip("\\/") + os.sep
            cpath_real = os.path.normcase(str(cpath.resolve()))
            if not vdir_real.startswith(versions_real) or not cpath_real.startswith(vdir_real):
                raise StateError(fail_msg)

            craw: bytes | None = None
            for attempt in range(10):
                try:
                    if cpath.is_symlink():
                        raise StateError(fail_msg)
                    cst2 = os.lstat(str(cpath))
                    if (getattr(cst2, "st_file_attributes", 0) & 0x400) or not stat.S_ISREG(cst2.st_mode):
                        raise StateError(fail_msg)
                    if not os.path.normcase(str(cpath.resolve())).startswith(vdir_real):
                        raise StateError(fail_msg)
                    craw = cpath.read_bytes()
                    break
                except FileNotFoundError:
                    return None
                except OSError as exc:
                    if not _is_retryable_win_replace(exc) or attempt == 9:
                        raise StateError(fail_msg) from exc
                    time.sleep(min(0.05, 0.005 * (2 ** min(attempt, 4))))
            if craw is None:
                raise StateError(fail_msg)
            try:
                cobj = json.loads(craw.decode("utf-8"))
            except (UnicodeDecodeError, ValueError, RecursionError) as exc:
                raise StateError(fail_msg) from exc
            if not isinstance(cobj, dict) or cobj.get("version_id") != cand_vid:
                raise StateError(fail_msg)

            mraw: bytes | None = None
            for attempt in range(10):
                try:
                    if mpath.is_symlink():
                        raise StateError(fail_msg)
                    mst = os.lstat(str(mpath))
                    if (getattr(mst, "st_file_attributes", 0) & 0x400) or not stat.S_ISREG(mst.st_mode):
                        raise StateError(fail_msg)
                    if not os.path.normcase(str(mpath.resolve())).startswith(vdir_real):
                        raise StateError(fail_msg)
                    mraw = mpath.read_bytes()
                    break
                except FileNotFoundError as exc:
                    raise StateError(fail_msg) from exc
                except OSError as exc:
                    if not _is_retryable_win_replace(exc) or attempt == 9:
                        raise StateError(fail_msg) from exc
                    time.sleep(min(0.05, 0.005 * (2 ** min(attempt, 4))))
            if mraw is None:
                raise StateError(fail_msg)
            try:
                man = json.loads(mraw.decode("utf-8"))
            except (UnicodeDecodeError, ValueError, RecursionError) as exc:
                raise StateError(fail_msg) from exc
            if (
                not isinstance(man, dict)
                or man.get("version_id") != cand_vid
                or type(man.get("schema_version")) is not int
                or man["schema_version"] < 1
            ):
                raise StateError(fail_msg)

            man_tree = man.get("tree_sha256")
            c_tree = cobj.get("tree_sha256")
            if c_tree is not None and not _is_hex64(c_tree):
                raise StateError(fail_msg)
            if man_tree is not None and not _is_hex64(man_tree):
                raise StateError(fail_msg)
            if isinstance(c_tree, str) and (not isinstance(man_tree, str) or c_tree != man_tree):
                raise StateError(fail_msg)
            if ptr_tree_sha is not None:
                if not isinstance(man_tree, str) or ptr_tree_sha != man_tree:
                    raise StateError(fail_msg)
                if c_tree is not None and ptr_tree_sha != c_tree:
                    raise StateError(fail_msg)
            man_pyc = man.get("fast_entry_pyc_sha256")
            c_pyc = cobj.get("fast_entry_pyc_sha256")
            if isinstance(man_pyc, dict) and isinstance(c_pyc, dict) and c_pyc != man_pyc:
                raise StateError(fail_msg)
            return man

        raw_ptr_tree = ptr_obj.get("tree_sha256")
        if raw_ptr_tree is not None and not _is_hex64(raw_ptr_tree):
            raise StateError(fail_msg)
        ptr_tree_arg = raw_ptr_tree if isinstance(raw_ptr_tree, str) else None

        man = _read_committed_manifest(vid, ptr_tree_sha=ptr_tree_arg)
        if man is not None:
            ptr_schema = ptr_obj.get("schema_version")
            if type(ptr_schema) is not int or ptr_schema != man["schema_version"]:
                raise StateError(fail_msg)
            if man.get("tree_sha256") is not None and not _is_hex64(ptr_tree_arg):
                raise StateError(fail_msg)
            active_schema = man["schema_version"]
        else:
            prev_vid = ptr_obj.get("previous_version")
            if not _is_valid_version_id(prev_vid) or prev_vid == vid:
                raise StateError(fail_msg)
            prev_man = _read_committed_manifest(prev_vid)
            if prev_man is None:
                raise StateError(fail_msg)
            active_schema = prev_man["schema_version"]

        if active_schema < SCHEMA_VERSION:
            raise StateError(
                f"Active runtime rolled back to older schema_version {active_schema} < {SCHEMA_VERSION}; "
                "aborting state schema upgrade/creation"
            )

    def load(self, *, fail_open: bool = False) -> dict[str, Any]:
        """Load current state, validating schema. Optionally fail open to default state."""
        try:
            return self._read_unvalidated_unlocked()
        except CorruptStateError:
            if fail_open:
                return default_state()
            raise

    def sync_fast_flags(self, state: dict[str, Any]) -> None:
        """Synchronize paused.flag and staged_active.json with the given state only when changed."""
        errors: list[OSError] = []
        try:
            if state.get("paused") is True:
                if not self.paused_flag_path.is_file():
                    atomic_write_bytes(self.paused_flag_path, b"paused\n")
                    record_perf_counter("fast_flag_writes", 1)
            else:
                if self.paused_flag_path.exists():
                    atomic_remove(self.paused_flag_path)
                    record_perf_counter("fast_flag_writes", 1)
        except OSError as exc:
            errors.append(exc)

        try:
            staged_index = build_staged_active_index(state)
            if staged_index["targets"]:
                need_write = True
                if self.staged_active_path.is_file():
                    try:
                        cur_idx = json.loads(
                            self.staged_active_path.read_text(encoding="utf-8")
                        )
                        if (
                            isinstance(cur_idx, dict)
                            and cur_idx.get("schema_version") == staged_index["schema_version"]
                            and cur_idx.get("targets") == staged_index["targets"]
                        ):
                            need_write = False
                    except (OSError, ValueError):
                        need_write = True
                if need_write:
                    atomic_write_json(
                        self.staged_active_path, staged_index, compact=True
                    )
                    record_perf_counter("staged_index_writes", 1)
            else:
                if self.staged_active_path.exists():
                    atomic_remove(self.staged_active_path)
                    record_perf_counter("staged_index_writes", 1)
        except OSError as exc:
            errors.append(exc)

        if errors:
            raise errors[0]

    def _sync_fast_flags_best_effort(self, state: dict[str, Any]) -> str | None:
        """Treat derived fast-path files as repairable caches after canonical commit."""
        try:
            self.sync_fast_flags(state)
            self.last_sync_warning = None
            return None
        except Exception as exc:
            msg = f"{type(exc).__name__}: {exc}"
            self.last_sync_warning = msg
            return msg

    def _commit_mutated_state_unlocked(
        self,
        state: dict[str, Any],
        *,
        after_json: str | None = None,
    ) -> None:
        can_reuse = (
            after_json is not None
            and state.get("schema_version") == SCHEMA_VERSION
            and tuple(state.keys()) == _CANONICAL_STATE_KEYS
        )
        old_updated_at = state.get("updated_at")
        old_unread = state.get("unread_task_ids")
        old_unread_len = len(old_unread) if isinstance(old_unread, list) else -1
        state["schema_version"] = SCHEMA_VERSION
        new_updated_at = utc_now_iso()
        state["updated_at"] = new_updated_at
        validated = validate_state(state, copy_data=False)
        spliced: str | None = None
        if can_reuse and len(validated["unread_task_ids"]) == old_unread_len:
            assert after_json is not None
            spliced = _splice_updated_at_into_compact_json(
                after_json,
                paused=validated["paused"],
                old_updated_at=old_updated_at,
                new_updated_at=new_updated_at,
            )
        if spliced is not None:
            payload = (spliced + "\n").encode("utf-8")
            atomic_write_bytes(self.state_path, payload)
            nbytes = len(payload)
        else:
            nbytes = atomic_write_json(self.state_path, validated, compact=True)
        record_perf_counter("state_writes", 1)
        record_perf_counter("state_write_bytes", nbytes)
        self._sync_fast_flags_best_effort(validated)

    def _finish_noop_unlocked(
        self,
        state: dict[str, Any],
        *,
        had_sync_warning: bool,
    ) -> None:
        record_perf_counter("state_noop_skips", 1)
        if had_sync_warning or (
            bool(state.get("paused") is True) != self.paused_flag_path.exists()
        ):
            self._sync_fast_flags_best_effort(state)

    def mutate(self, fn: Callable[[dict[str, Any]], T]) -> T:
        """Acquire StateLock, load latest state, apply fn(state), save atomically when changed."""
        self.state_dir.mkdir(parents=True, exist_ok=True)
        had_sync_warning = self.last_sync_warning is not None
        self.last_sync_warning = None
        with StateLock(self.lock_path, timeout=self.lock_timeout):
            state, orig_schema, state_existed, raw_canonical = (
                self._read_for_mutation_unlocked(need_raw_canonical=True)
            )
            self._check_runtime_allows_schema_upgrade(orig_schema)
            before_json: str | None = None
            if state_existed and orig_schema == SCHEMA_VERSION:
                before_json = (
                    raw_canonical
                    if raw_canonical is not None
                    else json.dumps(state, ensure_ascii=False, separators=(",", ":"))
                )
            result = fn(state)
            self._check_runtime_allows_schema_upgrade(orig_schema)
            after_json: str | None = None
            if before_json is not None:
                after_json = json.dumps(
                    state, ensure_ascii=False, separators=(",", ":")
                )
                if after_json == before_json:
                    self._finish_noop_unlocked(state, had_sync_warning=had_sync_warning)
                    return result
            self._commit_mutated_state_unlocked(state, after_json=after_json)
            return result

    def mutate_explicit(
        self,
        fn: Callable[[dict[str, Any]], tuple[bool, T]],
    ) -> T:
        """Acquire StateLock, apply fn(state) -> (changed, result), and save only when changed.

        In production runs, avoids before/after JSON serialization on unchanged paths and
        serializes once on changed paths. In test runs, also runs the legacy JSON diff and
        raises ExplicitMutationMismatchError if reported_changed disagrees with the real diff.
        """
        self.state_dir.mkdir(parents=True, exist_ok=True)
        had_sync_warning = self.last_sync_warning is not None
        self.last_sync_warning = None
        verify_diff = _is_test_mode_active()
        with StateLock(self.lock_path, timeout=self.lock_timeout):
            state, orig_schema, state_existed, raw_canonical = (
                self._read_for_mutation_unlocked(need_raw_canonical=verify_diff)
            )
            self._check_runtime_allows_schema_upgrade(orig_schema)
            before_json: str | None = None
            if verify_diff:
                before_json = (
                    raw_canonical
                    if (
                        state_existed
                        and orig_schema == SCHEMA_VERSION
                        and raw_canonical is not None
                    )
                    else json.dumps(state, ensure_ascii=False, separators=(",", ":"))
                )
            ret = fn(state)
            if (
                not isinstance(ret, tuple)
                or len(ret) != 2
                or not isinstance(ret[0], bool)
            ):
                raise TypeError(
                    "mutate_explicit callback must return a (bool, result) 2-tuple"
                )
            reported_changed, result = ret
            self._check_runtime_allows_schema_upgrade(orig_schema)

            after_json: str | None = None
            if before_json is not None:
                after_json = json.dumps(
                    state, ensure_ascii=False, separators=(",", ":")
                )
                actual_changed = after_json != before_json
                if actual_changed != reported_changed:
                    raise ExplicitMutationMismatchError(
                        f"mutate_explicit mismatch: caller reported changed={reported_changed!r} "
                        f"but actual state diff is changed={actual_changed!r}"
                    )

            must_write_schema = (not state_existed) or (orig_schema != SCHEMA_VERSION)
            if not must_write_schema and not reported_changed:
                self._finish_noop_unlocked(state, had_sync_warning=had_sync_warning)
                return result

            self._commit_mutated_state_unlocked(state, after_json=after_json)
            return result
