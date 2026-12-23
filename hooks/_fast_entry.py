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


# Cold confinement helpers compressed out of the hot -S import bytecode path;
# decompressed once on fallback or direct confinement API access.
_FE_COLD_B85 = (
    'c-qZ9%WmXIa`*a*92zi4ZHZm#nV#+uR<qEfG}CB}q?Od$yXbBZ6pJNs#46GxOOKUhz&9J%gHJx$fcFdRlTSAMGsa+V{sl+mg'
    'PF<9WR?0cyM5>`l9`c_5s?v*5s}%GbV{PUZsH~?uKY4?E;mWtR6}wT&zoqHRh#6zD01?*<gl2hWQ+b2ko9lX*P8<Zf12u!{l'
    'GtU18s{sq@XF>fPPDFleBDzzn|slVbSati}_?+RRxR)kK21$l_pJ5-O+b}gjc1_qMFmuR5(Ycw4u>%KhA5`Fq@K#6mV!Nzix'
    ')atD9&FV@LQVJ6|+u?G4E&Ab(Aw{g(&hX#4E!<mJxmvvG7XKHfe#9Y@DUFAvXpMwrfUu5}Xv=vgsI0o172cs_zZ0t4D)3tvC'
    'Q*Zt@U%9E@nXVoG#TDQ<fU#Wwr{U|_p$Bj|jk$=L027|!_#UZPsDlOxxPNSlV@@%dMM$38&&jAPEI5rKly6vVgu{++1!s23b'
    '3xhu+TK=bCb^w%!c8?DCUmlM4qSK?-C%fb5;Aneqd=l**obpv5$dwfHX*N$MQC%#mB#rVSo}^Wj<h9S|evudFaZY+b3Lf^23'
    'T%~&jkceaMb+?s^6WgE#mOaLQr!*OHc1}WHGt(fo>CMKD2BeJW5^od>ST>N-19t-wOB9a`5j?XCCz2rkn6O{rde8(qRK9^IR'
    'UaXaW<c&^M=Ip37MzR0$3GK>L)i<2D~6)d6$F$a-fYti5g||tcfCD`$A<U&8I^$UF7*Zo~2w_DS8X02`Ft6FM<j1X(JB%^u4'
    'FSqr$Ayv>j$q0)>LGMMR9q1`Disg%KMa1cd!CCkEmP0y9Z{%RB-T4b&aH3Hf4+4MN)+E$KRlvpOX&DO>51@vY6M(()L8$+W1'
    '*eGB)2B=LM+G~^OkmZ#)ijQ-#aov`rxR!bjiGYh?{Btl9OJ}V>)u2qE565H&iDI6F5!-xvwomi0w*B1jyqMOjU!hz*drMpso'
    'DJ@A{<M$OtPigZlZ0%-~Nf3tX`5mqdg(#D_iCg4Nl)3Js%{hps;3B3#91;nlh0(9$tV%=Gw|)9-FyNZUwh9>yQI{k|nNCPqr'
    'R(W!nk<^EfT`To;S97m6A!+kn3B!r7oc;hNimHt09v?4nu4HT0{pI_uT&;z#6UX<<&0y?#mS7FTi4LFDOD&41KQOnKChXQF+'
    'YJ?%RAqiYEd^}6{@0W<agbXVy!J|h_X{1m>EcFTj2@+_0`XTr6;_O=0!DAy5eIJ*G&6_s{jDjOtV`dj~d*tg85{n@4b8X#0$'
    'tTaFjYN9dkem*f0?<@Vh=Od=uF4!VfmYM5mPyE3YmrwEeNj<|c8#lTf723rt8$X{`+B=&nyl1^TG@tW0MEEel>2N~`0ngqT<'
    'dEg0P>El1Q?NI|e{U~W2%o?3$xTx7YS(5)2H=h>X<48U1B=<Qdk<u}O=;5?>g19g|Sx)l|ZT&BsDN=|P7*&FG-tl_J_S->tR'
    '0z&h>7ayLg31}s?1k!AEhPPuWoCYG<m_+?G@B-QaU~dywO?{II!O=T(eSGSNSgok(kxacGipc_e4XW<%TPz=d5_OSZgMBC#O'
    '`XBUiVsSVpPS^q#qOcw)~VCOY4{4EYzhNh)}E<$bx!az%@)TcxSzW>F@9Ke`ieBQT-C8MX``u<Uea`QgdF*2B9Wq%p>=Wvzc'
    '{tjIjlx3?$opmmDS6=Nrcy`&LNpRYT@eked4g`la7}+aaxs$Zc21kZ+0~yWxD`oF)_$y_Swo~X`ceiCgoAwWgKqfJmh}DnVZ'
    '&0jLzV4o&q)<F6x|2bH|Kzx5z!^j`#DC3%+Nrt|e~HP|hw{pbJac-@d!KgdI*NSj5{p1qi+cRxy#CTx1h19!t1SFD#URXbzT'
    'B(A<V*YUmT@G^7*^Fwla8Fv<Dx_`@g<2!EE<HEd>JS9UkUNZAm{%7bpC1Shmv0r`GLnW&$GTD#KT!g#pMq;vr3=my*-9HQ|S'
    '4*a<oJIR=h0#uXBk7F-eC=Bb4V`sW!6XxeDI&@3<9hk;I3oTH4AU4<{5T%874Bw5fwhY7oL~x#{0SelI8s0`i{R9S8MstJ!l'
    'Iu7JinGb^FxtHs@{6j^vye+iBF@d7a{+xc+B~+n(h5>$;+zLIuv=m?;=(z`yM%dhLnDOge8M!K7nXNk@OdUY1IL$~rzFOhsb'
    'Ck%-l~%{x4L4f^Z9i5K8DXDf#}PG>P&4cz9VrhH9lY;6k&=6-H7384!YJ2y<TV6&+EV{d^B8F;o9)M%u*(bI3FXP)JM2Mjp{'
    'N@IuT_SrydfR@I~5e(X^eWebl(J7T#$038IBcHMM2v*>gMEo?7fM#b#RXk=`aO(rBUU)H_Mn;i-z}BFRC{^CGzdD$=O6j7{q'
    'tm)mno5SDRLecRpZYpE$C-n>fErDqkHp(S+{F#WkI9K|2DEvA7hk+9WaxF!3M##M4D;`46}tlt}f6l>~&_BYa29S5XAr6fhI'
    '%(DhmsTaK6T;F(a?UaCk(nRO-xZN5ZAn1wNcPT4?_o=5IQi<*+=5{JsK-edZ5|4}Fj(|BZ9RiCZuecVpqwZJGS8f;|<k9I$@'
    'a3F47j$||7}yN-)eG8>zBb&A<w>M|R`OY|#>WmL!niEKvNIU=9>O1xo!sQ?BjwZ^&&uXbqm!ZEbe#a|9wfz<zdeTDEXfi|%O'
    'Gunf~+tNhM!NNJ6A262{Uk70SC<Eupl#L`Eay}oB^_SsOJegQ{sNkmMqo)EQZ8m@4X?bJL#foiXn2O1L88qR8SIQfYuW}s?m'
    '`z3uV!;q1mc&HD_&XUxlYSC%$*S$ns{LPQ#m4#qU%43#kCUW|DTy*QePuujukKG+_y{AJ#P(SUAO<Np0b&TOvU`2fKkEv^#J'
    'ptQY4@Y9cP3f?0K!-Lx0qT-c=(T10t9>q+n*AA1A?$I2Cr`;zI8)P7U%ScI%3;V&_B%$B%ws@{reb5sn_3FWFEebWd)d))-U'
    'ix1OSgB2COYqq8VfG@r3|1lPv&U1-7Bx`ig{p_pYF%)mei(a-AAc}^S%R|(nY$2K!I0-22bRu#^wwyk+8hmhR!g4RTeFJ#Ld'
    '46Z<Z=}F@%~O@mitE&pT?dNk(QYl9|90~|dN^|6fhyNilxnSg|AtWLdD!)M?tH&p<->5c?)7Chi!K&%H8H!fU+>#0Ib2tHZW'
    ')nb=_ng;l?<#_E<lOfQ&Z8)m;vWClU^$nUw5B1WQQh>fyv?!=#o~AKN8{}s3jw!EQ*n^Tz~@-DO-_<=?g=MP&(jKM7J-f`cS'
    'viVOe{9XWO>yZghwOX5~$-GE7(&r7r*omxRxSYayx=FqlcLK-5%e>TCRMgB1$z*B&DRR@t)3iKJgU=t_xV167_dwq?}q=9qq'
    'N6aJqi#m_ZDi=)a<W%v#=`$X<z0zSJukt4#{1__sBvt^H#1ZWmzcUxG9er>5NDbYhY5${@wE86C|1>Y@(;lhECTU^92eW;iv'
    'Mv|~j+^n@vtH_GlVPLNS;VuGO!J3)!*?I>_2{eP%zP9P4Fl*8oh?O4Ibg88!Dv6sO&3Q#MrF5?(*=B+0)U)MVr!n~O6D+R7V'
    'aS4-3{@IAtyH}%3DLo9h8qH9X9vyD;<C!@NNnx6;#T#Er9#K_YAJNxuVn+mgRPRCe*BrVg4lxz63IQ7m_1?%GmiDlg@xemJW'
    'O{TIrm4HF4UuDA_dT0U5rNh)LDwzmPJOOfhxP*EU+~;Xyc6lX5W>p%%zXq!I@l}XbD_I@quxT=blzb-r6@YEIH}milBx)vMM'
    '`n3C`NdW@deLVUVEo6}!5f=!%PQ)+HE2I=E!eRD->lv?sxzZM8a0HqA>b%M(mBorSSZg`*4GDB7BZ>{|21Q^kCjtQ=@q8<OZ'
    'MP0L6eXVB`2+WP5Zj4)A<HTKJrCci_iE#QMX*6`+K($wX^J@Str)~JrS9M?}YDXwWbb=Nc140UvN^7`~_ychjud~*8o=rB4t'
    'Iy%#`#Jvruf_M5IUG?NrS3;Qv!WRj2q#x_|;w%FlM(d-fKwWN!;iC5xZ%gONlF(RMgG?LHJUnjbWG#!<PsY4)7_&7WTx}@K3'
    'TrIRlcAcEAk0%{k8nX&Sd@lSO(S2XuR>GfsBdU`+@+C)Gi?@+IA$yg7>r4ql?@;0dVSbzxdWkk2(CG`ADty&#sPqjDA$)I<m'
    '%R}EfrT(yR&xqGYgPTt;cN09#rw^IAkKep;pSTd>lc`!6i2nMso0!;kVy^2$HoH=UtLKjpuCJ^1gM=OA%1hlT%fRW}mtdOal'
    'Wbt&p_rr1eXu1a;L~RR%_qrtQ9^OQh+p;E};>zDT<e<f&5Vt8YuI(%6r#0Jp6W?ab6@$jK_Qfn}f)TM2cUD@l-@g*<tWzFm`'
    'R`}i3{Tc2`gM&UiyWkk@9y<F=VvavjGwcH==V#~+5_kyn6o<CcnxEPK`@JT%>uq?6ns67qy<OjAY6mjUy9g|)yu-nFTHN}M7'
    'SJTbx7su3ByjO|y(s-!#2%Ua-)Ch@fsdx_UU|@P%+FS?LT{9PGD$Kxdb>YEk(B>orAKrb`Mnn(0D7y_Yk_-<_t74|&MB-@!='
    'AO~rGm65Xm1-)qBS{}(T?f{r5LcPnzC@=-Z}Nd}g=#$Gi>Fen;wqg-bu$6;+l}{Y(l<%3=L-<(DYuRVsAAM8{QVH$9Yt?Wjt'
    '&og7q|<zu*af&>Pv7#vJv#>z@Sf(7kJvD?G&s)=`yZs%as_wPc~hgM|Tq54d`2-Ofdlg*zy+5bp3_5@?e~}^jtlsX#^l%_)U'
    '7-$O>c!h0hmLweq6H6R?6$Q<_85>n}hSu#+>^1Rq0+3`HQM^Gba&tH5YG%@_5h9}L{ZQW7f#aNug9!V_1H>`;k2&dQWuIKo}'
    '3A^A<5FVgOfBQ8l5v_|6==h^SmXj-$xa~0p1r-5jO#(j(r_lD3fWG<rSKi9^E7u*P9jgDsH-@%_>y?giiaQEFikA^|@?@ylm'
    '>Ir;&qS}8Pn0EBQBdy=Q*ko=a^^C00U4Xkl>$hKRwvlRu3T;`b^yc8LUk9#f@+YS=fiJXpL0h_waey{aO`UvtApSPGEM`~?c'
    'OA{*a;v?`re#LTeOzdfRmB`9z#F%=f;uDoCBrhl!TkD+nhkIFXm9-6==-A|#$L-y#leBbihHB*UDDv1dQe@F;Gn#}^Uzm>Hu'
    '~bY*4(c2wgm7C@J;<|Vb2wUUh{LXNDM8Q<BM6mJ{_MNpB&*8DU9pl1DjaTx$&iSNY%h6C6upsR6%KDs9_tOVu++dGJG^?){z'
    'vtF;H8A9t)`eNTw)!H8ogS6$z6VO&$yu16(h#@ks)(7D!tdC3^%4qZLFbJ>~PjHE#=S0H%>ZUh~6NMK%ZL0<0fA=CH?!@6c)'
    '6gpG6342iK?<mEq}=k28pY_7>JMNz;ZGw=hdEUnkbIrx1S71junCa$k)f_eij;1pHidRf$2lU>t*24G6+w8r>k9WsA*d=1-j'
    'kOJbf0Y>4*^A{m(x1N3p`=x7Gh}Ym_fCj-Iu)!DOM%Pd2aD>l=R$!eMyq*N@?Gsjyg|+2%0_<y8^(~4R?yFgJ<(HDx-#%&QG'
    '$c2dDL9}t9~2R1svH&LqI?1>XEEcr(UD^ivH3b1u`2Q$=WiQ1CO1WOMN0w^i%<}m8Ejr2%%{X;u>-}ba~kDL5spHiooh%QbZ'
    '7AeZ8&)4X(mb;2EOT8IGn-qQRs17Hk8GpQlN?r+0sIk?Fn^gwrmKl>?~vSn210hT&V|AN5>vL!?!^pi3jb?ALRKV78VNFN|%'
    'kbcu{B8TEe6oO*1g5(p;bcecyt2({|EQ%h0axy0fgRo2X7N&`hN{uh?feqDTF9^j@#{;mz9vQ>p_YR+ZFBNggjIuu+7*5v!%'
    '^YNRHcrMPp^47hd^9juunR(@MdNpqRfO2n+e*xoJ$PZ0bNb{2Vh5jQN;jhn_$jh4v8B@-cSVx<$QH!2rCAa?;O8o_&73Zq3K'
    'Vw-ShDoGE6smSvsTjzA&rq);sO5#mv_*ISgh;Kb%AI{+plA)V}!xo7x@dNojh~B(Bj9wicy*Z5bj}Gt(q3z?BqA)Vr-QN9vy'
    'vM&E9PMr&z~|#=Z~JV!a}(RuyttXuD$_iQ%aUH56eZ1Fnbyp<b?#%c4Lc-#16nS<W04p>jI1(^%M96N8$$IIu$i^io?oA|m*'
    '<wKQB>yzP&-2R&5PJwUEZ)$<7(V*#14q*XHwlqb6EW+zXxnfOfbZ2pboP0Dz5H)OJTP_`_0kGo-g`Dr$D7V-Q5Fz*n(i#3g_'
    'Y-cvff!M~B}%9$0P%_UjKr?bmi_JHI;{KOWeQ9oU=Q@3&7L4{gzb7QH?`J3*GwsnYEthLYmj8tfkVmONcs`|>GU%ZyQa@9$o'
    '}+@tfNmw@39vPL$()*DUp_@Y+CVjuRG`v=?KMW<(buwV{A9~+;*<&O@wPtV3DCr2k%0-S#TUD~|DRlE<&HLZ@RisW#1_ZRcz'
    '*m_MKLkEe$ewhv8>VoM3%#ct54f*7UL_Fd@=HV;!4+N>HBw8`wEzZE<{2`s~V}$cFq1=z0ymF|!d|<JIv48XDLCZq3zamT-f'
    '}9<ovfeIB6mn>MzrV5b<<sXco~?hqzq7sm)&B1O`Zs&eo~=LMc`<&zzwzw(=$nlPT@)`C8MTa3Zq3xd==R04A^iRHIsU!#CH'
    '}p?F|@SX*~V{Q@7uoZ?&G(wtlz%b!*9>%D9?BB?-yhGoA%jY???FeH=S|2hr2G*JcsqUMU}tr@#k=o=beK>MV>0{=#!<@mD1'
    ')4_GhUb7_(O<<?L(H_iV4hf8f}HH)BH5*9h#S)o18SXJGBwO0e(c{3o=(a<rz)*?dj4tK~h)&v4)_)N*+zKrzX=`Z5Bq3KJ{'
    'Q6lOCd9M78}S(FVuBmx`9<TB<zanOjxT@g+jd4Q%YKrDLsBZ<u=`kibfol#<8$CC-Hyt<hB0)B@+AiZCWMxA%VC9pVBfi0DS'
    '-&phscK@Pfc#Q$oo>)AXB$&$=TVy15iyV$cA@#d|p69v|)5uQFk@_{qRItbA1Dk1U-u#z<<mbeyqPKnet!RL)Wg`b6W`QEkh'
    '89mo+rcA{f$p{-l=|A5{J=Ptiz{5rTddSTyDjy!GPzVT3AesUs~I8)Tk<Bk1j~Z~hq@^$=G5b7wm0m=r)UWTEQ71`Zb)V|{!'
    '7ne%77<RuCS-V<392sqFdB-62(n4gZ<M`>2XtGEkGsuh{v8DNuG(;{HMLOx^<6lupQQ$!Q^Q0g-=Ak@ryT85}A6i8NUuGMS>'
    '-T4#pD2@iKZh5H1%EE9f3a^Uv<ubc!{LVjT=6i-R|pm(d!>p4BQX7%x?1O4fom#p(c5Vm^DO8QhFtL(Q9fi`RggRSZnRs5^n'
    'jhFd{Hbf<C6*Z`o0d`vy3%sU(Rwkv|IT`r;bvFrhtMH@bK)WL25Y1H{9n?EuHA-Z)P4Ng<!mkK#-Kulo;mR~-Ncug|sL71(f'
    'nI!~dsE{OB+3g2w#W|M}WwD6d#TP7h;W!6uVO%?xq*<U|GUkF8H{%P?+-$K&ES^#e0kT$gOK@t?g@%UDYhQj{7t)8zXG8lB1'
    '^O`8LV2xrt>Y<ha(-Ui(s(Enb1ZgLE0i&s9%U2lE-NkMrWNEM>b%E5DXQ_F(4>a#3#K6*pTf}H>vl9UKKA^l5p0(Ff)YzYze'
    'z+)A4HmV5-BPkgzxR#jxr=u@1CRf5dK&f^A?PV2}_JHXfGZdF=5%b8xuBir1a)0HPULfFly^Lwc2yHx+$izGR5dQ$TFQ1#Rg'
    'cN;hBFF8nA9$To&^fujv6TvB1(>ly?*ww9%T>u-<t8i}%0({ck`0%RiEPt?L8%>0kf&(?9>mPyhK3KmGl`|KET8;ZOhbPk;L'
    '3AIRn6oF#Y|bJ_~tJfnHY_~Onp=5??CM+Vs(i{DS1w5+{N<*b+Zb8lTzUVT?L>Ffts*P!H}<Gu4BiP4lz)_sk>hi7OpWZ4Ur'
    'fu`rwp`BI(IPC9qmCYyE#o%5~#|QhThe7`v84-Bs@`fcLmvQH^D6US+G|8q}a<pj5MPnrjZ8ye5+ac(2oZN9yH)mi-Ue~s1d'
    'EiZF=$ghk)()q)je{=_oe5ah0=wAEu@rcjXr><UR#fOvBn(w0%M%QfG~pdYbber8Je;UB4~Msmpwtfqf%~)|%l($|qK0*bQ6'
    'BW=>r1Kima0&$2A9~5)@;bMr0lJjVZA7XULPVGI&k3|j;wBAGhL$p!2(EF8c6-?h91qC;D1xX(2^jBjLKRjkAbq>0wZ7#*$%'
    '@^8EiPKFPJO9`mn6&jA?+{nK~6chqMTI$q-yWYUfjDtfZJ#3~($um9-pwR<g?QnxvRRujn?!3j{;Vlcvh3{ixvrm}Xd>No!('
    'sDzqOtIY2A~Mby4p3`$?{w??If*yP=cnX4Fdy+(x^w@NzPg!(YB_v#M7*`-&!)M?{)s#%bR@%&CsOXZ6uB0v+Y)X***q6~Yh'
    'ws>z~+|x#=2Nikk409_roW*@U)WBZzV<f|7^>tD;1GA8if1f7vCKsozL5X&}D#Hb%ze8-wB}OX+Z9(u#(A|^q_8DkO`f#%M='
    '441l#n&SqN8=X=s#p4Vs!iibp2<7>TN*bFR&c=U(b8*|tv9Rn(XF$W1H{rR9}84RbWW$^@vG=`d}cr9%BW4rlg%$^H~#A2Rd'
    'l#>u=`3YbX|TQ9c52AMSv6<dp<bYeHD#=3xrjk4|f9F9ZZbE)-98H9MyHeMeZhG$Bx^7ZV$s*0g_zIv&6UVqFN62-aM%AnGN'
    's@@+=(LuZqIY-)^;CdUsn!fR7E9$9FK&3<P@=jxZSzjz-VO8u2&6ugKaO{lZ0TNL~biIWr-Ezkn^D`QIW5+R(hZkI?9tAPVs'
    '<4msKw$|<k2Ingpnr_AEEft4w%meZ@w!B)gInObhU<2IODS9(oS?N8~UkBJ|I@XlTX><$~c$ZDEUtA%!T=T_Qjp&b_u*etYb'
    '2%DAeSn7|r(z>V3F*Yo<3&qxy(L2QG#NL9@c&}eU*|q}1wu#nFw2_8R#OM?gzLMFumdCbGtfWTb;khWJpW4`}Z56=SN3r?%X'
    'x66bnbS1JN*T4K>zXyzmfKm4Uhe-fO=*RR7N5chmbXWmh{I@|KJ)YjiR<KKD|mJZ!LTTeI9ptj9#@L@)2o{Cjhnt~m`*br18'
    '4j$_zqdw>QKJ%iCd}1KMI=7)EKrXrnB|8tr(Q*w|0qsPtAzJBrqo&u1tc&O)<+7en<nuLFUGU=`pqmY?ZoE!M!{V1FHuVH|K'
    'N^I1ltNTm2X7y}UmBq~6Qx!{AY#M|+OPb)bkH4w{;I5i3Xv?*9QA)G;O'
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
