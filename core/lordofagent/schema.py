"""Schema constants, identifiers, and marker helpers for LordOfAgent v2."""

from __future__ import annotations

from datetime import datetime, timezone
import re
import uuid

SCHEMA_VERSION = 2
CORE_VERSION = "0.9.3"
CORE_PROTOCOL_VERSION = 2
MIN_EXTENSION_VERSION = "0.3.0"

TERMINAL_BACKENDS: tuple[str, ...] = ("vscode", "windowsTerminal", "iterm2")

TITLE_SOURCES: tuple[str, ...] = ("user", "native", "first_prompt", "task", "generic")

SUPPORTED_CLIS: tuple[str, ...] = ("claude", "codex", "agy")

TASK_CLIS: tuple[str, ...] = ("codex", "agy")

NOTE_ONLY_TASK_CLI = "note_only"
NOTE_TASK_CLI = "claude_note"
HANDOFF_TASK_CLI = "claude_handoff"
NOTE_TASK_CLIS: tuple[str, ...] = (
    NOTE_ONLY_TASK_CLI,
    NOTE_TASK_CLI,
    HANDOFF_TASK_CLI,
)
ALL_TASK_CLIS: tuple[str, ...] = (
    "codex",
    "agy",
    "claude_note",
    "claude_handoff",
    "note_only",
)


def is_note_task_cli(cli: str | None) -> bool:
    """Return True if cli represents a note-only / copy-for-user task record."""
    return isinstance(cli, str) and cli.strip().lower() in NOTE_TASK_CLIS

TASK_ROLES: tuple[str, ...] = ("worker", "reviewer", "commander")

WORK_OWNER_KINDS: tuple[str, ...] = (
    "task",
    "session",
    "card",
    "human",
    "owner_unverified",
)

ROUND_STATUSES: tuple[str, ...] = (
    "queued",
    "starting",
    "running",
    "cancelling",
    "stop_unconfirmed",
    "completed",
    "completed_unconfirmed",
    "needs_review",
    "failed",
    "cancelled",
)

ROUND_SUB_STATES: tuple[str, ...] = (
    "waiting_approval",
    "waiting_user",
    "waiting_child",
    "held",
)

ROW_STATUS_WORDS: tuple[str, ...] = (
    "待审批",
    "等你回复",
    "等子任务",
    "已暂挂",
    "取消中",
    "停止未确认",
    "启动中",
    "运行中",
    "排队",
    "待核实",
    "待确认",
    "失败",
    "已取消",
    "已完成",
    "空闲",
)

TASK_STATUSES: tuple[str, ...] = (
    "queued",
    "starting",
    "running",
    "cancelling",
    "stop_unconfirmed",
    "completed",
    "completed_unconfirmed",
    "needs_review",
    "failed",
    "cancelled",
    "waiting_approval",
    "waiting_user",
    "taken_over",
)

ACTIVE_TASK_STATUSES: tuple[str, ...] = (
    "queued",
    "starting",
    "running",
    "cancelling",
    "stop_unconfirmed",
    "waiting_approval",
    "waiting_user",
)

TERMINAL_TASK_STATUSES: frozenset[str] = frozenset(
    {
        "completed",
        "completed_unconfirmed",
        "needs_review",
        "failed",
        "cancelled",
        "taken_over",
    }
)

LIVE_WRITER_TASK_STATUSES: frozenset[str] = frozenset(
    {"starting", "running", "cancelling", "stop_unconfirmed", "waiting_approval"}
)

UNREAD_TRIGGER_TASK_STATUSES: frozenset[str] = frozenset(
    {
        "completed",
        "completed_unconfirmed",
        "needs_review",
        "stop_unconfirmed",
        "failed",
        "waiting_approval",
        "waiting_user",
    }
)

CLI_ASSISTANT_LABELS: dict[str, str] = {
    "claude": "Claude",
    "codex": "Codex",
    "agy": "agy",
}

PACKING_MODES: tuple[str, ...] = ("full_qa", "index_only", "independent_review")

MODE_LABELS_CN: dict[str, str] = {
    "full_qa": "完整问答",
    "index_only": "只给每轮问题首行",
    "independent_review": "独立审查",
}

SESSION_STATUSES: tuple[str, ...] = (
    "running",
    "waiting_for_approval",
    "your_turn",
    "idle",
    "unknown",
    "hook_untrusted",
    "closed",
)

BINDING_STATES: tuple[str, ...] = (
    "pending_first_turn",
    "pending_reopen",
    "locked",
    "unbound",
)

BATCH_STATUSES: tuple[str, ...] = (
    "staged",
    "verifying",
    "attached",
    "unconfirmed",
    "interrupted",
)

ITEM_STATUSES: tuple[str, ...] = (
    "staged",
    "verifying",
    "attached",
    "unconfirmed",
    "interrupted",
)

IN_FLIGHT_ITEM_STATUSES: frozenset[str] = frozenset(
    {"staged", "verifying", "unconfirmed"}
)

MARKER_PREFIX = "[LOA-REF v1 "
MARKER_REGEX = re.compile(r"\[LOA-REF v1 id=([^\]\s]+)\]")


