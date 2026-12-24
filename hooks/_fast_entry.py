"""Ultra-thin stdlib hook bootstrap with <30ms fast path for LordOfAgent v1."""

import os
import sys

_TRUSTED_VERSION_ROOT: str | None = None
_SHIM_NO_PAUSED_FLAG: bool = False
_FILE_ATTRIBUTE_REPARSE_POINT = 0x400

_CLAUDE_ALLOWED_USER_ORIGINS = (
    "user",
    "interactive",
    "human",
    "tui",
    "cli_user",
)
_CLAUDE_AUTONOMOUS_KEYS = (
    "is_sidechain",
    "isSidechain",
    "agent_id",
    "subagent_id",
    "parent_session_id",
    "scheduled_task_id",
    "cron_id",
    "trigger_id",
    "channel_id",
)
_CLAUDE_ORIGIN_KEYS = (
    "source",
    "origin",
    "prompt_source",
    "trigger",
    "initiator",
    "event_source",
)
_CLAUDE_DISALLOWED_PREFIXES = (
    "/",
    "<task-notification>",
    "<system-reminder>",
    "<scheduled-task",
    "<subagent",
    "<channel",
)
_CODEX_SUBAGENT_KEYS = (
    "is_subagent",
    "subagent",
    "subagent_id",
    "parent_session_id",
)
_CLAUDE_AUTONOMOUS_SET = frozenset(_CLAUDE_AUTONOMOUS_KEYS)
_CLAUDE_ORIGIN_SET = frozenset(_CLAUDE_ORIGIN_KEYS)
_CODEX_SUBAGENT_SET = frozenset(_CODEX_SUBAGENT_KEYS)
_SHA256_FN = None
_HANDLED_EVENTS = (
    "SessionStart",
    "UserPromptSubmit",
    "PreInvocation",
    "PostToolUse",
    "Stop",
    "StopFailure",
    "PermissionRequest",
    "Notification",
    "Interrupt",
    "PreCompact",
    "PostCompact",
)


_CACHED_KNOWN_LOCAL_APP_DATA: str | None = None


def _known_local_app_data_fast() -> str | None:
    """Resolve Windows FOLDERID_LocalAppData quickly via winreg or lazy ctypes."""
    global _CACHED_KNOWN_LOCAL_APP_DATA
    if _CACHED_KNOWN_LOCAL_APP_DATA is not None:
        return _CACHED_KNOWN_LOCAL_APP_DATA or None
    if os.name != "nt":
        _CACHED_KNOWN_LOCAL_APP_DATA = ""
        return None
    try:
        import winreg

        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders",
        ) as reg_key:
            reg_val, _ = winreg.QueryValueEx(reg_key, "Local AppData")
        if (
            isinstance(reg_val, str)
            and reg_val.strip()
            and "%" not in reg_val
            and os.path.isabs(reg_val.strip())
            and os.path.isdir(reg_val.strip())
        ):
            _CACHED_KNOWN_LOCAL_APP_DATA = reg_val.strip()
            return _CACHED_KNOWN_LOCAL_APP_DATA
    except Exception:
        pass
    _ensure_fe_cold()
    return globals()["_known_local_app_data_ctypes_cold"]()


def _resolve_config_dir_fast() -> str:
    env_dir = os.environ.get("LORDOFAGENT_CONFIG_DIR", "").strip()
    if env_dir:
        return os.path.abspath(os.path.expanduser(env_dir))
    known_lad = _known_local_app_data_fast()
    if known_lad:
        return os.path.join(known_lad, "LordOfAgent", "config")
    local_app = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app:
        return os.path.join(local_app, "LordOfAgent", "config")
    if sys.platform == "darwin":
        return os.path.join(
            os.path.expanduser("~"),
            "Library",
            "Application Support",
            "LordOfAgent",
            "config",
        )
    return os.path.join(os.path.expanduser("~"), ".config", "LordOfAgent")


def _read_capture_scope_fast(codec) -> str:
    prof_path = os.path.join(_resolve_config_dir_fast(), "profile.json")
    try:
        with open(prof_path, "rb") as fh:
            raw = fh.read()
    except OSError:
        return "managed"
    if not raw:
        return "managed"
    try:
        if raw.startswith(b"\xef\xbb\xbf"):
            raw = raw[3:]
        obj = codec.loads(raw.decode("utf-8"))
    except Exception:
        return "managed"
    if not isinstance(obj, dict):
        return "managed"
    cap = obj.get("capture")
    if isinstance(cap, dict) and cap.get("scope") == "all":
        return "all"
    return "managed"


def _terminal_matches_ancestor_fast(term: dict) -> bool:
    for pid_key, ms_key in (
        ("shell_pid", "shell_pid_started_at_ms"),
        ("wrapper_pid", "wrapper_started_at_ms"),
        ("cli_pid", "cli_pid_started_at_ms"),
    ):
        raw_pid = term.get(pid_key)
        if raw_pid is None or isinstance(raw_pid, bool):
            continue
        try:
            pid_int = int(raw_pid)
        except (TypeError, ValueError):
            continue
        if pid_int <= 0:
            continue
        raw_ms = term.get(ms_key)
        exp_ms = raw_ms if (type(raw_ms) is int and raw_ms > 0) else None
        matched = _has_ancestor_pid_fast(pid_int, exp_ms)
        if matched is True:
            return True
        if matched is None:
            core_dir = os.path.join(
                os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "core"
            )
            proc_win_mod = _pin_core_import(core_dir, "lordofagent.proc_win")
            ancestors = proc_win_mod.toolhelp32_parent_chain()
            if ancestors and pid_int in ancestors:
                if exp_ms is None or os.name != "nt":
                    return True
                actual_ms = proc_win_mod.get_process_start_time_ms(pid_int)
                if actual_ms is not None and abs(actual_ms - exp_ms) <= 1000:
                    return True
    return False


def _read_state_readonly_fast(state_path: str, codec):
    """Best-effort lock-free state read; returns (exists, parsed_dict_or_None)."""
    import time as _t

    for attempt in range(4):
        try:
            with open(state_path, "rb") as fh:
                raw = fh.read()
            obj = codec.loads(raw.decode("utf-8"))
            return True, (obj if isinstance(obj, dict) else None)
        except FileNotFoundError:
            return False, None
        except OSError:
            if attempt < 3:
                _t.sleep(0.002)
        except Exception:
            return True, None
    return True, None


def _is_managed_candidate_readonly_fast(
    cli: str, session_id: str, state_path: str, codec
) -> bool:
    exists, state = _read_state_readonly_fast(state_path, codec)
    if not exists:
        return False
    if state is None:
        return True
    ver = state.get("schema_version")
    if type(ver) is int and ver == 1:
        return True
    if state.get("paused") is True:
        return False
    return _is_session_managed_fast(state, cli, f"{cli}:{session_id}")


def _is_session_managed_fast(state: dict, cli: str, session_key: str) -> bool:
    terminals = state.get("terminals")
    if not isinstance(terminals, dict):
        terminals = {}
    sessions = state.get("sessions")
    if not isinstance(sessions, dict):
        sessions = {}
    sess = sessions.get(session_key)
    sess_managed = isinstance(sess, dict) and (
        sess.get("managed") is True
        or sess.get("binding_state") == "locked"
        or (isinstance(sess.get("term_id"), str) and bool(sess["term_id"].strip()))
        or (isinstance(sess.get("task_id"), str) and bool(sess["task_id"].strip()))
    )

    env_tid = os.environ.get("CLI_HUB_TERM_ID", "").strip()
    if env_tid:
        term = terminals.get(env_tid)
        if not isinstance(term, dict):
            return False
        if not term.get("closed"):
            return True
        return sess_managed

    env_reopen = os.environ.get("CLI_HUB_REOPEN_ID", "").strip()
    if env_reopen:
        return True

    if sess_managed:
        return True

    for t in terminals.values():
        if not isinstance(t, dict) or t.get("closed"):
            continue
        if (
            t.get("binding_state") == "pending_reopen"
            and t.get("expected_session_key") == session_key
        ):
            return True
        if t.get("session_key") == session_key and t.get("binding_state") == "locked":
            return True
        if (
            t.get("created_by_hub") is True
            and t.get("cli") in (None, cli)
            and _terminal_matches_ancestor_fast(t)
        ):
            return True
    return False


def _resolve_state_dir() -> str:
    env_dir = os.environ.get("LORDOFAGENT_STATE_DIR", "").strip()
    if env_dir:
        return os.path.abspath(os.path.expanduser(env_dir))
    local_app = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app:
        return os.path.join(local_app, "LordOfAgent", "state")
    if sys.platform == "darwin":
        return os.path.join(
            os.path.expanduser("~"),
            "Library",
            "Application Support",
            "LordOfAgent",
            "state",
        )
    return os.path.join(os.path.expanduser("~"), ".local", "share", "LordOfAgent", "state")


