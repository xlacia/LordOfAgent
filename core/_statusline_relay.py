"""Ultra-fast stdlib-only Claude Code statusLine stdin relay.

Imported directly by `core/hub.py` and the deployed runtime `core/hub.py` shim
before `lordofagent` or `lordofagent.cli` is loaded. Keep top-level imports
strictly to `json`, `os`, `sys`, and `time`.
"""

import json
import os
import sys
import time

CLAUDE_STATUSLINE_SCHEMA_VERSION = 1
STATUSLINE_INSTALL_FILENAME = "statusline-install.json"
USAGE_SUBDIR = "usage"
RATES_SUBDIR = "rates"
CLAUDE_RATE_COALESCE_SECONDS = 60.0
CLAUDE_STATUSLINE_CACHE_FILENAME = "claude_statusline.json"
CLAUDE_SETTINGS_CACHE_FILENAME = "claude_idle_compact_cache.json"
DEFAULT_CHAIN_TIMEOUT_SECONDS = 2.0
MAX_CHAIN_OUTPUT_LINES = 8
MAX_CHAIN_OUTPUT_BYTES = 4096
DEFAULT_IDLE_COMPACT_MIN_TOKENS = 200000
FLOOR_IDLE_COMPACT_MIN_TOKENS = 100000
SETTINGS_CACHE_TTL_SECONDS = 60.0

_TEST_TRUTHY_VALUES = ("1", "true", "yes", "on")
_FALSY_ENV_VALUES = ("", "0", "false", "no", "off")
_RECOGNIZED_KEYS = (
    "rate_limits",
    "cost",
    "model",
    "session_id",
    "sessionId",
    "plan",
    "plan_type",
    "context_window",
    "prompt_cache",
)
_CLAUDE_BIN_NAMES = ("claude", "claude.exe", "claude.cmd", "claude.bat", "claude.ps1")


class LivePathBlockedError(ValueError):
    """Raised when test mode attempts to write to a live user/host directory."""

    error_code = "live_path_blocked_in_test"


def _is_finite_number(val):
    return (
        not isinstance(val, bool)
        and isinstance(val, (int, float))
        and val == val
        and val != float("inf")
        and val != float("-inf")
    )


def _finite_nonneg_float(val):
    if not _is_finite_number(val):
        return None
    num = float(val)
    if num < 0.0:
        return None
    return num


def _clamp_pct(val):
    num = _finite_nonneg_float(val)
    if num is None:
        return None
    if num > 100.0:
        return 100.0
    return num


def _days_from_civil(y, m, d):
    """Days since 1970-01-01 (Howard Hinnant algorithm, pure integer math)."""
    y -= 1 if m <= 2 else 0
    era = (y if y >= 0 else y - 399) // 400
    yoe = y - era * 400
    doy = (153 * (m + (-3 if m > 2 else 9)) + 2) // 5 + d - 1
    doe = yoe * 365 + yoe // 4 - yoe // 100 + doy
    return era * 146097 + doe - 719468


def _epoch_to_utc_iso(epoch_sec):
    """Format UTC Unix epoch seconds as YYYY-MM-DDTHH:MM:SS.mmmZ (millisecond precision)."""
    total_ms = int(epoch_sec * 1000.0)
    if epoch_sec < 0 and epoch_sec * 1000.0 != total_ms:
        total_ms -= 1
    whole_sec, ms = divmod(total_ms, 1000)
    tm = time.gmtime(whole_sec)
    return (
        f"{tm.tm_year:04d}-{tm.tm_mon:02d}-{tm.tm_mday:02d}"
        f"T{tm.tm_hour:02d}:{tm.tm_min:02d}:{tm.tm_sec:02d}.{ms:03d}Z"
    )


def _parse_iso_to_epoch(text):
    """Parse common ISO-8601 UTC/offset timestamps into Unix epoch seconds without datetime."""
    s = text.strip()
    if len(s) < 10:
        return None
    if not (s[4] == "-" and s[7] == "-"):
        return None
    try:
        year = int(s[0:4])
        month = int(s[5:7])
        day = int(s[8:10])
    except ValueError:
        return None
    if not (1 <= month <= 12 and 1 <= day <= 31):
        return None

    hour = minute = second = 0
    frac = 0.0
    tz_offset_sec = 0

    if len(s) > 10:
        if s[10] not in ("T", "t", " "):
            return None
        rest = s[11:]
        tz_pos = -1
        if rest.endswith("Z") or rest.endswith("z"):
            tz_pos = len(rest) - 1
            tz_str = "Z"
        else:
            plus_idx = rest.rfind("+")
            minus_idx = rest.rfind("-")
            tz_idx = max(plus_idx, minus_idx)
            if tz_idx > 0:
                tz_pos = tz_idx
                tz_str = rest[tz_idx:]
            else:
                tz_str = ""

        time_part = rest[:tz_pos] if tz_pos >= 0 else rest
        if "." in time_part:
            hms, frac_s = time_part.split(".", 1)
            if not frac_s or not frac_s.isdigit():
                return None
            frac = float("0." + frac_s)
        else:
            hms = time_part

        hms_parts = hms.split(":")
        if len(hms_parts) not in (2, 3):
            return None
        try:
            hour = int(hms_parts[0])
            minute = int(hms_parts[1])
            second = int(hms_parts[2]) if len(hms_parts) == 3 else 0
        except ValueError:
            return None
        if not (0 <= hour <= 23 and 0 <= minute <= 59 and 0 <= second <= 60):
            return None

        if tz_str and tz_str not in ("Z", "z"):
            sign = 1 if tz_str[0] == "+" else -1
            tz_body = tz_str[1:]
            if ":" in tz_body:
                tz_parts = tz_body.split(":", 1)
                if len(tz_parts) != 2:
                    return None
                try:
                    tzh = int(tz_parts[0])
                    tzm = int(tz_parts[1])
                except ValueError:
                    return None
            elif len(tz_body) == 4 and tz_body.isdigit():
                tzh = int(tz_body[:2])
                tzm = int(tz_body[2:])
            elif len(tz_body) == 2 and tz_body.isdigit():
                tzh = int(tz_body)
                tzm = 0
            else:
                return None
            if not (0 <= tzh <= 23 and 0 <= tzm <= 59):
                return None
            tz_offset_sec = sign * (tzh * 3600 + tzm * 60)

    days = _days_from_civil(year, month, day)
    return float(days * 86400 + hour * 3600 + minute * 60 + second - tz_offset_sec) + frac