def utc_now_iso() -> str:
    """Return an ISO-8601 UTC timestamp with millisecond precision."""
    return (
        datetime.now(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def validate_cli(cli: str) -> str:
    """Validate and return a supported CLI identifier."""
    if cli not in SUPPORTED_CLIS:
        raise ValueError(f"Unsupported CLI {cli!r}; expected one of {SUPPORTED_CLIS}")
    return cli


def validate_mode(mode: str) -> str:
    """Validate and return a supported packing mode."""
    if mode not in PACKING_MODES:
        raise ValueError(f"Unsupported mode {mode!r}; expected one of {PACKING_MODES}")
    return mode


def mode_family_for(mode: str) -> str:
    """Return 'review' for independent_review and 'normal' otherwise."""
    validate_mode(mode)
    return "review" if mode == "independent_review" else "normal"


def make_item_id() -> str:
    """Generate a unique batch item identifier."""
    return f"itm_{uuid.uuid4().hex[:12]}"


def make_batch_id() -> str:
    """Generate a unique batch identifier."""
    return f"b_{uuid.uuid4().hex[:12]}"


def make_history_id() -> str:
    """Generate a unique handoff history identifier."""
    return f"hist_{uuid.uuid4().hex[:12]}"


def make_card_id() -> str:
    """Generate a unique card identifier."""
    return f"card_{uuid.uuid4().hex[:12]}"


def make_task_id() -> str:
    """Generate a unique background round identifier."""
    return f"task_{uuid.uuid4().hex[:12]}"


def make_work_id() -> str:
    """Generate a unique task (work) identifier with dedicated prefix."""
    return f"work_{uuid.uuid4().hex[:12]}"


def make_owner_event_id() -> str:
    """Generate a unique durable owner event identifier."""
    return f"oe_{uuid.uuid4().hex[:12]}"


def make_obligation_id() -> str:
    """Generate a unique launch start-obligation identifier."""
    return f"obl_{uuid.uuid4().hex[:12]}"


def make_followup_id() -> str:
    """Generate a unique queued follow-up identifier."""
    return f"fu_{uuid.uuid4().hex[:12]}"


def validate_round_sub_state(sub_state: str | None) -> str | None:
    """Validate and return a supported round sub_state or None."""
    if sub_state is None:
        return None
    if sub_state not in ROUND_SUB_STATES:
        raise ValueError(
            f"Unsupported round sub_state {sub_state!r}; expected one of {ROUND_SUB_STATES}"
        )
    return sub_state


def validate_task_cli(cli: str) -> str:
    """Validate and return a supported background task CLI identifier."""
    if cli not in TASK_CLIS:
        raise ValueError(f"Unsupported task CLI {cli!r}; expected one of {TASK_CLIS}")
    return cli


def validate_task_role(role: str) -> str:
    """Validate and return a supported background task role."""
    if role not in TASK_ROLES:
        raise ValueError(f"Unsupported task role {role!r}; expected one of {TASK_ROLES}")
    return role


def validate_task_status(status: str) -> str:
    """Validate and return a supported background task status."""
    if status not in TASK_STATUSES:
        raise ValueError(
            f"Unsupported task status {status!r}; expected one of {TASK_STATUSES}"
        )
    return status


def validate_terminal_backend(backend: str) -> str:
    """Validate and return a supported terminal host backend identifier."""
    if backend not in TERMINAL_BACKENDS:
        raise ValueError(
            f"Unsupported terminal backend {backend!r}; expected one of {TERMINAL_BACKENDS}"
        )
    return backend


def make_marker(item_id: str) -> str:
    """Format the line-1 attachment marker for an item ID."""
    clean_id = item_id.strip()
    if not clean_id or any(ch.isspace() or ch == "]" for ch in clean_id):
        raise ValueError(f"Invalid item_id for marker: {item_id!r}")
    return f"[LOA-REF v1 id={clean_id}]"


def extract_marker_id(text: str) -> str | None:
    """Extract the item_id from text containing a [LOA-REF v1 id=...] marker."""
    match = MARKER_REGEX.search(text)
    return match.group(1) if match else None


def contains_marker(text: str) -> bool:
    """Return True when text contains any Hub v1 marker prefix."""
    return MARKER_PREFIX in text


def make_session_key(cli: str, session_id: str) -> str:
    """Build canonical session key '<cli>:<session_id>'."""
    validate_cli(cli)
    sid = session_id.strip()
    if not sid:
        raise ValueError("session_id must not be empty")
    return f"{cli}:{sid}"


def parse_session_key(session_key: str) -> tuple[str, str] | None:
    """Parse '<cli>:<session_id>' into (cli, session_id), or None if invalid."""
    if ":" not in session_key:
        return None
    cli, sid = session_key.split(":", 1)
    if cli in SUPPORTED_CLIS and sid:
        return cli, sid
    return None


def make_term_target_key(term_id: str) -> str:
    """Build canonical pre-turn-1 terminal target key 'term:<term_id>'."""
    tid = term_id.strip()
    if not tid:
        raise ValueError("term_id must not be empty")
    return f"term:{tid}"


def is_term_target_key(target_key: str) -> bool:
    """Return True if target_key identifies a pre-turn-1 terminal."""
    return target_key.startswith("term:") and len(target_key) > 5


def parse_term_target_key(target_key: str) -> str | None:
    """Extract term_id from 'term:<term_id>', or return None."""
    if is_term_target_key(target_key):
        return target_key[5:]
    return None
