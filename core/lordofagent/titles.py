"""Read-only native conversation title extraction and mtime-gated refresh."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
from typing import Any, Mapping, Sequence

from .schema import CLI_ASSISTANT_LABELS, SUPPORTED_CLIS, utc_now_iso
from .state import StateStore
from .transcripts import (
    _AGY_USER_REQUEST_RE,
    _extract_codex_record_turn_id,
    _is_codex_user_message_event,
    _resolve_agy_path,
    _resolve_codex_active_records,
)

GENERIC_LABELS: frozenset[str] = frozenset(
    {
        "",
        "Claude 会话",
        "Codex 会话",
        "agy 会话",
        "claude 对话",
        "codex 对话",
        "agy 对话",
        "Claude 对话",
        "Codex 对话",
        "新对话",
        "终端",
    }
)
_TERM_HEX_LABEL_RE = re.compile(r"^term_[0-9a-f]+$")
_META_FLAG_KEYS: tuple[str, ...] = (
    "isMeta",
    "is_meta",
    "isCompactSummary",
    "isSidechain",
)
_TOOL_RESULT_TYPES: frozenset[str] = frozenset(
    {
        "tool_result",
        "function_call_output",
        "custom_tool_call_output",
        "tool_use_result",
        "tool_use",
        "function_call",
        "custom_tool_call",
    }
)
_PROMPT_TEXT_BLOCK_TYPES: frozenset[str | None] = frozenset(
    {None, "text", "input_text", "output_text"}
)
_WRAPPER_BLOCK_TAGS: tuple[str, ...] = (
    "command-name",
    "command-message",
    "command-args",
    "local-command-stdout",
    "local-command-stderr",
    "local-command-caveat",
    "system-reminder",
    "hook_additional_context",
    "hook-output",
    "additional-context",
    "SYSTEM_MESSAGE",
    "SYSTEM_SDK",
    "ADDITIONAL_METADATA",
    "CONTEXT_SUMMARY",
    "environment_context",
    "permissions instructions",
    "user_instructions",
    "collaboration_mode",
    "AGENTS.md",
    "task-notification",
)
_WRAPPER_TAGS_ALT = "|".join(re.escape(tag) for tag in _WRAPPER_BLOCK_TAGS)
_WRAPPER_BLOCK_CLOSED_RE = re.compile(
    rf"<\s*({_WRAPPER_TAGS_ALT})(?=[\s>/])[^>]*?(?:/>|>.*?<\s*/\s*\1\s*>)",
    re.IGNORECASE | re.DOTALL,
)
_WRAPPER_BLOCK_UNCLOSED_LEADING_RE = re.compile(
    rf"^\s*<\s*(?:{_WRAPPER_TAGS_ALT})(?:[\s>]|$).*$",
    re.IGNORECASE | re.DOTALL,
)
_AGENTS_MD_INSTRUCTIONS_BLOCK_RE = re.compile(
    r"^\s*#\s*AGENTS\.md\s+instructions\b.*?<\s*/\s*INSTRUCTIONS\s*>",
    re.IGNORECASE | re.DOTALL,
)
_LOA_REF_INLINE_RE = re.compile(r"\[LOA-REF v1(?:\s+[^\]]*)?\]")
_LOA_HEADER_STANDALONE_RE = re.compile(
    r"\[(?:引用资料|独立审查题目) · 来自会话 [^\n\]]*\]"
)
_XML_TAG_RE = re.compile(
    r"</?[A-Za-z][A-Za-z0-9_.:-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*\s*=\s*(?:\"[^\"]*\"|'[^']*'|[^\s\"'=<>`]+))*\s*/?>"
)
_LEAKED_TITLE_PREFIXES: tuple[str, ...] = tuple(
    f"<{tag.lower()}" for tag in _WRAPPER_BLOCK_TAGS
) + (
    "<local-command-",
    "# agents.md instructions",
    "[loa-ref v1 ",
    "[引用资料 · 来自会话 ",
    "[独立审查题目 · 来自会话 ",
)
_HARD_RULE_PREAMBLE_RE = re.compile(
    r"^\s*Hard\s+rule\s*:\s*never\s+invoke\s+Claude\s+Code\b(?:(?![.!?](?:\s|$)).)*(?:[.!?](?:\s+|$)|$)",
    re.IGNORECASE,
)
_COMMANDER_DIRECTIVE_PREAMBLE_RE = re.compile(
    r"^\s*Act\s+as\s+an\s+autonomous\b[\s\S]*?return\s+one\s+verified\s+final\s+report\.?(?:\s+|$)",
    re.IGNORECASE,
)
_REVIEWER_DIRECTIVE_PREAMBLE_RE = re.compile(
    r"^\s*Act\s+as\s+an\s+independent\s+read-only\s+reviewer\.\s*Inspect\s+files\s+and\s+outputs\s+without\s+modifying\s+repository\s+code\.?(?:\s+|$)",
    re.IGNORECASE,
)
_TASKFILE_DIRECTIVE_QUOTED_RE = re.compile(
    r'^\s*Read\s+and\s+execute\s+the\s+full\s+brief\s+in\s+(?:"[^"]+"|\'[^\']+\')(?:\.\s*(?:Follow\s+every\s+requirement\s+and\s+standing\s+rule\s+in\s+that\s+file\.?)?)?(?:\s+|$)',
    re.IGNORECASE,
)
_TASKFILE_DIRECTIVE_UNQUOTED_RE = re.compile(
    r"^\s*Read\s+and\s+execute\s+the\s+full\s+brief\s+in\s+[^\r\n]+?\.\s*Follow\s+every\s+requirement\s+and\s+standing\s+rule\s+in\s+that\s+file\.?(?:\s+|$)",
    re.IGNORECASE,
)
_LEAKED_PREAMBLE_PREFIX_RE = re.compile(
    r"^(?:"
    r"hard\s+rule\s*:\s*never\s+invoke\s+claude\s+code\b"
    r"|act\s+as\s+an\s+autonomous\b[\s\S]*(?:return\s+one\s+verified\s+final\s+report|…$)"
    r"|act\s+as\s+an\s+independent\s+read-only\s+reviewer\b"
    r"|read\s+and\s+execute\s+the\s+full\s+brief\s+in\s+"
    r")",
    re.IGNORECASE,
)


def default_generic_label(cli: str) -> str:
    """Return the default fallback '<CLI> 会话' label."""
    prefix = CLI_ASSISTANT_LABELS.get(cli, cli)
    return f"{prefix} 会话"


def is_generic_label(label: str | None, *, session_id: str | None = None) -> bool:
    """Return True when label is empty or a generic placeholder label."""
    if not isinstance(label, str):
        return True
    clean = label.strip()
    if not clean or clean in GENERIC_LABELS:
        return True
    if _TERM_HEX_LABEL_RE.match(clean):
        return True
    if isinstance(session_id, str) and session_id.strip():
        if clean == session_id.strip()[:8]:
            return True
    return False


def normalize_single_line(text: str | None) -> str:
    """Collapse whitespace runs into single spaces and strip leading/trailing space."""
    if not isinstance(text, str):
        return ""
    return " ".join(text.split())


def trim_first_prompt_title(text: str | None, max_len: int = 40) -> str:
    """Collapse whitespace and trim first user prompt to <= max_len chars with ellipsis."""
    collapsed = normalize_single_line(text)
    if not collapsed:
        return ""
    if len(collapsed) <= max_len:
        return collapsed
    cutoff = max(1, max_len - 1)
    prefix = collapsed[:cutoff].rstrip()
    if not prefix:
        prefix = collapsed[:cutoff]
    return prefix + "…"


def _strip_win_extended_prefix(raw: str) -> str:
    s = raw.strip()
    if s.startswith("\\\\?\\UNC\\") or s.startswith("//?/UNC/"):
        return "\\\\" + s[8:]
    if s.startswith("\\\\?\\") or s.startswith("//?/"):
        return s[4:]
    return s


def _clean_path_obj(raw: str | Path | None) -> Path | None:
    if raw is None:
        return None
    s = _strip_win_extended_prefix(str(raw))
    if not s:
        return None
    if "~" in s:
        s = os.path.expanduser(s)
    return Path(os.path.abspath(s))


def _norm_sig_key(path: Path) -> str:
    return os.path.normcase(os.path.abspath(str(path)))


def _parse_iso_epoch(value: Any) -> float | None:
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


def _strip_hub_prefix_if_present(text: str) -> str:
    cleaned = text.strip()
    if not cleaned:
        return ""
    lines = cleaned.splitlines()
    if cleaned.startswith("[LOA-REF v1 ") and len(lines) >= 2:
        line2 = lines[1].lstrip()
        if line2.startswith("[引用资料 · 来自会话 ") or line2.startswith(
            "[独立审查题目 · 来自会话 "
        ):
            return ""
    if (
        cleaned.startswith(("[引用资料 · 来自会话 ", "[独立审查题目 · 来自会话 "))
        and len(lines) >= 2
    ):
        line2 = lines[1].lstrip()
        if line2.startswith(
            ("[这是另一个会话的历史记录", "[本次未附来源会话的 AI 回复")
        ):
            return ""
    stripped = _LOA_REF_INLINE_RE.sub(" ", cleaned)
    stripped = _LOA_HEADER_STANDALONE_RE.sub(" ", stripped)
    return stripped.strip()


def _strip_leading_wrapper_preambles(text: str) -> str:
    cleaned = text.strip()
    if not cleaned:
        return ""
    for _ in range(8):
        prev = cleaned
        cleaned = _HARD_RULE_PREAMBLE_RE.sub("", cleaned).strip()
        if not cleaned:
            return ""
        cleaned = _COMMANDER_DIRECTIVE_PREAMBLE_RE.sub("", cleaned).strip()
        if not cleaned:
            return ""
        cleaned = _REVIEWER_DIRECTIVE_PREAMBLE_RE.sub("", cleaned).strip()
        if not cleaned:
            return ""
        cleaned = _TASKFILE_DIRECTIVE_QUOTED_RE.sub("", cleaned).strip()
        if not cleaned:
            return ""
        cleaned = _TASKFILE_DIRECTIVE_UNQUOTED_RE.sub("", cleaned).strip()
        if not cleaned:
            return ""
        if cleaned == prev:
            break
    return cleaned


def sanitize_first_prompt_text(text: str | None) -> str:
    """Remove non-prompt wrappers, AGENTS blocks, injected preambles, LOA markers, and XML tags."""
    if not isinstance(text, str):
        return ""
    cleaned = text.strip()
    if not cleaned:
        return ""

    for _ in range(8):
        prev = cleaned
        cleaned = _WRAPPER_BLOCK_CLOSED_RE.sub("", cleaned).strip()
        if not cleaned:
            return ""
        cleaned = _WRAPPER_BLOCK_UNCLOSED_LEADING_RE.sub("", cleaned).strip()
        if not cleaned:
            return ""
        cleaned = _AGENTS_MD_INSTRUCTIONS_BLOCK_RE.sub("", cleaned).strip()
        if not cleaned:
            return ""
        if cleaned.lstrip().lower().startswith("# agents.md instructions"):
            return ""
        cleaned = _strip_hub_prefix_if_present(cleaned)
        if not cleaned:
            return ""
        cleaned = _strip_leading_wrapper_preambles(cleaned)
        if not cleaned:
            return ""
        if cleaned == prev:
            break

    cleaned = _XML_TAG_RE.sub(" ", cleaned)
    cleaned = _strip_leading_wrapper_preambles(cleaned)
    return normalize_single_line(cleaned)


def _looks_like_leaked_wrapper_title(label: str | None) -> bool:
    if not isinstance(label, str):
        return False
    clean = label.strip()
    if not clean:
        return False
    lowered = clean.lower()
    if any(lowered.startswith(prefix) for prefix in _LEAKED_TITLE_PREFIXES):
        return True
    if _LEAKED_PREAMBLE_PREFIX_RE.match(clean):
        return True
    return not sanitize_first_prompt_text(clean)


def _has_truthy_non_bool_or_true(val: Any) -> bool:
    return val is True or (not isinstance(val, bool) and val is not None)


def _mapping_has_meta_or_tool_flag(obj: Mapping[str, Any]) -> bool:
    if any(bool(obj.get(k)) for k in _META_FLAG_KEYS):
        return True
    otype = obj.get("type")
    if isinstance(otype, str) and otype.strip().lower() in _TOOL_RESULT_TYPES:
        return True
    if _has_truthy_non_bool_or_true(obj.get("toolUseResult")):
        return True
    if _has_truthy_non_bool_or_true(obj.get("tool_use_result")):
        return True
    return False


def _is_meta_or_non_prompt_record(rec: Mapping[str, Any]) -> bool:
    if _mapping_has_meta_or_tool_flag(rec):
        return True
    if rec.get("promptSource") == "system" or rec.get("turnOrigin") == "task_notification":
        return True
    origin = rec.get("origin")
    if isinstance(origin, Mapping) and origin.get("kind") == "task-notification":
        return True
    payload = rec.get("payload")
    if isinstance(payload, Mapping):
        if _mapping_has_meta_or_tool_flag(payload):
            return True
        item = payload.get("item")
        if isinstance(item, Mapping) and _mapping_has_meta_or_tool_flag(item):
            return True
    return False


def _extract_sanitized_text_from_block(
    block: Any,
    *,
    unwrap_agy_user_request: bool = False,
) -> str:
    raw_text: str | None = None
    if isinstance(block, str):
        raw_text = block
    elif isinstance(block, Mapping):
        btype = block.get("type")
        norm_type = btype.strip().lower() if isinstance(btype, str) else btype
        if norm_type in _TOOL_RESULT_TYPES or norm_type not in _PROMPT_TEXT_BLOCK_TYPES:
            return ""
        candidate = block.get("text")
        if isinstance(candidate, str):
            raw_text = candidate
        elif isinstance(block.get("content"), str):
            raw_text = block.get("content")
    if not isinstance(raw_text, str):
        return ""
    if unwrap_agy_user_request:
        match = _AGY_USER_REQUEST_RE.search(raw_text)
        if match:
            raw_text = match.group(1)
    return sanitize_first_prompt_text(raw_text)


def _extract_sanitized_prompt_from_content(
    content: Any,
    *,
    unwrap_agy_user_request: bool = False,
) -> str:
    if isinstance(content, (str, Mapping)):
        return _extract_sanitized_text_from_block(
            content, unwrap_agy_user_request=unwrap_agy_user_request
        )
    if isinstance(content, list):
        parts: list[str] = []
        for block in content:
            cleaned = _extract_sanitized_text_from_block(
                block, unwrap_agy_user_request=unwrap_agy_user_request
            )
            if cleaned:
                parts.append(cleaned)
        return " ".join(parts).strip()
    return ""


def _extract_claude_prompt_text(rec: Mapping[str, Any]) -> str:
    if rec.get("type") != "user" or _is_meta_or_non_prompt_record(rec):
        return ""
    msg = rec.get("message")
    content = msg.get("content") if isinstance(msg, Mapping) else rec.get("content")
    return _extract_sanitized_prompt_from_content(content)


def _extract_codex_prompt_text(rec: Mapping[str, Any]) -> str:
    if _is_meta_or_non_prompt_record(rec):
        return ""
    if _is_codex_user_message_event(rec):
        item = rec["payload"]["item"]
        return _extract_sanitized_prompt_from_content(item.get("content"))

    if rec.get("type") != "response_item":
        return ""
    payload = rec.get("payload")
    if (
        not isinstance(payload, Mapping)
        or payload.get("type") != "message"
        or payload.get("role") != "user"
    ):
        return ""

    content = payload.get("content")
    meta = payload.get("internal_chat_message_metadata_passthrough")
    kinds = meta.get("content_item_kinds") if isinstance(meta, Mapping) else None
    if isinstance(kinds, list):
        if "user.text" not in kinds:
            return ""
        if isinstance(content, list) and len(kinds) == len(content):
            parts: list[str] = []
            for kind, block in zip(kinds, content):
                if kind != "user.text":
                    continue
                cleaned = _extract_sanitized_text_from_block(block)
                if cleaned:
                    parts.append(cleaned)
            return " ".join(parts).strip()

    return _extract_sanitized_prompt_from_content(content)


def _extract_agy_prompt_text(rec: Mapping[str, Any]) -> str:
    if _is_meta_or_non_prompt_record(rec):
        return ""
    if rec.get("type") != "USER_INPUT" or rec.get("source") != "USER_EXPLICIT":
        return ""
    return _extract_sanitized_prompt_from_content(
        rec.get("content"), unwrap_agy_user_request=True
    )


def resolve_codex_home(
    sess: Mapping[str, Any], *, env: Mapping[str, str] | None = None
) -> Path | None:
    """Resolve Codex home directory from cli_home, transcript_path, CODEX_HOME, or ~/.codex."""
    em = os.environ if env is None else env
    cli_home = sess.get("cli_home")
    if isinstance(cli_home, str) and cli_home.strip():
        p = _clean_path_obj(cli_home)
        if p is not None:
            return p

    tpath = _clean_path_obj(sess.get("transcript_path"))
    if tpath is not None:
        parts = tpath.parts
        lowered = [part.lower() for part in parts]
        for idx in range(len(lowered) - 1, 0, -1):
            if lowered[idx] == "sessions":
                return Path(*parts[:idx])

    env_codex = em.get("CODEX_HOME")
    if isinstance(env_codex, str) and env_codex.strip():
        p = _clean_path_obj(env_codex)
        if p is not None:
            return p

    home = (
        (em.get("USERPROFILE") or em.get("HOME"))
        if os.name == "nt"
        else (em.get("HOME") or em.get("USERPROFILE"))
    )
    if isinstance(home, str) and home.strip():
        p = _clean_path_obj(os.path.join(home.strip(), ".codex"))
        if p is not None:
            return p
    return Path.home() / ".codex"


def resolve_agy_db_path(
    sess: Mapping[str, Any], *, env: Mapping[str, str] | None = None
) -> Path | None:
    """Resolve agy conversation_summaries.db path strictly without touching disk."""
    em = os.environ if env is None else env
    tpath = _clean_path_obj(sess.get("transcript_path"))
    if tpath is not None:
        parts = tpath.parts
        lowered = [part.lower() for part in parts]
        for idx in range(len(lowered) - 1, 0, -1):
            if lowered[idx] == "brain":
                return Path(*parts[:idx]) / "conversation_summaries.db"

    cli_home = sess.get("cli_home")
    if isinstance(cli_home, str) and cli_home.strip():
        base = _clean_path_obj(cli_home)
        if base is not None:
            if (
                base.name.lower() == "antigravity-cli"
                and base.parent.name.lower() == ".gemini"
            ):
                return base / "conversation_summaries.db"
            return base / ".gemini" / "antigravity-cli" / "conversation_summaries.db"

    env_agy = em.get("AGY_HOME")
    if isinstance(env_agy, str) and env_agy.strip():
        base = _clean_path_obj(env_agy)
        if base is not None:
            return base / ".gemini" / "antigravity-cli" / "conversation_summaries.db"

    home = (
        (em.get("USERPROFILE") or em.get("HOME"))
        if os.name == "nt"
        else (em.get("HOME") or em.get("USERPROFILE"))
    )
    if isinstance(home, str) and home.strip():
        base = _clean_path_obj(home)
        if base is not None:
            return base / ".gemini" / "antigravity-cli" / "conversation_summaries.db"
    return Path.home() / ".gemini" / "antigravity-cli" / "conversation_summaries.db"


def _resolve_transcript_path_for_sess(
    cli: str, sess: Mapping[str, Any]
) -> Path | None:
    raw = _clean_path_obj(sess.get("transcript_path"))
    if raw is None:
        return None
    if cli == "agy":
        return _resolve_agy_path(raw)
    return raw


def collect_session_title_source_files(
    sess: Mapping[str, Any], *, env: Mapping[str, str] | None = None
) -> list[Path]:
    """Return existing source files affecting a session's title and mtime signature."""
    cli = str(sess.get("cli") or "")
    if cli not in SUPPORTED_CLIS:
        return []
    files: list[Path] = []
    seen: set[str] = set()

    def _add_if_file(p: Path | None) -> None:
        if p is None:
            return
        try:
            if not p.is_file():
                return
        except OSError:
            return
        key = _norm_sig_key(p)
        if key not in seen:
            seen.add(key)
            files.append(p)

    tpath = _resolve_transcript_path_for_sess(cli, sess)
    if cli == "claude":
        _add_if_file(tpath)
    elif cli == "codex":
        chome = resolve_codex_home(sess, env=env)
        if chome is not None:
            _add_if_file(chome / "session_index.jsonl")
        _add_if_file(tpath)
    elif cli == "agy":
        db_path = resolve_agy_db_path(sess, env=env)
        if db_path is not None:
            _add_if_file(db_path)
            _add_if_file(Path(str(db_path) + "-wal"))
        _add_if_file(tpath)
    return files