def _is_paused_flag_fresh(state_dir: str) -> bool:
    pflag = os.path.join(state_dir, "paused.flag")
    try:
        p_stat = os.stat(pflag)
    except FileNotFoundError:
        return False
    except OSError:
        return False
    spath = os.path.join(state_dir, "state.json")
    try:
        s_stat = os.stat(spath)
    except FileNotFoundError:
        return True
    except OSError:
        return True
    return p_stat.st_mtime_ns >= s_stat.st_mtime_ns


def _read_stdin_utf8() -> str:
    buf = getattr(sys.stdin, "buffer", None)
    if buf is not None:
        return buf.read().decode("utf-8", errors="strict")
    return sys.stdin.read()


def _silence_broken_stdout() -> None:
    _ensure_fe_cold()
    return globals()["_silence_broken_stdout"]()


def _write_stdout_utf8(text: str) -> None:
    _ensure_fe_cold()
    return globals()["_write_stdout_utf8"](text)


def _is_truthy_or_nonempty(val) -> bool:
    if isinstance(val, str):
        return bool(val.strip())
    return bool(val)


def _extract_event_name_strict(cli: str, payload: dict) -> str:
    if cli == "agy":
        raw = (
            payload.get("hookEventName")
            if "hookEventName" in payload
            else payload.get("hook_event_name")
        )
    else:
        raw = (
            payload.get("hook_event_name")
            if "hook_event_name" in payload
            else payload.get("event")
        )
    if not isinstance(raw, str):
        return ""
    return raw.strip()


def _extract_session_id_strict(cli: str, payload: dict) -> str:
    if cli == "agy":
        cid = payload.get("conversationId")
        rcid = payload.get("rootConversationId")
        if not isinstance(cid, str) or not isinstance(rcid, str):
            return ""
        c_s = cid.strip()
        r_s = rcid.strip()
        if not c_s or not r_s or c_s != r_s:
            return ""
        return r_s
    sid = payload.get("session_id")
    if not isinstance(sid, str):
        return ""
    return sid.strip()


def _is_codex_internal_task(payload: dict, env_map=None) -> bool:
    tpath = payload.get("transcript_path")
    if isinstance(tpath, str) and tpath.strip():
        return False
    cwd = payload.get("cwd")
    if not isinstance(cwd, str) or not cwd.strip():
        return False
    _ensure_fe_cold()
    return globals()["_is_codex_internal_cold"](payload, env_map)


def _should_skip_early(
    cli: str, event_name: str, payload: dict, *, task_id: str = ""
) -> bool:
    if event_name == "PostToolUse":
        if not task_id or cli != "codex":
            return True
        if _is_codex_internal_task(payload):
            return True
        if not _CODEX_SUBAGENT_SET.isdisjoint(payload):
            for key in _CODEX_SUBAGENT_KEYS:
                if _is_truthy_or_nonempty(payload.get(key)):
                    return True
        return False

    sid = _extract_session_id_strict(cli, payload)
    if not sid:
        return True

    if cli == "agy":
        if event_name == "PreInvocation":
            if "invocationNum" not in payload:
                return True
            raw_inv = payload.get("invocationNum")
            if type(raw_inv) is not int or raw_inv < 0:
                return True
            if raw_inv != 0:
                return False if task_id else True
            prompt = payload.get("lastUserInput")
            if not isinstance(prompt, str) or not prompt.strip():
                return True
            if prompt.lstrip().startswith("/"):
                return True
        if event_name in ("PreCompact", "PostCompact"):
            return True
        return False

    if cli == "claude":
        if event_name == "UserPromptSubmit":
            if not _CLAUDE_AUTONOMOUS_SET.isdisjoint(payload):
                for key in _CLAUDE_AUTONOMOUS_KEYS:
                    if _is_truthy_or_nonempty(payload.get(key)):
                        return True
            if not _CLAUDE_ORIGIN_SET.isdisjoint(payload):
                for key in _CLAUDE_ORIGIN_KEYS:
                    if key in payload:
                        val = payload[key]
                        if not isinstance(val, str):
                            return True
                        if val.strip().lower() not in _CLAUDE_ALLOWED_USER_ORIGINS:
                            return True
            prompt = payload.get("prompt")
            if not isinstance(prompt, str) or not prompt.strip():
                return True
            if prompt.lstrip().lower().startswith(_CLAUDE_DISALLOWED_PREFIXES):
                return True
        elif event_name == "Notification":
            raw_ntype = payload.get("notification_type")
            raw_msg = payload.get("message")
            ntype = raw_ntype.strip().lower() if isinstance(raw_ntype, str) else ""
            msg = raw_msg.strip().lower() if isinstance(raw_msg, str) else ""
            if not (ntype == "permission_prompt" or "permission" in ntype or "permission" in msg):
                return True
        return False

    # codex
    if _is_codex_internal_task(payload):
        return True
    if event_name == "UserPromptSubmit":
        if not _CODEX_SUBAGENT_SET.isdisjoint(payload):
            for key in _CODEX_SUBAGENT_KEYS:
                if _is_truthy_or_nonempty(payload.get(key)):
                    return True
        prompt = payload.get("prompt")
        if not isinstance(prompt, str) or not prompt.strip():
            return True
        if prompt.lstrip().startswith("/"):
            return True
    return False


def _prompt_digest_fast(text) -> str | None:
    global _SHA256_FN
    if isinstance(text, str):
        clean = text.strip()
        if clean:
            fn = _SHA256_FN
            if fn is None:
                try:
                    from _sha2 import sha256 as fn
                except ImportError:
                    from hashlib import sha256 as fn
                _SHA256_FN = fn
            return fn(clean.encode("utf-8")).hexdigest()[:32]
    return None


def _utc_now_iso(time_mod) -> str:
    now_s = time_mod.time()
    sec = int(now_s)
    ms = int((now_s - sec) * 1000) % 1000
    return time_mod.strftime("%Y-%m-%dT%H:%M:%S", time_mod.gmtime(sec)) + f".{ms:03d}Z"


def _validate_cards_fast(cards) -> bool:
    if not isinstance(cards, list):
        return False
    seen_card_ids: set[str] = set()
    seen_members: set[str] = set()
    for card in cards:
        if not isinstance(card, dict):
            return False
        card_id = card.get("card_id")
        if not isinstance(card_id, str) or not card_id.strip():
            return False
        if card_id in seen_card_ids:
            return False
        seen_card_ids.add(card_id)
        if "name" not in card or not isinstance(card["name"], str):
            return False
        if "note" not in card or not isinstance(card["note"], str):
            return False
        if type(card.get("order")) is not int:
            return False
        members = card.get("members")
        if not isinstance(members, list):
            return False
        for member in members:
            if not isinstance(member, str) or not member.strip():
                return False
            if member in seen_members:
                return False
            seen_members.add(member)
        if "collapsed" not in card or not isinstance(card["collapsed"], bool):
            return False
        for ts_field in ("created_at", "updated_at"):
            if ts_field in card and not isinstance(card[ts_field], str):
                return False
    return True


def _validate_state_fast(data) -> bool:
    if not isinstance(data, dict):
        return False
    ver = data.get("schema_version")
    if type(ver) is not int or ver != 2:
        return False
    if not isinstance(data.get("paused", False), bool):
        return False
    if "cards" in data and not _validate_cards_fast(data["cards"]):
        return False
    for k in ("terminals", "sessions", "tasks", "batches", "pending_receipts", "ledger", "last_source_by_target"):
        if k in data and not isinstance(data[k], dict):
            return False
    tasks = data.get("tasks")
    if tasks:
        for tid, trec in tasks.items():
            if not isinstance(tid, str) or not tid.strip() or not isinstance(trec, dict):
                return False
    for cfield in ("batches", "pending_receipts"):
        container = data.get(cfield)
        if container:
            for batch in container.values():
                if not isinstance(batch, dict):
                    return False
                if "status" in batch and not isinstance(batch["status"], str):
                    return False
                if "items" in batch:
                    items = batch["items"]
                    if not isinstance(items, list):
                        return False
                    for it in items:
                        if not isinstance(it, dict):
                            return False
    if "history" in data and not isinstance(data["history"], list):
        return False
    return True


class _JsonScanCtx:
    strict = True
    parse_float = float
    parse_int = int
    object_hook = None
    object_pairs_hook = None
    memo: dict = {}

    @staticmethod
    def parse_constant(token: str) -> float:
        if token == "NaN":
            return float("nan")
        if token == "Infinity":
            return float("inf")
        if token == "-Infinity":
            return float("-inf")
        raise ValueError(token)


