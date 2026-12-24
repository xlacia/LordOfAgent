"""Unified background delegation dispatcher for LordOfAgent."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import subprocess
import sys
import time
from typing import Any, Callable, Mapping, Sequence

from .accounts import usage_home_key
from .config import load_config_bundle, resolve_auto_handover
from .isolation import cleanup_isolated_tree, prepare_isolated_tree
from .platform import PlatformBackend, get_platform
from .execution import (
    ForbiddenModelError,
    PermissionWideningError,
    build_execution_plan,
    get_env_ci,
    is_claude_executable_path,
    pop_env_ci,
    resolve_agy_home_and_isolation,
    resolve_codex_home,
    resolve_executors_dir,
    resolve_real_home,
    resolve_task_dir,
    set_env_ci,
    strip_claude_from_path,
)
from .policy import (
    CallerIdentity,
    PolicyDeniedError,
    PolicyError,
    PolicyNoteOnlyError,
    ReviewerEscalationError,
    canonical_policy_cli,
    canonicalize_target_entry,
    check_reviewer_non_escalation,
    compute_content_digest,
    compute_operation_digest,
    evaluate_policy,
    resolve_bound_target_entry,
    resolve_caller,
)
from .proc_win import get_process_start_time_ms, toolhelp32_parent_chain
from .roster import (
    ClaudeForbiddenError,
    is_claude_forbidden_name,
    resolve_target,
)
from .schema import (
    ACTIVE_TASK_STATUSES,
    CORE_VERSION,
    NOTE_ONLY_TASK_CLI,
    NOTE_TASK_CLI,
    is_note_task_cli,
    make_session_key,
    make_task_id,
    make_work_id,
    parse_session_key,
    utc_now_iso,
    validate_task_role,
)
from .state import StateStore
from .tasks import (
    _append_owner_event_in_state,
    _format_iso_utc,
    _parse_iso_utc,
    _first_title_line,
    _resolve_parent_in_state,
    _trim_excerpt,
    check_writer,
    finish_task,
    mark_task_unread_in_state,
    normalize_cli_home,
    normalize_owner_ref,
    parse_duration_seconds,
    register_task,
    release_writer_reservation_in_state,
    request_handover,
    reserve_session_writer_in_state,
    resolve_work_or_round_id,
)

_STRIPPED_CHILD_ENV_UPPER = frozenset(
    {
        "CLI_HUB_TERM_ID",
        "CLI_HUB_REOPEN_ID",
        "LORDOFAGENT_TERM_ID",
        "LORDOFAGENT_TASK_ID",
        "LORDOFAGENT_UI_AUTH_URL",
        "LORDOFAGENT_UI_AUTH_TOKEN",
        "LORDOFAGENT_WRAPPER_TOKEN",
        "LORDOFAGENT_EXECUTION_GENERATION",
        "LORDOFAGENT_PINNED_HOME",
        "LORDOFAGENT_PINNED_HOME_KEY",
    }
)


def _detect_runtime_root_and_version(path: Path | None) -> tuple[Path | None, str | None]:
    """Detect (<runtime_dir>, <version_id>) if path lies inside <runtime_dir>/versions/<vid>/..."""
    if path is None:
        return None, None
    try:
        cur = path.resolve()
    except OSError:
        cur = Path(os.path.abspath(str(path)))
    for node in (cur, *cur.parents):
        parent = node.parent
        if parent.name == "versions" and parent.parent != parent:
            rt_root = parent.parent
            if (rt_root / "core" / "hub.py").is_file() or (rt_root / "current.json").is_file():
                return rt_root, node.name
    return None, None


def _kill_pid_tree_best_effort(pid: int) -> None:
    """Terminate a freshly-spawned wrapper PID tree if cancelled during spawn (R1)."""
    if type(pid) is not int or pid <= 0:
        return
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill.exe", "/PID", str(pid), "/T", "/F"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=8,
                check=False,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            return
        except (OSError, subprocess.SubprocessError):
            pass
    try:
        os.kill(pid, 15)
    except OSError:
        pass


def _build_pinned_account(
    cli: str,
    plan: Mapping[str, Any],
    effective_cli_home: str | None,
) -> dict[str, Any]:
    hkey = usage_home_key(cli, effective_cli_home) if effective_cli_home else None
    return {
        "cli": cli,
        "home": effective_cli_home,
        "home_key": hkey,
        "executable": plan.get("executable"),
        "for_delegation": True,
    }


def _get_env_ci(env_map: Mapping[str, str], name: str) -> str | None:
    return get_env_ci(env_map, name)


def _pop_env_ci(env_dict: dict[str, str], name: str) -> None:
    pop_env_ci(env_dict, name)


def _set_env_ci(env_dict: dict[str, str], name: str, value: str) -> None:
    set_env_ci(env_dict, name, value)


def _strip_claude_from_path(raw_path: str) -> str:
    return strip_claude_from_path(raw_path)


def _resolve_real_home(env_map: Mapping[str, str]) -> Path:
    return resolve_real_home(env_map)


def _resolve_wrapper_dir(env_map: Mapping[str, str]) -> Path:
    return resolve_executors_dir(env_map)


def _is_claude_wrapper_path(path: Path) -> bool:
    return is_claude_executable_path(path)


def _card_exists(state: Mapping[str, Any], card_id: str) -> bool:
    cards = state.get("cards", [])
    if not isinstance(cards, list):
        return False
    return any(
        isinstance(c, Mapping) and c.get("card_id") == card_id for c in cards
    )


def _resolve_agy_home_for_launch(
    env_map: Mapping[str, str],
    *,
    resume_sid: str | None,
    explicit_cli_home: str | Path | None,
    config_dir: str | Path | None = None,
) -> str | None:
    bundle = load_config_bundle(config_dir=config_dir)
    effective, _ = resolve_agy_home_and_isolation(
        bundle["profile"],
        env_map,
        resume_sid=resume_sid,
        explicit_cli_home=explicit_cli_home,
    )
    return normalize_cli_home("agy", cli_home=effective)


def _resolve_codex_home_for_launch(
    env_map: Mapping[str, str],
    *,
    explicit_cli_home: str | Path | None,
    config_dir: str | Path | None = None,
) -> str | None:
    bundle = load_config_bundle(config_dir=config_dir)
    effective = resolve_codex_home(
        bundle["profile"],
        env_map,
        explicit_cli_home=explicit_cli_home,
    )
    return normalize_cli_home("codex", cli_home=effective)


def _build_child_env(
    env_map: Mapping[str, str],
    *,
    task_id: str,
    state_dir: Path,
    codex_home: str | None = None,
    python_exe: str | None = None,
    node_exe: str | None = None,
    cli: str | None = None,
    cli_exe: str | None = None,
    config_dir: str | Path | None = None,
    wrapper_token: str | None = None,
    execution_generation: str | None = None,
    pinned_home: str | None = None,
    pinned_home_key: str | None = None,
) -> dict[str, str]:
    child_env: dict[str, str] = {}
    raw_path = ""
    for k, v in env_map.items():
        up = k.upper()
        if up in _STRIPPED_CHILD_ENV_UPPER or up == "LORDOFAGENT_PRESET_TASK_ID":
            continue
        if up == "PATH":
            raw_path = v
            continue
        child_env[k] = v

    child_env["PATH"] = _strip_claude_from_path(raw_path)
    _set_env_ci(child_env, "LORDOFAGENT_PRESET_TASK_ID", task_id)
    _set_env_ci(child_env, "LORDOFAGENT_STATE_DIR", str(state_dir))
    _set_env_ci(child_env, "LORDOFAGENT_PYTHON", python_exe or sys.executable)
    if wrapper_token and str(wrapper_token).strip():
        _set_env_ci(child_env, "LORDOFAGENT_WRAPPER_TOKEN", str(wrapper_token).strip())
    if execution_generation and str(execution_generation).strip():
        _set_env_ci(
            child_env,
            "LORDOFAGENT_EXECUTION_GENERATION",
            str(execution_generation).strip(),
        )
    if pinned_home and str(pinned_home).strip():
        _set_env_ci(child_env, "LORDOFAGENT_PINNED_HOME", str(pinned_home).strip())
    if pinned_home_key and str(pinned_home_key).strip():
        _set_env_ci(
            child_env, "LORDOFAGENT_PINNED_HOME_KEY", str(pinned_home_key).strip()
        )
    if node_exe and str(node_exe).strip():
        _set_env_ci(child_env, "LORDOFAGENT_NODE_EXE", str(node_exe).strip())
    if cli == "codex" and cli_exe and str(cli_exe).strip():
        _set_env_ci(child_env, "LORDOFAGENT_CODEX_EXE", str(cli_exe).strip())
    elif cli == "agy" and cli_exe and str(cli_exe).strip():
        _set_env_ci(child_env, "LORDOFAGENT_AGY_EXE", str(cli_exe).strip())
    _set_env_ci(child_env, "PYTHONUTF8", "1")
    _set_env_ci(child_env, "PYTHONIOENCODING", "utf-8")

    if config_dir is not None and str(config_dir).strip():
        _set_env_ci(
            child_env,
            "LORDOFAGENT_CONFIG_DIR",
            str(Path(config_dir).expanduser().resolve()),
        )

    # F0: Always resolve to the stable runtime shim (<runtime>/core/hub.py) instead of a versioned path
    existing_hub_raw = (_get_env_ci(child_env, "LORDOFAGENT_CORE_HUB_PATH") or "").strip()
    existing_rt_raw = (_get_env_ci(child_env, "LORDOFAGENT_RUNTIME_DIR") or "").strip()
    if existing_hub_raw:
        hub_rt, _ = _detect_runtime_root_and_version(Path(existing_hub_raw))
        if hub_rt is not None and (hub_rt / "core" / "hub.py").is_file():
            _set_env_ci(child_env, "LORDOFAGENT_RUNTIME_DIR", str(hub_rt))
            _set_env_ci(child_env, "LORDOFAGENT_CORE_HUB_PATH", str(hub_rt / "core" / "hub.py"))
    elif not existing_rt_raw:
        self_rt, _ = _detect_runtime_root_and_version(Path(__file__))
        if self_rt is not None and (self_rt / "core" / "hub.py").is_file():
            _set_env_ci(child_env, "LORDOFAGENT_RUNTIME_DIR", str(self_rt))
            _set_env_ci(child_env, "LORDOFAGENT_CORE_HUB_PATH", str(self_rt / "core" / "hub.py"))
        else:
            active_hub = Path(__file__).resolve().parent.parent / "hub.py"
            _set_env_ci(child_env, "LORDOFAGENT_CORE_HUB_PATH", str(active_hub))

    if codex_home:
        _set_env_ci(child_env, "CODEX_HOME", codex_home)

    return child_env


def _resolve_brief_input(
    *,
    brief_text: str | None,
    brief_file: str | Path | None,
) -> str:
    if brief_file is not None and brief_text is not None:
        raise ValueError("Specify at most one of --brief-file or --brief-text")
    if brief_file is not None:
        p = Path(str(brief_file).strip()).expanduser()
        if not p.is_file():
            raise ValueError(f"Brief file not found: {brief_file}")
        raw = p.read_text(encoding="utf-8-sig", errors="replace")
    elif brief_text is not None:
        raw = str(brief_text)
    else:
        raise ValueError("Provide either --brief-file or --brief-text")
    clean = raw.strip()
    if not clean:
        raise ValueError("Brief must not be empty")
    return raw


def _build_snapshot_target(
    snapshot: Mapping[str, Any], fallback_nickname: str
) -> dict[str, Any] | None:
    snap_cli = str(snapshot.get("cli") or "").strip().lower()
    if snap_cli not in ("codex", "agy"):
        return None
    snap_nick = str(snapshot.get("nickname") or "").strip() or fallback_nickname
    raw_model = snapshot.get("resolvedModel")
    snap_model = (
        str(raw_model).strip()
        if isinstance(raw_model, str) and raw_model.strip()
        else None
    )
    if snap_model is not None and is_claude_forbidden_name(snap_model):
        raise ClaudeForbiddenError(
            f"Target model {snap_model!r} is forbidden: Claude execution targets are disallowed"
        )
    raw_effort = snapshot.get("effort")
    snap_effort = (
        str(raw_effort).strip().lower()
        if isinstance(raw_effort, str) and raw_effort.strip()
        else None
    )
    return {
        "canonical": snap_nick,
        "nickname": snap_nick,
        "aliases": [snap_nick],
        "kind": "launch",
        "cli": snap_cli,
        "model": snap_model,
        "effort": snap_effort,
        "default_effort": snap_effort,
        "allowed_efforts": [snap_effort] if snap_effort else [],
        "never_launch": False,
    }


def _find_task_for_session_or_sid(
    state: Mapping[str, Any],
    *,
    cli: str,
    sid_or_key: str | None,
) -> tuple[str | None, str | None]:
    if not sid_or_key:
        return None, None
    raw = sid_or_key.strip()
    if not raw:
        return None, None
    tasks = state.get("tasks", {})
    if isinstance(tasks, Mapping) and raw in tasks:
        rec = tasks[raw]
        skey = rec.get("session_key") if isinstance(rec, Mapping) else None
        return raw, (str(skey) if isinstance(skey, str) and skey else None)

    sess_key = raw if ":" in raw else f"{cli}:{raw}"
    if isinstance(tasks, Mapping):
        matches = [
            t
            for t in tasks.values()
            if isinstance(t, Mapping)
            and (
                t.get("session_key") == sess_key
                or t.get("session_key") == raw
                or t.get("native_session_id") == raw
            )
        ]
        if matches:
            matches.sort(
                key=lambda t: (
                    1 if t.get("status") in {"queued", "running"} else 0,
                    str(t.get("updated_at") or t.get("created_at") or ""),
                ),
                reverse=True,
            )
            tid = matches[0].get("task_id")
            if isinstance(tid, str) and tid:
                return tid, sess_key
    return None, sess_key


def _spawn_round_wrapper(
    ps_args: Sequence[str],
    *,
    task_dir: Path,
    child_env: Mapping[str, str],
    cwd_path: Path,
) -> subprocess.Popen[bytes]:
    """Spawn detached wrapper process, trying Windows CREATE_BREAKAWAY_FROM_JOB with AccessDenied fallback."""
    stdout_log = task_dir / "wrapper_stdout.log"
    stderr_log = task_dir / "wrapper_stderr.log"
    base_flags = 0
    breakaway_flags = 0
    if os.name == "nt":
        # On Windows, combining DETACHED_PROCESS with CREATE_NO_WINDOW causes
        # powershell.exe to silently exit 0 before executing -File because it has
        # no console host. CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW gives the
        # wrapper its own hidden console detached from the caller's terminal.
        base_flags = (
            getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
            | getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        )
        breakaway_flags = base_flags | getattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0x01000000)

    out_fh = open(stdout_log, "wb")
    err_fh = open(stderr_log, "wb")
    try:
        if os.name == "nt":
            try:
                return subprocess.Popen(
                    ps_args,
                    stdin=subprocess.DEVNULL,
                    stdout=out_fh,
                    stderr=err_fh,
                    env=child_env,
                    cwd=str(cwd_path),
                    close_fds=True,
                    creationflags=breakaway_flags,
                )
            except OSError as exc:
                if isinstance(exc, PermissionError) or getattr(exc, "winerror", None) == 5:
                    return subprocess.Popen(
                        ps_args,
                        stdin=subprocess.DEVNULL,
                        stdout=out_fh,
                        stderr=err_fh,
                        env=child_env,
                        cwd=str(cwd_path),
                        close_fds=True,
                        creationflags=base_flags,
                    )
                raise
        return subprocess.Popen(
            ps_args,
            stdin=subprocess.DEVNULL,
            stdout=out_fh,
            stderr=err_fh,
            env=child_env,
            cwd=str(cwd_path),
            close_fds=True,
            creationflags=base_flags,
        )
    finally:
        try:
            out_fh.close()
        except OSError:
            pass
        try:
            err_fh.close()
        except OSError:
            pass


def _run_handover_preflight(
    store: StateStore,
    *,
    cli: str,
    native_session_id: str,
    cli_home: str | None,
    task_id: str,
    allow_handover: bool,
    env_map: Mapping[str, str],
    start_fn: Callable[[int], int | None],
) -> dict[str, Any]:
    """Run single-writer check and optional terminal handover poll."""
    wc = check_writer(
        store,
        cli=cli,
        native_session_id=native_session_id,
        cli_home=cli_home,
        exclude_task_id=task_id,
        get_start_time_ms=start_fn,
    )
    if allow_handover and wc.get("blocked") and wc.get("writerType") == "terminal":
        ho = request_handover(
            store,
            cli=cli,
            native_session_id=native_session_id,
            cli_home=cli_home,
            requester=f"delegate:{task_id}",
        )
        if ho.get("requested"):
            raw_to = (_get_env_ci(env_map, "LORDOFAGENT_HANDOVER_TIMEOUT_SEC") or "").strip()
            try:
                ho_timeout = max(0.0, float(raw_to)) if raw_to else 30.0
            except ValueError:
                ho_timeout = 30.0
            deadline = time.monotonic() + ho_timeout
            while wc.get("blocked") and time.monotonic() < deadline:
                time.sleep(min(0.5, max(0.01, deadline - time.monotonic())))
                wc = check_writer(
                    store,
                    cli=cli,
                    native_session_id=native_session_id,
                    cli_home=cli_home,
                    exclude_task_id=task_id,
                    get_start_time_ms=start_fn,
                )
    return wc


def _build_wrapper_ps_args(
    *,
    wrapper_path: Path,
    brief_path: Path,
    cwd_path: Path,
    role: str,
    effective_launch_model: str | None,
    log_path: Path,
    result_path: Path,
    cli: str,
    plan: Mapping[str, Any],
    effective_cli_home: str | None,
    effective_resume_sid: str | None,
    fork_sid: str | None,
) -> list[str]:
    ps_args: list[str] = [
        "powershell.exe",
        "-NoProfile",
        "-InputFormat",
        "None",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        str(wrapper_path),
        "-TaskFile",
        str(brief_path),
        "-WorkingDirectory",
        str(cwd_path),
        "-Role",
        role,
    ]
    if effective_launch_model:
        ps_args.extend(["-Model", str(effective_launch_model)])
    ps_args.extend(["-LogPath", str(log_path), "-ResultPath", str(result_path)])
    if cli == "codex":
        if plan.get("effort"):
            ps_args.extend(["-ReasoningEffort", str(plan["effort"])])
        if role == "reviewer" or plan.get("sandbox") == "read-only":
            ps_args.extend(["-Sandbox", "read-only"])
        if effective_cli_home:
            ps_args.extend(["-CodexHome", str(effective_cli_home)])
        if effective_resume_sid:
            ps_args.extend(["-ResumeSessionId", effective_resume_sid])
        elif fork_sid:
            ps_args.extend(["-ForkSessionId", fork_sid])
    else:
        if effective_cli_home:
            ps_args.extend(["-AgyHome", str(effective_cli_home)])
        if effective_resume_sid:
            ps_args.extend(["-ResumeSessionId", effective_resume_sid])
    return ps_args


def _resolve_owner_ref_for_dispatch(
    *,
    caller_ident: CallerIdentity,
    parent_task_id: str | None,
    parent_session_key: str | None,
    card_id: str | None,
    owner_session_key: str | None,
    explicit_parent_task_id: str | None,
    tasks_map: Mapping[str, Any],
    replaces_work: Mapping[str, Any] | None = None,
) -> tuple[dict[str, Any], str | None, str | None]:
    """Build canonical immutable owner_ref, spawned_in_round, and effective card_id."""
    if isinstance(replaces_work, Mapping):
        oref = normalize_owner_ref(replaces_work.get("owner_ref"))
        spawned_in = replaces_work.get("spawned_in_round")
        clean_sp = spawned_in.strip() if isinstance(spawned_in, str) and spawned_in.strip() else None
        cid = card_id if card_id is not None else replaces_work.get("card_id")
        return oref, clean_sp, (cid if isinstance(cid, str) and cid.strip() else None)

    clean_owner_skey = (
        owner_session_key.strip()
        if isinstance(owner_session_key, str) and owner_session_key.strip()
        else None
    )
    if caller_ident.caller == "human":
        if clean_owner_skey and not explicit_parent_task_id:
            return (
                {"kind": "session", "id": clean_owner_skey, "session_key": clean_owner_skey},
                None,
                card_id,
            )
        if explicit_parent_task_id and explicit_parent_task_id in tasks_map:
            return (
                {"kind": "task", "id": explicit_parent_task_id, "session_key": parent_session_key},
                explicit_parent_task_id,
                card_id,
            )
        return ({"kind": "human", "id": None, "session_key": clean_owner_skey}, None, card_id)

    eff_pt = parent_task_id or caller_ident.caller_task_id
    if eff_pt and eff_pt in tasks_map:
        return (
            {"kind": "task", "id": eff_pt, "session_key": parent_session_key},
            eff_pt,
            card_id,
        )
    if clean_owner_skey or parent_session_key:
        skey = clean_owner_skey or parent_session_key
        return ({"kind": "session", "id": skey, "session_key": skey}, None, card_id)
    if card_id:
        return ({"kind": "card", "id": card_id, "session_key": None}, None, card_id)
    return ({"kind": "owner_unverified", "id": None, "session_key": None}, None, card_id)


def launch_work_round(
    store: StateStore,
    *,
    work_id: str,
    round_id: str,
    parent_round_id: str | None = None,
    brief_text: str | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    get_start_time_ms: Callable[[int], int | None] | None = None,
    platform: PlatformBackend | None = None,
) -> tuple[int, dict[str, Any]]:
    """Idempotently prepare, writer-check, and spawn a queued round of a work."""
    clean_wid = work_id.strip() if isinstance(work_id, str) else ""
    clean_rid = round_id.strip() if isinstance(round_id, str) else ""
    if not clean_wid or not clean_rid:
        raise ValueError("work_id and round_id must not be empty")

    env_map = os.environ if env is None else env
    start_fn = get_process_start_time_ms if get_start_time_ms is None else get_start_time_ms
    active_plat = platform
    if active_plat is None:
        try:
            active_plat = get_platform()
        except NotImplementedError:
            active_plat = None

    state = store.load()
    work = (state.get("works") or {}).get(clean_wid) if isinstance(state.get("works"), Mapping) else None
    round_rec = (state.get("tasks") or {}).get(clean_rid) if isinstance(state.get("tasks"), Mapping) else None
    if not isinstance(work, Mapping) or not isinstance(round_rec, Mapping):
        return (
            2,
            {
                "ok": False,
                "error": "task_not_found",
                "work_id": clean_wid,
                "round_id": clean_rid,
                "task_id": clean_rid,
                "message": f"Work/round not found: {clean_wid}/{clean_rid}",
            },
        )

    receipt = round_rec.get("start_receipt")
    if (
        (isinstance(receipt, Mapping) and receipt.get("status") == "launched")
        or (type(round_rec.get("wrapper_pid")) is int and round_rec.get("wrapper_pid") > 0)
        or str(round_rec.get("status") or "") in ("running", "waiting_approval")
    ):
        return (
            0,
            {
                "ok": True,
                "already_launched": True,
                "work_id": clean_wid,
                "round_id": clean_rid,
                "task_id": clean_rid,
                "wrapper_pid": round_rec.get("wrapper_pid"),
            },
        )

    if str(round_rec.get("status") or "") != "queued":
        return (
            2,
            {
                "ok": False,
                "error": "round_not_queued",
                "work_id": clean_wid,
                "round_id": clean_rid,
                "task_id": clean_rid,
                "status": round_rec.get("status"),
                "message": f"Round {clean_rid} is {round_rec.get('status')!r}, expected queued",
            },
        )

    if isinstance(receipt, Mapping) and receipt.get("status") == "unconfirmed":
        return (
            2,
            {
                "ok": False,
                "error": "launch_unconfirmed_needs_review",
                "work_id": clean_wid,
                "round_id": clean_rid,
                "task_id": clean_rid,
                "message": f"Round {clean_rid} had an unconfirmed launch receipt and needs review",
            },
        )

    active_plat_name = active_plat.platform_name if active_plat is not None else sys.platform
    if active_plat_name == "darwin":
        finish_task(store, task_id=clean_rid, status="failed", exit_code=2, error_reason="unsupported_platform", config_dir=config_dir)
        return (
            2,
            {
                "ok": False,
                "error": "unsupported_platform",
                "unsupported": True,
                "platform": "darwin",
                "work_id": clean_wid,
                "round_id": clean_rid,
                "task_id": clean_rid,
                "message": (
                    f"macOS (experimental) background delegation is unsupported in LordOfAgent {CORE_VERSION}; "
                    "use interactive terminals instead."
                ),
            },
        )

    cli = str(round_rec.get("cli") or work.get("cli") or "codex")
    role = str(round_rec.get("role") or work.get("role") or "worker")
    base_cwd_path = Path(
        str(work.get("base_cwd") or round_rec.get("cwd") or work.get("cwd") or os.getcwd())
    ).expanduser().resolve()
    cwd_path = Path(str(round_rec.get("cwd") or work.get("cwd") or os.getcwd())).expanduser().resolve()
    eff_card_id = round_rec.get("card_id") or work.get("card_id")
    eff_sid = round_rec.get("native_session_id") or work.get("native_session_id")
    clean_sid = str(eff_sid).strip() if isinstance(eff_sid, str) and eff_sid.strip() else None

    tasks_map = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
    prev_iso: Mapping[str, Any] = {}
    if parent_round_id and isinstance(tasks_map.get(parent_round_id), Mapping):
        cand_iso = tasks_map[parent_round_id].get("isolation")
        if isinstance(cand_iso, Mapping) and cand_iso.get("enabled"):
            prev_iso = cand_iso
    if not prev_iso:
        for prior_rid in reversed([str(r) for r in (work.get("round_ids") or []) if isinstance(r, str)]):
            if prior_rid == clean_rid:
                continue
            pt = tasks_map.get(prior_rid)
            if isinstance(pt, Mapping) and isinstance(pt.get("isolation"), Mapping) and pt["isolation"].get("enabled"):
                prev_iso = pt["isolation"]
                break

    existing_round_iso = (
        dict(round_rec["isolation"])
        if isinstance(round_rec.get("isolation"), Mapping) and round_rec["isolation"].get("enabled")
        else None
    )
    wants_isolate = bool(
        round_rec.get("isolate_requested")
        or work.get("isolate")
        or prev_iso.get("enabled")
        or existing_round_iso is not None
    )
    isolation_info: dict[str, Any] | None = existing_round_iso
    if wants_isolate and isolation_info is None:
        iso_base_str = str(work.get("base_cwd") or prev_iso.get("base_cwd") or base_cwd_path)
        iso_base_path = Path(iso_base_str).expanduser().resolve()
        prev_iso_cwd = prev_iso.get("isolated_cwd")
        iso_src_path = (
            Path(str(prev_iso_cwd)).expanduser().resolve()
            if isinstance(prev_iso_cwd, str) and prev_iso_cwd.strip() and Path(prev_iso_cwd).is_dir()
            else iso_base_path
        )
        root_bm = work.get("root_baseline_manifest_path") or prev_iso.get("root_baseline_manifest_path")
        try:
            isolation_info = prepare_isolated_tree(
                iso_src_path,
                clean_rid,
                base_cwd=iso_base_path,
                root_baseline_manifest_path=root_bm,
            )
        except Exception as exc:
            finish_task(
                store,
                task_id=clean_rid,
                status="failed",
                exit_code=2,
                error_reason=f"isolation_failed: {exc}",
                config_dir=config_dir,
            )
            return (
                2,
                {
                    "ok": False,
                    "error": "isolation_failed",
                    "work_id": clean_wid,
                    "round_id": clean_rid,
                    "task_id": clean_rid,
                    "message": f"Failed to prepare isolated working tree: {exc}",
                },
            )
        base_cwd_path = iso_base_path
        cwd_path = Path(isolation_info["isolated_cwd"]).expanduser().resolve()
    elif isolation_info is not None:
        base_cwd_path = Path(str(isolation_info.get("base_cwd") or base_cwd_path)).expanduser().resolve()
        cwd_path = Path(str(isolation_info.get("isolated_cwd") or cwd_path)).expanduser().resolve()

    raw_brief = brief_text if isinstance(brief_text, str) and brief_text.strip() else round_rec.get("queued_brief_text")
    if (not isinstance(raw_brief, str) or not raw_brief.strip()) and round_rec.get("brief_path"):
        bp = Path(str(round_rec["brief_path"]))
        if bp.is_file():
            raw_brief = bp.read_text(encoding="utf-8-sig", errors="replace")
    if not isinstance(raw_brief, str) or not raw_brief.strip():
        finish_task(store, task_id=clean_rid, status="failed", exit_code=2, error_reason="missing_brief", config_dir=config_dir)
        return (2, {"ok": False, "error": "missing_brief", "work_id": clean_wid, "round_id": clean_rid, "task_id": clean_rid, "message": f"Queued round {clean_rid} has no brief text"})

    bundle = load_config_bundle(config_dir=config_dir)
    profile = bundle["profile"]
    snap = round_rec.get("target_snapshot") or work.get("target_snapshot")
    snap_dict = dict(snap) if isinstance(snap, Mapping) else {}
    target_hint = str(
        snap_dict.get("nickname")
        or round_rec.get("target_nickname")
        or work.get("target_nickname")
        or cli
    )
    if snap_dict and not snap_dict.get("cli"):
        snap_dict["cli"] = cli

    try:
        target = (
            _build_snapshot_target(snap_dict, target_hint)
            if snap_dict
            else resolve_target(target_hint, config_dir=config_dir)
        )
        if target is None:
            target = resolve_target(target_hint, config_dir=config_dir)
    except ClaudeForbiddenError as exc:
        finish_task(store, task_id=clean_rid, status="failed", exit_code=2, error_reason="claude_launch_forbidden", config_dir=config_dir)
        return (2, {"ok": False, "error": "claude_launch_forbidden", "message": str(exc), "work_id": clean_wid, "task_id": clean_rid})

    plan_env: Mapping[str, str] = env_map
    has_env_py = bool((_get_env_ci(env_map, "LORDOFAGENT_PYTHON") or "").strip())
    prof_py = (profile.get("paths") or {}).get("python")
    has_prof_py = isinstance(prof_py, str) and bool(prof_py.strip())
    if not has_env_py and not has_prof_py and sys.executable:
        plan_env_dict = dict(env_map)
        _set_env_ci(plan_env_dict, "LORDOFAGENT_PYTHON", sys.executable)
        plan_env = plan_env_dict

    cli_home_hint = round_rec.get("cli_home") or snap_dict.get("cliHome") or work.get("cli_home")
    exec_mode = "resume" if clean_sid else "new"
    try:
        plan = build_execution_plan(
            cli=cli,
            to=None if snap_dict else target_hint,
            role=role,
            mode=exec_mode,
            cwd=cwd_path,
            effort=target.get("effort"),
            read_only=(role == "reviewer"),
            resume_sid=clean_sid,
            fork_sid=None,
            agy_home=cli_home_hint if cli == "agy" else None,
            codex_home=cli_home_hint if cli == "codex" else None,
            task_text=raw_brief,
            state_dir=store.state_dir,
            config_dir=config_dir,
            target_snapshot=snap_dict if snap_dict else None,
            env=plan_env,
            _bundle=bundle,
        )
    except ClaudeForbiddenError as exc:
        finish_task(store, task_id=clean_rid, status="failed", exit_code=2, error_reason="claude_launch_forbidden", config_dir=config_dir)
        return (2, {"ok": False, "error": "claude_launch_forbidden", "message": str(exc), "work_id": clean_wid, "task_id": clean_rid})
    except (PermissionWideningError, ForbiddenModelError) as exc:
        finish_task(store, task_id=clean_rid, status="failed", exit_code=2, error_reason=exc.error_code, config_dir=config_dir)
        return (2, {"ok": False, "error": exc.error_code, "message": str(exc), "work_id": clean_wid, "task_id": clean_rid})
    except ValueError as exc:
        if str(exc).startswith("agy_isolation_unavailable"):
            finish_task(store, task_id=clean_rid, status="failed", exit_code=2, error_reason="agy_isolation_unavailable", config_dir=config_dir)
            return (2, {"ok": False, "error": "agy_isolation_unavailable", "message": str(exc), "work_id": clean_wid, "task_id": clean_rid})
        raise

    effective_cli_home = normalize_cli_home(cli, cli_home=plan.get("cliHome") or cli_home_hint)
    effective_launch_model = (
        str(target["model"]).strip()
        if isinstance(target.get("model"), str) and str(target.get("model")).strip()
        else plan.get("model")
    )

    task_dir = resolve_task_dir(clean_rid, cwd=base_cwd_path, state_dir=store.state_dir, profile=profile)
    task_dir.mkdir(parents=True, exist_ok=True)
    brief_path = task_dir / "brief.md"
    result_path = task_dir / "result.md"
    log_path = task_dir / "log.jsonl"
    brief_path.write_text(raw_brief, encoding="utf-8")

    wrapper_dir = _resolve_wrapper_dir(env_map)
    wrapper_name = "invoke_codex.ps1" if cli == "codex" else "invoke_agy.ps1"
    wrapper_path = wrapper_dir / wrapper_name
    if _is_claude_wrapper_path(wrapper_path):
        finish_task(store, task_id=clean_rid, status="failed", exit_code=2, error_reason="claude_launch_forbidden", config_dir=config_dir)
        return (2, {"ok": False, "error": "claude_launch_forbidden", "work_id": clean_wid, "task_id": clean_rid, "message": f"Refusing forbidden wrapper path: {wrapper_path}"})
    if not wrapper_path.is_file():
        finish_task(store, task_id=clean_rid, status="failed", exit_code=2, error_reason=f"wrapper not found: {wrapper_path}", config_dir=config_dir)
        return (2, {"ok": False, "error": "wrapper_not_found", "work_id": clean_wid, "task_id": clean_rid, "card_id": eff_card_id, "message": f"Delegation wrapper not found: {wrapper_path}"})

    _, rt_vid = _detect_runtime_root_and_version(wrapper_path)
    if rt_vid is None:
        _, rt_vid = _detect_runtime_root_and_version(Path(__file__))
    pinned_acct = _build_pinned_account(cli, plan, effective_cli_home)

    # R1/R6: Transactionally verify queued status, acquire single-writer reservation, and enter starting
    def _reserve_and_prepare(st: dict[str, Any]) -> dict[str, Any]:
        trec = st.get("tasks", {}).get(clean_rid)
        if not isinstance(trec, dict):
            return {"ok": False, "error": "task_not_found"}
        cur_st = str(trec.get("status") or "")
        if cur_st in ("cancelling", "cancelled", "stop_unconfirmed"):
            return {"ok": False, "error": "task_cancelled", "status": cur_st}
        if cur_st != "queued":
            return {"ok": False, "error": "round_not_queued", "status": cur_st}
        if clean_sid:
            rsv = reserve_session_writer_in_state(
                st,
                task_id=clean_rid,
                cli=cli,
                native_session_id=clean_sid,
                cli_home=effective_cli_home,
                generation=str(trec.get("execution_generation") or ""),
                reservation_state="reserved",
            )
            if rsv.get("blocked"):
                return {"ok": False, "error": "writer_busy", "wc": rsv}
        now_p = utc_now_iso()
        trec["status"] = "starting"
        trec["writer"] = "task"
        trec["brief_path"] = str(brief_path)
        trec["result_path"] = str(result_path)
        trec["log_path"] = str(log_path)
        trec["cwd"] = str(cwd_path)
        if isolation_info is not None:
            trec["isolation"] = dict(isolation_info)
            wrec = st.get("works", {}).get(clean_wid)
            if isinstance(wrec, dict):
                wrec["isolate"] = True
                if not wrec.get("base_cwd"):
                    wrec["base_cwd"] = str(isolation_info["base_cwd"])
                if not wrec.get("root_baseline_manifest_path") and isolation_info.get("root_baseline_manifest_path"):
                    wrec["root_baseline_manifest_path"] = str(isolation_info["root_baseline_manifest_path"])
        if effective_cli_home:
            trec["cli_home"] = effective_cli_home
        if rt_vid:
            trec["runtime_version_id"] = rt_vid
        trec["wrapper_script_path"] = str(wrapper_path)
        trec["pinned_account"] = dict(pinned_acct)
        trec.pop("queued_brief_text", None)
        trec["updated_at"] = now_p
        return {
            "ok": True,
            "wrapper_token": trec.get("wrapper_token"),
            "execution_generation": trec.get("execution_generation"),
        }

    prep_res = store.mutate(_reserve_and_prepare)
    if not prep_res.get("ok") and prep_res.get("error") == "writer_busy":
        wc = prep_res.get("wc") or {}
        if clean_sid and wc.get("writerType") == "terminal":
            _run_handover_preflight(
                store,
                cli=cli,
                native_session_id=clean_sid,
                cli_home=effective_cli_home,
                task_id=clean_rid,
                allow_handover=True,
                env_map=env_map,
                start_fn=start_fn,
            )
            prep_res = store.mutate(_reserve_and_prepare)
    if not prep_res.get("ok"):
        if prep_res.get("error") == "writer_busy":
            wc_final = prep_res.get("wc") or {}
            finish_task(store, task_id=clean_rid, status="failed", exit_code=3, error_reason="writer_busy", config_dir=config_dir)
            return (
                3,
                {
                    "ok": False,
                    "error": "writer_busy",
                    "work_id": clean_wid,
                    "round_id": clean_rid,
                    "task_id": clean_rid,
                    "card_id": eff_card_id,
                    "result_path": str(result_path),
                    "target": target,
                    "blockedBy": wc_final.get("blockedBy"),
                },
            )
        return (
            2,
            {
                "ok": False,
                "error": str(prep_res.get("error") or "round_not_queued"),
                "work_id": clean_wid,
                "round_id": clean_rid,
                "task_id": clean_rid,
                "status": prep_res.get("status"),
                "message": f"Round {clean_rid} could not start ({prep_res.get('error')})",
            },
        )

    ps_args = _build_wrapper_ps_args(
        wrapper_path=wrapper_path,
        brief_path=brief_path,
        cwd_path=cwd_path,
        role=role,
        effective_launch_model=effective_launch_model,
        log_path=log_path,
        result_path=result_path,
        cli=cli,
        plan=plan,
        effective_cli_home=effective_cli_home,
        effective_resume_sid=clean_sid,
        fork_sid=None,
    )
    child_env = _build_child_env(
        env_map,
        task_id=clean_rid,
        state_dir=store.state_dir,
        codex_home=effective_cli_home if cli == "codex" and effective_cli_home else None,
        python_exe=plan.get("pythonExecutable"),
        node_exe=plan.get("nodeExecutable"),
        cli=cli,
        cli_exe=plan.get("executable") if not plan.get("codexRuntimeModule") else None,
        config_dir=config_dir,
        wrapper_token=prep_res.get("wrapper_token"),
        execution_generation=prep_res.get("execution_generation"),
        pinned_home=effective_cli_home,
        pinned_home_key=pinned_acct.get("home_key"),
    )

    try:
        proc = _spawn_round_wrapper(
            ps_args,
            task_dir=task_dir,
            child_env=child_env,
            cwd_path=cwd_path,
        )
    except OSError as exc:
        finish_task(store, task_id=clean_rid, status="failed", exit_code=2, error_reason=f"failed to spawn wrapper: {exc}", config_dir=config_dir)
        return (2, {"ok": False, "error": "launch_failed", "work_id": clean_wid, "round_id": clean_rid, "task_id": clean_rid, "card_id": eff_card_id, "message": f"Failed to launch wrapper: {exc}"})

    wrapper_pid = proc.pid
    wrapper_started_ms = start_fn(wrapper_pid)

    def _record_launched(st: dict[str, Any]) -> bool:
        trec = st.get("tasks", {}).get(clean_rid)
        if not isinstance(trec, dict):
            return False
        now_l = utc_now_iso()
        trec["wrapper_pid"] = wrapper_pid
        if wrapper_started_ms is not None:
            trec["wrapper_started_at_ms"] = wrapper_started_ms
        trec["brief_path"] = str(brief_path)
        trec["result_path"] = str(result_path)
        trec["log_path"] = str(log_path)
        trec["cwd"] = str(cwd_path)
        if isolation_info is not None:
            trec["isolation"] = dict(isolation_info)
            wrec = st.get("works", {}).get(clean_wid)
            if isinstance(wrec, dict):
                wrec["isolate"] = True
                if not wrec.get("base_cwd"):
                    wrec["base_cwd"] = str(isolation_info["base_cwd"])
                if not wrec.get("root_baseline_manifest_path") and isolation_info.get("root_baseline_manifest_path"):
                    wrec["root_baseline_manifest_path"] = str(isolation_info["root_baseline_manifest_path"])
        if effective_cli_home:
            trec["cli_home"] = effective_cli_home
        trec.pop("queued_brief_text", None)
        if str(trec.get("status") or "") in ("cancelling", "cancelled", "stop_unconfirmed"):
            trec["updated_at"] = now_l
            return True
        for rrec in (st.get("writer_reservations") or {}).values():
            if isinstance(rrec, dict) and rrec.get("task_id") == clean_rid:
                rrec["wrapper_pid"] = wrapper_pid
                if wrapper_started_ms is not None:
                    rrec["wrapper_started_at_ms"] = wrapper_started_ms
                rrec["updated_at"] = now_l
        rec_r = trec.get("start_receipt")
        if isinstance(rec_r, dict):
            rec_r["status"] = "launched"
            rec_r["wrapper_pid"] = wrapper_pid
            rec_r["launched_at"] = now_l
        else:
            trec["start_receipt"] = {
                "status": "launched",
                "wrapper_pid": wrapper_pid,
                "launched_at": now_l,
            }
        trec["updated_at"] = now_l
        return False

    cancelled_during_spawn = bool(store.mutate(_record_launched))
    if cancelled_during_spawn:
        _kill_pid_tree_best_effort(wrapper_pid)
        def _finalize_cancel_after_spawn(st: dict[str, Any]) -> None:
            trec = st.get("tasks", {}).get(clean_rid)
            if isinstance(trec, dict):
                now_c = utc_now_iso()
                trec["status"] = "cancelled"
                trec["writer"] = None
                trec["ended_at"] = trec.get("ended_at") or now_c
                trec["updated_at"] = now_c
            release_writer_reservation_in_state(st, task_id=clean_rid)
        store.mutate(_finalize_cancel_after_spawn)
        return (
            2,
            {
                "ok": False,
                "error": "cancelled_during_spawn",
                "work_id": clean_wid,
                "round_id": clean_rid,
                "task_id": clean_rid,
                "message": f"Round {clean_rid} was cancelled during wrapper spawn",
            },
        )
    return (
        0,
        {
            "ok": True,
            "task_id": clean_rid,
            "round_id": clean_rid,
            "work_id": clean_wid,
            "card_id": eff_card_id,
            "result_path": str(result_path),
            "log_path": str(log_path),
            "brief_path": str(brief_path),
            "cwd": str(cwd_path),
            "wrapper_pid": wrapper_pid,
            "target": target,
            **({"isolation": isolation_info} if isolation_info is not None else {}),
            **({"native_session_id": clean_sid} if clean_sid else {}),
        },
    )


def delegate_task(
    store: StateStore,
    *,
    to: str,
    model: str | None = None,
    brief_text: str | None = None,
    brief_file: str | Path | None = None,
    role: str | None = None,
    cwd: str | Path | None = None,
    card_id: str | None = None,
    resume_sid: str | None = None,
    fork_sid: str | None = None,
    thread_of: str | None = None,
    title: str | None = None,
    eta: str | int | float | None = None,
    eta_s: int | None = None,
    isolate: bool = False,
    role_explicit: bool = False,
    requested_by: str = "model",
    explicit_parent_task_id: str | None = None,
    resume_cli_home: str | Path | None = None,
    initial_followups: Sequence[dict[str, Any]] | None = None,
    target_snapshot_override: Mapping[str, Any] | None = None,
    work_id: str | None = None,
    replaces: str | None = None,
    owner_session_key: str | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    get_ancestors: Callable[[], Sequence[int]] | None = None,
    get_start_time_ms: Callable[[int], int | None] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[[str, str, str, str, str], dict[str, Any] | None] | None = None,
    platform: PlatformBackend | None = None,
    _verified_caller: CallerIdentity | None = None,
) -> tuple[int, dict[str, Any]]:
    """Validate, stage/register, enforce single writer, and dispatch a delegated task."""
    role = role or "worker"
    validate_task_role(role)
    if requested_by not in ("user", "model"):
        raise ValueError(f"Unsupported requested_by {requested_by!r}; expected 'user' or 'model'")

    resolved_eta_s: int | None = None
    if eta is not None and eta_s is not None:
        parsed_eta = parse_duration_seconds(eta)
        if type(eta_s) is not int or eta_s <= 0:
            raise ValueError("eta_s must be a positive integer")
        if parsed_eta != eta_s:
            raise ValueError("Conflicting eta and eta_s values")
        resolved_eta_s = parsed_eta
    elif eta is not None:
        resolved_eta_s = parse_duration_seconds(eta)
    elif eta_s is not None:
        if type(eta_s) is not int or eta_s <= 0:
            raise ValueError("eta_s must be a positive integer")
        resolved_eta_s = int(eta_s)

    clean_resume = resume_sid.strip() if isinstance(resume_sid, str) and resume_sid.strip() else None
    clean_fork = fork_sid.strip() if isinstance(fork_sid, str) and fork_sid.strip() else None
    clean_thread = thread_of.strip() if isinstance(thread_of, str) and thread_of.strip() else None
    clean_work_arg = work_id.strip() if isinstance(work_id, str) and work_id.strip() else None
    clean_replaces_arg = replaces.strip() if isinstance(replaces, str) and replaces.strip() else None
    if sum(1 for x in (clean_resume, clean_fork, clean_thread) if x) > 1:
        raise ValueError("Specify at most one of --resume, --fork, or --thread-of")
    if clean_replaces_arg and (clean_fork or clean_work_arg):
        raise ValueError("--replaces cannot be combined with --fork or --work-id")

    raw_brief = _resolve_brief_input(brief_text=brief_text, brief_file=brief_file)
    explicit_model = model.strip() if isinstance(model, str) and model.strip() else None

    snap_target_used = False
    try:
        if target_snapshot_override is not None:
            snap_target = _build_snapshot_target(target_snapshot_override, str(to or "").strip())
            if snap_target is not None:
                target = snap_target
                snap_target_used = True
            else:
                target = resolve_target(
                    to, role=role, model=explicit_model, config_dir=config_dir
                )
        else:
            target = resolve_target(
                to, role=role, model=explicit_model, config_dir=config_dir
            )
    except ClaudeForbiddenError as exc:
        return (
            2,
            {
                "ok": False,
                "error": "claude_launch_forbidden",
                "message": str(exc),
            },
        )

    cwd_str = str(cwd).strip() if cwd is not None and str(cwd).strip() else os.getcwd()
    cwd_path = Path(cwd_str).expanduser().resolve()
    if not cwd_path.is_dir():
        return (
            2,
            {
                "ok": False,
                "error": "invalid_cwd",
                "message": f"Working directory does not exist: {cwd_str}",
            },
        )

    env_map = os.environ if env is None else env
    start_fn = get_process_start_time_ms if get_start_time_ms is None else get_start_time_ms
    clean_card = card_id.strip() if isinstance(card_id, str) and card_id.strip() else None
    clean_explicit_ptask = (
        explicit_parent_task_id.strip()
        if isinstance(explicit_parent_task_id, str) and explicit_parent_task_id.strip()
        else None
    )

    state = store.load()
    if clean_card is not None and not _card_exists(state, clean_card):
        return (
            2,
            {
                "ok": False,
                "error": "card_not_found",
                "card_id": clean_card,
                "message": f"Card not found: {clean_card}",
            },
        )

    pre_tasks = state.get("tasks") if isinstance(state.get("tasks"), Mapping) else {}
    pre_works = state.get("works") if isinstance(state.get("works"), Mapping) else {}
    is_legacy_followup_call = bool(
        clean_explicit_ptask
        and clean_resume
        and not clean_work_arg
        and not clean_fork
        and not clean_replaces_arg
        and isinstance(pre_tasks.get(clean_explicit_ptask), Mapping)
        and pre_tasks[clean_explicit_ptask].get("work_id") is None
        and pre_tasks[clean_explicit_ptask].get("native_session_id") == clean_resume
    )

    replaces_work_id: str | None = None
    replaces_work_obj: dict[str, Any] | None = None
    if clean_replaces_arg:
        r_wid, r_wobj, _, _ = resolve_work_or_round_id(state, clean_replaces_arg)
        if not isinstance(r_wobj, Mapping) or not r_wid:
            return (
                2,
                {
                    "ok": False,
                    "error": "work_not_found",
                    "work_id": clean_replaces_arg,
                    "message": f"Work to replace not found: {clean_replaces_arg}",
                },
            )
        replaces_work_id = r_wid
        replaces_work_obj = dict(r_wobj)

    is_note_target = target["kind"] in ("copy_for_user", "note_only")
    policy_target_cli = canonical_policy_cli(target.get("target_cli") or target["cli"])
    is_fork_req = bool(clean_fork)
    is_resume_req = bool(clean_resume or clean_thread or clean_work_arg)

    resolved_target_wid: str | None = None
    resolved_target_work: dict[str, Any] | None = None
    if not is_note_target and not is_legacy_followup_call and not is_fork_req and not clean_replaces_arg:
        lookup_sid: str | None = clean_resume
        if clean_thread and not lookup_sid:
            sess_map = state.get("sessions", {})
            if isinstance(sess_map, Mapping) and clean_thread in sess_map:
                lookup_sid = str(sess_map[clean_thread].get("session_id") or "").strip() or None
            else:
                p_th = parse_session_key(clean_thread)
                if p_th is not None:
                    lookup_sid = p_th[1]
        if clean_work_arg:
            if clean_work_arg not in pre_works or not isinstance(pre_works.get(clean_work_arg), Mapping):
                return (
                    2,
                    {
                        "ok": False,
                        "error": "work_not_found",
                        "work_id": clean_work_arg,
                        "message": f"Work not found: {clean_work_arg}",
                    },
                )
            resolved_target_wid = clean_work_arg
            resolved_target_work = dict(pre_works[clean_work_arg])
            w_sid = resolved_target_work.get("native_session_id")
            if lookup_sid and isinstance(w_sid, str) and w_sid.strip() and w_sid.strip() != lookup_sid:
                return (
                    2,
                    {
                        "ok": False,
                        "error": "session_mismatch",
                        "work_id": clean_work_arg,
                        "message": f"Work {clean_work_arg} session {w_sid!r} does not match requested {lookup_sid!r}",
                    },
                )
            if not clean_resume and isinstance(w_sid, str) and w_sid.strip():
                clean_resume = w_sid.strip()
        elif lookup_sid:
            matches = [
                (wid, wobj)
                for wid, wobj in pre_works.items()
                if isinstance(wobj, Mapping)
                and wobj.get("native_session_id") == lookup_sid
                and str(wobj.get("cli") or "").strip().lower() == str(target["cli"]).strip().lower()
            ]
            if len(matches) > 1:
                return (
                    2,
                    {
                        "ok": False,
                        "error": "ambiguous_work",
                        "resume_sid": lookup_sid,
                        "matching_work_ids": sorted(m[0] for m in matches),
                        "message": f"Multiple works match session {lookup_sid}; specify --work-id",
                    },
                )
            if len(matches) == 1:
                resolved_target_wid = matches[0][0]
                resolved_target_work = dict(matches[0][1])

    effective_role = (
        str(resolved_target_work.get("role") or role)
        if isinstance(resolved_target_work, Mapping)
        else role
    )
    if role_explicit and effective_role != role:
        return (
            2,
            {
                "ok": False,
                "error": "role_mismatch",
                "work_id": resolved_target_wid,
                "work_role": effective_role,
                "requested_role": role,
                "message": (
                    f"Work {resolved_target_wid} runs as {effective_role!r}; continuing it cannot change the role "
                    f"to {role!r}. Omit --role to continue as {effective_role!r}, or use --fork <session_id> "
                    f"--role {role} to start new work with the same context."
                ),
            },
        )
    if isinstance(resolved_target_work, Mapping) and target_snapshot_override is None:
        w_snap = resolved_target_work.get("target_snapshot")
        if isinstance(w_snap, Mapping):
            target_snapshot_override = dict(w_snap)
            snap_t = _build_snapshot_target(target_snapshot_override, str(to or "").strip())
            if snap_t is not None:
                target = snap_t
                snap_target_used = True
    policy_action = "resume" if (is_fork_req or is_resume_req) else "launch_new"

    active_plat = platform
    if active_plat is None:
        try:
            active_plat = get_platform()
        except NotImplementedError:
            active_plat = None

    eff_proc_map = proc_map
    eff_get_ancestors = get_ancestors
    has_token_or_task = bool(
        (
            (_get_env_ci(env_map, "LORDOFAGENT_UI_AUTH_URL") or "").strip()
            and (_get_env_ci(env_map, "LORDOFAGENT_UI_AUTH_TOKEN") or "").strip()
        )
        or (_get_env_ci(env_map, "LORDOFAGENT_TASK_ID") or "").strip()
    )
    if active_plat is not None and active_plat.platform_name != "win32" and not has_token_or_task:
        if eff_proc_map is None:
            eff_proc_map = active_plat.snapshot_process_map()
        if eff_get_ancestors is None:
            eff_get_ancestors = lambda: active_plat.parent_pid_chain()

    if _verified_caller is not None:
        caller_ident = _verified_caller
    else:
        brief_dig = compute_content_digest(raw_brief)
        delegate_res_map: dict[str, Any] = {
            "brief_digest": brief_dig,
            "role": str(role or "worker").strip().lower(),
            "cwd": str(cwd or "").strip(),
            "resume_sid": str(resume_sid).strip() if isinstance(resume_sid, str) and resume_sid.strip() else None,
            "fork_sid": str(fork_sid).strip() if isinstance(fork_sid, str) and fork_sid.strip() else None,
            "thread_of": str(thread_of).strip() if isinstance(thread_of, str) and thread_of.strip() else None,
            "model": str(model).strip() if isinstance(model, str) and model.strip() else None,
            "card_id": str(card_id).strip() if isinstance(card_id, str) and card_id.strip() else None,
        }
        if isolate:
            delegate_res_map["isolate"] = True
        delegate_op_digest = compute_operation_digest(
            action="delegate",
            destination=str(to or "").strip(),
            resources=delegate_res_map,
        )
        caller_ident = resolve_caller(
            action="delegate",
            target=str(to or "").strip(),
            content_digest=brief_dig,
            operation_digest=delegate_op_digest,
            env=env_map,
            state=state,
            proc_map=eff_proc_map,
            get_ancestors=(lambda: [int(x) for x in eff_get_ancestors()]) if eff_get_ancestors is not None else None,
            cmdline_fn=cmdline_fn,
            ui_verify_fn=ui_verify_fn,
            requested_by=requested_by,
        )

    # Re-resolve canonical CLI target with caller_role so commander tasks get defaults.<cli>.subordinate
    if not snap_target_used:
        try:
            target = resolve_target(
                to,
                role=effective_role,
                caller_role=caller_ident.caller_role,
                model=explicit_model,
                config_dir=config_dir,
                warn_deprecated=False,
            )
        except ClaudeForbiddenError as exc:
            return (
                2,
                {
                    "ok": False,
                    "error": "claude_launch_forbidden",
                    "message": str(exc),
                },
            )

    try:
        check_reviewer_non_escalation(
            caller_ident.caller_role,
            action="fork" if is_fork_req else policy_action,
            target_role=effective_role,
            caller_task_id=caller_ident.caller_task_id,
        )
    except ReviewerEscalationError as exc:
        return exc.exit_code, exc.to_dict()

    if caller_ident.caller == "unknown":
        unknown_decision = evaluate_policy(
            caller_ident.caller,
            policy_target_cli,
            policy_action,
            config_dir=config_dir,
            state=state,
            is_fork=is_fork_req,
            caller_identity=caller_ident,
        )
        err = PolicyDeniedError(
            f"policy denied for unresolved caller ({caller_ident.source}): {unknown_decision.reason}",
            decision=unknown_decision,
        )
        return err.exit_code, err.to_dict()

    target_tid_hint, target_skey_hint = _find_task_for_session_or_sid(
        state,
        cli=policy_target_cli,
        sid_or_key=clean_thread or clean_fork or clean_resume,
    )

    resolved_target_entry: str | None = None
    if not snap_target_used:
        raw_canon = target.get("canonical")
        if isinstance(raw_canon, str) and raw_canon.strip():
            resolved_target_entry = raw_canon.strip()
    else:
        snap_te = target_snapshot_override.get("targetEntry") if isinstance(target_snapshot_override, Mapping) else None
        snap_nick = target_snapshot_override.get("nickname") if isinstance(target_snapshot_override, Mapping) else None
        cand_te = snap_te or snap_nick or to
        if isinstance(cand_te, str) and cand_te.strip():
            canon_te, te_cli = canonicalize_target_entry(cand_te, config_dir=config_dir)
            if canon_te is not None and te_cli == policy_target_cli:
                resolved_target_entry = canon_te

    bound_target_entry = (
        resolve_bound_target_entry(
            state=state,
            target_cli=policy_target_cli,
            target_task_id=target_tid_hint,
            target_work_id=resolved_target_wid,
            target_session_key=target_skey_hint,
            config_dir=config_dir,
        )
        if (is_fork_req or is_resume_req)
        else None
    )
    if is_fork_req:
        eval_target_entry = resolved_target_entry
        eval_source_entry = bound_target_entry if bound_target_entry is not None else resolved_target_entry
    elif is_resume_req:
        eval_target_entry = bound_target_entry if bound_target_entry is not None else resolved_target_entry
        eval_source_entry = None
    else:
        eval_target_entry = resolved_target_entry
        eval_source_entry = None

    policy_decision = evaluate_policy(
        caller_ident.caller,
        policy_target_cli,
        policy_action,
        config_dir=config_dir,
        state=state,
        caller_task_id=caller_ident.caller_task_id,
        caller_role=caller_ident.caller_role,
        target_task_id=target_tid_hint,
        target_work_id=resolved_target_wid,
        target_session_key=target_skey_hint,
        target_entry=eval_target_entry,
        source_target_entry=eval_source_entry,
        is_fork=is_fork_req,
        caller_identity=caller_ident,
    )

    if not policy_decision.config_valid or policy_decision.effect == "deny":
        # Preserve structural cc --resume/--fork/--thread-of refusal codes for authorized human callers.
        if (
            is_note_target
            and caller_ident.caller == "human"
            and (clean_fork or clean_resume or clean_thread)
        ):
            pass
        else:
            err = PolicyDeniedError(
                f"policy denied ({caller_ident.caller}, {policy_target_cli}, {'fork' if is_fork_req else policy_action}): {policy_decision.reason}",
                decision=policy_decision,
            )
            return err.exit_code, err.to_dict()

    if policy_decision.effect == "note_only":
        if is_fork_req:
            err = PolicyDeniedError(
                "fork denied: policy resolved to note_only",
                decision=policy_decision,
            )
            return err.exit_code, err.to_dict()
        if is_resume_req and not is_note_target:
            err = PolicyNoteOnlyError(
                "resume/thread-of refused: policy resolved to note_only",
                decision=policy_decision,
            )
            return err.exit_code, err.to_dict()

    if is_note_target:
        if clean_fork or clean_resume:
            if caller_ident.caller != "human":
                err = (
                    PolicyDeniedError("fork denied on note_only target", decision=policy_decision)
                    if clean_fork
                    else PolicyNoteOnlyError("resume refused on note_only target", decision=policy_decision)
                )
                return err.exit_code, err.to_dict()
            return (
                2,
                {
                    "ok": False,
                    "error": "claude_launch_forbidden",
                    "message": (
                        "cc target never launches or resumes Claude Code"
                        if target["kind"] == "copy_for_user"
                        else f"{target['nickname']} target never launches or resumes {target.get('target_cli') or target['cli']}"
                    ),
                },
            )
        if clean_thread:
            if caller_ident.caller != "human":
                err = PolicyDeniedError("thread-of denied on note_only target", decision=policy_decision)
                return err.exit_code, err.to_dict()
            return (
                2,
                {
                    "ok": False,
                    "error": "thread_not_supported",
                    "message": (
                        "--thread-of is not supported for cc copy_for_user notes"
                        if target["kind"] == "copy_for_user"
                        else f"--thread-of is not supported for {target['kind']} notes"
                    ),
                },
            )
    elif target["cli"] == "agy" and clean_fork:
        return (
            2,
            {
                "ok": False,
                "error": "fork_not_supported",
                "message": "--fork is only supported for Codex targets, not agy",
            },
        )

    env_tid = (_get_env_ci(env_map, "CLI_HUB_TERM_ID") or "").strip() or None
    env_task_id = (_get_env_ci(env_map, "LORDOFAGENT_TASK_ID") or "").strip() or None
    caller_is_human = caller_ident.caller == "human"

    if caller_is_human:
        parent_task_id = clean_explicit_ptask
        parent_session_key: str | None = None
        eff_card_id = clean_card
    else:
        ptask_hint = clean_explicit_ptask or env_task_id or caller_ident.caller_task_id
        parent_task_id, parent_session_key, resolved_card = _resolve_parent_in_state(
            state,
            parent_term_id=env_tid,
            parent_task_id=ptask_hint,
            ancestor_pids=None,
            get_ancestors=get_ancestors if get_ancestors is not None else toolhelp32_parent_chain,
            start_fn=start_fn,
        )
        eff_card_id = clean_card if clean_card is not None else resolved_card

    # Resolve --thread-of if provided (launch targets only)
    effective_resume_sid = clean_resume
    effective_cli_home: str | None = None

    if clean_thread is not None and target["kind"] == "launch":
        sessions = state.get("sessions", {})
        sess = sessions.get(clean_thread) if isinstance(sessions, Mapping) else None
        if isinstance(sess, Mapping):
            thread_cli = str(sess.get("cli") or "")
            thread_sid = str(sess.get("session_id") or "")
            thread_home = normalize_cli_home(
                thread_cli,
                cli_home=sess.get("cli_home"),
                transcript_path=sess.get("transcript_path"),
            )
        else:
            parsed = parse_session_key(clean_thread)
            if parsed is None:
                return (
                    2,
                    {
                        "ok": False,
                        "error": "session_not_found",
                        "message": f"Session not found: {clean_thread}",
                    },
                )
            thread_cli, thread_sid = parsed
            thread_home = None

        if thread_cli == "claude":
            return (
                2,
                {
                    "ok": False,
                    "error": "claude_launch_forbidden",
                    "message": f"Refusing to launch/resume Claude thread {clean_thread} via {target['cli']}",
                },
            )
        if thread_cli != target["cli"]:
            return (
                2,
                {
                    "ok": False,
                    "error": "cli_mismatch",
                    "message": f"Thread {clean_thread} CLI {thread_cli!r} does not match target CLI {target['cli']!r}",
                },
            )
        effective_resume_sid = thread_sid
        effective_cli_home = (
            normalize_cli_home(target["cli"], cli_home=resume_cli_home)
            if resume_cli_home is not None
            else thread_home
        )

    bundle = load_config_bundle(config_dir=config_dir)
    profile = bundle["profile"]

    # Branch A: note_only / copy_for_user note (never launches any process, never stages batches)
    # Only enter Branch A when policy evaluates to "note_only"; if policy says "allow" on a never_launch target, fail closed.
    if is_note_target and policy_decision.effect != "note_only":
        return (
            2,
            {
                "ok": False,
                "error": "claude_launch_forbidden",
                "message": (
                    "policy allowed launch_new on non-launchable target "
                    f"{target['nickname']}; interactive staging is required instead of launch"
                ),
            },
        )
    if policy_decision.effect == "note_only":
        task_id = make_task_id()
        while task_id in state.get("tasks", {}):
            task_id = make_task_id()

        task_dir = resolve_task_dir(
            task_id, cwd=cwd_path, state_dir=store.state_dir, profile=profile
        )
        task_dir.mkdir(parents=True, exist_ok=True)
        brief_path = task_dir / "brief.md"
        brief_path.write_text(raw_brief, encoding="utf-8")

        note_kind = str(target["kind"]) if is_note_target else "note_only"
        note_nickname = (
            str(target["canonical"])
            if note_kind == "copy_for_user"
            else str(target["nickname"])
        )
        note_cli = NOTE_TASK_CLI if note_kind == "copy_for_user" else NOTE_ONLY_TASK_CLI
        note_model = (
            target.get("model")
            if target.get("model") is not None
            else (target.get("target_cli") if note_kind == "copy_for_user" else target.get("cli"))
        )
        default_note_title = (
            "给 CC 的备忘"
            if note_kind == "copy_for_user"
            else f"给 {note_nickname} 的备忘"
        )
        note_message = (
            "CC 只能主动读取；内容已放进卡片，需要你手动复制给 CC"
            if note_kind == "copy_for_user"
            else "目标为仅备忘模式；内容已放进卡片，需要你手动复制"
        )

        clean_title = (
            _first_title_line(title)
            if isinstance(title, str) and title.strip()
            else (_first_title_line(raw_brief) or default_note_title)
        )
        excerpt = _trim_excerpt(raw_brief)
        note_snapshot = {
            "nickname": note_nickname,
            "cli": note_cli,
            "resolvedModel": note_model,
            "effort": None,
            "cliHome": None,
            "role": role,
        }

        def _op_note(st: dict[str, Any]) -> dict[str, Any]:
            now = utc_now_iso()
            tasks_map = st.setdefault("tasks", {})
            tid = task_id
            eff_brief_path = brief_path
            if tid in tasks_map:
                while tid in tasks_map:
                    tid = make_task_id()
                eff_dir = resolve_task_dir(
                    tid, cwd=cwd_path, state_dir=store.state_dir, profile=profile
                )
                eff_dir.mkdir(parents=True, exist_ok=True)
                eff_brief_path = eff_dir / "brief.md"
                eff_brief_path.write_text(raw_brief, encoding="utf-8")

            note_rec: dict[str, Any] = {
                "task_id": tid,
                "parent_task_id": parent_task_id,
                "parent_session_key": parent_session_key,
                "card_id": eff_card_id,
                "cli": note_cli,
                "model": note_model,
                "target_nickname": note_nickname,
                "target_snapshot": dict(note_snapshot),
                "role": role,
                "cwd": str(cwd_path),
                "cli_home": None,
                "native_session_id": None,
                "session_key": None,
                "writer": None,
                "status": "waiting_user",
                "created_at": now,
                "started_at": None,
                "ended_at": None,
                "exit_code": None,
                "retries": 0,
                "wrapper_pid": None,
                "wrapper_started_at_ms": None,
                "brief_path": str(eff_brief_path),
                "result_path": None,
                "log_path": None,
                "title": clean_title,
                "last_message_excerpt": excerpt,
                "error_reason": None,
                "requested_by": requested_by,
                "authorized_caller": caller_ident.caller,
                "authorized_caller_source": caller_ident.source,
                "authorized_caller_task_id": caller_ident.caller_task_id,
                "updated_at": now,
            }
            note_deadline_at: str | None = None
            if resolved_eta_s is not None:
                base_dt = _parse_iso_utc(now) or datetime.now(timezone.utc)
                note_deadline_at = _format_iso_utc(
                    base_dt + timedelta(seconds=resolved_eta_s)
                )
                note_rec["eta_s"] = resolved_eta_s
                note_rec["deadline_at"] = note_deadline_at
            tasks_map[tid] = note_rec
            mark_task_unread_in_state(
                st, tid, event_status="waiting_user", now=now
            )
            note_ret: dict[str, Any] = {
                "ok": True,
                "kind": note_kind,
                "task_id": tid,
                "card_id": eff_card_id,
                "brief_path": str(eff_brief_path),
                "result_path": None,
                "status": "waiting_user",
                "message": note_message,
                "target": target,
            }
            if resolved_eta_s is not None:
                note_ret["eta_s"] = resolved_eta_s
                note_ret["deadline_at"] = note_deadline_at
            return note_ret

        res = store.mutate(_op_note)
        return 0, res

    # Branch B: Launch target (`codex` or `agy`)
    active_plat_name = (
        active_plat.platform_name if active_plat is not None else sys.platform
    )
    if active_plat_name == "darwin":
        return (
            2,
            {
                "ok": False,
                "error": "unsupported_platform",
                "unsupported": True,
                "platform": "darwin",
                "cli": str(target["cli"]),
                "target": target,
                "message": (
                    f"macOS (experimental) background delegation is unsupported in LordOfAgent {CORE_VERSION}; "
                    "interactive terminal sessions use the POSIX thin launcher instead of PowerShell executors."
                ),
            },
        )

    if (is_resume_req or resolved_target_wid is not None) and not is_fork_req:
        from .roundtable import find_active_roundtable_for_task

        rt_lock = find_active_roundtable_for_task(
            state,
            task_id=target_tid_hint,
            work_id=resolved_target_wid,
        )
        if rt_lock is not None:
            return (
                2,
                {
                    "ok": False,
                    "error": "roundtable_member_locked",
                    "operation": "delegate_resume",
                    "roundtable_id": rt_lock["roundtable_id"],
                    "round": rt_lock["round"],
                    "participant_id": rt_lock["participant_id"],
                    "task_id": target_tid_hint or rt_lock.get("task_id"),
                    "work_id": resolved_target_wid or rt_lock.get("work_id"),
                    "message": (
                        f"Refusing generic resume on active roundtable member "
                        f"{rt_lock['participant_id']!r} (roundtable={rt_lock['roundtable_id']}). "
                        "Use 'hub roundtable detach' first if independent intervention is required."
                    ),
                },
            )

    if (
        isinstance(resolved_target_work, Mapping)
        and resolved_target_wid is not None
        and not is_legacy_followup_call
    ):
        work_round_ids = [str(r) for r in (resolved_target_work.get("round_ids") or []) if isinstance(r, str)]
        work_is_live = any(
            isinstance(pre_tasks.get(r), Mapping)
            and str(pre_tasks[r].get("status") or "") in ACTIVE_TASK_STATUSES
            for r in work_round_ids
        ) or bool(resolved_target_work.get("queue"))
        if work_is_live:
            from .tasks import follow_up_task

            rc_q, res_q = follow_up_task(
                store,
                task_id=resolved_target_wid,
                brief_text=raw_brief,
                title=title,
                eta=resolved_eta_s,
                isolate=True if isolate else None,
                requested_by=requested_by,
                env=env,
                get_start_time_ms=get_start_time_ms,
                config_dir=config_dir,
                get_ancestors=get_ancestors,
                proc_map=proc_map,
                cmdline_fn=cmdline_fn,
                ui_verify_fn=ui_verify_fn,
            )
            if res_q.get("ok"):
                res_q.setdefault("target", target)
            return rc_q, res_q

    cli = str(target["cli"])
    snapshot_cli_home = (
        target_snapshot_override.get("cliHome")
        if isinstance(target_snapshot_override, Mapping)
        else None
    )
    prior_task_cli_home = (
        pre_tasks[target_tid_hint].get("cli_home")
        if (
            effective_resume_sid
            and target_tid_hint
            and isinstance(pre_tasks.get(target_tid_hint), Mapping)
        )
        else None
    )
    explicit_home_hint = (
        resume_cli_home
        if resume_cli_home is not None
        else (
            resolved_target_work.get("cli_home")
            if isinstance(resolved_target_work, Mapping) and resolved_target_work.get("cli_home")
            else (
                prior_task_cli_home
                if prior_task_cli_home
                else (effective_cli_home if effective_cli_home is not None else snapshot_cli_home)
            )
        )
    )
    exec_mode = (
        "resume"
        if effective_resume_sid
        else ("fork" if clean_fork else "new")
    )
    task_id = make_task_id()
    while task_id in state.get("tasks", {}):
        task_id = make_task_id()

    base_cwd_path = cwd_path
    exec_cwd_path = cwd_path
    isolation_info: dict[str, Any] | None = None
    eff_isolate = bool(isolate) or bool(
        isinstance(resolved_target_work, Mapping) and resolved_target_work.get("isolate")
    )
    if eff_isolate:
        iso_base_path = base_cwd_path
        iso_src_path = base_cwd_path
        iso_root_bm: str | None = None
        if isinstance(resolved_target_work, Mapping):
            if resolved_target_work.get("base_cwd"):
                iso_base_path = Path(str(resolved_target_work["base_cwd"])).expanduser().resolve()
            if resolved_target_work.get("root_baseline_manifest_path"):
                iso_root_bm = str(resolved_target_work["root_baseline_manifest_path"])
            for prior_rid in reversed([str(r) for r in (resolved_target_work.get("round_ids") or []) if isinstance(r, str)]):
                pt = pre_tasks.get(prior_rid)
                if isinstance(pt, Mapping) and isinstance(pt.get("isolation"), Mapping) and pt["isolation"].get("enabled"):
                    p_iso = pt["isolation"]
                    if not resolved_target_work.get("base_cwd") and p_iso.get("base_cwd"):
                        iso_base_path = Path(str(p_iso["base_cwd"])).expanduser().resolve()
                    if not iso_root_bm and p_iso.get("root_baseline_manifest_path"):
                        iso_root_bm = str(p_iso["root_baseline_manifest_path"])
                    p_cwd = p_iso.get("isolated_cwd")
                    if isinstance(p_cwd, str) and p_cwd.strip() and Path(p_cwd).is_dir():
                        iso_src_path = Path(p_cwd).expanduser().resolve()
                    break
        try:
            isolation_info = prepare_isolated_tree(
                iso_src_path,
                task_id,
                base_cwd=iso_base_path,
                root_baseline_manifest_path=iso_root_bm,
            )
        except Exception as exc:
            return (
                2,
                {
                    "ok": False,
                    "error": "isolation_failed",
                    "message": f"Failed to prepare isolated working tree: {exc}",
                },
            )
        base_cwd_path = iso_base_path
        exec_cwd_path = Path(isolation_info["isolated_cwd"]).expanduser().resolve()

    plan_env: Mapping[str, str] = env_map
    has_env_py = bool((_get_env_ci(env_map, "LORDOFAGENT_PYTHON") or "").strip())
    prof_py = (profile.get("paths") or {}).get("python")
    has_prof_py = isinstance(prof_py, str) and bool(prof_py.strip())
    if not has_env_py and not has_prof_py and sys.executable:
        plan_env_dict = dict(env_map)
        _set_env_ci(plan_env_dict, "LORDOFAGENT_PYTHON", sys.executable)
        plan_env = plan_env_dict
    try:
        plan = build_execution_plan(
            cli=cli,
            to=None if snap_target_used else to,
            role=effective_role,
            caller_role=caller_ident.caller_role,
            mode=exec_mode,
            cwd=exec_cwd_path,
            model=explicit_model,
            effort=target.get("effort"),
            read_only=(effective_role == "reviewer"),
            resume_sid=effective_resume_sid,
            fork_sid=clean_fork,
            agy_home=explicit_home_hint if cli == "agy" else None,
            codex_home=explicit_home_hint if cli == "codex" else None,
            task_text=raw_brief,
            state_dir=store.state_dir,
            config_dir=config_dir,
            target_snapshot=target_snapshot_override if snap_target_used else None,
            env=plan_env,
            _bundle=bundle,
        )
    except ClaudeForbiddenError as exc:
        if isolation_info is not None:
            cleanup_isolated_tree(isolation_info)
        return (
            2,
            {
                "ok": False,
                "error": "claude_launch_forbidden",
                "message": str(exc),
            },
        )
    except (PermissionWideningError, ForbiddenModelError) as exc:
        if isolation_info is not None:
            cleanup_isolated_tree(isolation_info)
        return (
            2,
            {
                "ok": False,
                "error": exc.error_code,
                "message": str(exc),
            },
        )
    except ValueError as exc:
        if isolation_info is not None:
            cleanup_isolated_tree(isolation_info)
        if str(exc).startswith("agy_isolation_unavailable"):
            return (
                2,
                {
                    "ok": False,
                    "error": "agy_isolation_unavailable",
                    "message": str(exc),
                },
            )
        raise

    effective_cli_home = normalize_cli_home(cli, cli_home=plan.get("cliHome"))
    wrapper_dir = _resolve_wrapper_dir(env_map)
    wrapper_name = "invoke_codex.ps1" if cli == "codex" else "invoke_agy.ps1"
    wrapper_path = wrapper_dir / wrapper_name
    _, rt_vid = _detect_runtime_root_and_version(wrapper_path)
    if rt_vid is None:
        _, rt_vid = _detect_runtime_root_and_version(Path(__file__))
    pinned_acct = _build_pinned_account(cli, plan, effective_cli_home)
    snapshot_model = plan.get("model")
    effective_launch_model = (
        str(target["model"]).strip()
        if cli != "agy" and isinstance(target.get("model"), str) and str(target["model"]).strip()
        else snapshot_model
    )
    target_snapshot = {
        "nickname": str(target["nickname"]),
        "cli": cli,
        "resolvedModel": snapshot_model,
        "effort": target.get("effort"),
        "cliHome": str(effective_cli_home) if effective_cli_home else None,
        "role": effective_role,
    }

    task_dir = resolve_task_dir(
        task_id, cwd=base_cwd_path, state_dir=store.state_dir, profile=profile
    )
    task_dir.mkdir(parents=True, exist_ok=True)
    brief_path = task_dir / "brief.md"
    result_path = task_dir / "result.md"
    log_path = task_dir / "log.jsonl"
    brief_path.write_text(raw_brief, encoding="utf-8")

    assigned_work_id: str | None = None
    assigned_owner_ref: dict[str, Any] | None = None
    assigned_spawned_in: str | None = None
    assigned_forked_from: str | None = None
    emitted_resume_event_id: str | None = None
    reg_parent_task_id = parent_task_id
    reg_card_id = eff_card_id
    reg_eta_s = resolved_eta_s

    if not is_legacy_followup_call:
        if resolved_target_wid is not None and isinstance(resolved_target_work, Mapping):
            assigned_work_id = resolved_target_wid
            assigned_owner_ref = normalize_owner_ref(resolved_target_work.get("owner_ref"))
            assigned_spawned_in = resolved_target_work.get("spawned_in_round")
            reg_card_id = resolved_target_work.get("card_id") or eff_card_id
            same_work_rids = set(str(r) for r in (resolved_target_work.get("round_ids") or []))
            reg_parent_task_id = (
                assigned_spawned_in
                if (
                    assigned_owner_ref.get("kind") == "task"
                    and isinstance(assigned_spawned_in, str)
                    and assigned_spawned_in not in same_work_rids
                )
                else None
            )
            if reg_eta_s is None:
                prev_rids = [str(r) for r in (resolved_target_work.get("round_ids") or []) if isinstance(r, str)]
                if prev_rids and isinstance(pre_tasks.get(prev_rids[-1]), Mapping):
                    p_eta = pre_tasks[prev_rids[-1]].get("eta_s")
                    if type(p_eta) is int and p_eta > 0:
                        reg_eta_s = p_eta
        else:
            assigned_work_id = make_work_id()
            while assigned_work_id in pre_works:
                assigned_work_id = make_work_id()
            assigned_owner_ref, assigned_spawned_in, reg_card_id = _resolve_owner_ref_for_dispatch(
                caller_ident=caller_ident,
                parent_task_id=parent_task_id,
                parent_session_key=parent_session_key,
                card_id=eff_card_id,
                owner_session_key=owner_session_key,
                explicit_parent_task_id=clean_explicit_ptask,
                tasks_map=pre_tasks,
                replaces_work=replaces_work_obj,
            )
            if is_fork_req and clean_fork:
                fork_src_w = next(
                    (
                        wid
                        for wid, wobj in pre_works.items()
                        if isinstance(wobj, Mapping) and wobj.get("native_session_id") == clean_fork
                    ),
                    None,
                )
                if fork_src_w is None and target_tid_hint and isinstance(pre_tasks.get(target_tid_hint), Mapping):
                    fork_src_w = pre_tasks[target_tid_hint].get("work_id") or target_tid_hint
                assigned_forked_from = fork_src_w or clean_fork

    reg_res = register_task(
        store,
        cli=cli,
        model=effective_launch_model,
        role=effective_role,
        cwd=str(exec_cwd_path),
        brief_path=brief_path,
        title=title,
        log_path=log_path,
        result_path=result_path,
        cli_home=effective_cli_home,
        native_session_id=effective_resume_sid,
        parent_term_id=None if caller_is_human else env_tid,
        parent_task_id=reg_parent_task_id,
        task_id_override=task_id,
        target_nickname=str(target["nickname"]),
        effort=target.get("effort"),
        requested_by=requested_by,
        authorized_caller=caller_ident.caller,
        authorized_caller_source=caller_ident.source,
        authorized_caller_task_id=caller_ident.caller_task_id,
        explicit_parent_session_key=parent_session_key,
        explicit_card_id=reg_card_id,
        resolve_parent_from_env=False,
        initial_followups=None if assigned_work_id else initial_followups,
        target_snapshot=target_snapshot,
        eta_s=reg_eta_s,
        work_id=assigned_work_id,
        owner_ref=assigned_owner_ref,
        spawned_in_round=assigned_spawned_in,
        requested_by_caller=caller_ident.caller,
        forked_from=assigned_forked_from,
        replaces=replaces_work_id,
        followup_auth={
            "caller": caller_ident.caller,
            "caller_source": caller_ident.source,
            "caller_task_id": caller_ident.caller_task_id,
            "caller_role": caller_ident.caller_role,
            "ui_token_verified": caller_ident.ui_token_verified,
            "requested_by": requested_by,
        }
        if assigned_work_id
        else None,
        runtime_version_id=rt_vid,
        wrapper_script_path=wrapper_path,
        pinned_account=pinned_acct,
        isolation=isolation_info,
        initial_status="starting",
        get_ancestors=get_ancestors,
        get_start_time_ms=start_fn,
    )
    reg_task_obj = reg_res.get("task") if isinstance(reg_res, Mapping) else {}
    task_wrapper_token = (
        reg_task_obj.get("wrapper_token") if isinstance(reg_task_obj, Mapping) else None
    )
    task_exec_gen = (
        reg_task_obj.get("execution_generation")
        if isinstance(reg_task_obj, Mapping)
        else None
    )

    if resolved_target_wid is not None and assigned_work_id == resolved_target_wid:
        def _emit_resume_ev(st: dict[str, Any]) -> str | None:
            w = st.get("works", {}).get(assigned_work_id)
            if not isinstance(w, dict):
                return None
            w["last_blocking_reason"] = None
            trec = st.get("tasks", {}).get(task_id)
            if isinstance(trec, dict):
                trec["start_receipt"] = {
                    "status": "pending",
                    "created_at": utc_now_iso(),
                    "launcher_pid": os.getpid(),
                    "launcher_started_at_ms": start_fn(os.getpid()),
                }
            ev = _append_owner_event_in_state(
                st,
                owner_ref=w.get("owner_ref") or {},
                event_type="已续跑",
                work_id=assigned_work_id,
                round_id=task_id,
                trigger_round_id=task_id,
                spawned_in_round=w.get("spawned_in_round"),
                triggered_by=caller_ident.caller,
                triggered_by_task_id=caller_ident.caller_task_id,
                reason="resume",
            )
            return str(ev["event_id"])

        emitted_resume_event_id = store.mutate(_emit_resume_ev)

    eff_card_id = reg_card_id

    allow_handover = resolve_auto_handover(policy_decision, profile)
    if effective_resume_sid:
        def _reserve_delegate_writer(st: dict[str, Any]) -> dict[str, Any]:
            trec = st.get("tasks", {}).get(task_id)
            if isinstance(trec, dict) and str(trec.get("status") or "") in ("cancelling", "cancelled", "stop_unconfirmed"):
                return {"ok": False, "cancelled": True}
            return reserve_session_writer_in_state(
                st,
                task_id=task_id,
                cli=cli,
                native_session_id=effective_resume_sid,
                cli_home=effective_cli_home,
                generation=str(task_exec_gen or ""),
                reservation_state="reserved",
            )

        wc = store.mutate(_reserve_delegate_writer)
        if wc.get("cancelled"):
            return (
                2,
                {
                    "ok": False,
                    "error": "cancelled_during_spawn",
                    "task_id": task_id,
                    **({"work_id": assigned_work_id} if assigned_work_id else {}),
                    "message": f"Task {task_id} was cancelled before launch",
                },
            )
        if wc.get("blocked") and wc.get("writerType") == "terminal" and allow_handover:
            _run_handover_preflight(
                store,
                cli=cli,
                native_session_id=effective_resume_sid,
                cli_home=effective_cli_home,
                task_id=task_id,
                allow_handover=True,
                env_map=env_map,
                start_fn=start_fn,
            )
            wc = store.mutate(_reserve_delegate_writer)
        if wc.get("blocked"):
            finish_task(
                store,
                task_id=task_id,
                status="failed",
                exit_code=3,
                error_reason="writer_busy",
                config_dir=config_dir,
            )
            return (
                3,
                {
                    "ok": False,
                    "error": "writer_busy",
                    "task_id": task_id,
                    **({"work_id": assigned_work_id} if assigned_work_id else {}),
                    "card_id": eff_card_id,
                    "result_path": str(result_path),
                    "target": target,
                    "blockedBy": wc.get("blockedBy"),
                },
            )

    if _is_claude_wrapper_path(wrapper_path):
        finish_task(
            store,
            task_id=task_id,
            status="failed",
            exit_code=2,
            error_reason="claude_launch_forbidden",
            config_dir=config_dir,
        )
        return (
            2,
            {
                "ok": False,
                "error": "claude_launch_forbidden",
                "task_id": task_id,
                "message": f"Refusing forbidden wrapper path: {wrapper_path}",
            },
        )
    if not wrapper_path.is_file():
        finish_task(
            store,
            task_id=task_id,
            status="failed",
            exit_code=2,
            error_reason=f"wrapper not found: {wrapper_path}",
            config_dir=config_dir,
        )
        return (
            2,
            {
                "ok": False,
                "error": "wrapper_not_found",
                "task_id": task_id,
                "card_id": eff_card_id,
                "message": f"Delegation wrapper not found: {wrapper_path}",
            },
        )

    ps_args = _build_wrapper_ps_args(
        wrapper_path=wrapper_path,
        brief_path=brief_path,
        cwd_path=exec_cwd_path,
        role=effective_role,
        effective_launch_model=effective_launch_model,
        log_path=log_path,
        result_path=result_path,
        cli=cli,
        plan=plan,
        effective_cli_home=effective_cli_home,
        effective_resume_sid=effective_resume_sid,
        fork_sid=clean_fork,
    )

    child_env = _build_child_env(
        env_map,
        task_id=task_id,
        state_dir=store.state_dir,
        codex_home=effective_cli_home if cli == "codex" and effective_cli_home else None,
        python_exe=plan.get("pythonExecutable"),
        node_exe=plan.get("nodeExecutable"),
        cli=cli,
        cli_exe=plan.get("executable") if not plan.get("codexRuntimeModule") else None,
        config_dir=config_dir,
        wrapper_token=task_wrapper_token,
        execution_generation=task_exec_gen,
        pinned_home=effective_cli_home,
        pinned_home_key=pinned_acct.get("home_key"),
    )

    try:
        proc = _spawn_round_wrapper(
            ps_args,
            task_dir=task_dir,
            child_env=child_env,
            cwd_path=exec_cwd_path,
        )
    except OSError as exc:
        finish_task(
            store,
            task_id=task_id,
            status="failed",
            exit_code=2,
            error_reason=f"failed to spawn wrapper: {exc}",
            config_dir=config_dir,
        )
        return (
            2,
            {
                "ok": False,
                "error": "launch_failed",
                "task_id": task_id,
                **({"work_id": assigned_work_id} if assigned_work_id else {}),
                "card_id": eff_card_id,
                "message": f"Failed to launch wrapper: {exc}",
            },
        )

    wrapper_pid = proc.pid
    wrapper_started_ms = start_fn(wrapper_pid)

    def _record_pid(st: dict[str, Any]) -> bool:
        trec = st.get("tasks", {}).get(task_id)
        if not isinstance(trec, dict):
            return False
        now_l = utc_now_iso()
        trec["wrapper_pid"] = wrapper_pid
        if wrapper_started_ms is not None:
            trec["wrapper_started_at_ms"] = wrapper_started_ms
        if str(trec.get("status") or "") in ("cancelling", "cancelled", "stop_unconfirmed"):
            trec["updated_at"] = now_l
            return True
        for rrec in (st.get("writer_reservations") or {}).values():
            if isinstance(rrec, dict) and rrec.get("task_id") == task_id:
                rrec["wrapper_pid"] = wrapper_pid
                if wrapper_started_ms is not None:
                    rrec["wrapper_started_at_ms"] = wrapper_started_ms
                rrec["updated_at"] = now_l
        rec_r = trec.get("start_receipt")
        if isinstance(rec_r, dict):
            rec_r["status"] = "launched"
            rec_r["wrapper_pid"] = wrapper_pid
            rec_r["launched_at"] = now_l
        trec["updated_at"] = now_l
        return False

    cancelled_during_spawn = bool(store.mutate(_record_pid))
    if cancelled_during_spawn:
        _kill_pid_tree_best_effort(wrapper_pid)
        def _fin_cancel_spawn(st: dict[str, Any]) -> None:
            trec = st.get("tasks", {}).get(task_id)
            if isinstance(trec, dict):
                now_c = utc_now_iso()
                trec["status"] = "cancelled"
                trec["writer"] = None
                trec["ended_at"] = trec.get("ended_at") or now_c
                trec["updated_at"] = now_c
            release_writer_reservation_in_state(st, task_id=task_id)
        store.mutate(_fin_cancel_spawn)
        return (
            2,
            {
                "ok": False,
                "error": "cancelled_during_spawn",
                "task_id": task_id,
                **({"work_id": assigned_work_id} if assigned_work_id else {}),
                "message": f"Task {task_id} was cancelled during wrapper spawn",
            },
        )

    ret_payload: dict[str, Any] = {
        "ok": True,
        "task_id": task_id,
        "card_id": eff_card_id,
        "cwd": str(exec_cwd_path),
        "result_path": str(result_path),
        "log_path": str(log_path),
        "brief_path": str(brief_path),
        "wrapper_pid": wrapper_pid,
        "target": target,
    }
    if isolation_info is not None:
        ret_payload["isolation"] = isolation_info
        ret_payload["isolated_cwd"] = isolation_info.get("isolated_cwd")
    if assigned_work_id is not None:
        ret_payload["work_id"] = assigned_work_id
        ret_payload["round_id"] = task_id
        ret_payload["round_no"] = reg_res.get("round_no")
    if emitted_resume_event_id is not None:
        ret_payload["owner_event_id"] = emitted_resume_event_id
        ret_payload["owner_event_emitted"] = True
    if reg_eta_s is not None:
        reg_task = reg_res.get("task") if isinstance(reg_res, Mapping) else None
        ret_payload["eta_s"] = reg_eta_s
        if isinstance(reg_task, Mapping) and reg_task.get("deadline_at") is not None:
            ret_payload["deadline_at"] = reg_task.get("deadline_at")
    return (0, ret_payload)