def compute_source_mtimes(paths: Sequence[Path]) -> dict[str, list[int]]:
    """Compute {normalized_path: [mtime_ns, size]} signatures via os.stat."""
    sigs: dict[str, list[int]] = {}
    for p in paths:
        try:
            st = os.stat(p)
        except OSError:
            continue
        sigs[_norm_sig_key(p)] = [int(st.st_mtime_ns), int(st.st_size)]
    return sigs


TITLE_CACHE_FILENAME = "title_cache.json"


def load_title_cache(state_dir: str | Path | None) -> dict[str, dict[str, Any]]:
    """Load derived per-session title inspection cache from state_dir/title_cache.json."""
    if state_dir is None:
        return {}
    cpath = Path(state_dir) / TITLE_CACHE_FILENAME
    try:
        raw = cpath.read_bytes()
    except OSError:
        return {}
    try:
        obj = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return {}
    if not isinstance(obj, dict):
        return {}
    entries = obj.get("sessions")
    if not isinstance(entries, dict):
        return {}
    return {
        str(k): dict(v)
        for k, v in entries.items()
        if isinstance(k, str) and isinstance(v, dict)
    }


def save_title_cache(
    state_dir: str | Path | None,
    cache: Mapping[str, Mapping[str, Any]],
) -> bool:
    """Persist derived title cache atomically as compact JSON if content changed."""
    if state_dir is None:
        return False
    from .state import atomic_write_json

    cpath = Path(state_dir) / TITLE_CACHE_FILENAME
    payload = {
        "schema_version": 1,
        "sessions": {k: dict(v) for k, v in sorted(cache.items())},
    }
    try:
        if cpath.is_file():
            existing = json.loads(cpath.read_text(encoding="utf-8"))
            if existing == payload:
                return False
    except (OSError, ValueError):
        pass
    try:
        atomic_write_json(cpath, payload, compact=True)
        return True
    except OSError:
        return False