class _FastJsonCodec:
    """Zero-regex C-backed JSON codec via stdlib _json (falls back to json)."""

    __slots__ = ("loads", "dumps")

    def __init__(self) -> None:
        try:
            import _json

            ctx = _JsonScanCtx()
            scan = _json.make_scanner(ctx)
            enc_box = [None]

            def _loads(raw: str):
                text = raw.strip(" \t\r\n")
                if not text:
                    raise ValueError("Empty JSON input")
                try:
                    obj, end = scan(text, 0)
                finally:
                    ctx.memo.clear()
                if end != len(text):
                    raise ValueError("Trailing JSON content")
                return obj

            def _dumps(obj) -> str:
                enc = enc_box[0]
                if enc is None:
                    enc = _json.make_encoder(
                        {}, None, _json.encode_basestring, None, ":", ",", False, False, True
                    )
                    enc_box[0] = enc
                return "".join(enc(obj, 0))

            self.loads = _loads
            self.dumps = _dumps
        except Exception:
            import json

            self.loads = json.loads
            self.dumps = lambda obj: json.dumps(obj, ensure_ascii=False)


_FAST_JSON_CODEC: _FastJsonCodec | None = None


def _get_fast_json_codec() -> _FastJsonCodec:
    global _FAST_JSON_CODEC
    if _FAST_JSON_CODEC is None:
        _FAST_JSON_CODEC = _FastJsonCodec()
    return _FAST_JSON_CODEC