def _parse_timestamp_epoch(value):
    """Parse ISO-8601 string, numeric epoch (s or ms), or datetime-like into UTC epoch seconds."""
    if value is None or isinstance(value, bool):
        return None
    if hasattr(value, "timestamp") and callable(value.timestamp):
        try:
            if getattr(value, "tzinfo", None) is None:
                iso_fn = getattr(value, "isoformat", None)
                if callable(iso_fn):
                    return _parse_iso_to_epoch(iso_fn() + "Z")
            ts = float(value.timestamp())
            return ts if _is_finite_number(ts) else None
        except Exception:
            return None
    if _is_finite_number(value):
        num = float(value)
        if num <= 0.0:
            return None
        if num > 1e12:
            num /= 1000.0
        return num
    if isinstance(value, str):
        clean = value.strip()
        if not clean:
            return None
        if clean[0].isdigit() and all(ch.isdigit() or ch == "." for ch in clean) and clean.count(".") <= 1:
            try:
                return _parse_timestamp_epoch(float(clean))
            except ValueError:
                return None
        return _parse_iso_to_epoch(clean)
    return None


def _resolve_now_epoch(now):
    if now is None:
        return time.time()
    parsed = _parse_timestamp_epoch(now)
    if parsed is None:
        raise ValueError(f"Invalid timestamp override: {now!r}")
    return parsed


def _normalize_resets_at(value):
    if value is None or isinstance(value, bool):
        return None, None
    ep = _parse_timestamp_epoch(value)
    if ep is not None:
        try:
            return value, _epoch_to_utc_iso(ep)
        except (OverflowError, OSError, ValueError):
            return value, None
    return value, None


def _normalize_window(raw, observed_iso):
    if not isinstance(raw, dict):
        return None
    raw_pct = raw.get("used_percentage")
    if raw_pct is None:
        raw_pct = raw.get("used_percent")
    pct = _clamp_pct(raw_pct)
    resets_raw, resets_iso = _normalize_resets_at(raw.get("resets_at"))
    if pct is None and resets_raw is None:
        return None
    return {
        "used_percent": pct,
        "resets_at": resets_raw,
        "resets_at_iso": resets_iso,
        "observed_at": observed_iso,
    }


def _window_reset_epoch(win):
    if not isinstance(win, dict):
        return None
    ep = _parse_timestamp_epoch(win.get("resets_at_iso"))
    if ep is not None:
        return ep
    return _parse_timestamp_epoch(win.get("resets_at"))


def _window_observed_epoch(win, fallback_iso=None):
    if not isinstance(win, dict):
        return None, None
    obs_raw = win.get("observed_at")
    ep = _parse_timestamp_epoch(obs_raw)
    if ep is not None:
        return ep, str(obs_raw)
    if fallback_iso:
        fb_ep = _parse_timestamp_epoch(fallback_iso)
        if fb_ep is not None:
            return fb_ep, str(fallback_iso)
    return None, None


def _merge_window(incoming_win, existing_win, *, now_epoch, existing_captured_iso):
    """Merge one rate-limit window preserving valid prior readings and monotonicity.

    Returns (merged_window_or_none, incoming_won_or_filled_bool).
    """
    existing_valid = None
    existing_obs_epoch = None
    existing_reset_epoch = None
    if isinstance(existing_win, dict) and (
        existing_win.get("used_percent") is not None or existing_win.get("resets_at") is not None
    ):
        reset_ep = _window_reset_epoch(existing_win)
        if reset_ep is None or now_epoch < reset_ep:
            obs_ep, obs_iso = _window_observed_epoch(existing_win, existing_captured_iso)
            existing_obs_epoch = obs_ep
            existing_reset_epoch = reset_ep
            existing_valid = {
                "used_percent": existing_win.get("used_percent"),
                "resets_at": existing_win.get("resets_at"),
                "resets_at_iso": existing_win.get("resets_at_iso"),
            }
            if obs_iso:
                existing_valid["observed_at"] = obs_iso

    if incoming_win is not None:
        if existing_valid is not None:
            if existing_obs_epoch is not None and existing_obs_epoch > now_epoch:
                return existing_valid, False
            inc_reset_ep = _window_reset_epoch(incoming_win)
            if inc_reset_ep is not None and existing_reset_epoch is not None:
                # Incoming is from an older window -> reject
                if inc_reset_ep < existing_reset_epoch - 120.0:
                    return existing_valid, False
                # Same active fixed-reset window -> enforce non-decreasing used_percent
                if abs(inc_reset_ep - existing_reset_epoch) <= 120.0:
                    ex_pct = existing_valid.get("used_percent")
                    inc_pct = incoming_win.get("used_percent")
                    if ex_pct is not None and (
                        inc_pct is None or inc_pct < ex_pct - 1e-9
                    ):
                        return existing_valid, False
                # inc_reset_ep > existing_reset_epoch + 120.0 -> new reset window, accept cleanly
        return incoming_win, True

    if existing_valid is not None:
        return existing_valid, False
    return None, False


def _display_width(text):
    """Approximate terminal cell width (wide CJK/fullwidth chars = 2, others = 1)."""
    w = 0
    for ch in text:
        cp = ord(ch)
        if (
            0x2E80 <= cp <= 0x9FFF
            or 0xF900 <= cp <= 0xFAFF
            or 0xFE10 <= cp <= 0xFE6F
            or 0xFF00 <= cp <= 0xFF60
            or 0x20000 <= cp <= 0x2FA1F
        ):
            w += 2
        else:
            w += 1
    return w


def _format_model_names(model_display, model_id):
    """Return (full_model, short_model) stripping redundant leading 'Claude '."""
    raw = (model_display or model_id or "").strip()
    if not raw:
        return None, None
    full = raw
    if full.lower().startswith("claude ") and len(full) > 7:
        full = full[7:].strip()
    # Short form: strip parentheticals and take compact first token/family word
    base = full.split("(", 1)[0].strip()
    toks = base.split()
    if not toks:
        return full, full
    first = toks[0]
    if "-" in first and first.lower().startswith("claude-"):
        parts = [p for p in first.split("-") if p and p.lower() != "claude"]
        short = parts[0].capitalize() if parts else first[:8]
    else:
        short = first
    return full, short