def _read_tail_hex(path: Path, end_offset: int, width: int = 64) -> str | None:
    """Read up to `width` bytes ending at `end_offset` to verify append-only continuity."""
    if end_offset <= 0:
        return None
    start = max(0, end_offset - width)
    length = end_offset - start
    try:
        with open(path, "rb") as fh:
            fh.seek(start)
            chunk = fh.read(length)
        if len(chunk) != length:
            return None
        return chunk.hex()
    except OSError:
        return None


def _extract_claude_titles_and_prompt(
    tpath: Path,
    *,
    start_offset: int = 0,
    initial_native: str | None = None,
    initial_first_prompt: str | None = None,
) -> tuple[str | None, str | None]:
    """Scan Claude transcript JSONL read-only (optionally incrementally from start_offset)."""
    from .state import record_perf_counter

    latest_custom: str | None = None
    latest_ai: str | None = None
    latest_summary: str | None = None
    first_prompt: str | None = initial_first_prompt
    scanned_bytes = 0

    try:
        with open(tpath, "rb") as fh:
            if start_offset > 0:
                fh.seek(start_offset)
            for raw_line in fh:
                scanned_bytes += len(raw_line)
                has_title = (
                    b'"custom-title"' in raw_line
                    or b'"ai-title"' in raw_line
                    or b'"summary"' in raw_line
                )
                need_user = first_prompt is None and b'"user"' in raw_line
                if not has_title and not need_user:
                    continue
                stripped = raw_line.decode("utf-8", errors="replace").strip()
                if not stripped:
                    continue
                try:
                    rec = json.loads(stripped)
                except ValueError:
                    continue
                if not isinstance(rec, dict):
                    continue
                rtype = rec.get("type")
                if rtype == "custom-title":
                    raw = rec.get("customTitle") or rec.get("custom_title")
                    norm = normalize_single_line(raw)
                    if norm:
                        latest_custom = norm
                elif rtype == "ai-title":
                    raw = rec.get("aiTitle") or rec.get("ai_title")
                    norm = normalize_single_line(raw)
                    if norm:
                        latest_ai = norm
                elif rtype == "summary":
                    raw = rec.get("summary") or rec.get("text")
                    norm = normalize_single_line(raw)
                    if norm:
                        latest_summary = norm
                elif first_prompt is None and rtype == "user":
                    utext = _extract_claude_prompt_text(rec)
                    trimmed = trim_first_prompt_title(utext)
                    if trimmed:
                        first_prompt = trimmed
    except OSError:
        return initial_native, initial_first_prompt
    finally:
        if scanned_bytes > 0:
            record_perf_counter("title_scan_bytes", scanned_bytes)

    native = latest_custom or latest_ai or latest_summary or initial_native
    return native, first_prompt