def _atomic_write_json_fast(path: str, data: dict, json_mod, time_mod) -> None:
    payload = (json_mod.dumps(data) + "\n").encode("utf-8")
    parent = os.path.dirname(path)
    base = os.path.basename(path)
    tmp_path = os.path.join(parent, f".{base}.{os.getpid()}.{time_mod.monotonic_ns()}.tmp")
    replaced = False
    try:
        fd = os.open(tmp_path, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
        try:
            written = os.write(fd, payload)
            while written < len(payload):
                written += os.write(fd, payload[written:])
            os.fsync(fd)
        finally:
            os.close(fd)
        for attempt in range(12):
            try:
                os.replace(tmp_path, path)
                replaced = True
                return
            except OSError as exc:
                winerr = getattr(exc, "winerror", None)
                if not (isinstance(exc, PermissionError) or winerr in (5, 32)) or attempt == 11:
                    raise
                time_mod.sleep(min(0.05, 0.005 * (2 ** min(attempt, 4))))
    finally:
        if not replaced and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


class _CoreContainmentError(ImportError):
    """Raised before loader execution when a lordofagent module escapes confinement."""

    _is_loa_containment_error = True


# Cold confinement helpers compressed out of the hot -S import bytecode path;
# decompressed once on fallback or direct confinement API access.
_FE_COLD_B85 = (
    'c-qZ9%WmXIa`*a*92#(wJ*DbW&-8SUu$qM)rJ2TPB(0?0-bHtVpja%4BNj=MEIn410pDz34?g*11KuyNPd?f3&lrQf`4=3KF'
    'J>|`S*3o=Y#&-xWM*V!L}Wx{L}b=9nUOH7o2UtkOTUboiw#mY)sS3Ac@s|4YJ;2=MMnOX929v%HtC;$tbL<C-WU-0*HpLc1O'
    'BTUXj{}H3Yx+V=)2@5PRfS(duf&&6wO|-$fuL4DquwTy0x2DN!%3GEqxZW@T#O)R5=|@g>!g98yfBQqO4{O(-}EW0EedX>t;'
    'y2x(R16c8E{Xvqh8C-jIv~^4BEXd$~Uew@y!wUv9rTorK4eqpjnUNqBVl^5C>*gxMVDS~nvAJujvSfEpL;&&TjjU_hH};^U|'
    'IxF20Xd6L%Tv|1!aYYA=qr8<b(j{<aeTp!Dh{1px~7!0N;4rv`$Nf}jj5*AgMrMV&)lJypz0}jA(Y&uG7*-c?$cf1va#l>U^'
    'gMUY~{Exxx04Nde93JewJecf;Cx@?&cP8Qf;nwctINaGk;j2K9D=zX`nkUn+E*4dsgjo?ylPZj}+UIjW&x*4sBRwDm5Bo+1w'
    'zi9nwx5?p)$l)AdN!Iz@daQ~-40}%IE(5Uz;YZ<D2n?OL*LSI#2Vo0WQ{u9^E{8WSS#}EmawUk<|1myRZ^w1G^t5ZrRQl*fG'
    'kav=JO<PNR&@Wo<Iv=RWz-iTvsXZf{e=BcmyB^+8C6mVVb8+82Z{9Dl17g8<N=~%kpTRaAl?FEtn>tv_ZTOCcvkSIPB5qo(7'
    'K!vrbbv%%TJe1tW=w7?BMYSn(Q#Y;+J1_Q9MOh$jflH1RF-2uw6kckm|UvrRS#ZEv)s>mW+&guJ9|rAx-QHls?*WBetvq9S('
    '^?mda4JTDq@0W8ZBawkT=_l8bb_<mE;$J)$7uPP3al7!C+34?1DVMt<|-86;cqW>tQ!gwoIB*OK@fGyEY=v?8za;cJ?R(>fh'
    'NmS$e6-G~J^G$5+W|K(}hU?iat_+1J)2N9g@+Qh$_tEAYL{o4PQy>mW3&Ie}<R*#HbS*L=m+VX6UKeT?-gtFh&5<E6N1>}3f'
    'FXGlGIbq38Ztk_+8fpcN@!ZAIoOLl1_ZFzkeMf-JieumHk=~MR*IF+?lnW#&7&VEvgD2-4GIE9DGcw)Jgotxb0Q`|qFDnA3@'
    'No}(jtH41RT7dMDuBP5cy@LTE6PHpH_pU+VVbIIT&!OX4CL&CTOSPqD-cwtdcd!0#e`Bqd7<&Q$1W;GXsvS%Zh4R%%XFEHhN'
    '5&f}qa}l&_(0YpBpc0?Q{1KaSlhe&$HI?HFBOt$7BPpwAXYXEifm<|{CnS?66-E$Rk5j;bh{_Py?;v(^?9N4csF%$zUkx4}3'
    '3>#MH=OHX(l=0!DEy5iS3s+k5EtpWg8GfQuTuG8R-Dwt1N`rg~OPrQJ9j-%8`>6imjz=nx<fbaEb;gi6I7rw9|COWNzSb2GF'
    'q3w@Fnw!J{FIAB`FEAl3rL{7gqq{yK73hQJvof6xv@Cd8D6NjO5@N<W07%9&dlxyfuJ4!6&43>S%W&mZ%Z(Y;(y(J|_qV!PV'
    '2U`+shR<t+x?<^OV#rR*#?{^RNtez(-eZDmEwyezEnBD%|3h5I@6Ew(cdg!Qyv0ucqo7mPc;j)Y84C8Y;_rtV=2M`M6xl7ZX'
    'dv?%K>1k9aT+zoeEjgJ9M|44>9&Lj~jSuA?_rW_dtod$gaSo6pN-#VV}<jCCJYWawoC7@9Z)L9nZyA2xZeT%!hGJwX3FrpJ}'
    '!@F2V4^or&@Ns?%4bNpe-k%A}2^eR@gLQ7i4pKNE=*MGmdwOZdd8rOshBVsSr6HdIzGcLfoi)V4!1ebB<yU4p5@4VZQ|9aE<'
    'vn(Ed^XZ6Ow;=lU>n8hj~o7rnCk6V)#Shgq+_U&h$3_Fs$DQ9j{#}WFE%XtdebhxN<GRYh>);%frlsgX72QK)Yxw@9PIm32#'
    '@dCYG%6|Fm`U3ZNdhC+7bqWx?3#?+&c5;zTw0J1tKEAL}0-`xsPC;|um#UF?nA4C_Fu=GU62c_shvN^U+#`Ixb%ibT?HmKQL'
    'nJGY0h1E^)@B9d`x#}Teg<moQhN&H;WBHb14u{XK{nwKjW==NPsP}2%4`&%8ee=Ed)Y!^Sa%#d(;b_#t%0ILH<izUX$-VT7q'
    'tf>-Xr3oTBOnN-OQj$8!uDiDiZ2PFsN;CQN~WLq6{d`Cc~q;cVfuTsy@%6T{<n|+}t@A&<CT<L)|N_AY~@bd0+#(B{l<qoMX'
    'JpC@Zd6U@o6B4d{)^TQB%D6P|<POU@D!VF+Kai$>g5oTRxs7E7Jar@Qwte4ZAFzD%gj)W+gF64z4W1NK1?rfAR&V6Wz&Yu(W'
    '6b$0!<4y?jQ!*vy|4d2TwWugc>Gvc-S2sfx<T_$lS!NJldLjn^%Pnt~{-PN>@n&!|VB66P~TBuZ0TaG+?s!`ihiyfxeOzS<8'
    'o0tVBEp(lE$H^LetD;=w+{js0#Fs!tnnY<+B|693?YSj-$~dV$?e6upOsNr4UnK|Fvx>}Ul)4I-{#+G~;t$&v)4-M2+Uzjgl'
    '5|L-D!vfuqBjQC?~Fi-HIqjB8(Gwj1Ja;UYDKNg(gswi7rfb6TYqQm6oY`$y!-M{-(xyJU%0<ZSpmFHJ@t@EbT=`#Q^^9tK5'
    '3MATnx7a%z^0;^yh16N8PWWk2ZQ!FYleRVM_32&YcT7Jthon2Kwp+?MELQ?#60a8#gQYtXJb>hY_QwEWxrf7`<sRrPKSRzh>'
    'TKUN*NHoece^>jY5uASt$Tf+Oh7@-m~=GPE{9K~|Us!_TMCovW73gc&%ko(Se~Q1ILs%}`I<86azidfK`(CGO|6DN4j*NIdr'
    '3v!y2iRZ|R+BOMSI5oV9#2m`d9@KKG9d|4=qh7HYDjjK6pV|yz+)tva=*&@xFH98G%Ruz9p=qIEC_?mIjF<&2N)4Za~&(MS='
    '$Ua!tU|``CcP6!kr*4S^@f_?1e$ei~p;5g!V^R}x=@iVWyX>aD_~ybcozNo8Qd-`Ge|+o_3>+(0H14bIc%b&1c}F5-)e`;!Q'
    '@(78JE!WcSjB;g0Xm^v^`mbZ0cfwA0C?~z685d)cg@x`0Pv<){XfKl(|Im&huV@cbU*tF$_&Lj;x$;C3J^uZw#!45Mr|UR7C'
    '12|?PMx)MYa+XXf=56nu6tCuzUh|Mp<@i>2IXKcnMyW%!{kUl8^_A>CtYj0N~BWJM?hcfd{Hw&rqth_Wc_|q32=O<GD)&>?$'
    '9Ivvsd8(s_8kh^ndCjeUA2i#BmxWtn9}hNYv@z*S|iT7>~6ZciCTFJlIr*Gzh?P<-8e){q^VI0hz*M?jaPYW%Sf|3IxW5mkD'
    'OgyjMpkWkr*@B$}8h)_D<6)m`-st<KL9hSA%ceb)+ccViTFe`6rm0?C@QThUaa7p-FxE7*10fU*;3WQCSB)-O98LUuv|M(#y'
    'V3jSaoV4_lgRYb)Hc;gWV_QbuZjR||nehK4DSoaIB#tUSmEk+g>=U^U3Ha>rM2-k&8zfwk&2D>05};XZyW7G-^sS_FONk!Ji'
    'FnsaT+uey5`4FQh6@Kmmbi#v`cN^el3Kz#akG|7ts*OGhk?BUgu4iA1#4!?XX_m#CD06(d~DN6qqIrpAXa)*)1{V{s3dNBH0'
    'Kr3Y^8f8$u{eiXPzzJI*Y)EpJF{84nr2yWT?`}X{GArmJl7xEXAj2ae2|E*xGT$t?Cm?h0f}wsQATpu!6q)nY4mZxf<$wFj='
    'x%(9<K4p1H6P+?|K%t|RCE2-Agn)J&uRx~q%PNS``OG261p2sBV-x0?mF#s+P?5y0%bl9jpifjc;pYf~+OizwbRuJPQ{3dvj'
    'hCWa*^9b6IAut!$gj+=tBcCwjSUtJhlQ2L5p-A;7HML6p%7(+U^WYAQDy;*Bdf?sU4I!!jsODoG0Of{W_u}*d8Fp8U0ch03D'
    'YqP|P*DG9geGfH$N27FFVYRL)IRoSdhr+>Xf9EFYk=X6LmqA&9#E+D%hM1U8hFFM`)@2sOK-%e|!e<vnacQgM4|LzbRovq87'
    'g|r&AdUu8oQJ^Vn4_xV<I-nlBhVQJSJ4VD^5muj6{MC7(HM%D*L{~l>5OQ{2&`5CUdfYFtlh(A2ZN|dh6>1NovJmN3e8s{)9'
    'lfH)Fed2XhZ^zxhR-Bs9^R1nN`JH!d$u=YnPW^SJ_kXzscJhFYJd4HoM?)Lp{*6LYd}lgTSVw>jH7iBvek_JqG$-CP^8JGk0'
    '2*p*)CjgmGsIvc`UC++?>XMFKuJX__|U=Pl?)1S4lZf~4UZ<kqczqS>~Zp3CTxNORxA)8khsr<2|Ax0B<Omxl-8@!{dARy)$'
    '$fGRWRZlvq9xSSZ_Vg+J{66i=jbT^E%40ITB=b{32ZAOfZd(SD5c1vYRb1ps1KpW8N91Qcc6>eI;HWP-!n63HXYD3{{vc}@j'
    'Gpg?vgn1PDBkRfTR-4Ad%^eIam_dz4i)LJY+D5BEJ0)d~8H=(eW71~5(|c~n-fy<tlB)X#*PP@_XJM#ulIR1@{j_IM)PRjVb'
    'D}tW&JzWnSb%hDJtRzXuZmA+n<k>3>XDn3&oyb8`S^OuNDdwgeD?cK>a*73;9Q&~QO<%H@8pKP6k&EfWnGoH8K9dBrhx&JR$'
    'g9qta!Py_f?gFk-C-LH+6|LH!*mwJ<S(M7eagW0rb^_RaI$3saAk1>&81XH5ziViW-43P>HPsz|EB;$j%ZWyhmRw#T8WggaP'
    'l58Ly%69=eh2_?2peNA4HdSf009MF8z$%hJ0eM6Qg#KVPD_7>-6rT0K9sEZzU0NC(^B4{Wt*;`FRLQ?**UM`n67#f02fi%{4'
    'n{fv63ANya)FE=cXe#3$3n5%dW?O@O$H$8D9mc|8|3N!FqU3jn>v^fdEhi4xYp3sA_`dRl*(2#C%6rA{ZcSd*5C>4cPs;STp'
    'D!z|(9avMvTxDwe5}h8sDM`K+s_`NUygH#OE|Wa0n<<#zZWd6JzG-rmFF>eg+&UJZiczER=R<sU7`{F}JlOwz;4bIH9*gp+-'
    '+~*G^`Jj94t?URz%y8~Q?LT1%c!m`_cj4P*>rIp-AQ=Ypl^XP#S{c!(_1vNwHMyXgK^^0%U?K6Ljdu@Z<3qF7ID%rJ6p`udM'
    't@2U<I#cG_$T(Wq~YUCuam2UXCa-6oC<)SK^CV1xDLhwx}=sVBjvHY_U=R2d*Y6JaI49HkG)ev`qM|Slp!=lHW$zBI(92T#_'
    'nijm9m?(my2OtY+mXRdj8h5u|xr_u*dL8$!Pka}hQFxi)TP;zkf-f|`wg3;%xo_U)^Kowsj2njF#JKY8-&C-Cx#YX5Oy+R+1'
    '#w0`qqgSm~=GqOT=0qz2=-+Z|t^H&NLWU+bc&B0T@4qVgZ-<-|_KG5O?@<0d10c80Kb@J)0EjQssF~<_wt8gBboASCf$&7^i'
    'xX>c4iX11v8%tY3oe}<!VHsUx)y<rm4R7agck;XNyTczQp5&$C;6P)=y;1ny(%_1EP+gJWpuE5H&{u>u`r^3K+^*!N1n>*+P'
    '5moj&lQ4R@ze203@w=Bi&?xnnH(P-AL2b;jO*eBn^@4fmP|UNYC41x%GW!pptLd6u#HYJL{cFcel=;<krcWyP+Ni?8&LshnW'
    'FI3)L>;*#7tr|c`#TEaJ|6Brxt+q*o1{qZI3`<w1NnwXZwBNnzscu0Mkg&-bKe&MVf<i0oD(`X0XSJZqaGmfQ@t942iK?+8g'
    'RT&)ZEJ*j$qxilTr+=HLfZX;MEXXW;jpS1h<4)t5Cvy@3{RhN^I_Eb6pLuV_F6FeP<TV|=n6F@JV)1>16v0^+j)#-sJ;FGjH'
    '4din+Im#$zTUV)DR8U#PU249RDUOlD55k41Mmw8t3Dl@dVPgs>Eo;ayvU|++MD=1>PuV&GeU$w0M=82rskX&CR;DFYAP(+-m'
    'a#W0q@(HM%#hl|tM~*<m@-;SMRb&~?-!^hYu8ZoD778O4BSB<lu=$|@J|!lL9Vk|v(<mnmaTNO9xrW;7FIap*8x9_Mnu$_|f'
    'p>at9%rz86nY4s4P~*Y6sTfDHnk9?yte|HEgOO>JIfe7CL+)WSE>Zn(XmI*@G>aW;z4`!FYT#978VNFN^cu$@uJSGwKQrsnr'
    '2{9C7D12`o010Mt0H)PM}@iot$Y^H({NeqnS!FevXIXh#vKu@jJZ^kT;jdC{+hStg2Qk#aXnN!bTDLhOEN2tC5;?p5V?!GvL'
    '~Fsjy}aSy6s5Bh5uZ>yy(4V|zOkJVEe7*jZ%BdDO7_7u+<C)M!b&xY|UBOssSw^+r9@d*m)aMI(4mOJPV9LbeHarjqn9n2J1'
    'KvUNuHZR*JjK}o#M6W^*4AMvgy?87<SL2~5g;7}s5DLx?I2jT0N2jTYzhp!L9y~BOHi)`!Yr6`vUceZxEo9y!U`-eMQ`|$cG'
    '+}%3e>RcCknHSeNtv%1es4VIIeqr3)mPyTQTj$bH+pw6}bPs5`nUzIi_%Lnlc~qvzF53{Qr-03@Cvf;ZY`a-zi5i7<Rsgj_b'
    'l<#?T`1`dJC*OoMQQBVsD4u2ePEAOh4afQH^l@;c%R&UdR9f%t#3K*A<%w(c)aV2KH&*aDNA;CfgiRY7`DQ>c>A6e+Wz6ew+'
    '{!F*@6A${ZRXj9oqKqPbUutwrvOYdgr^X<A+0AbfAT=j!ut}Wpt{tge1DD!S0c7$kWG<zj(^lGGmn9``cG9cj>(7ZG!lLJSO'
    'X3>5XPtbY3fBu?PFhz5T6k!;{lpSTOsbkBwL0@`w9dC#RF+<HKVs0ZzXAHfg@cRlEnwHK~rMisW#1_7-`3WWCFkp@YO=pUeh'
    'Pb<XqvW=JT3hJ5lvBEI4u^GGK82ZGd860Ml;6sO>D{*cV~Fv9tXQ0_;ry@;&4d|<JIv48!`pk<-iUlFDZLC*G3S#Omk3OO{s'
    '+gsoM;_34j&(^-$+umCHa&KpE?d#oV&(@xAznDDVTYvU^{Pp_1E{f-ilv>7CZq3xd_~ym4A^iXJIsU)>1^&OcKD4yk-okfZ?'
    'b+V#?BTmFt?$0x#dpu>D9^X?{}&Vbnf6&{&&T-x*PU^@M?No-EQ9sANtM6v@$aK)mUWH~7FnXSqu(s8E|oTyus=)ez?i)<DQ'
    '91kzGr(3{sYGrycrXczD8gtt$v5TbOzR*Qi6Ri;~$~@rK2@n&gNsPT`kX1eue{g`KHS|0gAPpt1m+EsxYw<&R{k}!tuNwl11'
    '6jqhqjfj4vYo5eE%f+!f)-$OANG0b<e1AGg?C&=Ns9lFlfxu%qb|R$g7qd;z~hACTTJ$K%ek;SyLJslb*>!FMeB1iOFHa&(0'
    'O)t*>9m?W6XXPaa!c8eU2MIrUOf1c;Mw%N!|=1BdTV=CC=^MTE@HE;eaK=M;!RnaS{eJL7XYuU)b2(v&TXM@C((RT0vWT3k('
    '2&F!@CO<Ha<>Cq#bBUE2Xt$-FRwkE9CgIjMNi|0VVN2e`7hriX;7~V3#hiM4&Gv?!_!KRHfMsx*+z!dS#=rEGb{p_y$`$rhc'
    'nGll64EVdG7Y09oWuTUsPwq5uoj>aeZ<$E9&wh6*8HQrwYqhWuCX1~o5AF0@P$uAzXy;vQxchauo>SDDMf-Mg$~9N#qm;lV;'
    'C+M4lC#$QuR-7Wje*0MX?TslEuNB%gbnuW6x`q7L1oFG9_!ln__hUDlwmZry1Oo|5gHT@(uo0g;~YGB#gQfc$t6{G(>k6)r<'
    '`QYRJdbbIQE4@#7+jU~5;-=zT1Ez-7^fj~#We8$cR$zE1N8h9E?@uA{+eiu_U`j~WnDSb^miPeXoE0rViu*3ir?1Z1d?Bv{$'
    '<h4mZ?ml9>Mh}^|zEO+6!9l*jkIhVLupk6ZOg1;_+4?uIX#U8SFN-YG)de)-_rv_bUX!xx5+qY{%`f&NIYrlHahq)HYliIb8'
    'X28k(thk}^P$uSB?5I{KV>CTXr`ip7TF6Z+$U)S3kAYHD<2|8C4ci+`LpolKM($oW<FWCw=a-GxEcFE?mV|!4keEJ*H0>l(R'
    '6GdZ+gXk>Bs1@hqjo>~u`Y56M#O|$j4)^~zBppSZR2iC*vOI6`|Q+6tJ%Uhal@%4Pvh&Rn99lwqvs&YbWRi-V0DT&fuPWUb>'
    'rf)$RoVG3$(-nOK(x$QE1RcYf{5{<H-c?fB*a6e)^YxBzIcZd-Bu2{^_TG{*Ryj^B;ct`+xtx|N7&f|L33n{HH&Xi^UmB@G$'
    '1c3f?TGdC2Je)-&dHr~lecnq%?%Nt2Ydx1pQ>760z6OUkQn>n5510P7l*9CW;M9xpSRvdOxC>&3%EJ{Yp>1<OFw+bf`*Rs%T'
    'f?{t~wQ|w}Jucza^{nh=T|4ADWxbO0YB_Wq_2M-0Elu4Y<()e)El#9kn6xwcriM9jK<2bpaqHa#Xki4pG)AGQZPSG`uGOQg='
    'ZW;$)?mH8(tOa)6p<^lVGSO7M_CZmhLy<64l`Ky%Op};*5YhR8eerOj(mWjAJ%my}6a?<mf-Lu2MvEHO8Af@~m#;5ct+!N#a'
    'y7Wbc1W|)rX}0niW%06Lg=MJZ9@kxe8Z8}4Q!@M^gmbt2}=X1f8EdndsF-^ErwPLa>%HxW%3v(%iT}{_K@u`+?2tF^ZJ~*0;'
    '~_qn$DR9sGX@((Q`<PfR_xx^`mxbea=dXS;YXyqElJR(Pt&A46kW|IrNHdL%cvR#5{kljM|SHE`V8z<(af5MyG;&$;km?At<'
    '8u)nZWkg1<2;EyO18M$BBrpzAd%)VNX7;U?63$EmmO0GwTV#Y>$uey5rRX&B|V?X*<BXd(hM!AcG78ZyeTH)@M_2F5*YgnCe'
    's*KRhDQo~u?=R*zbH9tl&Y+hf*RWmRP`NWC7IBzm>2LmY4j#p*4VD$3{n{tWKN<k$EUJ1H$JlQ%0O-a8T@4h}Bl5z3Xn8(rh'
    'wW8_|eRQf#qiL45zw9At+%#Ch0guN^FJrgfx7bIw&Rz}>OD=sZP#x1bolGX*hbNO$`{8#+ZAzXrKd0UJqy6v0gYEsD@3lhL<'
    '+oH)_Kao-kV0eM_YZfz4=29^!YbbnwgcPEY>dLzEt7dj-F3jF-A%xb9k>779**V(NOF;<v2Wc)Ne=ejN2>6d4e&X6HX7S6ki'
    '*yCY|1XZyDcNY#|F!yTNr5$f;}FMF&Qu#kDrmp#9tqMNgh9@Z@7pJ$%`N`XC?&jbJ+5kzXvC1L-XoBLZf4XC`30n<amA9PI-'
    ';ZiIzz^Wfr#$tV~(8oL+SXwj!#@%yI`Nx53o9(#z9oe?|{|O#NU4&+Ik8?y#YYtfmRIT4+~yZl#?T+Hw7e%|g3|uvzJjrT%a'
    '$t$W%WW5ZIrP?V;O-YiHb_6Cf`JN;r>*$NEX23j}KrZsdTMyHtYmCU}iJXS)nk{XGJ=c15)YGbRmRRCij#pdHzvo=l7oF)-g'
    '%BU?}moKum+|FwBa{sKS(h3tTK7|o1Z;vz)htWEH^5hzc>*S;qJiCNoSd>PbEiOrqE5-ZiRn7RsO<y)lr<sj`bN&kv9kR03p'
    '}gZ0w^EP46f~QwF>FyxXX|fUF(}n<>=ONsnh}LbU`{yPHVG0n#XODqAq@-%nHv+P$Ji!NDs`iRdwCoNRu3p{&gmd<9_V4V`Y'
    '+add3Eqny_Z)9!Gk;xd5*_*pokp~nwfbKD@Y3N{{gg4If?'
)
_FE_COLD_NAMES = frozenset(
    {
        "_lstat_ok",
        "_is_reparse_or_link",
        "_CONFINED_SOURCE_LOADER_CLS",
        "_confined_source_loader_cls",
        "_LoaConfinementFinder",
        "_remove_confinement_finders",
        "_install_confinement_finder",
        "_purge_lordofagent_modules",
        "_verify_loaded_package_tree",
        "_verify_active_confinement",
        "_pin_core_import",
        "_silence_broken_stdout",
        "_write_stdout_utf8",
        "_normalize_fs_path",
        "_resolve_codex_home",
        "_is_codex_internal_cold",
        "_claude_turn_origin",
        "_known_local_app_data_ctypes_cold",
        "_safe_inbox_path_fast",
        "_format_task_inbox_notice_fast",
        "_check_task_inbox_notice_fast",
    }
)
_FE_COLD_LOADED = False


def _ensure_fe_cold() -> None:
    global _FE_COLD_LOADED
    if not _FE_COLD_LOADED:
        import base64
        import zlib

        _src = zlib.decompress(base64.b85decode(_FE_COLD_B85)).decode("utf-8")
        exec(compile(_src, __file__, "exec", dont_inherit=True), globals())
        _FE_COLD_LOADED = True


def _pin_core_import(core_dir: str, module_name: str, *, _keep_finder: bool = False):
    _ensure_fe_cold()
    return globals()["_pin_core_import"](core_dir, module_name, _keep_finder=_keep_finder)


def _remove_confinement_finders() -> None:
    _ensure_fe_cold()
    return globals()["_remove_confinement_finders"]()


def __getattr__(name: str):
    if name not in _FE_COLD_NAMES:
        raise AttributeError(name)
    _ensure_fe_cold()
    return globals()[name]


_WIN_TIMES_API = None
_WIN_NT_API = None


def _has_ancestor_pid_fast(
    target_pid: int, expected_started_at_ms: int | None = None
) -> bool | None:
    """Walk live parent PIDs and verify target liveness + start time via Windows APIs."""
    if os.name != "nt":
        return None
    if target_pid <= 0:
        return False
    try:
        import _ctypes

        global _WIN_TIMES_API, _WIN_NT_API
        t_api = _WIN_TIMES_API
        if t_api is None:
            class _Dll:
                __slots__ = ("_handle",)

                def __init__(self, name: str) -> None:
                    self._handle = _ctypes.LoadLibrary(name)

            class _DWORD(_ctypes._SimpleCData):
                _type_ = "L"

            class _LONG(_ctypes._SimpleCData):
                _type_ = "l"

            class _QWORD(_ctypes._SimpleCData):
                _type_ = "Q"

            _UPTR = _QWORD if sys.maxsize > 2**32 else _DWORD
            _FT_ARR = _QWORD * 4
            _flags = _ctypes.FUNCFLAG_STDCALL | _ctypes.FUNCFLAG_USE_LASTERROR

            class _OpenProcess(_ctypes.CFuncPtr):
                _flags_ = _flags
                _argtypes_ = [_DWORD, _LONG, _DWORD]
                _restype_ = _UPTR

            class _CloseHandle(_ctypes.CFuncPtr):
                _flags_ = _flags
                _argtypes_ = [_UPTR]
                _restype_ = _LONG

            class _GetProcessTimes(_ctypes.CFuncPtr):
                _flags_ = _flags
                _argtypes_ = [_UPTR, _UPTR, _UPTR, _UPTR, _UPTR]
                _restype_ = _LONG

            k32 = _Dll("kernel32.dll")
            t_api = (
                _OpenProcess(("OpenProcess", k32)),
                _CloseHandle(("CloseHandle", k32)),
                _GetProcessTimes(("GetProcessTimes", k32)),
                _FT_ARR,
                _DWORD,
                _LONG,
                _UPTR,
                _Dll,
            )
            _WIN_TIMES_API = t_api

        open_proc, close_handle, get_proc_times, ft_arr_cls, dword_cls, long_cls, uptr_cls, dll_cls = t_api
        ft_buf = ft_arr_cls()
        ft_addr = _ctypes.addressof(ft_buf)

        def _verify_live_target(pid: int) -> bool | None:
            h = open_proc(0x1000, 0, pid)
            if not h:
                if _ctypes.get_last_error() == 5:
                    return None
                return False
            try:
                ok_times = get_proc_times(
                    h, ft_addr, ft_addr + 8, ft_addr + 16, ft_addr + 24
                )
            finally:
                close_handle(h)
            if not ok_times:
                return None
            creation_ft = int(ft_buf[0])
            exit_ft = int(ft_buf[1])
            if exit_ft != 0 or creation_ft == 0:
                return False
            if expected_started_at_ms is not None:
                actual_ms = (creation_ft // 10000) - 11644473600000
                if abs(actual_ms - expected_started_at_ms) > 1000:
                    return False
            return True

        cur = os.getppid()
        if cur == target_pid:
            return _verify_live_target(target_pid)

        nt_api = _WIN_NT_API
        if nt_api is None:
            class _NtQueryInformationProcess(_ctypes.CFuncPtr):
                _flags_ = _ctypes.FUNCFLAG_STDCALL | _ctypes.FUNCFLAG_USE_LASTERROR
                _argtypes_ = [uptr_cls, dword_cls, uptr_cls, dword_cls, uptr_cls]
                _restype_ = long_cls

            ntdll = dll_cls("ntdll.dll")
            nt_api = (
                _NtQueryInformationProcess(("NtQueryInformationProcess", ntdll)),
                uptr_cls * 6,
            )
            _WIN_NT_API = nt_api

        nt_query, pbi_arr_cls = nt_api
        pbi_buf = pbi_arr_cls()
        ret_len = dword_cls()
        pbi_addr = _ctypes.addressof(pbi_buf)
        pbi_size = _ctypes.sizeof(pbi_buf)
        ret_addr = _ctypes.addressof(ret_len)

        seen = {cur}
        for _ in range(16):
            if cur <= 4:
                return False
            handle = open_proc(0x1000, 0, cur)
            if not handle:
                if _ctypes.get_last_error() == 5:
                    return None
                return False
            try:
                status = nt_query(handle, 0, pbi_addr, pbi_size, ret_addr)
            finally:
                close_handle(handle)
            if status != 0:
                return None
            if (int(pbi_buf[0]) & 0xFFFFFFFF) != 259:
                return False
            nxt = int(pbi_buf[5])
            if nxt == target_pid:
                return _verify_live_target(target_pid)
            if nxt <= 0 or nxt == cur or nxt in seen:
                return False
            seen.add(nxt)
            cur = nxt
        return False
    except Exception:
        return None


def _fast_submit_no_staged(
    cli: str,
    event_name: str,
    session_id: str,
    payload: dict,
    state_dir: str,
    state_path: str,
    json_mod,
) -> str:
    """Handle UserPromptSubmit/PreInvocation when staged_active.json is absent.

    Never mutates binding fields (`binding_state`, `term_id`, `identity_mismatch_term_id`).
    Returns 'DONE', 'NOOP', or 'NEED_FULL' to delegate to hook_runtime.py.
    """
    env_tid = os.environ.get("CLI_HUB_TERM_ID", "").strip()
    env_reopen = os.environ.get("CLI_HUB_REOPEN_ID", "").strip()
    capture_scope: str | None = None
    if not os.path.isfile(state_path):
        capture_scope = _read_capture_scope_fast(json_mod)
        return "NOOP" if capture_scope == "managed" else "NEED_FULL"
    if not env_tid and not env_reopen:
        exists_ro, state_ro = _read_state_readonly_fast(state_path, json_mod)
        if not exists_ro:
            capture_scope = _read_capture_scope_fast(json_mod)
            return "NOOP" if capture_scope == "managed" else "NEED_FULL"
        if (
            isinstance(state_ro, dict)
            and type(state_ro.get("schema_version")) is int
            and state_ro.get("schema_version") != 1
        ):
            if state_ro.get("paused") is True:
                return "NOOP"
            if not _is_session_managed_fast(state_ro, cli, f"{cli}:{session_id}"):
                capture_scope = _read_capture_scope_fast(json_mod)
                if capture_scope == "managed":
                    return "NOOP"

    import time
    if os.name == "nt":
        import msvcrt
    else:  # pragma: no cover
        import fcntl

    lock_path = os.path.join(state_dir, "state.lock")
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    locked = False
    try:
        deadline = None
        attempt = 0
        while True:
            try:
                if os.name == "nt":
                    os.lseek(fd, 0, os.SEEK_SET)
                    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                else:  # pragma: no cover
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                locked = True
                break
            except OSError:
                now_m = time.monotonic()
                if deadline is None:
                    deadline = now_m + 5.0
                if now_m >= deadline:
                    return "NOOP"
                delay = min(0.05, 0.005 * (1.4 ** min(attempt, 8)))
                attempt += 1
                time.sleep(min(delay, max(0.001, deadline - now_m)))

        try:
            with open(state_path, "rb") as fh:
                state = json_mod.loads(fh.read().decode("utf-8"))
        except FileNotFoundError:
            return "NOOP"
        if not isinstance(state, dict):
            return "NOOP"
        ver = state.get("schema_version")
        if type(ver) is int and ver == 1:
            return "NEED_FULL"
        if not _validate_state_fast(state):
            return "NOOP"
        if state.get("paused") is True:
            return "NOOP"

        session_key = f"{cli}:{session_id}"
        if not _is_session_managed_fast(state, cli, session_key):
            if capture_scope is None:
                capture_scope = _read_capture_scope_fast(json_mod)
            if capture_scope == "managed":
                return "NOOP"

        # Self-heal stale paused.flag if canonical state is unpaused
        if not _SHIM_NO_PAUSED_FLAG:
            try:
                os.unlink(os.path.join(state_dir, "paused.flag"))
            except OSError:
                pass

        batches = state.get("batches", {})
        b_sess = batches.get(session_key)
        if isinstance(b_sess, dict) and b_sess.get("status") == "staged" and b_sess.get("items"):
            return "NEED_FULL"

        sessions = state.setdefault("sessions", {})
        sess = sessions.get(session_key)
        if isinstance(sess, dict) and sess.get("closed"):
            return "NEED_FULL"
        if isinstance(sess, dict) and isinstance(sess.get("term_id"), str) and sess["term_id"].strip():
            b_sterm = batches.get(f"term:{sess['term_id'].strip()}")
            if isinstance(b_sterm, dict) and b_sterm.get("status") == "staged" and b_sterm.get("items"):
                return "NEED_FULL"

        term_id = os.environ.get("CLI_HUB_TERM_ID", "").strip()
        terminals = state.get("terminals", {})
        if term_id:
            if (
                isinstance(sess, dict)
                and sess.get("binding_state") == "locked"
                and sess.get("term_id")
                and sess.get("term_id") != term_id
            ):
                return "NEED_FULL"
            b_term = batches.get(f"term:{term_id}")
            if isinstance(b_term, dict) and b_term.get("status") == "staged" and b_term.get("items"):
                return "NEED_FULL"
            term = terminals.get(term_id)
            if not isinstance(term, dict) or term.get("closed"):
                return "NEED_FULL"
            if term.get("cli") not in (None, cli):
                return "NEED_FULL"
            if term.get("binding_state") in ("pending_first_turn", "pending_reopen"):
                return "NEED_FULL"
            if term.get("binding_state") == "locked" and term.get("session_key") != session_key:
                return "NEED_FULL"
            if not (
                isinstance(sess, dict)
                and sess.get("binding_state") == "locked"
                and sess.get("term_id") == term_id
                and term.get("binding_state") == "locked"
                and term.get("session_key") == session_key
            ):
                return "NEED_FULL"
            spid = term.get("shell_pid")
            if spid is None or isinstance(spid, bool):
                return "NEED_FULL"
            try:
                spid_int = int(spid)
            except (TypeError, ValueError):
                return "NEED_FULL"
            if spid_int <= 0:
                return "NEED_FULL"
            raw_started = term.get("shell_pid_started_at_ms")
            if raw_started is None:
                expected_started_at_ms = None
            elif type(raw_started) is int and raw_started > 0:
                expected_started_at_ms = raw_started
            else:
                return "NEED_FULL"
            matched = _has_ancestor_pid_fast(spid_int, expected_started_at_ms)
            if matched is None:
                core_dir = os.path.join(
                    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "core"
                )
                proc_win_mod = _pin_core_import(core_dir, "lordofagent.proc_win")
                ancestors = proc_win_mod.toolhelp32_parent_chain()
                matched = bool(ancestors and spid_int in ancestors)
                if matched and expected_started_at_ms is not None and os.name == "nt":
                    actual_ms = proc_win_mod.get_process_start_time_ms(spid_int)
                    matched = (
                        actual_ms is not None
                        and abs(actual_ms - expected_started_at_ms) <= 1000
                    )
            if not matched:
                return "NEED_FULL"
        else:
            if isinstance(sess, dict) and sess.get("binding_state") == "locked":
                cur_tid = sess.get("term_id")
                cur_term = terminals.get(cur_tid) if cur_tid else None
                bsource = (
                    cur_term.get("binding_source") or sess.get("binding_source")
                    if isinstance(cur_term, dict)
                    else None
                )
                if (
                    not isinstance(cur_term, dict)
                    or cur_term.get("closed")
                    or cur_term.get("session_key") != session_key
                    or bsource in (None, "hub_env", "auto_pid")
                    or (
                        bsource == "manual"
                        and cli != "codex"
                        and cur_term.get("shell_pid") is not None
                    )
                ):
                    return "NEED_FULL"
            elif cli in ("claude", "agy"):
                has_pid_candidate = any(
                    isinstance(t, dict)
                    and not t.get("closed")
                    and not t.get("created_by_hub")
                    and t.get("binding_state") == "unbound"
                    and t.get("session_key") is None
                    and t.get("shell_pid") is not None
                    and not isinstance(t.get("shell_pid"), bool)
                    and t.get("cli") in (None, cli)
                    for t in terminals.values()
                )
                if has_pid_candidate:
                    return "NEED_FULL"

        tpath = (
            payload.get("transcriptPath") or payload.get("transcript_path")
            if cli == "agy"
            else payload.get("transcript_path")
        )
        tpath = tpath.strip() if isinstance(tpath, str) and tpath.strip() else None
        if (
            tpath is not None
            and isinstance(sess, dict)
            and sess.get("transcript_path") is not None
            and tpath != sess.get("transcript_path")
        ):
            return "NEED_FULL"
        now = _utc_now_iso(time)
        cwd = payload.get("cwd")
        if not (isinstance(cwd, str) and cwd.strip()):
            wsp = payload.get("workspacePaths")
            cwd = wsp[0] if isinstance(wsp, list) and wsp and isinstance(wsp[0], str) else None
        cwd = cwd.strip() if isinstance(cwd, str) and cwd.strip() else None
        turn_id = None
        if cli != "agy":
            raw_tid = payload.get("turn_id")
            if raw_tid is None:
                raw_tid = payload.get("uuid")
            turn_id = raw_tid.strip() if isinstance(raw_tid, str) and raw_tid.strip() else None

        raw_submit_prompt = (
            payload.get("lastUserInput") if cli == "agy" else payload.get("prompt")
        )
        submit_prompt_digest = _prompt_digest_fast(raw_submit_prompt)

        if not isinstance(sess, dict):
            sess = {
                "session_key": session_key,
                "cli": cli,
                "session_id": session_id,
                "label": session_id[:8],
                "transcript_path": tpath,
                "cwd": cwd,
                "term_id": None,
                "binding_state": "unbound",
                "turn_count": 0,
                "turn_id": turn_id,
                "claim_seq": 0,
                "status_seq": 0,
                "submit_seq": 0,
                "recent_submits": [],
                "completed_turn_ids": [],
                "compacted": False,
                "compacted_at": None,
                "closed": False,
                "created_at": now,
                "extra": {},
            }
            sessions[session_key] = sess
        else:
            if tpath is not None:
                sess["transcript_path"] = tpath
            if cwd is not None:
                sess["cwd"] = cwd
            if turn_id is not None:
                sess["turn_id"] = turn_id
            sess.pop("active_turn_prompt", None)
            sess.setdefault("claim_seq", 0)
            if not isinstance(sess.get("completed_turn_ids"), list):
                sess["completed_turn_ids"] = []
        is_human_interactive = False
        if not sess.get("task_id") and not sess.get("parent_session_key"):
            btid = sess.get("term_id")
            if isinstance(btid, str) and btid:
                bterm = terminals.get(btid)
                if (
                    isinstance(bterm, dict)
                    and not bterm.get("closed")
                    and bterm.get("binding_state") == "locked"
                    and bterm.get("session_key") == session_key
                ):
                    is_human_interactive = True
            if not is_human_interactive:
                rtid = sess.get("reopen_term_id")
                if isinstance(rtid, str) and rtid:
                    rterm = terminals.get(rtid)
                    if (
                        isinstance(rterm, dict)
                        and not rterm.get("closed")
                        and rterm.get("created_by_hub")
                        and rterm.get("binding_state") == "pending_reopen"
                        and rterm.get("reopen_state") == "pending"
                        and rterm.get("expected_session_key") == session_key
                    ):
                        is_human_interactive = True
        sess["active_turn_human_interactive"] = is_human_interactive
        sess["active_turn_id"] = turn_id
        sess["active_turn_number"] = int(sess.get("turn_count") or 0) + 1
        sess["active_turn_prompt_digest"] = submit_prompt_digest
        sess["status_seq"] = int(sess.get("status_seq") or 0) + 1
        cur_submit_seq = int(sess.get("submit_seq") or 0) + 1
        sess["submit_seq"] = cur_submit_seq
        recents = sess.get("recent_submits")
        if not isinstance(recents, list):
            recents = []
            sess["recent_submits"] = recents
        recents.append(
            {
                "submit_seq": cur_submit_seq,
                "prompt_digest": submit_prompt_digest,
                "turn_id": turn_id,
                "has_claim": False,
                "human_interactive": is_human_interactive,
                "completed": False,
            }
        )
        if len(recents) > 16:
            del recents[:-16]
        sess["status"] = "running"
        sess["unseen_reply"] = False
        sess["approval_pending"] = False
        sess["approval_summary"] = None
        sess["approval_since"] = None
        sess["last_event_name"] = event_name
        sess["last_event_at"] = now
        sess["updated_at"] = now

        model = payload.get("modelName") if cli == "agy" else payload.get("model")
        if isinstance(model, str) and model.strip():
            sess.setdefault("extra", {})["model"] = model.strip()
        if cli == "agy":
            rcid = payload.get("rootConversationId")
            if isinstance(rcid, str) and rcid.strip():
                sess.setdefault("extra", {})["root_conversation_id"] = rcid.strip()

        state["updated_at"] = now
        _atomic_write_json_fast(state_path, state, json_mod, time)
        return "DONE"
    except _CoreContainmentError:
        raise
    except Exception:
        return "NOOP"
    finally:
        if locked:
            try:
                if os.name == "nt":
                    os.lseek(fd, 0, os.SEEK_SET)
                    msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
                else:  # pragma: no cover
                    fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                pass
        try:
            os.close(fd)
        except OSError:
            pass


def _claude_turn_origin(payload: dict, time_mod=None) -> str | None:
    _ensure_fe_cold()
    return globals()["_claude_turn_origin"](payload, time_mod)


def run_self_test(cli: str, *, version_id: str | None = None) -> int:
    """Side-effect-free hook shim verification entry point (F7)."""
    import json as _json

    py_ver = f"{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}"
    if (sys.version_info[0], sys.version_info[1]) < (3, 11):
        _write_stdout_utf8(
            _json.dumps(
                {
                    "ok": False,
                    "self_test": True,
                    "cli": cli,
                    "python": sys.executable,
                    "python_version": py_ver,
                    "error": f"python_version_too_old: {py_ver} < 3.11",
                }
            )
            + "\n"
        )
        return 1
    core_dir = os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "core"
    )
    try:
        schema_mod = _pin_core_import(core_dir, "lordofagent.schema", _keep_finder=True)
        hook_rt_mod = _pin_core_import(
            core_dir, "lordofagent.hook_runtime", _keep_finder=True
        )
        core_ver = getattr(schema_mod, "CORE_VERSION", None)
        has_handler = callable(getattr(hook_rt_mod, "handle_hook_event", None))
        if not core_ver or not has_handler:
            raise RuntimeError("incomplete_core_payload")
    except BaseException as exc:
        _write_stdout_utf8(
            _json.dumps(
                {
                    "ok": False,
                    "self_test": True,
                    "cli": cli,
                    "python": sys.executable,
                    "python_version": py_ver,
                    "version_id": version_id,
                    "error": f"{type(exc).__name__}: {exc}",
                }
            )
            + "\n"
        )
        return 1
    finally:
        _remove_confinement_finders()

    _write_stdout_utf8(
        _json.dumps(
            {
                "ok": True,
                "self_test": True,
                "cli": cli,
                "python": sys.executable,
                "python_version": py_ver,
                "core_version": str(core_ver),
                "version_id": version_id,
            }
        )
        + "\n"
    )
    return 0


def _staged_index_targets_current_session(
    staged_path: str,
    cli: str,
    session_id: str,
    codec,
) -> bool:
    """Return True if staged_active.json might target this session/terminal (fail-safe True on uncertainty)."""
    try:
        with open(staged_path, "rb") as fh:
            raw = fh.read()
    except FileNotFoundError:
        return False
    except OSError:
        return True
    if not raw:
        return True
    try:
        obj = codec.loads(raw.decode("utf-8"))
    except Exception:
        return True
    if not isinstance(obj, dict):
        return True
    targets = obj.get("targets")
    if not isinstance(targets, dict):
        return True
    if not targets:
        return False
    session_key = f"{cli}:{session_id}"
    if session_key in targets:
        return True
    env_tid = os.environ.get("CLI_HUB_TERM_ID", "").strip()
    if env_tid and f"term:{env_tid}" in targets:
        return True
    for tkey, entry in targets.items():
        if not isinstance(entry, dict):
            return True
        e_cli = entry.get("cli")
        e_sid = entry.get("session_id")
        e_tid = entry.get("term_id")
        if e_cli == cli and e_sid == session_id:
            return True
        if env_tid and e_tid == env_tid:
            return True
        # Unbound term:* target for the same CLI without env_tid: fall back conservatively
        if not env_tid and isinstance(tkey, str) and tkey.startswith("term:") and e_cli in (None, cli):
            return True
    return False


def run_hook(cli: str, state_dir: str | None = None) -> None:
    """Fast-path hook entry dispatcher; always fail-open (exit 0, silent on error)."""
    try:
        raw = None
        if not state_dir:
            state_dir = _resolve_state_dir()
            if not os.path.isdir(state_dir):
                return
            if _is_paused_flag_fresh(state_dir):
                return

        raw = _read_stdin_utf8()
        if not raw or not raw.strip():
            return

        codec = _get_fast_json_codec()
        payload = codec.loads(raw)
        if not isinstance(payload, dict):
            return

        event_name = _extract_event_name_strict(cli, payload)
        if event_name not in _HANDLED_EVENTS:
            return
        task_id = os.environ.get("LORDOFAGENT_TASK_ID", "").strip()
        if _should_skip_early(cli, event_name, payload, task_id=task_id):
            return
        if task_id and (
            (cli == "codex" and event_name == "PostToolUse")
            or (
                cli == "agy"
                and event_name == "PreInvocation"
                and type(payload.get("invocationNum")) is int
                and payload.get("invocationNum") >= 1
            )
        ):
            if "/" not in task_id and "\\" not in task_id and ".." not in task_id and "\x00" not in task_id:
                if os.path.isfile(os.path.join(state_dir, "inbox", f"{task_id}.json")):
                    import time as _time

                    _ensure_fe_cold()
                    out_notice = globals()["_check_task_inbox_notice_fast"](
                        cli, task_id, state_dir, codec, _time
                    )
                    if out_notice is not None:
                        _write_stdout_utf8(codec.dumps(out_notice))
            return
        session_id = _extract_session_id_strict(cli, payload)

        is_submit = (
            (cli == "agy" and event_name == "PreInvocation")
            or (cli in ("claude", "codex") and event_name == "UserPromptSubmit")
        )
        if is_submit and not task_id:
            staged_path = os.path.join(state_dir, "staged_active.json")
            state_path = os.path.join(state_dir, "state.json")
            staged_for_me = (
                _staged_index_targets_current_session(staged_path, cli, session_id, codec)
                if os.path.exists(staged_path)
                else False
            )
            if not staged_for_me:
                res = _fast_submit_no_staged(
                    cli, event_name, session_id, payload, state_dir, state_path, codec
                )
                if res in ("DONE", "NOOP"):
                    return
            else:
                if not _is_managed_candidate_readonly_fast(
                    cli, session_id, state_path, codec
                ):
                    if _read_capture_scope_fast(codec) == "managed":
                        return
                if cli == "claude":
                    import time as _time

                    origin = _claude_turn_origin(payload, _time)
                    # A located record that is not human-typed (cron, subagent report, teammate
                    # message) must not claim a staged batch.
                    if origin is not None and origin != "human":
                        return
        elif not task_id:
            state_path = os.path.join(state_dir, "state.json")
            if not _is_managed_candidate_readonly_fast(
                cli, session_id, state_path, codec
            ):
                if _read_capture_scope_fast(codec) == "managed":
                    return

        core_dir = os.path.join(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "core"
        )
        try:
            hook_runtime_mod = _pin_core_import(
                core_dir, "lordofagent.hook_runtime", _keep_finder=True
            )
            out = hook_runtime_mod.handle_hook_event(cli, payload, state_dir=state_dir)
            globals()["_verify_active_confinement"](core_dir)
        except _CoreContainmentError:
            globals()["_purge_lordofagent_modules"]()
            raise
        finally:
            _remove_confinement_finders()
        if out is not None:
            _write_stdout_utf8(codec.dumps(out))
    except _CoreContainmentError:
        if _TRUSTED_VERSION_ROOT:
            if raw is not None:
                import io

                sys.stdin = io.TextIOWrapper(
                    io.BytesIO(raw.encode("utf-8")), encoding="utf-8"
                )
            raise
        return
    except BaseException as exc:
        if isinstance(exc, (BrokenPipeError, OSError)):
            _silence_broken_stdout()
        return