def _format_local_reset_clock(win, now_epoch):
    ep = _window_reset_epoch(win)
    if ep is None:
        return ""
    try:
        lt = time.localtime(ep)
    except (OverflowError, OSError, ValueError):
        return ""
    hhmm = f"{lt.tm_hour:02d}:{lt.tm_min:02d}"
    if (ep - now_epoch) >= 24.0 * 3600.0:
        return f" ↻ {lt.tm_mon}.{lt.tm_mday} {hhmm}"
    return f" ↻ {hhmm}"


def _weekly_countdown(win, now_epoch):
    """Use the API's reset instant, including when reusing a cached window."""
    reset = _window_reset_epoch(win)
    if reset is None or reset <= now_epoch:
        return ""
    seconds = reset - now_epoch
    if seconds < 60:
        return "剩<1m"
    minutes = int(seconds // 60)
    days, rest = divmod(minutes, 1440)
    hours, minutes = divmod(rest, 60)
    if days:
        return f"剩{days}d{hours:02d}h{minutes:02d}m"
    if hours:
        return f"剩{hours}h{minutes:02d}m"
    return f"剩{minutes}m"


def _format_context_segment(parsed):
    ctx = parsed.get("context_window")
    if not isinstance(ctx, dict):
        return None, None
    raw_pct = ctx.get("used_percentage")
    pct = _clamp_pct(raw_pct)
    # After compaction or before first response, used_percentage can be null -> treat as unknown (`ctx —`).
    seg = f"ctx {pct:.0f}%" if pct is not None else "ctx —"

    # Extract token count for idle compaction threshold eligibility.
    tok_count = _finite_nonneg_float(ctx.get("total_input_tokens"))
    if tok_count is None:
        cur_u = ctx.get("current_usage")
        if isinstance(cur_u, dict):
            s = 0.0
            any_tok = False
            for k in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"):
                v = _finite_nonneg_float(cur_u.get(k))
                if v is not None:
                    s += v
                    any_tok = True
            if any_tok:
                tok_count = s
    return seg, tok_count


def _parse_min_tokens_value(raw):
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)) and _is_finite_number(raw):
        val = int(raw)
    elif isinstance(raw, str):
        s = raw.strip()
        if not s or not s.isdigit():
            return None
        val = int(s)
    else:
        return None
    return max(FLOOR_IDLE_COMPACT_MIN_TOKENS, val)


def _env_is_truthy(val):
    if val is None:
        return False
    return str(val).strip().lower() not in _FALSY_ENV_VALUES


def _resolve_claude_home_and_config_dir(cfg_dir):
    """Resolve reporting Claude home & .claude config dir: reporting process env FIRST (R9), then profile.json, then default."""
    cl_cfg_dir = os.environ.get("CLAUDE_CONFIG_DIR", "").strip()
    if cl_cfg_dir:
        c_abs = os.path.abspath(os.path.expanduser(cl_cfg_dir))
        h_abs = os.path.dirname(c_abs) if os.path.basename(c_abs).lower() == ".claude" else c_abs
        return h_abs, c_abs

    cl_home = os.environ.get("CLAUDE_HOME", "").strip()
    if cl_home:
        h_abs = os.path.abspath(os.path.expanduser(cl_home))
        return h_abs, os.path.join(h_abs, ".claude")

    prof_path = os.path.join(cfg_dir, "profile.json")
    prof_rec = _read_json_dict(prof_path)
    prof_cl = None
    if isinstance(prof_rec, dict):
        p_map = prof_rec.get("paths")
        if isinstance(p_map, dict) and isinstance(p_map.get("claudeHome"), str):
            prof_cl = p_map["claudeHome"].strip() or None
    if prof_cl:
        p_abs = os.path.abspath(os.path.expanduser(prof_cl))
        if os.path.basename(p_abs).lower() == ".claude":
            return os.path.dirname(p_abs), p_abs
        return p_abs, os.path.join(p_abs, ".claude")

    u_home = os.path.abspath(os.path.expanduser("~"))
    return u_home, os.path.join(u_home, ".claude")


def _read_capture_scope(cfg_dir):
    """Read profile.capture.scope ('managed' | 'all'), defaulting to 'managed' (R10)."""
    prof_rec = _read_json_dict(os.path.join(cfg_dir, "profile.json"))
    if isinstance(prof_rec, dict):
        cap = prof_rec.get("capture")
        if isinstance(cap, dict):
            sc = str(cap.get("scope") or "").strip().lower()
            if sc in ("managed", "all"):
                return sc
    return "managed"


def _is_claude_session_managed(state_dir_path, session_id):
    """Return True if reporting Claude process is managed by LoA (env marker or registered in state.json) (R10)."""
    for env_k in ("CLI_HUB_TERM_ID", "LORDOFAGENT_TERM_ID", "LORDOFAGENT_TASK_ID"):
        if os.environ.get(env_k, "").strip():
            return True
    if not session_id:
        return False
    st_obj = _read_json_dict(os.path.join(state_dir_path, "state.json"))
    if not isinstance(st_obj, dict):
        return False
    sessions = st_obj.get("sessions")
    if isinstance(sessions, dict):
        if f"claude:{session_id}" in sessions:
            return True
        for srec in sessions.values():
            if isinstance(srec, dict) and str(srec.get("session_id") or "").strip() == session_id:
                return True
    return False


def _claude_home_cache_key(claude_home):
    import hashlib

    raw = os.path.abspath(os.path.expanduser(str(claude_home)))
    if os.name == "nt":
        raw = raw.lower()
    norm = raw.rstrip("\\/")
    h16 = hashlib.sha256(f"claude|{norm}".encode("utf-8")).hexdigest()[:16]
    return h16, f"claude:{h16}"


def _candidate_claude_settings_paths(cfg_dir, project_dir):
    paths = []
    seen = set()

    def _add(p):
        norm = os.path.normcase(os.path.abspath(p))
        if norm not in seen:
            seen.add(norm)
            paths.append(p)

    _, base_u = _resolve_claude_home_and_config_dir(cfg_dir)

    _add(os.path.join(base_u, "settings.json"))
    _add(os.path.join(base_u, "settings.local.json"))

    if project_dir:
        proj_base = os.path.join(os.path.expanduser(project_dir), ".claude")
        _add(os.path.join(proj_base, "settings.json"))
        _add(os.path.join(proj_base, "settings.local.json"))

    return paths