def _parse_codex_session_index(
    index_path: Path,
) -> dict[str, tuple[str, float | None]]:
    """Parse Codex session_index.jsonl into {session_id: (thread_name, updated_at_epoch)}."""
    entries: dict[str, tuple[str, float | None]] = {}
    try:
        with open(index_path, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                stripped = line.strip()
                if not stripped or "thread_name" not in stripped:
                    continue
                try:
                    rec = json.loads(stripped)
                except ValueError:
                    continue
                if not isinstance(rec, dict):
                    continue
                sid = rec.get("id")
                if not isinstance(sid, str) or not sid.strip():
                    continue
                name = normalize_single_line(rec.get("thread_name"))
                if not name:
                    continue
                ts = _parse_iso_epoch(rec.get("updated_at"))
                clean_sid = sid.strip()
                prev = entries.get(clean_sid)
                if prev is None:
                    entries[clean_sid] = (name, ts)
                else:
                    prev_ts = prev[1]
                    if ts is None or prev_ts is None or ts >= prev_ts:
                        entries[clean_sid] = (name, ts)
    except OSError:
        pass
    return entries


def _extract_codex_rollout_titles_and_prompt(
    tpath: Path,
    *,
    start_offset: int = 0,
    initial_rename: tuple[str, float | None] | None = None,
    initial_meta_title: str | None = None,
    initial_first_prompt: str | None = None,
) -> tuple[tuple[str, float | None] | None, str | None, str | None]:
    """Scan Codex rollout JSONL read-only (optionally incrementally from start_offset)."""
    from .state import record_perf_counter

    latest_rename: tuple[str, float | None] | None = initial_rename
    meta_title: str | None = initial_meta_title
    first_prompt: str | None = initial_first_prompt
    has_history_base = False
    scanned_bytes = 0

    try:
        with open(tpath, "rb") as fh:
            if start_offset > 0:
                fh.seek(start_offset)
            for raw_line in fh:
                scanned_bytes += len(raw_line)
                has_rename = (
                    b"thread_name" in raw_line
                    or b"session_renamed" in raw_line
                    or b"thread_renamed" in raw_line
                    or b"session_meta" in raw_line
                )
                need_user = first_prompt is None and (
                    b"UserMessage" in raw_line or b'"user"' in raw_line
                )
                if not has_rename and not need_user:
                    continue
                stripped = raw_line.decode("utf-8", errors="replace").strip()
                if not stripped:
                    continue
                try:
                    rec = json.loads(stripped)
                except ValueError:
                    continue
                if not isinstance(rec, dict):
                    continue
                rtype = rec.get("type")
                if rtype == "thread_name_updated":
                    name = normalize_single_line(
                        rec.get("thread_name") or rec.get("name") or rec.get("title")
                    )
                    if name:
                        ts = _parse_iso_epoch(
                            rec.get("timestamp") or rec.get("updated_at")
                        )
                        if (
                            latest_rename is None
                            or ts is None
                            or latest_rename[1] is None
                            or ts >= latest_rename[1]
                        ):
                            latest_rename = (name, ts)
                elif rtype == "event_msg":
                    payload = rec.get("payload")
                    if isinstance(payload, dict):
                        ptype = payload.get("type")
                        if ptype in (
                            "thread_name_updated",
                            "session_renamed",
                            "thread_renamed",
                        ):
                            name = normalize_single_line(
                                payload.get("thread_name")
                                or payload.get("name")
                                or payload.get("title")
                            )
                            if name:
                                ts = _parse_iso_epoch(
                                    rec.get("timestamp") or payload.get("updated_at")
                                )
                                if (
                                    latest_rename is None
                                    or ts is None
                                    or latest_rename[1] is None
                                    or ts >= latest_rename[1]
                                ):
                                    latest_rename = (name, ts)
                elif rtype == "session_meta":
                    payload = rec.get("payload")
                    if isinstance(payload, dict):
                        tname = normalize_single_line(payload.get("thread_name"))
                        if tname:
                            meta_title = tname
                        if isinstance(payload.get("history_base"), dict):
                            has_history_base = True

                if first_prompt is None:
                    utext = _extract_codex_prompt_text(rec)
                    trimmed = trim_first_prompt_title(utext)
                    if trimmed:
                        first_prompt = trimmed
    except OSError:
        return initial_rename, initial_meta_title, initial_first_prompt
    finally:
        if scanned_bytes > 0:
            record_perf_counter("title_scan_bytes", scanned_bytes)

    if first_prompt is None and has_history_base:
        try:
            active_tagged = _resolve_codex_active_records(tpath)
            candidate_turns: list[tuple[str | None, str]] = []
            for _, _, rec in active_tagged:
                if rec.get("type") == "event_msg":
                    pl = rec.get("payload")
                    if isinstance(pl, dict) and pl.get("type") == "thread_rolled_back":
                        nt = pl.get("num_turns")
                        if type(nt) is int and nt > 0 and candidate_turns:
                            del candidate_turns[-min(nt, len(candidate_turns)) :]
                        continue
                trimmed = trim_first_prompt_title(_extract_codex_prompt_text(rec))
                if not trimmed:
                    continue
                tid = _extract_codex_record_turn_id(rec)
                if tid and candidate_turns and candidate_turns[-1][0] == tid:
                    continue
                candidate_turns.append((tid, trimmed))
            if candidate_turns:
                first_prompt = candidate_turns[0][1]
        except Exception:
            pass

    return latest_rename, meta_title, first_prompt


def _read_agy_summaries_batch(
    db_path: Path, session_ids: Sequence[str]
) -> dict[str, tuple[str | None, str | None]]:
    """Query conversation_summaries strictly read-only for a batch of conversation IDs."""
    import sqlite3

    unique_ids = list(dict.fromkeys(s for s in session_ids if s))
    if not unique_ids or not db_path.is_file():
        return {}

    wal_exists = Path(str(db_path) + "-wal").is_file()
    shm_exists = Path(str(db_path) + "-shm").is_file()
    base_uri = db_path.resolve().as_uri()
    if shm_exists or wal_exists:
        uris = (f"{base_uri}?mode=ro", f"{base_uri}?mode=ro&immutable=1")
    else:
        uris = (f"{base_uri}?mode=ro&immutable=1",)

    conn = None
    for idx, uri in enumerate(uris):
        try:
            conn = sqlite3.connect(uri, uri=True, timeout=0.5)
            out: dict[str, tuple[str | None, str | None]] = {}
            chunk_size = 400
            for start in range(0, len(unique_ids), chunk_size):
                chunk = unique_ids[start : start + chunk_size]
                placeholders = ",".join("?" for _ in chunk)
                sql = (
                    "SELECT conversation_id, title, preview "
                    f"FROM conversation_summaries WHERE conversation_id IN ({placeholders})"
                )
                for cid, raw_title, raw_preview in conn.execute(sql, chunk):
                    norm_title = normalize_single_line(raw_title) or None
                    norm_preview = (
                        trim_first_prompt_title(sanitize_first_prompt_text(raw_preview))
                        or None
                    )
                    out[str(cid)] = (norm_title, norm_preview)
            return out
        except sqlite3.OperationalError:
            if conn is not None:
                try:
                    conn.close()
                except sqlite3.Error:
                    pass
                conn = None
            if idx == len(uris) - 1:
                return {}
        except sqlite3.Error:
            return {}
        finally:
            if conn is not None:
                try:
                    conn.close()
                except sqlite3.Error:
                    pass
                conn = None
    return {}


def _extract_agy_first_prompt(tpath: Path) -> str | None:
    """Scan agy transcript_full.jsonl stopping at the first visible user prompt."""
    try:
        with open(tpath, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                if "USER_INPUT" not in line:
                    continue
                stripped = line.strip()
                if not stripped:
                    continue
                try:
                    rec = json.loads(stripped)
                except ValueError:
                    continue
                if not isinstance(rec, dict):
                    continue
                utext = _extract_agy_prompt_text(rec)
                trimmed = trim_first_prompt_title(utext)
                if trimmed:
                    return trimmed
    except OSError:
        return None
    return None


def resolve_linked_task_title(
    state: Mapping[str, Any] | None,
    session_key: str | None,
    sess: Mapping[str, Any] | None = None,
) -> str | None:
    """Return non-empty title from a background task linked to session_key or sess['task_id']."""
    if not isinstance(state, Mapping):
        return None
    tasks = state.get("tasks")
    if not isinstance(tasks, Mapping) or not tasks:
        return None

    def _clean_task_title(trec: Any) -> str | None:
        if not isinstance(trec, Mapping):
            return None
        raw = trec.get("title")
        if not isinstance(raw, str):
            return None
        norm = normalize_single_line(raw)
        if not norm or _looks_like_leaked_wrapper_title(norm) or is_generic_label(norm):
            return None
        return norm

    if isinstance(sess, Mapping):
        tid = sess.get("task_id")
        if isinstance(tid, str) and tid.strip():
            cand = _clean_task_title(tasks.get(tid.strip()))
            if cand:
                return cand

    clean_skey = session_key.strip() if isinstance(session_key, str) else ""
    if not clean_skey:
        return None

    matches: list[tuple[str, str]] = []
    for trec in tasks.values():
        if not isinstance(trec, Mapping):
            continue
        if trec.get("session_key") != clean_skey:
            continue
        cand = _clean_task_title(trec)
        if cand:
            sort_ts = str(trec.get("updated_at") or trec.get("created_at") or "")
            matches.append((sort_ts, cand))
    if not matches:
        return None
    matches.sort(key=lambda item: item[0], reverse=True)
    return matches[0][1]


def resolve_effective_title(
    *,
    cli: str,
    user_label: str | None,
    native_title: str | None,
    first_prompt_title: str | None,
    existing_label: str | None,
    task_title: str | None = None,
    clear_user_label: bool = False,
) -> tuple[str, str]:
    """Apply strict priority (user -> native -> first_prompt -> task -> generic) and return (title, title_source)."""
    clean_user = user_label.strip() if isinstance(user_label, str) else ""
    if clean_user and not clear_user_label:
        return clean_user, "user"

    clean_native = normalize_single_line(native_title)
    if clean_native:
        return clean_native, "native"

    clean_prompt = ""
    if isinstance(first_prompt_title, str):
        stripped_prompt = sanitize_first_prompt_text(first_prompt_title)
        if stripped_prompt and not _looks_like_leaked_wrapper_title(stripped_prompt):
            clean_prompt = trim_first_prompt_title(stripped_prompt)
    if clean_prompt and not is_generic_label(clean_prompt):
        return clean_prompt, "first_prompt"

    clean_task = normalize_single_line(task_title)
    if (
        clean_task
        and not _looks_like_leaked_wrapper_title(clean_task)
        and not is_generic_label(clean_task)
    ):
        return clean_task, "task"

    clean_existing = existing_label.strip() if isinstance(existing_label, str) else ""
    if (
        clean_existing
        and not clear_user_label
        and not _looks_like_leaked_wrapper_title(clean_existing)
    ):
        return clean_existing, "generic"
    return default_generic_label(cli), "generic"


@dataclass
class PlannedSessionTitle:
    """Prepared title extraction result for one session."""

    session_key: str
    cli: str
    current_label: str
    resolved_title: str
    title_source: str
    native_title: str | None
    first_prompt_title: str | None
    bound: bool
    closed: bool
    source_files: list[str]
    source_mtimes: dict[str, list[int]]
    skipped_unchanged: bool
    needs_update: bool

    def to_probe_dict(self) -> dict[str, Any]:
        return {
            "session_key": self.session_key,
            "cli": self.cli,
            "current_label": self.current_label,
            "resolved_title": self.resolved_title,
            "title_source": self.title_source,
            "native_title": self.native_title,
            "first_prompt_title": self.first_prompt_title,
            "bound": self.bound,
            "closed": self.closed,
            "source_files": list(self.source_files),
        }


@dataclass
class TitleRefreshPlan:
    """Batch plan computed outside StateLock."""

    entries: list[PlannedSessionTitle]
    skipped_unchanged: int

    @property
    def has_updates(self) -> bool:
        return any(e.needs_update for e in self.entries)


def plan_title_refresh(
    state: Mapping[str, Any],
    *,
    session_keys: Sequence[str] | None = None,
    force: bool = False,
    env: Mapping[str, str] | None = None,
    state_dir: str | Path | None = None,
    title_cache: dict[str, dict[str, Any]] | None = None,
) -> TitleRefreshPlan:
    """Inspect source files/SQLite outside StateLock with derived cache + incremental first-prompt reuse."""
    sessions = state.get("sessions", {})
    if not isinstance(sessions, Mapping) or not sessions:
        return TitleRefreshPlan(entries=[], skipped_unchanged=0)

    use_derived_cache = title_cache is not None or state_dir is not None
    cache_map: dict[str, dict[str, Any]] = (
        title_cache
        if title_cache is not None
        else (load_title_cache(state_dir) if state_dir is not None else {})
    )
    cache_dirty = False

    target_keys = (
        [k for k in session_keys if k in sessions]
        if session_keys is not None
        else sorted(sessions.keys())
    )

    entries: list[PlannedSessionTitle] = []
    skipped_unchanged = 0
    to_inspect: list[tuple[str, dict[str, Any], list[Path], dict[str, list[int]]]] = []

    for skey in target_keys:
        sess = sessions.get(skey)
        if not isinstance(sess, Mapping):
            continue
        cli = str(sess.get("cli") or "")
        if cli not in SUPPORTED_CLIS:
            continue
        src_paths = collect_session_title_source_files(sess, env=env)
        src_mtimes = compute_source_mtimes(src_paths)
        src_files_str = [str(p) for p in src_paths]
        cur_label = str(sess.get("label") or "")
        bound = bool(sess.get("binding_state") == "locked" and sess.get("term_id"))
        closed = bool(sess.get("closed") or sess.get("status") == "closed")

        cached_source = sess.get("title_source")
        cache_entry = cache_map.get(skey) if use_derived_cache else None
        cached_mtimes = (
            cache_entry.get("source_mtimes")
            if isinstance(cache_entry, Mapping) and isinstance(cache_entry.get("source_mtimes"), Mapping)
            else sess.get("title_source_mtimes")
        )
        user_lbl = sess.get("user_label")
        has_user = isinstance(user_lbl, str) and bool(user_lbl.strip())
        user_matches = (
            not has_user
            or (cached_source == "user" and cur_label == user_lbl.strip())
        )

        prompt_cached_raw = sess.get("first_prompt_title")
        prompt_cached_str = (
            prompt_cached_raw if isinstance(prompt_cached_raw, str) else None
        )
        task_title = resolve_linked_task_title(state, skey, sess)
        has_leaked_cache = _looks_like_leaked_wrapper_title(
            cur_label
        ) or _looks_like_leaked_wrapper_title(prompt_cached_str)
        task_fallback_changed = bool(
            task_title
            and cached_source not in ("user", "native", "first_prompt")
            and cur_label != task_title
        ) or bool(not task_title and cached_source == "task")

        if (
            not force
            and not has_leaked_cache
            and not task_fallback_changed
            and isinstance(cached_source, str)
            and bool(cached_source)
            and isinstance(cached_mtimes, Mapping)
            and dict(cached_mtimes) == src_mtimes
            and user_matches
        ):
            skipped_unchanged += 1
            native_cached = (
                sess.get("native_title")
                if isinstance(sess.get("native_title"), str)
                else None
            )
            prompt_cached = prompt_cached_str
            resolved, resolved_source = resolve_effective_title(
                cli=cli,
                user_label=user_lbl if isinstance(user_lbl, str) else None,
                native_title=native_cached,
                first_prompt_title=prompt_cached,
                existing_label=cur_label,
                task_title=task_title,
            )
            entries.append(
                PlannedSessionTitle(
                    session_key=skey,
                    cli=cli,
                    current_label=cur_label,
                    resolved_title=resolved,
                    title_source=resolved_source,
                    native_title=native_cached,
                    first_prompt_title=prompt_cached,
                    bound=bound,
                    closed=closed,
                    source_files=src_files_str,
                    source_mtimes=src_mtimes,
                    skipped_unchanged=True,
                    needs_update=False,
                )
            )
            continue

        to_inspect.append((skey, dict(sess), src_paths, src_mtimes))

    # Batch-read shared Codex session_index.jsonl and agy conversation_summaries.db
    codex_index_cache: dict[str, dict[str, tuple[str, float | None]]] = {}
    agy_db_requests: dict[str, tuple[Path, list[str]]] = {}

    for _skey, sess_d, _paths, _mtimes in to_inspect:
        cli = str(sess_d.get("cli") or "")
        if cli == "codex":
            chome = resolve_codex_home(sess_d, env=env)
            if chome is not None:
                idx_path = chome / "session_index.jsonl"
                idx_key = _norm_sig_key(idx_path)
                if idx_key not in codex_index_cache and idx_path.is_file():
                    codex_index_cache[idx_key] = _parse_codex_session_index(idx_path)
        elif cli == "agy":
            db_path = resolve_agy_db_path(sess_d, env=env)
            sid = str(sess_d.get("session_id") or "").strip()
            if db_path is not None and sid and db_path.is_file():
                db_key = _norm_sig_key(db_path)
                if db_key not in agy_db_requests:
                    agy_db_requests[db_key] = (db_path, [])
                agy_db_requests[db_key][1].append(sid)

    agy_db_cache: dict[str, dict[str, tuple[str | None, str | None]]] = {}
    for db_key, (db_path, sids) in agy_db_requests.items():
        agy_db_cache[db_key] = _read_agy_summaries_batch(db_path, sids)

    for skey, sess_d, src_paths, src_mtimes in to_inspect:
        cli = str(sess_d.get("cli") or "")
        sid = str(sess_d.get("session_id") or "").strip()
        cur_label = str(sess_d.get("label") or "")
        bound = bool(sess_d.get("binding_state") == "locked" and sess_d.get("term_id"))
        closed = bool(sess_d.get("closed") or sess_d.get("status") == "closed")
        tpath = _resolve_transcript_path_for_sess(cli, sess_d)
        t_exists = tpath is not None and tpath.is_file()
        tkey = _norm_sig_key(tpath) if t_exists and tpath is not None else None
        tsig = src_mtimes.get(tkey) if tkey else None
        cur_tsize = int(tsig[1]) if isinstance(tsig, list) and len(tsig) == 2 else 0

        prev_ce = cache_map.get(skey) if isinstance(cache_map.get(skey), Mapping) else None
        prev_tkey = prev_ce.get("transcript_key") if isinstance(prev_ce, Mapping) else None
        prev_tsig = prev_ce.get("transcript_sig") if isinstance(prev_ce, Mapping) else None
        prev_tsize = (
            int(prev_ce.get("transcript_size"))
            if isinstance(prev_ce, Mapping) and type(prev_ce.get("transcript_size")) is int
            else (
                int(sess_d["title_source_mtimes"][tkey][1])
                if tkey
                and isinstance(sess_d.get("title_source_mtimes"), Mapping)
                and isinstance(sess_d["title_source_mtimes"].get(tkey), list)
                and len(sess_d["title_source_mtimes"][tkey]) == 2
                else 0
            )
        )
        prev_fp_raw = (
            prev_ce.get("first_prompt_title")
            if isinstance(prev_ce, Mapping) and isinstance(prev_ce.get("first_prompt_title"), str)
            else (
                sess_d.get("first_prompt_title")
                if isinstance(sess_d.get("first_prompt_title"), str)
                else None
            )
        )
        valid_prev_fp = (
            prev_fp_raw
            if isinstance(prev_fp_raw, str)
            and prev_fp_raw.strip()
            and not _looks_like_leaked_wrapper_title(prev_fp_raw)
            else None
        )
        prev_tail_hex = (
            prev_ce.get("transcript_tail_hex")
            if isinstance(prev_ce, Mapping) and isinstance(prev_ce.get("transcript_tail_hex"), str)
            else None
        )
        transcript_unchanged = (
            not force
            and t_exists
            and tkey is not None
            and (prev_tkey is None or prev_tkey == tkey)
            and prev_tsize > 0
            and cur_tsize == prev_tsize
            and valid_prev_fp is not None
            and (
                (isinstance(prev_tsig, list) and prev_tsig == tsig)
                or (
                    isinstance(sess_d.get("title_source_mtimes"), Mapping)
                    and sess_d["title_source_mtimes"].get(tkey) == tsig
                )
            )
        )
        can_incremental_t = (
            not force
            and not transcript_unchanged
            and t_exists
            and tpath is not None
            and tkey is not None
            and (prev_tkey is None or prev_tkey == tkey)
            and prev_tsize > 0
            and cur_tsize >= prev_tsize
            and valid_prev_fp is not None
            and isinstance(prev_tail_hex, str)
            and bool(prev_tail_hex)
            and _read_tail_hex(tpath, prev_tsize) == prev_tail_hex
        )

        native_title: str | None = None
        first_prompt: str | None = None
        rollout_rename: tuple[str, float | None] | None = None
        meta_title: str | None = None

        if cli == "claude":
            if t_exists and tpath is not None:
                prev_nat = (
                    prev_ce.get("native_title")
                    if isinstance(prev_ce, Mapping) and isinstance(prev_ce.get("native_title"), str)
                    else (sess_d.get("native_title") if isinstance(sess_d.get("native_title"), str) else None)
                )
                if transcript_unchanged:
                    native_title, first_prompt = prev_nat, valid_prev_fp
                elif can_incremental_t:
                    native_title, first_prompt = _extract_claude_titles_and_prompt(
                        tpath,
                        start_offset=prev_tsize,
                        initial_native=prev_nat,
                        initial_first_prompt=valid_prev_fp,
                    )
                else:
                    native_title, first_prompt = _extract_claude_titles_and_prompt(tpath)
        elif cli == "codex":
            idx_entry: tuple[str, float | None] | None = None
            chome = resolve_codex_home(sess_d, env=env)
            if chome is not None:
                idx_key = _norm_sig_key(chome / "session_index.jsonl")
                idx_entry = codex_index_cache.get(idx_key, {}).get(sid)

            prev_ren_raw = prev_ce.get("rollout_rename") if isinstance(prev_ce, Mapping) else None
            prev_ren: tuple[str, float | None] | None = (
                (str(prev_ren_raw[0]), prev_ren_raw[1])
                if isinstance(prev_ren_raw, list) and len(prev_ren_raw) == 2 and isinstance(prev_ren_raw[0], str)
                else None
            )
            prev_meta = (
                prev_ce.get("meta_title")
                if isinstance(prev_ce, Mapping) and isinstance(prev_ce.get("meta_title"), str)
                else None
            )
            if t_exists and tpath is not None:
                if transcript_unchanged and isinstance(prev_ce, Mapping):
                    rollout_rename, meta_title, first_prompt = prev_ren, prev_meta, valid_prev_fp
                elif can_incremental_t and isinstance(prev_ce, Mapping):
                    rollout_rename, meta_title, first_prompt = (
                        _extract_codex_rollout_titles_and_prompt(
                            tpath,
                            start_offset=prev_tsize,
                            initial_rename=prev_ren,
                            initial_meta_title=prev_meta,
                            initial_first_prompt=valid_prev_fp,
                        )
                    )
                else:
                    rollout_rename, meta_title, first_prompt = (
                        _extract_codex_rollout_titles_and_prompt(tpath)
                    )

            if idx_entry is not None and rollout_rename is not None:
                idx_name, idx_ts = idx_entry
                ren_name, ren_ts = rollout_rename
                if ren_ts is not None and (idx_ts is None or ren_ts > idx_ts):
                    native_title = ren_name
                else:
                    native_title = idx_name
            elif idx_entry is not None:
                native_title = idx_entry[0]
            elif rollout_rename is not None:
                native_title = rollout_rename[0]
            elif meta_title is not None:
                native_title = meta_title
        elif cli == "agy":
            db_path = resolve_agy_db_path(sess_d, env=env)
            db_preview: str | None = None
            if db_path is not None:
                db_key = _norm_sig_key(db_path)
                db_row = agy_db_cache.get(db_key, {}).get(sid)
                if db_row is not None:
                    native_title, db_preview = db_row
            if t_exists and tpath is not None:
                if can_incremental_t:
                    first_prompt = valid_prev_fp
                else:
                    first_prompt = _extract_agy_first_prompt(tpath)
            if first_prompt is None and db_preview is not None:
                first_prompt = db_preview

        if use_derived_cache:
            cur_tail_hex = (
                prev_tail_hex
                if transcript_unchanged and isinstance(prev_tail_hex, str) and prev_tail_hex
                else (_read_tail_hex(tpath, cur_tsize) if (t_exists and tpath is not None and cur_tsize > 0) else None)
            )
            new_ce: dict[str, Any] = {
                "source_mtimes": src_mtimes,
                "transcript_key": tkey,
                "transcript_sig": tsig,
                "transcript_size": cur_tsize,
                "transcript_tail_hex": cur_tail_hex,
                "first_prompt_title": first_prompt,
                "native_title": native_title,
            }
            if cli == "codex":
                new_ce["rollout_rename"] = (
                    [rollout_rename[0], rollout_rename[1]] if rollout_rename is not None else None
                )
                new_ce["meta_title"] = meta_title
            if cache_map.get(skey) != new_ce:
                cache_map[skey] = new_ce
                cache_dirty = True

        user_lbl = sess_d.get("user_label")
        task_title = resolve_linked_task_title(state, skey, sess_d)
        resolved, resolved_source = resolve_effective_title(
            cli=cli,
            user_label=user_lbl if isinstance(user_lbl, str) else None,
            native_title=native_title,
            first_prompt_title=first_prompt,
            existing_label=cur_label,
            task_title=task_title,
        )

        visible_changed = (
            cur_label != resolved
            or sess_d.get("title_source") != resolved_source
            or sess_d.get("native_title") != native_title
            or sess_d.get("first_prompt_title") != first_prompt
        )
        needs_update = (
            visible_changed
            if use_derived_cache
            else (visible_changed or sess_d.get("title_source_mtimes") != src_mtimes)
        )
        entries.append(
            PlannedSessionTitle(
                session_key=skey,
                cli=cli,
                current_label=cur_label,
                resolved_title=resolved,
                title_source=resolved_source,
                native_title=native_title,
                first_prompt_title=first_prompt,
                bound=bound,
                closed=closed,
                source_files=[str(p) for p in src_paths],
                source_mtimes=src_mtimes,
                skipped_unchanged=False,
                needs_update=needs_update,
            )
        )

    if state_dir is not None and cache_dirty:
        save_title_cache(state_dir, cache_map)

    return TitleRefreshPlan(entries=entries, skipped_unchanged=skipped_unchanged)


def apply_title_refresh_in_state(
    state: dict[str, Any],
    plan: TitleRefreshPlan,
    *,
    now: str | None = None,
    write_source_mtimes: bool = False,
) -> list[dict[str, Any]]:
    """Apply precomputed title updates inside StateLock, re-checking live user_label."""
    sessions = state.get("sessions")
    if not isinstance(sessions, dict) or not plan.entries:
        return []
    ts = now or utc_now_iso()
    updated: list[dict[str, Any]] = []

    for item in plan.entries:
        if not item.needs_update:
            continue
        sess = sessions.get(item.session_key)
        if not isinstance(sess, dict):
            continue
        live_user = sess.get("user_label")
        task_title = resolve_linked_task_title(state, item.session_key, sess)
        resolved, resolved_source = resolve_effective_title(
            cli=str(sess.get("cli") or item.cli),
            user_label=live_user if isinstance(live_user, str) else None,
            native_title=item.native_title,
            first_prompt_title=item.first_prompt_title,
            existing_label=str(sess.get("label") or ""),
            task_title=task_title,
        )
        old_label = str(sess.get("label") or "")
        visible_changed = (
            old_label != resolved
            or sess.get("title_source") != resolved_source
            or sess.get("native_title") != item.native_title
            or sess.get("first_prompt_title") != item.first_prompt_title
        )
        changed = (
            visible_changed
            or (write_source_mtimes and sess.get("title_source_mtimes") != item.source_mtimes)
        )
        if not changed:
            continue
        sess["label"] = resolved
        sess["native_title"] = item.native_title
        sess["first_prompt_title"] = item.first_prompt_title
        sess["title_source"] = resolved_source
        if write_source_mtimes:
            sess["title_source_mtimes"] = dict(item.source_mtimes)
        sess["updated_at"] = ts
        updated.append(
            {
                "session_key": item.session_key,
                "old_label": old_label,
                "new_label": resolved,
                "title_source": resolved_source,
            }
        )

    return updated


def refresh_session_titles(
    store: StateStore,
    *,
    probe_only: bool = False,
    session_keys: Sequence[str] | None = None,
    force: bool = False,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Refresh session titles using derived-cache mtime-gated read-only extraction outside StateLock."""
    snapshot = store.load()
    plan = plan_title_refresh(
        snapshot,
        session_keys=session_keys,
        force=force,
        env=env,
        state_dir=None if probe_only else store.state_dir,
    )
    probe_rows = [e.to_probe_dict() for e in plan.entries]

    if probe_only:
        return {
            "ok": True,
            "probe_only": True,
            "total": len(probe_rows),
            "updated_count": 0,
            "skipped_unchanged": plan.skipped_unchanged,
            "refreshed": [],
            "sessions": probe_rows,
        }

    refreshed: list[dict[str, Any]] = []
    if plan.has_updates:
        refreshed = store.mutate(lambda st: apply_title_refresh_in_state(st, plan))

    return {
        "ok": True,
        "probe_only": False,
        "total": len(probe_rows),
        "updated_count": len(refreshed),
        "skipped_unchanged": plan.skipped_unchanged,
        "refreshed": refreshed,
        "sessions": probe_rows,
    }
