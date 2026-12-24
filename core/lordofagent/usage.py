"""Offline pricing, CLI quota tracking, statusline relay, and per-task usage/cost accounting."""

from __future__ import annotations

from bisect import bisect_left, bisect_right
from collections import deque
import copy
from datetime import datetime, timedelta, timezone
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sys
import threading
import time
from typing import Any, Callable, Iterable, Mapping, Sequence
import uuid

PRICING_SCHEMA_VERSION = 1
STATUSLINE_INSTALL_SCHEMA_VERSION = 1
QUOTA_HISTORY_SCHEMA_VERSION = 1
CODEX_QUOTA_SCHEMA_VERSION = 1
TASK_USAGE_SCHEMA_VERSION = 1
AGY_USAGE_SCHEMA_VERSION = 1
CLAUDE_STATUSLINE_SCHEMA_VERSION = 1
LITELLM_CACHE_SCHEMA_VERSION = 1

PRICING_FILENAME = "pricing.json"
LITELLM_PRICING_CACHE_FILENAME = "litellm_pricing_cache.json"
STATUSLINE_INSTALL_FILENAME = "statusline-install.json"
USAGE_SUBDIR = "usage"
RATES_SUBDIR = "rates"
CLAUDE_STATUSLINE_CACHE_FILENAME = "claude_statusline.json"
CODEX_QUOTA_CACHE_FILENAME = "codex_quota.json"
AGY_USAGE_CACHE_FILENAME = "agy_usage.json"
AGY_REFRESH_STATUS_FILENAME = "agy_refresh_status.json"
AGY_REFRESH_LOCK_FILENAME = "agy_refresh.lock"
LAST_SNAPSHOT_FILENAME = "last_snapshot.json"
QUOTA_HISTORY_FILENAME = "quota_history.json"

LITELLM_PRICING_URL = (
    "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json"
)
LITELLM_NEGATIVE_CACHE_TTL_SECONDS = 86400.0
LITELLM_STALE_PRICING_DAYS = 30.0
LITELLM_FETCH_TIMEOUT_SECONDS = 10.0

CODEX_MAIN_INGEST_FRESHNESS_SECONDS = 600.0
CODEX_MAIN_CHUNK_BYTES = 65536
CODEX_MAIN_BASELINE_TAIL_BYTES = 33554432
CODEX_MAIN_MAX_SESSION_BYTES = 33554432
CODEX_MAIN_MAX_CYCLE_BYTES = 33554432
CODEX_MAIN_MAX_LINE_BYTES = 262144
CODEX_MAIN_REVISIT_CLOSED_SECONDS = 900.0
CODEX_MAIN_LOCK_STALE_SECONDS = 120.0

AGY_MAIN_INGEST_FRESHNESS_SECONDS = 600.0
AGY_MAIN_CHUNK_BYTES = 65536
AGY_MAIN_BASELINE_TAIL_BYTES = 33554432
AGY_MAIN_MAX_SESSION_BYTES = 33554432
AGY_MAIN_MAX_CYCLE_BYTES = 33554432
AGY_MAIN_MAX_LINE_BYTES = 262144

TASK_INGEST_RETENTION_SECONDS = 86400.0
TASK_INGEST_CHUNK_BYTES = 65536
TASK_INGEST_BASELINE_TAIL_BYTES = 33554432
TASK_INGEST_MAX_SESSION_BYTES = 33554432
TASK_INGEST_MAX_CYCLE_BYTES = 33554432
TASK_INGEST_MAX_LINE_BYTES = 262144
TASK_INGEST_MAX_SESSIONS_PER_CYCLE = 16
TASK_INGEST_MAX_STEP_SIGS = 32

_ACTIVE_MAIN_SESSION_STATUSES: frozenset[str] = frozenset(
    (
        "running",
        "active",
        "idle",
        "waiting_approval",
        "waiting_user",
        "waiting_for_approval",
        "your_turn",
        "open",
        "busy",
    )
)

CLAUDE_RATE_DISPLAY_RETENTION_SECONDS = 86400.0
CLAUDE_RATE_CYCLE_RETENTION_SECONDS = 8 * 86400.0
CLAUDE_RATE_MAX_SESSIONS = 128
CLAUDE_RATE_COMPACT_THRESHOLD_BYTES = 65536
CLAUDE_RATE_COMPACT_TRIGGER_BYTES = 196608
CLAUDE_RATE_COMPACT_TARGET_SAMPLES = 1200
CLAUDE_RATE_MAX_FILE_BYTES = 262144

TASK_USAGE_NEG_CACHE_FILENAME = "task_usage_neg_cache.json"
TASK_USAGE_NEG_CACHE_TTL_SECONDS = 600.0
TASK_BACKFILL_FILENAME = "task_backfill.json"
TASK_BACKFILL_LOCK_FILENAME = "task_backfill.lock"
TASK_BACKFILL_SCHEMA_VERSION = 1
TASK_BACKFILL_MAX_CYCLE_BYTES_SYNC = 128 * 1024 * 1024
TASK_BACKFILL_MAX_CYCLE_BYTES_NONBLOCKING = 12 * 1024 * 1024
TASK_BACKFILL_MAX_CYCLE_SECONDS_NONBLOCKING = 0.35
TASK_BACKFILL_MAX_FILE_BYTES = 64 * 1024 * 1024
TASK_BACKFILL_MAX_LINE_BYTES = 512 * 1024
TASK_BACKFILL_MAX_BUCKETS_PER_TASK = 240
TASK_BACKFILL_NEG_RETRY_BASE_SEC = 300.0
TASK_BACKFILL_MAX_RETRIES = 5
TASK_BACKFILL_LOOKUP_MAX_DIRS_NONBLOCKING = 256
TASK_BACKFILL_LOOKUP_MAX_DIRS_SYNC = 2048
TASK_BACKFILL_LOOKUP_MAX_ENTRIES_NONBLOCKING = 2000
TASK_BACKFILL_LOOKUP_MAX_ENTRIES_SYNC = 20000
TASK_BACKFILL_LOOKUP_MAX_SECONDS_NONBLOCKING = 0.15
TASK_BACKFILL_LOOKUP_MAX_SECONDS_SYNC = 2.0
_TERMINAL_TASK_STATUSES: frozenset[str] = frozenset(
    ("completed", "failed", "cancelled", "taken_over")
)

# Section 17.3: in-process file identity + size + mtime_ns skip cache for Claude rate files.
# Maps norm_path -> (dev, ino, size, mtime_ns, cut_cycle_hour, pricing_rev, profile_dict)
_CLAUDE_RATE_FILE_CACHE: dict[str, tuple[int, int, int, int, int, str, dict[str, Any]]] = {}

# Section 17.5: in-process negative discovery cache for tasks lacking inline usage.
# Maps (norm_state_dir, cache_key) -> checked_at_epoch_sec
_TASK_USAGE_NEG_CACHE: dict[tuple[str, str], float] = {}

# V93: in-process file identity skip cache for frozen transcript backfill store.
# Maps norm_path -> (dev, ino, size, mtime_ns, store_dict)
_TASK_BACKFILL_CACHE: dict[str, tuple[int, int, int, int, dict[str, Any]]] = {}

# V93: in-process shared normalized task usage bundle cache across monitor, roundtable inspect, and export.
_NORMALIZED_TASK_USAGE_CACHE: dict[tuple[Any, ...], dict[str, Any]] = {}

DEFAULT_RELATIVE_WEIGHTS: dict[str, dict[str, float]] = {
    "claude": {"input": 1.0, "cached_input": 0.1, "cache_write": 1.25, "output": 5.0},
    "codex": {"input": 1.0, "cached_input": 0.1, "cache_write": 1.25, "output": 5.0},
    "agy": {"input": 1.0, "cached_input": 0.1, "cache_write": 1.25, "output": 5.0},
}

_PRICING_INDEX_CACHE: dict[int, tuple[int, Any, Any, dict[str, str], dict[str, str]]] = {}
_LITELLM_REFRESH_LOCK = threading.Lock()
_LITELLM_REFRESH_IN_FLIGHT: set[str] = set()

VALID_PRICING_PROVIDERS: tuple[str, ...] = ("claude", "codex", "agy")
PRICE_FIELDS: tuple[str, ...] = ("input", "cached_input", "cache_write", "output")

DEFAULT_AGY_TIMEOUT_SECONDS = 30.0
DEFAULT_AGY_REFRESH_INTERVAL_SECONDS = 600.0
DEFAULT_CHAIN_TIMEOUT_SECONDS = 2.0
DEFAULT_CALIBRATION_MIN_DELTA_PCT = 0.5
DEFAULT_STALE_SECONDS = 1200.0
DEFAULT_CODEX_QUOTA_MAX_FILES = 10
DEFAULT_TAIL_CHUNK_BYTES = 65536
QUOTA_HISTORY_MAX_PER_BUCKET = 200
QUOTA_HISTORY_MAX_BUCKETS = 64

_DATE_SUFFIX_RE = re.compile(r"^(?P<base>.+?)(?:-\d{8}|-\d{4}-\d{2}-\d{2})$")
_CONTEXT_TAG_RE = re.compile(r"^(?P<base>.+?)\[\d+[mk]\]$", re.IGNORECASE)
_PROVIDER_PREFIX_RE = re.compile(r"^(?:anthropic|openai|google)/(.+)$", re.IGNORECASE)
_STATUSLINE_CMD_RE = re.compile(r"(?i)\busage\s+statusline-relay\b")
_STATUSLINE_HOST_RE = re.compile(r"(?i)(?:hub\.py|lordofagent|usage\.py)")
_TEST_TRUTHY_VALUES = ("1", "true", "yes", "on")

_STRIPPED_AGY_USAGE_ENV_KEYS: frozenset[str] = frozenset(
    {
        "AGY_HOME",
        "CLI_HUB_TERM_ID",
        "CLI_HUB_REOPEN_ID",
        "LORDOFAGENT_TERM_ID",
        "LORDOFAGENT_LAUNCH_ID",
        "LORDOFAGENT_TASK_ID",
        "LORDOFAGENT_PRESET_TASK_ID",
        "LORDOFAGENT_UI_AUTH_URL",
        "LORDOFAGENT_UI_AUTH_TOKEN",
        "LORDOFAGENT_STATE_DIR",
        "LORDOFAGENT_CONFIG_DIR",
        "LORDOFAGENT_RUNTIME_DIR",
        "LORDOFAGENT_CORE_HUB_PATH",
    }
)

_DEFAULT_PRICING_SEED: dict[str, Any] = {
    "schemaVersion": 1,
    "source": "Anthropic public API list prices (offline seed); Codex and agy intentionally unseeded",
    "updatedAt": "2026-12-20T00:00:00Z",
    "relativeWeights": copy.deepcopy(DEFAULT_RELATIVE_WEIGHTS),
    "providers": {
        "claude": {
            "claude-opus-4-6": {
                "input": 5.0,
                "cached_input": 0.5,
                "cache_write": 6.25,
                "output": 25.0,
            },
            "claude-opus-4-5": {
                "input": 5.0,
                "cached_input": 0.5,
                "cache_write": 6.25,
                "output": 25.0,
            },
            "claude-opus-4-1": {
                "input": 15.0,
                "cached_input": 1.5,
                "cache_write": 18.75,
                "output": 75.0,
            },
            "claude-opus-4": {
                "input": 15.0,
                "cached_input": 1.5,
                "cache_write": 18.75,
                "output": 75.0,
            },
            "claude-sonnet-4-6": {
                "input": 3.0,
                "cached_input": 0.3,
                "cache_write": 3.75,
                "output": 15.0,
            },
            "claude-sonnet-4-5": {
                "input": 3.0,
                "cached_input": 0.3,
                "cache_write": 3.75,
                "output": 15.0,
            },
            "claude-sonnet-4": {
                "input": 3.0,
                "cached_input": 0.3,
                "cache_write": 3.75,
                "output": 15.0,
            },
            "claude-haiku-4-5": {
                "input": 1.0,
                "cached_input": 0.1,
                "cache_write": 1.25,
                "output": 5.0,
            },
            "claude-3-5-sonnet": {
                "input": 3.0,
                "cached_input": 0.3,
                "cache_write": 3.75,
                "output": 15.0,
            },
            "claude-3-5-haiku": {
                "input": 0.8,
                "cached_input": 0.08,
                "cache_write": 1.0,
                "output": 4.0,
            },
        },
        "codex": {},
        "agy": {},
    },
}


class LivePathBlockedError(ValueError):
    """Raised when test mode attempts to write to a live user/host directory."""

    error_code = "live_path_blocked_in_test"


def _utc_now_dt() -> datetime:
    return datetime.now(timezone.utc)


def _to_utc_iso(dt: datetime) -> str:
    return (
        dt.astimezone(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def _resolve_now_dt(now: datetime | str | int | float | None = None) -> datetime:
    if now is None:
        return _utc_now_dt()
    if isinstance(now, datetime):
        return now.astimezone(timezone.utc) if now.tzinfo else now.replace(tzinfo=timezone.utc)
    parsed = _parse_timestamp(now)
    if parsed is None:
        raise ValueError(f"Invalid timestamp override: {now!r}")
    return parsed


def _parse_timestamp(value: Any) -> datetime | None:
    """Parse ISO-8601 string or Unix epoch seconds/ms into UTC datetime."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc) if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, (int, float)):
        num = float(value)
        if not math.isfinite(num) or num <= 0:
            return None
        if num > 1e12:
            num /= 1000.0
        try:
            return datetime.fromtimestamp(num, tz=timezone.utc)
        except (OverflowError, OSError, ValueError):
            return None
    if isinstance(value, str):
        clean = value.strip()
        if not clean:
            return None
        if re.fullmatch(r"\d+(?:\.\d+)?", clean):
            return _parse_timestamp(float(clean))
        if clean.endswith("Z") or clean.endswith("z"):
            clean = clean[:-1] + "+00:00"
        try:
            dt = datetime.fromisoformat(clean)
        except ValueError:
            return None
        return dt.astimezone(timezone.utc) if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    return None


def _finite_nonneg_float(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    num = float(value)
    if not math.isfinite(num) or num < 0.0:
        return None
    return num


def _clamp_pct(value: Any) -> float | None:
    num = _finite_nonneg_float(value)
    if num is None:
        return None
    return min(100.0, max(0.0, num))


def _nonneg_int(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0
    num = float(value)
    if not math.isfinite(num) or num <= 0:
        return 0
    return int(num)


def _canonical_json_sha256(obj: Any) -> str:
    raw = json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _bytes_sha256(data: bytes | None) -> str | None:
    if data is None:
        return None
    return hashlib.sha256(data).hexdigest()


def _is_test_mode_active() -> bool:
    for key in ("LORDOFAGENT_TEST_MODE", "LOA_TEST_HARNESS"):
        if os.environ.get(key, "").strip().lower() in _TEST_TRUTHY_VALUES:
            return True
    if os.environ.get("PYTEST_CURRENT_TEST", "").strip():
        return True
    return "unittest" in sys.modules


def _norm_guard_path(raw_path: Path | str, *, resolve_real: bool) -> str:
    text = (
        os.path.realpath(str(raw_path))
        if resolve_real
        else os.path.abspath(os.path.expanduser(str(raw_path)))
    )
    if text.startswith("\\\\?\\UNC\\"):
        text = "\\\\" + text[8:]
    elif text.startswith("\\\\?\\"):
        text = text[4:]
    return os.path.normcase(os.path.normpath(text))


def _is_same_or_inside_norm(child: str, parent: str) -> bool:
    c = child.rstrip("\\/")
    p = parent.rstrip("\\/")
    if not p:
        return False
    return c == p or c.startswith(p + os.sep)


def _protected_live_roots() -> list[Path]:
    roots: list[Path] = []
    try:
        from .platform import get_platform

        plat = get_platform()
        lad = plat.known_local_app_data()
        prof = plat.known_user_profile()
    except Exception:
        lad_env = os.environ.get("LOCALAPPDATA", "").strip()
        prof = Path.home()
        lad = Path(lad_env) if lad_env else (prof / "AppData" / "Local")

    loa_base = lad / "LordOfAgent"
    for sub in ("runtime", "state", "config"):
        roots.append(loa_base / sub)
    for dot_dir in (".claude", ".codex", ".gemini"):
        roots.append(prof / dot_dir)
    roots.append(prof / ".agents" / "skills")
    return roots


def _assert_not_live_write_target(target_path: Path) -> None:
    """Refuse writes to real host/user directories when running under test mode."""
    if not _is_test_mode_active():
        return
    tgt_lex = _norm_guard_path(target_path, resolve_real=False)
    tgt_real = _norm_guard_path(target_path, resolve_real=True)
    for cand in (tgt_lex, tgt_real):
        parts = [p.lower() for p in Path(cand).parts]
        if ".claude-native-home" in parts:
            raise LivePathBlockedError(
                f"Refusing write to protected native home path in test mode: {target_path}"
            )
    for root in _protected_live_roots():
        root_lex = _norm_guard_path(root, resolve_real=False)
        root_real = _norm_guard_path(root, resolve_real=True)
        if (
            _is_same_or_inside_norm(tgt_lex, root_lex)
            or _is_same_or_inside_norm(tgt_lex, root_real)
            or _is_same_or_inside_norm(tgt_real, root_lex)
            or _is_same_or_inside_norm(tgt_real, root_real)
        ):
            raise LivePathBlockedError(
                f"Refusing write to live path {root} while test mode is active (target={target_path})."
            )


def _dump_json(data: Any, *, compact: bool) -> str:
    if compact:
        return json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n"
    return json.dumps(data, ensure_ascii=False, indent=2) + "\n"


def _atomic_write_json_fast(path: Path, data: Any, retries: int = 12, *, compact: bool = False) -> None:
    """Stdlib-only atomic UTF-8 JSON write with Windows sharing retry.

    `compact` is for files only programs read; files a person may open or edit stay indented.
    """
    _assert_not_live_write_target(path)
    payload = _dump_json(data, compact=compact).encode("utf-8")
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_name = f".{path.name}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:8]}.tmp"
    tmp_path = path.parent / tmp_name
    try:
        with open(tmp_path, "wb") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        attempts = max(1, int(retries))
        for attempt in range(attempts):
            try:
                os.replace(tmp_path, path)
                return
            except OSError as exc:
                retryable = isinstance(exc, PermissionError) or getattr(exc, "winerror", None) in (5, 32)
                if not retryable or attempt == attempts - 1:
                    raise
                import time

                time.sleep(min(0.05, 0.005 * (2 ** min(attempt, 4))))
    finally:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass


def _resolve_state_dir_fast(explicit: str | Path | None = None) -> Path:
    if explicit is not None and str(explicit).strip():
        return Path(str(explicit).strip()).expanduser().resolve()
    env_dir = os.environ.get("LORDOFAGENT_STATE_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    if os.name == "nt":
        local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
        if local_app_data:
            return Path(local_app_data) / "LordOfAgent" / "state"
    return Path.home() / ".local" / "share" / "LordOfAgent" / "state"


def _resolve_config_dir_fast(explicit: str | Path | None = None) -> tuple[Path, str]:
    if explicit is not None and str(explicit).strip():
        return Path(str(explicit).strip()).expanduser().resolve(), "arg"
    env_dir = os.environ.get("LORDOFAGENT_CONFIG_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser().resolve(), "env:LORDOFAGENT_CONFIG_DIR"
    from .config import resolve_config_dir_with_source

    return resolve_config_dir_with_source(explicit)


def _usage_dir(state_dir: str | Path | None = None) -> Path:
    return _resolve_state_dir_fast(state_dir) / USAGE_SUBDIR


def _read_json_dict_optional(path: Path) -> tuple[bool, dict[str, Any] | None, str | None]:
    if not path.exists():
        return False, None, None
    if not path.is_file():
        return True, None, "not_a_file"
    try:
        raw = path.read_text(encoding="utf-8-sig")
    except (OSError, UnicodeDecodeError):
        return True, None, "read_error"
    if not raw.strip():
        return True, None, "empty_file"
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return True, None, "malformed_json"
    if not isinstance(parsed, dict):
        return True, None, "invalid_root_type"
    return True, parsed, None


# ---------------------------------------------------------------------------
# 1. Offline Pricing (defaults/pricing.json + <config_dir>/pricing.json)
# ---------------------------------------------------------------------------


def default_pricing_path() -> Path:
    """Locate shipped defaults/pricing.json across checkout and VSIX layouts."""
    here = Path(__file__).resolve()
    candidates: list[Path] = []
    if len(here.parents) >= 3:
        candidates.append(here.parents[2] / "defaults" / PRICING_FILENAME)
    if len(here.parents) >= 4:
        candidates.append(here.parents[3] / "defaults" / PRICING_FILENAME)
    for cand in candidates:
        if cand.is_file():
            return cand
    return candidates[0] if candidates else Path("defaults") / PRICING_FILENAME


def validate_pricing_data(data: Any) -> dict[str, Any]:
    """Validate pricing schema and return normalized pricing structure."""
    from .config import ConfigError

    if not isinstance(data, Mapping):
        raise ConfigError("pricing.json root must be a JSON object")

    sv = data.get("schemaVersion")
    if type(sv) is not int or sv != PRICING_SCHEMA_VERSION:
        raise ConfigError(
            f"pricing.json: schemaVersion must be integer {PRICING_SCHEMA_VERSION}, got {sv!r}"
        )

    source_val = data.get("source")
    if source_val is not None and not isinstance(source_val, str):
        raise ConfigError("pricing.json: source must be a string or null")

    updated_val = data.get("updatedAt")
    if updated_val is not None and not isinstance(updated_val, str):
        raise ConfigError("pricing.json: updatedAt must be a string or null")

    raw_providers = data.get("providers")
    if not isinstance(raw_providers, Mapping):
        raise ConfigError("pricing.json: providers must be an object")

    for prov_key in raw_providers.keys():
        if prov_key not in VALID_PRICING_PROVIDERS:
            raise ConfigError(
                f"pricing.json: unsupported provider {prov_key!r}; expected one of {VALID_PRICING_PROVIDERS}"
            )

    norm_providers: dict[str, dict[str, dict[str, float]]] = {}
    for prov in VALID_PRICING_PROVIDERS:
        prov_map = raw_providers.get(prov, {})
        if not isinstance(prov_map, Mapping):
            raise ConfigError(f"pricing.json: providers.{prov} must be an object")
        clean_models: dict[str, dict[str, float]] = {}
        for model_name, raw_rates in prov_map.items():
            if not isinstance(model_name, str) or not model_name.strip():
                raise ConfigError(
                    f"pricing.json: model name under providers.{prov} must be a non-empty string"
                )
            clean_model = model_name.strip()
            if clean_model in clean_models:
                raise ConfigError(
                    f"pricing.json: duplicate model key {clean_model!r} under providers.{prov}"
                )
            if not isinstance(raw_rates, Mapping):
                raise ConfigError(
                    f"pricing.json: providers.{prov}.{clean_model} must be an object"
                )
            clean_rates: dict[str, float] = {}
            for field_name in PRICE_FIELDS:
                if field_name not in raw_rates:
                    raise ConfigError(
                        f"pricing.json: providers.{prov}.{clean_model}.{field_name} is required"
                    )
                num = _finite_nonneg_float(raw_rates[field_name])
                if num is None:
                    raise ConfigError(
                        f"pricing.json: providers.{prov}.{clean_model}.{field_name} must be a non-negative finite number, got {raw_rates[field_name]!r}"
                    )
                clean_rates[field_name] = float(num)
            clean_models[clean_model] = clean_rates
        norm_providers[prov] = clean_models

    raw_rel_weights = data.get("relativeWeights")
    norm_rel_weights: dict[str, dict[str, float]] = copy.deepcopy(DEFAULT_RELATIVE_WEIGHTS)
    if raw_rel_weights is not None:
        if not isinstance(raw_rel_weights, Mapping):
            raise ConfigError("pricing.json: relativeWeights must be an object")
        for rw_prov, rw_map in raw_rel_weights.items():
            if rw_prov not in VALID_PRICING_PROVIDERS:
                raise ConfigError(
                    f"pricing.json: unsupported relativeWeights provider {rw_prov!r}"
                )
            if not isinstance(rw_map, Mapping):
                raise ConfigError(
                    f"pricing.json: relativeWeights.{rw_prov} must be an object"
                )
            clean_rw = dict(norm_rel_weights[rw_prov])
            for fname in PRICE_FIELDS:
                if fname in rw_map:
                    num = _finite_nonneg_float(rw_map[fname])
                    if num is None or (fname == "input" and num <= 0.0):
                        raise ConfigError(
                            f"pricing.json: relativeWeights.{rw_prov}.{fname} invalid: {rw_map[fname]!r}"
                        )
                    clean_rw[fname] = float(num)
            norm_rel_weights[rw_prov] = clean_rw

    return {
        "schemaVersion": PRICING_SCHEMA_VERSION,
        "source": source_val,
        "updatedAt": updated_val,
        "relativeWeights": norm_rel_weights,
        "providers": norm_providers,
    }


def default_pricing(*, defaults_path: str | Path | None = None) -> dict[str, Any]:
    """Load and validate shipped defaults/pricing.json (or embedded seed if absent)."""
    from .config import ConfigError

    path = Path(defaults_path).expanduser().resolve() if defaults_path is not None else default_pricing_path()
    if path.is_file():
        try:
            raw = json.loads(path.read_text(encoding="utf-8-sig"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ConfigError(f"Failed to read default pricing {path}: {exc}") from exc
        return validate_pricing_data(raw)
    return validate_pricing_data(copy.deepcopy(_DEFAULT_PRICING_SEED))


def _read_litellm_pricing_cache(cfg_dir: Path) -> dict[str, Any] | None:
    """Read optional <config_dir>/litellm_pricing_cache.json without opening if absent."""
    cpath = cfg_dir / LITELLM_PRICING_CACHE_FILENAME
    if not cpath.is_file():
        return None
    exists, parsed, err = _read_json_dict_optional(cpath)
    if not exists or err is not None or not isinstance(parsed, Mapping):
        return None
    return dict(parsed)


def _extract_valid_rate_entry(raw_rates: Any) -> dict[str, float] | None:
    if not isinstance(raw_rates, Mapping):
        return None
    out: dict[str, float] = {}
    for fname in PRICE_FIELDS:
        num = _finite_nonneg_float(raw_rates.get(fname))
        if num is None:
            return None
        out[fname] = float(num)
    return out


def load_pricing(
    config_dir: str | Path | None = None,
    *,
    defaults_path: str | Path | None = None,
) -> dict[str, Any]:
    """Load default, optional LiteLLM cache, and user pricing.json with provenance ('user' > 'default' > 'litellm')."""
    from .config import ConfigError

    base = default_pricing(defaults_path=defaults_path)
    cfg_dir, cfg_source = _resolve_config_dir_fast(config_dir)
    user_path = cfg_dir / PRICING_FILENAME

    user_exists = False
    user_data: dict[str, Any] | None = None
    if user_path.exists():
        if not user_path.is_file():
            raise ConfigError(f"User pricing path exists but is not a file: {user_path}")
        try:
            raw_user = json.loads(user_path.read_text(encoding="utf-8-sig"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ConfigError(f"Failed to parse {user_path}: {exc}") from exc
        user_data = validate_pricing_data(raw_user)
        user_exists = True

    litellm_cache = _read_litellm_pricing_cache(cfg_dir)
    litellm_providers = (
        litellm_cache.get("providers")
        if isinstance(litellm_cache, Mapping) and isinstance(litellm_cache.get("providers"), Mapping)
        else {}
    )
    litellm_negative_cache: dict[str, str] = {}
    if isinstance(litellm_cache, Mapping) and isinstance(litellm_cache.get("negative_cache"), Mapping):
        for nk, nv in litellm_cache["negative_cache"].items():
            if isinstance(nk, str) and nk.strip() and isinstance(nv, str) and nv.strip():
                litellm_negative_cache[nk.strip()] = nv.strip()

    merged_providers: dict[str, dict[str, dict[str, float]]] = {}
    provenance: dict[str, dict[str, str]] = {}
    entries: list[dict[str, Any]] = []

    merged_rel_weights: dict[str, dict[str, float]] = copy.deepcopy(
        base.get("relativeWeights") or DEFAULT_RELATIVE_WEIGHTS
    )
    if user_data is not None and isinstance(user_data.get("relativeWeights"), Mapping):
        for prov in VALID_PRICING_PROVIDERS:
            u_rw = user_data["relativeWeights"].get(prov)
            if isinstance(u_rw, Mapping):
                merged_rel_weights[prov] = dict(u_rw)

    for prov in VALID_PRICING_PROVIDERS:
        merged_map: dict[str, dict[str, float]] = {}
        prov_src: dict[str, str] = {}
        # 1. Lowest priority: LiteLLM fetched community cache (only matching fetched models)
        llm_prov = litellm_providers.get(prov)
        if isinstance(llm_prov, Mapping):
            for m_key, raw_rates in llm_prov.items():
                if not isinstance(m_key, str) or not m_key.strip():
                    continue
                valid_rates = _extract_valid_rate_entry(raw_rates)
                if valid_rates is not None:
                    merged_map[m_key.strip()] = valid_rates
                    prov_src[m_key.strip()] = "litellm"
        # 2. Shipped defaults
        for m_key, rates in base["providers"][prov].items():
            merged_map[m_key] = copy.deepcopy(rates)
            prov_src[m_key] = "default"
        # 3. Highest priority: user pricing.json ALWAYS wins
        if user_data is not None:
            for m_key, rates in user_data["providers"][prov].items():
                merged_map[m_key] = copy.deepcopy(rates)
                prov_src[m_key] = "user"
        merged_providers[prov] = merged_map
        provenance[prov] = prov_src
        for m_key in sorted(merged_map):
            entries.append(
                {
                    "provider": prov,
                    "model": m_key,
                    "rates": copy.deepcopy(merged_map[m_key]),
                    "source": prov_src[m_key],
                }
            )

    pricing_revision = _canonical_json_sha256(
        {"providers": merged_providers, "relativeWeights": merged_rel_weights}
    )[:16]

    return {
        "ok": True,
        "schemaVersion": PRICING_SCHEMA_VERSION,
        "pricing_revision": pricing_revision,
        "config_dir": str(cfg_dir),
        "config_dir_source": cfg_source,
        "pricing_path": str(user_path),
        "user_file_exists": user_exists,
        "default_meta": {
            "source": base.get("source"),
            "updatedAt": base.get("updatedAt"),
        },
        "user_meta": (
            {
                "source": user_data.get("source"),
                "updatedAt": user_data.get("updatedAt"),
            }
            if user_data is not None
            else None
        ),
        "litellm_meta": (
            {
                "fetched_at": litellm_cache.get("fetched_at"),
                "source_url": litellm_cache.get("source_url"),
            }
            if isinstance(litellm_cache, Mapping)
            else None
        ),
        "relativeWeights": merged_rel_weights,
        "providers": merged_providers,
        "provenance": provenance,
        "negative_cache": litellm_negative_cache,
        "entries": entries,
    }


QUOTA_ONLY_COST_LABEL = "额度制，无公开价"


def _is_quota_only_unpriced_model(
    pricing: Mapping[str, Any] | None,
    provider: str,
    model: str | None,
) -> bool:
    """Return True iff model is an agy codename with no effective price AND a completed LiteLLM negative-cache hit.

    Manual user prices (pricing.json) or catalogue hits always return False (price takes precedence).
    Never-looked-up models, failed lookups (absent from negative_cache), and codex/claude models
    always return False so genuinely unknown prices stay labelled unknown.
    """
    prov = str(provider or "").strip().lower()
    if prov != "agy" or not isinstance(model, str):
        return False
    clean_model = model.strip()
    if not clean_model or clean_model.lower() == "unknown":
        return False
    if not isinstance(pricing, Mapping):
        return False
    # Any effective price (user > default > litellm) always takes precedence
    rates, _, _ = lookup_model_price(pricing, prov, clean_model)
    if rates is not None:
        return False
    neg_cache = pricing.get("negative_cache")
    if not isinstance(neg_cache, Mapping) or not neg_cache:
        return False
    target_exact = f"agy:{clean_model}"
    raw_ts = neg_cache.get(target_exact)
    if raw_ts is None:
        target_low = target_exact.lower()
        for k, v in neg_cache.items():
            if isinstance(k, str) and k.strip().lower() == target_low:
                raw_ts = v
                break
    return _parse_timestamp(raw_ts) is not None


def _candidate_normalized_model_keys(model: str) -> list[str]:
    """Generate conservative normalized model lookup candidates (date/context/prefix stripped)."""
    candidates: list[str] = []
    seen: set[str] = set()

    def _add(val: str) -> None:
        clean = val.strip()
        if clean and clean not in seen:
            seen.add(clean)
            candidates.append(clean)

    _add(model)
    m_pref = _PROVIDER_PREFIX_RE.match(model)
    if m_pref:
        _add(m_pref.group(1))

    for seed in list(candidates):
        m_ctx = _CONTEXT_TAG_RE.match(seed)
        if m_ctx:
            _add(m_ctx.group("base"))
    for seed in list(candidates):
        m_date = _DATE_SUFFIX_RE.match(seed)
        if m_date:
            _add(m_date.group("base"))
    return candidates[1:]


def _get_provider_price_index(prov_map: Mapping[str, Any]) -> tuple[dict[str, str], dict[str, str]]:
    """Return cached (lower_lookup, normalized_lookup) for a provider's model price mapping."""
    map_id = id(prov_map)
    map_len = len(prov_map)
    first_key = next(iter(prov_map), None)
    last_key = next(reversed(prov_map), None) if isinstance(prov_map, dict) and map_len > 0 else first_key
    cached = _PRICING_INDEX_CACHE.get(map_id)
    if cached is not None and cached[0] == map_len and cached[1] == first_key and cached[2] == last_key:
        return cached[3], cached[4]

    lower_lookup: dict[str, str] = {}
    norm_lookup: dict[str, str] = {}
    for raw_k in prov_map.keys():
        k_str = str(raw_k)
        k_low = k_str.lower()
        lower_lookup.setdefault(k_low, k_str)
        for cand in _candidate_normalized_model_keys(k_str):
            norm_lookup.setdefault(cand.lower(), k_str)

    if len(_PRICING_INDEX_CACHE) >= 32:
        _PRICING_INDEX_CACHE.clear()
    _PRICING_INDEX_CACHE[map_id] = (map_len, first_key, last_key, lower_lookup, norm_lookup)
    return lower_lookup, norm_lookup


def lookup_model_price(
    pricing: Mapping[str, Any],
    provider: str,
    model: str | None,
) -> tuple[dict[str, float] | None, str | None, str | None]:
    """Resolve (rates, matched_key, provenance_source) for (provider, model) in O(1) indexed time.

    Exact match runs first (case-sensitive then case-insensitive), followed by
    conservative date-suffix / provider-prefix / context-tag normalization.
    Unknown models always return (None, None, None) and never fall back to $0.
    """
    prov = str(provider or "").strip().lower()
    if prov not in VALID_PRICING_PROVIDERS or not isinstance(model, str):
        return None, None, None
    clean_model = model.strip()
    if not clean_model:
        return None, None, None

    providers = pricing.get("providers")
    if not isinstance(providers, Mapping):
        return None, None, None
    prov_map = providers.get(prov)
    if not isinstance(prov_map, Mapping) or not prov_map:
        return None, None, None

    prov_sources = (
        (pricing.get("provenance") or {}).get(prov)
        if isinstance(pricing.get("provenance"), Mapping)
        else {}
    )

    def _hit(key: str) -> tuple[dict[str, float], str, str | None]:
        src = prov_sources.get(key) if isinstance(prov_sources, Mapping) else None
        return dict(prov_map[key]), key, src

    # 1. Exact match (case-sensitive, then O(1) case-insensitive index)
    if clean_model in prov_map:
        return _hit(clean_model)
    lower_lookup, _ = _get_provider_price_index(prov_map)
    exact_ci = lower_lookup.get(clean_model.lower())
    if exact_ci is not None and exact_ci in prov_map:
        return _hit(exact_ci)

    # 2. Normalized fallback (explicit provider prefix, context tag, or -YYYYMMDD)
    for cand in _candidate_normalized_model_keys(clean_model):
        if cand in prov_map:
            return _hit(cand)
        cand_ci = lower_lookup.get(cand.lower())
        if cand_ci is not None and cand_ci in prov_map:
            return _hit(cand_ci)

    return None, None, None


def get_provider_relative_weights(
    pricing: Mapping[str, Any] | None,
    provider: str,
) -> dict[str, float]:
    """Return per-provider fallback relative weights for weighted-token accounting."""
    prov = str(provider or "").strip().lower()
    base = DEFAULT_RELATIVE_WEIGHTS.get(prov, DEFAULT_RELATIVE_WEIGHTS["codex"])
    if isinstance(pricing, Mapping):
        rw_all = pricing.get("relativeWeights")
        if isinstance(rw_all, Mapping):
            rw = rw_all.get(prov)
            if isinstance(rw, Mapping):
                out = dict(base)
                for fname in PRICE_FIELDS:
                    num = _finite_nonneg_float(rw.get(fname))
                    if num is not None and not (fname == "input" and num <= 0.0):
                        out[fname] = float(num)
                return out
    return dict(base)


def _weights_from_rates(
    rates: Mapping[str, float] | None,
    fallback_weights: Mapping[str, float],
) -> tuple[dict[str, float], str]:
    if rates is not None:
        in_r = _finite_nonneg_float(rates.get("input"))
        c_r = _finite_nonneg_float(rates.get("cached_input"))
        w_r = _finite_nonneg_float(rates.get("cache_write"))
        o_r = _finite_nonneg_float(rates.get("output"))
        if in_r is not None and in_r > 0.0 and None not in (c_r, w_r, o_r):
            return (
                {
                    "input": 1.0,
                    "cached_input": float(c_r) / float(in_r),
                    "cache_write": float(w_r) / float(in_r),
                    "output": float(o_r) / float(in_r),
                },
                "model_price",
            )
    return dict(fallback_weights), "default_weights"


def compute_weighted_tokens(
    tokens: Mapping[str, Any],
    pricing: Mapping[str, Any] | None,
    provider: str,
    model: str | None,
) -> dict[str, Any]:
    """Compute weighted tokens ('等效 token') using model price ratios when priced, else provider defaults.

    Never double-counts `cached`/`cached_input` or `reasoning`.
    """
    norm = normalize_usage_tokens(tokens)
    rates, matched_key, rate_source = (
        lookup_model_price(pricing, provider, model)
        if isinstance(pricing, Mapping)
        else (None, None, None)
    )
    fallback_w = get_provider_relative_weights(pricing, provider)
    weights, weight_source = _weights_from_rates(rates, fallback_w)
    wt = (
        norm["input"] * weights["input"]
        + norm["cached_input"] * weights["cached_input"]
        + norm["cache_write"] * weights["cache_write"]
        + norm["output"] * weights["output"]
    )
    cost_usd = calculate_token_cost(norm, rates) if rates is not None else None
    return {
        "weighted_tokens": round(float(wt), 4),
        "weights": weights,
        "weight_source": weight_source,
        "priced": rates is not None,
        "cost_usd": cost_usd,
        "matched_pricing_model": matched_key,
        "pricing_source": rate_source,
    }


def _litellm_rate_from_record(rec: Mapping[str, Any]) -> dict[str, float] | None:
    """Validate and convert one LiteLLM model pricing entry (per-token USD) to per-1M rates."""
    in_tok = _finite_nonneg_float(rec.get("input_cost_per_token"))
    out_tok = _finite_nonneg_float(rec.get("output_cost_per_token"))
    if in_tok is None or out_tok is None:
        return None
    if in_tok > 1.0 or out_tok > 1.0:
        return None
    cached_raw = rec.get("cache_read_input_token_cost")
    write_raw = rec.get("cache_creation_input_token_cost")
    cached_tok = _finite_nonneg_float(cached_raw) if cached_raw is not None else None
    write_tok = _finite_nonneg_float(write_raw) if write_raw is not None else None
    if (cached_tok is not None and cached_tok > 1.0) or (write_tok is not None and write_tok > 1.0):
        return None
    in_per_m = round(in_tok * 1_000_000.0, 6)
    out_per_m = round(out_tok * 1_000_000.0, 6)
    cached_per_m = round((cached_tok if cached_tok is not None else in_tok) * 1_000_000.0, 6)
    write_per_m = round((write_tok if write_tok is not None else in_tok) * 1_000_000.0, 6)
    return {
        "input": in_per_m,
        "cached_input": cached_per_m,
        "cache_write": write_per_m,
        "output": out_per_m,
    }


def _match_litellm_model(
    catalogue: Mapping[str, Any],
    lower_index: Mapping[str, str],
    provider: str,
    model: str,
) -> dict[str, float] | None:
    clean = model.strip()
    if not clean:
        return None
    prefixes: tuple[str, ...]
    if provider == "claude":
        prefixes = ("", "anthropic/", "claude/")
    elif provider == "codex":
        prefixes = ("", "openai/")
    else:
        prefixes = ("", "gemini/", "google/", "vertex_ai/", "anthropic/", "openai/")

    candidates: list[str] = [clean, *_candidate_normalized_model_keys(clean)]
    for cand in candidates:
        for pref in prefixes:
            key = f"{pref}{cand}" if pref else cand
            rec = catalogue.get(key)
            if rec is None:
                ci_key = lower_index.get(key.lower())
                rec = catalogue.get(ci_key) if ci_key else None
            if isinstance(rec, Mapping):
                rates = _litellm_rate_from_record(rec)
                if rates is not None:
                    return rates
    return None


def _default_litellm_fetcher(url: str, timeout: float) -> dict[str, Any]:
    import urllib.request
    from .schema import CORE_VERSION

    req = urllib.request.Request(
        url,
        headers={"User-Agent": f"LordOfAgent-Pricing/{CORE_VERSION}", "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=float(timeout)) as resp:  # noqa: S310 - HTTPS pricing URL
        raw = resp.read(16 * 1024 * 1024)
    parsed = json.loads(raw.decode("utf-8", errors="replace"))
    if not isinstance(parsed, dict):
        raise ValueError("LiteLLM pricing catalogue root must be a JSON object")
    return parsed


def fetch_and_merge_litellm_pricing(
    config_dir: str | Path,
    target_models: Sequence[tuple[str, str]],
    *,
    fetcher: Callable[[str, float], Mapping[str, Any]] | None = None,
    url: str = LITELLM_PRICING_URL,
    timeout: float = LITELLM_FETCH_TIMEOUT_SECONDS,
    now: datetime | str | int | float | None = None,
) -> dict[str, Any]:
    """Fetch community LiteLLM prices for requested models and merge atomically into litellm_pricing_cache.json.

    User pricing.json is NEVER overwritten; load_pricing always prioritizes user > default > litellm.
    """
    cfg_dir = Path(config_dir).expanduser().resolve()
    now_dt = _resolve_now_dt(now)
    now_iso = _to_utc_iso(now_dt)
    cache_path = cfg_dir / LITELLM_PRICING_CACHE_FILENAME
    existing = _read_litellm_pricing_cache(cfg_dir) or {}
    existing_provs = (
        copy.deepcopy(existing.get("providers"))
        if isinstance(existing.get("providers"), Mapping)
        else {}
    )
    for p in VALID_PRICING_PROVIDERS:
        if not isinstance(existing_provs.get(p), dict):
            existing_provs[p] = {}
    neg_cache: dict[str, str] = (
        {
            str(k): str(v)
            for k, v in existing.get("negative_cache", {}).items()
            if isinstance(k, str) and isinstance(v, str)
        }
        if isinstance(existing.get("negative_cache"), Mapping)
        else {}
    )

    # Prune expired negative cache entries (>24h)
    for nk in list(neg_cache.keys()):
        ndt = _parse_timestamp(neg_cache[nk])
        if ndt is None or (now_dt - ndt).total_seconds() >= LITELLM_NEGATIVE_CACHE_TTL_SECONDS:
            neg_cache.pop(nk, None)

    eff_fetcher = fetcher or _default_litellm_fetcher
    try:
        catalogue = eff_fetcher(url, float(timeout))
    except Exception as exc:
        return {
            "ok": False,
            "fetched": False,
            "error": str(exc),
            "matched": [],
            "negative_cached": [],
        }
    if not isinstance(catalogue, Mapping):
        return {
            "ok": False,
            "fetched": False,
            "error": "invalid_catalogue",
            "matched": [],
            "negative_cached": [],
        }

    # A single download may serve multiple overlapping provider failures.
    for discover_cli in ("claude", "codex"):
        public_ids = _public_model_ids(discover_cli, catalogue)
        if public_ids:
            # Never replace account-scoped lists with the broader public catalogue.
            public_file = "claude_models_cache.json" if discover_cli == "claude" else "codex_public_models_cache.json"
            try:
                _atomic_write_json_fast(cfg_dir / public_file, {
                    "schemaVersion": 1, "source": "LiteLLM", "pricing_only": True,
                    "fetched_at": now_iso, "models": public_ids,
                })
            except (OSError, LivePathBlockedError):
                pass
            target_models = [*target_models, *((discover_cli, name) for name in public_ids)]

    lower_index = {str(k).lower(): str(k) for k in catalogue.keys()}
    targets_dedup: list[tuple[str, str]] = []
    seen_targets: set[tuple[str, str]] = set()
    for raw_p, raw_m in target_models:
        p = str(raw_p or "").strip().lower()
        m = str(raw_m or "").strip()
        if p in VALID_PRICING_PROVIDERS and m and (p, m) not in seen_targets:
            seen_targets.add((p, m))
            targets_dedup.append((p, m))
    # Also refresh already cached litellm entries when fetching
    for p in VALID_PRICING_PROVIDERS:
        for m in list(existing_provs[p].keys()):
            if (p, m) not in seen_targets:
                seen_targets.add((p, m))
                targets_dedup.append((p, m))

    matched: list[str] = []
    neg_added: list[str] = []
    for p, m in targets_dedup:
        rates = _match_litellm_model(catalogue, lower_index, p, m)
        nkey = f"{p}:{m}"
        if rates is not None:
            existing_provs[p][m] = rates
            neg_cache.pop(nkey, None)
            matched.append(nkey)
        else:
            neg_cache[nkey] = now_iso
            neg_added.append(nkey)

    payload = {
        "schemaVersion": LITELLM_CACHE_SCHEMA_VERSION,
        "fetched_at": now_iso,
        "source_url": url,
        "providers": existing_provs,
        "negative_cache": neg_cache,
    }
    try:
        _atomic_write_json_fast(cache_path, payload)
    except LivePathBlockedError as exc:
        return {
            "ok": False,
            "fetched": False,
            "error": str(exc),
            "matched": matched,
            "negative_cached": neg_added,
        }
    return {
        "ok": True,
        "fetched": True,
        "cache_path": str(cache_path),
        "matched": matched,
        "negative_cached": neg_added,
    }


def _litellm_refresh_plan(
    cfg_dir: Path,
    pricing: Mapping[str, Any],
    unpriced_models: Sequence[Mapping[str, Any]],
    profile: Mapping[str, Any],
    *,
    has_active_usage: bool,
    now_dt: datetime,
) -> tuple[list[tuple[str, str]], bool]:
    """Determine which (provider, model) targets need a LiteLLM fetch, respecting toggle & 24h/30d gates."""
    pricing_cfg = profile.get("pricing") if isinstance(profile.get("pricing"), Mapping) else {}
    if pricing_cfg.get("autoFetchLiteLLM", True) is False:
        return [], False

    cache = _read_litellm_pricing_cache(cfg_dir)
    neg_cache = (
        cache.get("negative_cache")
        if isinstance(cache, Mapping) and isinstance(cache.get("negative_cache"), Mapping)
        else {}
    )

    targets: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for um in unpriced_models:
        if not isinstance(um, Mapping):
            continue
        prov = str(um.get("provider") or "").strip().lower()
        model = str(um.get("model") or "").strip()
        toks = _nonneg_int(um.get("tokens"))
        if prov not in VALID_PRICING_PROVIDERS or not model or model == "unknown" or toks <= 0:
            continue
        nkey = f"{prov}:{model}"
        neg_dt = _parse_timestamp(neg_cache.get(nkey)) if isinstance(neg_cache, Mapping) else None
        if neg_dt is not None and (now_dt - neg_dt).total_seconds() < LITELLM_NEGATIVE_CACHE_TTL_SECONDS:
            continue
        if (prov, model) not in seen:
            seen.add((prov, model))
            targets.append((prov, model))

    stale_refresh = False
    if has_active_usage and not targets:
        newest_ts: datetime | None = None
        for cand in (
            (pricing.get("user_meta") or {}).get("updatedAt")
            if isinstance(pricing.get("user_meta"), Mapping)
            else None,
            (pricing.get("default_meta") or {}).get("updatedAt")
            if isinstance(pricing.get("default_meta"), Mapping)
            else None,
            cache.get("fetched_at") if isinstance(cache, Mapping) else None,
        ):
            cdt = _parse_timestamp(cand)
            if cdt is not None and (newest_ts is None or cdt > newest_ts):
                newest_ts = cdt
        if newest_ts is not None and (now_dt - newest_ts).total_seconds() > (
            LITELLM_STALE_PRICING_DAYS * 86400.0
        ):
            last_fetch_dt = _parse_timestamp(cache.get("fetched_at")) if isinstance(cache, Mapping) else None
            if last_fetch_dt is None or (now_dt - last_fetch_dt).total_seconds() >= LITELLM_NEGATIVE_CACHE_TTL_SECONDS:
                stale_refresh = True

    return targets, stale_refresh


def _acquire_pricing_refresh_lease(lease_path: Path, now_dt: datetime, ttl_sec: float = 300.0) -> bool:
    """Acquire cross-process lease file so detached LiteLLM pricing refresh runs at most once per TTL (R14)."""
    try:
        _assert_not_live_write_target(lease_path)
    except LivePathBlockedError:
        return False
    lease_path.parent.mkdir(parents=True, exist_ok=True)
    for attempt in range(2):
        try:
            fd = os.open(str(lease_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            try:
                payload = json.dumps(
                    {"pid": os.getpid(), "started_at": _to_utc_iso(now_dt)}
                ).encode("utf-8")
                os.write(fd, payload)
            finally:
                os.close(fd)
            return True
        except FileExistsError:
            if attempt > 0:
                return False
            _, parsed, err = _read_json_dict_optional(lease_path)
            is_stale = False
            if err is not None or not isinstance(parsed, Mapping):
                try:
                    is_stale = (now_dt.timestamp() - lease_path.stat().st_mtime) > ttl_sec
                except OSError:
                    is_stale = True
            else:
                st_dt = _parse_timestamp(parsed.get("started_at"))
                if st_dt is not None and (now_dt - st_dt).total_seconds() > ttl_sec:
                    is_stale = True
            if is_stale:
                try:
                    lease_path.unlink()
                except OSError:
                    return False
                continue
            return False
        except OSError:
            return False
    return False


def maybe_refresh_litellm_pricing_async(
    *,
    config_dir: str | Path,
    pricing: Mapping[str, Any],
    unpriced_models: Sequence[Mapping[str, Any]],
    profile: Mapping[str, Any],
    has_active_usage: bool,
    now_dt: datetime,
    fetcher: Callable[[str, float], Mapping[str, Any]] | None = None,
) -> bool:
    """Spawn at most one non-blocking background fetch for missing/stale model prices (R14).

    Uses a detached short-lived Python subprocess guarded by a cross-process lease file in
    production so the refresh survives short-lived `hub usage snapshot` CLI exit.
    Never makes real network calls under test mode unless an explicit `fetcher` is provided.
    """
    cfg_dir = Path(config_dir).expanduser().resolve()
    targets, stale_refresh = _litellm_refresh_plan(
        cfg_dir,
        pricing,
        unpriced_models,
        profile,
        has_active_usage=has_active_usage,
        now_dt=now_dt,
    )
    if not targets and not stale_refresh:
        return False
    if fetcher is None and _is_test_mode_active():
        return False

    if fetcher is not None:
        cfg_key = _norm_guard_path(cfg_dir, resolve_real=False)
        with _LITELLM_REFRESH_LOCK:
            if cfg_key in _LITELLM_REFRESH_IN_FLIGHT:
                return False
            _LITELLM_REFRESH_IN_FLIGHT.add(cfg_key)

        def _worker() -> None:
            try:
                fetch_and_merge_litellm_pricing(
                    cfg_dir,
                    targets,
                    fetcher=fetcher,
                    now=now_dt,
                )
            except Exception:
                pass
            finally:
                with _LITELLM_REFRESH_LOCK:
                    _LITELLM_REFRESH_IN_FLIGHT.discard(cfg_key)

        t = threading.Thread(target=_worker, daemon=True)
        t.start()
        return True

    return _spawn_catalogue_refresh(cfg_dir, targets, now_dt)


def _plan_failed_task_litellm_refresh(
    cfg_dir: Path,
    profile: Mapping[str, Any],
    cli: str,
    model: Any,
    *,
    now_dt: datetime,
) -> tuple[list[tuple[str, str]], bool]:
    """Gate failed-task LiteLLM download on the documented conditions:
    pricing.autoFetchLiteLLM AND (task's model has no local price OR local table > 30 days old).
    """
    pricing_cfg = profile.get("pricing") if isinstance(profile.get("pricing"), Mapping) else {}
    if pricing_cfg.get("autoFetchLiteLLM", True) is False:
        return [], False
    try:
        pricing = load_pricing(config_dir=cfg_dir)
    except Exception:
        # Malformed user pricing.json must not break background catalogue refresh;
        # evaluate against defaults + litellm cache without modifying pricing.json.
        pricing = default_pricing()
        litellm_cache = _read_litellm_pricing_cache(cfg_dir)
        if isinstance(litellm_cache, Mapping):
            lc_provs = litellm_cache.get("providers")
            if isinstance(lc_provs, Mapping):
                for p in VALID_PRICING_PROVIDERS:
                    p_rates = lc_provs.get(p)
                    if isinstance(p_rates, Mapping):
                        pricing.setdefault("providers", {}).setdefault(p, {})
                        for mk, mv in p_rates.items():
                            if mk not in pricing["providers"][p]:
                                pricing["providers"][p][mk] = mv
    clean_model = model.strip() if isinstance(model, str) else ""
    unpriced_models: list[dict[str, Any]] = []
    if clean_model and clean_model != "unknown":
        rates, _, _ = lookup_model_price(pricing, cli, clean_model)
        if rates is None:
            unpriced_models.append({"provider": cli, "model": clean_model, "tokens": 1})
    return _litellm_refresh_plan(
        cfg_dir,
        pricing,
        unpriced_models,
        profile,
        has_active_usage=True,
        now_dt=now_dt,
    )


def refresh_failed_cli_task(
    task: Mapping[str, Any],
    config_dir: str | Path | None,
    *,
    now: datetime | str | int | float | None = None,
) -> bool:
    """Schedule metadata only, even when model selection failed before token one."""
    cli = task.get("cli")
    if cli not in VALID_PRICING_PROVIDERS or task.get("status") != "failed" or _is_test_mode_active():
        return False
    from .config import load_config_bundle

    bundle = load_config_bundle(config_dir=config_dir)
    profile = bundle["profile"]
    privacy = profile["privacy"]
    cfg_path = Path(bundle["config_dir"])
    now_dt = _resolve_now_dt(now)
    wants_native = (
        (cli == "agy" and bool(privacy.get("autoAgyUsageProbes")))
        or (cli == "codex" and bool(privacy.get("readAccountUsageFiles")))
    )
    litellm_targets, litellm_stale = _plan_failed_task_litellm_refresh(
        cfg_path, profile, cli, task.get("model"), now_dt=now_dt
    )
    if not (wants_native or litellm_targets or litellm_stale):
        return False
    request = {"cli": cli, "model": task.get("model"), "home": task.get("cli_home")}
    return _spawn_catalogue_refresh(cfg_path, [], now_dt, failure=request)


def _spawn_catalogue_refresh(
    cfg_dir: Path, targets: Sequence[tuple[str, str]], now_dt: datetime, *,
    failure: Mapping[str, Any] | None = None,
) -> bool:
    import subprocess

    lock = f".{failure['cli']}_models_refresh.lock" if failure else ".litellm_pricing_refresh.lock"
    lease_path = cfg_dir / lock
    if not _acquire_pricing_refresh_lease(lease_path, now_dt):
        return False

    core_parent = str(Path(__file__).resolve().parent.parent)
    worker_code = (
        "import sys; "
        "sys.path.insert(0, sys.argv[1]); "
        "from lordofagent.usage import _catalogue_worker; "
        "_catalogue_worker(*sys.argv[2:])"
    )
    creationflags = 0
    if os.name == "nt":
        creationflags = (
            getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
            | getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        )
    try:
        subprocess.Popen(
            [
                sys.executable,
                "-S",
                "-c",
                worker_code,
                core_parent,
                str(cfg_dir),
                json.dumps({"targets": targets, "failure": failure}),
                str(lease_path),
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=True,
            creationflags=creationflags,
            start_new_session=(os.name != "nt"),
        )
        return True
    except OSError:
        try:
            if lease_path.exists():
                lease_path.unlink()
        except OSError:
            pass
        return False


def _catalogue_worker(config_dir: str, payload: str, lease: str) -> None:
    try:
        data = json.loads(payload)
        if data["failure"] is None:
            fetch_and_merge_litellm_pricing(config_dir, data["targets"])
        else:
            from .config import load_config_bundle

            profile = load_config_bundle(config_dir=config_dir)["profile"]
            _refresh_cli_catalogue(Path(config_dir), profile, data["failure"])
    finally:
        Path(lease).unlink(missing_ok=True)


AGY_MODELS_CACHE = "agy_models_cache.json"
_AGY_MODEL_ID = re.compile(r"(?<![\w./-])(?:gemini|gpt|claude)-[a-z0-9]+(?:[.-][a-z0-9]+)+(?![\w./-])")
_AGY_VERSIONED = re.compile(r"gemini-(\d{1,4})(?:\.(\d{1,4}))?-([a-z0-9-]+)-(low|medium|high|xhigh|max)")


def _catalogue_home_key(home: str | Path) -> str:
    return hashlib.sha256(os.path.normcase(os.path.abspath(home)).encode("utf-8")).hexdigest()


def _fetch_agy_models(profile: Mapping[str, Any], home: str | None) -> tuple[str, list[str]]:
    from .execution import assert_not_claude_executable, resolve_agy_executable, set_env_ci

    exe = resolve_agy_executable(profile)
    if not exe:
        raise ValueError("missing agy")
    assert_not_claude_executable(exe)
    env = build_agy_usage_env(profile)
    if home:
        if not Path(home).is_absolute() or not Path(home).is_dir():
            raise ValueError("missing worker home")
        for name in ("HOME", "USERPROFILE", "AGY_HOME"):
            set_env_ci(env, name, home)
    rc, stdout, stderr = _default_agy_runner([exe, "models"], env, 60.0)
    if rc or re.search(r"(?i)\b(error|failed|timeout|timed out|invalid model selection)\b",
                       stdout + "\n" + stderr):
        raise ValueError("model lookup failed")
    text = re.sub(r"\x1b\[[0-9;]*m", "", stdout)
    models = sorted(set(_AGY_MODEL_ID.findall(text)))
    if not models:
        raise ValueError("empty or unsupported model list")
    return _catalogue_home_key(home or env["USERPROFILE"]), models


def _public_model_ids(cli: str, catalogue: Mapping[str, Any]) -> list[str]:
    """Price discovery only. Public API prices do not confer account access."""
    pattern = r"claude-[a-z0-9.-]+" if cli == "claude" else r"(?:gpt-[a-z0-9.-]+|o[1-9][a-z0-9.-]*)"
    prefix = "anthropic/" if cli == "claude" else "openai/"
    return sorted({name.removeprefix(prefix) for name, rate in catalogue.items()
                   if isinstance(name, str) and re.fullmatch(pattern, name.removeprefix(prefix))
                   and isinstance(rate, Mapping) and _litellm_rate_from_record(rate) is not None})


def _refresh_cli_catalogue(
    cfg: Path,
    profile: Mapping[str, Any],
    request: Mapping[str, Any],
    *,
    now: datetime | str | int | float | None = None,
) -> None:
    """Never run Claude or Codex. Preserve trusted native IDs across public price outages."""
    cli = request["cli"]
    privacy = profile["privacy"]
    cache = cfg / f"{cli}_models_cache.json"
    now_dt = _resolve_now_dt(now)
    models: list[str] = []
    try:
        if cli == "agy" and privacy.get("autoAgyUsageProbes"):
            key, models = _fetch_agy_models(profile, request.get("home"))
            source = "agy models"
        elif cli == "codex" and privacy.get("readAccountUsageFiles"):
            home, _, _ = _resolve_codex_home_and_sessions_dir(
                profile=profile, codex_home=request.get("home"))
            _, native, _ = _read_json_dict_optional(Path(home) / "models_cache.json")
            key, source = _catalogue_home_key(home), "codex models_cache.json"
            models = sorted({item["slug"] for item in (native or {}).get("models", [])
                             if isinstance(item, Mapping) and item.get("visibility", "list") == "list"
                             and isinstance(item.get("slug"), str)
                             and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", item["slug"])})
        if models:
            _atomic_write_json_fast(cache, {
                "schemaVersion": 1, "source": source, "home_key": key,
                "fetched_at": _to_utc_iso(now_dt), "models": models,
            })
    except Exception:
        # Failed discovery must not discard working IDs or suppress independent price refresh.
        pass
    litellm_targets, litellm_stale = _plan_failed_task_litellm_refresh(
        cfg, profile, cli, request.get("model"), now_dt=now_dt
    )
    if not litellm_targets and not litellm_stale:
        return
    lease = cfg / ".litellm_pricing_refresh.lock"
    if not _acquire_pricing_refresh_lease(lease, now_dt):
        return
    try:
        targets = [(cli, m) for m in [request.get("model"), *models] if m]
        fetch_and_merge_litellm_pricing(cfg, targets, now=now_dt)
    finally:
        lease.unlink(missing_ok=True)


def resolve_agy_default_model(config_dir: str | Path, home: str | Path, model: str) -> str:
    """Only a single newer version of the same family and effort can replace a missing default."""
    match = _AGY_VERSIONED.fullmatch(model)
    if not match or not home:
        return model
    _, cache, _ = _read_json_dict_optional(Path(config_dir) / AGY_MODELS_CACHE)
    if not cache or cache.get("schemaVersion") != 1 or cache.get("home_key") != _catalogue_home_key(home):
        return model
    models = cache.get("models")
    if not isinstance(models, list) or model in models:
        return model
    version = (int(match[1]), int(match[2] or 0))
    options = set()
    for item in models:
        other = _AGY_VERSIONED.fullmatch(item) if isinstance(item, str) else None
        if (other and other[3] == match[3] and other[4] == match[4]
                and (int(other[1]), int(other[2] or 0)) > version):
            options.add(item)
    return options.pop() if len(options) == 1 else model


def calculate_token_cost(
    tokens: Mapping[str, int],
    rates: Mapping[str, float] | None,
) -> float | None:
    """Compute USD cost from token counts and per-1M-token rates, or None if unpriced."""
    if rates is None:
        return None
    in_tok = _nonneg_int(tokens.get("input"))
    cached_tok = _nonneg_int(tokens.get("cached_input"))
    write_tok = _nonneg_int(tokens.get("cache_write"))
    out_tok = _nonneg_int(tokens.get("output"))

    in_rate = _finite_nonneg_float(rates.get("input"))
    cached_rate = _finite_nonneg_float(rates.get("cached_input"))
    write_rate = _finite_nonneg_float(rates.get("cache_write"))
    out_rate = _finite_nonneg_float(rates.get("output"))
    if None in (in_rate, cached_rate, write_rate, out_rate):
        return None

    cost = (
        in_tok * in_rate
        + cached_tok * cached_rate
        + write_tok * write_rate
        + out_tok * out_rate
    ) / 1_000_000.0
    return round(cost, 8)


def _require_human_for_usage_write(
    *,
    action: str,
    target: str,
    content_digest: str,
    operation_digest: str | None = None,
    env: Mapping[str, str] | None = None,
    state: dict[str, Any] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], list[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
    requested_by: str | None = None,
) -> dict[str, Any]:
    from .policy import PolicyMutationForbiddenError, resolve_caller

    ident = resolve_caller(
        action=action,
        target=target,
        content_digest=content_digest,
        operation_digest=operation_digest,
        env=env,
        state=state,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        requested_by=requested_by,
    )
    if ident.caller != "human":
        raise PolicyMutationForbiddenError(
            f"Only human callers may perform {action} (resolved caller={ident.caller!r}, source={ident.source!r})",
            details={"caller_identity": ident.to_dict()},
        )
    return ident.to_dict()


def save_pricing(
    pricing_data: Mapping[str, Any],
    *,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    state: dict[str, Any] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], list[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[[str, str, str, str, str], dict[str, Any] | None] | None = None,
    requested_by: str | None = None,
    _verified_caller: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Validate and atomically save user pricing.json after verifying human caller."""
    from .policy import compute_content_digest

    validated = validate_pricing_data(pricing_data)
    if not validated.get("updatedAt"):
        validated["updatedAt"] = _to_utc_iso(_utc_now_dt())
    if validated.get("source") is None:
        validated["source"] = "user"

    if _verified_caller is None:
        digest = compute_content_digest(
            json.dumps(validated, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
        )
        caller_ident = _require_human_for_usage_write(
            action="pricing_save",
            target="pricing",
            content_digest=digest,
            env=env,
            state=state,
            proc_map=proc_map,
            get_ancestors=get_ancestors,
            cmdline_fn=cmdline_fn,
            ui_verify_fn=ui_verify_fn,
            requested_by=requested_by,
        )
    else:
        caller_ident = dict(_verified_caller)

    cfg_dir, _ = _resolve_config_dir_fast(config_dir)
    user_path = cfg_dir / PRICING_FILENAME
    _atomic_write_json_fast(user_path, validated)
    merged = load_pricing(config_dir=cfg_dir)
    return {
        "ok": True,
        "saved": True,
        "pricing_path": str(user_path),
        "caller_identity": caller_ident,
        "pricing": merged,
    }


def set_model_pricing(
    *,
    provider: str,
    model: str,
    input: float | None = None,  # noqa: A002 - matches CLI/schema field name
    cached_input: float | None = None,
    cache_write: float | None = None,
    output: float | None = None,
    source: str | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    state: dict[str, Any] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], list[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[[str, str, str, str, str], dict[str, Any] | None] | None = None,
    requested_by: str | None = None,
) -> dict[str, Any]:
    """Validate, authorize, and persist one model's price entry in <config_dir>/pricing.json."""
    from .config import ConfigError
    from .policy import compute_content_digest

    prov = str(provider or "").strip().lower()
    if prov not in VALID_PRICING_PROVIDERS:
        raise ConfigError(
            f"Unsupported pricing provider {provider!r}; expected one of {VALID_PRICING_PROVIDERS}"
        )
    clean_model = str(model or "").strip()
    if not clean_model:
        raise ConfigError("model must be a non-empty string")

    cfg_dir, _ = _resolve_config_dir_fast(config_dir)
    user_path = cfg_dir / PRICING_FILENAME
    existing_user: dict[str, Any]
    if user_path.exists():
        try:
            raw_user = json.loads(user_path.read_text(encoding="utf-8-sig"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ConfigError(f"Failed to parse {user_path}: {exc}") from exc
        existing_user = validate_pricing_data(raw_user)
    else:
        existing_user = {
            "schemaVersion": PRICING_SCHEMA_VERSION,
            "source": source or "user",
            "updatedAt": None,
            "providers": {p: {} for p in VALID_PRICING_PROVIDERS},
        }

    merged_now = load_pricing(config_dir=cfg_dir)
    existing_rates = (
        existing_user["providers"][prov].get(clean_model)
        or merged_now["providers"][prov].get(clean_model)
        or {}
    )

    candidate_fields = {
        "input": input if input is not None else existing_rates.get("input"),
        "cached_input": cached_input if cached_input is not None else existing_rates.get("cached_input"),
        "cache_write": cache_write if cache_write is not None else existing_rates.get("cache_write"),
        "output": output if output is not None else existing_rates.get("output"),
    }
    validated_entry: dict[str, float] = {}
    for fname in PRICE_FIELDS:
        val = candidate_fields[fname]
        if val is None:
            raise ConfigError(
                f"Missing required price field {fname!r} for ({prov}, {clean_model}); pass 0 explicitly if zero-cost"
            )
        num = _finite_nonneg_float(val)
        if num is None:
            raise ConfigError(
                f"Invalid price for {prov}.{clean_model}.{fname}: must be non-negative finite number, got {val!r}"
            )
        validated_entry[fname] = float(num)

    digest = compute_content_digest(
        [
            prov,
            clean_model,
            str(validated_entry["input"]),
            str(validated_entry["cached_input"]),
            str(validated_entry["cache_write"]),
            str(validated_entry["output"]),
        ]
    )
    caller_ident = _require_human_for_usage_write(
        action="pricing_set",
        target=f"{prov}:{clean_model}",
        content_digest=digest,
        env=env,
        state=state,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
        requested_by=requested_by,
    )

    existing_user["providers"][prov][clean_model] = validated_entry
    existing_user["updatedAt"] = _to_utc_iso(_utc_now_dt())
    if source is not None:
        existing_user["source"] = source
    elif not existing_user.get("source"):
        existing_user["source"] = "user"

    saved = save_pricing(
        existing_user,
        config_dir=cfg_dir,
        _verified_caller=caller_ident,
    )
    return {
        **saved,
        "provider": prov,
        "model": clean_model,
        "rates": validated_entry,
    }


# ---------------------------------------------------------------------------
# 2. Transcript Token Parsers (Codex, Claude, agy)
# ---------------------------------------------------------------------------


def _empty_token_bucket() -> dict[str, int]:
    return {
        "input": 0,
        "cached_input": 0,
        "cache_write": 0,
        "output": 0,
        "total": 0,
    }


def _add_tokens(dst: dict[str, int], src: Mapping[str, int]) -> None:
    dst["input"] += _nonneg_int(src.get("input"))
    dst["cached_input"] += _nonneg_int(src.get("cached_input"))
    dst["cache_write"] += _nonneg_int(src.get("cache_write"))
    dst["output"] += _nonneg_int(src.get("output"))
    dst["total"] = dst["input"] + dst["cached_input"] + dst["cache_write"] + dst["output"]


def _iter_jsonl_dicts(path: Path) -> list[tuple[int, dict[str, Any]]]:
    records: list[tuple[int, dict[str, Any]]] = []
    if not path.is_file():
        return records
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            for line_no, raw_line in enumerate(fh, start=1):
                stripped = raw_line.strip()
                if not stripped:
                    continue
                try:
                    obj = json.loads(stripped)
                except json.JSONDecodeError:
                    continue
                if isinstance(obj, dict):
                    records.append((line_no, obj))
    except OSError:
        return []
    return records


def _in_time_window(
    ts: datetime | None,
    *,
    start_dt: datetime | None,
    end_dt: datetime | None,
    left_exclusive: bool,
) -> bool:
    if start_dt is None and end_dt is None:
        return True
    if ts is None:
        return False
    if start_dt is not None:
        if left_exclusive:
            if ts <= start_dt:
                return False
        elif ts < start_dt:
            return False
    if end_dt is not None and ts > end_dt:
        return False
    return True


def _codex_raw_usage_tuple(block: Any) -> tuple[int, int, int, int, int] | None:
    if not isinstance(block, Mapping):
        return None
    raw_in = _nonneg_int(block.get("input_tokens"))
    cached = _nonneg_int(block.get("cached_input_tokens"))
    write = _nonneg_int(block.get("cache_write_input_tokens"))
    out = _nonneg_int(block.get("output_tokens"))
    total = _nonneg_int(block.get("total_tokens"))
    return (raw_in, cached, write, out, total)


def _codex_split_uncached(
    raw_in: int,
    cached: int,
    write: int,
    out: int,
    total: int,
) -> dict[str, int]:
    """Convert raw Codex counters into non-overlapping {input, cached_input, cache_write, output, total}.

    In Codex rollouts (`codex_rollout_real.jsonl`), `input_tokens` includes `cached_input_tokens`
    (`total_tokens == input_tokens + cache_write_input_tokens + output_tokens`), so we subtract
    `cached_input_tokens` clamped to >= 0 unless `total_tokens` explicitly proves `input_tokens`
    already excluded cached tokens.
    """
    if (
        cached > 0
        and total > 0
        and (raw_in + cached + write + out) == total
        and (raw_in + write + out) != total
    ):
        uncached_in = raw_in
    else:
        uncached_in = max(0, raw_in - cached)
    return {
        "input": uncached_in,
        "cached_input": cached,
        "cache_write": write,
        "output": out,
        "total": uncached_in + cached + write + out,
    }


def _extract_codex_model_from_record(rec: Mapping[str, Any]) -> str | None:
    rtype = rec.get("type")
    payload = rec.get("payload")
    if not isinstance(payload, Mapping):
        return None
    if rtype == "turn_context":
        m = payload.get("model")
        if isinstance(m, str) and m.strip():
            return m.strip()
    elif rtype == "session_meta":
        prov = payload.get("provenance")
        if isinstance(prov, Mapping):
            m = prov.get("model")
            if isinstance(m, str) and m.strip():
                return m.strip()
    elif rtype == "token_usage_record":
        m = payload.get("model")
        if isinstance(m, str) and m.strip():
            return m.strip()
    elif rtype == "world_state":
        st = payload.get("state")
        if isinstance(st, Mapping):
            mo = st.get("model")
            if isinstance(mo, Mapping) and isinstance(mo.get("model"), str) and mo["model"].strip():
                return mo["model"].strip()
    return None


def parse_codex_rollout_tokens(
    path: str | Path,
    *,
    started_at: datetime | str | int | float | None = None,
    ended_at: datetime | str | int | float | None = None,
    left_exclusive: bool = False,
    fallback_model: str | None = None,
) -> dict[str, Any]:
    """Extract per-model and total token usage from a Codex rollout JSONL within a window."""
    p = Path(path)
    records = _iter_jsonl_dicts(p)
    start_dt = _parse_timestamp(started_at)
    end_dt = _parse_timestamp(ended_at)

    total_bucket = _empty_token_bucket()
    by_model: dict[str, dict[str, int]] = {}
    active_model = fallback_model.strip() if isinstance(fallback_model, str) and fallback_model.strip() else None

    token_count_events: list[tuple[datetime | None, str | None, tuple[int, int, int, int, int] | None, tuple[int, int, int, int, int] | None]] = []
    usage_record_events: list[tuple[datetime | None, str | None, tuple[int, int, int, int, int] | None]] = []

    for _, rec in records:
        rec_model = _extract_codex_model_from_record(rec)
        if rec_model:
            active_model = rec_model
        rtype = rec.get("type")
        payload = rec.get("payload")
        if not isinstance(payload, Mapping):
            continue
        ts = _parse_timestamp(rec.get("timestamp"))
        if rtype == "event_msg" and payload.get("type") == "token_count":
            info = payload.get("info")
            if isinstance(info, Mapping):
                tot_tup = _codex_raw_usage_tuple(info.get("total_token_usage"))
                last_tup = _codex_raw_usage_tuple(info.get("last_token_usage"))
                if tot_tup is not None or last_tup is not None:
                    token_count_events.append((ts, active_model, tot_tup, last_tup))
        elif rtype == "token_usage_record":
            u_tup = _codex_raw_usage_tuple(payload.get("usage"))
            if u_tup is not None:
                usage_record_events.append((ts, active_model, u_tup))

    if token_count_events:
        prev_tot: tuple[int, int, int, int, int] | None = None
        for ts, evt_model, tot_tup, last_tup in token_count_events:
            if end_dt is not None and ts is not None and ts > end_dt:
                break

            step_split: dict[str, int] | None = None
            if tot_tup is not None:
                if prev_tot is None:
                    # A forked transcript opens with the parent's total; the step is last_token_usage
                    step_split = _codex_split_uncached(*(last_tup if last_tup is not None else tot_tup))
                else:
                    deltas = tuple(tot_tup[i] - prev_tot[i] for i in range(5))
                    if deltas[0] >= 0 and deltas[1] >= 0 and deltas[2] >= 0 and deltas[3] >= 0:
                        step_split = _codex_split_uncached(*deltas)
                    elif last_tup is not None:
                        step_split = _codex_split_uncached(*last_tup)
                prev_tot = tot_tup
            elif last_tup is not None:
                step_split = _codex_split_uncached(*last_tup)

            if step_split is None:
                continue

            if _in_time_window(
                ts, start_dt=start_dt, end_dt=end_dt, left_exclusive=left_exclusive
            ):
                _add_tokens(total_bucket, step_split)
                if step_split["total"] > 0:
                    mkey = evt_model or "unknown"
                    mbucket = by_model.setdefault(mkey, _empty_token_bucket())
                    _add_tokens(mbucket, step_split)
    elif usage_record_events:
        for ts, evt_model, u_tup in usage_record_events:
            if u_tup is None:
                continue
            if not _in_time_window(
                ts, start_dt=start_dt, end_dt=end_dt, left_exclusive=left_exclusive
            ):
                continue
            step_split = _codex_split_uncached(*u_tup)
            _add_tokens(total_bucket, step_split)
            if step_split["total"] > 0:
                mkey = evt_model or "unknown"
                mbucket = by_model.setdefault(mkey, _empty_token_bucket())
                _add_tokens(mbucket, step_split)

    return {
        "cli": "codex",
        "transcript_path": str(p),
        "exists": p.is_file(),
        "tokens": total_bucket,
        "by_model": by_model,
    }


def parse_claude_transcript_tokens(
    path: str | Path,
    *,
    started_at: datetime | str | int | float | None = None,
    ended_at: datetime | str | int | float | None = None,
    left_exclusive: bool = False,
    fallback_model: str | None = None,
) -> dict[str, Any]:
    """Stream-extract assistant message.usage tokens from Claude JSONL, deduped by (message.id, requestId)."""
    p = Path(path)
    exists = p.is_file()
    start_dt = _parse_timestamp(started_at)
    end_dt = _parse_timestamp(ended_at)
    fb_model = fallback_model.strip() if isinstance(fallback_model, str) and fallback_model.strip() else None

    dedup: dict[str, dict[str, Any]] = {}
    msg_order: list[str] = []
    mid_to_latest_key: dict[str, str] = {}

    if exists:
        try:
            with open(p, "r", encoding="utf-8", errors="replace") as fh:
                for line_no, raw_line in enumerate(fh, start=1):
                    stripped = raw_line.strip()
                    if not stripped or ('"assistant"' not in stripped and '"usage"' not in stripped):
                        continue
                    try:
                        rec = json.loads(stripped)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(rec, Mapping):
                        continue
                    msg = rec.get("message")
                    is_assistant = rec.get("type") == "assistant" or (
                        isinstance(msg, Mapping) and msg.get("role") == "assistant"
                    )
                    if not is_assistant or not isinstance(msg, Mapping):
                        continue
                    ts = _parse_timestamp(rec.get("timestamp"))
                    if not _in_time_window(
                        ts, start_dt=start_dt, end_dt=end_dt, left_exclusive=left_exclusive
                    ):
                        continue

                    usage = msg.get("usage")
                    if not isinstance(usage, Mapping):
                        usage = {}

                    raw_mid = msg.get("id")
                    mid = (
                        str(raw_mid).strip()
                        if isinstance(raw_mid, str) and raw_mid.strip()
                        else None
                    )
                    raw_rid = (
                        rec.get("requestId")
                        or rec.get("request_id")
                        or msg.get("requestId")
                        or msg.get("request_id")
                    )
                    rid = (
                        str(raw_rid).strip()
                        if isinstance(raw_rid, str) and raw_rid.strip()
                        else None
                    )

                    if mid and rid:
                        dedup_key = f"mr:{mid}:{rid}"
                        # Upgrade an earlier id-only streaming chunk if present
                        bare_key = f"m:{mid}"
                        if bare_key in dedup and dedup_key not in dedup:
                            dedup[dedup_key] = dedup.pop(bare_key)
                            idx_b = msg_order.index(bare_key)
                            msg_order[idx_b] = dedup_key
                        mid_to_latest_key[mid] = dedup_key
                    elif mid:
                        dedup_key = mid_to_latest_key.get(mid) or f"m:{mid}"
                        mid_to_latest_key.setdefault(mid, dedup_key)
                    elif rid:
                        dedup_key = f"r:{rid}"
                    else:
                        dedup_key = f"_line_{line_no}"

                    raw_model = msg.get("model") or rec.get("requestedModel") or fb_model
                    model_name = (
                        str(raw_model).strip()
                        if isinstance(raw_model, str) and raw_model.strip()
                        else None
                    )

                    in_tok = _nonneg_int(usage.get("input_tokens"))
                    cached_tok = _nonneg_int(usage.get("cache_read_input_tokens"))
                    write_tok = _nonneg_int(usage.get("cache_creation_input_tokens"))
                    out_tok = _nonneg_int(usage.get("output_tokens"))

                    entry = dedup.get(dedup_key)
                    if entry is None:
                        entry = {
                            "model": model_name,
                            "input": in_tok,
                            "cached_input": cached_tok,
                            "cache_write": write_tok,
                            "output": out_tok,
                        }
                        dedup[dedup_key] = entry
                        msg_order.append(dedup_key)
                    else:
                        if model_name and model_name != "<synthetic>":
                            entry["model"] = model_name
                        elif entry["model"] is None and model_name:
                            entry["model"] = model_name
                        entry["input"] = max(entry["input"], in_tok)
                        entry["cached_input"] = max(entry["cached_input"], cached_tok)
                        entry["cache_write"] = max(entry["cache_write"], write_tok)
                        entry["output"] = max(entry["output"], out_tok)
        except OSError:
            pass

    total_bucket = _empty_token_bucket()
    by_model: dict[str, dict[str, int]] = {}
    for dedup_key in msg_order:
        entry = dedup[dedup_key]
        m_total = (
            entry["input"]
            + entry["cached_input"]
            + entry["cache_write"]
            + entry["output"]
        )
        if m_total <= 0:
            continue
        m_key = entry["model"] or fb_model or "unknown"
        if m_key == "<synthetic>":
            continue
        step = {
            "input": entry["input"],
            "cached_input": entry["cached_input"],
            "cache_write": entry["cache_write"],
            "output": entry["output"],
            "total": m_total,
        }
        _add_tokens(total_bucket, step)
        mbucket = by_model.setdefault(m_key, _empty_token_bucket())
        _add_tokens(mbucket, step)

    return {
        "cli": "claude",
        "transcript_path": str(p),
        "exists": exists,
        "tokens": total_bucket,
        "by_model": by_model,
    }


def _resolve_agy_transcript_path(path: Path) -> Path:
    if path.name == "transcript.jsonl":
        full_sib = path.parent / "transcript_full.jsonl"
        if full_sib.is_file():
            return full_sib
    return path


def _extract_agy_planner_step(
    rec: Mapping[str, Any],
    seen_steps: set[tuple[int, str]],
    *,
    fallback_model: str | None = None,
) -> tuple[datetime | None, str, dict[str, int]] | None:
    """Extract (timestamp, model_key, step_tokens) from one agy PLANNER_RESPONSE/MODEL record."""
    if rec.get("type") != "PLANNER_RESPONSE" and rec.get("source") != "MODEL":
        return None
    ts_raw = rec.get("created_at") if rec.get("created_at") is not None else rec.get("timestamp")
    ts = _parse_timestamp(ts_raw)

    step_idx = rec.get("step_index")
    if type(step_idx) is int:
        step_sig = (step_idx, str(ts_raw or ""))
        if step_sig in seen_steps:
            return None
        seen_steps.add(step_sig)

    raw_in = _nonneg_int(rec.get("input_tokens"))
    cached = _nonneg_int(
        rec.get("cache_read_tokens")
        if rec.get("cache_read_tokens") is not None
        else (
            rec.get("cached_input_tokens")
            if rec.get("cached_input_tokens") is not None
            else rec.get("cache_read_input_tokens")
        )
    )
    write = _nonneg_int(
        rec.get("cache_write_tokens")
        if rec.get("cache_write_tokens") is not None
        else rec.get("cache_creation_input_tokens")
    )
    out = _nonneg_int(rec.get("output_tokens"))
    # agy reports input_tokens without cache reads, and total_tokens leaves the cache out as well.
    uncached_in = raw_in

    step_total = uncached_in + cached + write + out
    if step_total <= 0:
        return None

    raw_model = rec.get("model") or fallback_model
    m_key = (
        str(raw_model).strip()
        if isinstance(raw_model, str) and raw_model.strip()
        else "unknown"
    )
    step = {
        "input": uncached_in,
        "cached_input": cached,
        "cache_write": write,
        "output": out,
        "total": step_total,
    }
    return ts, m_key, step


def parse_agy_transcript_tokens(
    path: str | Path,
    *,
    started_at: datetime | str | int | float | None = None,
    ended_at: datetime | str | int | float | None = None,
    left_exclusive: bool = False,
    fallback_model: str | None = None,
) -> dict[str, Any]:
    """Extract per-model and total token usage from an agy transcript JSONL within a window."""
    resolved = _resolve_agy_transcript_path(Path(path))
    records = _iter_jsonl_dicts(resolved)
    start_dt = _parse_timestamp(started_at)
    end_dt = _parse_timestamp(ended_at)
    fb_model = fallback_model.strip() if isinstance(fallback_model, str) and fallback_model.strip() else None

    total_bucket = _empty_token_bucket()
    by_model: dict[str, dict[str, int]] = {}
    seen_steps: set[tuple[int, str]] = set()

    for _, rec in records:
        if rec.get("type") != "PLANNER_RESPONSE" and rec.get("source") != "MODEL":
            continue
        ts_raw = rec.get("created_at") if rec.get("created_at") is not None else rec.get("timestamp")
        ts = _parse_timestamp(ts_raw)
        if not _in_time_window(
            ts, start_dt=start_dt, end_dt=end_dt, left_exclusive=left_exclusive
        ):
            continue
        extracted = _extract_agy_planner_step(rec, seen_steps, fallback_model=fb_model)
        if extracted is None:
            continue
        _, m_key, step = extracted
        _add_tokens(total_bucket, step)
        mbucket = by_model.setdefault(m_key, _empty_token_bucket())
        _add_tokens(mbucket, step)

    return {
        "cli": "agy",
        "transcript_path": str(resolved),
        "exists": resolved.is_file(),
        "tokens": total_bucket,
        "by_model": by_model,
    }


def parse_transcript_tokens(
    cli: str,
    path: str | Path,
    *,
    started_at: datetime | str | int | float | None = None,
    ended_at: datetime | str | int | float | None = None,
    left_exclusive: bool = False,
    fallback_model: str | None = None,
) -> dict[str, Any]:
    """Dispatch transcript token parsing by CLI name ('codex', 'claude', or 'agy')."""
    clean_cli = str(cli or "").strip().lower()
    if clean_cli == "codex":
        return parse_codex_rollout_tokens(
            path,
            started_at=started_at,
            ended_at=ended_at,
            left_exclusive=left_exclusive,
            fallback_model=fallback_model,
        )
    if clean_cli == "claude":
        return parse_claude_transcript_tokens(
            path,
            started_at=started_at,
            ended_at=ended_at,
            left_exclusive=left_exclusive,
            fallback_model=fallback_model,
        )
    if clean_cli == "agy":
        return parse_agy_transcript_tokens(
            path,
            started_at=started_at,
            ended_at=ended_at,
            left_exclusive=left_exclusive,
            fallback_model=fallback_model,
        )
    raise ValueError(f"Unsupported CLI {cli!r} for token parsing")


# ---------------------------------------------------------------------------
# 3. Codex Plan Quota Scanner
# ---------------------------------------------------------------------------


def _normalize_resets_at(value: Any) -> tuple[Any, str | None]:
    if value is None or isinstance(value, bool):
        return None, None
    dt = _parse_timestamp(value)
    if dt is not None:
        return value, _to_utc_iso(dt)
    return value, None


def _normalize_codex_window(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, Mapping):
        return None
    used = _clamp_pct(raw.get("used_percent") if raw.get("used_percent") is not None else raw.get("used_percentage"))
    wmin_raw = raw.get("window_minutes")
    wmin = int(wmin_raw) if isinstance(wmin_raw, int) and not isinstance(wmin_raw, bool) else None
    resets_raw, resets_iso = _normalize_resets_at(raw.get("resets_at"))
    if used is None and wmin is None and resets_raw is None:
        return None
    return {
        "used_percent": used,
        "window_minutes": wmin,
        "resets_at": resets_raw,
        "resets_at_iso": resets_iso,
    }


def _normalize_codex_credits(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, Mapping):
        return None
    bal_raw = raw.get("balance")
    balance: float | None = None
    if isinstance(bal_raw, (int, float)) and not isinstance(bal_raw, bool) and math.isfinite(float(bal_raw)):
        balance = float(bal_raw)
    elif isinstance(bal_raw, str) and bal_raw.strip():
        try:
            cand = float(bal_raw.strip())
            if math.isfinite(cand):
                balance = cand
        except ValueError:
            balance = None
    return {
        "balance": balance,
        "has_credits": raw.get("has_credits") if isinstance(raw.get("has_credits"), bool) else None,
        "unlimited": raw.get("unlimited") if isinstance(raw.get("unlimited"), bool) else None,
    }


def _resolve_codex_home_and_sessions_dir(
    *,
    profile: Mapping[str, Any] | None = None,
    config_dir: str | Path | None = None,
    codex_home: str | Path | None = None,
    codex_sessions_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> tuple[str, Path, dict[str, Any] | None]:
    from .accounts import resolve_cli_account

    eff_profile = profile
    if eff_profile is None:
        try:
            from .config import load_config_bundle

            eff_profile = load_config_bundle(config_dir=config_dir)["profile"]
        except Exception:
            eff_profile = {}
    if codex_sessions_dir is not None and str(codex_sessions_dir).strip():
        sdir = Path(os.path.abspath(os.path.expanduser(str(codex_sessions_dir).strip())))
        eff_home = (
            os.path.abspath(os.path.expanduser(str(codex_home)))
            if codex_home is not None and str(codex_home).strip()
            else str(sdir.parent)
        )
        acct = resolve_cli_account(
            "codex",
            profile=eff_profile,
            env=env,
            explicit_home=eff_home,
        )
        return str(acct["home"]), sdir, acct

    acct = resolve_cli_account(
        "codex",
        profile=eff_profile,
        env=env,
        explicit_home=codex_home,
    )
    home_str = str(acct["home"])
    return home_str, Path(home_str) / "sessions", acct


def _resolve_codex_sessions_dir(
    *,
    profile: Mapping[str, Any] | None = None,
    config_dir: str | Path | None = None,
    codex_home: str | Path | None = None,
    codex_sessions_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> Path:
    _, sdir, _ = _resolve_codex_home_and_sessions_dir(
        profile=profile,
        config_dir=config_dir,
        codex_home=codex_home,
        codex_sessions_dir=codex_sessions_dir,
        env=env,
    )
    return sdir


def _iter_codex_rollout_files_newest_first(sessions_dir: Path) -> list[tuple[int, Path]]:
    """Collect Codex .jsonl rollout files via os.scandir stat metadata, sorted newest-first."""
    if not sessions_dir.is_dir():
        return []
    candidates: list[tuple[int, Path]] = []
    stack: list[Path] = [sessions_dir]
    while stack:
        cur_dir = stack.pop()
        try:
            with os.scandir(cur_dir) as it:
                for entry in it:
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(Path(entry.path))
                        elif entry.is_file(follow_symlinks=False) and entry.name.lower().endswith(".jsonl"):
                            st = entry.stat(follow_symlinks=False)
                            candidates.append((int(st.st_mtime_ns), Path(entry.path)))
                    except OSError:
                        continue
        except OSError:
            continue
    candidates.sort(key=lambda item: (item[0], str(item[1])), reverse=True)
    return candidates


def _iter_jsonl_lines_reverse(
    path: Path,
    *,
    chunk_size: int = DEFAULT_TAIL_CHUNK_BYTES,
    max_bytes: int | None = None,
) -> Iterable[bytes]:
    """Yield non-empty JSONL lines from EOF backwards in bounded binary chunks."""
    if not path.is_file():
        return
    eff_chunk = max(4096, int(chunk_size))
    with open(path, "rb") as fh:
        fh.seek(0, os.SEEK_END)
        file_size = fh.tell()
        if file_size <= 0:
            return
        min_pos = max(0, file_size - int(max_bytes)) if max_bytes is not None else 0
        pos = file_size
        trailing = b""
        while pos > min_pos:
            read_start = max(min_pos, pos - eff_chunk)
            to_read = pos - read_start
            fh.seek(read_start, os.SEEK_SET)
            chunk = fh.read(to_read)
            pos = read_start
            buf = chunk + trailing
            if pos > 0:
                nl = buf.find(b"\n")
                if nl == -1:
                    if len(buf) > 16 * 1024 * 1024:
                        trailing = b""
                    else:
                        trailing = buf
                    continue
                trailing = buf[:nl]
                region = buf[nl + 1 :]
            else:
                region = buf
                trailing = b""
            for raw_line in reversed(region.splitlines()):
                stripped = raw_line.strip()
                if stripped:
                    yield stripped


def _parse_codex_rate_limits_payload(
    rate_limits: Mapping[str, Any],
    *,
    ts_dt: datetime,
    source_file: str | None = None,
    account_key: str = "default",
    info: Mapping[str, Any] | None = None,
) -> dict[str, Any] | None:
    primary = _normalize_codex_window(rate_limits.get("primary"))
    secondary = _normalize_codex_window(rate_limits.get("secondary"))
    credits = _normalize_codex_credits(rate_limits.get("credits"))
    plan_type = (
        str(rate_limits.get("plan_type")).strip()
        if isinstance(rate_limits.get("plan_type"), str) and rate_limits["plan_type"].strip()
        else None
    )
    limit_id = (
        str(rate_limits.get("limit_id")).strip()
        if isinstance(rate_limits.get("limit_id"), str) and rate_limits["limit_id"].strip()
        else "codex"
    )
    limit_name = (
        str(rate_limits.get("limit_name")).strip()
        if isinstance(rate_limits.get("limit_name"), str) and rate_limits["limit_name"].strip()
        else None
    )
    if primary is None and secondary is None and credits is None and plan_type is None:
        return None

    five_hour: dict[str, Any] | None = None
    weekly: dict[str, Any] | None = None
    for win in (primary, secondary):
        if win is None:
            continue
        if win.get("window_minutes") == 300 and five_hour is None:
            five_hour = win
        elif win.get("window_minutes") == 10080 and weekly is None:
            weekly = win

    snap_iso = _to_utc_iso(ts_dt)
    info_map = info if isinstance(info, Mapping) else {}
    return {
        "ts_dt": ts_dt,
        "snapshot_at": snap_iso,
        "source_file": source_file,
        "account_key": account_key,
        "limit_id": limit_id,
        "limit_name": limit_name,
        "plan_type": plan_type,
        "primary": primary,
        "secondary": secondary,
        "five_hour": five_hour,
        "weekly": weekly,
        "credits": credits,
        "total_token_usage": copy.deepcopy(info_map.get("total_token_usage"))
        if isinstance(info_map.get("total_token_usage"), Mapping)
        else None,
        "last_token_usage": copy.deepcopy(info_map.get("last_token_usage"))
        if isinstance(info_map.get("last_token_usage"), Mapping)
        else None,
    }


def _scan_single_codex_rollout_tail_for_quota(
    rollout_path: Path,
    *,
    chunk_size: int = DEFAULT_TAIL_CHUNK_BYTES,
) -> dict[str, Any] | None:
    """Open one Codex rollout file, seek to EOF, and stop at the newest rate_limits event."""
    if not rollout_path.is_file():
        return None
    eff_chunk = max(4096, int(chunk_size))
    try:
        with open(rollout_path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            file_size = fh.tell()
            if file_size <= 0:
                return None
            pos = file_size
            trailing = b""
            while pos > 0:
                read_start = max(0, pos - eff_chunk)
                to_read = pos - read_start
                fh.seek(read_start, os.SEEK_SET)
                chunk = fh.read(to_read)
                pos = read_start
                buf = chunk + trailing
                if pos > 0:
                    nl = buf.find(b"\n")
                    if nl == -1:
                        trailing = b"" if len(buf) > 16 * 1024 * 1024 else buf
                        continue
                    trailing = buf[:nl]
                    region = buf[nl + 1 :]
                else:
                    region = buf
                    trailing = b""

                for raw_line in reversed(region.splitlines()):
                    stripped = raw_line.strip()
                    if not stripped or b"rate_limits" not in stripped:
                        continue
                    try:
                        rec = json.loads(stripped.decode("utf-8", errors="replace"))
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(rec, Mapping) or rec.get("type") != "event_msg":
                        continue
                    payload = rec.get("payload")
                    if not isinstance(payload, Mapping) or payload.get("type") != "token_count":
                        continue
                    rate_limits = payload.get("rate_limits")
                    if not isinstance(rate_limits, Mapping):
                        continue
                    ts_dt = _parse_timestamp(rec.get("timestamp"))
                    if ts_dt is None:
                        continue

                    account_key = "default"
                    try:
                        fh.seek(0, os.SEEK_SET)
                        head = fh.read(16384)
                        first_line = head.splitlines()[0].strip() if head else b""
                        if first_line and b"session_meta" in first_line:
                            meta = json.loads(first_line.decode("utf-8", errors="replace"))
                            if isinstance(meta, Mapping) and meta.get("type") == "session_meta":
                                pl = meta.get("payload")
                                if isinstance(pl, Mapping):
                                    acct = pl.get("creator_account_id") or pl.get("creator_user_id")
                                    if isinstance(acct, str) and acct.strip():
                                        account_key = acct.strip()
                    except (OSError, json.JSONDecodeError, IndexError):
                        pass

                    parsed = _parse_codex_rate_limits_payload(
                        rate_limits,
                        ts_dt=ts_dt,
                        source_file=str(rollout_path),
                        account_key=account_key,
                        info=payload.get("info") if isinstance(payload.get("info"), Mapping) else None,
                    )
                    if parsed is not None:
                        return parsed
    except OSError:
        return None
    return None


def _can_access_codex_quota_cache(
    *,
    state_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    codex_home: str | Path | None = None,
) -> Path | None:
    from .accounts import usage_home_hash

    fname = (
        f"codex_quota_{usage_home_hash('codex', codex_home)}.json"
        if codex_home is not None and str(codex_home).strip()
        else CODEX_QUOTA_CACHE_FILENAME
    )
    if state_dir is not None and str(state_dir).strip():
        return _usage_dir(state_dir) / fname
    em = os.environ if env is None else env
    env_sd = (em.get("LORDOFAGENT_STATE_DIR") or "").strip()
    if env_sd:
        return _usage_dir(env_sd) / fname
    if _is_test_mode_active():
        return None
    return _usage_dir(None) / fname


def _cache_entry_matches_home(
    parsed: Mapping[str, Any],
    *,
    cli: str,
    home_key: str,
    home_path: str | Path,
) -> bool:
    """Return True strictly when a cached usage payload is attributable to (cli, home_key) (F8 Finding 10)."""
    from .accounts import normalize_home_path

    rec_hkey = parsed.get("home_key")
    if isinstance(rec_hkey, str) and rec_hkey.strip():
        return rec_hkey.strip() == home_key
    rec_home = parsed.get("cli_home")
    if isinstance(rec_home, str) and rec_home.strip():
        return normalize_home_path(rec_home) == normalize_home_path(home_path)
    src_file = parsed.get("source_file")
    if isinstance(src_file, str) and src_file.strip():
        norm_src = normalize_home_path(src_file)
        norm_home = normalize_home_path(home_path)
        if norm_home and (norm_src == norm_home or norm_src.startswith(norm_home + os.sep)):
            return True
        return False
    # F8 Finding 10: Legacy cache lacking home_key, cli_home, and source_file must NEVER
    # be silently attributed to the active account; surface under historical_legacy instead.
    return False


def _normalize_cached_codex_quota(parsed: Mapping[str, Any]) -> dict[str, Any] | None:
    ts_dt = _parse_timestamp(parsed.get("snapshot_at") or parsed.get("captured_at"))
    if ts_dt is None:
        return None
    if isinstance(parsed.get("rate_limits"), Mapping):
        snap = _parse_codex_rate_limits_payload(
            parsed["rate_limits"],
            ts_dt=ts_dt,
            source_file=parsed.get("source_file") if isinstance(parsed.get("source_file"), str) else None,
            account_key=str(parsed.get("account_key") or "default"),
        )
        if snap is not None:
            return snap

    primary = _normalize_codex_window(parsed.get("primary"))
    secondary = _normalize_codex_window(parsed.get("secondary"))
    five_hour = _normalize_codex_window(parsed.get("five_hour"))
    weekly = _normalize_codex_window(parsed.get("weekly"))
    for win in (primary, secondary):
        if win is None:
            continue
        if win.get("window_minutes") == 300 and five_hour is None:
            five_hour = win
        elif win.get("window_minutes") == 10080 and weekly is None:
            weekly = win
    if primary is None:
        primary = five_hour or weekly
    if secondary is None and primary is not None and weekly is not None and primary is not weekly:
        secondary = weekly
    credits = _normalize_codex_credits(parsed.get("credits"))
    plan_type = (
        str(parsed.get("plan_type")).strip()
        if isinstance(parsed.get("plan_type"), str) and parsed["plan_type"].strip()
        else None
    )
    if five_hour is None and weekly is None and primary is None and secondary is None and credits is None and plan_type is None:
        return None
    limit_id = (
        str(parsed.get("limit_id")).strip()
        if isinstance(parsed.get("limit_id"), str) and parsed["limit_id"].strip()
        else "codex"
    )
    limit_name = (
        str(parsed.get("limit_name")).strip()
        if isinstance(parsed.get("limit_name"), str) and parsed["limit_name"].strip()
        else None
    )
    return {
        "ts_dt": ts_dt,
        "snapshot_at": _to_utc_iso(ts_dt),
        "source_file": parsed.get("source_file") if isinstance(parsed.get("source_file"), str) else None,
        "account_key": str(parsed.get("account_key") or "default"),
        "limit_id": limit_id,
        "limit_name": limit_name,
        "plan_type": plan_type,
        "primary": primary,
        "secondary": secondary,
        "five_hour": five_hour,
        "weekly": weekly,
        "credits": credits,
        "total_token_usage": parsed.get("total_token_usage")
        if isinstance(parsed.get("total_token_usage"), Mapping)
        else None,
        "last_token_usage": parsed.get("last_token_usage")
        if isinstance(parsed.get("last_token_usage"), Mapping)
        else None,
    }


def read_codex_quota_cache(
    *,
    state_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    now: datetime | str | int | float | None = None,
    stale_threshold_sec: float = DEFAULT_STALE_SECONDS,
    profile: Mapping[str, Any] | None = None,
    config_dir: str | Path | None = None,
    codex_home: str | Path | None = None,
) -> dict[str, Any]:
    """Read cached <state_dir>/usage/codex_quota_<home_hash>.json without scanning rollouts."""
    from .accounts import resolve_cli_account

    acct = resolve_cli_account(
        "codex",
        explicit_home=codex_home,
        profile=profile,
        config_dir=config_dir,
        env=env,
    )
    acct_home = acct.get("home")
    acct_cache_key = str(acct.get("home_key") or acct.get("usage_cache_key") or "")
    cache_path = _can_access_codex_quota_cache(
        state_dir=state_dir,
        env=env,
        codex_home=acct_home,
    )
    if cache_path is not None and not cache_path.is_file():
        legacy_path = _can_access_codex_quota_cache(state_dir=state_dir, env=env)
        if legacy_path is not None and legacy_path.is_file():
            lexists, lparsed, lerr = _read_json_dict_optional(legacy_path)
            if lexists and lerr is None and lparsed is not None and acct_home and _cache_entry_matches_home(
                lparsed,
                cli="codex",
                home_key=acct_cache_key,
                home_path=acct_home,
            ):
                cache_path = legacy_path
    if cache_path is None:
        return {
            "ok": True,
            "cli": "codex",
            "available": False,
            "five_hour": None,
            "weekly": None,
            "credits": None,
            "plan_type": None,
            "snapshot_at": None,
            "age_sec": None,
            "stale": False,
            "source_file": None,
        }
    exists, parsed, err = _read_json_dict_optional(cache_path)
    if not exists or err is not None or parsed is None:
        return {
            "ok": True,
            "cli": "codex",
            "available": False,
            "cache_path": str(cache_path),
            "five_hour": None,
            "weekly": None,
            "credits": None,
            "plan_type": None,
            "snapshot_at": None,
            "age_sec": None,
            "stale": False,
            "source_file": None,
        }
    norm = _normalize_cached_codex_quota(parsed)
    if norm is None:
        return {
            "ok": True,
            "cli": "codex",
            "available": False,
            "cache_path": str(cache_path),
            "five_hour": None,
            "weekly": None,
            "credits": None,
            "plan_type": None,
            "snapshot_at": None,
            "age_sec": None,
            "stale": False,
            "source_file": None,
        }
    now_dt = _resolve_now_dt(now)
    ts_dt = norm.pop("ts_dt")
    age_sec = max(0.0, (now_dt - ts_dt).total_seconds())
    return {
        "ok": True,
        "cli": "codex",
        "available": True,
        "cache_path": str(cache_path),
        **norm,
        "age_sec": round(age_sec, 3),
        "stale": age_sec > float(stale_threshold_sec),
    }


def update_codex_quota_cache(
    *,
    state_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    rate_limits: Mapping[str, Any] | None = None,
    snapshot: Mapping[str, Any] | None = None,
    snapshot_at: datetime | str | int | float | None = None,
    source_file: str | None = None,
    task_id: str | None = None,
    codex_home: str | Path | None = None,
    profile: Mapping[str, Any] | None = None,
    config_dir: str | Path | None = None,
    account_key: str | None = None,
) -> dict[str, Any] | None:
    """Atomically update <state_dir>/usage/codex_quota_<home_hash>.json if incoming reading is newer."""
    from .accounts import resolve_cli_account, usage_home_key

    eff_home = codex_home
    eff_acct: dict[str, Any] | None = None
    if eff_home is None or not str(eff_home).strip():
        try:
            eff_acct = resolve_cli_account(
                "codex",
                profile=profile,
                env=env,
                config_dir=config_dir,
            )
            eff_home = eff_acct["home"]
        except Exception:
            eff_home = None
    home_key = usage_home_key("codex", eff_home) if eff_home else None
    cache_path = _can_access_codex_quota_cache(
        state_dir=state_dir,
        env=env,
        codex_home=eff_home,
    )
    if cache_path is None:
        return None
    ts_dt = _parse_timestamp(snapshot_at) or (
        _parse_timestamp(snapshot.get("snapshot_at")) if isinstance(snapshot, Mapping) else None
    ) or _utc_now_dt()

    eff_account_key = (
        account_key
        or (str(snapshot.get("account_key")) if isinstance(snapshot, Mapping) and snapshot.get("account_key") else None)
        or (eff_acct.get("account_id") if isinstance(eff_acct, Mapping) else None)
        or "default"
    )
    cand: dict[str, Any] | None = None
    if isinstance(rate_limits, Mapping):
        cand = _parse_codex_rate_limits_payload(
            rate_limits,
            ts_dt=ts_dt,
            source_file=source_file,
            account_key=str(eff_account_key),
        )
    elif isinstance(snapshot, Mapping):
        cand = _normalize_cached_codex_quota(snapshot)
        if cand is not None and eff_account_key and cand.get("account_key") in (None, "", "default"):
            cand["account_key"] = str(eff_account_key)

    if cand is None:
        return None
    cand_dt = cand.pop("ts_dt")

    _, existing_raw, err = _read_json_dict_optional(cache_path)
    if err is None and isinstance(existing_raw, Mapping):
        same_home = (
            not home_key
            or not existing_raw.get("home_key")
            or existing_raw.get("home_key") == home_key
        )
        same_acct = (
            str(existing_raw.get("account_key") or "default") in ("default", str(cand.get("account_key") or "default"))
            or str(cand.get("account_key") or "default") == "default"
        )
        if same_home and same_acct:
            existing_dt = _parse_timestamp(existing_raw.get("snapshot_at") or existing_raw.get("captured_at"))
            if existing_dt is not None and existing_dt > cand_dt:
                return dict(existing_raw)

    payload = {
        "schemaVersion": CODEX_QUOTA_SCHEMA_VERSION,
        "cli": "codex",
        "cli_home": str(eff_home) if eff_home else None,
        "home_key": home_key,
        "snapshot_at": _to_utc_iso(cand_dt),
        "captured_at": _to_utc_iso(cand_dt),
        "task_id": task_id,
        **cand,
    }
    try:
        _atomic_write_json_fast(cache_path, payload)
    except LivePathBlockedError:
        return None
    return payload


def scan_codex_quota(
    *,
    profile: Mapping[str, Any] | None = None,
    config_dir: str | Path | None = None,
    codex_home: str | Path | None = None,
    codex_sessions_dir: str | Path | None = None,
    state_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    now: datetime | str | int | float | None = None,
    stale_threshold_sec: float = DEFAULT_STALE_SECONDS,
    max_files: int = DEFAULT_CODEX_QUOTA_MAX_FILES,
    chunk_size: int = DEFAULT_TAIL_CHUNK_BYTES,
    allow_account_files: bool = True,
) -> dict[str, Any]:
    """Return the newer of tail-first newest Codex rollout quota and home-matched cached quota."""
    eff_home, sessions_dir, cx_acct = _resolve_codex_home_and_sessions_dir(
        profile=profile,
        config_dir=config_dir,
        codex_home=codex_home,
        codex_sessions_dir=codex_sessions_dir,
        env=env,
    )
    home_key = cx_acct["home_key"] if isinstance(cx_acct, Mapping) else None
    acct_id = cx_acct.get("account_id") if isinstance(cx_acct, Mapping) else None
    now_dt = _resolve_now_dt(now)

    tail_snapshot: dict[str, Any] | None = None
    if allow_account_files and sessions_dir.is_dir():
        ranked_files = _iter_codex_rollout_files_newest_first(sessions_dir)
        limit = max(1, int(max_files))
        for _, rollout_path in ranked_files[:limit]:
            cand = _scan_single_codex_rollout_tail_for_quota(
                rollout_path,
                chunk_size=chunk_size,
            )
            if cand is not None:
                tail_snapshot = cand
                break

    cached_snapshot: dict[str, Any] | None = None
    cached_raw_parsed: dict[str, Any] | None = None
    cache_path = _can_access_codex_quota_cache(
        state_dir=state_dir,
        env=env,
        codex_home=eff_home,
    )
    if cache_path is not None:
        exists, parsed, err = _read_json_dict_optional(cache_path)
        if exists and err is None and parsed is not None:
            if home_key is None or _cache_entry_matches_home(
                parsed, cli="codex", home_key=home_key, home_path=eff_home
            ):
                cached_snapshot = _normalize_cached_codex_quota(parsed)
                cached_raw_parsed = parsed
    if cached_snapshot is None:
        legacy_path = _can_access_codex_quota_cache(state_dir=state_dir, env=env, codex_home=None)
        if legacy_path is not None and legacy_path != cache_path:
            exists, parsed, err = _read_json_dict_optional(legacy_path)
            if exists and err is None and parsed is not None:
                if home_key is None or _cache_entry_matches_home(
                    parsed, cli="codex", home_key=home_key, home_path=eff_home
                ):
                    cached_snapshot = _normalize_cached_codex_quota(parsed)
                    cached_raw_parsed = parsed

    # Account identity consistency guard: never let a cached reading from Account A override Account B
    if cached_snapshot is not None:
        cached_acct = str(
            (cached_raw_parsed or {}).get("account_key")
            or cached_snapshot.get("account_key")
            or "default"
        )
        expected_acct = (
            str(tail_snapshot.get("account_key"))
            if tail_snapshot is not None and str(tail_snapshot.get("account_key") or "default") != "default"
            else (str(acct_id) if acct_id else None)
        )
        if expected_acct and cached_acct != "default" and cached_acct != expected_acct:
            cached_snapshot = None

    chosen: dict[str, Any] | None = None
    if tail_snapshot is not None and cached_snapshot is not None:
        if cached_snapshot["ts_dt"] > tail_snapshot["ts_dt"]:
            chosen = cached_snapshot
        else:
            chosen = tail_snapshot
    else:
        chosen = tail_snapshot or cached_snapshot

    if chosen is None:
        return {
            "ok": True,
            "cli": "codex",
            "available": False,
            "cli_home": eff_home,
            "home_key": home_key,
            "account_id": acct_id,
            "account_label": cx_acct.get("account_label") if isinstance(cx_acct, Mapping) else None,
            "sessions_dir": str(sessions_dir),
            "five_hour": None,
            "weekly": None,
            "credits": None,
            "plan_type": None,
            "snapshot_at": None,
            "age_sec": None,
            "stale": False,
            "source_file": None,
        }

    chosen_copy = dict(chosen)
    ts_dt = chosen_copy.pop("ts_dt")
    age_sec = max(0.0, (now_dt - ts_dt).total_seconds())
    return {
        "ok": True,
        "cli": "codex",
        "available": True,
        "cli_home": eff_home,
        "home_key": home_key,
        "account_id": acct_id,
        "account_label": cx_acct.get("account_label") if isinstance(cx_acct, Mapping) else None,
        "sessions_dir": str(sessions_dir),
        **chosen_copy,
        "age_sec": round(age_sec, 3),
        "stale": age_sec > float(stale_threshold_sec),
    }


# ---------------------------------------------------------------------------
# 4. Quota History & Weekly Share Calibration
# ---------------------------------------------------------------------------


def _quota_history_path(state_dir: str | Path | None = None) -> Path:
    return _usage_dir(state_dir) / QUOTA_HISTORY_FILENAME


def _bucket_key_str(cli: str, account_key: str, pool_key: str, reset_key: str) -> str:
    return f"{cli}|{account_key}|{pool_key}|{reset_key}"


def _is_weekly_window_field(window: Any, is_weekly: Any) -> bool:
    """Return True if a quota observation describes a weekly quota (or legacy unspecified)."""
    if is_weekly is False:
        return False
    if window is None:
        return True
    w = str(window).strip().lower()
    if not w:
        return True
    return w in ("weekly", "7d", "seven_day", "sevenday", "7_day")


def load_quota_history(state_dir: str | Path | None = None) -> dict[str, Any]:
    """Load bounded rolling quota_history.json (zero file opens if absent)."""
    hpath = _quota_history_path(state_dir)
    if not hpath.is_file():
        return {
            "schemaVersion": QUOTA_HISTORY_SCHEMA_VERSION,
            "updated_at": None,
            "buckets": {},
        }
    exists, parsed, err = _read_json_dict_optional(hpath)
    if not exists or err is not None or parsed is None:
        return {
            "schemaVersion": QUOTA_HISTORY_SCHEMA_VERSION,
            "updated_at": None,
            "buckets": {},
        }
    raw_buckets = parsed.get("buckets")
    if not isinstance(raw_buckets, Mapping):
        raw_buckets = {}
    clean_buckets: dict[str, dict[str, Any]] = {}
    for bkey, bval in raw_buckets.items():
        if not isinstance(bkey, str) or not isinstance(bval, Mapping):
            continue
        samples = bval.get("samples")
        if not isinstance(samples, list):
            continue
        clean_samples: list[dict[str, Any]] = []
        for s in samples:
            if not isinstance(s, Mapping):
                continue
            if not _is_weekly_window_field(s.get("window"), s.get("is_weekly")):
                continue
            dt = _parse_timestamp(s.get("observed_at") or s.get("snapshot_at"))
            pct = _clamp_pct(s.get("used_percent"))
            if dt is None or pct is None:
                continue
            obs_iso = _to_utc_iso(dt)
            entry: dict[str, Any] = {
                "snapshot_at": obs_iso,
                "observed_at": obs_iso,
                "used_percent": round(float(pct), 4),
                "window": "weekly",
            }
            sq = s.get("source_quality")
            if isinstance(sq, str) and sq.strip():
                entry["source_quality"] = sq.strip()
            clean_samples.append(entry)
        clean_samples.sort(key=lambda item: item["snapshot_at"])
        acct_key = str(bval.get("home_key") or bval.get("account_key") or "default")
        clean_buckets[bkey] = {
            "cli": str(bval.get("cli") or ""),
            "account_key": acct_key,
            "home_key": acct_key,
            "pool_key": str(bval.get("pool_key") or "default"),
            "reset_key": str(bval.get("reset_key") or ""),
            "resets_at_iso": bval.get("resets_at_iso"),
            "samples": clean_samples,
        }
    return {
        "schemaVersion": QUOTA_HISTORY_SCHEMA_VERSION,
        "updated_at": parsed.get("updated_at"),
        "buckets": clean_buckets,
    }


def _merge_quota_samples_into_history(
    history: dict[str, Any],
    samples: Sequence[Mapping[str, Any]],
) -> bool:
    buckets = history.setdefault("buckets", {})
    changed = False

    for raw in samples:
        if not isinstance(raw, Mapping):
            continue
        if not _is_weekly_window_field(raw.get("window"), raw.get("is_weekly")):
            continue
        cli = str(raw.get("cli") or "").strip().lower()
        account_key = (
            str(raw.get("home_key") or raw.get("account_key") or "default").strip()
            or "default"
        )
        pool_key = str(raw.get("pool_key") or raw.get("pool") or "default").strip() or "default"
        reset_key = str(raw.get("reset_key") or raw.get("resets_at_iso") or "").strip()
        pct = _clamp_pct(raw.get("used_percent"))
        dt = _parse_timestamp(raw.get("observed_at") or raw.get("snapshot_at"))
        if not cli or not reset_key or pct is None or dt is None:
            continue

        pct_r = round(float(pct), 4)
        snap_iso = _to_utc_iso(dt)
        bkey = _bucket_key_str(cli, account_key, pool_key, reset_key)
        bucket = buckets.get(bkey)
        if not isinstance(bucket, dict):
            bucket = {
                "cli": cli,
                "account_key": account_key,
                "home_key": account_key,
                "pool_key": pool_key,
                "reset_key": reset_key,
                "resets_at_iso": raw.get("resets_at_iso") or reset_key,
                "samples": [],
            }
            buckets[bkey] = bucket
            changed = True

        existing = bucket["samples"]
        dup = any(
            item["snapshot_at"] == snap_iso and abs(item["used_percent"] - pct_r) < 1e-9
            for item in existing
        )
        if dup:
            continue

        # Enforce same-reset-window monotonicity: reject stale backward dips strictly below
        # the maximum already-recorded used_percent at or before this sample's timestamp.
        prior_max = max(
            (item["used_percent"] for item in existing if item["snapshot_at"] <= snap_iso),
            default=None,
        )
        if prior_max is not None and pct_r < prior_max - 1e-9:
            continue

        # Dedupe unchanged consecutive readings when newer than tail: keep plateau entry & exit
        if existing and snap_iso > existing[-1]["snapshot_at"] and abs(existing[-1]["used_percent"] - pct_r) < 1e-9:
            last_dt = _parse_timestamp(existing[-1]["snapshot_at"])
            if last_dt is not None and (dt - last_dt).total_seconds() < 60.0:
                continue
            if len(existing) >= 2 and abs(existing[-2]["used_percent"] - pct_r) < 1e-9:
                existing[-1]["snapshot_at"] = snap_iso
                existing[-1]["observed_at"] = snap_iso
                if isinstance(raw.get("source_quality"), str) and raw["source_quality"].strip():
                    existing[-1]["source_quality"] = raw["source_quality"].strip()
                changed = True
                continue

        entry: dict[str, Any] = {
            "snapshot_at": snap_iso,
            "observed_at": snap_iso,
            "used_percent": pct_r,
            "window": "weekly",
        }
        sq = raw.get("source_quality")
        if isinstance(sq, str) and sq.strip():
            entry["source_quality"] = sq.strip()
        existing.append(entry)
        existing.sort(key=lambda item: item["snapshot_at"])
        if len(existing) > QUOTA_HISTORY_MAX_PER_BUCKET:
            # Always retain the earliest anchor sample plus the most recent tail.
            existing[:] = [existing[0], *existing[-(QUOTA_HISTORY_MAX_PER_BUCKET - 1) :]]
        changed = True

    if len(buckets) > QUOTA_HISTORY_MAX_BUCKETS:
        ranked = sorted(
            buckets.items(),
            key=lambda kv: (
                kv[1]["samples"][-1]["snapshot_at"] if kv[1].get("samples") else ""
            ),
            reverse=True,
        )
        kept = dict(ranked[:QUOTA_HISTORY_MAX_BUCKETS])
        if len(kept) != len(buckets):
            history["buckets"] = kept
            changed = True

    return changed


def record_quota_observations_batch(
    samples: Sequence[Mapping[str, Any]],
    *,
    state_dir: str | Path | None = None,
    history: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], bool]:
    """Merge weekly quota observations into quota_history.json with dedup; returns (history, changed)."""
    hist = history if history is not None else load_quota_history(state_dir=state_dir)
    if not samples:
        return hist, False
    changed = _merge_quota_samples_into_history(hist, samples)
    if changed:
        hist["updated_at"] = _to_utc_iso(_utc_now_dt())
        try:
            _atomic_write_json_fast(_quota_history_path(state_dir), hist)
        except (LivePathBlockedError, OSError):
            pass
    return hist, changed


def record_quota_snapshot(
    *,
    state_dir: str | Path | None = None,
    cli: str,
    account_key: str = "default",
    home_key: str | None = None,
    pool_key: str = "default",
    reset_key: str,
    used_percent: float,
    snapshot_at: datetime | str | int | float,
    observed_at: datetime | str | int | float | None = None,
    resets_at_iso: str | None = None,
    window: str = "weekly",
    source_quality: str | None = None,
) -> dict[str, Any]:
    """Append one bounded weekly quota sample into <state_dir>/usage/quota_history.json."""
    hist, _ = record_quota_observations_batch(
        [
            {
                "cli": cli,
                "account_key": home_key or account_key,
                "home_key": home_key or account_key,
                "pool_key": pool_key,
                "reset_key": reset_key,
                "used_percent": used_percent,
                "snapshot_at": observed_at if observed_at is not None else snapshot_at,
                "observed_at": observed_at if observed_at is not None else snapshot_at,
                "resets_at_iso": resets_at_iso or reset_key,
                "window": window,
                "source_quality": source_quality,
            }
        ],
        state_dir=state_dir,
    )
    return hist


def record_task_quota_observations(
    task: Mapping[str, Any] | None,
    *,
    state_dir: str | Path | None = None,
    config_dir: str | Path | None = None,
) -> bool:
    """Record weekly quota_start/quota_end observations from a finished task into quota_history.json."""
    if not isinstance(task, Mapping):
        return False
    usage = task.get("usage")
    if not isinstance(usage, Mapping):
        return False
    cli = str(usage.get("cli") or task.get("cli") or "").strip().lower()
    if cli not in VALID_PRICING_PROVIDERS:
        return False
    model = usage.get("model") or task.get("model")
    model_str = str(model).strip() if isinstance(model, str) and model.strip() else None

    home_key = "default"
    cli_home = task.get("cli_home")
    if isinstance(cli_home, str) and cli_home.strip():
        try:
            from .accounts import usage_home_key

            home_key = usage_home_key(cli, cli_home.strip())
        except Exception:
            home_key = "default"

    samples: list[dict[str, Any]] = []
    t_start_dt = _parse_timestamp(task.get("started_at") or task.get("created_at"))
    t_end_dt = _parse_timestamp(task.get("ended_at") or task.get("updated_at"))
    for qfield, fallback_ts_field in (("quota_start", "started_at"), ("quota_end", "ended_at")):
        qnorm = normalize_quota_reading(usage.get(qfield), cli=cli, model=model_str)
        if qnorm is None:
            continue
        if not _is_weekly_window_field(qnorm.get("window"), qnorm.get("is_weekly")):
            continue
        reset_iso = qnorm.get("resets_at_iso")
        if not reset_iso:
            continue
        raw_obs_dt = _parse_timestamp(qnorm.get("observed_at"))
        if qfield == "quota_start" and t_start_dt is not None:
            if raw_obs_dt is not None and raw_obs_dt <= t_start_dt:
                obs_ts = _to_utc_iso(raw_obs_dt)
            else:
                obs_ts = _to_utc_iso(t_start_dt)
        elif qfield == "quota_end" and t_end_dt is not None:
            if raw_obs_dt is not None and raw_obs_dt >= t_end_dt:
                obs_ts = _to_utc_iso(raw_obs_dt)
            else:
                obs_ts = _to_utc_iso(t_end_dt)
        else:
            obs_ts = qnorm.get("observed_at") or task.get(fallback_ts_field) or usage.get("captured_at")
        if not obs_ts:
            continue
        samples.append(
            {
                "cli": cli,
                "account_key": qnorm.get("home_key") or home_key,
                "home_key": qnorm.get("home_key") or home_key,
                "pool_key": qnorm["pool"],
                "reset_key": reset_iso,
                "resets_at_iso": reset_iso,
                "used_percent": qnorm["used_percent"],
                "observed_at": obs_ts,
                "snapshot_at": obs_ts,
                "window": "weekly",
                "source_quality": qnorm.get("source_quality") or "task_boundary",
            }
        )
    if not samples:
        return False
    _, changed = record_quota_observations_batch(samples, state_dir=state_dir)
    return changed


# ---------------------------------------------------------------------------
# 5. Claude Statusline Relay & Lifecycle (status | install | remove)
# ---------------------------------------------------------------------------


def _normalize_statusline_window(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, Mapping):
        return None
    pct = _clamp_pct(
        raw.get("used_percentage")
        if raw.get("used_percentage") is not None
        else raw.get("used_percent")
    )
    resets_raw, resets_iso = _normalize_resets_at(raw.get("resets_at"))
    if pct is None and resets_raw is None:
        return None
    return {
        "used_percent": pct,
        "resets_at": resets_raw,
        "resets_at_iso": resets_iso,
    }


def _format_statusline_summary(snapshot: Mapping[str, Any]) -> str:
    parts: list[str] = []
    five = snapshot.get("five_hour")
    seven = snapshot.get("seven_day")
    if isinstance(five, Mapping) and five.get("used_percent") is not None:
        parts.append(f"5h {float(five['used_percent']):.0f}%")
    if isinstance(seven, Mapping) and seven.get("used_percent") is not None:
        parts.append(f"7d {float(seven['used_percent']):.0f}%")
    cost = snapshot.get("cost")
    if isinstance(cost, Mapping) and cost.get("total_cost_usd") is not None:
        parts.append(f"${float(cost['total_cost_usd']):.2f}")
    if not parts:
        return ""
    return "Claude " + " · ".join(parts)


def _is_claude_cli_command(cmd: str | Sequence[str]) -> bool:
    import shlex

    if isinstance(cmd, str):
        try:
            tokens = shlex.split(cmd, posix=(os.name != "nt"))
        except ValueError:
            tokens = cmd.split()
    else:
        tokens = [str(c) for c in cmd if str(c).strip()]
    if not tokens:
        return False
    first = tokens[0].strip().strip('"').strip("'").lower()
    base = first.replace("\\", "/").rsplit("/", 1)[-1]
    return base in {"claude", "claude.exe", "claude.cmd", "claude.bat", "claude.ps1"} or (
        ".claude-native-home" in first
    )


def _run_chain_command_fail_open(
    chain_cmd: str | Sequence[str],
    stdin_raw: bytes,
    *,
    timeout: float,
    runner: Callable[..., Any] | None = None,
) -> str | None:
    if _is_claude_cli_command(chain_cmd):
        return None
    try:
        if runner is not None:
            res = runner(chain_cmd, stdin_raw, timeout)
            if isinstance(res, tuple) and len(res) >= 2:
                rc, out = int(res[0]), res[1]
            elif hasattr(res, "returncode"):
                rc, out = int(res.returncode), res.stdout
            else:
                return None
            if rc != 0:
                return None
            text = out.decode("utf-8", errors="replace") if isinstance(out, (bytes, bytearray)) else str(out or "")
            lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
            return lines[0] if lines else None

        import subprocess

        use_shell = isinstance(chain_cmd, str)
        kwargs: dict[str, Any] = {
            "input": stdin_raw,
            "capture_output": True,
            "timeout": float(timeout),
            "check": False,
        }
        if os.name == "nt":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        proc = subprocess.run(chain_cmd, shell=use_shell, **kwargs)
        if proc.returncode != 0:
            return None
        text = proc.stdout.decode("utf-8", errors="replace")
        lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
        return lines[0] if lines else None
    except Exception:
        return None


def _load_fast_statusline_relay():
    core_dir = str(Path(__file__).resolve().parent.parent)
    if core_dir not in sys.path:
        sys.path.insert(0, core_dir)
    import _statusline_relay

    return _statusline_relay


def relay_claude_statusline(
    stdin_bytes: bytes | str | None = None,
    *,
    state_dir: str | Path | None = None,
    config_dir: str | Path | None = None,
    chain_cmd: str | Sequence[str] | None = None,
    chain_timeout: float = DEFAULT_CHAIN_TIMEOUT_SECONDS,
    now: datetime | str | int | float | None = None,
    runner: Callable[..., Any] | None = None,
    columns: int | None = None,
) -> dict[str, Any]:
    """Fail-open fast relay for Claude Code statusLine JSON stdin (<50 ms target, exit 0)."""
    fast_mod = _load_fast_statusline_relay()
    try:
        return fast_mod.relay_claude_statusline(
            stdin_bytes,
            state_dir=state_dir,
            config_dir=config_dir,
            chain_cmd=chain_cmd,
            chain_timeout=chain_timeout,
            now=now,
            runner=runner,
            columns=columns,
        )
    except fast_mod.LivePathBlockedError as exc:
        raise LivePathBlockedError(str(exc)) from exc


def read_claude_statusline_snapshot(
    *,
    state_dir: str | Path | None = None,
    now: datetime | str | int | float | None = None,
    stale_threshold_sec: float = DEFAULT_STALE_SECONDS,
    profile: Mapping[str, Any] | None = None,
    config_dir: str | Path | None = None,
    claude_home: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Read cached Claude statusline snapshot partitioned by (claude, home)."""
    from .accounts import resolve_cli_account, usage_home_hash

    cl_acct: dict[str, Any] | None = None
    try:
        cl_acct = resolve_cli_account(
            "claude",
            profile=profile,
            env=env,
            config_dir=config_dir,
            explicit_home=claude_home,
        )
    except Exception:
        cl_acct = None

    eff_home = cl_acct["home"] if isinstance(cl_acct, Mapping) else None
    home_key = cl_acct["home_key"] if isinstance(cl_acct, Mapping) else None
    part_path = (
        _usage_dir(state_dir) / f"claude_statusline_{usage_home_hash('claude', eff_home)}.json"
        if eff_home
        else _usage_dir(state_dir) / CLAUDE_STATUSLINE_CACHE_FILENAME
    )
    legacy_path = _usage_dir(state_dir) / CLAUDE_STATUSLINE_CACHE_FILENAME

    cache_path = part_path
    exists, parsed, err = _read_json_dict_optional(part_path)
    if (not exists or err is not None or parsed is None) and legacy_path != part_path:
        l_exists, l_parsed, l_err = _read_json_dict_optional(legacy_path)
        if (
            l_exists
            and l_err is None
            and l_parsed is not None
            and (
                home_key is None
                or eff_home is None
                or _cache_entry_matches_home(
                    l_parsed, cli="claude", home_key=home_key, home_path=eff_home
                )
            )
        ):
            exists, parsed, err = l_exists, l_parsed, l_err
            cache_path = legacy_path

    if not exists or err is not None or parsed is None:
        return {
            "ok": True,
            "cli": "claude",
            "available": False,
            "cli_home": eff_home,
            "home_key": home_key,
            "account_id": cl_acct.get("account_id") if isinstance(cl_acct, Mapping) else None,
            "account_label": cl_acct.get("account_label") if isinstance(cl_acct, Mapping) else None,
            "cache_path": str(cache_path),
            "five_hour": None,
            "seven_day": None,
            "cost": None,
            "model": None,
            "plan": None,
            "session_id": None,
            "captured_at": None,
            "age_sec": None,
            "stale": False,
        }

    now_dt = _resolve_now_dt(now)
    cap_dt = _parse_timestamp(parsed.get("captured_at"))
    age_sec = max(0.0, (now_dt - cap_dt).total_seconds()) if cap_dt is not None else None
    stale = (age_sec > float(stale_threshold_sec)) if age_sec is not None else True

    return {
        "ok": True,
        "cli": "claude",
        "available": True,
        "cli_home": eff_home,
        "home_key": home_key,
        "account_id": cl_acct.get("account_id") if isinstance(cl_acct, Mapping) else None,
        "account_label": cl_acct.get("account_label") if isinstance(cl_acct, Mapping) else None,
        "cache_path": str(cache_path),
        "five_hour": parsed.get("five_hour"),
        "seven_day": parsed.get("seven_day"),
        "cost": parsed.get("cost"),
        "model": parsed.get("model"),
        "model_display": parsed.get("model_display"),
        "plan": parsed.get("plan"),
        "session_id": parsed.get("session_id"),
        "captured_at": parsed.get("captured_at"),
        "age_sec": round(age_sec, 3) if age_sec is not None else None,
        "stale": stale,
    }


def _resolve_claude_settings_target(
    profile: Mapping[str, Any],
    *,
    claude_settings: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> tuple[Path, Path]:
    from .accounts import resolve_cli_account
    from .hooks_manage import resolve_final_path

    em = os.environ if env is None else env
    if claude_settings is not None and str(claude_settings).strip():
        raw_path = Path(os.path.abspath(str(Path(str(claude_settings).strip()).expanduser())))
        return raw_path, resolve_final_path(raw_path)

    cl_acct = resolve_cli_account("claude", profile=profile, env=em)
    raw_path = Path(os.path.abspath(str(cl_acct["hooks_config_path"])))
    return raw_path, resolve_final_path(raw_path)


def format_statusline_command(python_exe: str, hub_py: Path) -> str:
    """Format platform-quoted 'python -S <runtime_hub_py> usage statusline-relay' command."""
    if os.name == "nt":
        from .platform import get_platform

        base = get_platform().format_hook_command("claude", str(python_exe), hub_py)
    else:
        base = f'"{python_exe}" -S "{hub_py}"'
    return f"{base} usage statusline-relay"


def _is_loa_statusline_entry(entry: Any) -> bool:
    if isinstance(entry, str):
        return bool(_STATUSLINE_CMD_RE.search(entry) and _STATUSLINE_HOST_RE.search(entry))
    if isinstance(entry, Mapping):
        cmd = entry.get("command")
        if isinstance(cmd, str):
            return bool(_STATUSLINE_CMD_RE.search(cmd) and _STATUSLINE_HOST_RE.search(cmd))
    return False


def _read_claude_settings_state(
    resolved_path: Path,
) -> tuple[bool, bytes | None, str, dict[str, Any] | None, str | None]:
    if not resolved_path.exists():
        return False, None, "", {}, None
    if not resolved_path.is_file():
        return True, None, "", None, "not_a_file"
    try:
        raw_bytes = resolved_path.read_bytes()
    except OSError:
        return True, None, "", None, "read_error"
    try:
        raw_text = raw_bytes.decode("utf-8-sig")
    except UnicodeDecodeError:
        return True, raw_bytes, "", None, "invalid_utf8"
    if not raw_text.strip():
        return True, raw_bytes, raw_text, {}, None
    try:
        parsed = json.loads(raw_text)
    except json.JSONDecodeError:
        return True, raw_bytes, raw_text, None, "malformed_json"
    if not isinstance(parsed, dict):
        return True, raw_bytes, raw_text, None, "invalid_root_type"
    return True, raw_bytes, raw_text, parsed, None


def _norm_path_key(path: str | Path) -> str:
    return os.path.normcase(os.path.abspath(str(path)))


def _unified_diff_text(target_path: str, before_text: str, after_text: str) -> str:
    if before_text == after_text:
        return ""
    import difflib

    return "".join(
        difflib.unified_diff(
            before_text.splitlines(keepends=True),
            after_text.splitlines(keepends=True),
            fromfile=f"a/{target_path}",
            tofile=f"b/{target_path}",
        )
    )


def _resolve_runtime_dir_with_env(
    runtime_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> Path:
    from .state import resolve_runtime_dir

    if runtime_dir is not None and str(runtime_dir).strip():
        return resolve_runtime_dir(runtime_dir, lexical=True)
    if env is not None:
        from .execution import get_env_ci

        env_rt = (get_env_ci(env, "LORDOFAGENT_RUNTIME_DIR") or "").strip()
        if env_rt:
            return Path(os.path.abspath(os.path.expanduser(env_rt)))
    return resolve_runtime_dir(None, lexical=True)


def _verify_statusline_runtime_and_python(
    eff_rt: Path,
    eff_py: str,
) -> dict[str, Any]:
    """Verify exact Python >= 3.11 interpreter and target hub.py exist and run before writing statusLine."""
    import subprocess
    from .execution import probe_python_version

    py_probe = probe_python_version(eff_py)
    hub_py = eff_rt / "core" / "hub.py"
    errors: list[str] = []
    if not py_probe["ok"]:
        errors.append(
            f"Python interpreter verification failed ({eff_py}): {py_probe.get('error') or 'unavailable'}"
        )
    hub_exists = hub_py.is_file()
    hub_runs = False
    if not hub_exists:
        errors.append(f"Missing target statusline script: {hub_py}")
    elif py_probe["ok"]:
        creationflags = (
            getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
            if os.name == "nt"
            else 0
        )
        try:
            proc = subprocess.run(
                [py_probe["path"], "-S", str(hub_py), "--json", "version"],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=8,
                creationflags=creationflags,
            )
            if proc.returncode == 0:
                hub_runs = True
            else:
                detail = (proc.stderr or proc.stdout or "").strip()[:200]
                errors.append(
                    f"Target script probe failed ({hub_py}, exit={proc.returncode}): {detail}"
                )
        except (OSError, subprocess.SubprocessError) as exc:
            errors.append(f"Target script probe failed ({hub_py}): {exc}")

    return {
        "ok": len(errors) == 0,
        "python_probe": py_probe,
        "hub_py_path": str(hub_py),
        "hub_py_exists": hub_exists,
        "hub_py_runs": hub_runs,
        "errors": errors,
    }


def _extract_statusline_records(own_rec: Mapping[str, Any] | None) -> dict[str, dict[str, Any]]:
    """Read per-path statusline ownership records (schema v2 with backward-compatible v1 reader) (F6)."""
    if not isinstance(own_rec, Mapping):
        return {}
    out: dict[str, dict[str, Any]] = {}
    raw_records = own_rec.get("records")
    if isinstance(raw_records, Mapping):
        for k, rec in raw_records.items():
            if not isinstance(rec, Mapping):
                continue
            rp = rec.get("resolved_settings_path")
            nk = _norm_path_key(rp) if isinstance(rp, str) and rp.strip() else str(k)
            out[nk] = copy.deepcopy(dict(rec))
    # Backward-compatible v1 fallback when top-level resolved_settings_path exists outside records
    top_rp = own_rec.get("resolved_settings_path")
    if isinstance(top_rp, str) and top_rp.strip():
        nk = _norm_path_key(top_rp)
        if nk not in out and own_rec.get("entry_sha256"):
            out[nk] = {
                "installed_at": own_rec.get("installed_at"),
                "updated_at": own_rec.get("updated_at"),
                "claude_settings_path": own_rec.get("claude_settings_path") or top_rp,
                "resolved_settings_path": top_rp,
                "command": own_rec.get("command"),
                "status_line_entry": copy.deepcopy(own_rec.get("status_line_entry")),
                "entry_sha256": own_rec.get("entry_sha256"),
                "runtime_dir": own_rec.get("runtime_dir"),
            }
    return out


def _claude_statusline_status_internal(
    *,
    claude_settings: str | Path | None = None,
    config_dir: str | Path | None = None,
    runtime_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    verify_runtime: bool = False,
) -> dict[str, Any]:
    """Inspect Claude settings.json and per-path ownership record for statusLine classification (F6)."""
    from .config import load_config_bundle
    from .execution import resolve_python_executable

    em = os.environ if env is None else env
    bundle = load_config_bundle(config_dir)
    cfg_dir = Path(bundle["config_dir"])
    profile = bundle["profile"]
    eff_rt = _resolve_runtime_dir_with_env(runtime_dir, em)
    eff_py = resolve_python_executable(profile, env=em) or sys.executable
    hub_py = eff_rt / "core" / "hub.py"
    runtime_check = (
        _verify_statusline_runtime_and_python(eff_rt, eff_py)
        if verify_runtime
        else None
    )

    desired_cmd = format_statusline_command(eff_py, hub_py)
    desired_entry = {
        "type": "command",
        "command": desired_cmd,
        "refreshInterval": 60,
    }
    desired_sha = _canonical_json_sha256(desired_entry)

    raw_settings, resolved_settings = _resolve_claude_settings_target(
        profile, claude_settings=claude_settings, env=em
    )
    exists, raw_bytes, before_text, data, read_err = _read_claude_settings_state(resolved_settings)
    orig_sha = _bytes_sha256(raw_bytes)

    ownership_path = cfg_dir / STATUSLINE_INSTALL_FILENAME
    own_exists, own_rec, own_err = _read_json_dict_optional(ownership_path)
    records_map = _extract_statusline_records(own_rec)
    target_norm_key = _norm_path_key(resolved_settings)
    target_own_rec = records_map.get(target_norm_key)
    ownership_matches_target = isinstance(target_own_rec, Mapping)

    if read_err is not None or data is None:
        return {
            "ok": False,
            "error": read_err or "invalid_json",
            "status": "invalid",
            "owned": False,
            "matches_desired": False,
            "settings_path": str(raw_settings),
            "resolved_settings_path": str(resolved_settings),
            "exists": exists,
            "valid_json": False,
            "original_sha256": orig_sha,
            "desired_status_line": desired_entry,
            "desired_sha256": desired_sha,
            "ownership_path": str(ownership_path),
            "ownership_exists": own_exists,
            "ownership_error": own_err,
            "ownership_record": own_rec,
        }

    current_sl = data.get("statusLine")
    if current_sl is None:
        classification = "not_installed"
        owned = False
        matches_desired = False
    else:
        cur_sha = _canonical_json_sha256(current_sl)
        if (
            ownership_matches_target
            and isinstance(target_own_rec, Mapping)
            and target_own_rec.get("entry_sha256") == cur_sha
        ):
            classification = "installed"
            owned = True
            matches_desired = cur_sha == desired_sha
        elif _is_loa_statusline_entry(current_sl):
            classification = "modified"
            owned = False
            matches_desired = False
        else:
            classification = "foreign"
            owned = False
            matches_desired = False

    return {
        "ok": True,
        "status": classification,
        "owned": owned,
        "matches_desired": matches_desired,
        "settings_path": str(raw_settings),
        "resolved_settings_path": str(resolved_settings),
        "exists": exists,
        "valid_json": True,
        "original_sha256": orig_sha,
        "current_status_line": copy.deepcopy(current_sl),
        "desired_status_line": desired_entry,
        "desired_sha256": desired_sha,
        "ownership_path": str(ownership_path),
        "ownership_exists": own_exists,
        "ownership_matches_target": ownership_matches_target,
        "ownership_error": own_err,
        "ownership_record": own_rec,
        "runtime_ready": runtime_check["ok"] if runtime_check is not None else hub_py.is_file(),
        "runtime_errors": list(runtime_check["errors"]) if runtime_check is not None else ([] if hub_py.is_file() else [f"Missing target statusline script: {hub_py}"]),
        "python_probe": runtime_check["python_probe"] if runtime_check is not None else None,
        "config_dir": str(cfg_dir),
        "runtime_dir": str(eff_rt),
        "_before_data": data,
        "_before_text": before_text,
        "_config_dir": str(cfg_dir),
        "_runtime_dir": str(eff_rt),
        "_python_exe": eff_py,
    }


def claude_statusline_status(
    *,
    claude_settings: str | Path | None = None,
    config_dir: str | Path | None = None,
    runtime_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Inspect Claude settings.json and ownership record for statusLine classification."""
    raw = _claude_statusline_status_internal(
        claude_settings=claude_settings,
        config_dir=config_dir,
        runtime_dir=runtime_dir,
        env=env,
    )
    return {k: v for k, v in raw.items() if not k.startswith("_")}


def _backup_claude_settings(cfg_dir: Path, source_path: Path) -> str | None:
    if not source_path.is_file():
        return None
    import shutil

    stamp = _utc_now_dt().strftime("%Y%m%dT%H%M%S%fZ")
    bpath = cfg_dir.parent / "backups" / f"statusline-{stamp}" / source_path.name
    bpath.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source_path, bpath)
    return str(bpath)


def claude_statusline_install(
    *,
    apply: bool = False,
    expected_sha256: str | None = None,
    claude_settings: str | Path | None = None,
    config_dir: str | Path | None = None,
    runtime_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    state: dict[str, Any] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], list[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[[str, str, str, str, str], dict[str, Any] | None] | None = None,
    requested_by: str | None = None,
    _before_write_cb: Callable[[Path], None] | None = None,
) -> dict[str, Any]:
    """Dry-run or apply LordOfAgent statusLine in Claude settings.json (refuses foreign/modified/missing runtime)."""
    from .policy import build_statusline_install_digests

    em = os.environ if env is None else env
    st = _claude_statusline_status_internal(
        claude_settings=claude_settings,
        config_dir=config_dir,
        runtime_dir=runtime_dir,
        env=em,
        verify_runtime=True,
    )
    resolved_settings = Path(st["resolved_settings_path"])

    caller_ident: dict[str, Any] | None = None
    if apply:
        auth_target, digest, op_digest = build_statusline_install_digests(
            resolved_settings_path=resolved_settings,
            desired_sha256=str(st.get("desired_sha256") or ""),
            expected_sha256=str(expected_sha256 or ""),
            runtime_dir=st["_runtime_dir"],
            config_dir=st["_config_dir"],
        )
        caller_ident = _require_human_for_usage_write(
            action="statusline_install",
            target=auth_target,
            content_digest=digest,
            operation_digest=op_digest,
            env=em,
            state=state,
            proc_map=proc_map,
            get_ancestors=get_ancestors,
            cmdline_fn=cmdline_fn,
            ui_verify_fn=ui_verify_fn,
            requested_by=requested_by,
        )
        _assert_not_live_write_target(resolved_settings)

    if not st.get("runtime_ready", True) and apply:
        return {
            "ok": False,
            "dry_run": False,
            "applied": False,
            "files_written": 0,
            "error": "runtime_or_interpreter_missing",
            "message": "; ".join(st.get("runtime_errors") or [])
            or "Python >= 3.11 interpreter or runtime core/hub.py is missing or unrunnable; zero CLI configs written.",
            "runtime_errors": list(st.get("runtime_errors") or []),
            "python_probe": st.get("python_probe"),
            "status": st["status"],
            "settings_path": st["settings_path"],
            "resolved_settings_path": str(resolved_settings),
            "caller_identity": caller_ident,
        }

    if not st["valid_json"]:
        return {
            "ok": False,
            "dry_run": not apply,
            "applied": False,
            "files_written": 0,
            "error": st.get("error") or "invalid_json",
            "message": f"Claude settings file is unreadable or invalid JSON: {resolved_settings}",
            "status": st["status"],
            "settings_path": st["settings_path"],
            "resolved_settings_path": str(resolved_settings),
            "caller_identity": caller_ident,
        }

    if st["status"] == "foreign":
        return {
            "ok": False,
            "dry_run": not apply,
            "applied": False,
            "blocked": True,
            "files_written": 0,
            "error": "foreign_statusline_present",
            "message": "Existing foreign statusLine detected in Claude settings; refusing to overwrite.",
            "status": "foreign",
            "settings_path": st["settings_path"],
            "resolved_settings_path": str(resolved_settings),
            "current_status_line": st["current_status_line"],
            "diff_text": "",
            "caller_identity": caller_ident,
        }

    if st["status"] == "modified":
        return {
            "ok": False,
            "dry_run": not apply,
            "applied": False,
            "blocked": True,
            "files_written": 0,
            "error": "modified_statusline_present",
            "message": "Existing LordOfAgent statusLine lacks matching ownership or was modified; refusing to overwrite.",
            "status": "modified",
            "settings_path": st["settings_path"],
            "resolved_settings_path": str(resolved_settings),
            "current_status_line": st["current_status_line"],
            "diff_text": "",
            "caller_identity": caller_ident,
        }

    before_data = st["_before_data"]
    before_text = st["_before_text"]
    desired_entry = st["desired_status_line"]
    needs_modify = not (st["status"] == "installed" and st["matches_desired"])

    after_data = copy.deepcopy(before_data)
    after_data["statusLine"] = copy.deepcopy(desired_entry)
    after_text = json.dumps(after_data, ensure_ascii=False, indent=2) + "\n"
    diff_text = _unified_diff_text(str(resolved_settings), before_text, after_text) if needs_modify else ""

    if not apply:
        return {
            "ok": True,
            "dry_run": True,
            "applied": False,
            "files_written": 0,
            "needs_modify": needs_modify,
            "status": st["status"],
            "settings_path": st["settings_path"],
            "resolved_settings_path": str(resolved_settings),
            "expected_sha256": st["original_sha256"],
            "desired_status_line": desired_entry,
            "ownership_path": st["ownership_path"],
            "diff_text": diff_text,
        }

    if expected_sha256 is not None and expected_sha256 != st["original_sha256"]:
        return {
            "ok": False,
            "dry_run": False,
            "applied": False,
            "files_written": 0,
            "error": "concurrent_modification",
            "message": f"Claude settings changed since preview: {resolved_settings}",
            "settings_path": st["settings_path"],
            "resolved_settings_path": str(resolved_settings),
            "caller_identity": caller_ident,
        }

    cfg_dir = Path(st["_config_dir"])
    backup_file: str | None = None
    files_written = 0

    if needs_modify:
        if st["exists"]:
            backup_file = _backup_claude_settings(cfg_dir, resolved_settings)
        if _before_write_cb is not None:
            _before_write_cb(resolved_settings)
        live_sha = _bytes_sha256(resolved_settings.read_bytes()) if resolved_settings.exists() else None
        if live_sha != st["original_sha256"]:
            return {
                "ok": False,
                "dry_run": False,
                "applied": False,
                "files_written": 0,
                "error": "concurrent_modification",
                "message": f"Concurrent modification detected before writing {resolved_settings}",
                "backup_file": backup_file,
                "caller_identity": caller_ident,
            }
        _atomic_write_json_fast(resolved_settings, after_data)
        verify_obj = json.loads(resolved_settings.read_text(encoding="utf-8-sig"))
        if verify_obj.get("statusLine") != desired_entry:
            raise RuntimeError(f"Post-write verification failed for {resolved_settings}")
        for k, v in before_data.items():
            if k != "statusLine" and verify_obj.get(k) != v:
                raise RuntimeError(f"Post-write verification failed: key {k!r} altered")
        files_written = 1

    now_iso = _to_utc_iso(_utc_now_dt())
    prev_own = st.get("ownership_record") if isinstance(st.get("ownership_record"), Mapping) else {}
    records_map = _extract_statusline_records(prev_own)
    target_key = _norm_path_key(resolved_settings)
    prev_target_rec = records_map.get(target_key) or {}
    records_map[target_key] = {
        "installed_at": prev_target_rec.get("installed_at") or now_iso,
        "updated_at": now_iso,
        "claude_settings_path": st["settings_path"],
        "resolved_settings_path": str(resolved_settings),
        "command": desired_entry["command"],
        "status_line_entry": desired_entry,
        "entry_sha256": st["desired_sha256"],
        "runtime_dir": st["_runtime_dir"],
    }
    recorded_targets: list[str] = []
    for old_p in (
        *(prev_own.get("recorded_settings_paths") or []),
        *(r.get("resolved_settings_path") for r in records_map.values()),
        str(resolved_settings),
    ):
        if isinstance(old_p, str) and old_p.strip():
            norm_old = _norm_path_key(old_p)
            if not any(_norm_path_key(x) == norm_old for x in recorded_targets):
                recorded_targets.append(old_p.strip())
    ownership_payload = {
        "schemaVersion": 2,
        "installed_at": prev_own.get("installed_at") or now_iso,
        "updated_at": now_iso,
        "claude_settings_path": st["settings_path"],
        "resolved_settings_path": str(resolved_settings),
        "recorded_settings_paths": recorded_targets,
        "command": desired_entry["command"],
        "status_line_entry": desired_entry,
        "entry_sha256": st["desired_sha256"],
        "records": records_map,
    }
    if isinstance(prev_own.get("chain_command"), str) and prev_own["chain_command"].strip():
        ownership_payload["chain_command"] = prev_own["chain_command"].strip()
    ownership_path = Path(st["ownership_path"])
    if (
        not st["ownership_exists"]
        or prev_target_rec.get("entry_sha256") != st["desired_sha256"]
        or prev_own.get("schemaVersion") != 2
        or needs_modify
    ):
        _atomic_write_json_fast(ownership_path, ownership_payload)

    return {
        "ok": True,
        "dry_run": False,
        "applied": True,
        "files_written": files_written,
        "needs_modify": needs_modify,
        "status": "installed",
        "settings_path": st["settings_path"],
        "resolved_settings_path": str(resolved_settings),
        "backup_file": backup_file,
        "ownership_path": str(ownership_path),
        "status_line_entry": desired_entry,
        "diff_text": diff_text,
        "caller_identity": caller_ident,
    }


def claude_statusline_remove(
    *,
    apply: bool = False,
    expected_sha256: str | None = None,
    claude_settings: str | Path | None = None,
    config_dir: str | Path | None = None,
    runtime_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    state: dict[str, Any] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], list[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[[str, str, str, str, str], dict[str, Any] | None] | None = None,
    requested_by: str | None = None,
    _before_write_cb: Callable[[Path], None] | None = None,
) -> dict[str, Any]:
    """Dry-run or remove verified LordOfAgent statusLine from Claude settings.json."""
    from .policy import build_statusline_remove_digests
    from .state import atomic_remove

    em = os.environ if env is None else env
    st = _claude_statusline_status_internal(
        claude_settings=claude_settings,
        config_dir=config_dir,
        runtime_dir=runtime_dir,
        env=em,
    )
    resolved_settings = Path(st["resolved_settings_path"])

    caller_ident: dict[str, Any] | None = None
    if apply:
        auth_target, digest, op_digest = build_statusline_remove_digests(
            resolved_settings_path=resolved_settings,
            expected_sha256=str(expected_sha256 or ""),
            runtime_dir=st["_runtime_dir"],
            config_dir=st["_config_dir"],
        )
        caller_ident = _require_human_for_usage_write(
            action="statusline_remove",
            target=auth_target,
            content_digest=digest,
            operation_digest=op_digest,
            env=em,
            state=state,
            proc_map=proc_map,
            get_ancestors=get_ancestors,
            cmdline_fn=cmdline_fn,
            ui_verify_fn=ui_verify_fn,
            requested_by=requested_by,
        )
        _assert_not_live_write_target(resolved_settings)

    if not st["valid_json"]:
        return {
            "ok": False,
            "dry_run": not apply,
            "applied": False,
            "files_written": 0,
            "error": st.get("error") or "invalid_json",
            "message": f"Claude settings file is unreadable or invalid JSON: {resolved_settings}",
            "status": st["status"],
            "caller_identity": caller_ident,
        }

    if st["status"] == "foreign":
        return {
            "ok": False,
            "dry_run": not apply,
            "applied": False,
            "blocked": True,
            "files_written": 0,
            "error": "foreign_statusline_present",
            "message": "Existing statusLine is foreign and not owned by LordOfAgent; refusing to remove.",
            "status": "foreign",
            "settings_path": st["settings_path"],
            "resolved_settings_path": str(resolved_settings),
            "caller_identity": caller_ident,
        }

    if st["status"] == "modified":
        return {
            "ok": False,
            "dry_run": not apply,
            "applied": False,
            "blocked": True,
            "files_written": 0,
            "error": "modified_statusline_present",
            "message": "Existing statusLine does not match verified ownership record; refusing to remove.",
            "status": "modified",
            "settings_path": st["settings_path"],
            "resolved_settings_path": str(resolved_settings),
            "caller_identity": caller_ident,
        }

    def _remove_target_from_ownership_manifest() -> None:
        ownership_path = Path(st["ownership_path"])
        if not ownership_path.exists():
            return
        _assert_not_live_write_target(ownership_path)
        prev_own = st.get("ownership_record") if isinstance(st.get("ownership_record"), Mapping) else {}
        records_map = _extract_statusline_records(prev_own)
        target_key = _norm_path_key(resolved_settings)
        records_map.pop(target_key, None)
        if not records_map:
            atomic_remove(ownership_path)
            return
        now_iso = _to_utc_iso(_utc_now_dt())
        first_rec = next(iter(records_map.values()))
        rem_paths = [
            str(r["resolved_settings_path"])
            for r in records_map.values()
            if isinstance(r.get("resolved_settings_path"), str)
        ]
        updated_payload = {
            "schemaVersion": 2,
            "installed_at": prev_own.get("installed_at") or first_rec.get("installed_at") or now_iso,
            "updated_at": now_iso,
            "claude_settings_path": first_rec.get("claude_settings_path"),
            "resolved_settings_path": first_rec.get("resolved_settings_path"),
            "recorded_settings_paths": rem_paths,
            "command": first_rec.get("command"),
            "status_line_entry": first_rec.get("status_line_entry"),
            "entry_sha256": first_rec.get("entry_sha256"),
            "records": records_map,
        }
        if isinstance(prev_own.get("chain_command"), str) and prev_own["chain_command"].strip():
            updated_payload["chain_command"] = prev_own["chain_command"].strip()
        _atomic_write_json_fast(ownership_path, updated_payload)

    if st["status"] == "not_installed":
        if apply and st["ownership_exists"] and st.get("ownership_matches_target"):
            _remove_target_from_ownership_manifest()
        return {
            "ok": True,
            "dry_run": not apply,
            "applied": apply,
            "files_written": 0,
            "needs_modify": False,
            "already_absent": True,
            "status": "not_installed",
            "settings_path": st["settings_path"],
            "resolved_settings_path": str(resolved_settings),
            "diff_text": "",
            "caller_identity": caller_ident,
        }

    before_data = st["_before_data"]
    before_text = st["_before_text"]
    after_data = copy.deepcopy(before_data)
    after_data.pop("statusLine", None)
    after_text = json.dumps(after_data, ensure_ascii=False, indent=2) + "\n"
    diff_text = _unified_diff_text(str(resolved_settings), before_text, after_text)

    if not apply:
        return {
            "ok": True,
            "dry_run": True,
            "applied": False,
            "files_written": 0,
            "needs_modify": True,
            "already_absent": False,
            "status": "installed",
            "settings_path": st["settings_path"],
            "resolved_settings_path": str(resolved_settings),
            "expected_sha256": st["original_sha256"],
            "ownership_path": st["ownership_path"],
            "diff_text": diff_text,
        }

    if expected_sha256 is not None and expected_sha256 != st["original_sha256"]:
        return {
            "ok": False,
            "dry_run": False,
            "applied": False,
            "files_written": 0,
            "error": "concurrent_modification",
            "message": f"Claude settings changed since preview: {resolved_settings}",
            "caller_identity": caller_ident,
        }

    cfg_dir = Path(st["_config_dir"])
    backup_file = _backup_claude_settings(cfg_dir, resolved_settings)
    if _before_write_cb is not None:
        _before_write_cb(resolved_settings)
    live_sha = _bytes_sha256(resolved_settings.read_bytes()) if resolved_settings.exists() else None
    if live_sha != st["original_sha256"]:
        return {
            "ok": False,
            "dry_run": False,
            "applied": False,
            "files_written": 0,
            "error": "concurrent_modification",
            "message": f"Concurrent modification detected before removing from {resolved_settings}",
            "backup_file": backup_file,
            "caller_identity": caller_ident,
        }

    _atomic_write_json_fast(resolved_settings, after_data)
    verify_obj = json.loads(resolved_settings.read_text(encoding="utf-8-sig"))
    if "statusLine" in verify_obj:
        raise RuntimeError(f"Post-write verification failed: statusLine still present in {resolved_settings}")
    for k, v in before_data.items():
        if k != "statusLine" and verify_obj.get(k) != v:
            raise RuntimeError(f"Post-write verification failed: unrelated key {k!r} altered")

    _remove_target_from_ownership_manifest()

    return {
        "ok": True,
        "dry_run": False,
        "applied": True,
        "files_written": 1,
        "needs_modify": True,
        "already_absent": False,
        "status": "not_installed",
        "settings_path": st["settings_path"],
        "resolved_settings_path": str(resolved_settings),
        "backup_file": backup_file,
        "ownership_path": st["ownership_path"],
        "diff_text": diff_text,
        "caller_identity": caller_ident,
    }


# ---------------------------------------------------------------------------
# 6. agy Plan Quota (`agy usage --json`)
# ---------------------------------------------------------------------------


def build_agy_usage_env(
    profile: Mapping[str, Any] | None = None,
    *,
    env: Mapping[str, str] | None = None,
) -> dict[str, str]:
    """Construct clean subprocess env for 'agy usage --json' using the unified account resolver."""
    from .accounts import resolve_cli_account
    from .execution import (
        get_env_ci,
        pop_env_ci,
        set_env_ci,
        strip_claude_from_path,
    )

    em = os.environ if env is None else env
    clean_env = dict(em)
    for k in list(clean_env.keys()):
        if k.upper() in _STRIPPED_AGY_USAGE_ENV_KEYS:
            clean_env.pop(k, None)

    acct = resolve_cli_account(
        "agy",
        profile=profile if isinstance(profile, Mapping) else {},
        env=em,
        for_delegation=False,
    )
    eff_home = str(acct["home"])
    set_env_ci(clean_env, "HOME", eff_home)
    set_env_ci(clean_env, "USERPROFILE", eff_home)
    if acct.get("home_source") in ("profile", "env", "explicit"):
        set_env_ci(clean_env, "AGY_HOME", eff_home)
    else:
        pop_env_ci(clean_env, "AGY_HOME")

    raw_path = get_env_ci(clean_env, "PATH")
    if raw_path is not None:
        set_env_ci(clean_env, "PATH", strip_claude_from_path(raw_path))
    return clean_env


def _normalize_agy_window_name(raw: Any) -> str:
    val = str(raw or "").strip().lower()
    if val in ("5h", "five_hour", "fivehour", "5_hour"):
        return "5h"
    if val in ("weekly", "7d", "seven_day", "sevenday", "7_day"):
        return "weekly"
    return val or "unknown"


def parse_agy_usage_output(stdout_text: str) -> list[dict[str, Any]]:
    """Parse 'agy usage --json' output into normalized model groups and used percentages."""
    text = (stdout_text or "").strip()
    if not text:
        raise ValueError("Empty stdout from agy usage --json")

    parsed: Any = None
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        for line in reversed(text.splitlines()):
            cand = line.strip()
            if not cand.startswith("{"):
                continue
            try:
                obj = json.loads(cand)
            except json.JSONDecodeError:
                continue
            if isinstance(obj, dict) and ("command" in obj or "data" in obj or "groups" in obj):
                parsed = obj
                break

    if not isinstance(parsed, Mapping):
        raise ValueError("agy usage --json did not return a JSON object")

    groups_raw: Any = None
    cmd_obj = parsed.get("command")
    if isinstance(cmd_obj, Mapping) and isinstance(cmd_obj.get("data"), Mapping):
        groups_raw = cmd_obj["data"].get("groups")
    elif isinstance(parsed.get("data"), Mapping) and "groups" in parsed["data"]:
        groups_raw = parsed["data"].get("groups")
    elif "groups" in parsed:
        groups_raw = parsed.get("groups")

    if not isinstance(groups_raw, list):
        raise ValueError("Missing command.data.groups list in agy usage --json output")

    normalized_groups: list[dict[str, Any]] = []
    for idx, grp in enumerate(groups_raw):
        if not isinstance(grp, Mapping):
            continue
        g_name = (
            grp.get("name")
            or grp.get("label")
            or grp.get("title")
            or grp.get("id")
            or f"group_{idx}"
        )
        g_id = grp.get("id") or str(g_name)
        raw_buckets = grp.get("buckets")
        if not isinstance(raw_buckets, list):
            raw_buckets = []

        norm_buckets: list[dict[str, Any]] = []
        five_hour: dict[str, Any] | None = None
        weekly: dict[str, Any] | None = None

        for b in raw_buckets:
            if not isinstance(b, Mapping):
                continue
            win = _normalize_agy_window_name(b.get("window"))
            rem_raw = b.get("remaining_fraction")
            rem_frac: float | None = None
            used_pct: float | None = None
            if rem_raw is not None and not isinstance(rem_raw, bool) and isinstance(rem_raw, (int, float)):
                rf = float(rem_raw)
                if math.isfinite(rf):
                    rem_frac = rf
                    used_pct = round(max(0.0, min(100.0, 100.0 * (1.0 - rf))), 1)
            elif b.get("used_percent") is not None:
                up = _clamp_pct(b.get("used_percent"))
                if up is not None:
                    used_pct = round(up, 1)

            reset_raw, reset_iso = _normalize_resets_at(b.get("reset_time"))
            nb = {
                "id": b.get("id"),
                "window": win,
                "remaining_fraction": rem_frac,
                "used_percent": used_pct,
                "reset_time": reset_raw,
                "resets_at_iso": reset_iso,
            }
            norm_buckets.append(nb)
            if win == "5h" and five_hour is None:
                five_hour = nb
            elif win == "weekly" and weekly is None:
                weekly = nb

        normalized_groups.append(
            {
                "id": str(g_id),
                "name": str(g_name),
                "five_hour": five_hour,
                "weekly": weekly,
                "buckets": norm_buckets,
            }
        )

    return normalized_groups


def _default_agy_runner(
    cmd: list[str],
    env: dict[str, str],
    timeout: float,
) -> tuple[int, str, str]:
    import subprocess

    run_cmd = list(cmd)
    if os.name == "nt" and run_cmd and run_cmd[0].lower().endswith(".ps1"):
        run_cmd = [
            "powershell.exe",
            "-NoLogo",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            *run_cmd,
        ]
    kwargs: dict[str, Any] = {
        "env": env,
        "stdin": subprocess.DEVNULL,
        "capture_output": True,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "timeout": float(timeout),
        "check": False,
    }
    if os.name == "nt":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    proc = subprocess.run(run_cmd, **kwargs)
    return int(proc.returncode), proc.stdout or "", proc.stderr or ""


def _agy_cache_paths(
    *,
    state_dir: str | Path | None = None,
    profile: Mapping[str, Any] | None = None,
    config_dir: str | Path | None = None,
    agy_home: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> tuple[Path, Path, Path, dict[str, Any] | None]:
    from .accounts import resolve_cli_account, usage_home_hash

    eff_acct: dict[str, Any] | None = None
    try:
        eff_acct = resolve_cli_account(
            "agy",
            profile=profile,
            env=env,
            config_dir=config_dir,
            explicit_home=agy_home,
            for_delegation=False,
        )
    except Exception:
        eff_acct = None
    udir = _usage_dir(state_dir)
    if isinstance(eff_acct, Mapping) and eff_acct.get("home"):
        hh = usage_home_hash("agy", eff_acct["home"])
        return (
            udir / f"agy_usage_{hh}.json",
            udir / f"agy_refresh_status_{hh}.json",
            udir / f"agy_refresh_{hh}.lock",
            eff_acct,
        )
    return (
        udir / AGY_USAGE_CACHE_FILENAME,
        udir / AGY_REFRESH_STATUS_FILENAME,
        udir / AGY_REFRESH_LOCK_FILENAME,
        eff_acct,
    )


def read_agy_usage_snapshot(
    *,
    state_dir: str | Path | None = None,
    now: datetime | str | int | float | None = None,
    stale_threshold_sec: float = DEFAULT_STALE_SECONDS,
    profile: Mapping[str, Any] | None = None,
    config_dir: str | Path | None = None,
    agy_home: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Read cached agy usage snapshot partitioned by (agy, home) without refreshing captured_at."""
    part_cache, err_path, _, ag_acct = _agy_cache_paths(
        state_dir=state_dir,
        profile=profile,
        config_dir=config_dir,
        agy_home=agy_home,
        env=env,
    )
    eff_home = ag_acct.get("home") if isinstance(ag_acct, Mapping) else None
    home_key = ag_acct.get("home_key") if isinstance(ag_acct, Mapping) else None

    cache_path = part_cache
    exists, parsed, err = _read_json_dict_optional(part_cache)
    legacy_cache = _usage_dir(state_dir) / AGY_USAGE_CACHE_FILENAME
    if (not exists or err is not None or parsed is None) and legacy_cache != part_cache:
        l_exists, l_parsed, l_err = _read_json_dict_optional(legacy_cache)
        if (
            l_exists
            and l_err is None
            and l_parsed is not None
            and (
                home_key is None
                or eff_home is None
                or _cache_entry_matches_home(
                    l_parsed, cli="agy", home_key=home_key, home_path=eff_home
                )
            )
        ):
            exists, parsed, err = l_exists, l_parsed, l_err
            cache_path = legacy_cache

    _, err_rec, _ = _read_json_dict_optional(err_path)
    last_error = err_rec.get("last_error") if isinstance(err_rec, Mapping) else None

    if not exists or err is not None or parsed is None:
        return {
            "ok": True,
            "cli": "agy",
            "available": False,
            "cli_home": eff_home,
            "home_key": home_key,
            "account_id": ag_acct.get("account_id") if isinstance(ag_acct, Mapping) else None,
            "account_label": ag_acct.get("account_label") if isinstance(ag_acct, Mapping) else None,
            "cache_path": str(cache_path),
            "groups": [],
            "captured_at": None,
            "age_sec": None,
            "stale": bool(last_error),
            "last_error": last_error,
        }

    now_dt = _resolve_now_dt(now)
    cap_dt = _parse_timestamp(parsed.get("captured_at"))
    age_sec = max(0.0, (now_dt - cap_dt).total_seconds()) if cap_dt is not None else None
    stale = bool(last_error) or (
        age_sec > float(stale_threshold_sec) if age_sec is not None else True
    )
    groups = parsed.get("groups") if isinstance(parsed.get("groups"), list) else []
    return {
        "ok": True,
        "cli": "agy",
        "available": True,
        "cli_home": eff_home,
        "home_key": home_key,
        "account_id": ag_acct.get("account_id") if isinstance(ag_acct, Mapping) else None,
        "account_label": ag_acct.get("account_label") if isinstance(ag_acct, Mapping) else None,
        "cache_path": str(cache_path),
        "groups": groups,
        "captured_at": parsed.get("captured_at"),
        "age_sec": round(age_sec, 3) if age_sec is not None else None,
        "stale": stale,
        "last_error": last_error,
    }


def refresh_agy_usage(
    *,
    profile: Mapping[str, Any] | None = None,
    config_dir: str | Path | None = None,
    state_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    timeout: float = DEFAULT_AGY_TIMEOUT_SECONDS,
    runner: Callable[[list[str], dict[str, str], float], Any] | None = None,
    now: datetime | str | int | float | None = None,
) -> dict[str, Any]:
    """Run '<agy_exe> usage --json' under unified account home; preserve cached snapshot on failure."""
    from .execution import assert_not_claude_executable, resolve_agy_executable

    em = os.environ if env is None else env
    eff_profile = profile
    if eff_profile is None:
        try:
            from .config import load_config_bundle

            eff_profile = load_config_bundle(config_dir=config_dir)["profile"]
        except Exception:
            eff_profile = {}

    now_dt = _resolve_now_dt(now)
    now_iso = _to_utc_iso(now_dt)
    cache_path, status_path, _, ag_acct = _agy_cache_paths(
        state_dir=state_dir,
        profile=eff_profile,
        config_dir=config_dir,
        env=em,
    )
    eff_home = ag_acct.get("home") if isinstance(ag_acct, Mapping) else None
    home_key = ag_acct.get("home_key") if isinstance(ag_acct, Mapping) else None

    def _fallback_on_error(err_msg: str) -> dict[str, Any]:
        _atomic_write_json_fast(
            status_path,
            {"last_attempt_at": now_iso, "ok": False, "last_error": err_msg},
        )
        cached = read_agy_usage_snapshot(
            state_dir=state_dir,
            now=now_dt,
            profile=eff_profile,
            config_dir=config_dir,
            env=em,
        )
        return {
            **cached,
            "ok": bool(cached["available"]),
            "refreshed": False,
            "stale": True,
            "last_error": err_msg,
        }

    try:
        agy_exe = resolve_agy_executable(eff_profile, env=em)
        if not agy_exe:
            return _fallback_on_error("agy executable not found")
        assert_not_claude_executable(agy_exe)
    except Exception as exc:
        return _fallback_on_error(str(exc))

    clean_env = build_agy_usage_env(eff_profile, env=em)
    cmd = [agy_exe, "usage", "--json"]
    exec_fn = runner or _default_agy_runner

    try:
        res = exec_fn(cmd, clean_env, float(timeout))
        if isinstance(res, tuple) and len(res) >= 3:
            rc, stdout, stderr = int(res[0]), str(res[1] or ""), str(res[2] or "")
        elif hasattr(res, "returncode"):
            rc = int(res.returncode)
            stdout = str(getattr(res, "stdout", "") or "")
            stderr = str(getattr(res, "stderr", "") or "")
        else:
            raise ValueError("Invalid runner return value")
    except Exception as exc:
        return _fallback_on_error(f"agy usage --json failed: {exc}")

    if rc != 0:
        detail = stderr.strip() or stdout.strip() or f"exit_code={rc}"
        return _fallback_on_error(f"agy usage --json exited {rc}: {detail[:300]}")

    try:
        groups = parse_agy_usage_output(stdout)
    except Exception as exc:
        return _fallback_on_error(f"Failed to parse agy usage --json output: {exc}")

    cache_payload = {
        "schemaVersion": AGY_USAGE_SCHEMA_VERSION,
        "cli": "agy",
        "cli_home": eff_home,
        "home_key": home_key,
        "captured_at": now_iso,
        "groups": groups,
    }
    _atomic_write_json_fast(cache_path, cache_payload)
    _atomic_write_json_fast(
        status_path,
        {"last_attempt_at": now_iso, "ok": True, "last_error": None},
    )
    # P0-d: record weekly quota observations from refreshed agy groups (deduped)
    agy_samples: list[dict[str, Any]] = []
    for grp in groups:
        if not isinstance(grp, Mapping):
            continue
        wk = grp.get("weekly")
        if not isinstance(wk, Mapping):
            continue
        upct = _clamp_pct(wk.get("used_percent"))
        riso = wk.get("resets_at_iso")
        if upct is None or not isinstance(riso, str) or not riso.strip():
            continue
        agy_samples.append(
            {
                "cli": "agy",
                "account_key": home_key or "default",
                "home_key": home_key or "default",
                "pool_key": _canonical_pool_name("agy", grp.get("id") or grp.get("name")),
                "reset_key": riso.strip(),
                "resets_at_iso": riso.strip(),
                "used_percent": upct,
                "observed_at": now_iso,
                "snapshot_at": now_iso,
                "window": "weekly",
                "source_quality": "direct",
            }
        )
    if agy_samples:
        try:
            record_quota_observations_batch(agy_samples, state_dir=state_dir)
        except Exception:
            pass

    return {
        "ok": True,
        "cli": "agy",
        "available": True,
        "refreshed": True,
        "cli_home": eff_home,
        "home_key": home_key,
        "account_id": ag_acct.get("account_id") if isinstance(ag_acct, Mapping) else None,
        "account_label": ag_acct.get("account_label") if isinstance(ag_acct, Mapping) else None,
        "cache_path": str(cache_path),
        "groups": groups,
        "captured_at": now_iso,
        "age_sec": 0.0,
        "stale": False,
        "last_error": None,
    }


def _fast_claude_statusline_state(
    *,
    profile: Mapping[str, Any],
    cfg_dir: Path,
    claude_settings: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> str:
    """Classify Claude statusLine status without re-loading config or spawning python probes."""
    em = os.environ if env is None else env
    try:
        _, resolved_settings = _resolve_claude_settings_target(
            profile, claude_settings=claude_settings, env=em
        )
    except Exception:
        return "not_installed"
    if not resolved_settings.exists():
        return "not_installed"
    _, _, _, data, read_err = _read_claude_settings_state(resolved_settings)
    if read_err is not None or data is None:
        return "invalid"
    current_sl = data.get("statusLine")
    if current_sl is None:
        return "not_installed"
    ownership_path = cfg_dir / STATUSLINE_INSTALL_FILENAME
    _, own_rec, _ = _read_json_dict_optional(ownership_path)
    ownership_matches_target = (
        isinstance(own_rec, Mapping)
        and isinstance(own_rec.get("resolved_settings_path"), str)
        and _norm_path_key(own_rec["resolved_settings_path"]) == _norm_path_key(resolved_settings)
    )
    cur_sha = _canonical_json_sha256(current_sl)
    if (
        ownership_matches_target
        and isinstance(own_rec, Mapping)
        and own_rec.get("entry_sha256") == cur_sha
    ):
        return "installed"
    if _is_loa_statusline_entry(current_sl):
        return "modified"
    return "foreign"


def _is_pid_alive_fast(pid: int) -> bool:
    if type(pid) is not int or pid <= 0:
        return False
    try:
        if os.name == "nt":
            from .proc_win import PROCESS_ALIVE, inspect_process_liveness

            lstate, _ = inspect_process_liveness(pid, None)
            return lstate == PROCESS_ALIVE
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _agy_refresh_lock_path(
    state_dir: str | Path | None = None,
    *,
    profile: Mapping[str, Any] | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> Path:
    _, _, lock_path, _ = _agy_cache_paths(
        state_dir=state_dir,
        profile=profile,
        config_dir=config_dir,
        env=env,
    )
    return lock_path


def _is_agy_refresh_active(
    state_dir: str | Path | None = None,
    *,
    now_dt: datetime | None = None,
    profile: Mapping[str, Any] | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> bool:
    lock_path = _agy_refresh_lock_path(
        state_dir, profile=profile, config_dir=config_dir, env=env
    )
    exists, parsed, err = _read_json_dict_optional(lock_path)
    if not exists or err is not None or parsed is None:
        return False
    ref_now = now_dt or _utc_now_dt()
    started = _parse_timestamp(parsed.get("started_at"))
    if started is not None and (ref_now - started).total_seconds() > 120.0:
        return False
    pid = parsed.get("pid")
    if type(pid) is int and pid > 0:
        if pid == os.getpid():
            return bool(parsed.get("in_thread"))
        return _is_pid_alive_fast(pid)
    return False


def _spawn_agy_background_refresh(
    *,
    profile: Mapping[str, Any],
    cfg_dir: Path,
    state_dir: Path,
    env: Mapping[str, str],
    runner: Callable[[list[str], dict[str, str], float], Any] | None = None,
) -> bool:
    """Start at most one detached/background agy usage --json refresher under a lockfile."""
    if _is_agy_refresh_active(state_dir, profile=profile, config_dir=cfg_dir, env=env):
        return True

    lock_path = _agy_refresh_lock_path(state_dir, profile=profile, config_dir=cfg_dir, env=env)
    if runner is not None:
        try:
            _atomic_write_json_fast(
                lock_path,
                {
                    "pid": os.getpid(),
                    "in_thread": True,
                    "started_at": _to_utc_iso(_utc_now_dt()),
                },
            )
        except LivePathBlockedError:
            return False

        def _thread_job() -> None:
            try:
                refresh_agy_usage(
                    profile=profile,
                    config_dir=cfg_dir,
                    state_dir=state_dir,
                    env=env,
                    runner=runner,
                )
            finally:
                try:
                    if lock_path.exists():
                        lock_path.unlink()
                except OSError:
                    pass

        t = threading.Thread(target=_thread_job, daemon=True)
        t.start()
        return True

    from .execution import assert_not_claude_executable, resolve_agy_executable

    try:
        agy_exe = resolve_agy_executable(profile, env=env)
        if not agy_exe:
            return False
        assert_not_claude_executable(agy_exe)
    except Exception:
        return False

    try:
        _assert_not_live_write_target(lock_path)
    except LivePathBlockedError:
        return False

    import subprocess

    cmd = [
        sys.executable,
        "-S",
        # usage.py uses relative imports, so the child must enter through hub.py.
        str(Path(__file__).resolve().parent.parent / "hub.py"),
        "--state-dir",
        str(state_dir),
        "--config-dir",
        str(cfg_dir),
        "usage",
        "refresh-agy",
    ]
    child_env = dict(env)
    child_env["LORDOFAGENT_STATE_DIR"] = str(state_dir)
    child_env["LORDOFAGENT_CONFIG_DIR"] = str(cfg_dir)
    kwargs: dict[str, Any] = {
        "env": child_env,
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "close_fds": True,
    }
    if os.name == "nt":
        kwargs["creationflags"] = (
            getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
            | getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        )
    try:
        proc = subprocess.Popen(cmd, **kwargs)
    except OSError:
        return False
    try:
        _atomic_write_json_fast(
            lock_path,
            {
                "pid": proc.pid,
                "in_thread": False,
                "started_at": _to_utc_iso(_utc_now_dt()),
            },
        )
    except (LivePathBlockedError, OSError):
        pass
    return True


# ---------------------------------------------------------------------------
# 7. Per-Task Usage, Subtree Rollups & Weekly Share (CLI Output Only)
# ---------------------------------------------------------------------------


def _new_lookup_budget(*, non_blocking: bool) -> dict[str, Any]:
    max_sec = (
        TASK_BACKFILL_LOOKUP_MAX_SECONDS_NONBLOCKING
        if non_blocking
        else TASK_BACKFILL_LOOKUP_MAX_SECONDS_SYNC
    )
    return {
        "dirs_scanned": 0,
        "entries_scanned": 0,
        "max_dirs": (
            TASK_BACKFILL_LOOKUP_MAX_DIRS_NONBLOCKING
            if non_blocking
            else TASK_BACKFILL_LOOKUP_MAX_DIRS_SYNC
        ),
        "max_entries": (
            TASK_BACKFILL_LOOKUP_MAX_ENTRIES_NONBLOCKING
            if non_blocking
            else TASK_BACKFILL_LOOKUP_MAX_ENTRIES_SYNC
        ),
        "deadline": time.perf_counter() + max_sec,
        "exhausted": False,
    }


def _find_codex_rollout_by_sid(
    sessions_dir: Path,
    native_sid: str,
    *,
    lookup_budget: dict[str, Any] | None = None,
    dir_index: dict[str, dict[str, Any]] | None = None,
    exclude_real_path: str | None = None,
) -> Path | None:
    """Locate a Codex rollout file by session ID using bounded os.scandir (no open).

    Caller MUST enforce privacy consent (`readAccountUsageFiles`) before calling this
    recursive directory lookup.
    """
    if not sessions_dir.is_dir() or not native_sid:
        return None
    clean_sid = native_sid.strip()
    if not clean_sid or "/" in clean_sid or "\\" in clean_sid or ".." in clean_sid:
        return None

    target_exact = f"{clean_sid}.jsonl"
    target_dash = f"-{clean_sid}.jsonl"
    target_under = f"_{clean_sid}.jsonl"

    def _matches_name(name: str) -> bool:
        return clean_sid in name and (
            name.endswith(target_dash)
            or name.endswith(target_under)
            or name == target_exact
        )

    def _is_excluded(fpath: Path) -> bool:
        if not exclude_real_path:
            return False
        try:
            cand_real = os.path.normcase(os.path.realpath(str(fpath)))
        except OSError:
            cand_real = os.path.normcase(os.path.abspath(str(fpath)))
        return cand_real == exclude_real_path

    idx_key = _norm_guard_path(sessions_dir, resolve_real=False)
    cached_idx = dir_index.get(idx_key) if isinstance(dir_index, dict) else None
    if cached_idx is not None:
        for fname, fpath in cached_idx.get("files", ()):
            if _matches_name(fname) and not _is_excluded(fpath):
                return fpath
        if cached_idx.get("complete"):
            return None

    stack: list[Path] = (
        list(cached_idx["remaining_stack"])
        if cached_idx is not None and cached_idx.get("remaining_stack")
        else [sessions_dir]
    )
    indexed_files: list[tuple[str, Path]] = (
        list(cached_idx["files"]) if cached_idx is not None else []
    )
    matches: list[Path] = []
    budget_hit = False

    while stack:
        if lookup_budget is not None:
            if (
                lookup_budget.get("exhausted")
                or int(lookup_budget.get("dirs_scanned", 0)) >= int(lookup_budget.get("max_dirs", 2048))
                or int(lookup_budget.get("entries_scanned", 0)) >= int(lookup_budget.get("max_entries", 20000))
                or time.perf_counter() >= float(lookup_budget.get("deadline", float("inf")))
            ):
                lookup_budget["exhausted"] = True
                budget_hit = True
                break
        cur = stack.pop()
        if lookup_budget is not None:
            lookup_budget["dirs_scanned"] = int(lookup_budget.get("dirs_scanned", 0)) + 1
        try:
            with os.scandir(cur) as it:
                entries = list(it)
        except OSError:
            continue
        entries.sort(key=lambda e: e.name)
        dirs: list[Path] = []
        for entry in entries:
            if lookup_budget is not None:
                lookup_budget["entries_scanned"] = int(lookup_budget.get("entries_scanned", 0)) + 1
            try:
                if entry.is_dir(follow_symlinks=False):
                    dirs.append(Path(entry.path))
                elif entry.is_file(follow_symlinks=False):
                    name = entry.name
                    ep = Path(entry.path)
                    if isinstance(dir_index, dict):
                        indexed_files.append((name, ep))
                    if _matches_name(name) and not _is_excluded(ep):
                        matches.append(ep)
            except OSError:
                continue
        stack.extend(dirs)
        if matches:
            if isinstance(dir_index, dict):
                dir_index[idx_key] = {
                    "files": indexed_files,
                    "remaining_stack": stack,
                    "complete": not stack,
                }
            matches.sort()
            return matches[0]

    if isinstance(dir_index, dict):
        dir_index[idx_key] = {
            "files": indexed_files,
            "remaining_stack": stack,
            "complete": (not stack) and (not budget_hit),
        }
    return None


def _find_agy_transcript_by_sid(
    agy_home: Path,
    native_sid: str,
) -> Path | None:
    """Locate an agy transcript file by conversation ID strictly inside one agy home (O(1) stat, no directory listing)."""
    clean_sid = str(native_sid or "").strip()
    if not clean_sid or "/" in clean_sid or "\\" in clean_sid or ".." in clean_sid:
        return None
    logs_dir = (
        agy_home
        / ".gemini"
        / "antigravity-cli"
        / "brain"
        / clean_sid
        / ".system_generated"
        / "logs"
    )
    for fname in ("transcript_full.jsonl", "transcript.jsonl"):
        cand = logs_dir / fname
        try:
            if cand.is_file():
                return cand
        except OSError:
            continue
    return None


def _path_matches_cli_home(cli: str, cand: Path, expected_home: str | None) -> bool:
    """Return False when cand's inferred CLI home conflicts with expected_home."""
    if not expected_home or not str(expected_home).strip():
        return True
    from .accounts import _infer_home_from_transcript_path, normalize_home_path

    inferred = _infer_home_from_transcript_path(cli, cand)
    if not inferred:
        return True
    return normalize_home_path(inferred) == normalize_home_path(expected_home)


def _resolve_task_transcript_with_reason(
    task: Mapping[str, Any],
    sessions: Mapping[str, Any],
    *,
    default_codex_sessions: Path,
    default_agy_home: Path | None = None,
    strict_home: bool = False,
    allow_broad_discovery: bool = False,
    lookup_budget: dict[str, Any] | None = None,
    dir_index: dict[str, dict[str, Any]] | None = None,
) -> tuple[str, Path | None, str | None]:
    """Resolve a task's transcript path and optional miss reason.

    Direct verified managed paths (task['transcript_path'], sessions[session_key]['transcript_path'],
    and deterministic direct agy brain/<sid> path) always work without account-wide consent.
    Broad recursive filename enumeration under Codex sessions/ runs ONLY when allow_broad_discovery=True
    and is bounded by lookup_budget.
    """
    cli = str(task.get("cli") or "").strip().lower()
    if cli in ("claude_note", "claude_handoff", "note_only"):
        cli = "claude"
    raw_cli_home = task.get("cli_home")
    cli_home_str = (
        raw_cli_home.strip()
        if isinstance(raw_cli_home, str) and raw_cli_home.strip()
        else None
    )

    home_mismatch_seen = False

    def _accept(p: Path) -> Path | None:
        nonlocal home_mismatch_seen
        eff = _resolve_agy_transcript_path(p) if cli == "agy" else p
        if strict_home and cli_home_str and not _path_matches_cli_home(cli, eff, cli_home_str):
            home_mismatch_seen = True
            return None
        return eff

    tpath = task.get("transcript_path")
    if isinstance(tpath, str) and tpath.strip():
        accepted = _accept(Path(tpath.strip()))
        if accepted is not None and (not strict_home or accepted.is_file()):
            return cli, accepted, None

    skey = task.get("session_key")
    if isinstance(skey, str) and skey.strip():
        sess = sessions.get(skey.strip())
        if (
            isinstance(sess, Mapping)
            and isinstance(sess.get("transcript_path"), str)
            and sess["transcript_path"].strip()
        ):
            accepted = _accept(Path(sess["transcript_path"].strip()))
            if accepted is not None and (not strict_home or accepted.is_file()):
                return cli, accepted, None

    if home_mismatch_seen:
        return cli, None, "home_mismatch"

    nsid = task.get("native_session_id")
    if isinstance(nsid, str) and nsid.strip():
        clean_nsid = nsid.strip()
        if cli == "codex":
            if not allow_broad_discovery:
                return cli, None, "discovery_requires_consent"
            if cli_home_str:
                cand = _find_codex_rollout_by_sid(
                    Path(cli_home_str) / "sessions",
                    clean_nsid,
                    lookup_budget=lookup_budget,
                    dir_index=dir_index,
                )
                if cand is not None:
                    return cli, cand, None
                if lookup_budget is not None and lookup_budget.get("exhausted"):
                    return cli, None, "lookup_budget_exhausted"
                if strict_home:
                    return cli, None, "transcript_missing"
            cand = _find_codex_rollout_by_sid(
                default_codex_sessions,
                clean_nsid,
                lookup_budget=lookup_budget,
                dir_index=dir_index,
            )
            if cand is not None:
                return cli, cand, None
            if lookup_budget is not None and lookup_budget.get("exhausted"):
                return cli, None, "lookup_budget_exhausted"
        elif cli == "agy":
            if cli_home_str:
                cand = _find_agy_transcript_by_sid(Path(cli_home_str), clean_nsid)
                if cand is not None:
                    return cli, cand, None
                if strict_home:
                    return cli, None, "transcript_missing"
            if default_agy_home is not None:
                cand = _find_agy_transcript_by_sid(default_agy_home, clean_nsid)
                if cand is not None:
                    return cli, cand, None

    return cli, None, "transcript_missing"


def _resolve_task_transcript(
    task: Mapping[str, Any],
    sessions: Mapping[str, Any],
    *,
    default_codex_sessions: Path,
    default_agy_home: Path | None = None,
    strict_home: bool = False,
    allow_broad_discovery: bool = False,
    lookup_budget: dict[str, Any] | None = None,
    dir_index: dict[str, dict[str, Any]] | None = None,
) -> tuple[str, Path | None]:
    cli, cand, _ = _resolve_task_transcript_with_reason(
        task,
        sessions,
        default_codex_sessions=default_codex_sessions,
        default_agy_home=default_agy_home,
        strict_home=strict_home,
        allow_broad_discovery=allow_broad_discovery,
        lookup_budget=lookup_budget,
        dir_index=dir_index,
    )
    return cli, cand


def _is_confirmed_no_usage_terminal_task(task: Mapping[str, Any]) -> bool:
    """Return True ONLY on positive evidence that a failed/cancelled task never launched a session.

    A completed task or ANY task with a session/transcript reference (even if started_at is missing)
    is NEVER classified as confirmed zero here; missing timestamps stay unknown.
    """
    status = str(task.get("status") or "").strip().lower()
    if status not in _TERMINAL_TASK_STATUSES:
        return False
    has_nsid = isinstance(task.get("native_session_id"), str) and bool(task["native_session_id"].strip())
    has_skey = isinstance(task.get("session_key"), str) and bool(task["session_key"].strip())
    has_tp = isinstance(task.get("transcript_path"), str) and bool(task["transcript_path"].strip())
    if has_nsid or has_skey or has_tp:
        return False
    if status in ("failed", "cancelled"):
        return True
    return False


def _task_backfill_path(state_dir: str | Path | None) -> Path | None:
    if state_dir is None or not str(state_dir).strip():
        return None
    return _usage_dir(state_dir) / TASK_BACKFILL_FILENAME


def _task_backfill_fingerprint(
    task: Mapping[str, Any],
    sessions_raw: Mapping[str, Any] | None = None,
) -> str:
    linked_tp = ""
    if isinstance(sessions_raw, Mapping):
        skey = task.get("session_key")
        if isinstance(skey, str) and skey.strip():
            srec = sessions_raw.get(skey.strip())
            if isinstance(srec, Mapping) and isinstance(srec.get("transcript_path"), str):
                linked_tp = srec["transcript_path"].strip()
    parts = [
        str(task.get(k) or "").strip()
        for k in (
            "status",
            "started_at",
            "ended_at",
            "native_session_id",
            "session_key",
            "transcript_path",
            "cli_home",
        )
    ]
    parts.append(linked_tp)
    return "|".join(parts)


def _direct_candidate_transcript_paths(
    task: Mapping[str, Any],
    sessions_raw: Mapping[str, Any],
    *,
    default_agy_home: Path | None = None,
) -> list[Path]:
    """Return O(1) direct transcript paths for negative-cache stat invalidation (no directory walks)."""
    cli = str(task.get("cli") or "").strip().lower()
    raw_cli_home = task.get("cli_home")
    cli_home_str = (
        raw_cli_home.strip()
        if isinstance(raw_cli_home, str) and raw_cli_home.strip()
        else None
    )
    out: list[Path] = []
    seen: set[str] = set()

    def _add(p: Path) -> None:
        eff = _resolve_agy_transcript_path(p) if cli == "agy" else p
        if cli_home_str and not _path_matches_cli_home(cli, eff, cli_home_str):
            return
        k = _norm_guard_path(eff, resolve_real=False)
        if k not in seen:
            seen.add(k)
            out.append(eff)

    tp = task.get("transcript_path")
    if isinstance(tp, str) and tp.strip():
        _add(Path(tp.strip()))
    skey = task.get("session_key")
    if isinstance(skey, str) and skey.strip():
        srec = sessions_raw.get(skey.strip())
        if isinstance(srec, Mapping) and isinstance(srec.get("transcript_path"), str) and srec["transcript_path"].strip():
            _add(Path(srec["transcript_path"].strip()))
    if cli == "agy":
        nsid = task.get("native_session_id")
        if isinstance(nsid, str) and nsid.strip():
            clean_nsid = nsid.strip()
            if "/" not in clean_nsid and "\\" not in clean_nsid and ".." not in clean_nsid:
                for base_h in (
                    [Path(cli_home_str)] if cli_home_str else ([default_agy_home] if default_agy_home else [])
                ):
                    logs_dir = base_h / ".gemini" / "antigravity-cli" / "brain" / clean_nsid / ".system_generated" / "logs"
                    for fname in ("transcript_full.jsonl", "transcript.jsonl"):
                        _add(logs_dir / fname)
    return out


def _neg_cache_file_changed(
    task: Mapping[str, Any],
    sessions_raw: Mapping[str, Any],
    neg: Mapping[str, Any],
    *,
    default_agy_home: Path | None = None,
) -> bool:
    """Return True if a direct or previously seen transcript path appeared or changed size/mtime."""
    if str(neg.get("reason") or "") == "home_mismatch":
        return False
    prev_path = neg.get("transcript_path")
    prev_size = neg.get("file_size")
    prev_mtime_ns = neg.get("file_mtime_ns")

    if isinstance(prev_path, str) and prev_path.strip():
        p = Path(prev_path.strip())
        try:
            st = p.stat()
            cur_size = int(st.st_size)
            cur_mtime = int(getattr(st, "st_mtime_ns", int(st.st_mtime * 1_000_000_000)))
            if prev_size is None or cur_size != prev_size or cur_mtime != prev_mtime_ns:
                return True
            return False
        except OSError:
            return prev_size is not None

    # No file existed when negative-cached; stat O(1) direct paths to see if transcript appeared
    for cand in _direct_candidate_transcript_paths(
        task, sessions_raw, default_agy_home=default_agy_home
    ):
        try:
            if cand.is_file():
                return True
        except OSError:
            continue
    return False


def _load_task_backfill_store(state_dir: str | Path | None) -> dict[str, Any]:
    """Load <state_dir>/usage/task_backfill.json with file-identity skip cache (0 opens if absent)."""
    empty: dict[str, Any] = {
        "schemaVersion": TASK_BACKFILL_SCHEMA_VERSION,
        "records": {},
        "negative": {},
    }
    bpath = _task_backfill_path(state_dir)
    if bpath is None:
        return empty
    try:
        st = bpath.stat()
    except OSError:
        return empty
    norm_p = _norm_guard_path(bpath, resolve_real=False)
    dev = int(getattr(st, "st_dev", 0))
    ino = int(getattr(st, "st_ino", 0))
    size = int(st.st_size)
    mtime_ns = int(getattr(st, "st_mtime_ns", int(st.st_mtime * 1_000_000_000)))
    cached = _TASK_BACKFILL_CACHE.get(norm_p)
    if (
        cached is not None
        and cached[0] == dev
        and cached[1] == ino
        and cached[2] == size
        and cached[3] == mtime_ns
    ):
        return {
            "schemaVersion": TASK_BACKFILL_SCHEMA_VERSION,
            "records": dict(cached[4].get("records") or {}),
            "negative": dict(cached[4].get("negative") or {}),
        }
    exists, parsed, err = _read_json_dict_optional(bpath)
    if not exists or err is not None or not isinstance(parsed, Mapping):
        return empty
    doc = {
        "schemaVersion": TASK_BACKFILL_SCHEMA_VERSION,
        "records": dict(parsed.get("records") or {})
        if isinstance(parsed.get("records"), Mapping)
        else {},
        "negative": dict(parsed.get("negative") or {})
        if isinstance(parsed.get("negative"), Mapping)
        else {},
    }
    if len(_TASK_BACKFILL_CACHE) > 32:
        _TASK_BACKFILL_CACHE.clear()
    _TASK_BACKFILL_CACHE[norm_p] = (dev, ino, size, mtime_ns, copy.deepcopy(doc))
    return doc


def _save_task_backfill_store(state_dir: str | Path | None, doc: Mapping[str, Any]) -> None:
    bpath = _task_backfill_path(state_dir)
    if bpath is None:
        return
    payload = {
        "schemaVersion": TASK_BACKFILL_SCHEMA_VERSION,
        "records": dict(doc.get("records") or {}),
        "negative": dict(doc.get("negative") or {}),
    }
    try:
        _atomic_write_json_fast(bpath, payload, compact=True)
        st = bpath.stat()
        norm_p = _norm_guard_path(bpath, resolve_real=False)
        _TASK_BACKFILL_CACHE[norm_p] = (
            int(getattr(st, "st_dev", 0)),
            int(getattr(st, "st_ino", 0)),
            int(st.st_size),
            int(getattr(st, "st_mtime_ns", int(st.st_mtime * 1_000_000_000))),
            copy.deepcopy(payload),
        )
    except (OSError, LivePathBlockedError):
        pass


def _compact_token_buckets(
    raw_buckets: Mapping[tuple[int, str], list[int]],
) -> tuple[list[str], list[list[int]]]:
    """Serialize (bucket_start_sec, model) -> [in, cached, cw, out] into compact numeric tuples."""
    if not raw_buckets:
        return [], []
    # Coalesce to 5m buckets if a very long task exceeds TASK_BACKFILL_MAX_BUCKETS_PER_TASK
    step = 60
    unique_ts = {k[0] for k in raw_buckets.keys()}
    if len(unique_ts) > TASK_BACKFILL_MAX_BUCKETS_PER_TASK:
        step = 300
    merged: dict[tuple[int, str], list[int]] = {}
    for (b_ts, m_key), vals in raw_buckets.items():
        k_ts = (b_ts // step) * step
        slot = merged.get((k_ts, m_key))
        if slot is None:
            merged[(k_ts, m_key)] = [int(vals[0]), int(vals[1]), int(vals[2]), int(vals[3])]
        else:
            slot[0] += int(vals[0])
            slot[1] += int(vals[1])
            slot[2] += int(vals[2])
            slot[3] += int(vals[3])
    models = sorted({m_key for _, m_key in merged.keys()})
    m_to_idx = {m: idx for idx, m in enumerate(models)}
    rows = [
        [int(b_ts), m_to_idx[m_key], vals[0], vals[1], vals[2], vals[3]]
        for (b_ts, m_key), vals in sorted(merged.items())
        if (vals[0] + vals[1] + vals[2] + vals[3]) > 0
    ]
    return models, rows


def _export_task_buckets_from_token_buckets(
    bucket_models: Sequence[str],
    token_buckets: Sequence[Sequence[Any]],
    pricing: Mapping[str, Any],
    cli: str,
) -> tuple[list[list[Any]], list[list[Any]], list[list[Any]]]:
    """Compute (buckets_1m, buckets_5m, buckets_15m) from compact per-task token buckets."""
    if not token_buckets:
        return [], [], []
    agg1: dict[int, list[float]] = {}
    agg5: dict[int, list[float]] = {}
    agg15: dict[int, list[float]] = {}
    for row in token_buckets:
        if not isinstance(row, (list, tuple)) or len(row) < 6:
            continue
        b_ts = int(row[0])
        m_idx = int(row[1])
        m_name = str(bucket_models[m_idx]) if 0 <= m_idx < len(bucket_models) else None
        tok = {
            "input": _nonneg_int(row[2]),
            "cached_input": _nonneg_int(row[3]),
            "cache_write": _nonneg_int(row[4]),
            "output": _nonneg_int(row[5]),
        }
        tok["total"] = tok["input"] + tok["cached_input"] + tok["cache_write"] + tok["output"]
        if tok["total"] <= 0:
            continue
        wt_res = compute_weighted_tokens(tok, pricing, cli, m_name)
        wt = float(wt_res["weighted_tokens"])
        usd = wt_res["cost_usd"]
        for step, target in ((60, agg1), (300, agg5), (900, agg15)):
            k = (b_ts // step) * step
            slot = target.get(k)
            if slot is None:
                target[k] = [wt, float(usd) if usd is not None else -1.0]
            else:
                slot[0] += wt
                if usd is None or slot[1] < 0.0:
                    slot[1] = -1.0
                else:
                    slot[1] += float(usd)

    def _fmt(m: Mapping[int, list[float]]) -> list[list[Any]]:
        return [
            [k, round(v[0], 2), round(v[1], 6) if v[1] >= 0.0 else None]
            for k, v in sorted(m.items())
            if v[0] > 0.0
        ]

    return _fmt(agg1), _fmt(agg5), _fmt(agg15)


def _stream_backfill_file(
    cli: str,
    transcript_path: Path,
    task_items: Sequence[tuple[str, Mapping[str, Any]]],
    *,
    now_iso: str,
    sessions_raw: Mapping[str, Any] | None = None,
) -> tuple[dict[str, dict[str, Any]], int, str | None, dict[str, str]]:
    """Single-pass streaming transcript backfill for all tasks sharing one transcript file.

    Returns (backfilled_records, bytes_read, file_err_reason, per_task_miss_reasons).
    Requires positive evidence of measured zero (clean complete file + complete window +
    explicit zero usage or clean in-window session record) before emitting no_usage.
    """
    try:
        st = transcript_path.stat()
        file_size = int(st.st_size)
    except OSError:
        return {}, 0, "transcript_unreadable", {}
    if file_size > TASK_BACKFILL_MAX_FILE_BYTES:
        return {}, 0, "transcript_too_large", {}

    # Build ordered non-overlapping time windows with small boundary slack clamped at neighbor midpoints
    raw_wins: list[dict[str, Any]] = []
    miss_reasons: dict[str, str] = {}
    for tid, trec in task_items:
        s_dt = _parse_timestamp(trec.get("started_at"))
        e_dt = _parse_timestamp(trec.get("ended_at") or trec.get("updated_at"))
        if s_dt is None:
            miss_reasons[tid] = "no_window"
            continue
        s_ts = s_dt.timestamp()
        e_ts = max(s_ts, e_dt.timestamp()) if e_dt is not None else None
        fb_m = (
            trec.get("target_snapshot", {}).get("resolvedModel")
            if isinstance(trec.get("target_snapshot"), Mapping)
            else None
        ) or trec.get("model")
        raw_wins.append(
            {
                "tid": tid,
                "trec": trec,
                "s_ts": s_ts,
                "e_ts": e_ts,
                "complete_window": e_ts is not None,
                "win_s": s_ts - (1.0 if cli == "agy" else 0.5),
                "win_e": (e_ts + 2.0) if e_ts is not None else None,
                "fb_model": str(fb_m).strip() if isinstance(fb_m, str) and fb_m.strip() else None,
                "tokens": _empty_token_bucket(),
                "by_model": {},
                "buckets": {},
                "model_counts": {},
                "saw_in_window_record": False,
                "saw_explicit_zero_usage": False,
            }
        )
    if not raw_wins:
        return {}, 0, None, miss_reasons
    raw_wins.sort(key=lambda w: w["s_ts"])
    for idx in range(1, len(raw_wins)):
        prev = raw_wins[idx - 1]
        cur = raw_wins[idx]
        if prev["e_ts"] is not None and prev["win_e"] is not None:
            if prev["win_e"] > cur["win_s"] and cur["s_ts"] >= prev["e_ts"]:
                mid = 0.5 * (prev["e_ts"] + cur["s_ts"])
                prev["win_e"] = mid
                cur["win_s"] = mid

    def _mark_in_window(ts_sec: float | None, *, explicit_zero: bool = False) -> None:
        if ts_sec is None:
            return
        for w in raw_wins:
            if ts_sec < w["win_s"]:
                continue
            if w["win_e"] is not None and ts_sec > w["win_e"]:
                continue
            w["saw_in_window_record"] = True
            if explicit_zero:
                w["saw_explicit_zero_usage"] = True

    def _credit(ts_sec: float | None, model_key: str | None, step: Mapping[str, int]) -> None:
        if ts_sec is None:
            return
        if step.get("total", 0) <= 0:
            _mark_in_window(ts_sec, explicit_zero=True)
            return
        for w in raw_wins:
            if ts_sec < w["win_s"]:
                continue
            if w["win_e"] is not None and ts_sec > w["win_e"]:
                continue
            w["saw_in_window_record"] = True
            eff_model = model_key or w["fb_model"] or "unknown"
            _add_tokens(w["tokens"], step)
            mb = w["by_model"].setdefault(eff_model, _empty_token_bucket())
            _add_tokens(mb, step)
            w["model_counts"][eff_model] = w["model_counts"].get(eff_model, 0) + step["total"]
            b_ts = (int(ts_sec) // 60) * 60
            bk = (b_ts, eff_model)
            slot = w["buckets"].get(bk)
            if slot is None:
                w["buckets"][bk] = [
                    step["input"],
                    step["cached_input"],
                    step["cache_write"],
                    step["output"],
                ]
            else:
                slot[0] += step["input"]
                slot[1] += step["cached_input"]
                slot[2] += step["cache_write"]
                slot[3] += step["output"]

    bytes_read = 0
    parse_errors = 0
    oversized_lines = 0
    valid_lines = 0
    file_empty = file_size == 0
    try:
        if cli == "agy":
            seen_steps: set[tuple[int, str]] = set()
            with open(transcript_path, "rb") as fh:
                for raw_line in fh:
                    bytes_read += len(raw_line)
                    stripped = raw_line.strip()
                    if not stripped:
                        continue
                    if len(raw_line) > TASK_BACKFILL_MAX_LINE_BYTES:
                        oversized_lines += 1
                        continue
                    looks_complete_obj = stripped.startswith(b"{") and stripped.endswith(b"}")
                    is_planner_line = (b"PLANNER_RESPONSE" in raw_line or b'"MODEL"' in raw_line)
                    needs_parse = (
                        not looks_complete_obj
                        or is_planner_line
                        or b'"created_at"' in raw_line
                        or b'"timestamp"' in raw_line
                    )
                    if not needs_parse:
                        continue
                    try:
                        rec = json.loads(stripped.decode("utf-8", errors="replace"))
                    except json.JSONDecodeError:
                        parse_errors += 1
                        continue
                    if not isinstance(rec, Mapping):
                        parse_errors += 1
                        continue
                    valid_lines += 1
                    rec_ts = _parse_timestamp(rec.get("created_at") or rec.get("timestamp") or rec.get("ts"))
                    if rec_ts is not None:
                        _mark_in_window(rec_ts.timestamp())
                    if is_planner_line:
                        extracted = _extract_agy_planner_step(rec, seen_steps)
                        if extracted is not None:
                            ts_dt, m_key, step = extracted
                            _credit(ts_dt.timestamp() if ts_dt is not None else None, m_key, step)
        elif cli == "codex":
            active_model: str | None = None
            prev_tot: tuple[int, int, int, int, int] | None = None
            saw_token_count = False
            fallback_usage_events: list[tuple[float | None, str | None, dict[str, int]]] = []
            with open(transcript_path, "rb") as fh:
                for raw_line in fh:
                    bytes_read += len(raw_line)
                    stripped = raw_line.strip()
                    if not stripped:
                        continue
                    if len(raw_line) > TASK_BACKFILL_MAX_LINE_BYTES:
                        oversized_lines += 1
                        continue
                    looks_complete_obj = stripped.startswith(b"{") and stripped.endswith(b"}")
                    is_key_line = (
                        b"token_count" in raw_line
                        or b"turn_context" in raw_line
                        or b"session_meta" in raw_line
                        or b"token_usage_record" in raw_line
                        or b"world_state" in raw_line
                    )
                    needs_parse = (
                        not looks_complete_obj
                        or is_key_line
                        or b'"timestamp"' in raw_line
                    )
                    if not needs_parse:
                        continue
                    try:
                        rec = json.loads(stripped.decode("utf-8", errors="replace"))
                    except json.JSONDecodeError:
                        parse_errors += 1
                        continue
                    if not isinstance(rec, Mapping):
                        parse_errors += 1
                        continue
                    valid_lines += 1
                    ts_dt = _parse_timestamp(rec.get("timestamp"))
                    ts_sec = ts_dt.timestamp() if ts_dt is not None else None
                    if ts_sec is not None:
                        _mark_in_window(ts_sec)
                    rm = _extract_codex_model_from_record(rec)
                    if rm:
                        active_model = rm
                    rtype = rec.get("type")
                    payload = rec.get("payload")
                    if not isinstance(payload, Mapping):
                        continue
                    if rtype == "event_msg" and payload.get("type") == "token_count":
                        info = payload.get("info")
                        if not isinstance(info, Mapping):
                            continue
                        tot_tup = _codex_raw_usage_tuple(info.get("total_token_usage"))
                        last_tup = _codex_raw_usage_tuple(info.get("last_token_usage"))
                        if tot_tup is None and last_tup is None:
                            continue
                        saw_token_count = True
                        step_split: dict[str, int] | None = None
                        if tot_tup is not None:
                            if prev_tot is None:
                                step_split = _codex_split_uncached(
                                    *(last_tup if last_tup is not None else tot_tup)
                                )
                            else:
                                diffs = tuple(tot_tup[i] - prev_tot[i] for i in range(5))
                                if diffs[0] >= 0 and diffs[1] >= 0 and diffs[2] >= 0 and diffs[3] >= 0:
                                    step_split = _codex_split_uncached(*diffs)
                                elif last_tup is not None:
                                    step_split = _codex_split_uncached(*last_tup)
                            prev_tot = tot_tup
                        elif last_tup is not None:
                            step_split = _codex_split_uncached(*last_tup)
                        if step_split is not None:
                            _credit(ts_sec, active_model, step_split)
                    elif rtype == "token_usage_record" and not saw_token_count:
                        u_tup = _codex_raw_usage_tuple(payload.get("usage"))
                        if u_tup is not None:
                            fallback_usage_events.append((ts_sec, active_model, _codex_split_uncached(*u_tup)))
            if not saw_token_count and fallback_usage_events:
                for ts_sec, m_key, step_split in fallback_usage_events:
                    _credit(ts_sec, m_key, step_split)
        elif cli == "claude":
            # Scan once for structural integrity + in-window records, then reuse dedup parser per window
            with open(transcript_path, "rb") as fh:
                for raw_line in fh:
                    stripped = raw_line.strip()
                    if not stripped:
                        continue
                    if len(raw_line) > TASK_BACKFILL_MAX_LINE_BYTES:
                        oversized_lines += 1
                        continue
                    try:
                        rec = json.loads(stripped.decode("utf-8", errors="replace"))
                    except json.JSONDecodeError:
                        parse_errors += 1
                        continue
                    if not isinstance(rec, Mapping):
                        parse_errors += 1
                        continue
                    valid_lines += 1
                    ts_dt = _parse_timestamp(rec.get("timestamp") or rec.get("created_at"))
                    if ts_dt is not None:
                        _mark_in_window(ts_dt.timestamp())
            for w in raw_wins:
                parsed_cl = parse_claude_transcript_tokens(
                    transcript_path,
                    started_at=datetime.fromtimestamp(w["win_s"], tz=timezone.utc),
                    ended_at=datetime.fromtimestamp(w["win_e"], tz=timezone.utc) if w["win_e"] is not None else None,
                    fallback_model=w["fb_model"],
                )
                w["tokens"] = parsed_cl["tokens"]
                w["by_model"] = parsed_cl["by_model"]
            bytes_read = file_size
    except OSError:
        return {}, bytes_read, "transcript_unreadable", miss_reasons

    file_clean = (not file_empty) and (parse_errors == 0) and (oversized_lines == 0) and (valid_lines > 0)
    out_records: dict[str, dict[str, Any]] = {}
    for w in raw_wins:
        tid = w["tid"]
        trec = w["trec"]
        norm_tok = normalize_usage_tokens(w["tokens"])
        t_status = str(trec.get("status") or "").strip().lower()
        if norm_tok["total"] > 0:
            obs_q = "backfilled"
        elif (
            file_clean
            and w["complete_window"]
            and (
                w["saw_explicit_zero_usage"]
                or (t_status in ("failed", "cancelled", "taken_over") and w["saw_in_window_record"])
            )
        ):
            obs_q = "no_usage"
        else:
            if not file_clean:
                miss_reasons[tid] = "transcript_truncated"
            elif not w["complete_window"]:
                miss_reasons[tid] = "incomplete_window"
            else:
                miss_reasons[tid] = "no_events_in_window"
            continue
        dominant_model: str | None = None
        if w["model_counts"]:
            dominant_model = max(w["model_counts"].items(), key=lambda kv: kv[1])[0]
        elif w["by_model"]:
            dominant_model = next(iter(sorted(w["by_model"].keys())))
        else:
            dominant_model = w["fb_model"]
        b_models, b_rows = _compact_token_buckets(w["buckets"])
        rec_obj: dict[str, Any] = {
            "schemaVersion": TASK_USAGE_SCHEMA_VERSION,
            "task_id": tid,
            "cli": cli,
            "model": dominant_model,
            "tokens": norm_tok,
            "by_model": {
                str(mk): normalize_usage_tokens(mv)
                for mk, mv in sorted(w["by_model"].items())
                if normalize_usage_tokens(mv)["total"] > 0
            },
            "bucket_models": b_models,
            "token_buckets_1m": b_rows,
            "frozen": True,
            "backfilled": True,
            "source": "transcript_backfill",
            "transcript_path": str(transcript_path),
            "observation_quality": obs_q,
            "baseline_uncertain": False,
            "captured_at": now_iso,
            "quota_start": None,
            "quota_end": None,
            "task_fingerprint": _task_backfill_fingerprint(trec, sessions_raw=sessions_raw),
        }
        out_records[tid] = rec_obj
    return out_records, bytes_read, None, miss_reasons


def _backfill_missing_task_usage(
    *,
    tasks_raw: Mapping[str, Any],
    sessions_raw: Mapping[str, Any],
    frozen_by_tid: Mapping[str, dict[str, Any] | None],
    state_dir: Path,
    default_codex_sessions: Path,
    default_agy_home: Path | None,
    now_dt: datetime,
    non_blocking: bool = False,
    allow_account_files: bool = False,
) -> tuple[dict[str, dict[str, Any]], dict[str, Any]]:
    """Bounded, incremental, consent-aware transcript backfill for finished tasks lacking usage."""
    stats: dict[str, Any] = {
        "candidates": 0,
        "cache_hits": 0,
        "negative_hits": 0,
        "processed": 0,
        "backfilled_positive": 0,
        "backfilled_zero": 0,
        "negative_cached": 0,
        "files_read": 0,
        "bytes_read": 0,
        "deferred": 0,
        "skipped_locked": False,
        "lookup_dirs_scanned": 0,
        "lookup_entries_scanned": 0,
        "lookup_budget_exhausted": False,
        "consent_blocked_discoveries": 0,
    }
    if not tasks_raw:
        return {}, stats

    # Collect finished tasks lacking executor-observed usage that reference a session/transcript
    candidates: list[tuple[str, str, Mapping[str, Any], str]] = []
    for tid, trec in sorted(tasks_raw.items()):
        if not isinstance(trec, Mapping):
            continue
        if trec.get("kind") == "native_subagent" or trec.get("is_native_subagent"):
            continue
        raw_cli = str(trec.get("cli") or "").strip().lower()
        if raw_cli in ("claude_note", "claude_handoff", "note_only"):
            continue
        if raw_cli not in VALID_PRICING_PROVIDERS:
            continue
        t_status = str(trec.get("status") or "").strip().lower()
        if t_status not in _TERMINAL_TASK_STATUSES:
            continue
        if frozen_by_tid.get(str(tid)) is not None:
            continue
        if _is_confirmed_no_usage_terminal_task(trec):
            continue
        has_ref = bool(
            (isinstance(trec.get("transcript_path"), str) and trec["transcript_path"].strip())
            or (isinstance(trec.get("session_key"), str) and trec["session_key"].strip())
            or (isinstance(trec.get("native_session_id"), str) and trec["native_session_id"].strip())
        )
        if not has_ref:
            continue
        candidates.append((str(tid), raw_cli, trec, _task_backfill_fingerprint(trec, sessions_raw=sessions_raw)))

    if not candidates:
        return {}, stats

    stats["candidates"] = len(candidates)
    store_doc = _load_task_backfill_store(state_dir)
    records_map: dict[str, Any] = store_doc["records"]
    negative_map: dict[str, Any] = store_doc["negative"]
    now_sec = now_dt.timestamp()

    resolved_records: dict[str, dict[str, Any]] = {}
    pending: list[tuple[str, str, Mapping[str, Any], str, int]] = []
    for tid, cli, trec, fp in candidates:
        existing = records_map.get(tid)
        if isinstance(existing, Mapping) and existing.get("task_fingerprint") == fp:
            resolved_records[tid] = dict(existing)
            stats["cache_hits"] += 1
            continue
        neg = negative_map.get(tid)
        prev_attempts = 0
        if isinstance(neg, Mapping) and neg.get("fingerprint") == fp:
            prev_reason = str(neg.get("reason") or "")
            prev_attempts = int(neg.get("attempts") or 1)
            prev_checked_at = float(neg.get("checked_at") or 0.0)
            prev_consent = bool(neg.get("allow_discovery", False))
            consent_upgraded = (
                bool(allow_account_files)
                and not prev_consent
                and prev_reason in ("discovery_requires_consent", "transcript_missing", "lookup_budget_exhausted")
            )
            file_changed = _neg_cache_file_changed(
                trec, sessions_raw, neg, default_agy_home=default_agy_home
            )
            retryable_reason = prev_reason in (
                "transcript_missing",
                "transcript_unreadable",
                "transcript_truncated",
                "no_events_in_window",
                "lookup_budget_exhausted",
            )
            ttl_sec = min(3600.0, TASK_BACKFILL_NEG_RETRY_BASE_SEC * (2 ** max(0, prev_attempts - 1)))
            ttl_expired = (
                retryable_reason
                and prev_attempts < TASK_BACKFILL_MAX_RETRIES
                and (now_sec - prev_checked_at) >= ttl_sec
            )
            if file_changed or consent_upgraded:
                prev_attempts = 0
            elif not ttl_expired:
                stats["negative_hits"] += 1
                continue
        pending.append((tid, cli, trec, fp, prev_attempts))

    if not pending:
        return resolved_records, stats

    lock_path = _usage_dir(state_dir) / TASK_BACKFILL_LOCK_FILENAME
    if not _acquire_nonblocking_lock(lock_path, now_dt):
        stats["skipped_locked"] = True
        stats["deferred"] = len(pending)
        return resolved_records, stats

    dirty = False
    try:
        now_iso = _to_utc_iso(now_dt)
        by_file: dict[tuple[str, str], list[tuple[str, Mapping[str, Any], str, int]]] = {}
        file_newest_ts: dict[tuple[str, str], float] = {}
        lookup_budget = _new_lookup_budget(non_blocking=bool(non_blocking))
        dir_index: dict[str, dict[str, Any]] = {}

        for p_idx, (tid, cli, trec, fp, prev_att) in enumerate(pending):
            # Missing start time -> incomplete window, stay unknown without scanning/opening files
            if _parse_timestamp(trec.get("started_at")) is None:
                negative_map[tid] = {
                    "fingerprint": fp,
                    "reason": "no_window",
                    "checked_at": now_sec,
                    "attempts": prev_att + 1,
                    "transcript_path": None,
                    "file_size": None,
                    "file_mtime_ns": None,
                    "allow_discovery": bool(allow_account_files),
                }
                records_map.pop(tid, None)
                stats["negative_cached"] += 1
                dirty = True
                continue

            _, tpath, miss_reason = _resolve_task_transcript_with_reason(
                trec,
                sessions_raw,
                default_codex_sessions=default_codex_sessions,
                default_agy_home=default_agy_home,
                strict_home=True,
                allow_broad_discovery=bool(allow_account_files),
                lookup_budget=lookup_budget,
                dir_index=dir_index,
            )
            if miss_reason == "lookup_budget_exhausted":
                stats["lookup_budget_exhausted"] = True
                stats["deferred"] += len(pending) - p_idx
                break
            if tpath is None or not tpath.is_file():
                eff_reason = miss_reason or "transcript_missing"
                if eff_reason == "discovery_requires_consent":
                    stats["consent_blocked_discoveries"] += 1
                negative_map[tid] = {
                    "fingerprint": fp,
                    "reason": eff_reason,
                    "checked_at": now_sec,
                    "attempts": prev_att + 1,
                    "transcript_path": None,
                    "file_size": None,
                    "file_mtime_ns": None,
                    "allow_discovery": bool(allow_account_files),
                }
                records_map.pop(tid, None)
                stats["negative_cached"] += 1
                dirty = True
                continue
            fkey = (cli, str(tpath))
            by_file.setdefault(fkey, []).append((tid, trec, fp, prev_att))
            edt = _parse_timestamp(trec.get("ended_at") or trec.get("updated_at") or trec.get("started_at"))
            ets = edt.timestamp() if edt is not None else 0.0
            if ets > file_newest_ts.get(fkey, -1.0):
                file_newest_ts[fkey] = ets

        stats["lookup_dirs_scanned"] = int(lookup_budget.get("dirs_scanned", 0))
        stats["lookup_entries_scanned"] = int(lookup_budget.get("entries_scanned", 0))

        # Process newest files first within bounded cycle budget
        ordered_groups = sorted(
            by_file.items(),
            key=lambda kv: file_newest_ts.get(kv[0], 0.0),
            reverse=True,
        )
        max_bytes = (
            TASK_BACKFILL_MAX_CYCLE_BYTES_NONBLOCKING
            if non_blocking
            else TASK_BACKFILL_MAX_CYCLE_BYTES_SYNC
        )
        max_sec = TASK_BACKFILL_MAX_CYCLE_SECONDS_NONBLOCKING if non_blocking else None
        t_start = time.perf_counter()

        for idx, ((cli, path_str), group_items) in enumerate(ordered_groups):
            p = Path(path_str)
            try:
                pst = p.stat()
                fsize = int(pst.st_size)
                fmtime_ns = int(getattr(pst, "st_mtime_ns", int(pst.st_mtime * 1_000_000_000)))
            except OSError:
                fsize = 0
                fmtime_ns = None
            if stats["files_read"] > 0:
                elapsed = time.perf_counter() - t_start
                if (stats["bytes_read"] + fsize) > max_bytes or (max_sec is not None and elapsed >= max_sec):
                    stats["deferred"] += sum(len(g[1]) for g in ordered_groups[idx:])
                    break

            res_map, b_read, err_reason, per_task_misses = _stream_backfill_file(
                cli,
                p,
                [(tid, trec) for tid, trec, _, _ in group_items],
                now_iso=now_iso,
                sessions_raw=sessions_raw,
            )
            stats["files_read"] += 1
            stats["bytes_read"] += b_read
            if err_reason is not None:
                for tid, _, fp, prev_att in group_items:
                    negative_map[tid] = {
                        "fingerprint": fp,
                        "reason": err_reason,
                        "checked_at": now_sec,
                        "attempts": prev_att + 1,
                        "transcript_path": path_str,
                        "file_size": fsize,
                        "file_mtime_ns": fmtime_ns,
                        "allow_discovery": bool(allow_account_files),
                    }
                    records_map.pop(tid, None)
                    stats["negative_cached"] += 1
                    dirty = True
                continue

            for tid, trec, fp, prev_att in group_items:
                rec = res_map.get(tid)
                if rec is None:
                    neg_reason = per_task_misses.get(tid) or (
                        "no_events_in_window"
                        if _parse_timestamp(trec.get("started_at")) is not None
                        else "no_window"
                    )
                    negative_map[tid] = {
                        "fingerprint": fp,
                        "reason": neg_reason,
                        "checked_at": now_sec,
                        "attempts": prev_att + 1,
                        "transcript_path": path_str,
                        "file_size": fsize,
                        "file_mtime_ns": fmtime_ns,
                        "allow_discovery": bool(allow_account_files),
                    }
                    records_map.pop(tid, None)
                    stats["negative_cached"] += 1
                    dirty = True
                    continue
                records_map[tid] = rec
                negative_map.pop(tid, None)
                resolved_records[tid] = rec
                stats["processed"] += 1
                if rec.get("observation_quality") == "backfilled":
                    stats["backfilled_positive"] += 1
                else:
                    stats["backfilled_zero"] += 1
                dirty = True

        if dirty:
            _save_task_backfill_store(state_dir, store_doc)
    finally:
        _release_lock_quiet(lock_path)

    return resolved_records, stats


def _empty_normalized_tokens() -> dict[str, int]:
    return {
        "input": 0,
        "cached": 0,
        "cached_input": 0,
        "cache_write": 0,
        "output": 0,
        "reasoning": 0,
        "total": 0,
    }


def normalize_usage_tokens(raw_tokens: Mapping[str, Any] | None) -> dict[str, int]:
    """Normalize token dict with both 'cached' and backwards-compatible 'cached_input' aliases."""
    if not isinstance(raw_tokens, Mapping):
        return _empty_normalized_tokens()
    in_tok = _nonneg_int(
        raw_tokens.get("input")
        if raw_tokens.get("input") is not None
        else raw_tokens.get("input_tokens")
    )
    cached_raw = (
        raw_tokens.get("cached")
        if raw_tokens.get("cached") is not None
        else (
            raw_tokens.get("cached_input")
            if raw_tokens.get("cached_input") is not None
            else (
                raw_tokens.get("cached_input_tokens")
                if raw_tokens.get("cached_input_tokens") is not None
                else (
                    raw_tokens.get("cache_read_tokens")
                    if raw_tokens.get("cache_read_tokens") is not None
                    else raw_tokens.get("cache_read_input_tokens")
                )
            )
        )
    )
    cached_tok = _nonneg_int(cached_raw)
    write_raw = (
        raw_tokens.get("cache_write")
        if raw_tokens.get("cache_write") is not None
        else (
            raw_tokens.get("cache_write_input_tokens")
            if raw_tokens.get("cache_write_input_tokens") is not None
            else (
                raw_tokens.get("cache_write_tokens")
                if raw_tokens.get("cache_write_tokens") is not None
                else raw_tokens.get("cache_creation_input_tokens")
            )
        )
    )
    write_tok = _nonneg_int(write_raw)
    out_tok = _nonneg_int(
        raw_tokens.get("output")
        if raw_tokens.get("output") is not None
        else raw_tokens.get("output_tokens")
    )
    reason_raw = (
        raw_tokens.get("reasoning")
        if raw_tokens.get("reasoning") is not None
        else (
            raw_tokens.get("reasoning_output_tokens")
            if raw_tokens.get("reasoning_output_tokens") is not None
            else (
                raw_tokens.get("reasoning_tokens")
                if raw_tokens.get("reasoning_tokens") is not None
                else raw_tokens.get("thoughts_tokens")
            )
        )
    )
    reason_tok = _nonneg_int(reason_raw)
    total_tok = in_tok + cached_tok + write_tok + out_tok
    return {
        "input": in_tok,
        "cached": cached_tok,
        "cached_input": cached_tok,
        "cache_write": write_tok,
        "output": out_tok,
        "reasoning": reason_tok,
        "total": total_tok,
    }


def _canonical_pool_name(
    cli: str,
    raw_pool: Any,
    *,
    model: str | None = None,
) -> str:
    clean_cli = str(cli or "").strip().lower()
    if isinstance(raw_pool, str) and raw_pool.strip():
        low = raw_pool.strip().lower()
        if clean_cli == "agy":
            if "claude" in low or "gpt" in low:
                return "claude_gpt"
            if "gemini" in low:
                return "gemini"
        return low
    if clean_cli == "codex":
        return "codex"
    if clean_cli == "agy":
        m_low = str(model or "").strip().lower()
        if "claude" in m_low or "gpt" in m_low:
            return "claude_gpt"
        return "gemini"
    return "default"


def normalize_quota_reading(
    raw: Mapping[str, Any] | None,
    *,
    cli: str = "",
    model: str | None = None,
) -> dict[str, Any] | None:
    """Normalize a per-task quota_start/quota_end object, preserving observation & window metadata."""
    if not isinstance(raw, Mapping):
        return None

    selected: Mapping[str, Any] = raw
    pools_map = raw.get("pools")
    if isinstance(pools_map, Mapping) and pools_map and raw.get("used_percent") is None:
        target_pool = _canonical_pool_name(cli, raw.get("pool"), model=model)
        if target_pool in pools_map and isinstance(pools_map[target_pool], Mapping):
            selected = pools_map[target_pool]

    used_pct = _clamp_pct(
        selected.get("used_percent")
        if selected.get("used_percent") is not None
        else selected.get("used_percentage")
    )
    if used_pct is None:
        rem = selected.get("remaining_fraction")
        if isinstance(rem, (int, float)) and not isinstance(rem, bool) and math.isfinite(float(rem)):
            used_pct = round(max(0.0, min(100.0, 100.0 * (1.0 - float(rem)))), 2)
    if used_pct is None:
        return None

    raw_pool = selected.get("pool") or raw.get("pool") or selected.get("limit_id") or raw.get("limit_id")
    pool = _canonical_pool_name(cli, raw_pool, model=model)
    reset_val = (
        selected.get("resets_at_iso")
        if selected.get("resets_at_iso") is not None
        else (
            selected.get("resets_at")
            if selected.get("resets_at") is not None
            else (
                selected.get("reset_time")
                if selected.get("reset_time") is not None
                else (
                    raw.get("resets_at_iso")
                    if raw.get("resets_at_iso") is not None
                    else (raw.get("resets_at") if raw.get("resets_at") is not None else raw.get("reset_time"))
                )
            )
        )
    )
    _, resets_iso = _normalize_resets_at(reset_val)

    obs_raw = (
        selected.get("observed_at")
        if selected.get("observed_at") is not None
        else (
            raw.get("observed_at")
            if raw.get("observed_at") is not None
            else (
                selected.get("snapshot_at")
                if selected.get("snapshot_at") is not None
                else (
                    raw.get("snapshot_at")
                    if raw.get("snapshot_at") is not None
                    else (selected.get("captured_at") if selected.get("captured_at") is not None else raw.get("captured_at"))
                )
            )
        )
    )
    obs_dt = _parse_timestamp(obs_raw)
    obs_iso = _to_utc_iso(obs_dt) if obs_dt is not None else None

    raw_wmin = selected.get("window_minutes") if selected.get("window_minutes") is not None else raw.get("window_minutes")
    wmin = int(raw_wmin) if isinstance(raw_wmin, int) and not isinstance(raw_wmin, bool) else None
    raw_win = selected.get("window") if selected.get("window") is not None else raw.get("window")
    raw_is_weekly = selected.get("is_weekly") if selected.get("is_weekly") is not None else raw.get("is_weekly")

    norm_window: str | None = None
    is_weekly: bool | None = raw_is_weekly if isinstance(raw_is_weekly, bool) else None
    if isinstance(raw_win, str) and raw_win.strip():
        norm_window = _normalize_agy_window_name(raw_win)
    elif wmin == 10080:
        norm_window = "weekly"
        if is_weekly is None:
            is_weekly = True
    elif wmin == 300:
        norm_window = "5h"
        if is_weekly is None:
            is_weekly = False
    elif is_weekly is True:
        norm_window = "weekly"
    elif is_weekly is False:
        norm_window = "non_weekly"
    if norm_window == "weekly" and is_weekly is None:
        is_weekly = True
    elif norm_window in ("5h", "non_weekly") and is_weekly is None:
        is_weekly = False

    sq_raw = selected.get("source_quality") or raw.get("source_quality")
    source_quality = str(sq_raw).strip() if isinstance(sq_raw, str) and sq_raw.strip() else None
    hk_raw = selected.get("home_key") or raw.get("home_key")
    home_key = str(hk_raw).strip() if isinstance(hk_raw, str) and hk_raw.strip() else None

    out: dict[str, Any] = {
        "pool": pool,
        "used_percent": round(float(used_pct), 4),
        "resets_at_iso": resets_iso,
    }
    if obs_iso is not None:
        out["observed_at"] = obs_iso
    if norm_window is not None:
        out["window"] = norm_window
    if is_weekly is not None:
        out["is_weekly"] = is_weekly
    if wmin is not None:
        out["window_minutes"] = wmin
    if source_quality is not None:
        out["source_quality"] = source_quality
    if home_key is not None:
        out["home_key"] = home_key
    return out


def resolve_task_dir_from_record(
    task: Mapping[str, Any],
    *,
    state_dir: str | Path | None = None,
) -> Path | None:
    """Resolve task artifact directory from result_path/log_path/brief_path or state_dir."""
    clean_tid = str(task.get("task_id") or "").strip()
    for field in ("result_path", "log_path", "brief_path"):
        raw = task.get(field)
        if not isinstance(raw, str) or not raw.strip():
            continue
        p = Path(raw.strip())
        parent = p.parent
        if parent.name == clean_tid or parent.name.lower() != "task_logs":
            return parent
    if clean_tid and state_dir is not None and str(state_dir).strip():
        sdir = Path(str(state_dir).strip()).expanduser().resolve()
        cand = sdir.parent / "tasks" / clean_tid
        if cand.is_dir():
            return cand
    return None


def _candidate_usage_files_for_task(
    task: Mapping[str, Any],
    *,
    task_dir: str | Path | None = None,
    state_dir: str | Path | None = None,
) -> list[tuple[Path, bool]]:
    """Return ordered (path, strict_tid_check) candidates for a task's usage.json."""
    clean_tid = str(task.get("task_id") or "").strip()
    candidates: list[tuple[Path, bool]] = []
    seen: set[str] = set()

    def _add(p: Path, strict: bool) -> None:
        key = _norm_guard_path(p, resolve_real=False)
        if key not in seen:
            seen.add(key)
            candidates.append((p, strict))

    if task_dir is not None and str(task_dir).strip():
        tdir = Path(str(task_dir).strip())
        _add(tdir / "usage.json", False)

    for field in ("result_path", "log_path", "brief_path"):
        raw = task.get(field)
        if not isinstance(raw, str) or not raw.strip():
            continue
        p = Path(raw.strip())
        parent = p.parent
        if parent.name.lower() == "task_logs":
            if clean_tid:
                _add(parent / f"{clean_tid}.usage.json", True)
            if p.stem:
                stem_base = p.stem[:-7] if p.stem.endswith(".result") else p.stem
                _add(parent / f"{stem_base}.usage.json", bool(clean_tid))
        else:
            strict = bool(clean_tid and parent.name != clean_tid)
            _add(parent / "usage.json", strict)

    if clean_tid and state_dir is not None and str(state_dir).strip():
        sdir = Path(str(state_dir).strip()).expanduser().resolve()
        _add(sdir / USAGE_SUBDIR / "tasks" / f"{clean_tid}.json", True)
        _add(sdir.parent / "tasks" / clean_tid / "usage.json", False)

    return candidates


def _task_usage_neg_cache_path(state_dir: str | Path | None) -> Path | None:
    if state_dir is None or not str(state_dir).strip():
        return None
    return Path(str(state_dir).strip()).expanduser().resolve() / USAGE_SUBDIR / TASK_USAGE_NEG_CACHE_FILENAME


def _task_usage_neg_cache_key(
    task: Mapping[str, Any],
    candidates: list[tuple[Path, bool]],
) -> str:
    tid = str(task.get("task_id") or "").strip()
    status = str(task.get("status") or "").strip().lower()
    updated = str(task.get("updated_at") or "").strip()
    ended = str(task.get("ended_at") or "").strip()
    c_str = "|".join(_norm_guard_path(p, resolve_real=False) for p, _ in candidates)
    return f"{tid}|{status}|{updated}|{ended}|{c_str}"


def _load_task_usage_neg_cache_disk(state_dir: str | Path | None) -> dict[str, float]:
    cpath = _task_usage_neg_cache_path(state_dir)
    if cpath is None:
        return {}
    exists, parsed, err = _read_json_dict_optional(cpath)
    if not exists or err is not None or not isinstance(parsed, Mapping):
        return {}
    entries = parsed.get("entries")
    if not isinstance(entries, Mapping):
        return {}
    out: dict[str, float] = {}
    for k, v in entries.items():
        if isinstance(k, str) and isinstance(v, (int, float)) and math.isfinite(float(v)):
            out[k] = float(v)
    return out


def _save_task_usage_neg_cache_disk(
    state_dir: str | Path | None,
    entries: Mapping[str, float],
    now_sec: float,
) -> None:
    cpath = _task_usage_neg_cache_path(state_dir)
    if cpath is None:
        return
    # Prune expired entries and cap size to 2,000 entries
    fresh = [
        (k, float(v))
        for k, v in entries.items()
        if isinstance(k, str) and (now_sec - float(v)) < TASK_USAGE_NEG_CACHE_TTL_SECONDS
    ]
    fresh.sort(key=lambda item: item[1], reverse=True)
    kept = dict(fresh[:2000])
    try:
        _atomic_write_json_fast(
            cpath,
            {"schemaVersion": 1, "updated_at": now_sec, "entries": kept},
        )
    except (OSError, LivePathBlockedError):
        pass


def invalidate_task_usage_cache(
    task_id: str | None = None,
    *,
    state_dir: str | Path | None = None,
) -> None:
    """Invalidate negative task-usage discovery cache and shared normalized task usage cache."""
    _NORMALIZED_TASK_USAGE_CACHE.clear()
    clean_tid = str(task_id or "").strip()
    norm_sd = _norm_guard_path(Path(str(state_dir)), resolve_real=False) if state_dir else None
    if not clean_tid and norm_sd is None:
        _TASK_USAGE_NEG_CACHE.clear()
        return
    to_del = [
        k
        for k in list(_TASK_USAGE_NEG_CACHE.keys())
        if (norm_sd is None or k[0] == norm_sd)
        and (not clean_tid or k[1].startswith(f"{clean_tid}|"))
    ]
    for k in to_del:
        _TASK_USAGE_NEG_CACHE.pop(k, None)
    if state_dir is not None and clean_tid:
        disk = _load_task_usage_neg_cache_disk(state_dir)
        changed = False
        for dk in list(disk.keys()):
            if dk.startswith(f"{clean_tid}|"):
                disk.pop(dk, None)
                changed = True
        if changed:
            _save_task_usage_neg_cache_disk(state_dir, disk, time.time())


def read_task_usage_record(
    task: Mapping[str, Any],
    *,
    task_dir: str | Path | None = None,
    state_dir: str | Path | None = None,
    neg_cache: dict[str, float] | None = None,
    neg_cache_dirty: list[bool] | None = None,
    now_sec: float | None = None,
) -> dict[str, Any] | None:
    """Read frozen usage from task['usage'] or <task_dir>/usage.json (NEVER scans transcripts)."""
    clean_tid = str(task.get("task_id") or "").strip()
    inline = task.get("usage")
    if isinstance(inline, Mapping) and (
        isinstance(inline.get("tokens"), Mapping) or inline.get("frozen") is True
    ):
        out = copy.deepcopy(dict(inline))
        # Audit §14.1: agy executor commits task finish before its optional post-finish
        # quota_end probe updates <task_dir>/usage.json. Backfill quota_end cleanly when
        # quota_start was captured and quota_end is still None.
        if out.get("quota_start") is not None and out.get("quota_end") is None:
            for cand_path, strict in _candidate_usage_files_for_task(
                task, task_dir=task_dir, state_dir=state_dir
            ):
                exists, parsed, err = _read_json_dict_optional(cand_path)
                if not exists or err is not None or parsed is None:
                    continue
                file_tid = str(parsed.get("task_id") or "").strip()
                if strict and clean_tid and file_tid != clean_tid:
                    continue
                if parsed.get("quota_end") is not None:
                    out["quota_end"] = copy.deepcopy(parsed["quota_end"])
                break
        return out

    candidates = _candidate_usage_files_for_task(
        task, task_dir=task_dir, state_dir=state_dir
    )
    if not candidates:
        return None

    t_status = str(task.get("status") or "").strip().lower()
    use_neg = t_status in _TERMINAL_TASK_STATUSES and task_dir is None
    eff_now = float(now_sec) if now_sec is not None else time.time()
    norm_sd = _norm_guard_path(Path(str(state_dir)), resolve_real=False) if state_dir else ""
    neg_key = _task_usage_neg_cache_key(task, candidates) if use_neg else ""

    if use_neg and neg_key:
        cached_ts = _TASK_USAGE_NEG_CACHE.get((norm_sd, neg_key))
        if cached_ts is None and neg_cache is not None:
            cached_ts = neg_cache.get(neg_key)
            if cached_ts is not None:
                _TASK_USAGE_NEG_CACHE[(norm_sd, neg_key)] = cached_ts
        if cached_ts is not None and (eff_now - cached_ts) < TASK_USAGE_NEG_CACHE_TTL_SECONDS:
            return None

    for cand_path, strict in candidates:
        exists, parsed, err = _read_json_dict_optional(cand_path)
        if not exists or err is not None or parsed is None:
            continue
        file_tid = str(parsed.get("task_id") or "").strip()
        if strict and clean_tid and file_tid and file_tid != clean_tid:
            continue
        if strict and clean_tid and not file_tid:
            continue
        if use_neg and neg_key:
            _TASK_USAGE_NEG_CACHE.pop((norm_sd, neg_key), None)
            if neg_cache is not None and neg_key in neg_cache:
                neg_cache.pop(neg_key, None)
                if neg_cache_dirty is not None:
                    neg_cache_dirty[0] = True
        return parsed

    if use_neg and neg_key:
        _TASK_USAGE_NEG_CACHE[(norm_sd, neg_key)] = eff_now
        if len(_TASK_USAGE_NEG_CACHE) > 4096:
            _TASK_USAGE_NEG_CACHE.clear()
        if neg_cache is not None:
            neg_cache[neg_key] = eff_now
            if neg_cache_dirty is not None:
                neg_cache_dirty[0] = True

    return None


def freeze_task_usage_record(
    task_record: dict[str, Any],
    task_dir: str | Path | None = None,
    *,
    state_dir: str | Path | None = None,
    now: datetime | str | int | float | None = None,
) -> dict[str, Any] | None:
    """Freeze <task_dir>/usage.json (or existing usage) onto task_record['usage'] cleanly."""
    if not isinstance(task_record, dict):
        return None
    tid = str(task_record.get("task_id") or "").strip()
    if tid:
        invalidate_task_usage_cache(tid, state_dir=state_dir)
    raw = read_task_usage_record(task_record, task_dir=task_dir, state_dir=state_dir)
    if raw is None:
        return None

    cli = str(raw.get("cli") or task_record.get("cli") or "").strip().lower()
    raw_model = (
        raw.get("model")
        or task_record.get("model")
        or (
            task_record.get("target_snapshot", {}).get("resolvedModel")
            if isinstance(task_record.get("target_snapshot"), Mapping)
            else None
        )
    )
    model = str(raw_model).strip() if isinstance(raw_model, str) and raw_model.strip() else None
    tokens = normalize_usage_tokens(
        raw.get("tokens") if isinstance(raw.get("tokens"), Mapping) else raw
    )
    q_start = normalize_quota_reading(raw.get("quota_start"), cli=cli, model=model)
    q_end = normalize_quota_reading(raw.get("quota_end"), cli=cli, model=model)
    cap_iso = raw.get("captured_at") if isinstance(raw.get("captured_at"), str) and raw["captured_at"].strip() else _to_utc_iso(_resolve_now_dt(now))

    raw_obs_quality = raw.get("observation_quality")
    if isinstance(raw_obs_quality, str) and raw_obs_quality.strip().lower() in (
        "observed",
        "partial",
        "backfilled",
        "no_usage",
        "unavailable",
    ):
        obs_quality = raw_obs_quality.strip().lower()
    elif isinstance(raw.get("tokens"), Mapping):
        obs_quality = "observed" if tokens["total"] > 0 else "no_usage"
    else:
        obs_quality = "observed" if tokens["total"] > 0 else "unavailable"
    if obs_quality == "observed" and tokens["total"] == 0:
        obs_quality = "no_usage"
    baseline_uncertain = bool(raw.get("baseline_uncertain", False))

    frozen_obj: dict[str, Any] = {
        "schemaVersion": TASK_USAGE_SCHEMA_VERSION,
        "task_id": str(task_record.get("task_id") or raw.get("task_id") or ""),
        "cli": cli,
        "model": model,
        "tokens": None if obs_quality == "unavailable" else tokens,
        "frozen": True,
        "captured_at": cap_iso,
        "observation_quality": obs_quality,
        "baseline_uncertain": baseline_uncertain,
        "quota_start": q_start,
        "quota_end": q_end,
    }
    if isinstance(raw.get("by_model"), Mapping) and raw["by_model"]:
        frozen_obj["by_model"] = {
            str(mk): normalize_usage_tokens(mv)
            for mk, mv in raw["by_model"].items()
            if isinstance(mv, Mapping)
        }
    task_record["usage"] = frozen_obj
    return frozen_obj


def _read_codex_running_tail_usage(
    rollout_path: Path,
    *,
    started_at: datetime | str | int | float | None = None,
    is_resume: bool = False,
    fallback_model: str | None = None,
    max_bytes: int = DEFAULT_TAIL_CHUNK_BYTES,
) -> dict[str, Any] | None:
    """O(1) tail-only read (<= 64 KiB) of a running Codex task's own rollout file."""
    if not rollout_path.is_file():
        return None
    try:
        with open(rollout_path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            file_size = fh.tell()
            if file_size <= 0:
                return None
            offset = max(0, file_size - int(max_bytes))
            fh.seek(offset, os.SEEK_SET)
            raw = fh.read(int(max_bytes))
    except OSError:
        return None

    text = raw.decode("utf-8", errors="replace")
    if offset > 0:
        if "\n" not in text:
            return None
        text = text.split("\n", 1)[1]

    start_dt = _parse_timestamp(started_at)
    active_model = fallback_model.strip() if isinstance(fallback_model, str) and fallback_model.strip() else None
    pre_baseline: tuple[int, int, int, int, int] | None = None
    pre_reason = 0
    latest_tot: tuple[int, int, int, int, int] | None = None
    latest_reason = 0
    latest_model: str | None = active_model
    in_window_last_steps: list[tuple[str, tuple[int, int, int, int, int], int]] = []
    saw_in_window_event = False

    for line in text.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        try:
            rec = json.loads(stripped)
        except json.JSONDecodeError:
            continue
        if not isinstance(rec, Mapping):
            continue
        rec_model = _extract_codex_model_from_record(rec)
        if rec_model:
            active_model = rec_model
        if rec.get("type") != "event_msg":
            continue
        payload = rec.get("payload")
        if not isinstance(payload, Mapping) or payload.get("type") != "token_count":
            continue
        info = payload.get("info")
        if not isinstance(info, Mapping):
            continue
        ts_dt = _parse_timestamp(rec.get("timestamp"))
        tot_blk = info.get("total_token_usage")
        last_blk = info.get("last_token_usage")
        tot_tup = _codex_raw_usage_tuple(tot_blk)
        last_tup = _codex_raw_usage_tuple(last_blk)
        tot_reason = _nonneg_int(tot_blk.get("reasoning_output_tokens")) if isinstance(tot_blk, Mapping) else 0
        last_reason = _nonneg_int(last_blk.get("reasoning_output_tokens")) if isinstance(last_blk, Mapping) else 0

        if start_dt is not None and ts_dt is not None and ts_dt < start_dt:
            if tot_tup is not None:
                pre_baseline = tot_tup
                pre_reason = tot_reason
            continue

        saw_in_window_event = True
        latest_model = active_model or latest_model
        if tot_tup is not None:
            latest_tot = tot_tup
            latest_reason = tot_reason
        if last_tup is not None:
            in_window_last_steps.append((latest_model or "unknown", last_tup, last_reason))

    if not saw_in_window_event:
        return None

    mkey = latest_model or "unknown"
    tokens_norm: dict[str, int] | None = None
    if latest_tot is not None:
        if pre_baseline is not None:
            deltas = tuple(latest_tot[i] - pre_baseline[i] for i in range(5))
            if deltas[0] >= 0 and deltas[1] >= 0 and deltas[2] >= 0 and deltas[3] >= 0:
                split = _codex_split_uncached(*deltas)
                tokens_norm = normalize_usage_tokens({**split, "reasoning": max(0, latest_reason - pre_reason)})
        elif not is_resume:
            split = _codex_split_uncached(*latest_tot)
            tokens_norm = normalize_usage_tokens({**split, "reasoning": latest_reason})

    if tokens_norm is None and in_window_last_steps:
        agg = _empty_normalized_tokens()
        for _, lt, lr in in_window_last_steps:
            split = _codex_split_uncached(*lt)
            agg["input"] += split["input"]
            agg["cached"] += split["cached_input"]
            agg["cached_input"] += split["cached_input"]
            agg["cache_write"] += split["cache_write"]
            agg["output"] += split["output"]
            agg["reasoning"] += lr
            agg["total"] = agg["input"] + agg["cached"] + agg["cache_write"] + agg["output"]
        tokens_norm = agg

    if tokens_norm is None or tokens_norm["total"] <= 0:
        return None

    return {
        "model": mkey,
        "tokens": tokens_norm,
        "by_model": {mkey: tokens_norm},
    }


def _price_by_model_map(
    by_model: Mapping[str, Mapping[str, int]],
    pricing: Mapping[str, Any],
    cli: str,
) -> dict[str, Any]:
    """Compute cost_usd, cost_known_usd, weighted_tokens, weight_source, and unpriced_models."""
    known_subtotal = 0.0
    weighted_total = 0.0
    unpriced_models: list[str] = []
    models_used: list[str] = []
    per_model: dict[str, dict[str, Any]] = {}
    all_from_price = True
    fallback_w = get_provider_relative_weights(pricing, cli)

    for model_name in sorted(by_model.keys()):
        tok = normalize_usage_tokens(by_model[model_name])
        if tok["total"] <= 0:
            continue
        models_used.append(model_name)
        rates, matched_key, rate_source = lookup_model_price(pricing, cli, model_name)
        weights, w_source = _weights_from_rates(rates, fallback_w)
        m_wt = round(
            tok["input"] * weights["input"]
            + tok["cached_input"] * weights["cached_input"]
            + tok["cache_write"] * weights["cache_write"]
            + tok["output"] * weights["output"],
            4,
        )
        weighted_total += m_wt
        if w_source != "model_price":
            all_from_price = False
        if rates is None:
            unpriced_models.append(model_name)
            per_model[model_name] = {
                "tokens": tok,
                "priced": False,
                "cost_usd": None,
                "weighted_tokens": m_wt,
                "weight_source": w_source,
                "matched_pricing_model": None,
                "pricing_source": None,
            }
        else:
            m_cost = calculate_token_cost(tok, rates) or 0.0
            known_subtotal += m_cost
            per_model[model_name] = {
                "tokens": tok,
                "priced": True,
                "cost_usd": round(m_cost, 8),
                "weighted_tokens": m_wt,
                "weight_source": w_source,
                "matched_pricing_model": matched_key,
                "pricing_source": rate_source,
            }

    has_unpriced = bool(unpriced_models)
    quota_only_models = [
        m for m in unpriced_models if _is_quota_only_unpriced_model(pricing, cli, m)
    ]
    unknown_unpriced_models = [m for m in unpriced_models if m not in quota_only_models]
    quota_only_pricing = bool(has_unpriced and not unknown_unpriced_models)
    cost_status = (
        "known"
        if not has_unpriced
        else ("quota_only" if quota_only_pricing else "unknown")
    )
    cost_label = QUOTA_ONLY_COST_LABEL if quota_only_pricing else None
    known_rounded = round(known_subtotal, 8)
    wt_rounded = round(weighted_total, 4)
    weight_source = (
        "model_price"
        if (models_used and all_from_price and not has_unpriced)
        else ("default_weights" if models_used else None)
    )
    return {
        "models_used": models_used,
        "unpriced_models": unpriced_models,
        "quota_only_models": quota_only_models,
        "has_unpriced": has_unpriced,
        "quota_only_pricing": quota_only_pricing,
        "cost_status": cost_status,
        "cost_label": cost_label,
        "cost_known_usd": known_rounded,
        "cost_usd": None if has_unpriced else known_rounded,
        "weighted_tokens": wt_rounded,
        "weight_source": weight_source,
        "by_model": per_model,
    }


def _intervals_overlap(
    s1: datetime,
    e1: datetime,
    s2: datetime,
    e2: datetime,
) -> bool:
    a_start, a_end = (s1, e1) if s1 <= e1 else (e1, s1)
    b_start, b_end = (s2, e2) if s2 <= e2 else (e2, s2)
    if a_start == a_end:
        return b_start <= a_start <= b_end
    if b_start == b_end:
        return a_start <= b_start <= a_end
    return a_start < b_end and b_start < a_end


def _reset_cycles_match(r1: str | None, r2: str | None) -> bool:
    if r1 is None and r2 is None:
        return True
    if r1 is None or r2 is None:
        return False
    dt1 = _parse_timestamp(r1)
    dt2 = _parse_timestamp(r2)
    if dt1 is not None and dt2 is not None:
        return abs((dt1 - dt2).total_seconds()) <= 60.0
    return r1.strip() == r2.strip()


def _infer_task_pool(
    trec: Mapping[str, Any],
    frozen_rec: Mapping[str, Any] | None,
) -> str:
    cli = str(trec.get("cli") or "").strip().lower()
    if cli in ("claude_note", "claude_handoff", "note_only"):
        cli = "claude"
    if cli == "claude":
        return "claude"
    raw_model = (
        (frozen_rec.get("model") if isinstance(frozen_rec, Mapping) else None)
        or trec.get("model")
        or (
            trec.get("target_snapshot", {}).get("resolvedModel")
            if isinstance(trec.get("target_snapshot"), Mapping)
            else None
        )
    )
    model_str = str(raw_model).strip() if isinstance(raw_model, str) and raw_model.strip() else None
    if isinstance(frozen_rec, Mapping):
        for qkey in ("quota_end", "quota_start"):
            q = normalize_quota_reading(frozen_rec.get(qkey), cli=cli, model=model_str)
            if q is not None and q.get("pool"):
                return str(q["pool"])
    return _canonical_pool_name(cli, None, model=model_str)


# ---------------------------------------------------------------------------
# 7b. Bounded Main-Session Consumption & Heat Profiles (P0-c, P1)
# ---------------------------------------------------------------------------


def _rates_root(state_dir: str | Path | None = None) -> Path:
    return _usage_dir(state_dir) / RATES_SUBDIR


def _safe_rate_filename(sid: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", str(sid or "").strip()).strip("._")
    if not cleaned:
        return "session"
    if len(cleaned) > 96:
        cleaned = cleaned[:80] + "_" + hashlib.sha256(sid.encode("utf-8")).hexdigest()[:12]
    return cleaned


def _add_to_sparse_buckets(
    buckets: dict[int, list[float]],
    ts_start: float,
    ts_end: float,
    step_sec: int,
    wt: float,
    usd: float | None,
    *,
    min_ts: float,
) -> None:
    """Distribute (wt, usd) across fixed-boundary buckets of width `step_sec`."""
    if wt <= 0.0 and (usd is None or usd <= 0.0):
        return
    s = float(ts_start)
    e = float(ts_end)
    if e < s:
        s = e
    # Cap smearing across long idle gaps (<= 15m) so sparse turn deltas stay localized
    if e - s > 900.0:
        s = e - 60.0
    if e < min_ts:
        return
    if e - s < 1.0:
        b = (int(e) // step_sec) * step_sec
        if b + step_sec >= min_ts:
            slot = buckets.get(b)
            if slot is None:
                buckets[b] = [wt, usd if usd is not None else -1.0]
            else:
                slot[0] += wt
                if usd is None or slot[1] < 0.0:
                    slot[1] = -1.0
                else:
                    slot[1] += usd
        return

    span = e - s
    b_cur = (int(s) // step_sec) * step_sec
    while b_cur <= e:
        ov_s = max(s, float(b_cur))
        ov_e = min(e, float(b_cur + step_sec))
        if ov_e > ov_s and (b_cur + step_sec) >= min_ts:
            frac = (ov_e - ov_s) / span
            w_part = wt * frac
            u_part = (usd * frac) if usd is not None else None
            slot = buckets.get(b_cur)
            if slot is None:
                buckets[b_cur] = [w_part, u_part if u_part is not None else -1.0]
            else:
                slot[0] += w_part
                if u_part is None or slot[1] < 0.0:
                    slot[1] = -1.0
                else:
                    slot[1] += u_part
        b_cur += step_sec


def _export_sparse_buckets(
    buckets_1m: Mapping[int, Sequence[float]],
    *,
    now_sec: float,
) -> tuple[list[list[Any]], list[list[Any]], list[list[Any]]]:
    """Build fixed-boundary 1m (1h), 5m (6h), 15m (24h) compact numeric bucket arrays."""
    cut_1h = now_sec - 3600.0
    cut_6h = now_sec - 6 * 3600.0
    cut_24h = now_sec - 24 * 3600.0

    b1: list[list[Any]] = []
    agg5: dict[int, list[float]] = {}
    agg15: dict[int, list[float]] = {}

    for b_ts in sorted(buckets_1m.keys()):
        if b_ts + 60 < cut_24h:
            continue
        vals = buckets_1m[b_ts]
        wt = float(vals[0])
        usd = float(vals[1]) if len(vals) > 1 and vals[1] is not None and float(vals[1]) >= 0.0 else None
        if wt <= 0.0 and (usd is None or usd <= 0.0):
            continue
        if b_ts + 60 >= cut_1h:
            b1.append([b_ts, round(wt, 2), round(usd, 6) if usd is not None else None])
        if b_ts + 60 >= cut_6h:
            k5 = (b_ts // 300) * 300
            s5 = agg5.get(k5)
            if s5 is None:
                agg5[k5] = [wt, usd if usd is not None else -1.0]
            else:
                s5[0] += wt
                s5[1] = -1.0 if (usd is None or s5[1] < 0.0) else (s5[1] + usd)
        k15 = (b_ts // 900) * 900
        s15 = agg15.get(k15)
        if s15 is None:
            agg15[k15] = [wt, usd if usd is not None else -1.0]
        else:
            s15[0] += wt
            s15[1] = -1.0 if (usd is None or s15[1] < 0.0) else (s15[1] + usd)

    b5 = [
        [k, round(v[0], 2), round(v[1], 6) if v[1] >= 0.0 else None]
        for k, v in sorted(agg5.items())
    ]
    b15 = [
        [k, round(v[0], 2), round(v[1], 6) if v[1] >= 0.0 else None]
        for k, v in sorted(agg15.items())
    ]
    return b1, b5, b15


def _load_and_compact_claude_main_profiles(
    *,
    state_dir: Path,
    sessions_raw: Mapping[str, Any],
    tasks_raw: Mapping[str, Any],
    pricing: Mapping[str, Any],
    now_dt: datetime,
    active_claude_home_key: str | None = None,
    capture_scope: str | None = None,
    historical_out: dict[str, dict[str, Any]] | None = None,
) -> dict[str, dict[str, Any]]:
    """Read append-only Claude relay rate files, compute display/cycle profiles, and compact old samples."""
    cl_dir = _rates_root(state_dir) / "claude"
    if not cl_dir.is_dir():
        return {}

    now_sec = now_dt.timestamp()
    cut_24h = now_sec - CLAUDE_RATE_DISPLAY_RETENTION_SECONDS
    cut_cycle = now_sec - CLAUDE_RATE_CYCLE_RETENTION_SECONDS

    # Build lookup from safe_sid -> session_key & detect task-covered Claude sessions
    task_covered_sids: set[str] = set()
    for trec in tasks_raw.values():
        if not isinstance(trec, Mapping):
            continue
        if str(trec.get("cli") or "").strip().lower() != "claude":
            continue
        nsid = trec.get("native_session_id")
        if isinstance(nsid, str) and nsid.strip():
            task_covered_sids.add(nsid.strip())
            task_covered_sids.add(_safe_rate_filename(nsid.strip()))

    sid_to_skey: dict[str, str] = {}
    for skey, srec in sessions_raw.items():
        if not isinstance(srec, Mapping):
            continue
        if str(srec.get("cli") or "").strip().lower() != "claude":
            continue
        sid = str(srec.get("session_id") or "").strip()
        if sid:
            sid_to_skey[sid] = str(skey)
            sid_to_skey[_safe_rate_filename(sid)] = str(skey)

    profiles: dict[str, dict[str, Any]] = {}
    all_files: list[tuple[float, str, Path]] = []
    try:
        for h_entry in os.scandir(cl_dir):
            if not h_entry.is_dir(follow_symlinks=False):
                continue
            h16 = h_entry.name
            try:
                for f_entry in os.scandir(h_entry.path):
                    if not f_entry.is_file(follow_symlinks=False) or not f_entry.name.endswith(".jsonl"):
                        continue
                    try:
                        st = f_entry.stat(follow_symlinks=False)
                        all_files.append((float(st.st_mtime), h16, Path(f_entry.path)))
                    except OSError:
                        continue
            except OSError:
                continue
    except OSError:
        return {}

    all_files.sort(key=lambda item: item[0], reverse=True)
    # Retention: prune excess or very old rate files on usage refresh (never in relay)
    for idx, (mtime, _, fpath) in enumerate(all_files):
        if idx >= CLAUDE_RATE_MAX_SESSIONS or (now_sec - mtime) > CLAUDE_RATE_CYCLE_RETENTION_SECONDS:
            try:
                _assert_not_live_write_target(fpath)
                fpath.unlink()
            except (OSError, LivePathBlockedError):
                pass

    kept_files = [
        item
        for idx, item in enumerate(all_files)
        if idx < CLAUDE_RATE_MAX_SESSIONS and (now_sec - item[0]) <= CLAUDE_RATE_CYCLE_RETENTION_SECONDS
    ]

    pricing_rev_key = str(pricing.get("pricing_revision") or "")
    cut_cycle_hour = int(cut_cycle // 3600)

    for _, h16, fpath in kept_files:
        safe_sid = fpath.stem
        if safe_sid in task_covered_sids:
            continue
        file_home_key = f"claude:{h16}"
        is_other_home = bool(active_claude_home_key and file_home_key != active_claude_home_key)
        if capture_scope == "managed" and safe_sid not in sid_to_skey:
            continue
        norm_fp = _norm_guard_path(fpath, resolve_real=False)
        try:
            st0 = fpath.stat()
            file_size = int(st0.st_size)
            file_mtime_ns = int(getattr(st0, "st_mtime_ns", int(st0.st_mtime * 1_000_000_000)))
            file_dev = int(getattr(st0, "st_dev", 0))
            file_ino = int(getattr(st0, "st_ino", 0))
        except OSError:
            continue

        # Section 17.3: skip unchanged files completely (0 reads, 0 compactions)
        cached = _CLAUDE_RATE_FILE_CACHE.get(norm_fp)
        if (
            cached is not None
            and cached[0] == file_dev
            and cached[1] == file_ino
            and cached[2] == file_size
            and cached[3] == file_mtime_ns
            and cached[4] == cut_cycle_hour
            and cached[5] == pricing_rev_key
        ):
            cached_prof = copy.deepcopy(cached[6])
            skey = sid_to_skey.get(safe_sid) or f"claude:{safe_sid}"
            cached_prof["session_key"] = skey
            cached_prof["home_key"] = file_home_key
            if is_other_home:
                if historical_out is not None:
                    cached_prof["historical"] = True
                    cached_prof["active_account"] = False
                    historical_out[f"{file_home_key}|{skey}"] = cached_prof
            else:
                profiles[skey] = cached_prof
            continue

        samples: list[tuple[float, float, str | None]] = []
        raw_lines_count = 0
        truncated_head = False
        try:
            with open(fpath, "rb") as bfh:
                if file_size > CLAUDE_RATE_MAX_FILE_BYTES:
                    bfh.seek(file_size - CLAUDE_RATE_MAX_FILE_BYTES)
                    bfh.readline()  # discard partial first line
                    truncated_head = True
                raw_bytes = bfh.read(CLAUDE_RATE_MAX_FILE_BYTES)
            for raw_line in raw_bytes.splitlines():
                raw_lines_count += 1
                s = raw_line.decode("utf-8", errors="replace").strip()
                if not s:
                    continue
                try:
                    obj = json.loads(s)
                except json.JSONDecodeError:
                    continue
                if not isinstance(obj, Mapping):
                    continue
                ts_val = _finite_nonneg_float(obj.get("ts"))
                cost_val = _finite_nonneg_float(obj.get("c"))
                if ts_val is None or cost_val is None:
                    continue
                m_val = obj.get("m")
                m_str = str(m_val).strip() if isinstance(m_val, str) and m_val.strip() else None
                samples.append((ts_val, cost_val, m_str))
        except OSError:
            continue

        if not samples:
            continue
        samples.sort(key=lambda item: item[0])

        # Section 17.3: separate trigger vs target sizes, distinguish deliberately retained
        # pre-cycle baseline (<= 1 pre-cycle sample) from obsolete samples (> 1 pre-cycle),
        # compact ONLY when compaction strictly reduces records, and abort on concurrent append.
        obsolete_pre_cycle = sum(1 for smp in samples if smp[0] < cut_cycle)
        needs_compact = (
            truncated_head
            or file_size > CLAUDE_RATE_COMPACT_TRIGGER_BYTES
            or (obsolete_pre_cycle > 1 and raw_lines_count > 200)
        )
        if needs_compact:
            anchor: tuple[float, float, str | None] | None = None
            retained: list[tuple[float, float, str | None]] = []
            for smp in samples:
                if smp[0] < cut_cycle:
                    anchor = smp
                else:
                    retained.append(smp)
            if anchor is not None:
                retained.insert(0, anchor)
            if len(retained) > CLAUDE_RATE_COMPACT_TARGET_SAMPLES:
                retained = [retained[0], *retained[-(CLAUDE_RATE_COMPACT_TARGET_SAMPLES - 1):]]

            would_reduce = (
                truncated_head
                or len(retained) < len(samples)
                or (raw_lines_count - len(retained)) >= 20
            )
            if would_reduce and retained:
                tmp_p = fpath.parent / f".{fpath.name}.{os.getpid()}.tmp"
                try:
                    _assert_not_live_write_target(fpath)
                    with open(tmp_p, "w", encoding="utf-8") as out_fh:
                        for ts_v, c_v, m_v in retained:
                            rec_d: dict[str, Any] = {"ts": round(ts_v, 3), "c": round(c_v, 6)}
                            if m_v:
                                rec_d["m"] = m_v
                            out_fh.write(json.dumps(rec_d, separators=(",", ":")) + "\n")
                    # Guard against concurrent relay appends racing with compaction
                    st1 = fpath.stat()
                    st1_mtime_ns = int(getattr(st1, "st_mtime_ns", int(st1.st_mtime * 1_000_000_000)))
                    if int(st1.st_size) == file_size and st1_mtime_ns == file_mtime_ns:
                        os.replace(tmp_p, fpath)
                        samples = retained
                        st2 = fpath.stat()
                        file_size = int(st2.st_size)
                        file_mtime_ns = int(getattr(st2, "st_mtime_ns", int(st2.st_mtime * 1_000_000_000)))
                        file_dev = int(getattr(st2, "st_dev", 0))
                        file_ino = int(getattr(st2, "st_ino", 0))
                    else:
                        try:
                            tmp_p.unlink()
                        except OSError:
                            pass
                except (OSError, LivePathBlockedError):
                    try:
                        if tmp_p.exists():
                            tmp_p.unlink()
                    except OSError:
                        pass

        buckets_1m: dict[int, list[float]] = {}
        cycle_hourly: dict[int, list[float]] = {}
        total_usd = 0.0
        total_wt = 0.0
        last_ts = samples[-1][0]
        last_model: str | None = None
        discontinuity = False

        # First sample establishes baseline (if >0 and single sample, keep session total without fake spike)
        prev_ts, prev_c, prev_m = samples[0]
        last_model = prev_m
        for ts_v, c_v, m_v in samples[1:]:
            eff_m = m_v or prev_m
            if eff_m:
                last_model = eff_m
            dc = c_v - prev_c
            if dc < -1e-9:
                discontinuity = True
                prev_ts, prev_c, prev_m = ts_v, c_v, eff_m
                continue
            if dc > 0.0:
                rates, _, _ = lookup_model_price(pricing, "claude", eff_m)
                in_rate = float(rates["input"]) if (rates and float(rates.get("input", 0.0)) > 0.0) else 3.0
                dwt = (dc * 1_000_000.0) / in_rate
                total_usd += dc
                total_wt += dwt
                _add_to_sparse_buckets(
                    buckets_1m, prev_ts, ts_v, 60, dwt, dc, min_ts=cut_24h
                )
                _add_to_sparse_buckets(
                    cycle_hourly, prev_ts, ts_v, 3600, dwt, dc, min_ts=cut_cycle
                )
            prev_ts, prev_c, prev_m = ts_v, c_v, eff_m

        # Report session lifetime cumulative cost from latest sample if larger than observed deltas
        session_cum_usd = max(total_usd, samples[-1][1])
        rates_last, _, _ = lookup_model_price(pricing, "claude", last_model)
        in_rate_last = float(rates_last["input"]) if (rates_last and float(rates_last.get("input", 0.0)) > 0.0) else 3.0
        session_cum_wt = max(total_wt, (session_cum_usd * 1_000_000.0) / in_rate_last)

        b1, b5, b15 = _export_sparse_buckets(buckets_1m, now_sec=now_sec)
        cyc_list = [
            [k, round(v[0], 2), round(v[1], 6) if v[1] >= 0.0 else None]
            for k, v in sorted(cycle_hourly.items())
        ]
        skey = sid_to_skey.get(safe_sid) or f"claude:{safe_sid}"
        rev_sig = _canonical_json_sha256(
            {"b15": b15, "b1": b1, "u": round(session_cum_usd, 6), "t": round(last_ts, 1)}
        )[:12]
        home_key = active_claude_home_key if active_claude_home_key else f"claude:{h16}"
        prof_entry = {
            "session_key": skey,
            "session_id": safe_sid,
            "cli": "claude",
            "home_key": home_key,
            "pool": "claude",
            "model": last_model,
            "coverage": "partial" if discontinuity else "complete",
            "profile_revision": rev_sig,
            "total_weighted_tokens": round(session_cum_wt, 2),
            "total_cost_usd": round(session_cum_usd, 6),
            "weight_source": "model_price" if rates_last is not None else "default_weights",
            "last_event_at": _to_utc_iso(datetime.fromtimestamp(last_ts, tz=timezone.utc)),
            "buckets_1m": b1,
            "buckets_5m": b5,
            "buckets_15m": b15,
            "_cycle_hourly": cyc_list,
        }
        if is_other_home:
            if historical_out is not None:
                hist_copy = copy.deepcopy(prof_entry)
                hist_copy["historical"] = True
                hist_copy["active_account"] = False
                historical_out[f"{file_home_key}|{skey}"] = hist_copy
        else:
            profiles[skey] = prof_entry
        if len(_CLAUDE_RATE_FILE_CACHE) > 256:
            _CLAUDE_RATE_FILE_CACHE.clear()
        _CLAUDE_RATE_FILE_CACHE[norm_fp] = (
            file_dev,
            file_ino,
            file_size,
            file_mtime_ns,
            cut_cycle_hour,
            pricing_rev_key,
            copy.deepcopy(prof_entry),
        )

    return profiles


def _acquire_nonblocking_lock(lock_path: Path, now_dt: datetime) -> bool:
    """Acquire a non-blocking per-account ingest lock with stale-lock recovery (>120s)."""
    try:
        _assert_not_live_write_target(lock_path)
    except LivePathBlockedError:
        return False
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    for attempt in range(2):
        try:
            fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            try:
                payload = json.dumps(
                    {"pid": os.getpid(), "started_at": _to_utc_iso(now_dt)}
                ).encode("utf-8")
                os.write(fd, payload)
            finally:
                os.close(fd)
            return True
        except FileExistsError:
            if attempt > 0:
                return False
            _, parsed, err = _read_json_dict_optional(lock_path)
            is_stale = False
            if err is not None or not isinstance(parsed, Mapping):
                try:
                    age = now_dt.timestamp() - lock_path.stat().st_mtime
                    is_stale = age > CODEX_MAIN_LOCK_STALE_SECONDS
                except OSError:
                    is_stale = True
            else:
                st_dt = _parse_timestamp(parsed.get("started_at"))
                pid = parsed.get("pid")
                if st_dt is not None and (now_dt - st_dt).total_seconds() > CODEX_MAIN_LOCK_STALE_SECONDS:
                    is_stale = True
                elif isinstance(pid, int) and pid > 0 and pid != os.getpid() and not _is_pid_alive_fast(pid):
                    is_stale = True
            if is_stale:
                try:
                    lock_path.unlink()
                except OSError:
                    return False
                continue
            return False
        except OSError:
            return False
    return False


def _release_lock_quiet(lock_path: Path) -> None:
    try:
        if lock_path.exists():
            lock_path.unlink()
    except OSError:
        pass


def _collect_card_member_session_keys(
    cards_raw: Any,
    terminals_raw: Mapping[str, Any] | None = None,
) -> set[str]:
    """Extract all session keys belonging to user cards (directly or via term:<id>)."""
    out: set[str] = set()
    if isinstance(cards_raw, Mapping):
        card_iter = cards_raw.values()
    elif isinstance(cards_raw, list):
        card_iter = cards_raw
    else:
        return out
    terms = terminals_raw if isinstance(terminals_raw, Mapping) else {}
    for card in card_iter:
        if not isinstance(card, Mapping):
            continue
        for member in card.get("members") or []:
            if not isinstance(member, str) or not member.strip():
                continue
            m = member.strip()
            if m.startswith("term:"):
                trec = terms.get(m[5:])
                if isinstance(trec, Mapping) and isinstance(trec.get("session_key"), str) and trec["session_key"].strip():
                    out.add(trec["session_key"].strip())
            else:
                out.add(m)
    return out


def _collect_task_exclusion_windows(
    tasks_raw: Mapping[str, Any],
    now_sec: float,
) -> tuple[
    set[str],
    set[str],
    set[str],
    dict[str, list[tuple[float, float]]],
    dict[str, list[tuple[float, float]]],
    dict[str, list[tuple[float, float]]],
]:
    """Collect task-covered session keys/SIDs/paths and their execution intervals [start-1s, end+2s]."""
    covered_skeys: set[str] = set()
    covered_nsids: set[str] = set()
    covered_paths: set[str] = set()
    wins_by_skey: dict[str, list[tuple[float, float]]] = {}
    wins_by_nsid: dict[str, list[tuple[float, float]]] = {}
    wins_by_path: dict[str, list[tuple[float, float]]] = {}

    for trec in tasks_raw.values():
        if not isinstance(trec, Mapping):
            continue
        sk = trec.get("session_key")
        nsid = trec.get("native_session_id")
        tp = trec.get("transcript_path")
        sk_s = sk.strip() if isinstance(sk, str) and sk.strip() else None
        nsid_s = nsid.strip() if isinstance(nsid, str) and nsid.strip() else None
        tp_norm = (
            _norm_guard_path(tp.strip(), resolve_real=False)
            if isinstance(tp, str) and tp.strip()
            else None
        )
        if sk_s:
            covered_skeys.add(sk_s)
        if nsid_s:
            covered_nsids.add(nsid_s)
        if tp_norm:
            covered_paths.add(tp_norm)

        s_dt = _parse_timestamp(trec.get("started_at"))
        if s_dt is None:
            continue
        t_status = str(trec.get("status") or "").strip().lower()
        if t_status in ("running", "waiting_approval", "waiting_user"):
            win_end = now_sec + 2.0
        else:
            e_dt = _parse_timestamp(trec.get("ended_at") or trec.get("updated_at"))
            win_end = (e_dt.timestamp() if e_dt is not None else now_sec) + 2.0
        win = (s_dt.timestamp() - 1.0, max(s_dt.timestamp(), win_end))
        if sk_s:
            wins_by_skey.setdefault(sk_s, []).append(win)
        if nsid_s:
            wins_by_nsid.setdefault(nsid_s, []).append(win)
        if tp_norm:
            wins_by_path.setdefault(tp_norm, []).append(win)

    return covered_skeys, covered_nsids, covered_paths, wins_by_skey, wins_by_nsid, wins_by_path


def _ts_in_any_window(ts: float, windows: Sequence[tuple[float, float]] | None) -> bool:
    if not windows:
        return False
    for ws, we in windows:
        if ws <= ts <= we:
            return True
    return False


def _session_has_human_interactive_activity(
    skey: str,
    srec: Mapping[str, Any],
    card_member_skeys: set[str],
) -> bool:
    if skey in card_member_skeys:
        return True
    if srec.get("term_id"):
        return True
    for sub in srec.get("recent_submits") or []:
        if isinstance(sub, Mapping) and sub.get("human_interactive") is True:
            return True
    return False


def _load_rate_cursors_doc(cursors_path: Path) -> dict[str, Any]:
    """Load rates/<cli>/<h16>/cursors.json preserving both main-session and task-session sections."""
    doc: dict[str, Any] = {
        "schemaVersion": 1,
        "last_ingest_at": None,
        "rr_idx": 0,
        "sessions": {},
        "task_rr_idx": 0,
        "task_sessions": {},
    }
    if cursors_path.is_file():
        _, parsed_c, err_c = _read_json_dict_optional(cursors_path)
        if err_c is None and isinstance(parsed_c, Mapping):
            doc["last_ingest_at"] = parsed_c.get("last_ingest_at")
            doc["rr_idx"] = int(parsed_c.get("rr_idx") or 0)
            doc["sessions"] = (
                dict(parsed_c.get("sessions") or {})
                if isinstance(parsed_c.get("sessions"), Mapping)
                else {}
            )
            doc["task_rr_idx"] = int(parsed_c.get("task_rr_idx") or 0)
            doc["task_sessions"] = (
                dict(parsed_c.get("task_sessions") or {})
                if isinstance(parsed_c.get("task_sessions"), Mapping)
                else {}
            )
    return doc


def _read_transcript_incremental_chunk(
    tpath: Path,
    cur: Mapping[str, Any],
    *,
    max_baseline_bytes: int,
    max_session_bytes: int,
    chunk_bytes: int,
    max_line_bytes: int,
    remaining_global: int,
) -> dict[str, Any] | None:
    """Bounded incremental file reader shared by main-session and task-session ingesters.

    Verifies file identity (head_sha16 + tail_sha16 at prev_offset), skips unchanged files with
    zero opens, reads only completed newline-terminated lines from prev_offset (or a bounded tail
    on first attach/resync), and returns updated cursor metadata + raw lines.
    """
    try:
        st = tpath.stat()
        file_size = int(st.st_size)
        mtime_ns = int(st.st_mtime_ns)
    except OSError:
        return None

    prev_offset = int(cur.get("offset") or 0)
    prev_path = str(cur.get("transcript_path") or "")
    same_path = prev_path == str(tpath)
    prev_file_size = (
        int(cur["file_size"]) if cur.get("file_size") is not None else prev_offset
    )

    if (
        same_path
        and cur.get("offset") is not None
        and not bool(cur.get("truncated_by_budget"))
        and file_size == prev_file_size
        and prev_offset <= file_size
        and int(cur.get("file_mtime_ns") or -1) == mtime_ns
    ):
        return {
            "unchanged": True,
            "file_size": file_size,
            "mtime_ns": mtime_ns,
            "new_offset": prev_offset,
            "bytes_read": 0,
            "lines": [],
        }

    try:
        with open(tpath, "rb") as fh:
            head_bytes = fh.read(min(1024, file_size))
            head_len = len(head_bytes)
            head_sha = hashlib.sha256(head_bytes).hexdigest()[:16]

            prev_head_sha = str(cur.get("head_sha16") or "")
            head_mismatch = False
            if prev_head_sha:
                prev_head_len = (
                    int(cur["head_len"])
                    if cur.get("head_len") is not None
                    else min(1024, prev_file_size)
                )
                if prev_head_len > head_len:
                    head_mismatch = True
                else:
                    check_head_sha = (
                        head_sha
                        if prev_head_len == head_len
                        else hashlib.sha256(head_bytes[:prev_head_len]).hexdigest()[:16]
                    )
                    head_mismatch = check_head_sha != prev_head_sha

            need_resync = (
                (not same_path)
                or cur.get("offset") is None
                or file_size < prev_offset
                or head_mismatch
            )
            if not need_resync and prev_offset > 0 and cur.get("tail_sha16"):
                check_len = min(256, prev_offset)
                fh.seek(prev_offset - check_len, os.SEEK_SET)
                tail_check = fh.read(check_len)
                if hashlib.sha256(tail_check).hexdigest()[:16] != cur.get("tail_sha16"):
                    need_resync = True

            oversized_unterminated = False
            truncated_by_budget = False
            read_start = 0

            if need_resync:
                read_cap = min(max_baseline_bytes, remaining_global, file_size)
                read_start = max(0, file_size - read_cap)
                fh.seek(read_start, os.SEEK_SET)
                chunks: list[bytes] = []
                to_go = file_size - read_start
                while to_go > 0:
                    chunk = fh.read(min(chunk_bytes, to_go))
                    if not chunk:
                        break
                    chunks.append(chunk)
                    to_go -= len(chunk)
                raw = b"".join(chunks)
                last_nl = raw.rfind(b"\n")
                if last_nl == -1:
                    new_offset = read_start
                    lines: list[bytes] = []
                else:
                    complete_buf = raw[: last_nl + 1]
                    new_offset = read_start + len(complete_buf)
                    if read_start > 0:
                        first_nl = complete_buf.find(b"\n")
                        complete_buf = complete_buf[first_nl + 1 :] if first_nl != -1 else b""
                    lines = complete_buf.splitlines()
            else:
                avail = max(0, file_size - prev_offset)
                budget = min(max_session_bytes, remaining_global, avail)
                if budget <= 0:
                    return {
                        "unchanged": False,
                        "skipped_no_budget": True,
                        "file_size": file_size,
                        "mtime_ns": mtime_ns,
                        "new_offset": prev_offset,
                        "bytes_read": 0,
                        "lines": [],
                    }
                read_start = prev_offset
                fh.seek(prev_offset, os.SEEK_SET)
                chunks = []
                to_go = budget
                while to_go > 0:
                    chunk = fh.read(min(chunk_bytes, to_go))
                    if not chunk:
                        break
                    chunks.append(chunk)
                    to_go -= len(chunk)
                raw = b"".join(chunks)
                last_nl = raw.rfind(b"\n")
                if last_nl == -1:
                    if len(raw) >= max_line_bytes:
                        new_offset = prev_offset + len(raw)
                        oversized_unterminated = True
                    else:
                        new_offset = prev_offset
                    lines = []
                else:
                    complete_buf = raw[: last_nl + 1]
                    new_offset = prev_offset + len(complete_buf)
                    lines = complete_buf.splitlines()
                truncated_by_budget = new_offset < file_size and budget < avail

            if new_offset > 0:
                tlen = min(256, new_offset)
                fh.seek(new_offset - tlen, os.SEEK_SET)
                tail_sha = hashlib.sha256(fh.read(tlen)).hexdigest()[:16]
            else:
                tail_sha = ""
    except OSError:
        return None

    return {
        "unchanged": False,
        "skipped_no_budget": False,
        "need_resync": need_resync,
        "read_start": read_start,
        "file_size": file_size,
        "mtime_ns": mtime_ns,
        "new_offset": new_offset,
        "head_sha16": head_sha,
        "head_len": head_len,
        "tail_sha16": tail_sha,
        "bytes_read": len(raw),
        "lines": lines,
        "oversized_unterminated": oversized_unterminated,
        "truncated_by_budget": truncated_by_budget,
    }


def _codex_lines_have_token_count(lines: Sequence[bytes]) -> bool:
    """True when any line is a token_count event carrying usage.

    Codex writes a `token_usage_record` and a `token_count` event for the same response, so the
    records are only a fallback for transcripts that have no token_count usage at all.
    """
    for raw_line in lines:
        if b'"token_count"' not in raw_line or b"_token_usage" not in raw_line:
            continue
        try:
            rec = json.loads(raw_line.decode("utf-8", errors="replace"))
        except json.JSONDecodeError:
            continue
        payload = rec.get("payload") if isinstance(rec, Mapping) else None
        if not isinstance(payload, Mapping) or payload.get("type") != "token_count":
            continue
        info = payload.get("info")
        if isinstance(info, Mapping) and (
            _codex_raw_usage_tuple(info.get("total_token_usage")) is not None
            or _codex_raw_usage_tuple(info.get("last_token_usage")) is not None
        ):
            return True
    return False


def _parse_codex_incremental_lines(
    lines: Sequence[bytes],
    *,
    active_model: str | None,
    prev_cum: list[int] | None,
    pricing: Mapping[str, Any],
    buckets_1m: dict[int, list[float]],
    cycle_hourly: dict[int, list[float]],
    cut_24h: float,
    cut_cycle: float,
    default_ts: float,
    exclude_windows: Sequence[tuple[float, float]] | None = None,
    read_start_zero: bool = False,
    has_token_count: bool = False,
) -> dict[str, Any]:
    """Process completed Codex rollout JSONL lines into weighted-token/USD deltas with bounded memory."""
    cur_model = active_model
    cur_cum = list(prev_cum) if isinstance(prev_cum, list) and len(prev_cum) == 5 else None
    use_records = not (has_token_count or _codex_lines_have_token_count(lines))
    # A running total built from records alone already holds the response the next token_count reports
    total_from_records = cur_cum is not None and not has_token_count
    delta_wt = 0.0
    delta_usd = 0.0
    all_priced = True
    saw_usage = False
    oversized_skipped = False
    discontinuity = False
    last_event_ts = 0.0
    prev_ts = default_ts

    for raw_line in lines:
        if len(raw_line) > CODEX_MAIN_MAX_LINE_BYTES:
            oversized_skipped = True
            continue
        stripped = raw_line.strip()
        if not stripped:
            continue
        if (
            b"token_count" not in stripped
            and b"turn_context" not in stripped
            and b"session_meta" not in stripped
            and b"token_usage_record" not in stripped
        ):
            continue
        try:
            rec = json.loads(stripped.decode("utf-8", errors="replace"))
        except json.JSONDecodeError:
            continue
        if not isinstance(rec, Mapping):
            continue

        rm = _extract_codex_model_from_record(rec)
        if rm:
            cur_model = rm
        rtype = rec.get("type")
        payload = rec.get("payload")
        if not isinstance(payload, Mapping):
            continue
        ts_dt = _parse_timestamp(rec.get("timestamp"))
        ev_ts = ts_dt.timestamp() if ts_dt is not None else default_ts

        step_split: dict[str, int] | None = None
        if rtype == "event_msg" and payload.get("type") == "token_count":
            info = payload.get("info")
            if not isinstance(info, Mapping):
                continue
            tot_tup = _codex_raw_usage_tuple(info.get("total_token_usage"))
            last_tup = _codex_raw_usage_tuple(info.get("last_token_usage"))
            if tot_tup is not None:
                if total_from_records:
                    total_from_records = False
                    cur_cum = list(tot_tup)
                    prev_ts = ev_ts
                    continue
                if cur_cum is None:
                    # Establish baseline without crediting pre-cursor cumulative history; from the
                    # start of a file the first step itself (last_token_usage) is still new usage.
                    cur_cum = list(tot_tup)
                    if not read_start_zero or last_tup is None:
                        prev_ts = ev_ts
                        if ev_ts > last_event_ts:
                            last_event_ts = ev_ts
                        continue
                    diffs = list(last_tup)
                else:
                    diffs = [tot_tup[i] - cur_cum[i] for i in range(5)]
                if diffs[0] == 0 and diffs[1] == 0 and diffs[2] == 0 and diffs[3] == 0:
                    continue
                if diffs[0] >= 0 and diffs[1] >= 0 and diffs[2] >= 0 and diffs[3] >= 0:
                    step_split = _codex_split_uncached(*diffs)
                    cur_cum = list(tot_tup)
                else:
                    # Counter decrease / reset: re-anchor baseline cleanly
                    discontinuity = True
                    cur_cum = list(tot_tup)
                    prev_ts = ev_ts
                    continue
            elif last_tup is not None:
                step_split = _codex_split_uncached(*last_tup)
        elif rtype == "token_usage_record" and use_records:
            u_tup = _codex_raw_usage_tuple(payload.get("usage"))
            if u_tup is not None:
                step_split = _codex_split_uncached(*u_tup)
                if cur_cum is not None or read_start_zero:
                    # Keep the running total in step, so a later token_count adds nothing twice
                    base = cur_cum if cur_cum is not None else [0, 0, 0, 0, 0]
                    cur_cum = [base[i] + u_tup[i] for i in range(5)]

        if step_split is None or step_split["total"] <= 0:
            continue

        # Subtract delegated-task intervals cleanly after advancing cur_cum so no task tokens leak into main session
        if _ts_in_any_window(ev_ts, exclude_windows):
            prev_ts = ev_ts
            continue

        saw_usage = True
        if ev_ts > last_event_ts:
            last_event_ts = ev_ts
        wt_res = compute_weighted_tokens(step_split, pricing, "codex", cur_model)
        wt_val = float(wt_res["weighted_tokens"])
        usd_val = wt_res["cost_usd"]
        delta_wt += wt_val
        if usd_val is not None:
            delta_usd += float(usd_val)
        else:
            all_priced = False
        _add_to_sparse_buckets(
            buckets_1m,
            prev_ts if prev_ts > 0.0 else ev_ts,
            ev_ts,
            60,
            wt_val,
            usd_val,
            min_ts=cut_24h,
        )
        _add_to_sparse_buckets(
            cycle_hourly,
            prev_ts if prev_ts > 0.0 else ev_ts,
            ev_ts,
            3600,
            wt_val,
            usd_val,
            min_ts=cut_cycle,
        )
        prev_ts = ev_ts

    return {
        "model": cur_model,
        "cum": cur_cum,
        "delta_wt": delta_wt,
        "delta_usd": delta_usd,
        "all_priced": all_priced,
        "saw_usage": saw_usage,
        "oversized_skipped": oversized_skipped,
        "discontinuity": discontinuity,
        "last_event_ts": last_event_ts,
        "has_token_count": not use_records,
    }


def _ingest_codex_main_sessions(
    *,
    state_dir: Path,
    sessions_raw: Mapping[str, Any],
    tasks_raw: Mapping[str, Any],
    pricing: Mapping[str, Any],
    now_dt: datetime,
    active_codex_home_key: str | None = None,
    allow_account_files: bool = False,
    force_ingest: bool = False,
    cards_raw: Any = None,
    terminals_raw: Mapping[str, Any] | None = None,
) -> tuple[dict[str, dict[str, Any]], dict[str, Any]]:
    """Bounded incremental Codex main-session rollout ingestion (P0-c + V93).

    Reads ONLY recorded transcript_path for eligible interactive sessions (including
    card-member / terminal-bound interactive sessions that also had tasks resumed into them,
    subtracting task intervals to avoid double-counting), enforcing 600s freshness,
    non-blocking per-account lock, 64 KiB chunks, <=32 MiB per cycle.
    """
    stats = {
        "sessions_considered": 0,
        "sessions_read": 0,
        "bytes_read": 0,
        "skipped_fresh": False,
        "skipped_locked": False,
    }
    if not sessions_raw:
        return {}, stats

    now_sec = now_dt.timestamp()
    cut_24h = now_sec - CLAUDE_RATE_DISPLAY_RETENTION_SECONDS
    cut_cycle = now_sec - CLAUDE_RATE_CYCLE_RETENTION_SECONDS

    card_member_skeys = _collect_card_member_session_keys(cards_raw, terminals_raw)
    (
        covered_skeys,
        covered_nsids,
        covered_paths,
        wins_by_skey,
        wins_by_nsid,
        wins_by_path,
    ) = _collect_task_exclusion_windows(tasks_raw, now_sec)

    eligible: list[tuple[str, Mapping[str, Any], Path, bool, list[tuple[float, float]]]] = []
    for skey, srec in sorted(sessions_raw.items()):
        if not isinstance(srec, Mapping):
            continue
        if str(srec.get("cli") or "").strip().lower() != "codex":
            continue
        if srec.get("kind") == "native_subagent" or srec.get("is_native_subagent"):
            continue

        skey_str = str(skey)
        sid = str(srec.get("session_id") or "").strip()
        raw_tp = srec.get("transcript_path")
        if not isinstance(raw_tp, str) or not raw_tp.strip():
            continue
        norm_tp = _norm_guard_path(raw_tp.strip(), resolve_real=False)

        is_task_referenced = (
            skey_str in covered_skeys
            or (isinstance(srec.get("task_id"), str) and bool(srec["task_id"].strip()))
            or (bool(sid) and sid in covered_nsids)
            or norm_tp in covered_paths
        )
        is_interactive = _session_has_human_interactive_activity(
            skey_str, srec, card_member_skeys
        )
        if is_task_referenced and not is_interactive:
            continue

        is_managed = bool(
            srec.get("term_id")
            or srec.get("card_id")
            or skey_str in card_member_skeys
            or srec.get("managed")
            or srec.get("launcher")
        )
        if not allow_account_files and not is_managed:
            continue
        if active_codex_home_key:
            from .accounts import (
                _infer_home_from_transcript_path as _infer_h,
                usage_home_key as _usage_hkey,
            )

            raw_s_home = srec.get("cli_home")
            eff_s_home = (
                raw_s_home.strip()
                if isinstance(raw_s_home, str) and raw_s_home.strip()
                else _infer_h("codex", raw_tp.strip())
            )
            if eff_s_home:
                sess_hk = _usage_hkey("codex", eff_s_home)
                if sess_hk != active_codex_home_key:
                    continue

        is_closed = bool(srec.get("closed"))
        st_str = str(srec.get("status") or "").strip().lower()
        is_active = (not is_closed) and (st_str in _ACTIVE_MAIN_SESSION_STATUSES)
        recently_closed = False
        if not is_active:
            ref_dt = _parse_timestamp(
                srec.get("closed_at")
                or srec.get("ended_at")
                or srec.get("last_event_at")
                or srec.get("updated_at")
            )
            if ref_dt is not None and (now_sec - ref_dt.timestamp()) <= CLAUDE_RATE_CYCLE_RETENTION_SECONDS:
                recently_closed = True
            else:
                continue

        excl_wins: list[tuple[float, float]] = []
        if is_task_referenced:
            excl_wins.extend(wins_by_skey.get(skey_str, ()))
            if sid:
                excl_wins.extend(wins_by_nsid.get(sid, ()))
            excl_wins.extend(wins_by_path.get(norm_tp, ()))
        eligible.append((skey_str, srec, Path(raw_tp.strip()), recently_closed, excl_wins))

    if not eligible:
        return {}, stats

    stats["sessions_considered"] = len(eligible)
    home_key = active_codex_home_key or "codex:default"
    h16 = hashlib.sha256(home_key.encode("utf-8")).hexdigest()[:16]
    cx_dir = _rates_root(state_dir) / "codex" / h16
    cursors_path = cx_dir / "cursors.json"
    lock_path = cx_dir / "ingest.lock"

    state_doc = _load_rate_cursors_doc(cursors_path)

    saved_sessions: dict[str, dict[str, Any]] = state_doc["sessions"]
    last_ingest_dt = _parse_timestamp(state_doc.get("last_ingest_at"))
    has_unseen_eligible = any(skey not in saved_sessions for skey, _, _, _, _ in eligible)
    is_fresh = (
        not force_ingest
        and not has_unseen_eligible
        and last_ingest_dt is not None
        and (now_dt - last_ingest_dt).total_seconds() < CODEX_MAIN_INGEST_FRESHNESS_SECONDS
    )

    def _build_profiles_from_cursors() -> dict[str, dict[str, Any]]:
        out_profs: dict[str, dict[str, Any]] = {}
        for skey, srec, _, _, _ in eligible:
            cur = saved_sessions.get(skey)
            if not isinstance(cur, Mapping) or cur.get("missing"):
                continue
            b1m_raw = cur.get("buckets_1m") if isinstance(cur.get("buckets_1m"), Mapping) else {}
            b1m_int = {int(k): v for k, v in b1m_raw.items() if isinstance(v, list) and len(v) >= 1}
            b1, b5, b15 = _export_sparse_buckets(b1m_int, now_sec=now_sec)
            cyc_raw = cur.get("cycle_hourly") if isinstance(cur.get("cycle_hourly"), Mapping) else {}
            cyc_list = [
                [int(k), round(float(v[0]), 2), round(float(v[1]), 6) if len(v) > 1 and float(v[1]) >= 0.0 else None]
                for k, v in sorted(cyc_raw.items(), key=lambda kv: int(kv[0]))
                if int(k) + 3600 >= cut_cycle and isinstance(v, list) and len(v) >= 1
            ]
            tot_wt = float(cur.get("total_wt") or 0.0)
            priced_all = bool(cur.get("priced_all", False))
            tot_usd = float(cur.get("total_usd") or 0.0) if priced_all else None
            last_ev = float(cur.get("last_event_ts") or 0.0)
            if tot_wt <= 0.0 and not b15 and not cyc_list:
                continue
            rev_sig = _canonical_json_sha256(
                {"b15": b15, "b1": b1, "wt": round(tot_wt, 2), "off": int(cur.get("offset") or 0)}
            )[:12]
            out_profs[skey] = {
                "session_key": skey,
                "session_id": str(srec.get("session_id") or skey.split(":", 1)[-1]),
                "cli": "codex",
                "home_key": home_key,
                "pool": "codex",
                "model": cur.get("last_model"),
                "coverage": str(cur.get("coverage") or "partial"),
                "profile_revision": rev_sig,
                "total_weighted_tokens": round(tot_wt, 2),
                "total_cost_usd": round(tot_usd, 6) if tot_usd is not None else None,
                "weight_source": "model_price" if priced_all else "default_weights",
                "last_event_at": (
                    _to_utc_iso(datetime.fromtimestamp(last_ev, tz=timezone.utc))
                    if last_ev > 0.0
                    else None
                ),
                "buckets_1m": b1,
                "buckets_5m": b5,
                "buckets_15m": b15,
                "_cycle_hourly": cyc_list,
            }
        return out_profs

    if is_fresh:
        stats["skipped_fresh"] = True
        return _build_profiles_from_cursors(), stats

    if not _acquire_nonblocking_lock(lock_path, now_dt):
        stats["skipped_locked"] = True
        return _build_profiles_from_cursors(), stats

    try:
        remaining_global = CODEX_MAIN_MAX_CYCLE_BYTES
        n_el = len(eligible)
        start_idx = int(state_doc.get("rr_idx") or 0) % n_el
        ordered = []
        for item in eligible[start_idx:] + eligible[:start_idx]:
            # Every codex resume continues in a new rollout file: finish the previous one first,
            # or whatever it gained since the last cycle is never counted.
            prev = saved_sessions.get(item[0])
            old = str(prev.get("transcript_path") or "") if isinstance(prev, Mapping) else ""
            if old and old != str(item[2]) and prev.get("offset") is not None and Path(old).is_file():
                ordered.append((item[0], item[1], Path(old), False, item[4]))
            ordered.append(item)
        processed_count = 0

        for skey, srec, tpath, recently_closed, excl_wins in ordered:
            cur = saved_sessions.get(skey)
            if not isinstance(cur, dict):
                cur = {}
            if recently_closed and cur.get("closed_revisited"):
                continue
            if not tpath.is_file():
                cur["missing"] = True
                cur["updated_at"] = _to_utc_iso(now_dt)
                if recently_closed:
                    cur["closed_revisited"] = True
                saved_sessions[skey] = cur
                continue
            if remaining_global <= 0:
                break

            chunk_res = _read_transcript_incremental_chunk(
                tpath,
                cur,
                max_baseline_bytes=CODEX_MAIN_BASELINE_TAIL_BYTES,
                max_session_bytes=CODEX_MAIN_MAX_SESSION_BYTES,
                chunk_bytes=CODEX_MAIN_CHUNK_BYTES,
                max_line_bytes=CODEX_MAIN_MAX_LINE_BYTES,
                remaining_global=remaining_global,
            )
            if chunk_res is None:
                continue

            cur.pop("missing", None)
            if chunk_res.get("unchanged"):
                if recently_closed:
                    cur["closed_revisited"] = True
                    saved_sessions[skey] = cur
                processed_count += 1
                continue
            if chunk_res.get("skipped_no_budget"):
                continue

            stats["bytes_read"] += int(chunk_res["bytes_read"])
            remaining_global -= int(chunk_res["bytes_read"])
            stats["sessions_read"] += 1

            b1m_map: dict[int, list[float]] = {
                int(k): [float(v[0]), float(v[1])]
                for k, v in (cur.get("buckets_1m") or {}).items()
                if int(k) + 60 >= cut_24h and isinstance(v, list) and len(v) >= 2
            }
            cyc_map: dict[int, list[float]] = {
                int(k): [float(v[0]), float(v[1])]
                for k, v in (cur.get("cycle_hourly") or {}).items()
                if int(k) + 3600 >= cut_cycle and isinstance(v, list) and len(v) >= 2
            }

            need_resync = bool(chunk_res["need_resync"])
            read_start = int(chunk_res["read_start"])
            new_offset = int(chunk_res["new_offset"])
            file_size = int(chunk_res["file_size"])

            parsed = _parse_codex_incremental_lines(
                chunk_res["lines"],
                active_model=(
                    (srec.get("model") if isinstance(srec.get("model"), str) else None)
                    if need_resync
                    else (cur.get("last_model") or (srec.get("model") if isinstance(srec.get("model"), str) else None))
                ),
                prev_cum=None if need_resync else cur.get("last_cum_tokens"),
                pricing=pricing,
                buckets_1m=b1m_map,
                cycle_hourly=cyc_map,
                cut_24h=cut_24h,
                cut_cycle=cut_cycle,
                default_ts=now_sec,
                exclude_windows=excl_wins,
                read_start_zero=(read_start == 0 and need_resync),
                has_token_count=(not need_resync and bool(cur.get("has_token_count"))),
            )
            cur["has_token_count"] = bool(parsed["has_token_count"])
            if need_resync:
                cur["coverage"] = (
                    "complete"
                    if (read_start == 0 and not parsed["oversized_skipped"] and not parsed["discontinuity"])
                    else "partial"
                )
            elif (
                parsed["oversized_skipped"]
                or parsed["discontinuity"]
                or chunk_res["oversized_unterminated"]
                or chunk_res["truncated_by_budget"]
            ):
                cur["coverage"] = "partial"
            elif "coverage" not in cur:
                cur["coverage"] = "complete"
            cur["last_cum_tokens"] = parsed["cum"]
            cur["last_model"] = parsed["model"]
            prev_wt = float(cur.get("total_wt") or 0.0)
            cur["total_wt"] = round(prev_wt + parsed["delta_wt"], 4)
            if parsed["saw_usage"]:
                prev_priced = bool(cur.get("priced_all", True)) if (prev_wt > 0 or (need_resync and float(cur.get("total_wt") or 0.0) > 0)) else True
                cur["priced_all"] = prev_priced and parsed["all_priced"]
                cur["total_usd"] = round(float(cur.get("total_usd") or 0.0) + parsed["delta_usd"], 8)
            if parsed["last_event_ts"] > float(cur.get("last_event_ts") or 0.0):
                cur["last_event_ts"] = parsed["last_event_ts"]

            cur["transcript_path"] = str(tpath)
            cur["file_size"] = file_size
            cur["file_mtime_ns"] = int(chunk_res["mtime_ns"])
            cur["offset"] = new_offset
            cur["head_sha16"] = chunk_res["head_sha16"]
            cur["head_len"] = int(chunk_res["head_len"])
            cur["tail_sha16"] = chunk_res["tail_sha16"]
            cur["truncated_by_budget"] = bool(chunk_res["truncated_by_budget"])
            cur["buckets_1m"] = {str(k): [round(v[0], 4), round(v[1], 8)] for k, v in b1m_map.items()}
            cur["cycle_hourly"] = {str(k): [round(v[0], 4), round(v[1], 8)] for k, v in cyc_map.items()}
            cur["updated_at"] = _to_utc_iso(now_dt)
            if recently_closed and new_offset >= file_size:
                cur["closed_revisited"] = True
            saved_sessions[skey] = cur
            processed_count += 1

        # Prune stale cursor entries older than 8 days
        for old_sk in list(saved_sessions.keys()):
            upd_dt = _parse_timestamp(saved_sessions[old_sk].get("updated_at"))
            if upd_dt is not None and (now_sec - upd_dt.timestamp()) > CLAUDE_RATE_CYCLE_RETENTION_SECONDS:
                saved_sessions.pop(old_sk, None)

        state_doc["last_ingest_at"] = _to_utc_iso(now_dt)
        state_doc["rr_idx"] = (start_idx + max(1, processed_count)) % n_el
        state_doc["sessions"] = saved_sessions
        try:
            _atomic_write_json_fast(cursors_path, state_doc, compact=True)
        except (LivePathBlockedError, OSError):
            pass
    finally:
        _release_lock_quiet(lock_path)

    return _build_profiles_from_cursors(), stats


def _parse_agy_incremental_lines(
    lines: Sequence[bytes],
    *,
    active_model: str | None,
    prev_event_ts: float,
    pricing: Mapping[str, Any],
    buckets_1m: dict[int, list[float]],
    cycle_hourly: dict[int, list[float]],
    cut_24h: float,
    cut_cycle: float,
    default_ts: float,
    exclude_windows: Sequence[tuple[float, float]] | None = None,
) -> dict[str, Any]:
    """Process completed agy transcript JSONL lines into weighted-token/USD deltas with bounded memory."""
    cur_model = active_model
    delta_wt = 0.0
    delta_usd = 0.0
    all_priced = True
    saw_usage = False
    oversized_skipped = False
    last_event_ts = prev_event_ts if prev_event_ts > 0.0 else 0.0
    prev_ts = prev_event_ts if prev_event_ts > 0.0 else 0.0
    seen_steps: set[tuple[int, str]] = set()

    for raw_line in lines:
        if len(raw_line) > AGY_MAIN_MAX_LINE_BYTES:
            oversized_skipped = True
            continue
        stripped = raw_line.strip()
        if not stripped:
            continue
        if b"PLANNER_RESPONSE" not in stripped and b'"MODEL"' not in stripped:
            continue
        try:
            rec = json.loads(stripped.decode("utf-8", errors="replace"))
        except json.JSONDecodeError:
            continue
        if not isinstance(rec, Mapping):
            continue

        extracted = _extract_agy_planner_step(rec, seen_steps, fallback_model=cur_model)
        if extracted is None:
            continue
        ts_dt, m_key, step_split = extracted
        if m_key and m_key != "unknown":
            cur_model = m_key
        ev_ts = ts_dt.timestamp() if ts_dt is not None else default_ts

        if _ts_in_any_window(ev_ts, exclude_windows):
            prev_ts = ev_ts
            continue

        saw_usage = True
        if ev_ts > last_event_ts:
            last_event_ts = ev_ts
        wt_res = compute_weighted_tokens(step_split, pricing, "agy", cur_model)
        wt_val = float(wt_res["weighted_tokens"])
        usd_val = wt_res["cost_usd"]
        delta_wt += wt_val
        if usd_val is not None:
            delta_usd += float(usd_val)
        else:
            all_priced = False
        _add_to_sparse_buckets(
            buckets_1m,
            prev_ts if prev_ts > 0.0 else ev_ts,
            ev_ts,
            60,
            wt_val,
            usd_val,
            min_ts=cut_24h,
        )
        _add_to_sparse_buckets(
            cycle_hourly,
            prev_ts if prev_ts > 0.0 else ev_ts,
            ev_ts,
            3600,
            wt_val,
            usd_val,
            min_ts=cut_cycle,
        )
        prev_ts = ev_ts

    return {
        "model": cur_model,
        "delta_wt": delta_wt,
        "delta_usd": delta_usd,
        "all_priced": all_priced,
        "saw_usage": saw_usage,
        "oversized_skipped": oversized_skipped,
        "last_event_ts": last_event_ts,
    }


def _ingest_agy_main_sessions(
    *,
    state_dir: Path,
    sessions_raw: Mapping[str, Any],
    tasks_raw: Mapping[str, Any],
    pricing: Mapping[str, Any],
    now_dt: datetime,
    active_agy_home_key: str | None = None,
    default_agy_home: str | Path | None = None,
    allow_account_files: bool = False,
    force_ingest: bool = False,
    cards_raw: Any = None,
    terminals_raw: Mapping[str, Any] | None = None,
) -> tuple[dict[str, dict[str, Any]], dict[str, Any]]:
    """Bounded incremental agy interactive main-session transcript ingestion (V93).

    Mirrors _ingest_codex_main_sessions: 600s freshness, non-blocking per-account lock,
    64 KiB chunks, bounded tail baseline on first observation/resync, <=32 MiB per cycle,
    strict account/home filtering, and task-window subtraction.
    """
    stats = {
        "sessions_considered": 0,
        "sessions_read": 0,
        "bytes_read": 0,
        "skipped_fresh": False,
        "skipped_locked": False,
    }
    if not sessions_raw:
        return {}, stats

    now_sec = now_dt.timestamp()
    cut_24h = now_sec - CLAUDE_RATE_DISPLAY_RETENTION_SECONDS
    cut_cycle = now_sec - CLAUDE_RATE_CYCLE_RETENTION_SECONDS

    card_member_skeys = _collect_card_member_session_keys(cards_raw, terminals_raw)
    (
        covered_skeys,
        covered_nsids,
        covered_paths,
        wins_by_skey,
        wins_by_nsid,
        wins_by_path,
    ) = _collect_task_exclusion_windows(tasks_raw, now_sec)

    default_home_p = (
        Path(str(default_agy_home).strip())
        if default_agy_home is not None and str(default_agy_home).strip()
        else None
    )

    eligible: list[tuple[str, Mapping[str, Any], Path, bool, list[tuple[float, float]]]] = []
    for skey, srec in sorted(sessions_raw.items()):
        if not isinstance(srec, Mapping):
            continue
        if str(srec.get("cli") or "").strip().lower() != "agy":
            continue
        if srec.get("kind") == "native_subagent" or srec.get("is_native_subagent"):
            continue

        skey_str = str(skey)
        sid = str(srec.get("session_id") or "").strip()
        raw_tp = srec.get("transcript_path")
        tpath: Path | None = None
        if isinstance(raw_tp, str) and raw_tp.strip():
            tpath = _resolve_agy_transcript_path(Path(raw_tp.strip()))
        elif sid:
            raw_s_home = srec.get("cli_home")
            cand_home = (
                Path(raw_s_home.strip())
                if isinstance(raw_s_home, str) and raw_s_home.strip()
                else default_home_p
            )
            if cand_home is not None:
                tpath = _find_agy_transcript_by_sid(cand_home, sid)
        if tpath is None:
            continue

        norm_tp = _norm_guard_path(tpath, resolve_real=False)
        is_task_referenced = (
            skey_str in covered_skeys
            or (isinstance(srec.get("task_id"), str) and bool(srec["task_id"].strip()))
            or (bool(sid) and sid in covered_nsids)
            or norm_tp in covered_paths
        )
        is_interactive = _session_has_human_interactive_activity(
            skey_str, srec, card_member_skeys
        )
        if is_task_referenced and not is_interactive:
            continue

        is_managed = bool(
            srec.get("term_id")
            or srec.get("card_id")
            or skey_str in card_member_skeys
            or srec.get("managed")
            or srec.get("launcher")
        )
        if not allow_account_files and not is_managed:
            continue

        if active_agy_home_key:
            from .accounts import (
                _infer_home_from_transcript_path as _infer_h,
                usage_home_key as _usage_hkey,
            )

            raw_s_home = srec.get("cli_home")
            eff_s_home = (
                raw_s_home.strip()
                if isinstance(raw_s_home, str) and raw_s_home.strip()
                else _infer_h("agy", tpath)
            )
            if eff_s_home:
                sess_hk = _usage_hkey("agy", eff_s_home)
                if sess_hk != active_agy_home_key:
                    continue

        is_closed = bool(srec.get("closed"))
        st_str = str(srec.get("status") or "").strip().lower()
        is_active = (not is_closed) and (st_str in _ACTIVE_MAIN_SESSION_STATUSES)
        recently_closed = False
        if not is_active:
            ref_dt = _parse_timestamp(
                srec.get("closed_at")
                or srec.get("ended_at")
                or srec.get("last_event_at")
                or srec.get("updated_at")
            )
            if ref_dt is not None and (now_sec - ref_dt.timestamp()) <= CLAUDE_RATE_CYCLE_RETENTION_SECONDS:
                recently_closed = True
            else:
                continue

        excl_wins: list[tuple[float, float]] = []
        if is_task_referenced:
            excl_wins.extend(wins_by_skey.get(skey_str, ()))
            if sid:
                excl_wins.extend(wins_by_nsid.get(sid, ()))
            excl_wins.extend(wins_by_path.get(norm_tp, ()))
        eligible.append((skey_str, srec, tpath, recently_closed, excl_wins))

    if not eligible:
        return {}, stats

    stats["sessions_considered"] = len(eligible)
    home_key = active_agy_home_key or "agy:default"
    h16 = hashlib.sha256(home_key.encode("utf-8")).hexdigest()[:16]
    ag_dir = _rates_root(state_dir) / "agy" / h16
    cursors_path = ag_dir / "cursors.json"
    lock_path = ag_dir / "ingest.lock"

    state_doc = _load_rate_cursors_doc(cursors_path)

    saved_sessions: dict[str, dict[str, Any]] = state_doc["sessions"]
    last_ingest_dt = _parse_timestamp(state_doc.get("last_ingest_at"))
    has_unseen_eligible = any(skey not in saved_sessions for skey, _, _, _, _ in eligible)
    is_fresh = (
        not force_ingest
        and not has_unseen_eligible
        and last_ingest_dt is not None
        and (now_dt - last_ingest_dt).total_seconds() < AGY_MAIN_INGEST_FRESHNESS_SECONDS
    )

    def _build_profiles_from_cursors() -> dict[str, dict[str, Any]]:
        out_profs: dict[str, dict[str, Any]] = {}
        for skey, srec, _, _, _ in eligible:
            cur = saved_sessions.get(skey)
            if not isinstance(cur, Mapping) or cur.get("missing"):
                continue
            b1m_raw = cur.get("buckets_1m") if isinstance(cur.get("buckets_1m"), Mapping) else {}
            b1m_int = {int(k): v for k, v in b1m_raw.items() if isinstance(v, list) and len(v) >= 1}
            b1, b5, b15 = _export_sparse_buckets(b1m_int, now_sec=now_sec)
            cyc_raw = cur.get("cycle_hourly") if isinstance(cur.get("cycle_hourly"), Mapping) else {}
            cyc_list = [
                [int(k), round(float(v[0]), 2), round(float(v[1]), 6) if len(v) > 1 and float(v[1]) >= 0.0 else None]
                for k, v in sorted(cyc_raw.items(), key=lambda kv: int(kv[0]))
                if int(k) + 3600 >= cut_cycle and isinstance(v, list) and len(v) >= 1
            ]
            tot_wt = float(cur.get("total_wt") or 0.0)
            priced_all = bool(cur.get("priced_all", False))
            tot_usd = float(cur.get("total_usd") or 0.0) if priced_all else None
            last_ev = float(cur.get("last_event_ts") or 0.0)
            if tot_wt <= 0.0 and not b15 and not cyc_list:
                continue
            last_model = cur.get("last_model")
            if not last_model and isinstance(srec.get("extra"), Mapping):
                em = srec["extra"].get("model")
                if isinstance(em, str) and em.strip():
                    last_model = em.strip()
            pool_name = _canonical_pool_name("agy", None, model=str(last_model) if last_model else None)
            quota_only_prof = (
                (not priced_all)
                and bool(last_model)
                and _is_quota_only_unpriced_model(pricing, "agy", str(last_model))
            )
            rev_sig = _canonical_json_sha256(
                {"b15": b15, "b1": b1, "wt": round(tot_wt, 2), "off": int(cur.get("offset") or 0)}
            )[:12]
            out_profs[skey] = {
                "session_key": skey,
                "session_id": str(srec.get("session_id") or skey.split(":", 1)[-1]),
                "cli": "agy",
                "home_key": home_key,
                "pool": pool_name,
                "model": last_model,
                "coverage": str(cur.get("coverage") or "partial"),
                "profile_revision": rev_sig,
                "total_weighted_tokens": round(tot_wt, 2),
                "total_cost_usd": round(tot_usd, 6) if tot_usd is not None else None,
                "weight_source": "model_price" if priced_all else "default_weights",
                "quota_only_pricing": quota_only_prof,
                "cost_status": "known" if priced_all else ("quota_only" if quota_only_prof else "unknown"),
                "cost_label": QUOTA_ONLY_COST_LABEL if quota_only_prof else None,
                "last_event_at": (
                    _to_utc_iso(datetime.fromtimestamp(last_ev, tz=timezone.utc))
                    if last_ev > 0.0
                    else None
                ),
                "buckets_1m": b1,
                "buckets_5m": b5,
                "buckets_15m": b15,
                "_cycle_hourly": cyc_list,
            }
        return out_profs

    if is_fresh:
        stats["skipped_fresh"] = True
        return _build_profiles_from_cursors(), stats

    if not _acquire_nonblocking_lock(lock_path, now_dt):
        stats["skipped_locked"] = True
        return _build_profiles_from_cursors(), stats

    try:
        remaining_global = AGY_MAIN_MAX_CYCLE_BYTES
        n_el = len(eligible)
        start_idx = int(state_doc.get("rr_idx") or 0) % n_el
        ordered = eligible[start_idx:] + eligible[:start_idx]
        processed_count = 0

        for skey, srec, tpath, recently_closed, excl_wins in ordered:
            cur = saved_sessions.get(skey)
            if not isinstance(cur, dict):
                cur = {}
            if recently_closed and cur.get("closed_revisited"):
                continue
            if not tpath.is_file():
                cur["missing"] = True
                cur["updated_at"] = _to_utc_iso(now_dt)
                if recently_closed:
                    cur["closed_revisited"] = True
                saved_sessions[skey] = cur
                continue
            if remaining_global <= 0:
                break

            chunk_res = _read_transcript_incremental_chunk(
                tpath,
                cur,
                max_baseline_bytes=AGY_MAIN_BASELINE_TAIL_BYTES,
                max_session_bytes=AGY_MAIN_MAX_SESSION_BYTES,
                chunk_bytes=AGY_MAIN_CHUNK_BYTES,
                max_line_bytes=AGY_MAIN_MAX_LINE_BYTES,
                remaining_global=remaining_global,
            )
            if chunk_res is None:
                continue

            cur.pop("missing", None)
            if chunk_res.get("unchanged"):
                if recently_closed:
                    cur["closed_revisited"] = True
                    saved_sessions[skey] = cur
                processed_count += 1
                continue
            if chunk_res.get("skipped_no_budget"):
                continue

            stats["bytes_read"] += int(chunk_res["bytes_read"])
            remaining_global -= int(chunk_res["bytes_read"])
            stats["sessions_read"] += 1

            b1m_map: dict[int, list[float]] = {
                int(k): [float(v[0]), float(v[1])]
                for k, v in (cur.get("buckets_1m") or {}).items()
                if int(k) + 60 >= cut_24h and isinstance(v, list) and len(v) >= 2
            }
            cyc_map: dict[int, list[float]] = {
                int(k): [float(v[0]), float(v[1])]
                for k, v in (cur.get("cycle_hourly") or {}).items()
                if int(k) + 3600 >= cut_cycle and isinstance(v, list) and len(v) >= 2
            }
            extra_model = (
                srec.get("extra", {}).get("model")
                if isinstance(srec.get("extra"), Mapping)
                else None
            )
            fb_model = (
                srec.get("model")
                if isinstance(srec.get("model"), str) and srec["model"].strip()
                else (extra_model if isinstance(extra_model, str) and extra_model.strip() else None)
            )

            need_resync = bool(chunk_res["need_resync"])
            read_start = int(chunk_res["read_start"])
            new_offset = int(chunk_res["new_offset"])
            file_size = int(chunk_res["file_size"])

            parsed = _parse_agy_incremental_lines(
                chunk_res["lines"],
                active_model=fb_model if need_resync else (cur.get("last_model") or fb_model),
                prev_event_ts=0.0 if need_resync else float(cur.get("last_event_ts") or 0.0),
                pricing=pricing,
                buckets_1m=b1m_map,
                cycle_hourly=cyc_map,
                cut_24h=cut_24h,
                cut_cycle=cut_cycle,
                default_ts=now_sec,
                exclude_windows=excl_wins,
            )
            if need_resync:
                cur["coverage"] = (
                    "complete"
                    if (read_start == 0 and not parsed["oversized_skipped"])
                    else "partial"
                )
            elif (
                parsed["oversized_skipped"]
                or chunk_res["oversized_unterminated"]
                or chunk_res["truncated_by_budget"]
            ):
                cur["coverage"] = "partial"
            elif "coverage" not in cur:
                cur["coverage"] = "complete"
            cur["last_model"] = parsed["model"]
            prev_wt = float(cur.get("total_wt") or 0.0)
            cur["total_wt"] = round(prev_wt + parsed["delta_wt"], 4)
            if parsed["saw_usage"]:
                prev_priced = bool(cur.get("priced_all", True)) if (prev_wt > 0 or (need_resync and float(cur.get("total_wt") or 0.0) > 0)) else True
                cur["priced_all"] = prev_priced and parsed["all_priced"]
                cur["total_usd"] = round(float(cur.get("total_usd") or 0.0) + parsed["delta_usd"], 8)
            if parsed["last_event_ts"] > float(cur.get("last_event_ts") or 0.0):
                cur["last_event_ts"] = parsed["last_event_ts"]

            cur["transcript_path"] = str(tpath)
            cur["file_size"] = file_size
            cur["file_mtime_ns"] = int(chunk_res["mtime_ns"])
            cur["offset"] = new_offset
            cur["head_sha16"] = chunk_res["head_sha16"]
            cur["head_len"] = int(chunk_res["head_len"])
            cur["tail_sha16"] = chunk_res["tail_sha16"]
            cur["truncated_by_budget"] = bool(chunk_res["truncated_by_budget"])
            cur["buckets_1m"] = {str(k): [round(v[0], 4), round(v[1], 8)] for k, v in b1m_map.items()}
            cur["cycle_hourly"] = {str(k): [round(v[0], 4), round(v[1], 8)] for k, v in cyc_map.items()}
            cur["updated_at"] = _to_utc_iso(now_dt)
            if recently_closed and new_offset >= file_size:
                cur["closed_revisited"] = True
            saved_sessions[skey] = cur
            processed_count += 1

        for old_sk in list(saved_sessions.keys()):
            upd_dt = _parse_timestamp(saved_sessions[old_sk].get("updated_at"))
            if upd_dt is not None and (now_sec - upd_dt.timestamp()) > CLAUDE_RATE_CYCLE_RETENTION_SECONDS:
                saved_sessions.pop(old_sk, None)

        state_doc["last_ingest_at"] = _to_utc_iso(now_dt)
        state_doc["rr_idx"] = (start_idx + max(1, processed_count)) % n_el
        state_doc["sessions"] = saved_sessions
        try:
            _atomic_write_json_fast(cursors_path, state_doc, compact=True)
        except (LivePathBlockedError, OSError):
            pass
    finally:
        _release_lock_quiet(lock_path)

    return _build_profiles_from_cursors(), stats


def _build_session_task_windows(
    cli: str,
    task_items: Sequence[tuple[str, Mapping[str, Any]]],
) -> list[dict[str, Any]]:
    """Build sorted, non-overlapping per-task execution windows for tasks sharing one transcript."""
    raw_wins: list[dict[str, Any]] = []
    slack_before = 1.0 if cli == "agy" else 0.5
    for tid, trec in task_items:
        t_status = str(trec.get("status") or "").strip().lower()
        is_active = t_status in ("running", "waiting_approval", "waiting_user")
        s_dt = _parse_timestamp(trec.get("started_at") or (trec.get("created_at") if is_active else None))
        if s_dt is None:
            continue
        s_ts = s_dt.timestamp()
        if is_active:
            e_ts: float | None = None
        else:
            e_dt = _parse_timestamp(trec.get("ended_at") or trec.get("updated_at"))
            e_ts = max(s_ts, e_dt.timestamp()) if e_dt is not None else None
        fb_m = (
            trec.get("target_snapshot", {}).get("resolvedModel")
            if isinstance(trec.get("target_snapshot"), Mapping)
            else None
        ) or trec.get("model")
        raw_wins.append(
            {
                "tid": tid,
                "s_ts": s_ts,
                "e_ts": e_ts,
                "win_s": s_ts - slack_before,
                "win_e": (e_ts + 2.0) if e_ts is not None else None,
                "fb_model": str(fb_m).strip() if isinstance(fb_m, str) and fb_m.strip() else None,
                "is_active": is_active,
            }
        )
    raw_wins.sort(key=lambda w: w["s_ts"])
    for idx in range(1, len(raw_wins)):
        prev = raw_wins[idx - 1]
        cur = raw_wins[idx]
        if prev["e_ts"] is not None and prev["win_e"] is not None:
            if prev["win_e"] > cur["win_s"] and cur["s_ts"] >= prev["e_ts"]:
                mid = 0.5 * (prev["e_ts"] + cur["s_ts"])
                prev["win_e"] = mid
                cur["win_s"] = mid
    return raw_wins


def _credit_task_incremental_step(
    *,
    cli: str,
    ev_ts: float,
    model_key: str | None,
    step_split: Mapping[str, int],
    reason_delta: int,
    pricing: Mapping[str, Any],
    task_wins: Sequence[dict[str, Any]],
    task_states: dict[str, dict[str, Any]],
    cut_24h: float,
) -> bool:
    """Attribute a single parsed incremental event to the matching task window on this transcript."""
    matched: dict[str, Any] | None = None
    for w in task_wins:
        if ev_ts < w["win_s"]:
            continue
        if w["win_e"] is not None and ev_ts > w["win_e"]:
            continue
        matched = w
        break
    if matched is None:
        return False

    tid = matched["tid"]
    tstate = task_states.get(tid)
    if tstate is None:
        tstate = {
            "buckets_1m": {},
            "by_model": {},
            "last_model": None,
            "last_event_ts": 0.0,
        }
        task_states[tid] = tstate

    eff_model = model_key or matched["fb_model"] or tstate.get("last_model") or "unknown"
    b_ev_ts = max(ev_ts, float(matched["s_ts"]))
    if matched["e_ts"] is not None:
        b_ev_ts = min(b_ev_ts, float(matched["e_ts"]))

    bm = tstate["by_model"]
    slot_m = bm.get(eff_model)
    if slot_m is None:
        bm[eff_model] = [
            int(step_split.get("input", 0)),
            int(step_split.get("cached_input", 0)),
            int(step_split.get("cache_write", 0)),
            int(step_split.get("output", 0)),
            max(0, int(reason_delta)),
        ]
    else:
        slot_m[0] += int(step_split.get("input", 0))
        slot_m[1] += int(step_split.get("cached_input", 0))
        slot_m[2] += int(step_split.get("cache_write", 0))
        slot_m[3] += int(step_split.get("output", 0))
        slot_m[4] += max(0, int(reason_delta))

    wt_res = compute_weighted_tokens(step_split, pricing, cli, eff_model)
    wt_val = float(wt_res["weighted_tokens"])
    usd_val = wt_res["cost_usd"]
    prev_t_ts = float(tstate.get("last_event_ts") or 0.0)
    _add_to_sparse_buckets(
        tstate["buckets_1m"],
        prev_t_ts if prev_t_ts > 0.0 else b_ev_ts,
        b_ev_ts,
        60,
        wt_val,
        usd_val,
        min_ts=cut_24h,
    )
    if b_ev_ts > prev_t_ts:
        tstate["last_event_ts"] = b_ev_ts
    tstate["last_model"] = eff_model
    return True


def _parse_codex_task_incremental_lines(
    lines: Sequence[bytes],
    *,
    active_model: str | None,
    prev_cum: list[int] | None,
    prev_reason: int,
    read_start_zero: bool,
    pricing: Mapping[str, Any],
    task_wins: Sequence[dict[str, Any]],
    task_states: dict[str, dict[str, Any]],
    cut_24h: float,
    default_ts: float,
    has_token_count: bool = False,
) -> dict[str, Any]:
    """Process completed Codex rollout JSONL lines into per-task sparse 1m buckets and raw tokens."""
    cur_model = active_model
    if isinstance(prev_cum, list) and len(prev_cum) == 5:
        cur_cum: list[int] | None = list(prev_cum)
        cur_reason = max(0, int(prev_reason))
    elif read_start_zero:
        cur_cum = [0, 0, 0, 0, 0]
        cur_reason = 0
    else:
        cur_cum = None
        cur_reason = 0

    use_records = not (has_token_count or _codex_lines_have_token_count(lines))
    # A forked or resumed transcript opens with the parent's cumulative total, so the first event
    # read from the start of a file is credited by its own step (last_token_usage).
    first_total_pending = read_start_zero and not (isinstance(prev_cum, list) and len(prev_cum) == 5)
    # A running total built from records alone already holds the response the next token_count reports
    total_from_records = cur_cum is not None and not first_total_pending and not has_token_count
    oversized_skipped = False
    discontinuity = False
    saw_usage = False
    last_event_ts = 0.0

    for raw_line in lines:
        if len(raw_line) > TASK_INGEST_MAX_LINE_BYTES:
            oversized_skipped = True
            continue
        stripped = raw_line.strip()
        if not stripped:
            continue
        if (
            b"token_count" not in stripped
            and b"turn_context" not in stripped
            and b"session_meta" not in stripped
            and b"token_usage_record" not in stripped
        ):
            continue
        try:
            rec = json.loads(stripped.decode("utf-8", errors="replace"))
        except json.JSONDecodeError:
            continue
        if not isinstance(rec, Mapping):
            continue

        rm = _extract_codex_model_from_record(rec)
        if rm:
            cur_model = rm
        rtype = rec.get("type")
        payload = rec.get("payload")
        if not isinstance(payload, Mapping):
            continue
        ts_dt = _parse_timestamp(rec.get("timestamp"))
        ev_ts = ts_dt.timestamp() if ts_dt is not None else default_ts

        step_split: dict[str, int] | None = None
        reason_delta = 0
        if rtype == "event_msg" and payload.get("type") == "token_count":
            info = payload.get("info")
            if not isinstance(info, Mapping):
                continue
            tot_blk = info.get("total_token_usage")
            last_blk = info.get("last_token_usage")
            tot_tup = _codex_raw_usage_tuple(tot_blk)
            last_tup = _codex_raw_usage_tuple(last_blk)
            tot_reason = (
                _nonneg_int(tot_blk.get("reasoning_output_tokens"))
                if isinstance(tot_blk, Mapping)
                else 0
            )
            last_reason = (
                _nonneg_int(last_blk.get("reasoning_output_tokens"))
                if isinstance(last_blk, Mapping)
                else 0
            )
            if tot_tup is not None:
                if total_from_records:
                    total_from_records = False
                    cur_cum = list(tot_tup)
                    cur_reason = tot_reason
                    continue
                if cur_cum is None:
                    cur_cum = list(tot_tup)
                    cur_reason = tot_reason
                    if ev_ts > last_event_ts:
                        last_event_ts = ev_ts
                    if last_tup is not None:
                        step_split = _codex_split_uncached(*last_tup)
                        reason_delta = last_reason
                    else:
                        continue
                else:
                    if first_total_pending and last_tup is not None and sum(cur_cum) == 0:
                        diffs = list(last_tup)
                        cur_reason = max(0, tot_reason - last_reason)
                    else:
                        diffs = [tot_tup[i] - cur_cum[i] for i in range(5)]
                    first_total_pending = False
                    if diffs[0] == 0 and diffs[1] == 0 and diffs[2] == 0 and diffs[3] == 0:
                        continue
                    if diffs[0] >= 0 and diffs[1] >= 0 and diffs[2] >= 0 and diffs[3] >= 0:
                        step_split = _codex_split_uncached(*diffs)
                        reason_delta = max(0, tot_reason - cur_reason)
                        cur_cum = list(tot_tup)
                        cur_reason = tot_reason
                    else:
                        discontinuity = True
                        cur_cum = list(tot_tup)
                        cur_reason = tot_reason
                        if last_tup is not None:
                            step_split = _codex_split_uncached(*last_tup)
                            reason_delta = last_reason
                        else:
                            continue
            elif last_tup is not None:
                step_split = _codex_split_uncached(*last_tup)
                reason_delta = last_reason
        elif rtype == "token_usage_record" and use_records:
            u_blk = payload.get("usage")
            u_tup = _codex_raw_usage_tuple(u_blk)
            if u_tup is not None:
                step_split = _codex_split_uncached(*u_tup)
                reason_delta = (
                    _nonneg_int(u_blk.get("reasoning_output_tokens"))
                    if isinstance(u_blk, Mapping)
                    else 0
                )
                if cur_cum is not None:
                    # Keep the running total in step, so a later token_count adds nothing twice
                    cur_cum = [cur_cum[i] + u_tup[i] for i in range(5)]
                    cur_reason += reason_delta

        if step_split is None or step_split["total"] <= 0:
            continue
        if ev_ts > last_event_ts:
            last_event_ts = ev_ts
        if _credit_task_incremental_step(
            cli="codex",
            ev_ts=ev_ts,
            model_key=cur_model,
            step_split=step_split,
            reason_delta=reason_delta,
            pricing=pricing,
            task_wins=task_wins,
            task_states=task_states,
            cut_24h=cut_24h,
        ):
            saw_usage = True

    return {
        "model": cur_model,
        "cum": cur_cum,
        "reason": cur_reason,
        "saw_usage": saw_usage,
        "oversized_skipped": oversized_skipped,
        "discontinuity": discontinuity,
        "last_event_ts": last_event_ts,
        "has_token_count": not use_records,
    }


def _parse_agy_task_incremental_lines(
    lines: Sequence[bytes],
    *,
    active_model: str | None,
    prev_step_sigs: Sequence[Sequence[Any]] | None,
    pricing: Mapping[str, Any],
    task_wins: Sequence[dict[str, Any]],
    task_states: dict[str, dict[str, Any]],
    cut_24h: float,
    default_ts: float,
) -> dict[str, Any]:
    """Process completed agy transcript JSONL lines into per-task sparse 1m buckets and raw tokens."""
    cur_model = active_model
    oversized_skipped = False
    saw_usage = False
    last_event_ts = 0.0
    step_sig_order: list[tuple[int, str]] = []
    seen_steps: set[tuple[int, str]] = set()
    if prev_step_sigs:
        for item in prev_step_sigs:
            if isinstance(item, (list, tuple)) and len(item) >= 2:
                try:
                    sig = (int(item[0]), str(item[1]))
                    if sig not in seen_steps:
                        seen_steps.add(sig)
                        step_sig_order.append(sig)
                except (TypeError, ValueError):
                    continue

    for raw_line in lines:
        if len(raw_line) > TASK_INGEST_MAX_LINE_BYTES:
            oversized_skipped = True
            continue
        stripped = raw_line.strip()
        if not stripped:
            continue
        if b"PLANNER_RESPONSE" not in stripped and b'"MODEL"' not in stripped:
            continue
        try:
            rec = json.loads(stripped.decode("utf-8", errors="replace"))
        except json.JSONDecodeError:
            continue
        if not isinstance(rec, Mapping):
            continue

        step_idx = rec.get("step_index")
        ts_raw = rec.get("created_at") if rec.get("created_at") is not None else rec.get("timestamp")
        prev_seen_len = len(seen_steps)
        extracted = _extract_agy_planner_step(rec, seen_steps, fallback_model=cur_model)
        if extracted is None:
            continue
        if type(step_idx) is int and len(seen_steps) > prev_seen_len:
            step_sig_order.append((step_idx, str(ts_raw or "")))
        ts_dt, m_key, step_split = extracted
        if m_key and m_key != "unknown":
            cur_model = m_key
        ev_ts = ts_dt.timestamp() if ts_dt is not None else default_ts
        reason_delta = _nonneg_int(
            rec.get("reasoning_tokens")
            if rec.get("reasoning_tokens") is not None
            else (
                rec.get("thoughts_tokens")
                if rec.get("thoughts_tokens") is not None
                else (
                    rec.get("reasoning_output_tokens")
                    if rec.get("reasoning_output_tokens") is not None
                    else rec.get("reasoning")
                )
            )
        )
        if ev_ts > last_event_ts:
            last_event_ts = ev_ts
        if _credit_task_incremental_step(
            cli="agy",
            ev_ts=ev_ts,
            model_key=cur_model,
            step_split=step_split,
            reason_delta=reason_delta,
            pricing=pricing,
            task_wins=task_wins,
            task_states=task_states,
            cut_24h=cut_24h,
        ):
            saw_usage = True

    tail_sigs = [[s[0], s[1]] for s in step_sig_order[-TASK_INGEST_MAX_STEP_SIGS:]]
    return {
        "model": cur_model,
        "step_sigs": tail_sigs,
        "saw_usage": saw_usage,
        "oversized_skipped": oversized_skipped,
        "last_event_ts": last_event_ts,
    }


def _ingest_task_sessions(
    *,
    state_dir: Path,
    tasks_raw: Mapping[str, Any],
    sessions_raw: Mapping[str, Any],
    tasks_usage: Mapping[str, Mapping[str, Any]],
    pricing: Mapping[str, Any],
    provider_home_by_cli: Mapping[str, str],
    default_codex_sessions: Path,
    default_agy_home: Path | None,
    now_dt: datetime,
    non_blocking: bool = False,
    allow_account_files: bool = False,
    max_sessions_per_cycle: int = TASK_INGEST_MAX_SESSIONS_PER_CYCLE,
) -> tuple[dict[str, dict[str, Any]], dict[str, Any]]:
    """Bounded incremental per-minute bucket & live-rate ingestion for delegated codex/agy task sessions.

    Reuses the shared offset/hash chunk reader (`_read_transcript_incremental_chunk`) and per-home
    `rates/<cli>/<h16>/cursors.json` store (`task_sessions` section) without touching `main_sessions`.
    Running tasks are read incrementally on every refresh when their transcript grows; finished tasks
    within the 24h retained window perform at most one final catch-up read and are then served with
    zero transcript opens.
    """
    from .accounts import usage_home_key

    stats: dict[str, Any] = {
        "sessions_considered": 0,
        "sessions_cached": 0,
        "sessions_read": 0,
        "sessions_deferred": 0,
        "bytes_read": 0,
        "skipped_locked": False,
    }
    if not tasks_raw:
        return {}, stats

    now_sec = now_dt.timestamp()
    cut_24h = now_sec - TASK_INGEST_RETENTION_SECONDS

    # 1. Group eligible tasks by (cli, home_key, task_session_cursor_key)
    groups: dict[tuple[str, str, str], dict[str, Any]] = {}
    for tid, trec in sorted(tasks_raw.items()):
        if not isinstance(trec, Mapping):
            continue
        if trec.get("kind") == "native_subagent" or trec.get("is_native_subagent"):
            continue
        cli = str(trec.get("cli") or "").strip().lower()
        if cli not in ("codex", "agy"):
            continue
        t_status = str(trec.get("status") or "").strip().lower()
        is_active = t_status in ("running", "waiting_approval", "waiting_user")
        is_terminal = t_status in _TERMINAL_TASK_STATUSES
        if not is_active and not is_terminal:
            continue

        tid_str = str(tid)
        u_rec = tasks_usage.get(tid_str) if isinstance(tasks_usage, Mapping) else None
        if is_terminal:
            if isinstance(u_rec, Mapping):
                if u_rec.get("observation_quality") == "no_usage" or u_rec.get("usage_status") == "no_usage":
                    continue
                if u_rec.get("buckets_1m") or u_rec.get("buckets_5m") or u_rec.get("buckets_15m"):
                    continue
            end_dt = _parse_timestamp(
                trec.get("ended_at") or trec.get("updated_at") or trec.get("started_at")
            )
            if end_dt is None or end_dt.timestamp() < cut_24h:
                continue

        raw_skey = trec.get("session_key")
        skey_s = raw_skey.strip() if isinstance(raw_skey, str) and raw_skey.strip() else None
        raw_nsid = trec.get("native_session_id")
        nsid_s = raw_nsid.strip() if isinstance(raw_nsid, str) and raw_nsid.strip() else None
        raw_tp = trec.get("transcript_path")
        tp_s = raw_tp.strip() if isinstance(raw_tp, str) and raw_tp.strip() else None

        # Terminal tasks require a recorded native session; active tasks also accept direct transcript_path.
        if is_terminal and not (skey_s or nsid_s):
            continue
        if is_active and not (skey_s or nsid_s or tp_s):
            continue

        t_skey = skey_s or (f"{cli}:{nsid_s}" if nsid_s else f"{cli}:task:{tid_str}")
        raw_cli_home = trec.get("cli_home")
        if (not isinstance(raw_cli_home, str) or not raw_cli_home.strip()) and skey_s:
            linked_s = sessions_raw.get(skey_s)
            if isinstance(linked_s, Mapping):
                raw_cli_home = linked_s.get("cli_home")
        if isinstance(raw_cli_home, str) and raw_cli_home.strip():
            try:
                home_key = usage_home_key(cli, raw_cli_home.strip())
            except Exception:
                home_key = str(provider_home_by_cli.get(cli) or f"{cli}:default")
        else:
            home_key = str(provider_home_by_cli.get(cli) or f"{cli}:default")

        gkey = (cli, home_key, t_skey)
        grp = groups.get(gkey)
        ref_dt = _parse_timestamp(
            trec.get("updated_at") or trec.get("ended_at") or trec.get("started_at") or trec.get("created_at")
        )
        ref_ts = ref_dt.timestamp() if ref_dt is not None else 0.0
        if grp is None:
            grp = {
                "cli": cli,
                "home_key": home_key,
                "t_skey": t_skey,
                "tasks": [],
                "has_active": False,
                "newest_ts": 0.0,
            }
            groups[gkey] = grp
        grp["tasks"].append((tid_str, trec))
        if is_active:
            grp["has_active"] = True
        if ref_ts > grp["newest_ts"]:
            grp["newest_ts"] = ref_ts

    if not groups:
        return {}, stats

    stats["sessions_considered"] = len(groups)

    # 2. Load per-(cli, home_key) cursor stores once
    home_docs: dict[tuple[str, str], dict[str, Any]] = {}
    home_paths: dict[tuple[str, str], tuple[Path, Path]] = {}
    for cli, home_key, _ in groups.keys():
        hk_pair = (cli, home_key)
        if hk_pair in home_docs:
            continue
        h16 = hashlib.sha256(home_key.encode("utf-8")).hexdigest()[:16]
        cdir = _rates_root(state_dir) / cli / h16
        cpath = cdir / "cursors.json"
        lpath = cdir / "ingest.lock"
        home_paths[hk_pair] = (cpath, lpath)
        home_docs[hk_pair] = _load_rate_cursors_doc(cpath)

    def _task_terminal_sig(trec: Mapping[str, Any]) -> str:
        return "|".join(
            str(trec.get(k) or "").strip()
            for k in ("status", "started_at", "ended_at", "native_session_id", "session_key")
        )

    def _is_group_finalized(grp: Mapping[str, Any], cur: Mapping[str, Any] | None) -> bool:
        if grp["has_active"] or not isinstance(cur, Mapping):
            return False
        if not cur.get("closed_revisited"):
            return False
        if cur.get("missing") and bool(allow_account_files) and not bool(cur.get("missing_allow_discovery")):
            return False
        fin_map = cur.get("finalized_tasks")
        if not isinstance(fin_map, Mapping):
            return False
        for tid_str, trec in grp["tasks"]:
            if fin_map.get(tid_str) != _task_terminal_sig(trec):
                return False
        return True

    # Partition into finalized (zero-open cache hits) vs pending (active first, then newest terminal)
    pending_groups: list[dict[str, Any]] = []
    for gkey, grp in sorted(groups.items()):
        doc = home_docs[(grp["cli"], grp["home_key"])]
        cur = doc["task_sessions"].get(grp["t_skey"])
        if _is_group_finalized(grp, cur):
            stats["sessions_cached"] += 1
        else:
            pending_groups.append(grp)

    # Order pending: active (running) first, then newest terminal first
    pending_groups.sort(
        key=lambda g: (0 if g["has_active"] else 1, -float(g["newest_ts"]), g["t_skey"])
    )

    if pending_groups:
        # Acquire per-home non-blocking locks only for homes with pending work
        pending_homes = sorted({(g["cli"], g["home_key"]) for g in pending_groups})
        locked_homes: set[tuple[str, str]] = set()
        dirty_homes: set[tuple[str, str]] = set()
        for hk_pair in pending_homes:
            _, lpath = home_paths[hk_pair]
            if _acquire_nonblocking_lock(lpath, now_dt):
                locked_homes.add(hk_pair)
            else:
                stats["skipped_locked"] = True

        try:
            remaining_bytes = TASK_INGEST_MAX_CYCLE_BYTES
            max_reads = max(1, int(max_sessions_per_cycle))
            reads_done = 0
            lookup_budget = _new_lookup_budget(non_blocking=bool(non_blocking))
            dir_index: dict[str, dict[str, Any]] = {}

            for g_idx, grp in enumerate(pending_groups):
                hk_pair = (grp["cli"], grp["home_key"])
                if hk_pair not in locked_homes:
                    stats["sessions_deferred"] += 1
                    continue
                if reads_done >= max_reads or remaining_bytes <= 0:
                    stats["sessions_deferred"] += len(pending_groups) - g_idx
                    break

                cli = grp["cli"]
                t_skey = grp["t_skey"]
                doc = home_docs[hk_pair]
                saved_ts: dict[str, Any] = doc["task_sessions"]
                cur = saved_ts.get(t_skey)
                if not isinstance(cur, dict):
                    cur = {}

                # Resolve transcript path (reuse validated cached path first to avoid directory lookups)
                tpath: Path | None = None
                miss_reason: str | None = None
                cached_tp = cur.get("transcript_path")
                if isinstance(cached_tp, str) and cached_tp.strip():
                    cand_cached = Path(cached_tp.strip())
                    if cli == "agy":
                        cand_cached = _resolve_agy_transcript_path(cand_cached)
                    try:
                        if cand_cached.is_file():
                            tpath = cand_cached
                    except OSError:
                        tpath = None

                if tpath is None:
                    for _, trec in grp["tasks"]:
                        _, cand, m_reason = _resolve_task_transcript_with_reason(
                            trec,
                            sessions_raw,
                            default_codex_sessions=default_codex_sessions,
                            default_agy_home=default_agy_home,
                            strict_home=True,
                            allow_broad_discovery=bool(allow_account_files),
                            lookup_budget=lookup_budget,
                            dir_index=dir_index,
                        )
                        if m_reason == "lookup_budget_exhausted":
                            miss_reason = m_reason
                            break
                        if cand is not None and cand.is_file():
                            tpath = cand
                            miss_reason = None
                            break
                        if miss_reason is None:
                            miss_reason = m_reason

                if miss_reason == "lookup_budget_exhausted":
                    stats["sessions_deferred"] += len(pending_groups) - g_idx
                    break

                if tpath is None or not tpath.is_file():
                    if not grp["has_active"]:
                        cur["missing"] = True
                        cur["missing_allow_discovery"] = bool(allow_account_files)
                        cur["closed_revisited"] = True
                        fin_map = cur.setdefault("finalized_tasks", {})
                        if not isinstance(fin_map, dict):
                            fin_map = {}
                            cur["finalized_tasks"] = fin_map
                        for tid_str, trec in grp["tasks"]:
                            fin_map[tid_str] = _task_terminal_sig(trec)
                        cur["updated_at"] = _to_utc_iso(now_dt)
                        saved_ts[t_skey] = cur
                        dirty_homes.add(hk_pair)
                    continue

                chunk_res = _read_transcript_incremental_chunk(
                    tpath,
                    cur,
                    max_baseline_bytes=TASK_INGEST_BASELINE_TAIL_BYTES,
                    max_session_bytes=TASK_INGEST_MAX_SESSION_BYTES,
                    chunk_bytes=TASK_INGEST_CHUNK_BYTES,
                    max_line_bytes=TASK_INGEST_MAX_LINE_BYTES,
                    remaining_global=remaining_bytes,
                )
                if chunk_res is None:
                    continue

                if chunk_res.get("unchanged"):
                    stats["sessions_cached"] += 1
                    if not grp["has_active"]:
                        fin_map = cur.setdefault("finalized_tasks", {})
                        if not isinstance(fin_map, dict):
                            fin_map = {}
                            cur["finalized_tasks"] = fin_map
                        for tid_str, trec in grp["tasks"]:
                            fin_map[tid_str] = _task_terminal_sig(trec)
                        cur["closed_revisited"] = True
                        cur["updated_at"] = _to_utc_iso(now_dt)
                        saved_ts[t_skey] = cur
                        dirty_homes.add(hk_pair)
                    continue

                if chunk_res.get("skipped_no_budget"):
                    stats["sessions_deferred"] += len(pending_groups) - g_idx
                    break

                cur.pop("missing", None)
                stats["bytes_read"] += int(chunk_res["bytes_read"])
                remaining_bytes -= int(chunk_res["bytes_read"])
                stats["sessions_read"] += 1
                reads_done += 1

                need_resync = bool(chunk_res["need_resync"])
                read_start = int(chunk_res["read_start"])
                new_offset = int(chunk_res["new_offset"])
                file_size = int(chunk_res["file_size"])

                # Hydrate existing per-task mutable state (reset on resync to avoid duplicate attribution)
                task_states: dict[str, dict[str, Any]] = {}
                if not need_resync and isinstance(cur.get("tasks"), Mapping):
                    for old_tid, old_ts in cur["tasks"].items():
                        if not isinstance(old_ts, Mapping):
                            continue
                        b1m_h: dict[int, list[float]] = {
                            int(k): [float(v[0]), float(v[1])]
                            for k, v in (old_ts.get("buckets_1m") or {}).items()
                            if int(k) + 60 >= cut_24h and isinstance(v, list) and len(v) >= 2
                        }
                        bm_h: dict[str, list[int]] = {}
                        if isinstance(old_ts.get("by_model"), Mapping):
                            for mk, mv in old_ts["by_model"].items():
                                if isinstance(mv, list) and len(mv) >= 4:
                                    bm_h[str(mk)] = [
                                        _nonneg_int(mv[0]),
                                        _nonneg_int(mv[1]),
                                        _nonneg_int(mv[2]),
                                        _nonneg_int(mv[3]),
                                        _nonneg_int(mv[4]) if len(mv) >= 5 else 0,
                                    ]
                        task_states[str(old_tid)] = {
                            "buckets_1m": b1m_h,
                            "by_model": bm_h,
                            "last_model": old_ts.get("last_model"),
                            "last_event_ts": float(old_ts.get("last_event_ts") or 0.0),
                        }

                task_wins = _build_session_task_windows(cli, grp["tasks"])
                fb_session_model = None
                for w in task_wins:
                    if w["fb_model"]:
                        fb_session_model = w["fb_model"]
                        break

                if cli == "codex":
                    parsed = _parse_codex_task_incremental_lines(
                        chunk_res["lines"],
                        active_model=(
                            fb_session_model
                            if need_resync
                            else (cur.get("last_model") or fb_session_model)
                        ),
                        prev_cum=None if need_resync else cur.get("last_cum_tokens"),
                        prev_reason=0 if need_resync else int(cur.get("last_cum_reason") or 0),
                        read_start_zero=(need_resync and read_start == 0),
                        pricing=pricing,
                        task_wins=task_wins,
                        task_states=task_states,
                        cut_24h=cut_24h,
                        default_ts=now_sec,
                        has_token_count=(not need_resync and bool(cur.get("has_token_count"))),
                    )
                    cur["has_token_count"] = bool(parsed["has_token_count"])
                    cur["last_cum_tokens"] = parsed["cum"]
                    cur["last_cum_reason"] = int(parsed.get("reason") or 0)
                    cur["last_model"] = parsed["model"]
                    had_gap = bool(
                        parsed["oversized_skipped"]
                        or parsed["discontinuity"]
                        or chunk_res["oversized_unterminated"]
                        or chunk_res["truncated_by_budget"]
                    )
                else:
                    parsed = _parse_agy_task_incremental_lines(
                        chunk_res["lines"],
                        active_model=(
                            fb_session_model
                            if need_resync
                            else (cur.get("last_model") or fb_session_model)
                        ),
                        prev_step_sigs=None if need_resync else cur.get("last_step_sigs"),
                        pricing=pricing,
                        task_wins=task_wins,
                        task_states=task_states,
                        cut_24h=cut_24h,
                        default_ts=now_sec,
                    )
                    cur["last_step_sigs"] = parsed["step_sigs"]
                    cur["last_model"] = parsed["model"]
                    had_gap = bool(
                        parsed["oversized_skipped"]
                        or chunk_res["oversized_unterminated"]
                        or chunk_res["truncated_by_budget"]
                    )

                if need_resync:
                    cur["coverage"] = "complete" if (read_start == 0 and not had_gap) else "partial"
                elif had_gap:
                    cur["coverage"] = "partial"
                elif "coverage" not in cur:
                    cur["coverage"] = "complete"

                if parsed["last_event_ts"] > float(cur.get("last_event_ts") or 0.0):
                    cur["last_event_ts"] = parsed["last_event_ts"]

                cur["transcript_path"] = str(tpath)
                cur["file_size"] = file_size
                cur["file_mtime_ns"] = int(chunk_res["mtime_ns"])
                cur["offset"] = new_offset
                cur["head_sha16"] = chunk_res["head_sha16"]
                cur["head_len"] = int(chunk_res["head_len"])
                cur["tail_sha16"] = chunk_res["tail_sha16"]
                cur["truncated_by_budget"] = bool(chunk_res["truncated_by_budget"])
                cur["updated_at"] = _to_utc_iso(now_dt)
                cur["tasks"] = {
                    t_k: {
                        "buckets_1m": {
                            str(bk): [round(bv[0], 4), round(bv[1], 8)]
                            for bk, bv in ts_v["buckets_1m"].items()
                            if int(bk) + 60 >= cut_24h
                        },
                        "by_model": ts_v["by_model"],
                        "last_model": ts_v.get("last_model"),
                        "last_event_ts": float(ts_v.get("last_event_ts") or 0.0),
                    }
                    for t_k, ts_v in task_states.items()
                }
                if not grp["has_active"] and new_offset >= file_size:
                    fin_map = cur.setdefault("finalized_tasks", {})
                    if not isinstance(fin_map, dict):
                        fin_map = {}
                        cur["finalized_tasks"] = fin_map
                    for tid_str, trec in grp["tasks"]:
                        fin_map[tid_str] = _task_terminal_sig(trec)
                    cur["closed_revisited"] = True
                else:
                    cur["closed_revisited"] = False
                saved_ts[t_skey] = cur
                dirty_homes.add(hk_pair)

            # Prune expired task_sessions (>24h retention) and persist dirty cursor files
            active_skeys_by_home: dict[tuple[str, str], set[str]] = {}
            for g in groups.values():
                active_skeys_by_home.setdefault((g["cli"], g["home_key"]), set()).add(g["t_skey"])
            for hk_pair in dirty_homes:
                doc = home_docs[hk_pair]
                saved_ts = doc["task_sessions"]
                keep_skeys = active_skeys_by_home.get(hk_pair, set())
                for old_sk in list(saved_ts.keys()):
                    if old_sk in keep_skeys:
                        continue
                    upd_dt = _parse_timestamp(saved_ts[old_sk].get("updated_at"))
                    if upd_dt is not None and (now_sec - upd_dt.timestamp()) > TASK_INGEST_RETENTION_SECONDS:
                        saved_ts.pop(old_sk, None)
                cpath, _ = home_paths[hk_pair]
                try:
                    _atomic_write_json_fast(cpath, doc, compact=True)
                except (LivePathBlockedError, OSError):
                    pass
        finally:
            for hk_pair in locked_homes:
                _, lpath = home_paths[hk_pair]
                _release_lock_quiet(lpath)

    # 3. Export per-task buckets & live tokens from cursor state
    out_profiles: dict[str, dict[str, Any]] = {}
    for grp in groups.values():
        doc = home_docs[(grp["cli"], grp["home_key"])]
        cur = doc["task_sessions"].get(grp["t_skey"])
        if not isinstance(cur, Mapping) or cur.get("missing"):
            continue
        cur_tasks = cur.get("tasks") if isinstance(cur.get("tasks"), Mapping) else {}
        cur_offset = int(cur.get("offset") or 0)
        cur_cov = str(cur.get("coverage") or "partial")
        for tid_str, _ in grp["tasks"]:
            tstate = cur_tasks.get(tid_str)
            if not isinstance(tstate, Mapping):
                continue
            b1m_raw = tstate.get("buckets_1m") if isinstance(tstate.get("buckets_1m"), Mapping) else {}
            b1m_int = {
                int(k): v
                for k, v in b1m_raw.items()
                if isinstance(v, list) and len(v) >= 1
            }
            b1, b5, b15 = _export_sparse_buckets(b1m_int, now_sec=now_sec)

            raw_bm = tstate.get("by_model") if isinstance(tstate.get("by_model"), Mapping) else {}
            by_model_norm: dict[str, dict[str, int]] = {}
            tot_norm = _empty_normalized_tokens()
            for mk, mv in raw_bm.items():
                if not isinstance(mv, list) or len(mv) < 4:
                    continue
                nm = normalize_usage_tokens(
                    {
                        "input": _nonneg_int(mv[0]),
                        "cached_input": _nonneg_int(mv[1]),
                        "cache_write": _nonneg_int(mv[2]),
                        "output": _nonneg_int(mv[3]),
                        "reasoning": _nonneg_int(mv[4]) if len(mv) >= 5 else 0,
                    }
                )
                if nm["total"] > 0:
                    by_model_norm[str(mk)] = nm
                    _add_normalized_tokens(tot_norm, nm)

            if not b1 and not b5 and not b15 and tot_norm["total"] <= 0:
                continue

            last_ev = float(tstate.get("last_event_ts") or 0.0)
            rev_sig = _canonical_json_sha256(
                {
                    "b1": b1,
                    "b5": b5,
                    "b15": b15,
                    "tot": tot_norm["total"],
                    "off": cur_offset,
                }
            )[:12]
            out_profiles[tid_str] = {
                "task_id": tid_str,
                "cli": grp["cli"],
                "model": tstate.get("last_model") or cur.get("last_model"),
                "coverage": cur_cov,
                "profile_revision": rev_sig,
                "tokens": tot_norm,
                "by_model": by_model_norm,
                "last_event_at": (
                    _to_utc_iso(datetime.fromtimestamp(last_ev, tz=timezone.utc))
                    if last_ev > 0.0
                    else None
                ),
                "buckets_1m": b1,
                "buckets_5m": b5,
                "buckets_15m": b15,
            }

    return out_profiles, stats


# ---------------------------------------------------------------------------
# 7c. Pool-Level Weekly Share Calibration (T4 / P1)
# ---------------------------------------------------------------------------


def _canonical_reset_cycle_key(resets_iso: str | None) -> str | None:
    if not isinstance(resets_iso, str) or not resets_iso.strip():
        return None
    dt = _parse_timestamp(resets_iso)
    if dt is None:
        return resets_iso.strip()
    # Snap to nearest minute so +-60s jitter in provider reset timestamps merges cleanly
    snapped = int(round(dt.timestamp() / 60.0)) * 60
    return _to_utc_iso(datetime.fromtimestamp(snapped, tz=timezone.utc))


def compute_pool_weekly_shares(
    tasks_raw: Mapping[str, Any],
    tasks_usage: Mapping[str, dict[str, Any]],
    frozen_by_tid: Mapping[str, dict[str, Any] | None],
    *,
    quota_history: Mapping[str, Any] | None = None,
    provider_quotas: Mapping[str, Any] | None = None,
    extra_provider_quotas: Sequence[Mapping[str, Any]] | None = None,
    main_sessions: Mapping[str, Mapping[str, Any]] | None = None,
    home_aliases: Mapping[tuple[str, str], str] | None = None,
    now_dt: datetime,
) -> dict[str, dict[str, Any]]:
    """Calibrate per-pool weekly quota share k_p = ΔQ / C in O((N+H+B) log(N+H+B)) and assign task/session shares."""
    now_sec = now_dt.timestamp()
    p_quotas = provider_quotas if isinstance(provider_quotas, Mapping) else {}
    h_aliases = home_aliases if isinstance(home_aliases, Mapping) else {}

    def _canon_hk(cli: str, raw_hk: str) -> str:
        clean = str(raw_hk or "").strip() or "default"
        return str(h_aliases.get((cli, clean), clean))

    active_home_by_cli: dict[str, str] = {}
    for c_name in VALID_PRICING_PROVIDERS:
        pq = p_quotas.get(c_name)
        hk = pq.get("home_key") if isinstance(pq, Mapping) else None
        raw_hk = str(hk).strip() if isinstance(hk, str) and hk.strip() else "default"
        active_home_by_cli[c_name] = _canon_hk(c_name, raw_hk)

    # Map (cli, home_key, pool) -> list of known reset cycles [(reset_key, reset_ts_sec)]
    known_resets: dict[tuple[str, str, str], dict[str, float]] = {}
    rk_cache: dict[str, tuple[str, float] | None] = {}

    def _register_reset(cli: str, hk: str, pool: str, resets_iso: str | None) -> str | None:
        if not isinstance(resets_iso, str) or not resets_iso.strip():
            return None
        cached = rk_cache.get(resets_iso)
        if cached is None and resets_iso not in rk_cache:
            rk_val = _canonical_reset_cycle_key(resets_iso)
            rdt = _parse_timestamp(rk_val) if rk_val else None
            cached = (rk_val, rdt.timestamp()) if (rk_val and rdt is not None) else None
            rk_cache[resets_iso] = cached
        if cached is None:
            return None
        rk, r_ts = cached
        known_resets.setdefault((cli, hk, pool), {})[rk] = r_ts
        return rk

    # Per-pool quota observations: pool_full_key -> list of (ts_sec, used_pct, source_quality)
    obs_by_pool: dict[str, list[tuple[float, float, str]]] = {}
    pool_meta: dict[str, dict[str, Any]] = {}

    def _add_obs(
        cli: str,
        hk: str,
        pool: str,
        resets_iso: str | None,
        ts_val: Any,
        used_pct: Any,
        source_quality: str,
    ) -> str | None:
        eff_hk = _canon_hk(cli, hk)
        rk = _register_reset(cli, eff_hk, pool, resets_iso)
        pct = _clamp_pct(used_pct)
        dt = _parse_timestamp(ts_val)
        if not rk or pct is None or dt is None:
            return None
        pkey = _bucket_key_str(cli, eff_hk, pool, rk)
        pool_meta.setdefault(
            pkey,
            {"cli": cli, "home_key": eff_hk, "pool": pool, "reset_key": rk, "resets_at_iso": rk},
        )
        obs_by_pool.setdefault(pkey, []).append((dt.timestamp(), round(float(pct), 4), source_quality))
        return pkey

    # 1. Ingest historical weekly samples from quota_history
    raw_buckets = quota_history.get("buckets") if isinstance(quota_history, Mapping) else None
    if isinstance(raw_buckets, Mapping):
        for bval in raw_buckets.values():
            if not isinstance(bval, Mapping):
                continue
            b_cli = str(bval.get("cli") or "").strip().lower()
            if b_cli not in VALID_PRICING_PROVIDERS:
                continue
            b_hk = str(bval.get("home_key") or bval.get("account_key") or "default").strip() or "default"
            # Align legacy "default" history bucket (or verified same-account alias) to active home_key
            if b_hk == "default" and active_home_by_cli.get(b_cli, "default") != "default":
                b_hk = active_home_by_cli[b_cli]
            else:
                b_hk = _canon_hk(b_cli, b_hk)
            b_pool = _canonical_pool_name(b_cli, bval.get("pool_key"))
            b_reset = bval.get("resets_at_iso") or bval.get("reset_key")
            for smp in bval.get("samples") or []:
                if not isinstance(smp, Mapping):
                    continue
                if not _is_weekly_window_field(smp.get("window"), smp.get("is_weekly")):
                    continue
                _add_obs(
                    b_cli,
                    b_hk,
                    b_pool,
                    str(b_reset) if b_reset else None,
                    smp.get("observed_at") or smp.get("snapshot_at"),
                    smp.get("used_percent"),
                    str(smp.get("source_quality") or "history"),
                )

    # 2. Ingest current provider weekly readings (active homes + extra per-home cached readings)
    def _ingest_provider_quota_reading(cli_name: str, q_obj: Mapping[str, Any], default_hk: str) -> None:
        if not isinstance(q_obj, Mapping) or not q_obj.get("available"):
            return
        q_hk = str(q_obj.get("home_key") or default_hk or "default").strip() or "default"
        if cli_name == "codex" and isinstance(q_obj.get("weekly"), Mapping):
            wk = q_obj["weekly"]
            _add_obs(
                "codex",
                q_hk,
                _canonical_pool_name("codex", q_obj.get("limit_id")),
                wk.get("resets_at_iso"),
                q_obj.get("snapshot_at"),
                wk.get("used_percent"),
                "provider_current",
            )
        elif cli_name == "claude" and isinstance(q_obj.get("seven_day"), Mapping):
            sd = q_obj["seven_day"]
            _add_obs(
                "claude",
                q_hk,
                "claude",
                sd.get("resets_at_iso"),
                sd.get("observed_at") or q_obj.get("captured_at"),
                sd.get("used_percent"),
                "provider_current",
            )
        elif cli_name == "agy" and isinstance(q_obj.get("groups"), list):
            for grp in q_obj["groups"]:
                if not isinstance(grp, Mapping) or not isinstance(grp.get("weekly"), Mapping):
                    continue
                wk = grp["weekly"]
                _add_obs(
                    "agy",
                    q_hk,
                    _canonical_pool_name("agy", grp.get("id") or grp.get("name")),
                    wk.get("resets_at_iso"),
                    q_obj.get("captured_at"),
                    wk.get("used_percent"),
                    "provider_current",
                )

    for c_name in VALID_PRICING_PROVIDERS:
        pq = p_quotas.get(c_name)
        if isinstance(pq, Mapping):
            _ingest_provider_quota_reading(c_name, pq, active_home_by_cli[c_name])
    if extra_provider_quotas:
        for eq in extra_provider_quotas:
            if not isinstance(eq, Mapping):
                continue
            eq_cli = str(eq.get("cli") or eq.get("provider") or "").strip().lower()
            if eq_cli in VALID_PRICING_PROVIDERS:
                _ingest_provider_quota_reading(
                    eq_cli, eq, str(eq.get("home_key") or active_home_by_cli.get(eq_cli) or "default")
                )

    # 3. Extract task quota observations & resolve each task's (cli, home_key, pool, reset_key)
    task_info: dict[str, dict[str, Any]] = {}
    for tid, u in tasks_usage.items():
        trec = tasks_raw.get(tid)
        if not isinstance(trec, Mapping) or u.get("is_native_subagent"):
            continue
        cli = str(u.get("cli") or "").strip().lower()
        if cli not in VALID_PRICING_PROVIDERS:
            continue
        hk = _canon_hk(cli, str(u.get("home_key") or active_home_by_cli.get(cli) or "default"))
        pool = str(u.get("weekly_share_pool") or _infer_task_pool(trec, frozen_by_tid.get(tid)))
        t_start_dt = _parse_timestamp(trec.get("started_at") or trec.get("created_at"))
        t_end_dt = _parse_timestamp(trec.get("ended_at") or trec.get("updated_at")) or now_dt
        t_start_sec = t_start_dt.timestamp() if t_start_dt is not None else t_end_dt.timestamp()
        t_end_sec = max(t_start_sec, t_end_dt.timestamp())

        frec = frozen_by_tid.get(tid)
        model_str = (
            (frec.get("model") if isinstance(frec, Mapping) else None)
            or trec.get("model")
            or None
        )
        qs = (
            normalize_quota_reading(frec.get("quota_start"), cli=cli, model=str(model_str) if model_str else None)
            if isinstance(frec, Mapping)
            else None
        )
        qe = (
            normalize_quota_reading(frec.get("quota_end"), cli=cli, model=str(model_str) if model_str else None)
            if isinstance(frec, Mapping)
            else None
        )
        if qs is not None and not _is_weekly_window_field(qs.get("window"), qs.get("is_weekly")):
            qs = None
        if qe is not None and not _is_weekly_window_field(qe.get("window"), qe.get("is_weekly")):
            qe = None

        cross_reset = False
        if (
            qs is not None
            and qe is not None
            and qs.get("resets_at_iso")
            and qe.get("resets_at_iso")
            and not _reset_cycles_match(qs.get("resets_at_iso"), qe.get("resets_at_iso"))
        ):
            cross_reset = True

        rk: str | None = None
        if not cross_reset:
            if qs is not None and qs.get("resets_at_iso"):
                obs_s_dt = _parse_timestamp(qs.get("observed_at"))
                if obs_s_dt is not None and obs_s_dt.timestamp() <= t_start_sec:
                    obs_s = _to_utc_iso(obs_s_dt)
                else:
                    obs_s = trec.get("started_at") or trec.get("created_at") or qs.get("observed_at")
                _add_obs(
                    cli,
                    qs.get("home_key") or hk,
                    str(qs["pool"]),
                    qs.get("resets_at_iso"),
                    obs_s,
                    qs["used_percent"],
                    str(qs.get("source_quality") or "task_start"),
                )
                pool = str(qs["pool"])
                rk = _canonical_reset_cycle_key(qs.get("resets_at_iso"))
            if qe is not None and qe.get("resets_at_iso"):
                obs_e_dt = _parse_timestamp(qe.get("observed_at"))
                if obs_e_dt is not None and obs_e_dt.timestamp() >= t_end_sec:
                    obs_e = _to_utc_iso(obs_e_dt)
                else:
                    obs_e = trec.get("ended_at") or trec.get("updated_at") or qe.get("observed_at")
                _add_obs(
                    cli,
                    qe.get("home_key") or hk,
                    str(qe["pool"]),
                    qe.get("resets_at_iso"),
                    obs_e,
                    qe["used_percent"],
                    str(qe.get("source_quality") or "task_end"),
                )
                pool = str(qe["pool"])
                rk = rk or _canonical_reset_cycle_key(qe.get("resets_at_iso"))

        task_info[tid] = {
            "cli": cli,
            "home_key": hk,
            "pool": pool,
            "reset_key": rk,
            "cross_reset": cross_reset,
            "t_start": t_start_sec,
            "t_end": t_end_sec,
            "status": str(u.get("status") or ""),
            "usage_available": bool(u.get("usage_available")),
            "wt": float(u.get("weighted_tokens") or 0.0) if u.get("usage_available") else None,
            "usd": float(u["cost_usd"]) if (u.get("usage_available") and u.get("cost_usd") is not None) else None,
        }

    def _match_reset_for_time(cli: str, hk: str, pool: str, ts_sec: float) -> str | None:
        rdict = known_resets.get((cli, hk, pool))
        if not rdict:
            return None
        # Find the reset cycle [reset_ts - 7d, reset_ts] containing ts_sec
        best_rk: str | None = None
        best_dist = float("inf")
        for cand_rk, reset_ts in rdict.items():
            cycle_start = reset_ts - 7.0 * 86400.0
            if cycle_start - 300.0 <= ts_sec <= reset_ts + 300.0:
                dist = abs(reset_ts - ts_sec)
                if dist < best_dist:
                    best_dist = dist
                    best_rk = cand_rk
        return best_rk

    # Group consumers (tasks + non-task-covered main sessions) by pool_full_key
    # Consumer tuple: (t_end, t_start, wt_or_none, usd_or_none, is_main_session)
    consumers_by_pool: dict[str, list[tuple[float, float, float | None, float | None, bool]]] = {}
    for tid, info in task_info.items():
        if info["status"] == "queued" or info["cross_reset"]:
            continue
        rk = info["reset_key"] or _match_reset_for_time(
            info["cli"], info["home_key"], info["pool"], info["t_end"]
        )
        info["reset_key"] = rk
        if not rk:
            continue
        pkey = _bucket_key_str(info["cli"], info["home_key"], info["pool"], rk)
        pool_meta.setdefault(
            pkey,
            {
                "cli": info["cli"],
                "home_key": info["home_key"],
                "pool": info["pool"],
                "reset_key": rk,
                "resets_at_iso": rk,
            },
        )
        consumers_by_pool.setdefault(pkey, []).append(
            (info["t_end"], info["t_start"], info["wt"], info["usd"], False)
        )

    if isinstance(main_sessions, Mapping):
        for mprof in main_sessions.values():
            if not isinstance(mprof, Mapping):
                continue
            m_cli = str(mprof.get("cli") or "").strip().lower()
            m_hk = _canon_hk(m_cli, str(mprof.get("home_key") or active_home_by_cli.get(m_cli) or "default"))
            m_pool = str(mprof.get("pool") or _canonical_pool_name(m_cli, None))
            for cyc in mprof.get("_cycle_hourly") or []:
                if not isinstance(cyc, (list, tuple)) or len(cyc) < 2:
                    continue
                b_start = float(cyc[0])
                b_end = b_start + 3600.0
                b_wt = float(cyc[1])
                b_usd = float(cyc[2]) if len(cyc) > 2 and cyc[2] is not None else None
                if b_wt <= 0.0:
                    continue
                rk = _match_reset_for_time(m_cli, m_hk, m_pool, b_end)
                if not rk:
                    continue
                pkey = _bucket_key_str(m_cli, m_hk, m_pool, rk)
                consumers_by_pool.setdefault(pkey, []).append(
                    (b_end, b_start, b_wt, b_usd, True)
                )

    # 4. Calibrate each pool in O((N + H) log(N + H))
    pool_calibrations: dict[str, dict[str, Any]] = {}
    for pkey, meta in sorted(pool_meta.items()):
        raw_obs = obs_by_pool.get(pkey, [])
        # Drop same-second duplicates of one reading, then apply a monotonic
        # non-decreasing running-max envelope within each (pool_key, reset_key) bucket
        # so pre-existing ping-pong dips from idle terminals never create fake rebounds.
        # Distinct rising readings stay, however close in time: they bound a task's delta.
        raw_obs.sort(key=lambda item: (item[0], -item[1]))
        collapsed_obs: list[tuple[float, float, str]] = []
        for ts_s, pct_v, sq in raw_obs:
            if (collapsed_obs and abs(ts_s - collapsed_obs[-1][0]) < 1.0
                    and abs(pct_v - collapsed_obs[-1][1]) < 1e-6):
                continue
            collapsed_obs.append((ts_s, pct_v, sq))

        dedup_obs: list[tuple[float, float, str]] = []
        running_max = -1.0
        for ts_s, pct_v, sq in collapsed_obs:
            if pct_v < running_max - 1e-6:
                continue
            running_max = max(running_max, pct_v)
            dedup_obs.append((ts_s, pct_v, sq))

        mono_segments: list[list[tuple[float, float, str]]] = [dedup_obs] if dedup_obs else []

        consumers = consumers_by_pool.get(pkey, [])
        consumers.sort(key=lambda c: c[0])  # sorted by t_end
        c_ends = [c[0] for c in consumers]
        # Prefix max of t_end isn't needed since sorted; build prefix sums for O(log N) interior queries
        # Plus sort start times or use simple bisect on t_end with bounded lookback
        c_max_dur = max((c[0] - c[1] for c in consumers), default=0.0)
        measured_consumers = [c for c in consumers if c[2] is not None and c[2] > 0.0]
        all_usd_priced = bool(measured_consumers) and all(
            c[3] is not None and c[3] > 0.0 for c in measured_consumers
        )
        unit = "usd" if all_usd_priced else "weighted_tokens"

        # Prefix sums of unit_val and wt for fully-contained consumers (fast path)
        n_cons = len(consumers)
        pref_unit = [0.0] * (n_cons + 1)
        pref_wt = [0.0] * (n_cons + 1)
        pref_main = [0.0] * (n_cons + 1)
        pref_unmeasured = [0] * (n_cons + 1)
        for idx, (_, _, c_wt, c_usd, is_main) in enumerate(consumers):
            u_val = (c_usd if unit == "usd" else c_wt) or 0.0
            pref_unit[idx + 1] = pref_unit[idx] + u_val
            pref_wt[idx + 1] = pref_wt[idx] + (c_wt or 0.0)
            pref_main[idx + 1] = pref_main[idx] + (u_val if is_main else 0.0)
            pref_unmeasured[idx + 1] = pref_unmeasured[idx] + (1 if (c_wt is None) else 0)
        suf_min_start = [float("inf")] * (n_cons + 1)
        for idx in range(n_cons - 1, -1, -1):
            suf_min_start[idx] = min(consumers[idx][1], suf_min_start[idx + 1])

        integer_pool = bool(dedup_obs) and all(
            abs(p - round(p)) < 1e-6 for _, p, _ in dedup_obs
        )
        step_size = 1.0 if integer_pool else 0.1

        def _window_consumption(a: float, b: float) -> tuple[float, float, float, int, int, float, float, float]:
            # Consumers with t_end > a and t_start < b overlap [a, b]
            lo = bisect_right(c_ends, a)
            hi = bisect_right(c_ends, b + c_max_dur)
            # Fast interior range: indices in [lo, hi_in) whose t_end <= b AND t_start >= a
            hi_end_b = bisect_right(c_ends, b)
            # When c_max_dur is small or consumers are non-overlapping, inspect boundary bands only
            band_lo_end = min(hi_end_b, bisect_right(c_ends, a + c_max_dur))
            tot_u = 0.0
            tot_w = 0.0
            tot_m = 0.0
            meas_cnt = 0
            unmeas_cnt = 0
            straddle_u = 0.0
            right_straddle = False

            # Middle strictly-inside range [band_lo_end, hi_end_b)
            if hi_end_b > band_lo_end:
                tot_u += pref_unit[hi_end_b] - pref_unit[band_lo_end]
                tot_w += pref_wt[hi_end_b] - pref_wt[band_lo_end]
                tot_m += pref_main[hi_end_b] - pref_main[band_lo_end]
                unmeas_slice = pref_unmeasured[hi_end_b] - pref_unmeasured[band_lo_end]
                unmeas_cnt += unmeas_slice
                meas_cnt += (hi_end_b - band_lo_end) - unmeas_slice

            # Left boundary band [lo, band_lo_end) + right boundary band [hi_end_b, hi)
            for is_right_band, rng in ((False, range(lo, band_lo_end)), (True, range(hi_end_b, hi))):
                for i in rng:
                    ce, cs, cw, cu, is_m = consumers[i]
                    if cs >= b or ce <= a:
                        continue
                    if is_right_band:
                        right_straddle = True
                    if cw is None:
                        unmeas_cnt += 1
                        continue
                    u_val = (cu if unit == "usd" else cw) or 0.0
                    dur = ce - cs
                    if cs >= a and ce <= b:
                        frac = 1.0
                    elif dur <= 0.0:
                        frac = 1.0 if (a <= ce <= b) else 0.0
                    else:
                        ov = max(0.0, min(b, ce) - max(a, cs))
                        frac = ov / dur
                        straddle_u += u_val * frac
                    if frac > 0.0:
                        tot_u += u_val * frac
                        tot_w += cw * frac
                        if is_m:
                            tot_m += u_val * frac
                        meas_cnt += 1
            first_cs = suf_min_start[lo] if lo < n_cons else float("inf")
            last_ce = b if right_straddle else (c_ends[hi_end_b - 1] if hi_end_b > lo else float("-inf"))
            return tot_u, tot_w, tot_m, meas_cnt, unmeas_cnt, straddle_u, first_cs, last_ce

        best_cand: dict[str, Any] | None = None
        best_score: tuple[Any, ...] | None = None
        saw_positive_dq = False
        saw_any_pair = False
        min_cons_start = suf_min_start[0] if n_cons > 0 else None
        max_cons_end = c_ends[-1] if n_cons > 0 else None

        for seg in mono_segments:
            if len(seg) < 2:
                continue
            saw_any_pair = True
            seg_ts = [pt[0] for pt in seg]
            # Select anchor indices (first, last, consumer boundaries, and quota-change boundaries, bounded <= 18)
            anchors: list[int] = [0, len(seg) - 1]
            protected: set[int] = {0, len(seg) - 1}
            if min_cons_start is not None:
                c_left = bisect_right(seg_ts, min_cons_start) - 1
                if 0 <= c_left < len(seg):
                    anchors.append(c_left)
                    protected.add(c_left)
            if max_cons_end is not None:
                c_right = bisect_left(seg_ts, max_cons_end)
                if 0 <= c_right < len(seg):
                    anchors.append(c_right)
                    protected.add(c_right)
            for idx in range(1, len(seg)):
                if seg[idx][1] > seg[idx - 1][1] + 1e-6:
                    anchors.append(idx - 1)
                    anchors.append(idx)
            uniq_anchors = sorted(set(anchors))
            if len(uniq_anchors) > 16:
                stride = max(1, len(uniq_anchors) // 14)
                uniq_anchors = sorted({*protected, *uniq_anchors[::stride]})

            for i_pos in range(len(uniq_anchors)):
                a_idx = uniq_anchors[i_pos]
                a_ts, a_pct, _ = seg[a_idx]
                for j_pos in range(i_pos + 1, len(uniq_anchors)):
                    b_idx = uniq_anchors[j_pos]
                    b_ts, b_pct, _ = seg[b_idx]
                    if b_ts <= a_ts:
                        continue
                    dq = b_pct - a_pct
                    if dq <= 1e-6:
                        continue
                    saw_positive_dq = True
                    tot_u, tot_w, tot_m, meas_cnt, unmeas_cnt, straddle_u, first_cs, last_ce = _window_consumption(a_ts, b_ts)
                    if tot_u <= 0.0 or meas_cnt == 0:
                        continue
                    # Strongly prefer windows without unrecorded quota burn before the first consumer or after the last
                    lead_burn = False
                    if first_cs < float("inf"):
                        lead_idx = bisect_right(seg_ts, first_cs) - 1
                        if lead_idx > a_idx and seg[lead_idx][1] > a_pct + 1e-6:
                            lead_burn = True
                    trail_burn = False
                    if last_ce > float("-inf"):
                        trail_idx = bisect_left(seg_ts, last_ce)
                        if trail_idx < b_idx and seg[trail_idx][1] < b_pct - 1e-6:
                            trail_burn = True
                    no_dead_burn = 0 if (lead_burn or trail_burn) else 1
                    increments = dq / step_size
                    multi_inc = 1 if increments >= 2.0 - 1e-6 else 0
                    clean_cov = 1 if unmeas_cnt == 0 else 0
                    straddle_ratio = straddle_u / tot_u if tot_u > 0.0 else 1.0
                    # Reject heavily unmeasured windows when better coverage might exist
                    if unmeas_cnt > meas_cnt:
                        continue
                    score = (
                        no_dead_burn,
                        clean_cov,
                        multi_inc,
                        round(dq, 4),
                        b_ts - a_ts,
                        -round(straddle_ratio, 3),
                        meas_cnt,
                    )
                    if best_score is None or score > best_score:
                        best_score = score
                        best_cand = {
                            "a_ts": a_ts,
                            "b_ts": b_ts,
                            "dq": dq,
                            "tot_u": tot_u,
                            "tot_w": tot_w,
                            "tot_m": tot_m,
                            "meas_cnt": meas_cnt,
                            "unmeas_cnt": unmeas_cnt,
                            "increments": round(increments, 2),
                        }

        if best_cand is not None:
            k_unit = best_cand["dq"] / best_cand["tot_u"]
            k_per_1m_wt = (
                (best_cand["dq"] * 1_000_000.0) / best_cand["tot_w"]
                if best_cand["tot_w"] > 0.0
                else None
            )
            pool_calibrations[pkey] = {
                "pool_key": pkey,
                "cli": meta["cli"],
                "home_key": meta["home_key"],
                "pool": meta["pool"],
                "reset_key": meta["reset_key"],
                "resets_at_iso": meta["resets_at_iso"],
                "status": "calibrated",
                "reason": None,
                "unit": unit,
                "k_pct_per_unit": k_unit,
                "k_pct_per_1m_weighted_tokens": k_per_1m_wt,
                "window_start": _to_utc_iso(datetime.fromtimestamp(best_cand["a_ts"], tz=timezone.utc)),
                "window_end": _to_utc_iso(datetime.fromtimestamp(best_cand["b_ts"], tz=timezone.utc)),
                "window_delta_pct": round(best_cand["dq"], 4),
                "window_units": round(best_cand["tot_u"], 6),
                "integer_pool": integer_pool,
                "increments": best_cand["increments"],
                "quota_samples": len(dedup_obs),
                "consumer_count": best_cand["meas_cnt"],
                "unmeasured_consumers": best_cand["unmeas_cnt"],
                "main_session_units": round(best_cand["tot_m"], 6),
            }
        else:
            if not saw_any_pair or len(dedup_obs) < 2:
                reason = "too_few_quota_samples"
            elif not saw_positive_dq:
                reason = "zero_quota_delta"
            elif not measured_consumers:
                reason = "no_measured_consumers"
            else:
                reason = "incomplete_coverage"
            pool_calibrations[pkey] = {
                "pool_key": pkey,
                "cli": meta["cli"],
                "home_key": meta["home_key"],
                "pool": meta["pool"],
                "reset_key": meta["reset_key"],
                "resets_at_iso": meta["resets_at_iso"],
                "status": "insufficient",
                "reason": reason,
                "unit": unit,
                "k_pct_per_unit": None,
                "k_pct_per_1m_weighted_tokens": None,
                "window_start": None,
                "window_end": None,
                "window_delta_pct": None,
                "window_units": None,
                "integer_pool": integer_pool,
                "increments": 0.0,
                "quota_samples": len(dedup_obs),
                "consumer_count": len(measured_consumers),
                "unmeasured_consumers": len(consumers) - len(measured_consumers),
                "main_session_units": 0.0,
            }

    # 5. Assign calibrated weekly shares to every task in one linear pass
    for tid, u in tasks_usage.items():
        if u.get("is_native_subagent"):
            u.update(
                {
                    "weekly_share_pct": None,
                    "weekly_share_estimated": False,
                    "estimated": False,
                    "weekly_share_status": "unavailable",
                    "weekly_share_label": None,
                    "weekly_share_reason": None,
                }
            )
            continue
        info = task_info.get(tid)
        if info is None or info["status"] == "queued":
            u.update(
                {
                    "weekly_share_pct": None,
                    "weekly_share_estimated": False,
                    "estimated": False,
                    "weekly_share_status": "unavailable",
                    "weekly_share_label": None,
                    "weekly_share_reason": None,
                }
            )
            continue

        rk = info["reset_key"]
        pkey = _bucket_key_str(info["cli"], info["home_key"], info["pool"], rk) if rk else None
        full_key = pkey or _bucket_key_str(info["cli"], info["home_key"], info["pool"], "unknown_reset")
        u["weekly_share_pool"] = info["pool"]
        u["weekly_share_home_key"] = info["home_key"]
        u["weekly_share_reset_key"] = rk
        u["weekly_share_pool_key"] = full_key

        if u.get("usage_status") == "no_usage" or u.get("observation_quality") == "no_usage":
            u.update(
                {
                    "weekly_share_pct": 0.0,
                    "weekly_share_estimated": False,
                    "estimated": False,
                    "weekly_share_status": "no_usage",
                    "weekly_share_label": "无用量",
                    "weekly_share_reason": None,
                }
            )
            continue

        if not info["usage_available"] or info["wt"] is None:
            u.update(
                {
                    "weekly_share_pct": None,
                    "weekly_share_estimated": False,
                    "estimated": False,
                    "weekly_share_status": "unavailable",
                    "weekly_share_label": "无记录",
                    "weekly_share_reason": "no_task_usage",
                }
            )
            continue

        if info["cross_reset"]:
            u.update(
                {
                    "weekly_share_pct": None,
                    "weekly_share_estimated": False,
                    "estimated": False,
                    "weekly_share_status": "unavailable",
                    "weekly_share_label": "跨重置周期",
                    "weekly_share_reason": "cross_reset",
                }
            )
            continue

        cal = pool_calibrations.get(pkey) if pkey else None
        if cal is not None and cal.get("status") == "calibrated":
            u_val = info["usd"] if cal["unit"] == "usd" else info["wt"]
            if u_val is not None and cal.get("k_pct_per_unit") is not None:
                share = round(min(100.0, max(0.0, float(u_val) * float(cal["k_pct_per_unit"]))), 2)
                u.update(
                    {
                        "weekly_share_pct": share,
                        "weekly_share_estimated": True,
                        "estimated": True,
                        "weekly_share_status": "estimated",
                        "weekly_share_label": "估算",
                        "weekly_share_reason": None,
                        "weekly_share_pool_key": pkey,
                    }
                )
                continue
            if info["wt"] is not None and cal.get("k_pct_per_1m_weighted_tokens") is not None:
                share = round(
                    min(100.0, max(0.0, (float(info["wt"]) / 1_000_000.0) * float(cal["k_pct_per_1m_weighted_tokens"]))),
                    2,
                )
                u.update(
                    {
                        "weekly_share_pct": share,
                        "weekly_share_estimated": True,
                        "estimated": True,
                        "weekly_share_status": "estimated",
                        "weekly_share_label": "估算",
                        "weekly_share_reason": None,
                        "weekly_share_pool_key": pkey,
                    }
                )
                continue

        if rk is None or cal is None:
            u.update(
                {
                    "weekly_share_pct": None,
                    "weekly_share_estimated": False,
                    "estimated": False,
                    "weekly_share_status": "insufficient_calibration",
                    "weekly_share_label": "该时段配额池未校准",
                    "weekly_share_reason": "pool_not_calibrated_for_window",
                    "weekly_share_pool_key": full_key,
                }
            )
        else:
            reason = cal.get("reason") or "pool_not_calibrated_for_window"
            u.update(
                {
                    "weekly_share_pct": None,
                    "weekly_share_estimated": False,
                    "estimated": False,
                    "weekly_share_status": "insufficient_calibration",
                    "weekly_share_label": "校准不足",
                    "weekly_share_reason": reason,
                    "weekly_share_pool_key": full_key,
                }
            )

    # 6. Assign calibrated weekly shares to every main-session profile (claude, codex, agy)
    if isinstance(main_sessions, Mapping):
        for mprof in main_sessions.values():
            if not isinstance(mprof, dict):
                continue
            m_cli = str(mprof.get("cli") or "").strip().lower()
            m_hk = _canon_hk(m_cli, str(mprof.get("home_key") or active_home_by_cli.get(m_cli) or "default"))
            m_pool = str(mprof.get("pool") or _canonical_pool_name(m_cli, None, model=mprof.get("model")))
            mprof["weekly_share_pool"] = m_pool

            tot_wt = float(mprof.get("total_weighted_tokens") or 0.0)
            tot_usd_raw = mprof.get("total_cost_usd")
            tot_usd = float(tot_usd_raw) if isinstance(tot_usd_raw, (int, float)) and not isinstance(tot_usd_raw, bool) else None

            # Group _cycle_hourly consumption by matched reset cycle
            cycle_by_rk: dict[str, list[Any]] = {}  # rk -> [wt_sum, usd_sum, all_usd, max_ts]
            for cyc in mprof.get("_cycle_hourly") or []:
                if not isinstance(cyc, (list, tuple)) or len(cyc) < 2:
                    continue
                b_start = float(cyc[0])
                b_end = b_start + 3600.0
                b_wt = float(cyc[1])
                b_usd = float(cyc[2]) if len(cyc) > 2 and cyc[2] is not None else None
                if b_wt <= 0.0:
                    continue
                rk_c = _match_reset_for_time(m_cli, m_hk, m_pool, b_end)
                if not rk_c:
                    continue
                acc = cycle_by_rk.get(rk_c)
                if acc is None:
                    cycle_by_rk[rk_c] = [b_wt, b_usd if b_usd is not None else 0.0, b_usd is not None, b_end]
                else:
                    acc[0] += b_wt
                    if b_usd is None:
                        acc[2] = False
                    else:
                        acc[1] += b_usd
                    if b_end > acc[3]:
                        acc[3] = b_end

            chosen_rk: str | None = None
            use_wt = 0.0
            use_usd: float | None = None
            if cycle_by_rk:
                # Prefer a calibrated cycle, breaking ties by latest event timestamp
                best_rk_key: tuple[int, float] | None = None
                for rk_c, acc in cycle_by_rk.items():
                    pk_c = _bucket_key_str(m_cli, m_hk, m_pool, rk_c)
                    cal_c = pool_calibrations.get(pk_c)
                    is_cal = 1 if (isinstance(cal_c, Mapping) and cal_c.get("status") == "calibrated") else 0
                    score_rk = (is_cal, float(acc[3]))
                    if best_rk_key is None or score_rk > best_rk_key:
                        best_rk_key = score_rk
                        chosen_rk = rk_c
                        use_wt = float(acc[0])
                        use_usd = float(acc[1]) if acc[2] else None
            else:
                last_dt = _parse_timestamp(mprof.get("last_event_at"))
                if last_dt is not None:
                    chosen_rk = _match_reset_for_time(m_cli, m_hk, m_pool, last_dt.timestamp())
                use_wt = tot_wt
                use_usd = tot_usd

            if tot_wt <= 0.0 and use_wt <= 0.0:
                mprof.update(
                    {
                        "weekly_share_pct": 0.0,
                        "weekly_share_estimated": False,
                        "weekly_share_status": "no_usage",
                        "weekly_share_label": "无用量",
                        "weekly_share_reason": None,
                        "weekly_share_pool_key": None,
                    }
                )
                continue

            pkey = _bucket_key_str(m_cli, m_hk, m_pool, chosen_rk) if chosen_rk else None
            cal = pool_calibrations.get(pkey) if pkey else None
            if cal is not None and cal.get("status") == "calibrated":
                u_val = use_usd if cal["unit"] == "usd" else use_wt
                share_val: float | None = None
                if u_val is not None and cal.get("k_pct_per_unit") is not None:
                    share_val = round(min(100.0, max(0.0, float(u_val) * float(cal["k_pct_per_unit"]))), 2)
                elif use_wt > 0.0 and cal.get("k_pct_per_1m_weighted_tokens") is not None:
                    share_val = round(
                        min(100.0, max(0.0, (float(use_wt) / 1_000_000.0) * float(cal["k_pct_per_1m_weighted_tokens"]))),
                        2,
                    )
                if share_val is not None:
                    mprof.update(
                        {
                            "weekly_share_pct": share_val,
                            "weekly_share_estimated": True,
                            "weekly_share_status": "estimated",
                            "weekly_share_label": "估算",
                            "weekly_share_reason": None,
                            "weekly_share_pool_key": pkey,
                        }
                    )
                    continue

            if chosen_rk is None or cal is None:
                mprof.update(
                    {
                        "weekly_share_pct": None,
                        "weekly_share_estimated": False,
                        "weekly_share_status": "insufficient_calibration",
                        "weekly_share_label": "该时段配额池未校准",
                        "weekly_share_reason": "pool_not_calibrated_for_window",
                        "weekly_share_pool_key": pkey,
                    }
                )
            else:
                mprof.update(
                    {
                        "weekly_share_pct": None,
                        "weekly_share_estimated": False,
                        "weekly_share_status": "insufficient_calibration",
                        "weekly_share_label": "校准不足",
                        "weekly_share_reason": cal.get("reason") or "pool_not_calibrated_for_window",
                        "weekly_share_pool_key": pkey,
                    }
                )

    return pool_calibrations


def _compute_task_weekly_share(
    tid: str,
    trec: Mapping[str, Any],
    frozen_rec: Mapping[str, Any] | None,
    tasks_raw: Mapping[str, Any],
    pool_by_tid: Mapping[str, str],
    *,
    now_dt: datetime,
    pricing: Mapping[str, Any] | None = None,
    quota_history: Mapping[str, Any] | None = None,
    provider_quotas: Mapping[str, Any] | None = None,
    extra_provider_quotas: Sequence[Mapping[str, Any]] | None = None,
) -> dict[str, Any]:
    """Legacy single-task compatibility wrapper delegating to O(N log N) pool calibration."""
    from .accounts import usage_home_key

    del pool_by_tid
    eff_pricing = pricing if isinstance(pricing, Mapping) else default_pricing()
    tasks_usage: dict[str, dict[str, Any]] = {}
    frozen_by_tid: dict[str, dict[str, Any] | None] = {}
    for k, v in tasks_raw.items():
        if not isinstance(v, Mapping):
            continue
        f = frozen_rec if str(k) == str(tid) else (v.get("usage") if isinstance(v.get("usage"), Mapping) else None)
        frozen_by_tid[str(k)] = dict(f) if isinstance(f, Mapping) else None
        cli = str(v.get("cli") or "").strip().lower()
        obs_q = str(f.get("observation_quality") or "").strip().lower() if isinstance(f, Mapping) else ""
        is_unavail = obs_q == "unavailable"
        toks = (
            _empty_normalized_tokens()
            if is_unavail
            else normalize_usage_tokens(f.get("tokens") if isinstance(f, Mapping) and isinstance(f.get("tokens"), Mapping) else {})
        )
        model = (f.get("model") if isinstance(f, Mapping) else None) or v.get("model")
        wt_res = compute_weighted_tokens(toks, eff_pricing, cli, str(model) if model else None) if (not is_unavail and toks["total"] > 0) else None
        raw_home = v.get("cli_home")
        hk = "default"
        if isinstance(raw_home, str) and raw_home.strip() and cli in VALID_PRICING_PROVIDERS:
            try:
                hk = usage_home_key(cli, raw_home.strip())
            except Exception:
                hk = "default"
        tasks_usage[str(k)] = {
            "task_id": str(k),
            "cli": cli,
            "home_key": hk,
            "status": str(v.get("status") or ""),
            "observation_quality": obs_q or ("observed" if toks["total"] > 0 else "unavailable"),
            "is_native_subagent": bool(v.get("kind") == "native_subagent" or v.get("is_native_subagent")),
            "usage_available": bool(not is_unavail and (toks["total"] > 0 or obs_q == "no_usage")),
            "weighted_tokens": wt_res["weighted_tokens"] if wt_res else (0.0 if obs_q == "no_usage" else None),
            "cost_usd": wt_res["cost_usd"] if wt_res else (0.0 if obs_q == "no_usage" else None),
            "weekly_share_pool": _infer_task_pool(v, f),
        }
    compute_pool_weekly_shares(
        tasks_raw,
        tasks_usage,
        frozen_by_tid,
        quota_history=quota_history,
        provider_quotas=provider_quotas,
        extra_provider_quotas=extra_provider_quotas,
        now_dt=now_dt,
    )
    u = tasks_usage.get(str(tid), {})
    return {
        "weekly_share_pct": u.get("weekly_share_pct"),
        "weekly_share_estimated": bool(u.get("weekly_share_estimated")),
        "estimated": bool(u.get("estimated")),
        "weekly_share_status": u.get("weekly_share_status", "unavailable"),
        "weekly_share_label": u.get("weekly_share_label"),
        "weekly_share_pool": u.get("weekly_share_pool"),
        "weekly_share_home_key": u.get("weekly_share_home_key"),
        "weekly_share_reset_key": u.get("weekly_share_reset_key"),
        "weekly_share_pool_key": u.get("weekly_share_pool_key"),
    }


def _record_unpriced_seen(
    unpriced_index: dict[tuple[str, str], dict[str, Any]],
    *,
    cli: str,
    model: str,
    tokens: int,
    task_id: str | None = None,
    session_key: str | None = None,
) -> None:
    key = (cli, model)
    rec = unpriced_index.get(key)
    if rec is None:
        rec = {
            "provider": cli,
            "model": model,
            "tokens": 0,
            "task_ids": [],
            "session_keys": [],
        }
        unpriced_index[key] = rec
    rec["tokens"] += int(tokens)
    if task_id and task_id not in rec["task_ids"]:
        rec["task_ids"].append(task_id)
    if session_key and session_key not in rec["session_keys"]:
        rec["session_keys"].append(session_key)


def _add_normalized_tokens(dst: dict[str, int], src: Mapping[str, Any]) -> None:
    norm = normalize_usage_tokens(src)
    dst["input"] += norm["input"]
    dst["cached"] += norm["cached"]
    dst["cached_input"] += norm["cached_input"]
    dst["cache_write"] += norm["cache_write"]
    dst["output"] += norm["output"]
    dst["reasoning"] += norm["reasoning"]
    dst["total"] = dst["input"] + dst["cached"] + dst["cache_write"] + dst["output"]


def _new_pool_acc() -> dict[str, Any]:
    return {
        "active_count": 0,
        "all_estimated": True,
        "pct_sum": 0.0,
        "first_reason": None,
        "cli": "",
        "pool_key": "default",
    }


def _merge_pool_acc(dst: dict[str, dict[str, Any]], src: Mapping[str, Mapping[str, Any]]) -> None:
    for pk, s in src.items():
        d = dst.get(pk)
        if d is None:
            dst[pk] = dict(s)
        else:
            d["active_count"] += int(s["active_count"])
            d["pct_sum"] += float(s["pct_sum"])
            d["all_estimated"] = bool(d["all_estimated"]) and bool(s["all_estimated"])
            if d["first_reason"] is None and s.get("first_reason") is not None:
                d["first_reason"] = s["first_reason"]


def _single_node_acc(u: Mapping[str, Any]) -> dict[str, Any]:
    if u.get("is_native_subagent"):
        return {
            "node_count": 1,
            "tokens": _empty_normalized_tokens(),
            "known_sum": 0.0,
            "weighted_tokens": 0.0,
            "has_unpriced": False,
            "has_quota_only_unpriced": False,
            "has_unknown_unpriced": False,
            "has_missing": False,
            "pools": {},
            "clis": set(),
        }
    tok = normalize_usage_tokens(u.get("tokens") or {})
    cli = str(u.get("cli") or "unknown")
    pool_key = str(u.get("weekly_share_pool") or _canonical_pool_name(cli, None))
    cp_key = f"{cli}:{pool_key}"
    pacc = _new_pool_acc()
    pacc["cli"] = cli
    pacc["pool_key"] = pool_key
    if u.get("status") != "queued":
        pacc["active_count"] = 1
        if u.get("weekly_share_pct") is not None:
            pacc["pct_sum"] = float(u["weekly_share_pct"])
            pacc["all_estimated"] = True
        else:
            pacc["all_estimated"] = False
            pacc["first_reason"] = str(u.get("weekly_share_status") or "unavailable")
    node_unpriced = bool(u.get("has_unpriced"))
    node_quota_only = bool(node_unpriced and u.get("quota_only_pricing"))
    node_unknown_unpriced = bool(node_unpriced and not node_quota_only)
    return {
        "node_count": 1,
        "tokens": tok,
        "known_sum": float(u.get("cost_known_usd") or 0.0),
        "weighted_tokens": float(u.get("weighted_tokens") or 0.0),
        "has_unpriced": node_unpriced,
        "has_quota_only_unpriced": node_quota_only,
        "has_unknown_unpriced": node_unknown_unpriced,
        "has_missing": bool(
            u.get("usage_status") in ("transcript_missing", "unavailable", "in_progress")
            and u.get("status") != "queued"
        ),
        "pools": {cp_key: pacc},
        "clis": {cli},
    }


def _finalize_acc_rollup(
    acc: Mapping[str, Any],
    *,
    cycle_detected: bool,
    extra_fields: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    node_count = int(acc["node_count"])
    known_rounded = round(float(acc["known_sum"]), 8)
    has_unpriced = bool(acc["has_unpriced"])
    has_quota_only = bool(acc.get("has_quota_only_unpriced"))
    has_unknown_unpriced = bool(acc.get("has_unknown_unpriced"))
    has_missing = bool(acc["has_missing"])
    sub_cost = None if (has_unpriced or has_missing) else known_rounded
    sub_quota_only = bool(has_quota_only and not has_unknown_unpriced and not has_missing)

    weekly_share_by_pool: dict[str, dict[str, Any]] = {}
    by_cli_pools: dict[str, list[tuple[str, dict[str, Any]]]] = {}
    for cp_key, p in sorted(acc["pools"].items()):
        c_name = str(p["cli"])
        pk = str(p["pool_key"])
        if int(p["active_count"]) <= 0:
            entry = {
                "cli": c_name,
                "pool_key": pk,
                "weekly_share_pct": None,
                "estimated": False,
                "status": "unavailable",
            }
        elif p["all_estimated"]:
            entry = {
                "cli": c_name,
                "pool_key": pk,
                "weekly_share_pct": round(float(p["pct_sum"]), 2),
                "estimated": True,
                "status": "estimated",
            }
        else:
            entry = {
                "cli": c_name,
                "pool_key": pk,
                "weekly_share_pct": None,
                "estimated": False,
                "status": str(p["first_reason"] or "unavailable"),
            }
        weekly_share_by_pool[cp_key] = entry
        by_cli_pools.setdefault(c_name, []).append((cp_key, entry))

    weekly_share_by_cli: dict[str, dict[str, Any]] = {}
    for c_name, p_entries in sorted(by_cli_pools.items()):
        if len(p_entries) == 1:
            e = p_entries[0][1]
            weekly_share_by_cli[c_name] = {
                "weekly_share_pct": e["weekly_share_pct"],
                "estimated": e["estimated"],
                "status": e["status"],
                "pool_key": e["pool_key"],
            }
        else:
            weekly_share_by_cli[c_name] = {
                "weekly_share_pct": None,
                "estimated": False,
                "status": "mixed_pool",
                "pool_key": "mixed",
            }

    single_pool = len(weekly_share_by_pool) == 1
    if single_pool:
        only_entry = next(iter(weekly_share_by_pool.values()))
        sub_share_pct = only_entry["weekly_share_pct"]
        sub_share_est = only_entry["estimated"]
        sub_share_status = only_entry["status"]
    else:
        sub_share_pct = None
        sub_share_est = False
        sub_share_status = (
            "mixed_cli"
            if len(weekly_share_by_cli) > 1
            else ("mixed_pool" if len(weekly_share_by_pool) > 1 else "unavailable")
        )

    res: dict[str, Any] = {
        "node_count": node_count,
        "descendant_count": max(0, node_count - 1),
        "cycle_detected": cycle_detected,
        "tokens": dict(acc["tokens"]),
        "weighted_tokens": round(float(acc.get("weighted_tokens") or 0.0), 4),
        "cost_known_usd": known_rounded,
        "cost_usd": sub_cost,
        "has_unpriced": has_unpriced,
        "quota_only_pricing": sub_quota_only,
        "has_unknown_unpriced": has_unknown_unpriced,
        "cost_status": (
            "known"
            if sub_cost is not None
            else ("quota_only" if sub_quota_only else "unknown")
        ),
        "cost_label": QUOTA_ONLY_COST_LABEL if sub_quota_only else None,
        "has_missing_transcript": has_missing,
        "mixed_cli": len(weekly_share_by_cli) > 1,
        "mixed_pool": len(weekly_share_by_pool) > 1,
        "weekly_share_pct": sub_share_pct,
        "weekly_share_estimated": sub_share_est,
        "weekly_share_status": sub_share_status,
        "weekly_share_by_cli": weekly_share_by_cli,
        "weekly_share_by_pool": weekly_share_by_pool,
    }
    if extra_fields:
        res.update(extra_fields)
    return res


def _aggregate_nodes_rollup(
    node_ids: Sequence[str],
    tasks_usage: Mapping[str, Mapping[str, Any]],
    *,
    cycle_detected: bool,
    extra_fields: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    acc: dict[str, Any] = {
        "node_count": 0,
        "tokens": _empty_normalized_tokens(),
        "known_sum": 0.0,
        "weighted_tokens": 0.0,
        "has_unpriced": False,
        "has_quota_only_unpriced": False,
        "has_unknown_unpriced": False,
        "has_missing": False,
        "pools": {},
        "clis": set(),
    }
    for tid in node_ids:
        n_acc = _single_node_acc(tasks_usage[tid])
        acc["node_count"] += 1
        _add_normalized_tokens(acc["tokens"], n_acc["tokens"])
        acc["known_sum"] += n_acc["known_sum"]
        acc["weighted_tokens"] += n_acc["weighted_tokens"]
        acc["has_unpriced"] = acc["has_unpriced"] or n_acc["has_unpriced"]
        acc["has_quota_only_unpriced"] = acc["has_quota_only_unpriced"] or n_acc["has_quota_only_unpriced"]
        acc["has_unknown_unpriced"] = acc["has_unknown_unpriced"] or n_acc["has_unknown_unpriced"]
        acc["has_missing"] = acc["has_missing"] or n_acc["has_missing"]
        _merge_pool_acc(acc["pools"], n_acc["pools"])
        acc["clis"].update(n_acc["clis"])
    return _finalize_acc_rollup(acc, cycle_detected=cycle_detected, extra_fields=extra_fields)


def _compute_subtree_totals(
    tasks_usage: Mapping[str, dict[str, Any]],
    tasks_raw: Mapping[str, Any],
    works_raw: Mapping[str, Any] | None = None,
) -> dict[str, dict[str, Any]]:
    """Bottom-up O(N) deque/DP subtree rollups with cycle guard, per-pool rollups, and zero task_ids bloat."""
    children_map: dict[str, list[str]] = {}
    indegree: dict[str, int] = {tid: 0 for tid in tasks_usage}

    for tid, trec in tasks_raw.items():
        if not isinstance(trec, Mapping):
            continue
        if trec.get("kind") == "native_subagent" or trec.get("is_native_subagent"):
            continue
        ptid = trec.get("parent_task_id")
        if isinstance(ptid, str) and ptid.strip() and ptid.strip() in tasks_usage and str(tid) in tasks_usage:
            p_rec = tasks_raw.get(ptid.strip())
            same_work = (
                isinstance(p_rec, Mapping)
                and isinstance(trec.get("work_id"), str)
                and trec.get("work_id")
                and p_rec.get("work_id") == trec.get("work_id")
            )
            if not same_work:
                children_map.setdefault(ptid.strip(), []).append(str(tid))

    if isinstance(works_raw, Mapping) and works_raw:
        for wid, wrec in works_raw.items():
            if not isinstance(wrec, Mapping):
                continue
            oref = wrec.get("owner_ref")
            if not isinstance(oref, Mapping) or oref.get("kind") != "task":
                continue
            parent_wid = str(oref.get("id") or "").strip()
            pwork = works_raw.get(parent_wid)
            if not isinstance(pwork, Mapping):
                continue
            p_rounds = [str(r) for r in (pwork.get("round_ids") or []) if str(r) in tasks_usage]
            if not p_rounds:
                continue
            spawn_round = str(wrec.get("spawned_in_round") or "").strip()
            attach_parent = spawn_round if spawn_round in tasks_usage else p_rounds[0]
            for child_rid in wrec.get("round_ids") or []:
                crid = str(child_rid)
                if crid in tasks_usage:
                    lst = children_map.setdefault(attach_parent, [])
                    if crid not in lst:
                        lst.append(crid)

    for p_tid, kids in children_map.items():
        kids.sort()
        for c_tid in kids:
            indegree[c_tid] = indegree.get(c_tid, 0) + 1

    # Check if the task graph is a pure forest (indegree <= 1 everywhere and acyclic via Kahn's deque)
    is_tree_like = all(deg <= 1 for deg in indegree.values())
    topo_order: list[str] = []
    if is_tree_like:
        kahn_deg = dict(indegree)
        dq: deque[str] = deque(tid for tid, deg in kahn_deg.items() if deg == 0)
        while dq:
            cur = dq.popleft()
            topo_order.append(cur)
            for child_tid in children_map.get(cur, ()):
                kahn_deg[child_tid] -= 1
                if kahn_deg[child_tid] == 0:
                    dq.append(child_tid)

    if is_tree_like and len(topo_order) == len(tasks_usage):
        # Fast O(N) bottom-up DP over exact forest (zero quadratic work!)
        acc_by_tid: dict[str, dict[str, Any]] = {}
        for tid in reversed(topo_order):
            acc = _single_node_acc(tasks_usage[tid])
            for child_tid in children_map.get(tid, ()):
                c_acc = acc_by_tid[child_tid]
                acc["node_count"] += c_acc["node_count"]
                _add_normalized_tokens(acc["tokens"], c_acc["tokens"])
                acc["known_sum"] += c_acc["known_sum"]
                acc["weighted_tokens"] += c_acc["weighted_tokens"]
                acc["has_unpriced"] = acc["has_unpriced"] or c_acc["has_unpriced"]
                acc["has_quota_only_unpriced"] = acc["has_quota_only_unpriced"] or c_acc["has_quota_only_unpriced"]
                acc["has_unknown_unpriced"] = acc["has_unknown_unpriced"] or c_acc["has_unknown_unpriced"]
                acc["has_missing"] = acc["has_missing"] or c_acc["has_missing"]
                _merge_pool_acc(acc["pools"], c_acc["pools"])
                acc["clis"].update(c_acc["clis"])
            acc_by_tid[tid] = acc
            tasks_usage[tid]["subtree_usage"] = _finalize_acc_rollup(acc, cycle_detected=False)
    else:
        # General DAG/cycle fallback with deque BFS (deduplicated per root, safe against diamonds & cycles)
        for root_tid, root_usage in tasks_usage.items():
            visited: set[str] = set()
            q: deque[str] = deque([root_tid])
            subtree_ids: list[str] = []
            cycle_detected = False

            while q:
                cur = q.popleft()
                if cur in visited:
                    cycle_detected = True
                    continue
                if cur not in tasks_usage:
                    continue
                visited.add(cur)
                subtree_ids.append(cur)
                for child_tid in children_map.get(cur, ()):
                    if child_tid in visited:
                        cycle_detected = True
                    else:
                        q.append(child_tid)

            root_usage["subtree_usage"] = _aggregate_nodes_rollup(
                subtree_ids,
                tasks_usage,
                cycle_detected=cycle_detected,
            )

    works_usage: dict[str, dict[str, Any]] = {}
    if isinstance(works_raw, Mapping) and works_raw:
        work_children: dict[str, list[str]] = {}
        round_to_work: dict[str, str] = {}
        for wid, wrec in works_raw.items():
            if not isinstance(wrec, Mapping):
                continue
            for rid in wrec.get("round_ids") or []:
                round_to_work[str(rid)] = str(wid)
        for wid, wrec in works_raw.items():
            if not isinstance(wrec, Mapping):
                continue
            oref = wrec.get("owner_ref")
            if isinstance(oref, Mapping) and oref.get("kind") == "task":
                pwid = str(oref.get("id") or "").strip()
                if pwid in works_raw:
                    work_children.setdefault(pwid, []).append(str(wid))
        for k in work_children:
            work_children[k].sort()

        for root_wid, root_wrec in sorted(works_raw.items()):
            if not isinstance(root_wrec, Mapping):
                continue
            own_rids: list[str] = []
            seen_rids: set[str] = set()
            for rid in root_wrec.get("round_ids") or []:
                srid = str(rid)
                if srid in tasks_usage and srid not in seen_rids:
                    seen_rids.add(srid)
                    own_rids.append(srid)

            visited_w: set[str] = set()
            q_w: deque[str] = deque([str(root_wid)])
            subtree_w_count = 0
            subtree_rids: list[str] = []
            seen_sub_rids: set[str] = set()
            cycle_w = False

            while q_w:
                cw = q_w.popleft()
                if cw in visited_w:
                    cycle_w = True
                    continue
                wobj = works_raw.get(cw)
                if not isinstance(wobj, Mapping):
                    continue
                visited_w.add(cw)
                subtree_w_count += 1
                for rid in wobj.get("round_ids") or []:
                    srid = str(rid)
                    if srid in tasks_usage and srid not in seen_sub_rids:
                        seen_sub_rids.add(srid)
                        subtree_rids.append(srid)
                for child_wid in work_children.get(cw, ()):
                    if child_wid in visited_w:
                        cycle_w = True
                    else:
                        q_w.append(child_wid)
                for rid in wobj.get("round_ids") or []:
                    for child_tid in children_map.get(str(rid), ()):
                        mapped_cw = round_to_work.get(child_tid)
                        if mapped_cw:
                            if mapped_cw in visited_w:
                                cycle_w = True
                            elif mapped_cw not in q_w:
                                q_w.append(mapped_cw)
                        elif child_tid in tasks_usage and child_tid not in seen_sub_rids:
                            seen_sub_rids.add(child_tid)
                            subtree_rids.append(child_tid)

            own_rollup = _aggregate_nodes_rollup(own_rids, tasks_usage, cycle_detected=False)
            sub_rollup = _aggregate_nodes_rollup(
                subtree_rids,
                tasks_usage,
                cycle_detected=cycle_w,
                extra_fields={"work_count": subtree_w_count},
            )
            works_usage[str(root_wid)] = {
                "work_id": str(root_wid),
                "round_ids": own_rids,
                "tokens": own_rollup["tokens"],
                "weighted_tokens": own_rollup["weighted_tokens"],
                "cost_known_usd": own_rollup["cost_known_usd"],
                "cost_usd": own_rollup["cost_usd"],
                "has_unpriced": own_rollup["has_unpriced"],
                "quota_only_pricing": own_rollup["quota_only_pricing"],
                "cost_status": own_rollup["cost_status"],
                "cost_label": own_rollup["cost_label"],
                "weekly_share_pct": own_rollup["weekly_share_pct"],
                "weekly_share_status": own_rollup["weekly_share_status"],
                "subtree_usage": sub_rollup,
            }

    return works_usage


def read_last_usage_snapshot(
    *,
    state_dir: str | Path | None = None,
    now: datetime | str | int | float | None = None,
    stale_threshold_sec: float = DEFAULT_STALE_SECONDS,
) -> dict[str, Any] | None:
    """Read <state_dir>/usage/last_snapshot.json with computed age_sec and refreshing state."""
    eff_state_dir = _resolve_state_dir_fast(state_dir)
    snap_path = _usage_dir(eff_state_dir) / LAST_SNAPSHOT_FILENAME
    exists, parsed, err = _read_json_dict_optional(snap_path)
    if not exists or err is not None or parsed is None:
        return None
    now_dt = _resolve_now_dt(now)
    cap_dt = _parse_timestamp(parsed.get("captured_at"))
    age_sec = round(max(0.0, (now_dt - cap_dt).total_seconds()), 3) if cap_dt is not None else None
    out = dict(parsed)
    out["age_sec"] = age_sec
    out["stale"] = bool(parsed.get("stale")) or (
        age_sec > float(stale_threshold_sec) if age_sec is not None else True
    )
    out["refreshing"] = _is_agy_refresh_active(eff_state_dir, now_dt=now_dt)
    return out


def _collect_extra_home_provider_quotas(
    *,
    tasks_raw: Mapping[str, Any],
    active_provider_quotas: Mapping[str, Mapping[str, Any]],
    profile: Mapping[str, Any],
    cfg_dir: Path,
    state_dir: Path,
    env: Mapping[str, str],
    now_dt: datetime,
    stale_threshold_sec: float = DEFAULT_STALE_SECONDS,
) -> list[dict[str, Any]]:
    """Read cached per-home provider quota files for non-active task homes (O(1) per home, zero scans)."""
    from .accounts import usage_home_key

    active_hks = {
        c: str((active_provider_quotas.get(c) or {}).get("home_key") or "").strip()
        for c in VALID_PRICING_PROVIDERS
    }
    seen_keys: set[tuple[str, str]] = set()
    extras: list[dict[str, Any]] = []
    for trec in tasks_raw.values():
        if not isinstance(trec, Mapping):
            continue
        cli = str(trec.get("cli") or "").strip().lower()
        if cli not in VALID_PRICING_PROVIDERS:
            continue
        raw_home = trec.get("cli_home")
        if not isinstance(raw_home, str) or not raw_home.strip():
            continue
        clean_home = raw_home.strip()
        try:
            hk = usage_home_key(cli, clean_home)
        except Exception:
            continue
        if not hk or hk == active_hks.get(cli) or (cli, hk) in seen_keys:
            continue
        seen_keys.add((cli, hk))
        try:
            if cli == "codex":
                q = read_codex_quota_cache(
                    state_dir=state_dir,
                    codex_home=clean_home,
                    now=now_dt,
                    stale_threshold_sec=stale_threshold_sec,
                    env=env,
                )
            elif cli == "claude":
                q = read_claude_statusline_snapshot(
                    state_dir=state_dir,
                    now=now_dt,
                    stale_threshold_sec=stale_threshold_sec,
                    profile=profile,
                    config_dir=cfg_dir,
                    claude_home=clean_home,
                    env=env,
                )
            else:
                q = read_agy_usage_snapshot(
                    state_dir=state_dir,
                    now=now_dt,
                    stale_threshold_sec=stale_threshold_sec,
                    profile=profile,
                    config_dir=cfg_dir,
                    agy_home=clean_home,
                    env=env,
                )
        except Exception:
            q = None
        if isinstance(q, Mapping) and q.get("available"):
            extras.append({**dict(q), "cli": cli, "home_key": q.get("home_key") or hk})
    return extras


def _build_normalized_tasks_usage_core(
    *,
    tasks_raw: Mapping[str, Any],
    sessions_raw: Mapping[str, Any],
    pricing: Mapping[str, Any],
    provider_home_by_cli: Mapping[str, str],
    eff_state_dir: Path,
    cx_sessions_dir: Path,
    agy_default_home_p: Path | None,
    now_dt: datetime,
    non_blocking: bool = False,
    allow_account_files: bool = False,
) -> tuple[
    dict[str, dict[str, Any]],
    dict[str, dict[str, Any] | None],
    dict[str, str],
    dict[tuple[str, str], dict[str, Any]],
    dict[str, Any],
]:
    """Single canonical per-task usage normalization pipeline shared by Monitor, Roundtable inspect, and export."""
    from .accounts import usage_home_key

    frozen_by_tid: dict[str, dict[str, Any] | None] = {}
    pool_by_tid: dict[str, str] = {}
    neg_cache_disk: dict[str, float] | None = None
    neg_cache_dirty = [False]
    snap_now_sec = now_dt.timestamp()
    for tid, trec in sorted(tasks_raw.items()):
        if not isinstance(trec, Mapping):
            continue
        inline_u = trec.get("usage")
        has_inline = isinstance(inline_u, Mapping) and (
            isinstance(inline_u.get("tokens"), Mapping) or inline_u.get("frozen") is True
        )
        if not has_inline and neg_cache_disk is None:
            neg_cache_disk = _load_task_usage_neg_cache_disk(eff_state_dir)
        frec = read_task_usage_record(
            trec,
            state_dir=eff_state_dir,
            neg_cache=neg_cache_disk,
            neg_cache_dirty=neg_cache_dirty,
            now_sec=snap_now_sec,
        )
        frozen_by_tid[str(tid)] = frec
        pool_by_tid[str(tid)] = _infer_task_pool(trec, frec)
    if neg_cache_disk is not None and neg_cache_dirty[0]:
        _save_task_usage_neg_cache_disk(eff_state_dir, neg_cache_disk, snap_now_sec)

    backfilled_by_tid, backfill_stats = _backfill_missing_task_usage(
        tasks_raw=tasks_raw,
        sessions_raw=sessions_raw,
        frozen_by_tid=frozen_by_tid,
        state_dir=eff_state_dir,
        default_codex_sessions=cx_sessions_dir,
        default_agy_home=agy_default_home_p,
        now_dt=now_dt,
        non_blocking=bool(non_blocking),
        allow_account_files=bool(allow_account_files),
    )
    for b_tid, b_rec in backfilled_by_tid.items():
        if frozen_by_tid.get(b_tid) is None:
            frozen_by_tid[b_tid] = b_rec
            t_obj = tasks_raw.get(b_tid)
            if isinstance(t_obj, Mapping):
                pool_by_tid[b_tid] = _infer_task_pool(t_obj, b_rec)

    unpriced_index: dict[tuple[str, str], dict[str, Any]] = {}
    tasks_usage: dict[str, dict[str, Any]] = {}
    running_lookup_budget = _new_lookup_budget(non_blocking=True)
    running_dir_index: dict[str, dict[str, Any]] = {}

    for tid, trec in sorted(tasks_raw.items()):
        if not isinstance(trec, Mapping):
            continue
        tid_str = str(tid)
        is_native_subagent = bool(
            trec.get("kind") == "native_subagent" or trec.get("is_native_subagent")
        )
        raw_cli = str(trec.get("cli") or "").strip().lower()
        is_note = raw_cli in ("claude_note", "claude_handoff", "note_only")
        cli = "claude" if is_note else raw_cli
        t_status = str(trec.get("status") or "").strip().lower()
        t_started = trec.get("started_at")
        fb_model = trec.get("model") or (
            trec.get("target_snapshot", {}).get("resolvedModel")
            if isinstance(trec.get("target_snapshot"), Mapping)
            else None
        )
        frozen_rec = frozen_by_tid.get(tid_str)
        raw_cli_home = trec.get("cli_home")
        if isinstance(raw_cli_home, str) and raw_cli_home.strip() and cli in VALID_PRICING_PROVIDERS:
            try:
                task_home_key = usage_home_key(cli, raw_cli_home.strip())
            except Exception:
                task_home_key = str(provider_home_by_cli.get(cli) or "default")
        else:
            task_home_key = str(provider_home_by_cli.get(cli) or "default")

        obs_quality = "unavailable"
        baseline_uncertain = False
        is_backfilled_rec = False
        task_b1: list[list[Any]] | None = None
        task_b5: list[list[Any]] | None = None
        task_b15: list[list[Any]] | None = None
        resolved_model = (
            (frozen_rec.get("model") if isinstance(frozen_rec, Mapping) else None)
            or fb_model
        )
        resolved_model = (
            str(resolved_model).strip()
            if isinstance(resolved_model, str) and resolved_model.strip()
            else None
        )

        if is_native_subagent:
            tokens = _empty_normalized_tokens()
            priced = {
                "models_used": [],
                "unpriced_models": [],
                "has_unpriced": False,
                "quota_only_pricing": False,
                "cost_status": "unknown",
                "cost_label": None,
                "cost_known_usd": 0.0,
                "cost_usd": None,
                "weighted_tokens": None,
                "weight_source": None,
                "by_model": {},
            }
            usage_available = False
            usage_status = "native_subagent"
            usage_label = None
            in_progress = False
            frozen_flag = False
            obs_quality = "unavailable"
        elif frozen_rec is not None:
            raw_obs_q = frozen_rec.get("observation_quality")
            raw_obs_norm = (
                raw_obs_q.strip().lower()
                if isinstance(raw_obs_q, str)
                and raw_obs_q.strip().lower()
                in ("observed", "partial", "backfilled", "no_usage", "unavailable")
                else None
            )
            has_tokens_map = isinstance(frozen_rec.get("tokens"), Mapping)
            tokens = (
                _empty_normalized_tokens()
                if raw_obs_norm == "unavailable"
                else normalize_usage_tokens(
                    frozen_rec.get("tokens") if has_tokens_map else frozen_rec
                )
            )
            is_backfilled_rec = bool(frozen_rec.get("backfilled")) or (
                raw_obs_norm == "backfilled"
            )
            if raw_obs_norm is not None:
                obs_quality = raw_obs_norm
            elif has_tokens_map:
                obs_quality = "observed" if tokens["total"] > 0 else "no_usage"
            else:
                obs_quality = "observed" if tokens["total"] > 0 else "unavailable"
            if (
                obs_quality in ("observed", "backfilled")
                and tokens["total"] == 0
                and t_status in _TERMINAL_TASK_STATUSES
            ):
                obs_quality = "no_usage"
            baseline_uncertain = bool(frozen_rec.get("baseline_uncertain", False))

            if obs_quality == "no_usage":
                priced = {
                    "models_used": [],
                    "unpriced_models": [],
                    "has_unpriced": False,
                    "quota_only_pricing": False,
                    "cost_status": "no_usage",
                    "cost_label": "无用量",
                    "cost_known_usd": 0.0,
                    "cost_usd": 0.0,
                    "weighted_tokens": 0.0,
                    "weight_source": None,
                    "by_model": {},
                }
                usage_available = True
                usage_status = "no_usage"
                usage_label = "无用量"
                in_progress = False
                frozen_flag = bool(frozen_rec.get("frozen", True))
            elif obs_quality == "unavailable":
                priced = {
                    "models_used": [],
                    "unpriced_models": [],
                    "has_unpriced": False,
                    "quota_only_pricing": False,
                    "cost_status": "unknown",
                    "cost_label": None,
                    "cost_known_usd": 0.0,
                    "cost_usd": None,
                    "weighted_tokens": None,
                    "weight_source": None,
                    "by_model": {},
                }
                usage_available = False
                usage_status = "unavailable"
                usage_label = None
                in_progress = False
                frozen_flag = bool(frozen_rec.get("frozen", True))
            else:
                raw_by_model = frozen_rec.get("by_model")
                if isinstance(raw_by_model, Mapping) and raw_by_model:
                    by_model = {
                        str(mk): normalize_usage_tokens(mv)
                        for mk, mv in raw_by_model.items()
                        if isinstance(mv, Mapping)
                    }
                elif tokens["total"] > 0:
                    mkey = resolved_model or "unknown"
                    by_model = {mkey: tokens}
                else:
                    by_model = {}

                if by_model and any(normalize_usage_tokens(mv)["total"] > 0 for mv in by_model.values()):
                    priced = _price_by_model_map(by_model, pricing, cli)
                elif isinstance(frozen_rec.get("cost_usd"), (int, float)) and not isinstance(
                    frozen_rec.get("cost_usd"), bool
                ):
                    c_val = round(float(frozen_rec["cost_usd"]), 8)
                    priced = {
                        "models_used": [resolved_model] if resolved_model else [],
                        "unpriced_models": [],
                        "has_unpriced": False,
                        "quota_only_pricing": False,
                        "cost_status": "known",
                        "cost_label": None,
                        "cost_known_usd": c_val,
                        "cost_usd": c_val,
                        "weighted_tokens": 0.0,
                        "weight_source": None,
                        "by_model": {},
                    }
                else:
                    priced = {
                        "models_used": [],
                        "unpriced_models": [],
                        "has_unpriced": False,
                        "quota_only_pricing": False,
                        "cost_status": "unknown",
                        "cost_label": None,
                        "cost_known_usd": 0.0,
                        "cost_usd": None,
                        "weighted_tokens": None,
                        "weight_source": None,
                        "by_model": {},
                    }

                usage_available = bool(
                    priced.get("cost_usd") is not None
                    or priced.get("has_unpriced")
                    or tokens["total"] > 0
                )
                usage_status = (
                    "unpriced"
                    if priced["has_unpriced"]
                    else ("ok" if usage_available else "unavailable")
                )
                usage_label = None
                in_progress = False
                frozen_flag = bool(frozen_rec.get("frozen", True))

                if isinstance(frozen_rec.get("token_buckets_1m"), list) and frozen_rec["token_buckets_1m"]:
                    tb_models = (
                        frozen_rec.get("bucket_models")
                        if isinstance(frozen_rec.get("bucket_models"), list)
                        else []
                    )
                    task_b1, task_b5, task_b15 = _export_task_buckets_from_token_buckets(
                        tb_models, frozen_rec["token_buckets_1m"], pricing, cli
                    )

                for um in priced["unpriced_models"]:
                    um_tok = by_model.get(um, {}).get("total", 0)
                    _record_unpriced_seen(
                        unpriced_index,
                        cli=cli,
                        model=um,
                        tokens=um_tok,
                        task_id=tid_str,
                        session_key=trec.get("session_key") if isinstance(trec.get("session_key"), str) else None,
                    )
        elif t_status == "queued" and t_started is None:
            tokens = _empty_normalized_tokens()
            priced = {
                "models_used": [],
                "unpriced_models": [],
                "has_unpriced": False,
                "quota_only_pricing": False,
                "cost_status": "known",
                "cost_label": None,
                "cost_known_usd": 0.0,
                "cost_usd": 0.0,
                "weighted_tokens": 0.0,
                "weight_source": None,
                "by_model": {},
            }
            usage_available = True
            usage_status = "queued"
            usage_label = None
            in_progress = False
            frozen_flag = False
            obs_quality = "observed"
        elif not is_note and t_status in ("running", "waiting_approval", "waiting_user"):
            streamed: dict[str, Any] | None = None
            tpath: Path | None = None
            if cli == "codex":
                _, tpath = _resolve_task_transcript(
                    trec,
                    sessions_raw,
                    default_codex_sessions=cx_sessions_dir,
                    allow_broad_discovery=bool(allow_account_files),
                    lookup_budget=running_lookup_budget,
                    dir_index=running_dir_index,
                )
                if tpath is not None and tpath.is_file():
                    is_resume_round = bool(
                        (isinstance(trec.get("round_no"), int) and trec["round_no"] > 1)
                        or trec.get("followup_of")
                    )
                    streamed = _read_codex_running_tail_usage(
                        tpath,
                        started_at=t_started or trec.get("created_at"),
                        is_resume=is_resume_round,
                        fallback_model=fb_model if isinstance(fb_model, str) else None,
                    )
            if streamed is not None:
                tokens = streamed["tokens"]
                priced = _price_by_model_map(streamed["by_model"], pricing, cli)
                usage_available = True
                usage_status = "unpriced" if priced["has_unpriced"] else "streaming"
                usage_label = None
                in_progress = True
                frozen_flag = False
                obs_quality = "partial"
                if not resolved_model and streamed.get("model"):
                    resolved_model = str(streamed["model"])
                for um in priced["unpriced_models"]:
                    um_tok = streamed["by_model"].get(um, {}).get("total", 0)
                    _record_unpriced_seen(
                        unpriced_index,
                        cli=cli,
                        model=um,
                        tokens=um_tok,
                        task_id=tid_str,
                        session_key=trec.get("session_key") if isinstance(trec.get("session_key"), str) else None,
                    )
            else:
                tokens = _empty_normalized_tokens()
                priced = {
                    "models_used": [],
                    "unpriced_models": [],
                    "has_unpriced": False,
                    "quota_only_pricing": False,
                    "cost_status": "unknown",
                    "cost_label": None,
                    "cost_known_usd": 0.0,
                    "cost_usd": None,
                    "weighted_tokens": None,
                    "weight_source": None,
                    "by_model": {},
                }
                usage_available = False
                usage_status = "in_progress"
                usage_label = "进行中"
                in_progress = True
                frozen_flag = False
                obs_quality = "unavailable"
        elif not is_note and _is_confirmed_no_usage_terminal_task(trec):
            tokens = _empty_normalized_tokens()
            priced = {
                "models_used": [],
                "unpriced_models": [],
                "has_unpriced": False,
                "quota_only_pricing": False,
                "cost_status": "no_usage",
                "cost_label": "无用量",
                "cost_known_usd": 0.0,
                "cost_usd": 0.0,
                "weighted_tokens": 0.0,
                "weight_source": None,
                "by_model": {},
            }
            usage_available = True
            usage_status = "no_usage"
            usage_label = "无用量"
            in_progress = False
            frozen_flag = True
            obs_quality = "no_usage"
        else:
            tokens = _empty_normalized_tokens()
            priced = {
                "models_used": [],
                "unpriced_models": [],
                "has_unpriced": False,
                "quota_only_pricing": False,
                "cost_status": "unknown",
                "cost_label": None,
                "cost_known_usd": 0.0,
                "cost_usd": None,
                "weighted_tokens": None,
                "weight_source": None,
                "by_model": {},
            }
            usage_available = False
            usage_status = "unavailable"
            usage_label = None
            in_progress = False
            frozen_flag = False
            obs_quality = "unavailable"

        if not resolved_model and priced["models_used"]:
            resolved_model = str(priced["models_used"][0])

        eff_cost_status = (
            "no_usage"
            if usage_status == "no_usage"
            else (
                priced.get("cost_status")
                if priced.get("cost_status") is not None
                else ("known" if priced["cost_usd"] is not None else "unknown")
            )
        )
        eff_cost_label = (
            "无用量"
            if usage_status == "no_usage"
            else priced.get("cost_label")
        )

        task_entry: dict[str, Any] = {
            "task_id": tid_str,
            "cli": cli,
            "model": resolved_model,
            "status": t_status,
            "role": trec.get("role"),
            "parent_task_id": trec.get("parent_task_id"),
            "work_id": trec.get("work_id"),
            "session_key": trec.get("session_key"),
            "home_key": task_home_key,
            "is_native_subagent": is_native_subagent,
            "usage_available": usage_available,
            "tokens_known": bool(usage_available),
            "usage_status": usage_status,
            "usage_label": usage_label,
            "observation_quality": obs_quality,
            "backfilled": is_backfilled_rec,
            "baseline_uncertain": baseline_uncertain,
            "in_progress": in_progress,
            "frozen": frozen_flag,
            "tokens": tokens,
            "weighted_tokens": priced.get("weighted_tokens"),
            "weight_source": priced.get("weight_source"),
            "models_used": priced["models_used"],
            "unpriced_models": priced["unpriced_models"],
            "has_unpriced": priced["has_unpriced"],
            "quota_only_pricing": bool(priced.get("quota_only_pricing")),
            "cost_status": eff_cost_status,
            "cost_label": eff_cost_label,
            "cost_known_usd": priced["cost_known_usd"],
            "cost_usd": priced["cost_usd"],
            "by_model": priced["by_model"],
            "weekly_share_pct": None,
            "weekly_share_estimated": False,
            "estimated": False,
            "weekly_share_status": "unavailable",
            "weekly_share_label": None,
            "weekly_share_pool": pool_by_tid.get(tid_str),
            "weekly_share_home_key": task_home_key,
            "weekly_share_reset_key": None,
            "weekly_share_pool_key": None,
        }
        if task_b1 or task_b5 or task_b15:
            task_entry["buckets_1m"] = task_b1 or []
            task_entry["buckets_5m"] = task_b5 or []
            task_entry["buckets_15m"] = task_b15 or []
        tasks_usage[tid_str] = task_entry

    return tasks_usage, frozen_by_tid, pool_by_tid, unpriced_index, backfill_stats


def _file_sig_tuple(path: Path) -> tuple[int, int] | None:
    try:
        st = path.stat()
        return (int(st.st_size), int(getattr(st, "st_mtime_ns", int(st.st_mtime * 1_000_000_000))))
    except OSError:
        return None


def _normalized_cache_key(
    *,
    state_dir: Path,
    cfg_dir: Path,
    tasks_raw: Mapping[str, Any],
    sessions_raw: Mapping[str, Any],
    allow_account_files: bool,
    now_dt: datetime,
    env: Mapping[str, str] | None = None,
) -> tuple[Any, ...]:
    task_usage_file_sigs: dict[str, tuple[int, int] | None] = {}
    for tid, trec in sorted(tasks_raw.items()):
        if not isinstance(trec, Mapping):
            continue
        if isinstance(trec.get("usage"), Mapping):
            continue
        for cand_p, _ in _candidate_usage_files_for_task(trec, state_dir=state_dir):
            sig = _file_sig_tuple(cand_p)
            if sig is not None:
                task_usage_file_sigs[str(tid)] = sig
                break
    tasks_sig = hashlib.sha256(
        json.dumps(
            {
                str(tid): {
                    "s": trec.get("status"),
                    "u": trec.get("usage"),
                    "m": trec.get("model"),
                    "h": trec.get("cli_home"),
                    "tp": trec.get("transcript_path"),
                    "sk": trec.get("session_key"),
                    "ns": trec.get("native_session_id"),
                    "st": trec.get("started_at"),
                    "en": trec.get("ended_at"),
                    "rp": trec.get("result_path"),
                    "uf": task_usage_file_sigs.get(str(tid)),
                }
                for tid, trec in sorted(tasks_raw.items())
                if isinstance(trec, Mapping)
            },
            sort_keys=True,
            default=str,
        ).encode("utf-8")
    ).hexdigest()[:16]
    em = env if isinstance(env, Mapping) else {}
    env_homes_sig = tuple(
        str(em.get(k) or "").strip()
        for k in ("CODEX_HOME", "AGY_HOME", "CLAUDE_HOME", "LORDOFAGENT_REAL_HOME", "USERPROFILE", "HOME")
    )
    sess_sig = hashlib.sha256(
        json.dumps(
            {
                str(sk): srec.get("transcript_path")
                for sk, srec in sorted(sessions_raw.items())
                if isinstance(srec, Mapping) and srec.get("transcript_path")
            },
            sort_keys=True,
            default=str,
        ).encode("utf-8")
    ).hexdigest()[:16]
    udir = _usage_dir(state_dir)
    usage_dir_sig: list[tuple[str, tuple[int, int] | None]] = []
    if udir.is_dir():
        try:
            for ent in sorted(udir.iterdir(), key=lambda p: p.name.lower()):
                if ent.is_file() and ent.suffix.lower() == ".json":
                    usage_dir_sig.append((ent.name, _file_sig_tuple(ent)))
        except OSError:
            pass
    return (
        _norm_guard_path(state_dir, resolve_real=False),
        _norm_guard_path(cfg_dir, resolve_real=False),
        tasks_sig,
        sess_sig,
        _file_sig_tuple(cfg_dir / PRICING_FILENAME),
        _file_sig_tuple(cfg_dir / LITELLM_PRICING_CACHE_FILENAME),
        _file_sig_tuple(cfg_dir / "profile.json"),
        tuple(usage_dir_sig),
        env_homes_sig,
        bool(allow_account_files),
        int(now_dt.timestamp() // 30),
    )


def compute_normalized_task_usage_bundle(
    *,
    state: Mapping[str, Any] | None = None,
    state_dir: str | Path | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    now: datetime | str | int | float | None = None,
    non_blocking: bool = False,
) -> dict[str, Any]:
    """Return cached, normalized per-task usage + calibrated pool shares (shared across monitor, inspect, export)."""
    from .config import load_config_bundle
    from .state import StateStore

    em = os.environ if env is None else env
    now_dt = _resolve_now_dt(now)
    bundle = load_config_bundle(config_dir=config_dir)
    profile = bundle["profile"]
    cfg_dir = Path(bundle["config_dir"])
    eff_state_dir = _resolve_state_dir_fast(state_dir)

    if state is not None:
        eff_state = dict(state)
    else:
        store = StateStore(eff_state_dir)
        eff_state = store.load(fail_open=True) if store.state_path.is_file() else {}

    tasks_raw = eff_state.get("tasks") if isinstance(eff_state.get("tasks"), Mapping) else {}
    sessions_raw = eff_state.get("sessions") if isinstance(eff_state.get("sessions"), Mapping) else {}
    privacy_cfg = profile.get("privacy") if isinstance(profile.get("privacy"), Mapping) else {}
    allow_account_files = bool(privacy_cfg.get("readAccountUsageFiles", False))

    cache_key = _normalized_cache_key(
        state_dir=eff_state_dir,
        cfg_dir=cfg_dir,
        tasks_raw=tasks_raw,
        sessions_raw=sessions_raw,
        allow_account_files=allow_account_files,
        now_dt=now_dt,
        env=em,
    )
    cached = _NORMALIZED_TASK_USAGE_CACHE.get(cache_key)
    if cached is not None:
        return copy.deepcopy(cached)

    pricing = load_pricing(config_dir=cfg_dir)
    cx_sessions_dir = _resolve_codex_sessions_dir(
        profile=profile, config_dir=cfg_dir, env=em
    )
    codex_quota = scan_codex_quota(
        profile=profile,
        config_dir=cfg_dir,
        codex_sessions_dir=cx_sessions_dir,
        state_dir=eff_state_dir,
        env=em,
        now=now_dt,
        allow_account_files=allow_account_files,
    )
    claude_quota = read_claude_statusline_snapshot(
        state_dir=eff_state_dir,
        now=now_dt,
        profile=profile,
        config_dir=cfg_dir,
        env=em,
    )
    agy_quota = read_agy_usage_snapshot(
        state_dir=eff_state_dir,
        now=now_dt,
        profile=profile,
        config_dir=cfg_dir,
        env=em,
    )
    quota_history = load_quota_history(state_dir=eff_state_dir)
    agy_default_home_raw = agy_quota.get("cli_home")
    agy_default_home_p = (
        Path(str(agy_default_home_raw).strip())
        if isinstance(agy_default_home_raw, str) and agy_default_home_raw.strip()
        else None
    )
    provider_home_by_cli = {
        "claude": claude_quota.get("home_key") or "default",
        "codex": codex_quota.get("home_key") or "default",
        "agy": agy_quota.get("home_key") or "default",
    }
    tasks_usage, frozen_by_tid, pool_by_tid, _unpriced, backfill_stats = (
        _build_normalized_tasks_usage_core(
            tasks_raw=tasks_raw,
            sessions_raw=sessions_raw,
            pricing=pricing,
            provider_home_by_cli=provider_home_by_cli,
            eff_state_dir=eff_state_dir,
            cx_sessions_dir=cx_sessions_dir,
            agy_default_home_p=agy_default_home_p,
            now_dt=now_dt,
            non_blocking=bool(non_blocking),
            allow_account_files=allow_account_files,
        )
    )
    providers_map = {
        "claude": claude_quota,
        "codex": codex_quota,
        "agy": agy_quota,
    }
    extra_provider_quotas = _collect_extra_home_provider_quotas(
        tasks_raw=tasks_raw,
        active_provider_quotas=providers_map,
        profile=profile,
        cfg_dir=cfg_dir,
        state_dir=eff_state_dir,
        env=em,
        now_dt=now_dt,
    )
    pool_calibrations = compute_pool_weekly_shares(
        tasks_raw,
        tasks_usage,
        frozen_by_tid,
        quota_history=quota_history,
        provider_quotas=providers_map,
        extra_provider_quotas=extra_provider_quotas,
        now_dt=now_dt,
    )
    result = {
        "tasks": tasks_usage,
        "pool_calibrations": pool_calibrations,
        "pricing": pricing,
        "backfill_stats": backfill_stats,
        "providers": providers_map,
    }
    if len(_NORMALIZED_TASK_USAGE_CACHE) > 32:
        _NORMALIZED_TASK_USAGE_CACHE.clear()
    _NORMALIZED_TASK_USAGE_CACHE[cache_key] = copy.deepcopy(result)
    return result


def compute_usage_snapshot(
    *,
    state: Mapping[str, Any] | None = None,
    state_dir: str | Path | None = None,
    config_dir: str | Path | None = None,
    refresh_agy: bool = False,
    non_blocking: bool = False,
    agy_runner: Callable[[list[str], dict[str, str], float], Any] | None = None,
    codex_sessions_dir: str | Path | None = None,
    claude_projects_dir: str | Path | None = None,  # kept optional for signature compatibility; never scanned
    claude_settings: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    now: datetime | str | int | float | None = None,
    agy_refresh_ttl_sec: float = DEFAULT_AGY_REFRESH_INTERVAL_SECONDS,
    stale_threshold_sec: float = DEFAULT_STALE_SECONDS,
    litellm_fetcher: Callable[[str, float], Mapping[str, Any]] | None = None,
    force_main_ingest: bool = False,
) -> dict[str, Any]:
    """Compute usage snapshot strictly from CLI output / frozen task records (zero full-history scans)."""
    from .accounts import usage_home_key
    from .config import load_config_bundle
    from .state import StateStore

    del claude_projects_dir
    em = os.environ if env is None else env
    now_dt = _resolve_now_dt(now)
    bundle = load_config_bundle(config_dir=config_dir)
    profile = bundle["profile"]
    cfg_dir = Path(bundle["config_dir"])
    eff_state_dir = _resolve_state_dir_fast(state_dir)

    if state is not None:
        eff_state = dict(state)
    else:
        store = StateStore(eff_state_dir)
        eff_state = store.load(fail_open=True) if store.state_path.is_file() else {}

    pricing = load_pricing(config_dir=cfg_dir)
    capture_scope = str(((profile.get("capture") or {}).get("scope") or "managed")).strip().lower()
    privacy_cfg = profile.get("privacy") if isinstance(profile.get("privacy"), Mapping) else {}
    allow_account_files = bool(privacy_cfg.get("readAccountUsageFiles", False))
    allow_auto_agy_probes = bool(privacy_cfg.get("autoAgyUsageProbes", False))

    cx_sessions_dir = _resolve_codex_sessions_dir(
        profile=profile,
        config_dir=cfg_dir,
        codex_sessions_dir=codex_sessions_dir,
        env=em,
    )
    codex_quota = scan_codex_quota(
        profile=profile,
        config_dir=cfg_dir,
        codex_sessions_dir=cx_sessions_dir,
        state_dir=eff_state_dir,
        env=em,
        now=now_dt,
        stale_threshold_sec=stale_threshold_sec,
        allow_account_files=allow_account_files,
    )
    codex_quota["account_files_consent"] = allow_account_files
    claude_quota = read_claude_statusline_snapshot(
        state_dir=eff_state_dir,
        now=now_dt,
        stale_threshold_sec=stale_threshold_sec,
        profile=profile,
        config_dir=cfg_dir,
        env=em,
    )
    claude_quota["statusline_status"] = _fast_claude_statusline_state(
        profile=profile,
        cfg_dir=cfg_dir,
        claude_settings=claude_settings,
        env=em,
    )

    refreshing = _is_agy_refresh_active(
        eff_state_dir, now_dt=now_dt, profile=profile, config_dir=cfg_dir, env=em
    )
    if refresh_agy and not non_blocking:
        agy_quota = refresh_agy_usage(
            profile=profile,
            config_dir=cfg_dir,
            state_dir=eff_state_dir,
            env=em,
            runner=agy_runner,
            now=now_dt,
        )
        refreshing = False
    else:
        agy_quota = read_agy_usage_snapshot(
            state_dir=eff_state_dir,
            now=now_dt,
            stale_threshold_sec=stale_threshold_sec,
            profile=profile,
            config_dir=cfg_dir,
            env=em,
        )
        if non_blocking:
            agy_age = agy_quota.get("age_sec")
            auto_stale = (not agy_quota.get("available")) or (
                isinstance(agy_age, (int, float)) and agy_age > float(agy_refresh_ttl_sec)
            )
            needs_refresh = bool(refresh_agy) or (allow_auto_agy_probes and auto_stale)
            if needs_refresh and not refreshing:
                refreshing = _spawn_agy_background_refresh(
                    profile=profile,
                    cfg_dir=cfg_dir,
                    state_dir=eff_state_dir,
                    env=em,
                    runner=agy_runner,
                )
    agy_quota["auto_probe_consent"] = allow_auto_agy_probes

    # P0-d: load quota history once (0 opens if absent) and record any new weekly provider samples
    quota_history = load_quota_history(state_dir=eff_state_dir)
    provider_weekly_samples: list[dict[str, Any]] = []
    if codex_quota.get("available") and isinstance(codex_quota.get("weekly"), Mapping):
        cwk = codex_quota["weekly"]
        if cwk.get("used_percent") is not None and cwk.get("resets_at_iso") and codex_quota.get("snapshot_at"):
            provider_weekly_samples.append(
                {
                    "cli": "codex",
                    "account_key": codex_quota.get("home_key") or "default",
                    "home_key": codex_quota.get("home_key") or "default",
                    "pool_key": _canonical_pool_name("codex", codex_quota.get("limit_id")),
                    "reset_key": cwk["resets_at_iso"],
                    "resets_at_iso": cwk["resets_at_iso"],
                    "used_percent": cwk["used_percent"],
                    "observed_at": codex_quota["snapshot_at"],
                    "snapshot_at": codex_quota["snapshot_at"],
                    "window": "weekly",
                    "source_quality": "rollout_tail",
                }
            )
    if claude_quota.get("available") and isinstance(claude_quota.get("seven_day"), Mapping):
        csd = claude_quota["seven_day"]
        csd_obs = csd.get("observed_at") or claude_quota.get("captured_at")
        if csd.get("used_percent") is not None and csd.get("resets_at_iso") and csd_obs:
            provider_weekly_samples.append(
                {
                    "cli": "claude",
                    "account_key": claude_quota.get("home_key") or "default",
                    "home_key": claude_quota.get("home_key") or "default",
                    "pool_key": "claude",
                    "reset_key": csd["resets_at_iso"],
                    "resets_at_iso": csd["resets_at_iso"],
                    "used_percent": csd["used_percent"],
                    "observed_at": csd_obs,
                    "snapshot_at": csd_obs,
                    "window": "weekly",
                    "source_quality": "statusline",
                }
            )
    if agy_quota.get("available") and isinstance(agy_quota.get("groups"), list) and agy_quota.get("captured_at"):
        for grp in agy_quota["groups"]:
            if not isinstance(grp, Mapping) or not isinstance(grp.get("weekly"), Mapping):
                continue
            awk = grp["weekly"]
            if awk.get("used_percent") is not None and awk.get("resets_at_iso"):
                provider_weekly_samples.append(
                    {
                        "cli": "agy",
                        "account_key": agy_quota.get("home_key") or "default",
                        "home_key": agy_quota.get("home_key") or "default",
                        "pool_key": _canonical_pool_name("agy", grp.get("id") or grp.get("name")),
                        "reset_key": awk["resets_at_iso"],
                        "resets_at_iso": awk["resets_at_iso"],
                        "used_percent": awk["used_percent"],
                        "observed_at": agy_quota["captured_at"],
                        "snapshot_at": agy_quota["captured_at"],
                        "window": "weekly",
                        "source_quality": "agy_cache",
                    }
                )
    if provider_weekly_samples:
        quota_history, _ = record_quota_observations_batch(
            provider_weekly_samples,
            state_dir=eff_state_dir,
            history=quota_history,
        )

    tasks_raw = eff_state.get("tasks") if isinstance(eff_state.get("tasks"), Mapping) else {}
    sessions_raw = eff_state.get("sessions") if isinstance(eff_state.get("sessions"), Mapping) else {}
    works_raw = eff_state.get("works") if isinstance(eff_state.get("works"), Mapping) else {}
    cards_raw = eff_state.get("cards")
    terminals_raw = eff_state.get("terminals") if isinstance(eff_state.get("terminals"), Mapping) else {}

    agy_default_home_raw = agy_quota.get("cli_home")
    agy_default_home_p = (
        Path(str(agy_default_home_raw).strip())
        if isinstance(agy_default_home_raw, str) and agy_default_home_raw.strip()
        else None
    )
    provider_home_by_cli = {
        "claude": claude_quota.get("home_key") or "default",
        "codex": codex_quota.get("home_key") or "default",
        "agy": agy_quota.get("home_key") or "default",
    }
    tasks_usage, frozen_by_tid, pool_by_tid, unpriced_index, backfill_stats = (
        _build_normalized_tasks_usage_core(
            tasks_raw=tasks_raw,
            sessions_raw=sessions_raw,
            pricing=pricing,
            provider_home_by_cli=provider_home_by_cli,
            eff_state_dir=eff_state_dir,
            cx_sessions_dir=cx_sessions_dir,
            agy_default_home_p=agy_default_home_p,
            now_dt=now_dt,
            non_blocking=bool(non_blocking),
            allow_account_files=allow_account_files,
        )
    )

    # P0-c, P1 & V93: bounded main-session profiles (Claude relay + Codex incremental + agy incremental)
    historical_main_profiles: dict[str, dict[str, Any]] = {}
    claude_main_profiles = _load_and_compact_claude_main_profiles(
        state_dir=eff_state_dir,
        sessions_raw=sessions_raw,
        tasks_raw=tasks_raw,
        pricing=pricing,
        now_dt=now_dt,
        active_claude_home_key=claude_quota.get("home_key"),
        capture_scope=capture_scope,
        historical_out=historical_main_profiles,
    )
    codex_main_profiles, _codex_ingest_stats = _ingest_codex_main_sessions(
        state_dir=eff_state_dir,
        sessions_raw=sessions_raw,
        tasks_raw=tasks_raw,
        pricing=pricing,
        now_dt=now_dt,
        active_codex_home_key=codex_quota.get("home_key"),
        allow_account_files=allow_account_files,
        force_ingest=force_main_ingest,
        cards_raw=cards_raw,
        terminals_raw=terminals_raw,
    )
    agy_main_profiles, _agy_ingest_stats = _ingest_agy_main_sessions(
        state_dir=eff_state_dir,
        sessions_raw=sessions_raw,
        tasks_raw=tasks_raw,
        pricing=pricing,
        now_dt=now_dt,
        active_agy_home_key=agy_quota.get("home_key"),
        default_agy_home=agy_default_home_p,
        allow_account_files=allow_account_files,
        force_ingest=force_main_ingest,
        cards_raw=cards_raw,
        terminals_raw=terminals_raw,
    )
    all_main_profiles_internal: dict[str, dict[str, Any]] = {
        **claude_main_profiles,
        **codex_main_profiles,
        **agy_main_profiles,
    }

    # V093: incremental per-minute task-session buckets & live running-task rate (codex + agy)
    task_session_profiles, task_ingest_stats = _ingest_task_sessions(
        state_dir=eff_state_dir,
        tasks_raw=tasks_raw,
        sessions_raw=sessions_raw,
        tasks_usage=tasks_usage,
        pricing=pricing,
        provider_home_by_cli=provider_home_by_cli,
        default_codex_sessions=cx_sessions_dir,
        default_agy_home=agy_default_home_p,
        now_dt=now_dt,
        non_blocking=bool(non_blocking),
        allow_account_files=allow_account_files,
    )
    for tid_str, tprof in task_session_profiles.items():
        t_entry = tasks_usage.get(tid_str)
        t_raw = tasks_raw.get(tid_str)
        if not isinstance(t_entry, dict) or not isinstance(t_raw, Mapping):
            continue
        has_inc_buckets = bool(
            tprof.get("buckets_1m") or tprof.get("buckets_5m") or tprof.get("buckets_15m")
        )
        t_status = str(t_raw.get("status") or "").strip().lower()
        is_active_task = t_status in ("running", "waiting_approval", "waiting_user")
        is_frozen_task = frozen_by_tid.get(tid_str) is not None or bool(t_entry.get("frozen"))

        # Attach per-minute buckets for shape (never override confirmed no_usage or backfill buckets)
        if has_inc_buckets and t_entry.get("observation_quality") != "no_usage":
            if not (t_entry.get("buckets_1m") or t_entry.get("buckets_5m") or t_entry.get("buckets_15m")):
                t_entry["buckets_1m"] = tprof["buckets_1m"]
                t_entry["buckets_5m"] = tprof["buckets_5m"]
                t_entry["buckets_15m"] = tprof["buckets_15m"]
                t_entry["bucket_coverage"] = tprof.get("coverage") or "partial"
                t_entry["profile_revision"] = tprof.get("profile_revision")

        # For running tasks without frozen totals, supply live rate, tokens, and pricing from incremental ingestion.
        # Finished/frozen tasks keep their frozen totals, cost, and weekly share authoritative.
        if is_active_task and not is_frozen_task:
            inc_tokens = tprof.get("tokens")
            inc_by_model = tprof.get("by_model")
            cur_tot = int((t_entry.get("tokens") or {}).get("total") or 0)
            inc_tot = int(inc_tokens.get("total") or 0) if isinstance(inc_tokens, Mapping) else 0
            if (
                isinstance(inc_by_model, Mapping)
                and inc_by_model
                and inc_tot > 0
                and (
                    not t_entry.get("usage_available")
                    or tprof.get("coverage") == "complete"
                    or inc_tot >= cur_tot
                )
            ):
                t_cli = str(t_entry.get("cli") or tprof.get("cli") or "").strip().lower()
                priced_live = _price_by_model_map(inc_by_model, pricing, t_cli)
                t_entry["tokens"] = inc_tokens
                t_entry["weighted_tokens"] = priced_live.get("weighted_tokens")
                t_entry["weight_source"] = priced_live.get("weight_source")
                t_entry["models_used"] = priced_live["models_used"]
                t_entry["unpriced_models"] = priced_live["unpriced_models"]
                t_entry["has_unpriced"] = priced_live["has_unpriced"]
                t_entry["quota_only_pricing"] = bool(priced_live.get("quota_only_pricing"))
                t_entry["cost_status"] = priced_live.get("cost_status")
                t_entry["cost_label"] = priced_live.get("cost_label")
                t_entry["cost_known_usd"] = priced_live["cost_known_usd"]
                t_entry["cost_usd"] = priced_live["cost_usd"]
                t_entry["by_model"] = priced_live["by_model"]
                t_entry["usage_available"] = True
                t_entry["tokens_known"] = True
                t_entry["usage_status"] = "unpriced" if priced_live["has_unpriced"] else "streaming"
                t_entry["usage_label"] = None
                t_entry["observation_quality"] = "partial"
                t_entry["in_progress"] = True
                t_entry["frozen"] = False
                live_model = tprof.get("model") or (
                    priced_live["models_used"][0] if priced_live["models_used"] else None
                )
                if not t_entry.get("model") and isinstance(live_model, str) and live_model.strip():
                    t_entry["model"] = live_model.strip()
                    new_pool = _canonical_pool_name(t_cli, None, model=t_entry["model"])
                    pool_by_tid[tid_str] = new_pool
                    t_entry["weekly_share_pool"] = new_pool
                for um in priced_live["unpriced_models"]:
                    um_tok = inc_by_model.get(um, {}).get("total", 0)
                    _record_unpriced_seen(
                        unpriced_index,
                        cli=t_cli,
                        model=um,
                        tokens=um_tok,
                        task_id=tid_str,
                        session_key=t_raw.get("session_key") if isinstance(t_raw.get("session_key"), str) else None,
                    )

    # Build verified same-account pool aliases (only when tasks or main sessions exist; 0 opens on empty state)
    pool_home_aliases: dict[tuple[str, str], str] = {}
    if tasks_usage or all_main_profiles_internal:
        from .accounts import normalize_home_path as _norm_hp, resolve_cli_account as _res_acct

        try:
            cx_hk = codex_quota.get("home_key")
            cx_home = codex_quota.get("cli_home")
            if isinstance(cx_hk, str) and cx_hk.strip() and isinstance(cx_home, str) and cx_home.strip():
                cx_acct = _res_acct("codex", profile=profile, env=em, explicit_home=cx_home)
                cx_aid = cx_acct.get("account_id")
                if isinstance(cx_aid, str) and cx_aid.strip():
                    pool_home_aliases[("codex", cx_aid.strip())] = cx_hk.strip()
        except Exception:
            pass
        try:
            paths_cfg = profile.get("paths") if isinstance(profile.get("paths"), Mapping) else {}
            raw_iso_h = paths_cfg.get("agyIsolatedHome")
            ag_real_h = agy_quota.get("cli_home")
            ag_real_hk = agy_quota.get("home_key")
            if (
                isinstance(raw_iso_h, str)
                and raw_iso_h.strip()
                and isinstance(ag_real_h, str)
                and ag_real_h.strip()
                and isinstance(ag_real_hk, str)
                and ag_real_hk.strip()
            ):
                iso_p = Path(raw_iso_h.strip())
                iso_cfg = (
                    profile.get("agyIsolation")
                    if isinstance(profile.get("agyIsolation"), Mapping)
                    else {}
                )
                linked_same_account = bool(iso_cfg.get("enabled", False))
                if not linked_same_account:
                    sync_p = iso_p / ".gemini" / "antigravity-cli" / ".loa_isolation_sync.json"
                    if sync_p.is_file():
                        _, sync_doc, sync_err = _read_json_dict_optional(sync_p)
                        if (
                            sync_err is None
                            and isinstance(sync_doc, Mapping)
                            and isinstance(sync_doc.get("realHome"), str)
                            and _norm_hp(sync_doc["realHome"]) == _norm_hp(ag_real_h)
                        ):
                            linked_same_account = True
                if linked_same_account and _norm_hp(iso_p) != _norm_hp(ag_real_h):
                    iso_hk = usage_home_key("agy", iso_p)
                    pool_home_aliases[("agy", iso_hk)] = ag_real_hk.strip()
        except Exception:
            pass

    # F8 Finding 10: Surface any unkeyed legacy cache files separately (never under active account)
    historical_legacy: dict[str, Any] = {}
    for leg_cli, leg_name, active_hk, active_home in (
        ("codex", CODEX_QUOTA_CACHE_FILENAME, codex_quota.get("home_key"), codex_quota.get("cli_home")),
        ("claude", CLAUDE_STATUSLINE_CACHE_FILENAME, claude_quota.get("home_key"), claude_quota.get("cli_home")),
    ):
        leg_p = _usage_dir(eff_state_dir) / leg_name
        if leg_p.is_file():
            l_ok, l_parsed, l_err = _read_json_dict_optional(leg_p)
            if l_ok and l_err is None and isinstance(l_parsed, Mapping):
                matched = bool(
                    active_hk
                    and active_home
                    and _cache_entry_matches_home(
                        l_parsed, cli=leg_cli, home_key=str(active_hk), home_path=str(active_home)
                    )
                )
                if not matched:
                    historical_legacy[leg_cli] = {
                        "historical": True,
                        "account_attributed": False,
                        "cache_path": str(leg_p),
                        "captured_at": l_parsed.get("captured_at") or l_parsed.get("snapshot_at"),
                        "raw_summary": {
                            k: l_parsed.get(k)
                            for k in ("five_hour", "seven_day", "weekly", "plan", "plan_type")
                            if l_parsed.get(k) is not None
                        },
                    }

    # P1: O((N+H+B) log(N+H+B)) pool-level weekly share calibration & linear assignment
    providers_map = {
        "claude": claude_quota,
        "codex": codex_quota,
        "agy": {**agy_quota, "refreshing": refreshing},
    }
    extra_provider_quotas = _collect_extra_home_provider_quotas(
        tasks_raw=tasks_raw,
        active_provider_quotas=providers_map,
        profile=profile,
        cfg_dir=cfg_dir,
        state_dir=eff_state_dir,
        env=em,
        now_dt=now_dt,
        stale_threshold_sec=stale_threshold_sec,
    )
    pool_calibrations = compute_pool_weekly_shares(
        tasks_raw,
        tasks_usage,
        frozen_by_tid,
        quota_history=quota_history,
        provider_quotas=providers_map,
        extra_provider_quotas=extra_provider_quotas,
        main_sessions=all_main_profiles_internal,
        home_aliases=pool_home_aliases,
        now_dt=now_dt,
    )
    snap_cache_key = _normalized_cache_key(
        state_dir=eff_state_dir,
        cfg_dir=cfg_dir,
        tasks_raw=tasks_raw,
        sessions_raw=sessions_raw,
        allow_account_files=allow_account_files,
        now_dt=now_dt,
        env=em,
    )
    if len(_NORMALIZED_TASK_USAGE_CACHE) > 32:
        _NORMALIZED_TASK_USAGE_CACHE.clear()
    _NORMALIZED_TASK_USAGE_CACHE[snap_cache_key] = copy.deepcopy(
        {
            "tasks": tasks_usage,
            "pool_calibrations": pool_calibrations,
            "pricing": pricing,
            "backfill_stats": backfill_stats,
            "providers": providers_map,
        }
    )

    works_usage = _compute_subtree_totals(tasks_usage, tasks_raw, works_raw)
    unpriced_models_list = [
        {
            **unpriced_index[k],
            "quota_only": _is_quota_only_unpriced_model(pricing, k[0], k[1]),
        }
        for k in sorted(unpriced_index.keys())
    ]

    # Strip internal calibration arrays from exported snapshot main_sessions
    exported_main_sessions: dict[str, dict[str, Any]] = {
        sk: {k: v for k, v in prof.items() if not k.startswith("_")}
        for sk, prof in sorted(all_main_profiles_internal.items())
    }
    exported_historical_accounts: dict[str, dict[str, Any]] = {
        hk_sk: {k: v for k, v in prof.items() if not k.startswith("_")}
        for hk_sk, prof in sorted(historical_main_profiles.items())
    }

    # v0.9.4 round 2: incremental 24h main-session turns, relative instrument thresholds & quota forecasts
    session_turns_24h = _ingest_main_session_turns_24h(
        state_dir=eff_state_dir,
        sessions_raw=sessions_raw,
        cards_raw=cards_raw,
        terminals_raw=terminals_raw,
        now_dt=now_dt,
        default_agy_home=agy_default_home_p,
    )
    for sk, t24 in session_turns_24h.items():
        if sk in exported_main_sessions:
            exported_main_sessions[sk]["turns_24h"] = t24

    instrument_thresholds = compute_instrument_thresholds(
        tasks_usage=tasks_usage,
        tasks_raw=tasks_raw,
        main_profiles=all_main_profiles_internal,
        now_dt=now_dt,
    )
    _record_and_forecast_quota_windows(
        state_dir=eff_state_dir,
        providers_map=providers_map,
        weekly_history=quota_history,
        now_dt=now_dt,
    )

    # T5: asynchronous LiteLLM offline pricing refresh when unpriced models have usage or table >30d old
    has_active_usage = bool(tasks_usage) or bool(exported_main_sessions)
    maybe_refresh_litellm_pricing_async(
        config_dir=cfg_dir,
        pricing=pricing,
        unpriced_models=unpriced_models_list,
        profile=profile,
        has_active_usage=has_active_usage,
        now_dt=now_dt,
        fetcher=litellm_fetcher,
    )

    snapshot_path = _usage_dir(eff_state_dir) / LAST_SNAPSHOT_FILENAME
    snapshot_payload: dict[str, Any] = {
        "ok": True,
        "captured_at": _to_utc_iso(now_dt),
        "age_sec": 0.0,
        "refreshing": refreshing,
        "non_blocking": bool(non_blocking),
        "stale": bool(
            (codex_quota.get("available") and codex_quota.get("stale"))
            or (claude_quota.get("available") and claude_quota.get("stale"))
            or (agy_quota.get("available") and agy_quota.get("stale"))
        ),
        "capture_scope": capture_scope,
        "privacy": {
            "readAccountUsageFiles": allow_account_files,
            "autoAgyUsageProbes": allow_auto_agy_probes,
        },
        "state_dir": str(eff_state_dir),
        "config_dir": str(cfg_dir),
        "snapshot_path": str(snapshot_path),
        "providers": providers_map,
        "tasks": tasks_usage,
        "works": works_usage,
        "pool_calibrations": pool_calibrations,
        "main_sessions": exported_main_sessions,
        "session_turns_24h": session_turns_24h,
        "instrument_thresholds": instrument_thresholds,
        "historical_accounts": exported_historical_accounts,
        "historical_legacy": historical_legacy,
        "backfill_stats": backfill_stats,
        "task_ingest_stats": task_ingest_stats,
        "pricing": {
            "schemaVersion": pricing["schemaVersion"],
            "pricing_revision": pricing.get("pricing_revision"),
            "pricing_path": pricing["pricing_path"],
            "user_file_exists": pricing["user_file_exists"],
            "relativeWeights": pricing.get("relativeWeights", DEFAULT_RELATIVE_WEIGHTS),
            "providers": pricing["providers"],
            "provenance": pricing["provenance"],
            "negative_cache": pricing.get("negative_cache", {}),
            "entries": pricing["entries"],
        },
        "unpriced_models": unpriced_models_list,
    }

    try:
        _atomic_write_json_fast(snapshot_path, snapshot_payload, compact=True)
    except (LivePathBlockedError, OSError):
        pass

    return snapshot_payload


# ---------------------------------------------------------------------------
# 7b. Main-session 24h turns (incremental), relative instrument thresholds,
#     and quota exhaustion forecast (v0.9.4 round 2)
# ---------------------------------------------------------------------------

MAIN_TURNS_CURSORS_FILENAME = "main_turns_cursors.json"
MAIN_TURNS_BACKWARD_CHUNK_BYTES = 512 * 1024
MAIN_TURNS_MAX_BACKWARD_BYTES = 128 * 1024 * 1024  # Bounded safety cap for giant files
MAIN_TURNS_RETENTION_SECONDS = 48 * 3600
MAIN_TURNS_WINDOW_SECONDS = 24 * 3600
INSTRUMENT_THRESHOLD_WINDOW_SECONDS = 7 * 86400
INSTRUMENT_THRESHOLD_MIN_SAMPLES = 10
INSTRUMENT_FALLBACK_RATE_P50 = 6000.0
INSTRUMENT_FALLBACK_RATE_P75 = 8000.0
INSTRUMENT_FALLBACK_TOTAL_P75 = 500000.0
QUOTA_5H_HISTORY_FILENAME = "quota_5h_history.json"


def _extract_main_turn_timestamp(cli: str, raw_line: bytes) -> float | None:
    """Return epoch seconds if raw_line is a genuine human user turn for cli, else None."""
    stripped = raw_line.strip()
    if not stripped:
        return None
    if cli == "claude":
        if b'"user"' not in stripped:
            return None
    elif cli == "codex":
        if b"UserMessage" not in stripped and b'"user"' not in stripped:
            return None
    elif cli == "agy":
        if b"USER_EXPLICIT" not in stripped:
            return None
    else:
        return None

    try:
        rec = json.loads(stripped.decode("utf-8", errors="replace"))
    except json.JSONDecodeError:
        return None
    if not isinstance(rec, Mapping):
        return None

    from .transcripts import (
        _extract_agy_user_text,
        _extract_claude_user_text,
        _extract_codex_response_text,
        _extract_codex_user_event_text,
        _is_codex_user_message_event,
        _is_codex_user_response_item,
    )

    if cli == "claude":
        if (
            rec.get("type") != "user"
            or rec.get("isMeta")
            or rec.get("isCompactSummary")
            or rec.get("isSidechain")
            or rec.get("is_sidechain")
            or rec.get("isSynthetic")
        ):
            return None
        raw_origin = rec.get("origin")
        if isinstance(raw_origin, Mapping):
            origin = str(raw_origin.get("kind") or "").strip().lower()
        else:
            origin = str(raw_origin or rec.get("source") or "").strip().lower()
        if origin and origin not in ("user", "interactive", "human", "tui", "cli_user"):
            return None
        text = _extract_claude_user_text(dict(rec))
        if not text:
            return None
        low = text.lstrip().lower()
        if any(
            low.startswith(p)
            for p in (
                "<task-notification>",
                "<system-reminder>",
                "<scheduled-task",
                "<subagent",
                "<channel",
                "<local-command-",
                "<command-name>",
            )
        ):
            return None
        ts_dt = _parse_timestamp(rec.get("timestamp"))
        return ts_dt.timestamp() if ts_dt is not None else None

    if cli == "codex":
        if _is_codex_user_message_event(dict(rec)):
            if not _extract_codex_user_event_text(dict(rec)):
                return None
            ts_dt = _parse_timestamp(rec.get("timestamp"))
            return ts_dt.timestamp() if ts_dt is not None else None
        if _is_codex_user_response_item(dict(rec)):
            payload = rec.get("payload")
            if not isinstance(payload, Mapping):
                return None
            if not _extract_codex_response_text(dict(payload), skip_system_wrappers=True):
                return None
            ts_dt = _parse_timestamp(rec.get("timestamp"))
            return ts_dt.timestamp() if ts_dt is not None else None
        return None

    # agy
    if rec.get("type") == "USER_INPUT" and rec.get("source") == "USER_EXPLICIT":
        if not _extract_agy_user_text(dict(rec)):
            return None
        ts_dt = _parse_timestamp(rec.get("created_at") or rec.get("timestamp"))
        return ts_dt.timestamp() if ts_dt is not None else None
    return None


def _extract_line_any_timestamp(raw_line: bytes) -> float | None:
    """Fast timestamp extraction from conversational JSONL lines for backward early-stop checks."""
    if b"timestamp" not in raw_line and b"created_at" not in raw_line:
        return None
    if b"file-history-snapshot" in raw_line or b"compact" in raw_line:
        return None
    try:
        rec = json.loads(raw_line.decode("utf-8", errors="replace"))
    except json.JSONDecodeError:
        return None
    if not isinstance(rec, Mapping):
        return None
    rtype = str(rec.get("type") or "")
    if rtype in ("file-history-snapshot", "summary", "system"):
        return None
    dt = _parse_timestamp(rec.get("timestamp") or rec.get("created_at"))
    return dt.timestamp() if dt is not None else None


def _scan_transcript_turns_backward(
    cli: str,
    tpath: Path,
    *,
    stop_before_ts: float,
    file_size: int,
) -> list[float]:
    """Stream backward in bounded chunks from EOF, stopping once timestamps pass stop_before_ts."""
    found: list[float] = []
    seen_bucket_keys: set[int] = set()
    bytes_scanned = 0
    pos = file_size
    carry = b""

    with open(tpath, "rb") as fh:
        while pos > 0 and bytes_scanned < MAIN_TURNS_MAX_BACKWARD_BYTES:
            read_len = min(MAIN_TURNS_BACKWARD_CHUNK_BYTES, pos)
            pos -= read_len
            fh.seek(pos)
            chunk = fh.read(read_len)
            if not chunk:
                break
            bytes_scanned += len(chunk)
            buf = chunk + carry
            lines = buf.splitlines()
            if pos > 0 and lines:
                carry = lines[0]
                lines = lines[1:]
            else:
                carry = b""

            chunk_oldest_ts: float | None = None
            for raw_line in reversed(lines):
                turn_ts = _extract_main_turn_timestamp(cli, raw_line)
                if turn_ts is not None:
                    if chunk_oldest_ts is None or turn_ts < chunk_oldest_ts:
                        chunk_oldest_ts = turn_ts
                    if turn_ts >= stop_before_ts:
                        # Dedup Codex event_msg + response_item emitted within same second
                        bkey = int(turn_ts) if cli == "codex" else int(round(turn_ts * 1000))
                        if bkey not in seen_bucket_keys:
                            seen_bucket_keys.add(bkey)
                            found.append(round(turn_ts, 3))
            # Check earliest line of chunk for early-stop once older than stop_before_ts
            if chunk_oldest_ts is None and lines:
                for probe in lines[:6]:
                    pts = _extract_line_any_timestamp(probe)
                    if pts is not None:
                        chunk_oldest_ts = pts
                        break
            if chunk_oldest_ts is not None and chunk_oldest_ts < stop_before_ts:
                break

        if pos == 0 and carry:
            turn_ts = _extract_main_turn_timestamp(cli, carry)
            if turn_ts is not None and turn_ts >= stop_before_ts:
                bkey = int(turn_ts) if cli == "codex" else int(round(turn_ts * 1000))
                if bkey not in seen_bucket_keys:
                    seen_bucket_keys.add(bkey)
                    found.append(round(turn_ts, 3))

    found.sort()
    return found


def _ingest_main_session_turns_24h(
    *,
    state_dir: Path,
    sessions_raw: Mapping[str, Any],
    cards_raw: Any,
    terminals_raw: Mapping[str, Any] | None,
    now_dt: datetime,
    default_agy_home: Path | None = None,
) -> dict[str, int]:
    """Incremental cursor-based 24h user-turn counter for main/card sessions across all CLIs."""
    if not sessions_raw:
        return {}
    now_sec = now_dt.timestamp()
    cut_24h = now_sec - MAIN_TURNS_WINDOW_SECONDS
    cut_retain = now_sec - MAIN_TURNS_RETENTION_SECONDS
    stop_before = cut_24h - 3600.0  # 25h safety buffer for out-of-order writes

    card_member_skeys = _collect_card_member_session_keys(cards_raw, terminals_raw)
    cursors_path = _rates_root(state_dir) / MAIN_TURNS_CURSORS_FILENAME
    _, raw_doc, err = _read_json_dict_optional(cursors_path)
    if err is not None or not isinstance(raw_doc, Mapping) or not isinstance(raw_doc.get("sessions"), Mapping):
        saved_sessions: dict[str, dict[str, Any]] = {}
    else:
        saved_sessions = {
            str(k): dict(v)
            for k, v in raw_doc["sessions"].items()
            if isinstance(k, str) and isinstance(v, Mapping)
        }

    turns_24h_by_skey: dict[str, int] = {}
    changed = False

    for skey, srec in sorted(sessions_raw.items()):
        if not isinstance(srec, Mapping):
            continue
        skey_str = str(skey)
        cli = str(srec.get("cli") or "").strip().lower()
        if cli not in ("claude", "codex", "agy"):
            continue
        if srec.get("kind") == "native_subagent" or srec.get("is_native_subagent"):
            continue
        is_managed = bool(
            skey_str in card_member_skeys
            or srec.get("card_id")
            or srec.get("term_id")
            or srec.get("managed")
            or srec.get("launcher")
        )
        if not is_managed:
            continue
        if bool(srec.get("closed")) and skey_str not in card_member_skeys:
            continue

        raw_tp = srec.get("transcript_path")
        tpath: Path | None = None
        if isinstance(raw_tp, str) and raw_tp.strip():
            cand = Path(raw_tp.strip())
            tpath = _resolve_agy_transcript_path(cand) if cli == "agy" else cand
        elif cli == "agy" and default_agy_home is not None:
            sid = str(srec.get("session_id") or "").strip()
            if sid:
                tpath = _find_agy_transcript_by_sid(default_agy_home, sid)
        if tpath is None or not tpath.is_file():
            continue

        try:
            st = tpath.stat()
            file_size = int(st.st_size)
            mtime_ns = int(getattr(st, "st_mtime_ns", int(st.st_mtime * 1_000_000_000)))
        except OSError:
            continue

        cur = saved_sessions.get(skey_str)
        tp_str = str(tpath)
        if (
            isinstance(cur, Mapping)
            and cur.get("transcript_path") == tp_str
            and int(cur.get("file_size") or -1) == file_size
            and int(cur.get("file_mtime_ns") or -1) == mtime_ns
            and isinstance(cur.get("turn_timestamps"), list)
        ):
            ts_list = [float(x) for x in cur["turn_timestamps"] if _finite_nonneg_float(x) is not None]
            turns_24h_by_skey[skey_str] = sum(1 for ts in ts_list if ts >= cut_24h)
            continue

        try:
            head_len = min(1024, file_size)
            with open(tpath, "rb") as hfh:
                head_bytes = hfh.read(head_len)
            head_sha16 = hashlib.sha256(head_bytes).hexdigest()[:16]
        except OSError:
            continue

        can_append = (
            isinstance(cur, Mapping)
            and cur.get("transcript_path") == tp_str
            and cur.get("head_sha16") == head_sha16
            and int(cur.get("head_len") or 0) == head_len
            and isinstance(cur.get("turn_timestamps"), list)
            and 0 <= int(cur.get("offset") or -1) <= file_size
        )

        if can_append:
            prev_offset = int(cur["offset"])
            ts_list = [
                float(x)
                for x in cur["turn_timestamps"]
                if _finite_nonneg_float(x) is not None and float(x) >= cut_retain
            ]
            seen_keys = {int(t) if cli == "codex" else int(round(t * 1000)) for t in ts_list}
            if file_size > prev_offset:
                try:
                    with open(tpath, "rb") as afh:
                        afh.seek(prev_offset)
                        new_data = afh.read(min(file_size - prev_offset, 16 * 1024 * 1024))
                    for raw_line in new_data.splitlines():
                        turn_ts = _extract_main_turn_timestamp(cli, raw_line)
                        if turn_ts is not None and turn_ts >= cut_retain:
                            bkey = int(turn_ts) if cli == "codex" else int(round(turn_ts * 1000))
                            if bkey not in seen_keys:
                                seen_keys.add(bkey)
                                ts_list.append(round(turn_ts, 3))
                except OSError:
                    continue
            ts_list.sort()
        else:
            try:
                ts_list = _scan_transcript_turns_backward(
                    cli,
                    tpath,
                    stop_before_ts=stop_before,
                    file_size=file_size,
                )
            except OSError:
                continue

        saved_sessions[skey_str] = {
            "transcript_path": tp_str,
            "file_size": file_size,
            "file_mtime_ns": mtime_ns,
            "head_sha16": head_sha16,
            "head_len": head_len,
            "offset": file_size,
            "turn_timestamps": [t for t in ts_list if t >= cut_retain][-2000:],
            "updated_at": _to_utc_iso(now_dt),
        }
        changed = True
        turns_24h_by_skey[skey_str] = sum(1 for ts in ts_list if ts >= cut_24h)

    if changed:
        # Prune stale cursors older than 8 days
        for old_sk in list(saved_sessions.keys()):
            upd_dt = _parse_timestamp(saved_sessions[old_sk].get("updated_at"))
            if upd_dt is not None and (now_sec - upd_dt.timestamp()) > CLAUDE_RATE_CYCLE_RETENTION_SECONDS:
                saved_sessions.pop(old_sk, None)
        try:
            _atomic_write_json_fast(
                cursors_path,
                {
                    "schemaVersion": 1,
                    "updated_at": _to_utc_iso(now_dt),
                    "sessions": saved_sessions,
                },
            )
        except (LivePathBlockedError, OSError):
            pass

    return turns_24h_by_skey


def _percentile_sorted(sorted_vals: Sequence[float], q: float) -> float:
    if not sorted_vals:
        return 0.0
    n = len(sorted_vals)
    if n == 1:
        return float(sorted_vals[0])
    pos = max(0.0, min(float(n - 1), q * (n - 1)))
    lo = int(math.floor(pos))
    hi = min(n - 1, lo + 1)
    frac = pos - lo
    return float(sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac)


def compute_instrument_thresholds(
    *,
    tasks_usage: Mapping[str, Any],
    tasks_raw: Mapping[str, Any],
    main_profiles: Mapping[str, Any],
    now_dt: datetime,
    window_sec: float = INSTRUMENT_THRESHOLD_WINDOW_SECONDS,
) -> dict[str, dict[str, Any]]:
    """Compute per-CLI relative thresholds (p50/p75 active rates, p75 finished totals) with fixed fallbacks (<10 samples)."""
    now_sec = now_dt.timestamp()
    cutoff = now_sec - window_sec
    rates_by_cli: dict[str, list[float]] = {"claude": [], "codex": [], "agy": []}
    totals_by_cli: dict[str, list[float]] = {"claude": [], "codex": [], "agy": []}

    def _collect_buckets(cli: str, obj: Mapping[str, Any]) -> None:
        if cli not in rates_by_cli:
            return
        for key, step in (("buckets_5m", 300), ("buckets_1m", 60), ("buckets_15m", 900)):
            b = obj.get(key)
            if isinstance(b, list) and b:
                for pt in b:
                    if not isinstance(pt, (list, tuple)) or len(pt) < 2:
                        continue
                    ts = _finite_nonneg_float(pt[0])
                    wt = _finite_nonneg_float(pt[1])
                    if ts is None or wt is None or wt <= 0.0 or ts < cutoff:
                        continue
                    if ts + step > now_sec:
                        continue
                    rates_by_cli[cli].append((wt * 60.0) / float(step))
                break

    for tid, t_usage in tasks_usage.items():
        if not isinstance(t_usage, Mapping):
            continue
        cli = str(t_usage.get("cli") or "").strip().lower()
        if cli in ("claude_note", "claude_handoff", "note_only"):
            cli = "claude"
        if cli not in rates_by_cli:
            continue
        _collect_buckets(cli, t_usage)
        t_raw = tasks_raw.get(tid) if isinstance(tasks_raw, Mapping) else None
        status = str((t_raw or {}).get("status") or "").strip().lower()
        if status in _TERMINAL_TASK_STATUSES:
            ref_dt = _parse_timestamp(
                (t_raw or {}).get("ended_at")
                or (t_raw or {}).get("updated_at")
                or (t_raw or {}).get("created_at")
            )
            if ref_dt is None or ref_dt.timestamp() >= cutoff:
                tok_obj = t_usage.get("tokens")
                tot_val = (
                    _finite_nonneg_float(tok_obj.get("total"))
                    if isinstance(tok_obj, Mapping)
                    else None
                )
                if tot_val is None or tot_val <= 0.0:
                    tot_val = _finite_nonneg_float(t_usage.get("weighted_tokens"))
                if tot_val is not None and tot_val > 0.0:
                    totals_by_cli[cli].append(tot_val)

    for prof in main_profiles.values():
        if not isinstance(prof, Mapping):
            continue
        cli = str(prof.get("cli") or "").strip().lower()
        if cli in rates_by_cli:
            _collect_buckets(cli, prof)

    out: dict[str, dict[str, Any]] = {}
    for cli in ("claude", "codex", "agy"):
        r_vals = sorted(rates_by_cli[cli])
        t_vals = sorted(totals_by_cli[cli])
        has_rate = len(r_vals) >= INSTRUMENT_THRESHOLD_MIN_SAMPLES
        has_total = len(t_vals) >= INSTRUMENT_THRESHOLD_MIN_SAMPLES
        out[cli] = {
            "rate_p50": round(_percentile_sorted(r_vals, 0.50), 1) if has_rate else INSTRUMENT_FALLBACK_RATE_P50,
            "rate_p75": round(_percentile_sorted(r_vals, 0.75), 1) if has_rate else INSTRUMENT_FALLBACK_RATE_P75,
            "total_p75": round(_percentile_sorted(t_vals, 0.75), 1) if has_total else INSTRUMENT_FALLBACK_TOTAL_P75,
            "rate_samples": len(r_vals),
            "total_samples": len(t_vals),
            "fallback_rate": not has_rate,
            "fallback_total": not has_total,
        }
    return out


def compute_quota_window_forecast(
    samples: Sequence[Mapping[str, Any]],
    *,
    used_percent: float | None,
    resets_at_iso: str | None,
    now_dt: datetime,
    is_weekly: bool = True,
) -> dict[str, Any] | None:
    """Project exhaustion time from recorded quota history samples.

    Returns a dict ONLY when current pace exhausts the window BEFORE resets_at_iso
    and recorded history has sufficient sample count & time span; otherwise None.
    """
    if used_percent is None or not resets_at_iso:
        return None
    used_f = _clamp_pct(used_percent)
    if used_f is None or used_f >= 100.0:
        return None
    reset_dt = _parse_timestamp(resets_at_iso)
    if reset_dt is None:
        return None
    now_sec = now_dt.timestamp()
    reset_sec = reset_dt.timestamp()
    if reset_sec <= now_sec:
        return None

    lookback_sec = 48 * 3600.0 if is_weekly else 4 * 3600.0
    min_span_sec = 1800.0 if is_weekly else 900.0

    pts: list[tuple[float, float]] = []
    for smp in samples:
        if not isinstance(smp, Mapping):
            continue
        dt = _parse_timestamp(smp.get("observed_at") or smp.get("snapshot_at"))
        pct = _clamp_pct(smp.get("used_percent"))
        if dt is None or pct is None:
            continue
        ts = dt.timestamp()
        if ts > now_sec + 60.0:
            continue
        pts.append((ts, float(pct)))

    if len(pts) < 2:
        return None
    pts.sort(key=lambda item: item[0])

    # Prefer recent lookback window; fall back to full reset-cycle samples if lookback too short
    recent = [p for p in pts if p[0] >= now_sec - lookback_sec]
    chosen = recent if (len(recent) >= 2 and (recent[-1][0] - recent[0][0]) >= min_span_sec) else pts
    span_sec = chosen[-1][0] - chosen[0][0]
    if len(chosen) < 2 or span_sec < min_span_sec:
        return None

    delta_pct = chosen[-1][1] - chosen[0][1]
    if delta_pct <= 0.1:
        return None
    rate_pct_per_hr = delta_pct / (span_sec / 3600.0)
    if rate_pct_per_hr <= 0.0:
        return None

    remaining_pct = max(0.0, 100.0 - used_f)
    hours_left = remaining_pct / rate_pct_per_hr
    exhaust_sec = now_sec + hours_left * 3600.0
    # Only emit forecast when projected exhaustion occurs strictly BEFORE reset!
    if exhaust_sec >= reset_sec - 60.0:
        return None

    exhaust_dt = datetime.fromtimestamp(exhaust_sec, tz=timezone.utc)
    return {
        "exhaust_at_iso": _to_utc_iso(exhaust_dt),
        "hours_remaining": round(hours_left, 2),
        "rate_pct_per_hr": round(rate_pct_per_hr, 3),
        "sample_count": len(chosen),
        "span_hours": round(span_sec / 3600.0, 2),
    }


def _load_5h_quota_history(state_dir: Path) -> dict[str, Any]:
    hpath = _usage_dir(state_dir) / QUOTA_5H_HISTORY_FILENAME
    if not hpath.is_file():
        return {"schemaVersion": 1, "buckets": {}}
    exists, parsed, err = _read_json_dict_optional(hpath)
    if not exists or err is not None or not isinstance(parsed, Mapping):
        return {"schemaVersion": 1, "buckets": {}}
    raw_b = parsed.get("buckets")
    return {
        "schemaVersion": 1,
        "buckets": dict(raw_b) if isinstance(raw_b, Mapping) else {},
    }


def _record_and_forecast_quota_windows(
    *,
    state_dir: Path,
    providers_map: dict[str, Any],
    weekly_history: Mapping[str, Any],
    now_dt: datetime,
) -> None:
    """Record 5h samples in quota_5h_history.json and attach forecasts to provider windows."""
    now_sec = now_dt.timestamp()
    hist_5h = _load_5h_quota_history(state_dir)
    buckets_5h: dict[str, dict[str, Any]] = hist_5h.setdefault("buckets", {})
    changed_5h = False

    def _upsert_5h(cli: str, home_key: str, pool_key: str, win: Mapping[str, Any], obs_iso: str | None) -> list[dict[str, Any]]:
        nonlocal changed_5h
        resets_iso = win.get("resets_at_iso")
        used = _clamp_pct(win.get("used_percent"))
        if not isinstance(resets_iso, str) or not resets_iso.strip() or used is None:
            return []
        rk = _canonical_reset_cycle_key(resets_iso) or resets_iso.strip()
        bkey = f"{cli}|{home_key}|{pool_key}|{rk}"
        bucket = buckets_5h.get(bkey)
        if not isinstance(bucket, dict):
            bucket = {
                "cli": cli,
                "home_key": home_key,
                "pool_key": pool_key,
                "reset_key": rk,
                "resets_at_iso": resets_iso,
                "samples": [],
            }
            buckets_5h[bkey] = bucket
        samples: list[dict[str, Any]] = [
            s for s in (bucket.get("samples") or []) if isinstance(s, dict)
        ]
        eff_obs = obs_iso or _to_utc_iso(now_dt)
        obs_dt = _parse_timestamp(eff_obs)
        if obs_dt is not None:
            eff_iso = _to_utc_iso(obs_dt)
            if not samples or samples[-1].get("observed_at") != eff_iso or float(samples[-1].get("used_percent", -1)) != round(float(used), 4):
                samples.append({"observed_at": eff_iso, "used_percent": round(float(used), 4)})
                samples = samples[-80:]
                bucket["samples"] = samples
                changed_5h = True
        return samples

    def _matching_weekly_samples(cli: str, home_key: str, pool_key: str, resets_iso: str | None) -> list[Mapping[str, Any]]:
        if not resets_iso:
            return []
        rk = _canonical_reset_cycle_key(resets_iso) or resets_iso.strip()
        raw_b = weekly_history.get("buckets") if isinstance(weekly_history, Mapping) else None
        if not isinstance(raw_b, Mapping):
            return []
        out_samples: list[Mapping[str, Any]] = []
        for bval in raw_b.values():
            if not isinstance(bval, Mapping):
                continue
            if str(bval.get("cli") or "").lower() != cli:
                continue
            if str(bval.get("pool_key") or "default").lower() != pool_key.lower():
                continue
            b_hk = str(bval.get("home_key") or bval.get("account_key") or "default")
            if home_key and b_hk not in (home_key, "default"):
                continue
            b_rk = _canonical_reset_cycle_key(bval.get("resets_at_iso") or bval.get("reset_key"))
            if b_rk and rk and b_rk != rk:
                continue
            for smp in bval.get("samples") or []:
                if isinstance(smp, Mapping):
                    out_samples.append(smp)
        return out_samples

    # Claude
    cl = providers_map.get("claude")
    if isinstance(cl, dict) and cl.get("available"):
        hk = str(cl.get("home_key") or "default")
        if isinstance(cl.get("seven_day"), dict):
            w7 = cl["seven_day"]
            fc7 = compute_quota_window_forecast(
                _matching_weekly_samples("claude", hk, "claude", w7.get("resets_at_iso")),
                used_percent=w7.get("used_percent"),
                resets_at_iso=w7.get("resets_at_iso"),
                now_dt=now_dt,
                is_weekly=True,
            )
            if fc7:
                w7["forecast"] = fc7
        if isinstance(cl.get("five_hour"), dict):
            w5 = cl["five_hour"]
            s5 = _upsert_5h("claude", hk, "claude", w5, w5.get("observed_at") or cl.get("captured_at"))
            fc5 = compute_quota_window_forecast(
                s5,
                used_percent=w5.get("used_percent"),
                resets_at_iso=w5.get("resets_at_iso"),
                now_dt=now_dt,
                is_weekly=False,
            )
            if fc5:
                w5["forecast"] = fc5

    # Codex
    cx = providers_map.get("codex")
    if isinstance(cx, dict) and cx.get("available"):
        hk = str(cx.get("home_key") or "default")
        pk = _canonical_pool_name("codex", cx.get("limit_id"))
        if isinstance(cx.get("weekly"), dict):
            w7 = cx["weekly"]
            fc7 = compute_quota_window_forecast(
                _matching_weekly_samples("codex", hk, pk, w7.get("resets_at_iso")),
                used_percent=w7.get("used_percent"),
                resets_at_iso=w7.get("resets_at_iso"),
                now_dt=now_dt,
                is_weekly=True,
            )
            if fc7:
                w7["forecast"] = fc7
        if isinstance(cx.get("five_hour"), dict):
            w5 = cx["five_hour"]
            s5 = _upsert_5h("codex", hk, pk, w5, cx.get("snapshot_at") or cx.get("captured_at"))
            fc5 = compute_quota_window_forecast(
                s5,
                used_percent=w5.get("used_percent"),
                resets_at_iso=w5.get("resets_at_iso"),
                now_dt=now_dt,
                is_weekly=False,
            )
            if fc5:
                w5["forecast"] = fc5

    # agy
    ag = providers_map.get("agy")
    if isinstance(ag, dict) and ag.get("available") and isinstance(ag.get("groups"), list):
        hk = str(ag.get("home_key") or "default")
        for grp in ag["groups"]:
            if not isinstance(grp, dict):
                continue
            pk = _canonical_pool_name("agy", grp.get("id") or grp.get("name"))
            if isinstance(grp.get("weekly"), dict):
                w7 = grp["weekly"]
                fc7 = compute_quota_window_forecast(
                    _matching_weekly_samples("agy", hk, pk, w7.get("resets_at_iso")),
                    used_percent=w7.get("used_percent"),
                    resets_at_iso=w7.get("resets_at_iso"),
                    now_dt=now_dt,
                    is_weekly=True,
                )
                if fc7:
                    w7["forecast"] = fc7
            if isinstance(grp.get("five_hour"), dict):
                w5 = grp["five_hour"]
                s5 = _upsert_5h("agy", hk, pk, w5, ag.get("captured_at"))
                fc5 = compute_quota_window_forecast(
                    s5,
                    used_percent=w5.get("used_percent"),
                    resets_at_iso=w5.get("resets_at_iso"),
                    now_dt=now_dt,
                    is_weekly=False,
                )
                if fc5:
                    w5["forecast"] = fc5

    # Prune expired 5h buckets older than 12 hours
    for bk in list(buckets_5h.keys()):
        b = buckets_5h[bk]
        rdt = _parse_timestamp((b or {}).get("resets_at_iso"))
        if rdt is not None and rdt.timestamp() < now_sec - 12 * 3600.0:
            buckets_5h.pop(bk, None)
            changed_5h = True
    if changed_5h:
        try:
            _atomic_write_json_fast(
                _usage_dir(state_dir) / QUOTA_5H_HISTORY_FILENAME,
                {"schemaVersion": 1, "updated_at": _to_utc_iso(now_dt), "buckets": buckets_5h},
            )
        except (LivePathBlockedError, OSError):
            pass


# ---------------------------------------------------------------------------
# 8. CLI Subparser Registration & Dispatch (for cli.py & standalone fast path)
# ---------------------------------------------------------------------------


def register_usage_subparser(
    subparsers: Any,
    parents: Sequence[Any] | None = None,
) -> Any:
    """Register 'hub usage ...' subcommands on an argparse subparsers object."""
    import argparse

    if parents is None:
        common = argparse.ArgumentParser(add_help=False)
        common.add_argument("--state-dir", default=argparse.SUPPRESS)
        common.add_argument("--config-dir", default=argparse.SUPPRESS)
        common.add_argument("--json", action="store_true", default=argparse.SUPPRESS)
        eff_parents: list[Any] = [common]
    else:
        eff_parents = list(parents)

    p_usage = subparsers.add_parser(
        "usage",
        parents=eff_parents,
        help="Inspect CLI plan quotas, pricing, statusline relay, and task costs",
    )
    usage_sub = p_usage.add_subparsers(dest="usage_cmd", required=True)

    p_snap = usage_sub.add_parser(
        "snapshot",
        parents=eff_parents,
        help="Compute usage snapshot across Claude, Codex, agy, and tasks",
    )
    p_snap.add_argument("--refresh-agy", action="store_true", default=False)
    p_snap.add_argument("--non-blocking", action="store_true", default=False)
    p_snap.add_argument("--codex-sessions-dir", default=None)
    p_snap.add_argument("--claude-settings", default=None)

    usage_sub.add_parser(
        "refresh-agy",
        parents=eff_parents,
        help="Refresh agy usage --json cache under single-instance lock",
    )

    p_relay = usage_sub.add_parser(
        "statusline-relay",
        parents=eff_parents,
        help="Fail-open Claude Code statusLine stdin relay",
    )
    p_relay.add_argument("--chain-cmd", default=None)
    p_relay.add_argument("--chain-timeout", type=float, default=DEFAULT_CHAIN_TIMEOUT_SECONDS)

    p_sl = usage_sub.add_parser(
        "statusline",
        parents=eff_parents,
        help="Inspect, install, or remove managed Claude Code statusLine",
    )
    sl_sub = p_sl.add_subparsers(dest="statusline_cmd", required=True)
    for sl_name, sl_help in (
        ("status", "Check Claude statusLine installation and ownership"),
        ("install", "Preview or install managed Claude statusLine"),
        ("remove", "Preview or remove verified managed Claude statusLine"),
    ):
        sp = sl_sub.add_parser(sl_name, parents=eff_parents, help=sl_help)
        sp.add_argument("--claude-settings", default=None)
        sp.add_argument("--runtime-dir", default=None)
        if sl_name in ("install", "remove"):
            sp.add_argument("--apply", action="store_true", default=False)
            sp.add_argument("--expected-sha256", default=None)

    p_price = usage_sub.add_parser(
        "pricing",
        parents=eff_parents,
        help="Inspect or update offline model pricing",
    )
    price_sub = p_price.add_subparsers(dest="pricing_cmd", required=True)

    p_pget = price_sub.add_parser("get", parents=eff_parents, help="Get effective model prices")
    p_pget.add_argument("--provider", choices=VALID_PRICING_PROVIDERS, default=None)
    p_pget.add_argument("--model", default=None)

    p_pset = price_sub.add_parser("set", parents=eff_parents, help="Set one model price (human only)")
    p_pset.add_argument("--provider", required=True, choices=VALID_PRICING_PROVIDERS)
    p_pset.add_argument("--model", required=True)
    p_pset.add_argument("--input", type=float, default=None)
    p_pset.add_argument("--cached-input", type=float, default=None)
    p_pset.add_argument("--cache-write", type=float, default=None)
    p_pset.add_argument("--output", type=float, default=None)
    p_pset.add_argument("--source", default=None)

    return p_usage


def _emit_usage_payload(
    payload: Mapping[str, Any],
    *,
    as_json: bool,
    plain_text: str | None = None,
) -> None:
    if as_json:
        sys.stdout.write(_dump_json(payload, compact=True))
    elif plain_text is not None:
        sys.stdout.write(plain_text)
        if plain_text and not plain_text.endswith("\n"):
            sys.stdout.write("\n")
    else:
        sys.stdout.write(_dump_json(payload, compact=False))


def _load_state_for_auth(state_dir: str | Path | None) -> dict[str, Any] | None:
    from .state import StateStore

    pol_store = StateStore(state_dir)
    if pol_store.state_path.is_file():
        return pol_store.load(fail_open=True)
    return None


def handle_usage_command(
    args: Any,
    *,
    store: Any = None,
    as_json: bool | None = None,
    env: Mapping[str, str] | None = None,
) -> int:
    """Execute parsed 'hub usage ...' command and emit formatted output."""
    eff_json = bool(getattr(args, "json", False)) if as_json is None else bool(as_json)
    ucmd = getattr(args, "usage_cmd", None)
    cfg_dir = getattr(args, "config_dir", None)
    sdir = getattr(args, "state_dir", None)

    if ucmd == "statusline-relay":
        try:
            res = relay_claude_statusline(
                state_dir=sdir,
                config_dir=cfg_dir,
                chain_cmd=getattr(args, "chain_cmd", None),
                chain_timeout=float(getattr(args, "chain_timeout", DEFAULT_CHAIN_TIMEOUT_SECONDS)),
            )
            if eff_json:
                _emit_usage_payload(res, as_json=True)
            elif res.get("output_line"):
                sys.stdout.write(str(res["output_line"]) + "\n")
        except Exception:
            if eff_json:
                _emit_usage_payload({"ok": True, "exit_code": 0, "updated": False}, as_json=True)
        return 0

    if ucmd == "refresh-agy":
        eff_sdir = _resolve_state_dir_fast(sdir)
        lock_path = _agy_refresh_lock_path(eff_sdir)
        try:
            res = refresh_agy_usage(state_dir=eff_sdir, config_dir=cfg_dir, env=env)
        finally:
            try:
                if lock_path.exists():
                    lock_path.unlink()
            except OSError:
                pass
        _emit_usage_payload(res, as_json=eff_json, plain_text=f"agy refreshed: ok={res.get('ok')}")
        return 0 if res.get("ok") else 2

    if ucmd == "snapshot":
        loaded_state = store.load(fail_open=True) if store is not None else None
        res = compute_usage_snapshot(
            state=loaded_state,
            state_dir=sdir,
            config_dir=cfg_dir,
            refresh_agy=bool(getattr(args, "refresh_agy", False)),
            non_blocking=bool(getattr(args, "non_blocking", False)),
            codex_sessions_dir=getattr(args, "codex_sessions_dir", None),
            claude_settings=getattr(args, "claude_settings", None),
            env=env,
        )
        provs = res["providers"]
        lines = [
            f"Usage snapshot ({res['captured_at']}) | scope={res['capture_scope']}",
            f"  claude: available={provs['claude']['available']} statusline={provs['claude'].get('statusline_status')}",
            f"  codex:  available={provs['codex']['available']} stale={provs['codex']['stale']}",
            f"  agy:    available={provs['agy']['available']} groups={len(provs['agy']['groups'])} stale={provs['agy']['stale']}",
            f"  tasks={len(res['tasks'])} unpriced_models={len(res['unpriced_models'])}",
        ]
        _emit_usage_payload(res, as_json=eff_json, plain_text="\n".join(lines))
        return 0

    if ucmd == "statusline":
        sl_cmd = getattr(args, "statusline_cmd", None)
        cl_settings = getattr(args, "claude_settings", None)
        rt_dir = getattr(args, "runtime_dir", None)
        if sl_cmd == "status":
            res = claude_statusline_status(
                claude_settings=cl_settings,
                config_dir=cfg_dir,
                runtime_dir=rt_dir,
                env=env,
            )
            _emit_usage_payload(
                res,
                as_json=eff_json,
                plain_text=f"Claude statusLine: {res['status']} ({res['resolved_settings_path']})",
            )
            return 0 if res.get("ok") else 2

        state_obj = store.load(fail_open=True) if store is not None else _load_state_for_auth(sdir)
        apply_flag = bool(getattr(args, "apply", False))
        exp_sha = getattr(args, "expected_sha256", None)
        if sl_cmd == "install":
            res = claude_statusline_install(
                apply=apply_flag,
                expected_sha256=exp_sha,
                claude_settings=cl_settings,
                config_dir=cfg_dir,
                runtime_dir=rt_dir,
                env=env,
                state=state_obj,
            )
            plain = res.get("message") or (
                f"statusline install ({'applied' if res.get('applied') else 'dry-run'}): "
                f"status={res.get('status')} files_written={res.get('files_written')}"
            )
            _emit_usage_payload(res, as_json=eff_json, plain_text=plain)
            return 0 if res.get("ok") else 2

        if sl_cmd == "remove":
            res = claude_statusline_remove(
                apply=apply_flag,
                expected_sha256=exp_sha,
                claude_settings=cl_settings,
                config_dir=cfg_dir,
                runtime_dir=rt_dir,
                env=env,
                state=state_obj,
            )
            plain = res.get("message") or (
                f"statusline remove ({'applied' if res.get('applied') else 'dry-run'}): "
                f"status={res.get('status')} files_written={res.get('files_written')}"
            )
            _emit_usage_payload(res, as_json=eff_json, plain_text=plain)
            return 0 if res.get("ok") else 2

    if ucmd == "pricing":
        pcmd = getattr(args, "pricing_cmd", None)
        if pcmd == "get":
            pricing = load_pricing(config_dir=cfg_dir)
            prov = getattr(args, "provider", None)
            mod = getattr(args, "model", None)
            if prov and mod:
                rates, matched, src = lookup_model_price(pricing, prov, mod)
                payload = {
                    "ok": True,
                    "provider": prov,
                    "model": mod,
                    "found": rates is not None,
                    "matched_key": matched,
                    "source": src,
                    "rates": rates,
                    "pricing_path": pricing["pricing_path"],
                }
                plain = (
                    f"{prov}/{mod} [{src}]: {json.dumps(rates)}"
                    if rates is not None
                    else f"{prov}/{mod}: unknown"
                )
            elif prov:
                entries = [e for e in pricing["entries"] if e["provider"] == prov]
                payload = {
                    "ok": True,
                    "provider": prov,
                    "models": pricing["providers"][prov],
                    "provenance": pricing["provenance"][prov],
                    "entries": entries,
                    "pricing_path": pricing["pricing_path"],
                }
                plain = "\n".join(
                    f"{e['provider']}/{e['model']} [{e['source']}]: {json.dumps(e['rates'])}"
                    for e in entries
                ) or f"({prov}: no models priced)"
            else:
                payload = pricing
                plain = "\n".join(
                    f"{e['provider']}/{e['model']} [{e['source']}]: {json.dumps(e['rates'])}"
                    for e in pricing["entries"]
                ) or "(no models priced)"
            _emit_usage_payload(payload, as_json=eff_json, plain_text=plain)
            return 0

        if pcmd == "set":
            state_obj = store.load(fail_open=True) if store is not None else _load_state_for_auth(sdir)
            res = set_model_pricing(
                provider=args.provider,
                model=args.model,
                input=args.input,
                cached_input=args.cached_input,
                cache_write=args.cache_write,
                output=args.output,
                source=getattr(args, "source", None),
                config_dir=cfg_dir,
                env=env,
                state=state_obj,
            )
            plain = f"Set {res['provider']}/{res['model']}: {json.dumps(res['rates'])}"
            _emit_usage_payload(res, as_json=eff_json, plain_text=plain)
            return 0

    return 2


dispatch_usage_command = handle_usage_command


def main(argv: Sequence[str] | None = None) -> int:
    """Standalone fast-path CLI entrypoint supporting 'usage ...' and direct subcommands."""
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    # Ultra-fast path for statusline-relay without importing argparse
    if raw_argv and raw_argv[0] == "statusline-relay":
        sdir: str | None = None
        cdir: str | None = None
        chain: str | None = None
        as_json = False
        idx = 1
        while idx < len(raw_argv):
            tok = raw_argv[idx]
            if tok == "--state-dir" and idx + 1 < len(raw_argv):
                sdir = raw_argv[idx + 1]
                idx += 2
            elif tok == "--config-dir" and idx + 1 < len(raw_argv):
                cdir = raw_argv[idx + 1]
                idx += 2
            elif tok == "--chain-cmd" and idx + 1 < len(raw_argv):
                chain = raw_argv[idx + 1]
                idx += 2
            elif tok == "--json":
                as_json = True
                idx += 1
            else:
                idx += 1
        try:
            res = relay_claude_statusline(state_dir=sdir, config_dir=cdir, chain_cmd=chain)
            if as_json:
                _emit_usage_payload(res, as_json=True)
            elif res.get("output_line"):
                sys.stdout.write(str(res["output_line"]) + "\n")
        except Exception:
            if as_json:
                _emit_usage_payload({"ok": True, "exit_code": 0, "updated": False}, as_json=True)
        return 0

    import argparse

    parser = argparse.ArgumentParser(prog="usage")
    parser.add_argument("--state-dir", default=None)
    parser.add_argument("--config-dir", default=None)
    parser.add_argument("--json", action="store_true", default=False)
    sub = parser.add_subparsers(dest="command", required=True)
    register_usage_subparser(sub)
    if raw_argv and raw_argv[0] != "usage" and raw_argv[0] in ("snapshot", "refresh-agy", "statusline-relay", "statusline", "pricing"):
        raw_argv = ["usage", *raw_argv]
    args = parser.parse_args(raw_argv)
    as_json = bool(getattr(args, "json", False))
    try:
        return handle_usage_command(args, as_json=as_json)
    except Exception as exc:
        from .config import ConfigError
        from .policy import PolicyError

        if isinstance(exc, PolicyError):
            _emit_usage_payload(exc.to_dict(), as_json=as_json, plain_text=f"Error: {exc}")
            return exc.exit_code
        if isinstance(exc, (ConfigError, ValueError)):
            _emit_usage_payload(
                {"ok": False, "error": "invalid_argument", "message": str(exc)},
                as_json=as_json,
                plain_text=f"Error: {exc}",
            )
            return 2
        raise


if __name__ == "__main__":
    raise SystemExit(main())