def _load_idle_compaction_settings(state_dir_path, cfg_dir, project_dir, now_epoch):
    """Load merged Claude idleCompaction settings, cached by file mtime for 60s."""
    cand_paths = _candidate_claude_settings_paths(cfg_dir, project_dir)
    mtime_sig = {}
    for p in cand_paths:
        try:
            st = os.stat(p)
            mtime_sig[p] = int(st.st_mtime_ns)
        except OSError:
            mtime_sig[p] = None

    cache_path = os.path.join(state_dir_path, USAGE_SUBDIR, CLAUDE_SETTINGS_CACHE_FILENAME)
    cached = _read_json_dict(cache_path)
    if (
        isinstance(cached, dict)
        and isinstance(cached.get("files"), dict)
        and cached["files"] == mtime_sig
        and _is_finite_number(cached.get("checked_at"))
        and 0.0 <= (now_epoch - float(cached["checked_at"])) < SETTINGS_CACHE_TTL_SECONDS
    ):
        idle_enabled = bool(cached.get("idle_compaction_enabled", True))
        auto_enabled = bool(cached.get("auto_compact_enabled", True))
        settings_disable_auto = bool(cached.get("settings_disable_auto_compact", False))
        settings_min_tokens = cached.get("settings_min_tokens")
    else:
        idle_enabled = True
        auto_enabled = True
        settings_disable_auto = False
        settings_min_tokens = None

        for p in cand_paths:
            if mtime_sig.get(str(p)) is None:
                continue
            obj = _read_json_dict(p)
            if not isinstance(obj, dict):
                continue
            if "idleCompaction" in obj:
                ic = obj["idleCompaction"]
                if isinstance(ic, bool):
                    idle_enabled = ic
                elif isinstance(ic, dict):
                    if isinstance(ic.get("enabled"), bool):
                        idle_enabled = ic["enabled"]
                    mt = _parse_min_tokens_value(ic.get("minTokens") or ic.get("threshold"))
                    if mt is not None:
                        settings_min_tokens = mt
            if "autoCompactEnabled" in obj and isinstance(obj["autoCompactEnabled"], bool):
                auto_enabled = obj["autoCompactEnabled"]
            for tk in ("idleCompactionThreshold", "idleCompactionMinTokens"):
                if tk in obj:
                    mt = _parse_min_tokens_value(obj[tk])
                    if mt is not None:
                        settings_min_tokens = mt
            env_map = obj.get("env")
            if isinstance(env_map, dict):
                if "DISABLE_AUTO_COMPACT" in env_map:
                    settings_disable_auto = _env_is_truthy(env_map["DISABLE_AUTO_COMPACT"])
                if "CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS" in env_map:
                    mt = _parse_min_tokens_value(env_map["CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS"])
                    if mt is not None:
                        settings_min_tokens = mt

        cache_rec = {
            "checked_at": now_epoch,
            "files": mtime_sig,
            "idle_compaction_enabled": idle_enabled,
            "auto_compact_enabled": auto_enabled,
            "settings_disable_auto_compact": settings_disable_auto,
            "settings_min_tokens": settings_min_tokens,
        }
        try:
            _atomic_write_json(cache_path, cache_rec)
        except LivePathBlockedError:
            raise
        except OSError:
            pass

    # Process environment overrides file settings immediately without busting mtime cache.
    disable_auto = settings_disable_auto
    if "DISABLE_AUTO_COMPACT" in os.environ:
        disable_auto = _env_is_truthy(os.environ.get("DISABLE_AUTO_COMPACT"))

    min_tokens = DEFAULT_IDLE_COMPACT_MIN_TOKENS
    if isinstance(settings_min_tokens, int):
        min_tokens = max(FLOOR_IDLE_COMPACT_MIN_TOKENS, settings_min_tokens)
    env_min = _parse_min_tokens_value(os.environ.get("CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS"))
    if env_min is not None:
        min_tokens = env_min

    return {
        "idle_compaction_enabled": idle_enabled,
        "auto_compact_enabled": auto_enabled,
        "disable_auto_compact": disable_auto,
        "min_tokens": min_tokens,
    }


def _format_prompt_cache_segment(parsed, *, state_dir_path, cfg_dir, now_epoch, ctx_tokens):
    pc = parsed.get("prompt_cache")
    if not isinstance(pc, dict):
        return None
    if pc.get("caching_observed") is False:
        return None
    exp_epoch = _parse_timestamp_epoch(pc.get("expires_at"))
    rem_sec = (exp_epoch - now_epoch) if exp_epoch is not None else None
    if pc.get("warm") is True and rem_sec is not None and rem_sec > 0.0:
        rem_min = max(1, int((rem_sec + 30.0) // 60.0))
        ttl = str(pc.get("ttl") or "").strip().lower()
        if ttl != "1h":
            return f"缓存 {rem_min}m"

        ws = parsed.get("workspace")
        project_dir = None
        if isinstance(ws, dict):
            cd = ws.get("project_dir") or ws.get("current_dir")
            if isinstance(cd, str) and cd.strip():
                project_dir = cd.strip()
        if not project_dir and isinstance(parsed.get("cwd"), str) and parsed["cwd"].strip():
            project_dir = parsed["cwd"].strip()

        settings = _load_idle_compaction_settings(state_dir_path, cfg_dir, project_dir, now_epoch)
        eligible = (
            settings["idle_compaction_enabled"]
            and settings["auto_compact_enabled"]
            and not settings["disable_auto_compact"]
            and ctx_tokens is not None
            and ctx_tokens >= float(settings["min_tokens"])
        )
        return f"压缩 {rem_min}m" if eligible else f"缓存 {rem_min}m"

    if pc.get("caching_observed") is True:
        return "缓存 冷"
    return None


def _resolve_columns_budget(columns=None):
    raw = columns
    if raw is None:
        raw = os.environ.get("COLUMNS", "").strip()
    if raw is None or raw == "":
        return None
    try:
        cols = int(raw)
    except (TypeError, ValueError):
        return None
    if cols <= 0:
        return None
    return max(16, cols - 4)


def _format_statusline_line(
    *,
    model_display,
    model_id,
    ctx_seg,
    five_hour,
    seven_day,
    cost_dict,
    cache_seg,
    now_epoch,
    columns=None,
):
    """Format the status line with progressive narrow-terminal degradation (COLUMNS - 4).

    Prefer the weekly countdown over absolute clocks. Always retain percentages.
    """
    model_full, model_short = _format_model_names(model_display, model_id)

    five_pct = None
    five_clock = ""
    if isinstance(five_hour, dict) and five_hour.get("used_percent") is not None:
        five_pct = f"5h {float(five_hour['used_percent']):.0f}%"
        five_clock = _format_local_reset_clock(five_hour, now_epoch)

    seven_pct = None
    seven_full = seven_compact = None
    if isinstance(seven_day, dict):
        remaining = _weekly_countdown(seven_day, now_epoch)
        if seven_day.get("used_percent") is not None:
            seven_pct = f"7d {float(seven_day['used_percent']):.0f}%"
        elif remaining:
            seven_pct = "7d --"
        seven_full = seven_compact = seven_pct
        if remaining:
            clock = _format_local_reset_clock(seven_day, now_epoch)
            seven_full = f"{seven_pct}{clock} ({remaining})"
            seven_compact = f"{seven_pct} {remaining}"

    cost_seg = None
    if isinstance(cost_dict, dict) and cost_dict.get("total_cost_usd") is not None:
        cost_seg = f"est ${float(cost_dict['total_cost_usd']):.2f}"

    def _join(parts):
        return " · ".join(p for p in parts if p)

    five_full = (five_pct + five_clock) if five_pct else None

    candidates = [
        _join([model_full, ctx_seg, five_full, seven_full, cost_seg, cache_seg]),
        _join([model_full, ctx_seg, five_full, seven_full, cache_seg]),
        _join([model_full, ctx_seg, five_full, seven_compact, cache_seg]),
        _join([model_short, ctx_seg, five_full, seven_compact, cache_seg]),
        _join([model_short, ctx_seg, five_pct, seven_compact, cache_seg]),
        _join([ctx_seg, five_pct, seven_compact, cache_seg]),
        _join([ctx_seg, five_pct, seven_compact]),
        _join([model_short, ctx_seg, five_pct, seven_pct, cache_seg]),
        _join([ctx_seg, five_pct, seven_pct, cache_seg]),
        _join([ctx_seg, five_pct, seven_pct]),
    ]

    budget = _resolve_columns_budget(columns)
    if budget is None:
        return candidates[0]
    for cand in candidates:
        if cand and _display_width(cand) <= budget:
            return cand
    return candidates[-1] or candidates[0]


def _is_test_mode_active():
    for key in ("LORDOFAGENT_TEST_MODE", "LOA_TEST_HARNESS"):
        if os.environ.get(key, "").strip().lower() in _TEST_TRUTHY_VALUES:
            return True
    if os.environ.get("PYTEST_CURRENT_TEST", "").strip():
        return True
    return "unittest" in sys.modules


def _norm_guard_path(raw_path, resolve_real):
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


def _is_same_or_inside_norm(child, parent):
    c = child.rstrip("\\/")
    p = parent.rstrip("\\/")
    if not p:
        return False
    return c == p or c.startswith(p + os.sep)


def _assert_not_live_write_target(target_path):
    if not _is_test_mode_active():
        return
    tgt_lex = _norm_guard_path(target_path, False)
    tgt_real = _norm_guard_path(target_path, True)
    for cand in (tgt_lex, tgt_real):
        parts = [p.lower() for p in cand.replace("/", "\\").split("\\") if p]
        if ".claude-native-home" in parts:
            raise LivePathBlockedError(
                f"Refusing write to protected native home path in test mode: {target_path}"
            )

    prof = os.path.expanduser("~")
    if os.name == "nt":
        lad_env = os.environ.get("LOCALAPPDATA", "").strip()
        lad = lad_env if lad_env else os.path.join(prof, "AppData", "Local")
    elif sys.platform == "darwin":
        lad = os.path.join(prof, "Library", "Application Support")
    else:
        lad = os.path.join(prof, ".local", "share")

    roots = (
        os.path.join(lad, "LordOfAgent", "runtime"),
        os.path.join(lad, "LordOfAgent", "state"),
        os.path.join(lad, "LordOfAgent", "config"),
        os.path.join(prof, ".claude"),
        os.path.join(prof, ".codex"),
        os.path.join(prof, ".gemini"),
        os.path.join(prof, ".agents", "skills"),
    )
    for root in roots:
        root_lex = _norm_guard_path(root, False)
        root_real = _norm_guard_path(root, True)
        if (
            _is_same_or_inside_norm(tgt_lex, root_lex)
            or _is_same_or_inside_norm(tgt_lex, root_real)
            or _is_same_or_inside_norm(tgt_real, root_lex)
            or _is_same_or_inside_norm(tgt_real, root_real)
        ):
            raise LivePathBlockedError(
                f"Refusing write to live path {root} while test mode is active (target={target_path})."
            )


def _resolve_state_dir(explicit=None):
    if explicit is not None:
        s = os.fspath(explicit).strip()
        if s:
            return os.path.realpath(os.path.expanduser(s))
    env_dir = os.environ.get("LORDOFAGENT_STATE_DIR", "").strip()
    if env_dir:
        return os.path.realpath(os.path.expanduser(env_dir))
    prof = os.path.expanduser("~")
    if os.name == "nt":
        lad = os.environ.get("LOCALAPPDATA", "").strip()
        if lad:
            return os.path.join(lad, "LordOfAgent", "state")
        return os.path.join(prof, "AppData", "Local", "LordOfAgent", "state")
    if sys.platform == "darwin":
        return os.path.join(prof, "Library", "Application Support", "LordOfAgent", "state")
    return os.path.join(prof, ".local", "share", "LordOfAgent", "state")


def _resolve_config_dir(explicit=None):
    """Resolve user config directory identically to config.resolve_config_dir_with_source."""
    if explicit is not None:
        s = os.fspath(explicit).strip()
        if s:
            return os.path.realpath(os.path.expanduser(s))
    env_dir = os.environ.get("LORDOFAGENT_CONFIG_DIR", "").strip()
    if env_dir:
        return os.path.realpath(os.path.expanduser(env_dir))
    prof = os.path.expanduser("~")
    if os.name == "nt":
        lad = os.environ.get("LOCALAPPDATA", "").strip()
        if lad:
            return os.path.join(lad, "LordOfAgent", "config")
        return os.path.join(prof, "AppData", "Local", "LordOfAgent", "config")
    if sys.platform == "darwin":
        return os.path.join(prof, "Library", "Application Support", "LordOfAgent", "config")
    xdg = os.environ.get("XDG_CONFIG_HOME", "").strip()
    if xdg:
        return os.path.join(xdg, "LordOfAgent")
    return os.path.join(prof, ".config", "LordOfAgent")


def _read_json_dict(path):
    try:
        with open(path, "rb") as fh:
            raw = fh.read()
    except OSError:
        return None
    if not raw:
        return None
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        return None
    if not text.strip():
        return None
    try:
        obj = json.loads(text)
    except ValueError:
        return None
    return obj if isinstance(obj, dict) else None


def _atomic_write_json(path, data, retries=12):
    path_str = os.fspath(path)
    _assert_not_live_write_target(path_str)
    payload = (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    parent = os.path.dirname(path_str)
    if parent:
        os.makedirs(parent, exist_ok=True)
    nonce = f"{os.getpid()}.{time.time_ns() & 0xFFFFFFFF:08x}"
    tmp_path = os.path.join(parent, f".{os.path.basename(path_str)}.{nonce}.tmp")
    try:
        with open(tmp_path, "wb") as fh:
            fh.write(payload)
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except OSError:
                pass
        attempts = max(1, int(retries))
        for attempt in range(attempts):
            try:
                os.replace(tmp_path, path_str)
                return
            except OSError as exc:
                retryable = isinstance(exc, PermissionError) or getattr(exc, "winerror", None) in (5, 32)
                if not retryable or attempt == attempts - 1:
                    raise
                time.sleep(min(0.05, 0.005 * (2 ** min(attempt, 4))))
    finally:
        try:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
        except OSError:
            pass


def _sanitize_rate_session_id(session_id):
    if not isinstance(session_id, str):
        return None
    s = session_id.strip()
    if not s:
        return None
    out = []
    for ch in s[:96]:
        if ("a" <= ch <= "z") or ("A" <= ch <= "Z") or ("0" <= ch <= "9") or ch in ("_", "-", "."):
            out.append(ch)
        else:
            out.append("_")
    cleaned = "".join(out).strip(".")
    return cleaned or None


def _read_last_rate_sample(rate_path):
    """Read only the last <=256 bytes of a per-session append-only rate log."""
    try:
        st = os.stat(rate_path)
    except OSError:
        return None
    size = st.st_size
    if size <= 0:
        return None
    try:
        with open(rate_path, "rb") as fh:
            if size > 256:
                fh.seek(size - 256)
            tail = fh.read(256)
    except OSError:
        return None
    lines = tail.splitlines()
    for raw_line in reversed(lines):
        raw_line = raw_line.strip()
        if not raw_line:
            continue
        try:
            obj = json.loads(raw_line.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            continue
        if isinstance(obj, dict):
            ts_val = _finite_nonneg_float(obj.get("ts"))
            c_val = _finite_nonneg_float(obj.get("c"))
            if ts_val is not None and c_val is not None:
                return (ts_val, c_val)
    return None


def _append_claude_rate_sample(
    state_dir_path,
    cl_h16,
    session_id,
    now_epoch,
    total_cost_usd,
    model_id=None,
):
    """Append one compact (ts, total_cost_usd) sample per session, coalesced >= 60 s.

    Append-only, non-fatal, zero full-file rewrites, zero extra imports.
    Returns (written: bool, rate_path: str | None).
    """
    safe_sid = _sanitize_rate_session_id(session_id)
    if not safe_sid or total_cost_usd is None or now_epoch is None:
        return (False, None)
    rate_dir = os.path.join(state_dir_path, USAGE_SUBDIR, RATES_SUBDIR, "claude", cl_h16)
    rate_path = os.path.join(rate_dir, f"{safe_sid}.jsonl")
    last = _read_last_rate_sample(rate_path)
    if last is not None:
        last_ts, last_c = last
        if now_epoch < last_ts:
            return (False, rate_path)
        # Coalesce within 60s unless cumulative cost decreased (reset/new baseline)
        if (now_epoch - last_ts) < CLAUDE_RATE_COALESCE_SECONDS and total_cost_usd >= (last_c - 1e-9):
            return (False, rate_path)

    _assert_not_live_write_target(rate_path)
    rec = {"ts": round(float(now_epoch), 3), "c": round(float(total_cost_usd), 6)}
    if isinstance(model_id, str) and model_id.strip():
        rec["m"] = model_id.strip()
    line_bytes = (json.dumps(rec, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    try:
        try:
            with open(rate_path, "ab") as fh:
                fh.write(line_bytes)
        except FileNotFoundError:
            os.makedirs(rate_dir, exist_ok=True)
            with open(rate_path, "ab") as fh:
                fh.write(line_bytes)
        return (True, rate_path)
    except LivePathBlockedError:
        raise
    except OSError:
        return (False, rate_path)


def _extract_first_cmd_token(cmd):
    if isinstance(cmd, str):
        s = cmd.lstrip()
        if not s:
            return ""
        if s[0] in ('"', "'"):
            q = s[0]
            end = s.find(q, 1)
            return s[1:end] if end > 0 else s[1:]
        parts = s.split()
        if parts and parts[0] == "&" and len(parts) > 1:
            return parts[1].strip("\"'")
        return parts[0] if parts else ""
    for item in cmd:
        st = str(item).strip()
        if st:
            return st
    return ""


def _is_claude_cli_command(cmd):
    first = _extract_first_cmd_token(cmd).strip().strip('"').strip("'").lower()
    if not first:
        return False
    base = first.replace("\\", "/").rsplit("/", 1)[-1]
    return base in _CLAUDE_BIN_NAMES or ".claude-native-home" in first


def _bound_chain_stdout(raw_out):
    text = raw_out.decode("utf-8", errors="replace") if isinstance(raw_out, (bytes, bytearray)) else str(raw_out or "")
    text = text.replace("\r\n", "\n").replace("\r", "\n").rstrip("\n")
    if not text.strip():
        return None
    lines = text.split("\n")
    if len(lines) > MAX_CHAIN_OUTPUT_LINES:
        lines = lines[:MAX_CHAIN_OUTPUT_LINES]
    bounded = "\n".join(lines)
    raw_b = bounded.encode("utf-8")
    if len(raw_b) > MAX_CHAIN_OUTPUT_BYTES:
        bounded = raw_b[:MAX_CHAIN_OUTPUT_BYTES].decode("utf-8", errors="ignore").rstrip("\n")
    if not bounded.strip():
        return None
    return bounded


def _run_chain_command_fail_open(chain_cmd, stdin_raw, *, timeout, runner=None):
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
            return _bound_chain_stdout(out)

        import subprocess

        use_shell = isinstance(chain_cmd, str)
        kwargs = {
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
        return _bound_chain_stdout(proc.stdout)
    except Exception:
        return None


def relay_claude_statusline(
    stdin_bytes=None,
    *,
    state_dir=None,
    config_dir=None,
    chain_cmd=None,
    chain_timeout=DEFAULT_CHAIN_TIMEOUT_SECONDS,
    now=None,
    runner=None,
    columns=None,
):
    """Fail-open fast relay for Claude Code statusLine JSON stdin."""
    if stdin_bytes is None:
        raw_bytes = sys.stdin.buffer.read()
    elif isinstance(stdin_bytes, str):
        raw_bytes = stdin_bytes.encode("utf-8")
    else:
        raw_bytes = bytes(stdin_bytes)

    cfg_dir = _resolve_config_dir(config_dir)
    # F4: Always resolve config_dir (explicit -> LORDOFAGENT_CONFIG_DIR -> OS default)
    # when chain_cmd is omitted so installed commands without --config-dir still honor chain_command.
    eff_chain = chain_cmd
    if eff_chain is None:
        inst_rec = _read_json_dict(os.path.join(cfg_dir, STATUSLINE_INSTALL_FILENAME))
        if isinstance(inst_rec, dict) and isinstance(inst_rec.get("chain_command"), str):
            eff_chain = inst_rec["chain_command"].strip() or None

    now_epoch = _resolve_now_epoch(now)
    now_iso = _epoch_to_utc_iso(now_epoch)

    parsed = None
    parse_error = None
    raw_text = raw_bytes.decode("utf-8-sig", errors="replace").strip()
    if not raw_text:
        parse_error = "empty_stdin"
    else:
        try:
            parsed = json.loads(raw_text)
        except ValueError:
            parse_error = "malformed_json"
        else:
            if not isinstance(parsed, dict):
                parse_error = "non_object_json"
                parsed = None

    snapshot = None
    updated = False
    merged_five = None
    merged_seven = None
    call_cost_dict = None
    model_id = None
    model_display = None
    ctx_seg = None
    cache_seg = None
    cache_path = None
    rate_sample_written = False
    rate_sample_path = None
    rate_sample_skipped_reason = None

    if isinstance(parsed, dict):
        rate_limits = parsed.get("rate_limits")
        rl_map = rate_limits if isinstance(rate_limits, dict) else {}
        incoming_five = _normalize_window(rl_map.get("five_hour"), now_iso)
        incoming_seven = _normalize_window(rl_map.get("seven_day"), now_iso)

        cost_raw = parsed.get("cost")
        total_cost = None
        if isinstance(cost_raw, dict):
            total_cost = _finite_nonneg_float(cost_raw.get("total_cost_usd"))
        call_cost_dict = {"total_cost_usd": total_cost} if total_cost is not None else None

        model_raw = parsed.get("model")
        if isinstance(model_raw, dict):
            mid = model_raw.get("id")
            mdn = model_raw.get("display_name")
            model_id = str(mid).strip() if isinstance(mid, str) and mid.strip() else None
            model_display = str(mdn).strip() if isinstance(mdn, str) and mdn.strip() else model_id
        elif isinstance(model_raw, str) and model_raw.strip():
            model_id = model_raw.strip()
            model_display = model_id

        sid_raw = parsed.get("session_id") if parsed.get("session_id") is not None else parsed.get("sessionId")
        session_id = str(sid_raw).strip() if isinstance(sid_raw, str) and sid_raw.strip() else None

        plan_raw = parsed.get("plan") or parsed.get("plan_type") or parsed.get("subscription_type")
        plan = str(plan_raw).strip() if isinstance(plan_raw, str) and plan_raw.strip() else None

        ctx_seg, ctx_tokens = _format_context_segment(parsed)

        has_recognized = any(k in parsed for k in _RECOGNIZED_KEYS)
        if has_recognized:
            state_dir_path = _resolve_state_dir(state_dir)
            cl_home_str, _ = _resolve_claude_home_and_config_dir(cfg_dir)
            cl_h16, cl_home_key = _claude_home_cache_key(cl_home_str)
            cache_path = os.path.join(
                state_dir_path,
                USAGE_SUBDIR,
                f"claude_statusline_{cl_h16}.json",
            )
            existing = _read_json_dict(cache_path)
            existing_cap_iso = existing.get("captured_at") if isinstance(existing, dict) else None
            existing_cap_epoch = _parse_timestamp_epoch(existing_cap_iso)

            merged_five, five_updated = _merge_window(
                incoming_five,
                existing.get("five_hour") if isinstance(existing, dict) else None,
                now_epoch=now_epoch,
                existing_captured_iso=existing_cap_iso,
            )
            merged_seven, seven_updated = _merge_window(
                incoming_seven,
                existing.get("seven_day") if isinstance(existing, dict) else None,
                now_epoch=now_epoch,
                existing_captured_iso=existing_cap_iso,
            )

            win_obs_candidates = []
            for win in (merged_five, merged_seven):
                ep, iso = _window_observed_epoch(win, existing_cap_iso)
                if ep is not None and iso is not None:
                    win_obs_candidates.append((ep, iso))
            if win_obs_candidates:
                win_obs_candidates.sort(key=lambda item: item[0])
                eff_captured_iso = win_obs_candidates[-1][1]
            else:
                eff_captured_iso = now_iso

            existing_max_epoch = existing_cap_epoch
            if isinstance(existing, dict):
                for wk in ("five_hour", "seven_day"):
                    w_ep, _ = _window_observed_epoch(existing.get(wk), existing_cap_iso)
                    if w_ep is not None and (existing_max_epoch is None or w_ep > existing_max_epoch):
                        existing_max_epoch = w_ep

            is_older_write = existing_max_epoch is not None and now_epoch < existing_max_epoch
            existing_had_expired_window = False
            if isinstance(existing, dict):
                for wk, merged_w in (("five_hour", merged_five), ("seven_day", merged_seven)):
                    if isinstance(existing.get(wk), dict) and merged_w is None:
                        existing_had_expired_window = True

            snapshot = {
                "schemaVersion": CLAUDE_STATUSLINE_SCHEMA_VERSION,
                "cli": "claude",
                "cli_home": cl_home_str,
                "home_key": cl_home_key,
                "captured_at": eff_captured_iso,
                "session_id": session_id,
                "model": model_id,
                "model_display": model_display,
                "plan": plan,
                "five_hour": merged_five,
                "seven_day": merged_seven,
                "cost": call_cost_dict,
            }

            if is_older_write and not (five_updated or seven_updated):
                updated = False
            else:
                disk_snapshot = snapshot
                if is_older_write and isinstance(existing, dict):
                    disk_snapshot = dict(snapshot)
                    disk_snapshot["session_id"] = existing.get("session_id")
                    disk_snapshot["model"] = existing.get("model")
                    disk_snapshot["model_display"] = existing.get("model_display")
                    disk_snapshot["plan"] = existing.get("plan")
                    disk_snapshot["cost"] = existing.get("cost")

                should_write = (
                    not is_older_write
                    or five_updated
                    or seven_updated
                    or existing_had_expired_window
                )
                if should_write:
                    try:
                        _atomic_write_json(cache_path, disk_snapshot)
                        updated = True
                    except LivePathBlockedError:
                        raise
                    except OSError:
                        updated = False

            if session_id and total_cost is not None:
                cap_scope = _read_capture_scope(cfg_dir)
                if cap_scope == "managed" and not _is_claude_session_managed(state_dir_path, session_id):
                    rate_sample_written = False
                    rate_sample_path = None
                    rate_sample_skipped_reason = "unmanaged_session_in_managed_scope"
                else:
                    rate_sample_written, rate_sample_path = _append_claude_rate_sample(
                        state_dir_path=state_dir_path,
                        cl_h16=cl_h16,
                        session_id=session_id,
                        now_epoch=now_epoch,
                        total_cost_usd=total_cost,
                        model_id=model_id,
                    )

            cache_seg = _format_prompt_cache_segment(
                parsed,
                state_dir_path=state_dir_path,
                cfg_dir=cfg_dir,
                now_epoch=now_epoch,
                ctx_tokens=ctx_tokens,
            )

    summary_line = (
        _format_statusline_line(
            model_display=model_display,
            model_id=model_id,
            ctx_seg=ctx_seg,
            five_hour=merged_five,
            seven_day=merged_seven,
            cost_dict=call_cost_dict,
            cache_seg=cache_seg,
            now_epoch=now_epoch,
            columns=columns,
        )
        if snapshot is not None
        else ""
    )
    chained_used = False
    if eff_chain:
        chained_out = _run_chain_command_fail_open(
            eff_chain,
            raw_bytes,
            timeout=chain_timeout,
            runner=runner,
        )
        if chained_out:
            summary_line = chained_out
            chained_used = True

    return {
        "ok": True,
        "exit_code": 0,
        "updated": updated,
        "error": parse_error,
        "chained": chained_used,
        "output_line": summary_line,
        "snapshot": snapshot,
        "cache_path": cache_path,
        "rate_sample_written": rate_sample_written,
        "rate_sample_path": rate_sample_path,
        "rate_sample_skipped_reason": rate_sample_skipped_reason,
    }


def is_statusline_relay_argv(argv):
    """Return True if argv targets `usage statusline-relay` (or direct `statusline-relay`)."""
    i = 0
    n = len(argv)
    pos = []
    while i < n:
        tok = argv[i]
        if tok in ("--state-dir", "--config-dir", "--chain-cmd", "--chain-timeout"):
            i += 2
            continue
        if tok == "--json":
            i += 1
            continue
        if (
            tok.startswith("--state-dir=")
            or tok.startswith("--config-dir=")
            or tok.startswith("--chain-cmd=")
            or tok.startswith("--chain-timeout=")
        ):
            i += 1
            continue
        if tok.startswith("-"):
            return False
        pos.append(tok)
        i += 1
        if len(pos) >= 2:
            break
    return pos == ["usage", "statusline-relay"] or pos == ["statusline-relay"]


def main(argv=None):
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    sdir = None
    cdir = None
    chain = None
    chain_timeout = DEFAULT_CHAIN_TIMEOUT_SECONDS
    as_json = False

    i = 0
    n = len(raw_argv)
    while i < n:
        tok = raw_argv[i]
        if tok == "--state-dir" and i + 1 < n:
            sdir = raw_argv[i + 1]
            i += 2
        elif tok.startswith("--state-dir="):
            sdir = tok.split("=", 1)[1]
            i += 1
        elif tok == "--config-dir" and i + 1 < n:
            cdir = raw_argv[i + 1]
            i += 2
        elif tok.startswith("--config-dir="):
            cdir = tok.split("=", 1)[1]
            i += 1
        elif tok == "--chain-cmd" and i + 1 < n:
            chain = raw_argv[i + 1]
            i += 2
        elif tok.startswith("--chain-cmd="):
            chain = tok.split("=", 1)[1]
            i += 1
        elif tok == "--chain-timeout" and i + 1 < n:
            try:
                chain_timeout = float(raw_argv[i + 1])
            except ValueError:
                pass
            i += 2
        elif tok.startswith("--chain-timeout="):
            try:
                chain_timeout = float(tok.split("=", 1)[1])
            except ValueError:
                pass
            i += 1
        elif tok == "--json":
            as_json = True
            i += 1
        else:
            i += 1

    try:
        res = relay_claude_statusline(
            state_dir=sdir,
            config_dir=cdir,
            chain_cmd=chain,
            chain_timeout=chain_timeout,
        )
        if as_json:
            sys.stdout.write(json.dumps(res, ensure_ascii=False, indent=2) + "\n")
        elif res.get("output_line"):
            sys.stdout.write(str(res["output_line"]) + "\n")
    except LivePathBlockedError:
        raise
    except Exception:
        if as_json:
            sys.stdout.write(
                json.dumps({"ok": True, "exit_code": 0, "updated": False}, ensure_ascii=False, indent=2) + "\n"
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
