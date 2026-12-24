"""Command-line interface (`hub`) for LordOfAgent v1."""

from __future__ import annotations

import argparse
import copy
import json
import os
from pathlib import Path
import re
import sys
from typing import Any, Sequence

from .schema import (
    CORE_PROTOCOL_VERSION,
    CORE_VERSION,
    MIN_EXTENSION_VERSION,
    PACKING_MODES,
    SCHEMA_VERSION,
    SESSION_STATUSES,
    SUPPORTED_CLIS,
    TASK_ROLES,
    TERMINAL_BACKENDS,
    is_term_target_key,
    make_session_key,
    make_term_target_key,
    utc_now_iso,
)
from .state import (
    CorruptStateError,
    StateStore,
    resolve_runtime_dir,
)

VALID_STAGED_POLICIES: tuple[str, ...] = ("refuse", "withdraw", "keep")
VALID_POLICY_CALLERS: tuple[str, ...] = ("human", "claude", "codex", "agy", "unknown")
VALID_POLICY_TARGETS: tuple[str, ...] = ("codex", "agy", "claude")
VALID_POLICY_ACTIONS: tuple[str, ...] = (
    "launch_new",
    "resume",
    "stage_into_interactive",
    "read",
)
VALID_POLICY_EFFECTS: tuple[str, ...] = ("allow", "note_only", "deny")
VALID_RESUME_SCOPES: tuple[str, ...] = ("owned_task_tree", "any")

_LAZY_EXPORTS: dict[str, tuple[str, str]] = {
    "resolve_all_cli_accounts": (".accounts", "resolve_all_cli_accounts"),
    "resolve_cli_account": (".accounts", "resolve_cli_account"),
    "compute_target_summaries": (".batch", "compute_target_summaries"),
    "copy_batch_by_id": (".batch", "copy_batch_by_id"),
    "dismiss_receipt_by_id": (".batch", "dismiss_receipt_by_id"),
    "edit_staged_item": (".batch", "edit_staged_item"),
    "get_attach_options": (".batch", "get_attach_options"),
    "get_batch_by_id": (".batch", "get_batch_by_id"),
    "get_latest_complete_round": (".batch", "get_latest_complete_round"),
    "preview_item": (".batch", "preview_item"),
    "reconcile_stale_verifying": (".batch", "reconcile_stale_verifying"),
    "reconfirm_batch": (".batch", "reconfirm_batch"),
    "retarget_batch": (".batch", "retarget_batch"),
    "stage_item": (".batch", "stage_item"),
    "unstage_item": (".batch", "unstage_item"),
    "verify_batch_by_id": (".batch", "verify_batch_by_id"),
    "verify_batch_receipts": (".batch", "verify_batch_receipts"),
    "bind_session": (".binding", "bind_session"),
    "close_terminal": (".binding", "close_terminal"),
    "focus_terminal": (".binding", "focus_terminal"),
    "import_session": (".binding", "import_session"),
    "is_live_loa_interactive_session": (".binding", "is_live_loa_interactive_session"),
    "reap_dead_terminals": (".binding", "reap_dead_terminals"),
    "mark_reopen_failed": (".binding", "mark_reopen_failed"),
    "register_terminal": (".binding", "register_terminal"),
    "register_terminal_in_card": (".binding", "register_terminal_in_card"),
    "set_session_note": (".binding", "set_session_note"),
    "set_session_user_label": (".binding", "set_session_user_label"),
    "unbind": (".binding", "unbind"),
    "upsert_session": (".binding", "upsert_session"),
    "add_card_member": (".cards", "add_card_member"),
    "create_card": (".cards", "create_card"),
    "delete_card": (".cards", "delete_card"),
    "list_cards": (".cards", "list_cards"),
    "move_card_member": (".cards", "move_card_member"),
    "remove_card_member": (".cards", "remove_card_member"),
    "rename_card": (".cards", "rename_card"),
    "reorder_card": (".cards", "reorder_card"),
    "set_card_collapsed": (".cards", "set_card_collapsed"),
    "set_card_note": (".cards", "set_card_note"),
    "CLEANUP_CATEGORIES": (".cleanup", "CLEANUP_CATEGORIES"),
    "apply_cleanup": (".cleanup", "apply_cleanup"),
    "inventory_integrations": (".cleanup", "inventory_integrations"),
    "ConfigError": (".config", "ConfigError"),
    "ConfigTransactionError": (".config", "ConfigTransactionError"),
    "apply_config_transaction": (".config", "apply_config_transaction"),
    "get_config_bundle_with_versions": (".config", "get_config_bundle_with_versions"),
    "load_config_bundle": (".config", "load_config_bundle"),
    "validate_config": (".config", "validate_config"),
    "delegate_task": (".delegate", "delegate_task"),
    "merge_isolated_tree": (".isolation", "merge_isolated_tree"),
    "format_doctor_report": (".doctor", "format_doctor_report"),
    "run_doctor": (".doctor", "run_doctor"),
    "ForbiddenModelError": (".execution", "ForbiddenModelError"),
    "PermissionWideningError": (".execution", "PermissionWideningError"),
    "apply_exec_plan_policy": (".execution", "apply_exec_plan_policy"),
    "build_execution_plan": (".execution", "build_execution_plan"),
    "adopt_hooks": (".hooks_manage", "adopt_hooks"),
    "apply_hooks": (".hooks_manage", "apply_hooks"),
    "doctor_hooks": (".hooks_manage", "doctor_hooks"),
    "plan_hooks": (".hooks_manage", "plan_hooks"),
    "remove_hooks": (".hooks_manage", "remove_hooks"),
    "import_legacy_config": (".legacy_import", "import_legacy_config"),
    "render_batch": (".packer", "render_batch"),
    "get_platform": (".platform", "get_platform"),
    "PolicyError": (".policy", "PolicyError"),
    "ReviewerEscalationError": (".policy", "ReviewerEscalationError"),
    "check_reviewer_non_escalation": (".policy", "check_reviewer_non_escalation"),
    "evaluate_policy": (".policy", "evaluate_policy"),
    "explain_policy": (".policy", "explain_policy"),
    "resolve_caller": (".policy", "resolve_caller"),
    "set_policy_rule": (".policy", "set_policy_rule"),
    "ClaudeForbiddenError": (".roster", "ClaudeForbiddenError"),
    "get_resolved_role_defaults": (".roster", "get_resolved_role_defaults"),
    "get_roster_defaults": (".roster", "get_roster_defaults"),
    "list_roster": (".roster", "list_roster"),
    "list_roster_entries": (".roster", "list_roster_entries"),
    "DeployRuntimeError": (".runtime_deploy", "DeployRuntimeError"),
    "DeploySourceRequiredError": (".runtime_deploy", "DeploySourceRequiredError"),
    "LiveRuntimeDeployBlockedError": (".runtime_deploy", "LiveRuntimeDeployBlockedError"),
    "apply_runtime_deploy": (".runtime_deploy", "apply_runtime_deploy"),
    "build_dry_run_payload": (".runtime_deploy", "build_dry_run_payload"),
    "rollback_runtime_deploy": (".runtime_deploy", "rollback_runtime_deploy"),
    "install_skills": (".skills_install", "install_skills"),
    "list_installed_skills": (".skills_install", "list_installed_skills"),
    "remove_skills": (".skills_install", "remove_skills"),
    "handle_conversation_command": (".conversation", "handle_conversation_command"),
    "register_conversation_subparser": (".conversation", "register_conversation_subparser"),
    "handle_roundtable_command": (".roundtable", "handle_roundtable_command"),
    "register_roundtable_subparser": (".roundtable", "register_roundtable_subparser"),
    "handle_usage_command": (".usage", "handle_usage_command"),
    "register_usage_subparser": (".usage", "register_usage_subparser"),
    "TerminalHandle": (".terminal_backend", "TerminalHandle"),
    "TerminalLaunchError": (".terminal_backend", "TerminalLaunchError"),
    "WtMissingError": (".terminal_backend", "WtMissingError"),
    "get_terminal_backend": (".terminal_backend", "get_terminal_backend"),
    "refresh_session_titles": (".titles", "refresh_session_titles"),
    "format_read_output": (".transcripts", "format_read_output"),
    "format_read_structured": (".transcripts", "format_read_structured"),
    "read_account_usage_files_enabled": (".transcripts", "read_account_usage_files_enabled"),
    "read_transcript": (".transcripts", "read_transcript"),
}


def __getattr__(name: str) -> Any:
    target = _LAZY_EXPORTS.get(name)
    if target is not None:
        import importlib

        mod = importlib.import_module(target[0], __package__)
        val = getattr(mod, target[1])
        globals()[name] = val
        return val
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")

_RUNTIME_ROOT_OVERRIDE: str | None = None
_RUNTIME_VERSION_ID: str | None = None


def parse_turns_spec(spec: str | None) -> list[int] | None:
    """Parse turn specification like '8,9,10' or '1-3,8' into sorted unique ints."""
    if spec is None or not spec.strip():
        return None
    turns: set[int] = set()
    for part in spec.split(","):
        token = part.strip()
        if not token:
            continue
        if "-" in token:
            left_s, right_s = token.split("-", 1)
            start = int(left_s.strip())
            end = int(right_s.strip())
            if start > end:
                raise ValueError(f"Invalid descending turn range: {token!r}")
            for n in range(start, end + 1):
                turns.add(n)
        else:
            turns.add(int(token))
    if not turns:
        raise ValueError("Turn specification produced zero turns")
    return sorted(turns)


def _collect_evidence_files(
    evidence_paths: Sequence[str] | None,
    evidence_full: Sequence[str | bool] | None,
) -> list[dict[str, Any]]:
    by_path: dict[str, dict[str, Any]] = {}
    ordered_keys: list[str] = []

    for p in evidence_paths or []:
        clean = str(p).strip()
        if clean and clean not in by_path:
            by_path[clean] = {
                "path": clean,
                "display_path": clean,
                "include_content": False,
            }
            ordered_keys.append(clean)

    for entry in evidence_full or []:
        if entry is True:
            for k in ordered_keys:
                by_path[k]["include_content"] = True
        else:
            clean = str(entry).strip()
            if not clean:
                continue
            if clean not in by_path:
                by_path[clean] = {
                    "path": clean,
                    "display_path": clean,
                    "include_content": True,
                }
                ordered_keys.append(clean)
            else:
                by_path[clean]["include_content"] = True

    return [by_path[k] for k in ordered_keys]


def _resolve_session_ref(state: dict[str, Any], ref: str) -> str:
    sessions = state.get("sessions", {})
    if ref in sessions:
        return ref
    by_id = [k for k, s in sessions.items() if s.get("session_id") == ref]
    if len(by_id) == 1:
        return by_id[0]
    by_label = [k for k, s in sessions.items() if s.get("label") == ref]
    if len(by_label) == 1:
        return by_label[0]
    return ref


def _resolve_target_ref(state: dict[str, Any], ref: str) -> str:
    if is_term_target_key(ref):
        return ref
    if ref in state.get("sessions", {}):
        return ref
    if ref in state.get("terminals", {}):
        return make_term_target_key(ref)
    return _resolve_session_ref(state, ref)


def _ps_single_quote(value: str) -> str:
    if os.name == "nt":
        from .platform import get_platform

        return get_platform().quote_shell_arg(value)
    from .platform.win32 import ps_single_quote

    return ps_single_quote(value)


def _format_codex_command(py_exe: str, script_path: Path) -> str:
    if os.name == "nt":
        from .platform import get_platform

        return get_platform().format_hook_command("codex", py_exe, script_path)
    return f'"{py_exe}" -S "{script_path}"'


def _format_claude_command(py_exe: str, script_path: Path) -> str:
    if os.name == "nt":
        from .platform import get_platform

        return get_platform().format_hook_command("claude", py_exe, script_path)
    return f'"{py_exe}" -S "{script_path}"'


def _build_dry_run_hooks_payload() -> dict[str, Any]:
    base_root = (
        Path(_RUNTIME_ROOT_OVERRIDE)
        if _RUNTIME_ROOT_OVERRIDE
        else Path(__file__).resolve().parent.parent.parent
    )
    hooks_dir = base_root / "hooks"
    py_exe = sys.executable

    claude_cmd = _format_claude_command(py_exe, hooks_dir / "claude_hook.py")
    codex_cmd = _format_codex_command(py_exe, hooks_dir / "codex_hook.py")
    if os.name == "nt":
        from .platform import get_platform

        agy_cmd = get_platform().format_hook_command("agy", py_exe, hooks_dir / "agy_hook.py")
    else:
        agy_cmd = f'"{py_exe}" -S "{hooks_dir / "agy_hook.py"}"'

    claude_cfg = {
        "hooks": {
            "SessionStart": [
                {"hooks": [{"type": "command", "command": claude_cmd, "timeout": 15}]}
            ],
            "UserPromptSubmit": [
                {"hooks": [{"type": "command", "command": claude_cmd, "timeout": 15}]}
            ],
            "Stop": [
                {"hooks": [{"type": "command", "command": claude_cmd, "timeout": 15}]}
            ],
            "PermissionRequest": [
                {
                    "matcher": "*",
                    "hooks": [{"type": "command", "command": claude_cmd, "timeout": 15}],
                }
            ],
            "Notification": [
                {
                    "matcher": "*",
                    "hooks": [{"type": "command", "command": claude_cmd, "timeout": 15}],
                }
            ],
            "PreCompact": [
                {"hooks": [{"type": "command", "command": claude_cmd, "timeout": 15}]}
            ],
        }
    }

    codex_cfg = {
        "description": "LordOfAgent Hub hooks for Codex CLI",
        "hooks": {
            "SessionStart": [
                {
                    "matcher": "startup|resume",
                    "hooks": [
                        {"type": "command", "command": codex_cmd, "timeout": 15}
                    ],
                }
            ],
            "UserPromptSubmit": [
                {
                    "hooks": [
                        {
                            "type": "command",
                            "command": codex_cmd,
                            "timeout": 15,
                            "additionalContextLimit": 10000,
                        }
                    ]
                }
            ],
            "Stop": [
                {
                    "hooks": [
                        {
                            "type": "command",
                            "command": codex_cmd,
                            "timeout": 15,
                            "async": True,
                        }
                    ]
                }
            ],
            "PermissionRequest": [
                {
                    "matcher": "*",
                    "hooks": [
                        {
                            "type": "command",
                            "command": codex_cmd,
                            "timeout": 15,
                            "async": True,
                        }
                    ],
                }
            ],
            "PreCompact": [
                {
                    "hooks": [
                        {
                            "type": "command",
                            "command": codex_cmd,
                            "timeout": 15,
                            "async": True,
                        }
                    ]
                }
            ],
            "Interrupt": [
                {
                    "hooks": [
                        {"type": "command", "command": codex_cmd, "timeout": 3}
                    ]
                }
            ],
        },
    }

    agy_cfg = {
        "lordofagent": {
            "SessionStart": [
                {"type": "command", "command": agy_cmd, "timeout": 15}
            ],
            "PreInvocation": [
                {"type": "command", "command": agy_cmd, "timeout": 15}
            ],
            "Stop": [
                {"type": "command", "command": agy_cmd, "timeout": 15}
            ],
        }
    }

    return {
        "ok": True,
        "dry_run": True,
        "files_written": 0,
        "targets": {
            "claude": {
                "target_path": "~/.claude/settings.json (or $CLAUDE_CONFIG_DIR/settings.json)",
                "config": claude_cfg,
            },
            "codex": {
                "target_path": "~/.codex/hooks.json (or <project>/.codex/hooks.json)",
                "note": "Codex interactive TUI requires a one-time /hooks approval inside the terminal to trust project hooks.",
                "config": codex_cfg,
            },
            "agy": {
                "target_path": "~/.gemini/config/hooks.json (or <project>/.agents/hooks.json)",
                "config": agy_cfg,
            },
        },
    }


_KNOWN_TOP_COMMANDS: frozenset[str] = frozenset(
    {
        "sessions",
        "session",
        "read",
        "preview",
        "attach-options",
        "proc-info",
        "stage",
        "latest-round",
        "unstage",
        "batch",
        "bind",
        "card",
        "task",
        "flash-window",
        "terminal",
        "roster",
        "delegate",
        "targets",
        "status",
        "pause",
        "resume",
        "version",
        "install-hooks",
        "hooks",
        "deploy-runtime",
        "profile",
        "config",
        "exec",
        "policy",
        "doctor",
        "skills",
        "accounts",
        "cleanup",
        "conversation",
        "usage",
        "roundtable",
    }
)


def _peek_top_command(argv: Sequence[str]) -> str | None:
    """Identify the top-level subcommand before constructing all subparsers."""
    i = 0
    n = len(argv)
    after_dd = False
    while i < n:
        tok = argv[i]
        if not after_dd:
            if tok == "--":
                after_dd = True
                i += 1
                continue
            if tok in ("-h", "--help"):
                return None
            if tok in ("--state-dir", "--config-dir"):
                if i + 1 >= n:
                    return None
                i += 2
                continue
            if tok == "--json":
                i += 1
                continue
            if tok.startswith("--state-dir=") or tok.startswith("--config-dir="):
                i += 1
                continue
            if tok.startswith("-"):
                return None
        return tok if tok in _KNOWN_TOP_COMMANDS else None
    return None


def _make_parser(
    selected_command: str | None = None,
    *,
    include_all_subparsers: bool = True,
) -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--state-dir", default=argparse.SUPPRESS)
    common.add_argument("--config-dir", default=argparse.SUPPRESS)
    common.add_argument("--json", action="store_true", default=argparse.SUPPRESS)

    parser = argparse.ArgumentParser(
        prog="hub",
        description="LordOfAgent v2 core CLI",
    )
    parser.add_argument("--state-dir", default=None, help="Override state directory")
    parser.add_argument("--config-dir", default=None, help="Override config directory")
    parser.add_argument(
        "--json", action="store_true", default=False, help="Emit JSON output"
    )

    sub = parser.add_subparsers(dest="command", required=True)

    def _want(name: str) -> bool:
        return include_all_subparsers or selected_command == name

    # sessions
    p_sessions = sub.add_parser("sessions", parents=[common], help="List sessions or refresh titles")
    if _want("sessions"):
        p_sessions.add_argument("--search", default="", help="Search filter")
        p_sessions.add_argument(
            "--all", action="store_true", help="Include closed sessions"
        )
        p_sessions.add_argument(
            "--exclude-tasks",
            action="store_true",
            default=False,
            help="Exclude sessions linked to background tasks",
        )
        p_sessions.add_argument(
            "--unbound",
            action="store_true",
            default=False,
            help="Only include unbound sessions not linked to background tasks",
        )
        sessions_sub = p_sessions.add_subparsers(dest="sessions_cmd", required=False)
        p_s_refresh = sessions_sub.add_parser(
            "refresh-titles", parents=[common], help="Refresh native conversation titles"
        )
        p_s_refresh.add_argument(
            "--probe-only",
            action="store_true",
            default=False,
            help="Probe titles read-only without mutating state.json",
        )

    # session
    p_session = sub.add_parser("session", parents=[common], help="Session notes and rename")
    if _want("session"):
        session_sub = p_session.add_subparsers(dest="session_cmd", required=True)

        p_sess_note = session_sub.add_parser("note", parents=[common])
        p_sess_note.add_argument("session_key")
        sess_note_grp = p_sess_note.add_mutually_exclusive_group(required=True)
        sess_note_grp.add_argument("--note", default=None)
        sess_note_grp.add_argument("--note-stdin", action="store_true", default=False)

        p_sess_ren = session_sub.add_parser("rename", parents=[common])
        p_sess_ren.add_argument("session_key")
        sess_ren_grp = p_sess_ren.add_mutually_exclusive_group(required=True)
        sess_ren_grp.add_argument("--label", default=None)
        sess_ren_grp.add_argument("--clear", action="store_true", default=False)

        p_sess_imp = session_sub.add_parser(
            "import", parents=[common], help="Import an existing session into Hub as managed"
        )
        p_sess_imp.add_argument("--cli", required=True, choices=SUPPORTED_CLIS)
        p_sess_imp.add_argument("--session-id", required=True)
        p_sess_imp.add_argument("--transcript-path", default=None)
        p_sess_imp.add_argument("--cwd", default=None)
        p_sess_imp.add_argument("--label", default=None)
        p_sess_imp.add_argument("--card", default=None)
        p_sess_imp.add_argument("--cli-home", default=None)
        p_sess_imp.add_argument("--metadata-only", action="store_true", default=False)
        p_sess_imp.add_argument("--replace-existing", action="store_true", default=False)

    # read
    p_read = sub.add_parser("read", parents=[common], help="Read source turns")
    if _want("read"):
        p_read.add_argument("source", help="Session key, session ID, or unique label")
        p_read.add_argument("--turns", default=None, help="Turns, e.g. '8,9,10' or '1-3'")
        p_read.add_argument(
            "--full", action="store_true", help="Include raw transcript records"
        )
        p_read.add_argument(
            "--structured",
            action="store_true",
            default=False,
            help="Return structured JSON turn objects with paging metadata",
        )
        p_read.add_argument("--max-chars", type=int, default=8000)
        p_read.add_argument("--offset", type=int, default=0)

    # preview
    p_prev = sub.add_parser("preview", parents=[common], help="Preview packed item")
    if _want("preview"):
        p_prev.add_argument("--source", required=True)
        p_prev.add_argument("--target", required=True)
        p_prev.add_argument("--mode", required=True, choices=PACKING_MODES)
        p_prev.add_argument("--turns", required=True)
        p_prev.add_argument("--neutral-prompt", default="")
        p_prev.add_argument("--evidence-path", action="append", default=[])
        p_prev.add_argument(
            "--evidence-full", action="append", nargs="?", const=True, default=[]
        )
        p_prev.add_argument("--compact", action="store_true", default=False)

    # attach-options (Audit §6: single lightweight call instead of 3 previews)
    p_aopt = sub.add_parser(
        "attach-options",
        parents=[common],
        help="Compute attachment/send ranges, budgets, warnings, and revisions in one pass",
    )
    if _want("attach-options"):
        p_aopt.add_argument("--source", required=True)
        p_aopt.add_argument("--target", required=True)
        p_aopt.add_argument("--mode", default="full_qa", choices=PACKING_MODES)
        p_aopt.add_argument("--modes", default=None, help="Comma-separated modes for mode_budgets")
        p_aopt.add_argument("--turns", default=None)
        p_aopt.add_argument("--neutral-prompt", default="")
        p_aopt.add_argument("--evidence-path", action="append", default=[])
        p_aopt.add_argument(
            "--evidence-full", action="append", nargs="?", const=True, default=[]
        )

    # proc-info (Audit §11.1: batched native PID liveness + start_time_ms)
    p_pinfo = sub.add_parser(
        "proc-info",
        parents=[common],
        help="Batch inspect PID liveness and process creation times",
    )
    if _want("proc-info"):
        p_pinfo.add_argument("--pids", required=True, help="Comma-separated PIDs")

    # stage
    p_stage = sub.add_parser("stage", parents=[common], help="Stage packed item")
    if _want("stage"):
        p_stage.add_argument("--source", required=True)
        p_stage.add_argument("--target", required=True)
        p_stage.add_argument("--mode", required=True, choices=PACKING_MODES)
        p_stage.add_argument("--turns", required=True)
        p_stage.add_argument("--neutral-prompt", default="")
        p_stage.add_argument("--evidence-path", action="append", default=[])
        p_stage.add_argument(
            "--evidence-full", action="append", nargs="?", const=True, default=[]
        )
        p_stage.add_argument("--replace", action="store_true", default=False)
        p_stage.add_argument("--snapshot-stdin", action="store_true", default=False)
        p_stage.add_argument("--expected-dest-batch-id", default=None)
        p_stage.add_argument("--expected-dest-revision", type=int, default=None)
        p_stage.add_argument("--expected-dest-empty", action="store_true", default=False)
        p_stage.add_argument("--expected-source-turn-fp", default=None)
        p_stage.add_argument("--require-complete", action="store_true", default=False)
        p_stage.add_argument("--source-transcript-sig", default=None)

    # latest-round
    p_lr = sub.add_parser(
        "latest-round",
        parents=[common],
        help="Inspect deterministic latest complete round for a source session",
    )
    if _want("latest-round"):
        p_lr.add_argument("--source", required=True)
        p_lr.add_argument("--target", default=None)
        p_lr.add_argument("--include-snapshot", action="store_true", default=False)

    # unstage
    p_unstage = sub.add_parser(
        "unstage", parents=[common], help="Unstage item or clear batch"
    )
    if _want("unstage"):
        p_unstage.add_argument("--target", default=None)
        p_unstage.add_argument("--item-id", default=None)
        p_unstage.add_argument("--all", action="store_true", default=False)
        p_unstage.add_argument("--expected-batch-id", default=None)
        p_unstage.add_argument("--expected-revision", type=int, default=None)

    # batch
    p_batch = sub.add_parser("batch", parents=[common], help="Batch operations")
    if _want("batch"):
        batch_sub = p_batch.add_subparsers(dest="batch_cmd", required=True)

        p_b_show = batch_sub.add_parser("show", parents=[common])
        b_show_grp = p_b_show.add_mutually_exclusive_group()
        b_show_grp.add_argument("--target", default=None)
        b_show_grp.add_argument("--batch-id", default=None)

        p_b_retarget = batch_sub.add_parser("retarget", parents=[common])
        p_b_retarget.add_argument("--from", dest="old_target", required=False)
        p_b_retarget.add_argument("--old-target", dest="old_target_alt", required=False)
        p_b_retarget.add_argument("--to", dest="new_target", required=False)
        p_b_retarget.add_argument("--new-target", dest="new_target_alt", required=False)
        p_b_retarget.add_argument("--replace", action="store_true", default=False)
        p_b_retarget.add_argument("--expected-dest-batch-id", default=None)
        p_b_retarget.add_argument("--expected-dest-revision", type=int, default=None)

        p_b_verify = batch_sub.add_parser("verify", parents=[common])
        b_verify_grp = p_b_verify.add_mutually_exclusive_group(required=True)
        b_verify_grp.add_argument("--target", default=None)
        b_verify_grp.add_argument("--batch-id", default=None)
        p_b_verify.add_argument(
            "--mark-missing-unconfirmed", action="store_true", default=False
        )

        p_b_copy = batch_sub.add_parser("copy", parents=[common])
        b_copy_grp = p_b_copy.add_mutually_exclusive_group(required=True)
        b_copy_grp.add_argument("--target", default=None)
        b_copy_grp.add_argument("--batch-id", default=None)

        p_b_dismiss = batch_sub.add_parser("dismiss-receipt", parents=[common])
        p_b_dismiss.add_argument("--batch-id", required=True)

        p_b_edit = batch_sub.add_parser("edit-item", parents=[common])
        p_b_edit.add_argument("--expected-batch-id", required=True)
        p_b_edit.add_argument("--item-id", required=True)
        p_b_edit.add_argument("--from", dest="old_target", required=True)
        p_b_edit.add_argument("--to", dest="new_target", default=None)
        p_b_edit.add_argument("--source", required=True)
        p_b_edit.add_argument("--mode", required=True, choices=PACKING_MODES)
        p_b_edit.add_argument("--turns", required=True)
        p_b_edit.add_argument("--neutral-prompt", default="")
        p_b_edit.add_argument("--evidence-path", action="append", default=[])
        p_b_edit.add_argument(
            "--evidence-full", action="append", nargs="?", const=True, default=[]
        )
        p_b_edit.add_argument("--replace", action="store_true", default=False)
        p_b_edit.add_argument("--snapshot-stdin", action="store_true", default=False)
        p_b_edit.add_argument("--expected-dest-batch-id", default=None)
        p_b_edit.add_argument("--expected-dest-revision", type=int, default=None)

        p_b_rec = batch_sub.add_parser("reconcile", parents=[common])
        p_b_rec.add_argument("--grace-seconds", type=float, default=300.0)
        p_b_rec.add_argument(
            "--no-mark-unconfirmed",
            dest="mark_missing_unconfirmed",
            action="store_false",
            default=True,
        )

        p_b_reconf = batch_sub.add_parser(
            "reconfirm",
            parents=[common],
            help="Human reconfirmation for a batch blocked at claim or lacking provenance",
        )
        p_b_reconf.add_argument("--target", required=True)
        p_b_reconf.add_argument("--expected-batch-id", default=None)
        p_b_reconf.add_argument("--expected-revision", type=int, default=None)

    # bind
    p_bind = sub.add_parser(
        "bind", parents=[common], help="Terminal and session bindings"
    )
    if _want("bind"):
        bind_sub = p_bind.add_subparsers(dest="bind_cmd", required=True)

        for _reg_cmd in ("register-terminal", "register-terminal-in-card"):
            p_reg = bind_sub.add_parser(_reg_cmd, parents=[common])
            p_reg.add_argument("--term-id", required=True)
            if _reg_cmd == "register-terminal-in-card":
                p_reg.add_argument("--card", required=True)
            p_reg.add_argument("--cli", choices=SUPPORTED_CLIS, default=None)
            p_reg.add_argument("--label", default=None)
            p_reg.add_argument("--created-by-hub", action="store_true", default=True)
            p_reg.add_argument(
                "--self-opened", dest="created_by_hub", action="store_false"
            )
            p_reg.add_argument("--shell-pid", type=int, default=None)
            p_reg.add_argument("--shell-pid-started-at-ms", type=int, default=None)
            p_reg.add_argument("--cli-pid", type=int, default=None)
            p_reg.add_argument("--expected-session-key", default=None)
            p_reg.add_argument("--only-if-absent", action="store_true", default=False)
            p_reg.add_argument("--require-existing-open", action="store_true", default=False)
            p_reg.add_argument("--expected-current-shell-pid", type=int, default=None)
            p_reg.add_argument(
                "--allow-empty-current-shell-pid", action="store_true", default=False
            )
            p_reg.add_argument(
                "--expect-empty-current-shell-pid-started-at",
                action="store_true",
                default=False,
            )
            p_reg.add_argument(
                "--expected-current-shell-pid-started-at-ms", type=int, default=None
            )
            p_reg.add_argument("--backend", choices=TERMINAL_BACKENDS, default=None)
            p_reg.add_argument("--launch-id", default=None)
            p_reg.add_argument("--wrapper-pid", type=int, default=None)
            p_reg.add_argument("--wrapper-started-at-ms", type=int, default=None)
            p_reg.add_argument("--cli-pid-started-at-ms", type=int, default=None)
            p_reg.add_argument("--wt-window-name", default=None)
            p_reg.add_argument("--wt-tab-title", default=None)
            p_reg.add_argument("--card-id", default=None)
            p_reg.add_argument("--window-id-hint", default=None)
            p_reg.add_argument("--iterm-session-id", default=None)
            p_reg.add_argument("--pid", type=int, default=None)
            p_reg.add_argument("--process-started-at", type=int, default=None)

        p_mrf = bind_sub.add_parser("mark-reopen-failed", parents=[common])
        p_mrf.add_argument("--session-key", required=True)
        p_mrf.add_argument("--term-id", default=None)
        p_mrf.add_argument("--reason", default="launch_failed")

        p_bs = bind_sub.add_parser("bind-session", parents=[common])
        p_bs.add_argument("--term-id", required=True)
        p_bs.add_argument("--session-key", default=None)
        p_bs.add_argument("--cli", choices=SUPPORTED_CLIS, default=None)
        p_bs.add_argument("--session-id", default=None)
        p_bs.add_argument("--migrate-pre-staged", action="store_true", default=False)

        p_ub = bind_sub.add_parser("unbind", parents=[common])
        p_ub.add_argument("--term-id", default=None)
        p_ub.add_argument("--session-key", default=None)

        p_ft = bind_sub.add_parser("focus-terminal", parents=[common])
        p_ft.add_argument("--term-id", required=True)

        bind_sub.add_parser("reap-dead", parents=[common])
        p_ct = bind_sub.add_parser("close-terminal", parents=[common])
        p_ct.add_argument("--term-id", required=True)
        p_ct.add_argument("--expected-shell-pid", type=int, default=None)
        p_ct.add_argument("--expected-shell-pid-started-at-ms", type=int, default=None)
        p_ct.add_argument("--expect-no-shell-pid", action="store_true", default=False)
        p_ct.add_argument(
            "--expect-empty-shell-pid-started-at", action="store_true", default=False
        )

        p_lt = bind_sub.add_parser("list-terminals", parents=[common])
        p_lt.add_argument("--all", action="store_true", default=False)

        p_us = bind_sub.add_parser("upsert-session", parents=[common])
        p_us.add_argument("--cli", choices=SUPPORTED_CLIS, required=True)
        p_us.add_argument("--session-id", required=True)
        p_us.add_argument("--label", default=None)
        p_us.add_argument("--transcript-path", default=None)
        p_us.add_argument("--cwd", default=None)
        p_us.add_argument("--status", choices=SESSION_STATUSES, default=None)
        p_us.add_argument("--turn-count", type=int, default=None)
        p_us.add_argument("--turn-id", default=None)

    # card
    p_card = sub.add_parser("card", parents=[common], help="Manage sidebar cards")
    if _want("card"):
        card_sub = p_card.add_subparsers(dest="card_cmd", required=True)

        card_sub.add_parser("list", parents=[common])

        p_c_create = card_sub.add_parser("create", parents=[common])
        p_c_create.add_argument("--name", required=True)
        p_c_create.add_argument("--note", default="")
        p_c_create.add_argument("--collapsed", action="store_true", default=False)

        p_c_rename = card_sub.add_parser("rename", parents=[common])
        p_c_rename.add_argument("--card", required=True)
        p_c_rename.add_argument("--name", required=True)

        p_c_note = card_sub.add_parser("note", parents=[common])
        p_c_note.add_argument("--card", required=True)
        c_note_grp = p_c_note.add_mutually_exclusive_group(required=True)
        c_note_grp.add_argument("--note", default=None)
        c_note_grp.add_argument("--note-stdin", action="store_true", default=False)

        p_c_col = card_sub.add_parser("collapsed", parents=[common])
        p_c_col.add_argument("--card", required=True)
        c_col_grp = p_c_col.add_mutually_exclusive_group(required=True)
        c_col_grp.add_argument("--collapse", action="store_true", default=False)
        c_col_grp.add_argument("--expand", action="store_true", default=False)

        p_c_ord = card_sub.add_parser("order", parents=[common])
        p_c_ord.add_argument("--card", required=True)
        c_ord_grp = p_c_ord.add_mutually_exclusive_group(required=True)
        c_ord_grp.add_argument("--direction", choices=("up", "down"), default=None)
        c_ord_grp.add_argument("--order", type=int, default=None)

        p_c_add = card_sub.add_parser("add", parents=[common])
        p_c_add.add_argument("--card", required=True)
        p_c_add.add_argument("--member", required=True)

        p_c_move = card_sub.add_parser("move", parents=[common])
        p_c_move.add_argument("--member", required=True)
        p_c_move.add_argument("--to", required=True)

        p_c_rem = card_sub.add_parser("remove", parents=[common])
        p_c_rem.add_argument("--card", required=True)
        p_c_rem.add_argument("--member", required=True)
        p_c_rem.add_argument(
            "--staged-policy", choices=VALID_STAGED_POLICIES, default="refuse"
        )
        p_c_rem.add_argument("--expected-staged-json", default=None)

        p_c_del = card_sub.add_parser("delete", parents=[common])
        p_c_del.add_argument("--card", required=True)
        p_c_del.add_argument(
            "--staged-policy", choices=VALID_STAGED_POLICIES, default="refuse"
        )
        p_c_del.add_argument("--expected-staged-json", default=None)
        p_c_del.add_argument("--expected-members-json", default=None)

    # task
    p_task = sub.add_parser(
        "task", parents=[common], help="Manage background tasks and single writer"
    )
    if _want("task"):
        task_sub = p_task.add_subparsers(dest="task_cmd", required=True)

        for _treg_name in ("register", "register-and-start"):
            p_t_reg = task_sub.add_parser(_treg_name, parents=[common])
            p_t_reg.add_argument("--cli", required=True)
            p_t_reg.add_argument("--model", default=None)
            p_t_reg.add_argument("--target-nickname", default=None)
            p_t_reg.add_argument("--role", default="worker")
            p_t_reg.add_argument("--cwd", required=True)
            p_t_reg.add_argument("--brief", default=None)
            p_t_reg.add_argument("--brief-path", default=None)
            p_t_reg.add_argument("--title", default=None)
            p_t_reg.add_argument("--log", dest="log_path", default=None)
            p_t_reg.add_argument("--result-path", default=None)
            p_t_reg.add_argument("--cli-home", default=None)
            p_t_reg.add_argument("--native-session-id", default=None)
            p_t_reg.add_argument("--parent-term-id", default=None)
            p_t_reg.add_argument("--ancestor-pids", default=None)
            p_t_reg.add_argument("--parent-task-id", default=None)
            p_t_reg.add_argument("--wrapper-pid", type=int, default=None)
            p_t_reg.add_argument("--wrapper-started-at-ms", type=int, default=None)
            p_t_reg.add_argument("--eta", default=None)

        p_t_start = task_sub.add_parser("start", parents=[common])
        p_t_start.add_argument("--task-id", required=True)
        p_t_start.add_argument("--wrapper-pid", type=int, default=None)
        p_t_start.add_argument("--wrapper-started-at-ms", type=int, default=None)
        p_t_start.add_argument("--cli-home", default=None)
        p_t_start.add_argument("--native-session-id", default=None)
        p_t_start.add_argument("--log", dest="log_path", default=None)
        p_t_start.add_argument("--result-path", default=None)
        p_t_start.add_argument("--generation", default=None)
        p_t_start.add_argument("--wrapper-token", default=None)

        p_t_fin = task_sub.add_parser("finish", parents=[common])
        p_t_fin.add_argument("--task-id", required=True)
        p_t_fin.add_argument("--status", default=None)
        p_t_fin.add_argument("--exit-code", type=int, default=None)
        p_t_fin.add_argument("--result-path", default=None)
        p_t_fin.add_argument("--last-message-file", default=None)
        p_t_fin.add_argument("--last-message-excerpt", default=None)
        p_t_fin.add_argument("--error-reason", default=None)
        p_t_fin.add_argument("--native-session-id", default=None)
        p_t_fin.add_argument("--cli-home", default=None)
        p_t_fin.add_argument("--term-id", default=None)
        p_t_fin.add_argument("--permission-warning", default=None)
        p_t_fin.add_argument("--generation", default=None)
        p_t_fin.add_argument("--wrapper-token", default=None)

        p_t_link = task_sub.add_parser("link-session", parents=[common])
        p_t_link.add_argument("--task-id", required=True)
        p_t_link.add_argument("--cli", required=True)
        p_t_link.add_argument("--native-session-id", required=True)
        p_t_link.add_argument("--cli-home", default=None)
        p_t_link.add_argument("--transcript-path", default=None)
        p_t_link.add_argument("--cwd", default=None)

        p_t_take = task_sub.add_parser("take-over", parents=[common])
        p_t_take.add_argument("--task-id", required=True)
        p_t_take.add_argument("--term-id", default=None)

        p_t_dis = task_sub.add_parser("dismiss", parents=[common])
        p_t_dis.add_argument("--task-id", required=True)

        p_t_list = task_sub.add_parser("list", parents=[common])
        p_t_list.add_argument("--card", dest="card_id", default=None)
        p_t_list.add_argument("--status", default=None)
        p_t_list.add_argument(
            "--no-reconcile", dest="reconcile", action="store_false", default=True
        )

        task_sub.add_parser("reconcile", parents=[common])

        p_t_ho = task_sub.add_parser("request-handover", parents=[common])
        p_t_ho.add_argument("--cli", required=True)
        p_t_ho.add_argument("--native-session-id", required=True)
        p_t_ho.add_argument("--cli-home", default=None)
        p_t_ho.add_argument("--requester", default=None)
        p_t_hs = task_sub.add_parser("handover-state", parents=[common])
        p_t_hs.add_argument("--session-key", required=True)
        p_t_hs.add_argument("--state", default=None, help="released, or omit to clear")
        p_t_wc = task_sub.add_parser("writer-check", parents=[common])
        p_t_wc.add_argument("--cli", required=True)
        p_t_wc.add_argument("--native-session-id", required=True)
        p_t_wc.add_argument("--cli-home", default=None)
        p_t_wc.add_argument("--exclude-task-id", default=None)

        p_t_wait = task_sub.add_parser("wait", parents=[common])
        p_t_wait.add_argument("pos_task_id", nargs="?", metavar="ID", default=None)
        p_t_wait.add_argument("--task-id", dest="opt_task_id", default=None)
        p_t_wait.add_argument("--timeout", type=float, default=None)
        p_t_wait.add_argument("--until-deadline", action="store_true", default=False)
        p_t_wait.add_argument("--grace", type=float, default=1.5)

        p_t_ext = task_sub.add_parser("extend", parents=[common])
        p_t_ext.add_argument("pos_task_id", nargs="?", metavar="ID", default=None)
        p_t_ext.add_argument("--task-id", dest="opt_task_id", default=None)
        p_t_ext.add_argument("--eta", required=True)
        p_t_ext.add_argument("--reason", required=True)

        p_t_prog = task_sub.add_parser("progress", parents=[common])
        p_t_prog.add_argument("pos_task_id", nargs="?", metavar="ID", default=None)
        p_t_prog.add_argument("--task-id", dest="opt_task_id", default=None)

        p_t_res = task_sub.add_parser("result", parents=[common])
        p_t_res.add_argument("pos_task_id", nargs="?", metavar="ID", default=None)
        p_t_res.add_argument("--task-id", dest="opt_task_id", default=None)

        p_t_can = task_sub.add_parser("cancel", parents=[common])
        p_t_can.add_argument("pos_task_id", nargs="?", metavar="ID", default=None)
        p_t_can.add_argument("--task-id", dest="opt_task_id", default=None)
        p_t_can.add_argument("--reason", default="")
        p_t_can.add_argument("--force-abandon", action="store_true", default=False)

        p_t_rel = task_sub.add_parser("release-held", parents=[common])
        p_t_rel.add_argument("pos_task_id", nargs="?", metavar="ID", default=None)
        p_t_rel.add_argument("--task-id", dest="opt_task_id", default=None)
        p_t_rel.add_argument("--work-id", dest="work_id", default=None)
        p_t_rel.add_argument("--reason", default="")

        p_t_fu = task_sub.add_parser("follow-up", parents=[common])
        p_t_fu.add_argument("pos_task_id", nargs="?", metavar="ID", default=None)
        p_t_fu.add_argument("--task-id", dest="opt_task_id", default=None)
        fu_brief_grp = p_t_fu.add_mutually_exclusive_group(required=True)
        fu_brief_grp.add_argument("--brief-file", default=None)
        fu_brief_grp.add_argument("--brief-text", default=None)
        p_t_fu.add_argument("--title", default=None)
        p_t_fu.add_argument("--eta", default=None)
        p_t_fu.add_argument("--isolate", action="store_true", default=None)
        p_t_fu.add_argument("--requested-by", choices=("user", "model"), default="model")

        p_t_merge = task_sub.add_parser(
            "merge-isolated",
            parents=[common],
            help="Preview or explicitly merge changes from an isolated round tree back into its base directory",
        )
        p_t_merge.add_argument("pos_task_id", nargs="?", metavar="ID", default=None)
        p_t_merge.add_argument("--task-id", dest="opt_task_id", default=None)
        p_t_merge.add_argument("--target", dest="target_cwd", default=None)
        merge_mode_grp = p_t_merge.add_mutually_exclusive_group()
        merge_mode_grp.add_argument("--dry-run", dest="apply_merge", action="store_false", default=False)
        merge_mode_grp.add_argument("--apply", dest="apply_merge", action="store_true", default=False)
        p_t_merge.add_argument("--force", action="store_true", default=False)

        p_t_works = task_sub.add_parser("works", parents=[common])
        p_t_works.add_argument("--card", dest="card_id", default=None)

        p_t_mr = task_sub.add_parser("mark-read", parents=[common])
        p_t_mr.add_argument("pos_task_id", nargs="?", metavar="ID", default=None)
        p_t_mr.add_argument("--task-id", dest="opt_task_id", default=None)
        p_t_mr.add_argument("--all", dest="mark_all", action="store_true", default=False)

        p_t_mu = task_sub.add_parser("mark-unread", parents=[common])
        p_t_mu.add_argument("pos_task_id", nargs="?", metavar="ID", default=None)
        p_t_mu.add_argument("--task-id", dest="opt_task_id", default=None)

        p_t_msg = task_sub.add_parser("message", parents=[common])
        p_t_msg.add_argument("pos_task_id", nargs="?", metavar="ID", default=None)
        p_t_msg.add_argument("--task-id", dest="opt_task_id", default=None)
        msg_grp = p_t_msg.add_mutually_exclusive_group(required=True)
        msg_grp.add_argument("--text", default=None)
        msg_grp.add_argument("--file", dest="file_path", default=None)

        p_t_inbox = task_sub.add_parser("inbox", parents=[common])
        p_t_inbox.add_argument("--ack", action="store_true", default=False)

        p_t_clean = task_sub.add_parser(
            "cleanup",
            parents=[common],
            help="Prune expired terminal task records and artifact logs",
        )
        p_t_clean.add_argument("--older-than-days", type=int, default=None)
        p_t_clean.add_argument("--dry-run", action="store_true", default=False)
        p_t_clean.add_argument("--expected-plan-digest", default=None)
        p_t_clean.add_argument("--include-interactive-history", action="store_true", default=False)

    # flash-window
    p_flash = sub.add_parser(
        "flash-window",
        parents=[common],
        help="Flash VS Code taskbar window without stealing focus",
    )
    if _want("flash-window"):
        p_flash.add_argument("--pid", type=int, default=None)
        p_flash.add_argument("--workspace-name", default=None)
        p_flash.add_argument(
            "--card-tab-title",
            dest="card_tab_titles",
            action="append",
            default=[],
        )
        p_flash.add_argument(
            "--wt-tab-title",
            dest="wt_tab_titles",
            action="append",
            default=[],
        )
        p_flash.add_argument("--wt-window-name", default=None)
        p_flash.add_argument("--card-id", default=None)
        p_flash.add_argument("--monitor-title", default="LordOfAgent 监视")
        p_flash.add_argument("--event-key", default=None)
        p_flash.add_argument("--monitor-only", action="store_true", default=False)
        p_flash.add_argument("--dry-run", action="store_true", default=False)

    # terminal
    p_term = sub.add_parser(
        "terminal", parents=[common], help="Manage host terminal backends"
    )
    if _want("terminal"):
        term_sub = p_term.add_subparsers(dest="terminal_cmd", required=True)

        term_sub.add_parser("check-wt", parents=[common], help="Check if wt.exe is available")

        p_term_launch = term_sub.add_parser("launch", parents=[common], help="Launch terminal via backend")
        p_term_launch.add_argument(
            "--backend", choices=TERMINAL_BACKENDS, default="windowsTerminal"
        )
        p_term_launch.add_argument("--card-id", default=None)
        p_term_launch.add_argument("--cmd", required=True)
        p_term_launch.add_argument("--cwd", default=None)
        p_term_launch.add_argument("--title", default=None)
        p_term_launch.add_argument("--cli", choices=SUPPORTED_CLIS, default=None)
        p_term_launch.add_argument("--term-id", default=None)
        p_term_launch.add_argument("--prelude", default="")
        p_term_launch.add_argument("--expected-session-key", default=None)
        p_term_launch.add_argument("--env-json", default=None)
        p_term_launch.add_argument("--dry-run", action="store_true", default=False)

        p_term_focus = term_sub.add_parser("focus", parents=[common], help="Focus terminal best-effort")
        p_term_focus.add_argument("--term-id", default=None)
        p_term_focus.add_argument("--backend", choices=TERMINAL_BACKENDS, default=None)
        p_term_focus.add_argument("--wt-window-name", default=None)
        p_term_focus.add_argument("--wt-tab-title", default=None)
        p_term_focus.add_argument("--title", default=None)
        p_term_focus.add_argument(
            "--card-tab-title",
            dest="card_tab_titles",
            action="append",
            default=[],
        )
        p_term_focus.add_argument("--tab-index", type=int, default=None)

        p_term_live = term_sub.add_parser("liveness", parents=[common], help="Check terminal tri-state liveness")
        p_term_live.add_argument("--term-id", default=None)
        p_term_live.add_argument("--backend", choices=TERMINAL_BACKENDS, default=None)
        p_term_live.add_argument("--pid", type=int, default=None)
        p_term_live.add_argument("--started-at-ms", type=int, default=None)

    # roster
    sub.add_parser("roster", parents=[common], help="Show unified delegation roster")

    # delegate
    p_del = sub.add_parser(
        "delegate", parents=[common], help="Dispatch background task or claude note_only record"
    )
    if _want("delegate"):
        p_del.add_argument("--to", required=True)
        p_del.add_argument("--model", default=None, help="Explicit model id override")
        del_brief_grp = p_del.add_mutually_exclusive_group(required=True)
        del_brief_grp.add_argument("--brief-file", default=None)
        del_brief_grp.add_argument("--brief-text", default=None)
        p_del.add_argument("--role", choices=TASK_ROLES, default=None, help="Default: worker")
        p_del.add_argument("--cwd", default=None)
        p_del.add_argument("--card", default=None)
        del_thread_grp = p_del.add_mutually_exclusive_group()
        del_thread_grp.add_argument("--resume", dest="resume_sid", default=None)
        del_thread_grp.add_argument("--fork", dest="fork_sid", default=None)
        del_thread_grp.add_argument("--thread-of", dest="thread_of", default=None)
        p_del.add_argument("--title", default=None)
        p_del.add_argument("--eta", default=None)
        p_del.add_argument("--work-id", dest="work_id", default=None)
        p_del.add_argument("--replaces", default=None)
        p_del.add_argument("--owner-session", dest="owner_session_key", default=None)
        p_del.add_argument("--isolate", action="store_true", default=False)
        p_del.add_argument("--requested-by", choices=("user", "model"), default="model")

    # targets
    p_targets = sub.add_parser(
        "targets", parents=[common], help="Summarize target details from ledger"
    )
    if _want("targets"):
        p_targets.add_argument("--source", required=True)

    # status / pause / resume / version / install-hooks / deploy-runtime
    sub.add_parser("status", parents=[common], help="Show Hub status")
    sub.add_parser("pause", parents=[common], help="Pause Hub bridge")
    sub.add_parser("resume", parents=[common], help="Resume Hub bridge")
    sub.add_parser("version", parents=[common], help="Show core and runtime version info")

    p_hooks = sub.add_parser(
        "install-hooks", parents=[common], help="Print hook config blocks (dry-run)"
    )
    if _want("install-hooks"):
        p_hooks.add_argument(
            "--dry-run", action="store_true", default=False, help="Print config without writing"
        )

    p_hooks_mgr = sub.add_parser(
        "hooks",
        parents=[common],
        help="Inspect, install, diagnose, and safely remove managed CLI hooks",
    )
    if _want("hooks"):
        hooks_sub = p_hooks_mgr.add_subparsers(dest="hooks_cmd", required=True)
        for _hcmd, _hhelp in (
            ("plan", "Dry-run hook installation diff plan"),
            ("apply", "Apply managed hook entries atomically (human callers only)"),
            ("adopt", "Adopt matching legacy CLI hooks into hooks-install.json without editing CLI hook files"),
            ("doctor", "Diagnose managed hook entries and paths"),
            ("remove", "Remove unmodified managed hook entries (human callers only unless --dry-run)"),
        ):
            _hp = hooks_sub.add_parser(_hcmd, parents=[common], help=_hhelp)
            _hp.add_argument("--cli", choices=SUPPORTED_CLIS, default=None)
            if _hcmd in ("plan", "apply", "remove"):
                _hp.add_argument("--clis", default=None, help="Comma-separated CLI subset (e.g. claude,codex)")
            if _hcmd in ("plan", "apply", "adopt", "doctor"):
                _hp.add_argument("--runtime-dir", default=None)
            if _hcmd == "apply":
                _hp.add_argument("--adopt-existing", action="store_true", default=False)
                _hp.add_argument("--expected-sha256", default=None)
                _hp.add_argument("--preview-hash", default=None)
            if _hcmd == "adopt":
                _hp.add_argument("--apply", action="store_true", default=False)
                _hp.add_argument("--expected-sha256", default=None)
            if _hcmd == "remove":
                _hp.add_argument("--dry-run", action="store_true", default=False)
                _hp.add_argument("--expected-sha256", default=None)
            _hp.add_argument("--claude-settings", default=None)
            _hp.add_argument("--codex-hooks", default=None)
            _hp.add_argument("--agy-hooks", default=None)

    p_dep = sub.add_parser(
        "deploy-runtime",
        parents=[common],
        help="Preview, apply, or roll back core+hooks runtime deployment",
    )
    if _want("deploy-runtime"):
        dep_grp = p_dep.add_mutually_exclusive_group()
        dep_grp.add_argument("--dry-run", action="store_true", default=False)
        dep_grp.add_argument("--apply", action="store_true", default=False)
        dep_grp.add_argument("--rollback", action="store_true", default=False)
        p_dep.add_argument("--dest", default=None)
        p_dep.add_argument("--source", default=None)
        p_dep.add_argument("--no-downgrade", action="store_true", default=False)
        p_dep.add_argument("--defer-if-running", action="store_true", default=False)

    # profile
    p_prof = sub.add_parser(
        "profile", parents=[common], help="Inspect or migrate user-level configuration"
    )
    if _want("profile"):
        prof_sub = p_prof.add_subparsers(dest="profile_cmd", required=True)
        prof_sub.add_parser(
            "show", parents=[common], help="Show effective config and per-key provenance"
        )
        p_prof_imp = prof_sub.add_parser(
            "import-legacy",
            parents=[common],
            help="Inspect pre-0.8 local artifacts and generate/apply v8 config files",
        )
        p_prof_imp.add_argument("--apply", action="store_true", default=False)
        p_prof_imp.add_argument("--legacy-runtime-dir", default=None)
        p_prof_imp.add_argument("--legacy-scripts-dir", default=None)
        p_prof_imp.add_argument("--vscode-settings", default=None)
        p_prof_imp.add_argument("--claude-home", default=None)

    # config
    p_cfg = sub.add_parser(
        "config", parents=[common], help="Inspect, validate, and apply user configuration files"
    )
    if _want("config"):
        cfg_sub = p_cfg.add_subparsers(dest="config_cmd", required=True)
        cfg_sub.add_parser(
            "validate", parents=[common], help="Validate profile, roster, and policy files"
        )
        cfg_sub.add_parser(
            "snapshot",
            parents=[common],
            help="Read effective config bundle, pricing, provenance, and version hashes",
        )
        p_cfg_apply = cfg_sub.add_parser(
            "apply",
            parents=[common],
            help="Validate and atomically apply config changes from stdin (UI token required)",
        )
        p_cfg_apply.add_argument("--stdin", action="store_true", default=False)

    # exec
    p_exec = sub.add_parser(
        "exec", parents=[common], help="Build and validate an execution plan"
    )
    if _want("exec"):
        exec_sub = p_exec.add_subparsers(dest="exec_cmd", required=True)
        p_exec_plan = exec_sub.add_parser(
            "plan",
            parents=[common],
            help="Compute execution plan for a Codex or Antigravity launch",
        )
        p_exec_plan.add_argument("--cli", choices=("codex", "agy"), default=None)
        p_exec_plan.add_argument("--to", default=None)
        p_exec_plan.add_argument("--role", choices=TASK_ROLES, default="worker")
        p_exec_plan.add_argument("--mode", choices=("new", "resume", "fork"), default="new")
        p_exec_plan.add_argument("--cwd", default=None)
        p_exec_plan.add_argument("--model", default=None)
        p_exec_plan.add_argument("--effort", default=None)
        p_exec_plan.add_argument("--sandbox", default=None)
        p_exec_plan.add_argument("--read-only", action="store_true", default=False)
        p_exec_plan.add_argument("--resume-sid", default=None)
        p_exec_plan.add_argument("--fork-sid", default=None)
        p_exec_plan.add_argument("--agy-home", default=None)
        p_exec_plan.add_argument("--codex-home", default=None)
        p_exec_plan.add_argument("--task-text", default=None)
        p_exec_plan.add_argument("--task-file", default=None)
        p_exec_plan.add_argument("--timeout", type=int, default=43200)
        p_exec_plan.add_argument("--log-path", default=None)
        p_exec_plan.add_argument("--result-path", default=None)

    # policy
    p_policy = sub.add_parser(
        "policy", parents=[common], help="Inspect, evaluate, or modify caller policy"
    )
    if _want("policy"):
        policy_sub = p_policy.add_subparsers(dest="policy_cmd", required=True)
        p_pol_exp = policy_sub.add_parser(
            "explain", parents=[common], help="Show full policy matrix and detected caller"
        )
        p_pol_exp.add_argument("--to", default=None)
        p_pol_exp.add_argument("--target", default=None)
        p_pol_exp.add_argument("--target-entry", default=None)
        p_pol_exp.add_argument(
            "--action",
            choices=(*VALID_POLICY_ACTIONS, "fork"),
            default=None,
        )
        p_pol_exp.add_argument("--caller", choices=VALID_POLICY_CALLERS, default=None)
        p_pol_exp.add_argument("--draft-stdin", action="store_true", default=False)

        p_pol_check = policy_sub.add_parser(
            "check", parents=[common], help="Evaluate a policy cell with fail-closed semantics"
        )
        p_pol_check.add_argument("--caller", choices=VALID_POLICY_CALLERS, default=None)
        p_pol_check.add_argument("--target", required=True, choices=VALID_POLICY_TARGETS)
        p_pol_check.add_argument("--target-entry", default=None)
        p_pol_check.add_argument(
            "--action",
            required=True,
            choices=(*VALID_POLICY_ACTIONS, "fork"),
        )
        p_pol_check.add_argument("--caller-task-id", default=None)
        p_pol_check.add_argument("--target-task-id", default=None)
        p_pol_check.add_argument("--target-session", default=None)
        p_pol_check.add_argument("--fork", action="store_true", default=False)

        p_pol_set = policy_sub.add_parser(
            "set", parents=[common], help="Update one (caller, target, action) policy cell (human only)"
        )
        p_pol_set.add_argument("--caller", required=True, choices=VALID_POLICY_CALLERS)
        p_pol_set.add_argument("--target", required=True, choices=VALID_POLICY_TARGETS)
        p_pol_set.add_argument("--target-entry", default=None)
        p_pol_set.add_argument("--action", required=True, choices=VALID_POLICY_ACTIONS)
        p_pol_set.add_argument(
            "--effect",
            required=True,
            choices=(*VALID_POLICY_EFFECTS, "inherit"),
        )
        p_pol_set.add_argument("--resume-scope", choices=VALID_RESUME_SCOPES, default=None)
        p_pol_set.add_argument("--auto-handover", default=None, help="true or false")
        p_pol_set.add_argument("--note", default=None)

    # doctor
    p_doc = sub.add_parser(
        "doctor",
        parents=[common],
        help="Inspect extension, active core, executors, hooks, config, policy, and dependencies",
    )
    if _want("doctor"):
        p_doc.add_argument("--extension-version", default=None)
        p_doc.add_argument("--runtime-dir", default=None)
        p_doc.add_argument(
            "--full",
            action="store_true",
            default=False,
            help="Show unmasked account emails and account IDs",
        )

    # skills
    p_skills = sub.add_parser(
        "skills", parents=[common], help="Manage optional generic skill templates"
    )
    if _want("skills"):
        skills_sub = p_skills.add_subparsers(dest="skills_cmd", required=True)
        p_sk_inst = skills_sub.add_parser(
            "install",
            parents=[common],
            help="Install missing generic skill templates into user skills directory (human only)",
        )
        p_sk_inst.add_argument("--dest", default=None)
        p_sk_inst.add_argument("--source", default=None)
        p_sk_inst.add_argument("--force", action="store_true", default=False)
        p_sk_inst.add_argument("--dry-run", action="store_true", default=False)
        p_sk_inst.add_argument("--expected-inventory-digest", default=None)

        p_sk_list = skills_sub.add_parser(
            "list",
            parents=[common],
            help="List installed LoA skill templates across current and recorded destinations",
        )
        p_sk_list.add_argument("--dest", default=None)

        p_sk_rm = skills_sub.add_parser(
            "remove",
            parents=[common],
            help="Safely remove unmodified LoA-owned skill templates",
        )
        p_sk_rm.add_argument("--dest", default=None)
        p_sk_rm.add_argument("--dry-run", action="store_true", default=False)

    # accounts (R7 unified resolver)
    p_acct = sub.add_parser(
        "accounts", parents=[common], help="Resolve effective CLI executable, home, and account identity"
    )
    if _want("accounts"):
        acct_sub = p_acct.add_subparsers(dest="accounts_cmd", required=True)
        p_acct_res = acct_sub.add_parser("resolve", parents=[common])
        p_acct_res.add_argument("--cli", choices=SUPPORTED_CLIS, default=None)
        p_acct_res.add_argument("--home", "--explicit-home", dest="explicit_home", default=None)
        p_acct_res.add_argument("--for-delegation", action="store_true", default=False)

    # cleanup (R9 unified uninstall & standalone cleanup)
    p_clean = sub.add_parser(
        "cleanup",
        parents=[common],
        help="Inventory and safely remove LoA integrations (hooks, statusline, skills, runtime, data, roundtables, config)",
    )
    if _want("cleanup"):
        clean_sub = p_clean.add_subparsers(dest="cleanup_cmd", required=True)
        p_cl_inv = clean_sub.add_parser("inventory", parents=[common])
        p_cl_inv.add_argument("--runtime-dir", default=None)
        p_cl_app = clean_sub.add_parser("apply", parents=[common])
        p_cl_app.add_argument(
            "--items",
            required=True,
            help="Comma-separated categories to remove: hooks,statusline,skills,runtime,data,roundtables,config or all",
        )
        p_cl_app.add_argument("--runtime-dir", default=None)
        p_cl_app.add_argument("--dry-run", action="store_true", default=False)
        p_cl_app.add_argument("--expected-inventory-digest", default=None)
        p_cl_app.add_argument("--allow-leftovers", action="store_true", default=False)

    # conversation (read-only pull model)
    if _want("conversation"):
        from .conversation import register_conversation_subparser

        register_conversation_subparser(sub, parents=[common])
    else:
        sub.add_parser(
            "conversation",
            parents=[common],
            help="Read-only inspection of another CLI conversation (pull model)",
        )

    # usage
    if _want("usage"):
        from .usage import register_usage_subparser

        register_usage_subparser(sub, parents=[common])
    else:
        sub.add_parser(
            "usage",
            parents=[common],
            help="Inspect CLI plan quotas, pricing, statusline relay, and task costs",
        )

    # roundtable
    if _want("roundtable"):
        from .roundtable import register_roundtable_subparser

        register_roundtable_subparser(sub, parents=[common])
    else:
        sub.add_parser(
            "roundtable",
            parents=[common],
            help="Multi-party synchronous roundtable orchestration",
        )

    return parser


def _parse_optional_json_arg(raw_json: str | None, flag_name: str) -> Any:
    if raw_json is None:
        return None
    try:
        return json.loads(raw_json)
    except json.JSONDecodeError as exc:
        raise ValueError(f"Invalid JSON for {flag_name}: {exc}") from exc


def _read_snapshot_from_stdin() -> dict[str, Any]:
    raw = sys.stdin.read()
    try:
        obj = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError(f"Invalid snapshot JSON on stdin: {exc}") from exc
    if not isinstance(obj, dict):
        raise ValueError("Snapshot JSON on stdin must be an object")
    return obj


def _emit(
    payload: dict[str, Any],
    as_json: bool,
    plain_text: str | None = None,
    store: StateStore | None = None,
) -> None:
    if store is not None and store.last_sync_warning and isinstance(payload, dict):
        payload.setdefault("warning", store.last_sync_warning)
    if as_json:
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    elif plain_text is not None:
        sys.stdout.write(plain_text)
        if plain_text and not plain_text.endswith("\n"):
            sys.stdout.write("\n")
    else:
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")


def _parse_ancestor_pids_csv(raw: str | None) -> list[int] | None:
    if raw is None or not str(raw).strip():
        return None
    pids: list[int] = []
    for tok in str(raw).split(","):
        clean = tok.strip()
        if not clean:
            continue
        val = int(clean)
        if val <= 0:
            raise ValueError(f"Invalid ancestor PID {val}; expected positive integer")
        pids.append(val)
    return pids


def _resolve_task_id_arg(pos_task_id: str | None, opt_task_id: str | None) -> str:
    p = pos_task_id.strip() if isinstance(pos_task_id, str) and pos_task_id.strip() else None
    o = opt_task_id.strip() if isinstance(opt_task_id, str) and opt_task_id.strip() else None
    if p and o and p != o:
        raise ValueError(f"Conflicting task IDs: {p!r} vs --task-id {o!r}")
    tid = p or o
    if not tid:
        raise ValueError("Task ID is required (positional ID or --task-id ID)")
    return tid


def _result_exit_code(res: dict[str, Any]) -> int:
    if res.get("ok"):
        return 0
    err = str(res.get("error") or "")
    if err in (
        "policy_denied",
        "policy_mutation_forbidden",
        "reviewer_escalation_forbidden",
        "lifecycle_unauthorized",
    ):
        return 4
    if err == "policy_note_only":
        return 5
    return 2


def _parse_bool_flag(raw: str | None) -> bool | None:
    if raw is None:
        return None
    low = raw.strip().lower()
    if low in ("true", "1", "yes"):
        return True
    if low in ("false", "0", "no"):
        return False
    raise ValueError(f"Invalid boolean flag {raw!r}; expected true or false")


def _handle_known_cli_exception(exc: Exception, err_as_json: bool) -> int | None:
    if isinstance(exc, CorruptStateError):
        err = {"ok": False, "error": "corrupt_state", "message": str(exc)}
        _emit(err, err_as_json, f"Error: {exc}")
        return 2

    pol_mod = sys.modules.get("lordofagent.policy")
    if pol_mod is not None and isinstance(exc, pol_mod.PolicyError):
        _emit(exc.to_dict(), err_as_json, f"Error: {exc}")
        return exc.exit_code

    cfg_mod = sys.modules.get("lordofagent.config")
    if cfg_mod is not None:
        if isinstance(exc, cfg_mod.ConfigTransactionError):
            err = {
                "ok": False,
                "error": exc.error_code,
                "message": str(exc),
                **exc.details,
            }
            _emit(err, err_as_json, f"Error: {exc}")
            return 2
        if isinstance(exc, cfg_mod.ConfigError):
            err = {"ok": False, "error": "invalid_config", "message": str(exc)}
            _emit(err, err_as_json, f"Error: {exc}")
            return 2

    dep_mod = sys.modules.get("lordofagent.runtime_deploy")
    if dep_mod is not None and isinstance(exc, dep_mod.DeploySourceRequiredError):
        err = {"ok": False, "error": "source_required", "message": str(exc)}
        _emit(err, err_as_json, f"Error: {exc}")
        return 2

    ros_mod = sys.modules.get("lordofagent.roster")
    if ros_mod is not None and isinstance(exc, ros_mod.ClaudeForbiddenError):
        err = {"ok": False, "error": "claude_launch_forbidden", "message": str(exc)}
        _emit(err, err_as_json, f"Error: {exc}")
        return 2

    exe_mod = sys.modules.get("lordofagent.execution")
    if exe_mod is not None:
        if isinstance(exc, exe_mod.PermissionWideningError):
            err = {"ok": False, "error": exc.error_code, "message": str(exc)}
            _emit(err, err_as_json, f"Error: {exc}")
            return 2
        if isinstance(exc, exe_mod.ForbiddenModelError):
            err = {"ok": False, "error": exc.error_code, "message": str(exc)}
            _emit(err, err_as_json, f"Error: {exc}")
            return 2

    tb_mod = sys.modules.get("lordofagent.terminal_backend")
    if tb_mod is not None:
        if isinstance(exc, tb_mod.WtMissingError):
            err = {"ok": False, "error": "wt_missing", "message": str(exc)}
            _emit(err, err_as_json, f"Error: {exc}")
            return 2
        if isinstance(exc, tb_mod.TerminalLaunchError):
            err = {
                "ok": False,
                "error": exc.code,
                "message": str(exc),
                **exc.details,
            }
            _emit(err, err_as_json, f"Error: {exc}")
            return 2

    if isinstance(exc, ValueError):
        err = {"ok": False, "error": "invalid_argument", "message": str(exc)}
        _emit(err, err_as_json, f"Error: {exc}")
        return 2

    return None


def main(argv: Sequence[str] | None = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    sel_cmd = _peek_top_command(raw_argv)
    parser = _make_parser(selected_command=sel_cmd, include_all_subparsers=False)
    args = parser.parse_args(raw_argv)
    if sel_cmd is None and getattr(args, "command", None) in _KNOWN_TOP_COMMANDS:
        parser = _make_parser(
            selected_command=args.command, include_all_subparsers=False
        )
        args = parser.parse_args(raw_argv)
    as_json = bool(getattr(args, "json", False))
    err_as_json = as_json or getattr(args, "command", None) in (
        "task",
        "delegate",
        "flash-window",
        "terminal",
        "exec",
        "policy",
    )
    store: StateStore | None = (
        None
        if args.command
        in (
            "version",
            "deploy-runtime",
            "roster",
            "profile",
            "config",
            "exec",
            "policy",
            "hooks",
            "doctor",
            "skills",
            "conversation",
        )
        or (args.command == "terminal" and getattr(args, "terminal_cmd", None) == "check-wt")
        else StateStore(getattr(args, "state_dir", None))
    )

    try:
        return _dispatch(args, store, as_json)
    except Exception as exc:
        handled = _handle_known_cli_exception(exc, err_as_json)
        if handled is not None:
            return handled
        raise


def _dispatch(args: argparse.Namespace, store: StateStore | None, as_json: bool) -> int:
    cmd = args.command

    if cmd == "version":
        rt_root = str(_RUNTIME_ROOT_OVERRIDE) if _RUNTIME_ROOT_OVERRIDE else None
        rt_vid = str(_RUNTIME_VERSION_ID) if _RUNTIME_VERSION_ID else None
        payload = {
            "ok": True,
            "core_version": CORE_VERSION,
            "schema_version": SCHEMA_VERSION,
            "protocol_version": CORE_PROTOCOL_VERSION,
            "min_extension_version": MIN_EXTENSION_VERSION,
            "runtime_version_id": rt_vid,
            "runtime_root": rt_root,
            "core_path": str(Path(__file__).resolve()),
        }
        if as_json:
            _emit(payload, True)
        else:
            plain = (
                f"LordOfAgent core {CORE_VERSION} "
                f"(schema={SCHEMA_VERSION}, protocol={CORE_PROTOCOL_VERSION}, "
                f"min_extension={MIN_EXTENSION_VERSION}, "
                f"runtime_version_id={rt_vid or 'null'})"
            )
            _emit(payload, False, plain)
        return 0

    if cmd == "sessions":
        if getattr(args, "sessions_cmd", None) == "refresh-titles":
            from .titles import refresh_session_titles

            res = refresh_session_titles(
                store, probe_only=bool(getattr(args, "probe_only", False))
            )
            if as_json:
                _emit(res, True, store=store if not args.probe_only else None)
            else:
                lines = [
                    f"{r['session_key']} | {r['title_source']} | {r['resolved_title']}"
                    for r in res["sessions"]
                ]
                _emit(
                    res,
                    False,
                    "\n".join(lines) if lines else "(no sessions)",
                    store=store if not args.probe_only else None,
                )
            return 0

        state = store.load()
        q = args.search.strip().lower()
        is_session_task_linked = None
        if args.unbound or args.exclude_tasks:
            from .tasks import is_session_task_linked as _is_session_task_linked

            is_session_task_linked = _is_session_task_linked
        rows: list[dict[str, Any]] = []
        for skey, sess in sorted(state.get("sessions", {}).items()):
            if not args.all and (sess.get("closed") or sess.get("status") == "closed"):
                continue
            if args.unbound:
                if sess.get("binding_state") == "locked" and sess.get("term_id"):
                    continue
                if is_session_task_linked(state, skey, sess):  # type: ignore[misc]
                    continue
            elif args.exclude_tasks and is_session_task_linked(state, skey, sess):  # type: ignore[misc]
                continue
            haystack = " ".join(
                str(sess.get(k) or "")
                for k in ("session_key", "session_id", "label", "cli", "cwd")
            ).lower()
            if q and q not in haystack:
                continue
            rows.append(copy.deepcopy(sess))
        payload = {"ok": True, "sessions": rows, "count": len(rows)}
        if as_json:
            _emit(payload, True)
        else:
            lines = [
                f"{r['session_key']} | {r.get('label', '')} | {r.get('status', '')} | turns={r.get('turn_count', 0)}"
                for r in rows
            ]
            _emit(payload, False, "\n".join(lines) if lines else "(no sessions)")
        return 0

    if cmd == "session":
        from .binding import import_session, set_session_note, set_session_user_label

        scmd = args.session_cmd
        if scmd == "import":
            res = import_session(
                store,
                cli=args.cli,
                session_id=args.session_id,
                transcript_path=args.transcript_path,
                cwd=args.cwd,
                label=args.label,
                card_id=args.card,
                cli_home=args.cli_home,
                metadata_only=bool(getattr(args, "metadata_only", False)),
                replace_existing=bool(getattr(args, "replace_existing", False)),
            )
            _emit(
                res,
                as_json,
                f"Imported {res.get('session_key', '')}"
                if res.get("ok")
                else res.get("message", ""),
                store=store,
            )
            return 0 if res.get("ok") else 2
        state = store.load()
        skey = _resolve_session_ref(state, args.session_key)
        if scmd == "note":
            note_text = sys.stdin.read() if args.note_stdin else str(args.note)
            res = set_session_note(store, session_key=skey, note=note_text)
            _emit(
                res,
                as_json,
                f"Updated note on {skey}" if res.get("ok") else res.get("message", ""),
                store=store,
            )
            return 0 if res.get("ok") else 2
        if scmd == "rename":
            new_label = None if args.clear else str(args.label)
            res = set_session_user_label(store, session_key=skey, label=new_label)
            _emit(
                res,
                as_json,
                f"Renamed {skey} -> {res.get('label', '')}"
                if res.get("ok")
                else res.get("message", ""),
                store=store,
            )
            return 0 if res.get("ok") else 2

    if cmd == "read":
        state = store.load()
        skey = _resolve_session_ref(state, args.source)
        sess = state.get("sessions", {}).get(skey)
        if not isinstance(sess, dict):
            payload = {
                "ok": False,
                "error": "source_not_found",
                "message": f"Source session not found: {args.source}",
            }
            _emit(payload, as_json, payload["message"])
            return 2
        tpath = sess.get("transcript_path")
        if not tpath or not Path(tpath).exists():
            payload = {
                "ok": False,
                "error": "transcript_not_found",
                "message": f"Transcript missing for {skey}: {tpath}",
            }
            _emit(payload, as_json, payload["message"])
            return 2
        selected = parse_turns_spec(args.turns)
        from .transcripts import (
            format_read_output,
            format_read_structured,
            read_account_usage_files_enabled,
            read_transcript,
        )

        allow_rec = read_account_usage_files_enabled(getattr(args, "config_dir", None))
        turns = read_transcript(sess["cli"], tpath, allow_recursive_search=allow_rec)
        if args.structured:
            res = format_read_structured(
                turns,
                selected_turns=selected,
                full=args.full,
                max_chars=args.max_chars,
                offset=args.offset,
            )
            payload = {"ok": True, "source_key": skey, **res}
            _emit(payload, True)
            return 0

        res = format_read_output(
            turns,
            selected_turns=selected,
            full=args.full,
            max_chars=args.max_chars,
            offset=args.offset,
        )
        payload = {"ok": True, "source_key": skey, **res}
        if as_json:
            _emit(payload, True)
        else:
            out = res["text"]
            if res["has_more"]:
                out += f"\n[has_more=true next_offset={res['next_offset']}/{res['total_chars']}]"
            _emit(payload, False, out)
        return 0

    if cmd == "proc-info":
        from .proc_win import batch_inspect_processes

        pids: list[int] = []
        for part in str(args.pids or "").split(","):
            part = part.strip()
            if not part:
                continue
            try:
                v = int(part)
                if v > 0:
                    pids.append(v)
            except ValueError:
                pass
        info = batch_inspect_processes(pids)
        payload = {"ok": True, "processes": {str(k): v for k, v in info.items()}}
        _emit(payload, True)
        return 0

    if cmd == "attach-options":
        from .batch import get_attach_options

        state = store.load()
        skey = _resolve_session_ref(state, args.source)
        tkey = _resolve_target_ref(state, args.target)
        turns_ov = parse_turns_spec(args.turns) if args.turns else None
        modes_list = (
            [m.strip() for m in str(args.modes).split(",") if m.strip()]
            if args.modes
            else None
        )
        evidence = _collect_evidence_files(args.evidence_path, args.evidence_full)
        res = get_attach_options(
            store,
            source_key=skey,
            target_key=tkey,
            mode=args.mode,
            modes=modes_list,
            turns_override=turns_ov,
            neutral_prompt=args.neutral_prompt,
            evidence_files=evidence,
            preloaded_state=state,
        )
        _emit(res, True)
        return 0 if res.get("ok") else 2

    if cmd == "preview":
        from .batch import preview_item

        state = store.load()
        skey = _resolve_session_ref(state, args.source)
        tkey = _resolve_target_ref(state, args.target)
        turns = parse_turns_spec(args.turns) or []
        evidence = _collect_evidence_files(args.evidence_path, args.evidence_full)
        compact_wire = bool(as_json and getattr(args, "compact", False))
        res = preview_item(
            store,
            source_key=skey,
            target_key=tkey,
            mode=args.mode,
            turns=turns,
            neutral_prompt=args.neutral_prompt,
            evidence_files=evidence,
            preloaded_state=state,
            compact_wire=compact_wire,
        )
        if as_json:
            _emit(res, True)
        else:
            _emit(
                res,
                False,
                res.get("rendered_text", (res.get("snapshot") or {}).get("rendered_text", ""))
                if res.get("ok")
                else res.get("message", ""),
            )
        return 0 if res.get("ok") else 2

    if cmd == "stage":
        from .batch import stage_item

        state = store.load()
        skey = _resolve_session_ref(state, args.source)
        tkey = _resolve_target_ref(state, args.target)
        turns = parse_turns_spec(args.turns) or []
        evidence = _collect_evidence_files(args.evidence_path, args.evidence_full)
        snapshot = _read_snapshot_from_stdin() if args.snapshot_stdin else None
        raw_sig = getattr(args, "source_transcript_sig", None)
        sig_pair: list[int] | None = None
        if isinstance(raw_sig, str) and ":" in raw_sig:
            parts = raw_sig.split(":", 1)
            try:
                sig_pair = [int(parts[0]), int(parts[1])]
            except ValueError:
                sig_pair = None
        res = stage_item(
            store,
            source_key=skey,
            target_key=tkey,
            mode=args.mode,
            turns=turns,
            neutral_prompt=args.neutral_prompt,
            evidence_files=evidence,
            replace=args.replace,
            snapshot=snapshot,
            expected_dest_batch_id=args.expected_dest_batch_id,
            expected_dest_revision=args.expected_dest_revision,
            expected_dest_empty=args.expected_dest_empty,
            expected_source_turn_fp=args.expected_source_turn_fp,
            require_complete_turns=args.require_complete,
            source_transcript_sig=sig_pair,
            config_dir=getattr(args, "config_dir", None),
            preloaded_state=state,
        )
        if as_json:
            _emit(res, True, store=store)
        else:
            msg = (
                f"Staged {res['item']['item_id']} -> {res['batch']['target_key']} ({res['budget']['summary_text']})"
                if res.get("ok")
                else res.get("message", "Stage failed")
            )
            _emit(res, False, msg, store=store)
        return _result_exit_code(res)

    if cmd == "latest-round":
        from .batch import get_latest_complete_round

        state = store.load()
        skey = _resolve_session_ref(state, args.source)
        tkey = _resolve_target_ref(state, args.target) if args.target else None
        res = get_latest_complete_round(
            store,
            skey,
            target_key=tkey,
            include_snapshot=bool(getattr(args, "include_snapshot", False)),
            preloaded_state=state,
        )
        _emit(res, as_json, json.dumps(res, ensure_ascii=False))
        return 0 if res.get("ok") else 2

    if cmd == "unstage":
        if args.all and args.target is None:
            if args.expected_batch_id is not None or args.expected_revision is not None:
                raise ValueError(
                    "--expected-batch-id and --expected-revision require --target"
                )
            def _clear_all(state: dict[str, Any]) -> dict[str, Any]:
                removed_keys = [
                    k
                    for k, b in list(state.get("batches", {}).items())
                    if isinstance(b, dict) and b.get("status") == "staged"
                ]
                for k in removed_keys:
                    state["batches"].pop(k, None)
                return {"ok": True, "removed_targets": removed_keys}

            res = store.mutate(_clear_all)
            _emit(
                res,
                as_json,
                f"Cleared {len(res['removed_targets'])} staged batch(es)",
                store=store,
            )
            return 0

        if not args.target:
            payload = {
                "ok": False,
                "error": "missing_target",
                "message": "--target is required unless --all is set",
            }
            _emit(payload, as_json, payload["message"])
            return 2

        state = store.load()
        tkey = _resolve_target_ref(state, args.target)
        item_id = None if args.all else args.item_id
        from .batch import unstage_item

        res = unstage_item(
            store,
            tkey,
            item_id=item_id,
            expected_batch_id=args.expected_batch_id,
            expected_revision=args.expected_revision,
        )
        _emit(
            res,
            as_json,
            "Unstaged" if res.get("ok") else res.get("message", ""),
            store=store,
        )
        return 0 if res.get("ok") else 2

    if cmd == "batch":
        from .batch import (
            copy_batch_by_id,
            dismiss_receipt_by_id,
            edit_staged_item,
            get_batch_by_id,
            reconcile_stale_verifying,
            reconfirm_batch,
            retarget_batch,
            verify_batch_by_id,
            verify_batch_receipts,
        )

        bcmd = args.batch_cmd
        if bcmd == "show":
            state = store.load()
            if args.batch_id:
                batch = get_batch_by_id(state, args.batch_id)
                if not isinstance(batch, dict):
                    payload = {
                        "ok": False,
                        "error": "batch_not_found",
                        "message": f"Batch not found: {args.batch_id}",
                    }
                    _emit(payload, as_json, payload["message"])
                    return 2
                payload = {
                    "ok": True,
                    "batch_id": args.batch_id,
                    "target_key": batch.get("target_key"),
                    "batch": copy.deepcopy(batch),
                }
            elif args.target:
                tkey = _resolve_target_ref(state, args.target)
                batch = state.get("batches", {}).get(tkey)
                payload = {"ok": True, "target_key": tkey, "batch": copy.deepcopy(batch)}
            else:
                payload = {
                    "ok": True,
                    "batches": copy.deepcopy(state.get("batches", {})),
                    "pending_receipts": copy.deepcopy(state.get("pending_receipts", {})),
                }
            _emit(payload, as_json)
            return 0

        if bcmd == "retarget":
            old_raw = args.old_target or args.old_target_alt
            new_raw = args.new_target or args.new_target_alt
            if not old_raw or not new_raw:
                payload = {
                    "ok": False,
                    "error": "missing_target",
                    "message": "Both --from/--old-target and --to/--new-target are required",
                }
                _emit(payload, as_json, payload["message"])
                return 2
            state = store.load()
            old_key = _resolve_target_ref(state, old_raw)
            new_key = _resolve_target_ref(state, new_raw)
            res = retarget_batch(
                store,
                old_key,
                new_key,
                replace=args.replace,
                expected_dest_batch_id=args.expected_dest_batch_id,
                expected_dest_revision=args.expected_dest_revision,
                config_dir=getattr(args, "config_dir", None),
            )
            _emit(
                res,
                as_json,
                f"Retargeted -> {new_key}" if res.get("ok") else res.get("message", ""),
                store=store,
            )
            return _result_exit_code(res)

        if bcmd == "verify":
            if args.batch_id:
                res = verify_batch_by_id(
                    store,
                    args.batch_id,
                    mark_missing_unconfirmed=args.mark_missing_unconfirmed,
                )
            else:
                state = store.load()
                tkey = _resolve_target_ref(state, args.target)
                res = verify_batch_receipts(
                    store,
                    tkey,
                    mark_missing_unconfirmed=args.mark_missing_unconfirmed,
                )
            _emit(res, as_json, store=store)
            return 0 if res.get("ok") else 2

        if bcmd == "copy":
            if args.batch_id:
                res = copy_batch_by_id(store, args.batch_id)
                _emit(
                    res,
                    as_json,
                    res.get("text", "") if res.get("ok") else res.get("message", ""),
                )
                return 0 if res.get("ok") else 2
            state = store.load()
            tkey = _resolve_target_ref(state, args.target)
            batch = state.get("batches", {}).get(tkey)
            if not isinstance(batch, dict) or not batch.get("items"):
                payload = {
                    "ok": False,
                    "error": "batch_not_found",
                    "message": f"No batch found for {args.target}",
                }
                _emit(payload, as_json, payload["message"])
                return 2
            from .packer import render_batch

            text = render_batch(batch["items"])
            payload = {"ok": True, "target_key": tkey, "text": text}
            _emit(payload, as_json, text)
            return 0

        if bcmd == "dismiss-receipt":
            res = dismiss_receipt_by_id(store, args.batch_id)
            _emit(
                res,
                as_json,
                f"Dismissed {args.batch_id}" if res.get("ok") else res.get("message", ""),
                store=store,
            )
            return 0 if res.get("ok") else 2

        if bcmd == "edit-item":
            state = store.load()
            old_tkey = _resolve_target_ref(state, args.old_target)
            new_tkey = (
                _resolve_target_ref(state, args.new_target)
                if args.new_target is not None
                else None
            )
            skey = _resolve_session_ref(state, args.source)
            turns = parse_turns_spec(args.turns) or []
            evidence = _collect_evidence_files(args.evidence_path, args.evidence_full)
            snapshot = _read_snapshot_from_stdin() if args.snapshot_stdin else None
            res = edit_staged_item(
                store,
                expected_batch_id=args.expected_batch_id,
                item_id=args.item_id,
                old_target_key=old_tkey,
                new_target_key=new_tkey,
                source_key=skey,
                mode=args.mode,
                turns=turns,
                neutral_prompt=args.neutral_prompt,
                evidence_files=evidence,
                replace=args.replace,
                snapshot=snapshot,
                expected_dest_batch_id=args.expected_dest_batch_id,
                expected_dest_revision=args.expected_dest_revision,
                config_dir=getattr(args, "config_dir", None),
            )
            _emit(
                res,
                as_json,
                f"Edited {args.item_id}" if res.get("ok") else res.get("message", ""),
                store=store,
            )
            return _result_exit_code(res)

        if bcmd == "reconcile":
            res = reconcile_stale_verifying(
                store,
                grace_seconds=args.grace_seconds,
                mark_missing_unconfirmed=args.mark_missing_unconfirmed,
            )
            _emit(res, as_json, store=store)
            return 0 if res.get("ok") else 2

        if bcmd == "reconfirm":
            state = store.load()
            tgt_key = _resolve_target_ref(state, args.target)
            res = reconfirm_batch(
                store,
                tgt_key,
                expected_batch_id=args.expected_batch_id,
                expected_revision=args.expected_revision,
                config_dir=getattr(args, "config_dir", None),
            )
            _emit(
                res,
                as_json,
                f"Reconfirmed batch for {tgt_key}" if res.get("ok") else res.get("message", ""),
                store=store,
            )
            return _result_exit_code(res)

    if cmd == "bind":
        bcmd = args.bind_cmd
        if bcmd == "list-terminals":
            state = store.load()
            terms = []
            for tid, t in sorted(state.get("terminals", {}).items()):
                if not args.all and t.get("closed"):
                    continue
                terms.append(copy.deepcopy(t))
            payload = {"ok": True, "terminals": terms, "count": len(terms)}
            _emit(payload, as_json)
            return 0

        from .binding import (
            bind_session,
            close_terminal,
            focus_terminal,
            mark_reopen_failed,
            reap_dead_terminals,
            register_terminal,
            register_terminal_in_card,
            unbind,
            upsert_session,
        )

        if bcmd in ("register-terminal", "register-terminal-in-card"):
            expected_skey = args.expected_session_key
            if expected_skey is not None:
                state = store.load()
                expected_skey = _resolve_session_ref(state, expected_skey)
            reg_kwargs: dict[str, Any] = {
                "term_id": args.term_id,
                "cli": args.cli,
                "label": args.label,
                "created_by_hub": args.created_by_hub,
                "shell_pid": args.shell_pid,
                "shell_pid_started_at_ms": args.shell_pid_started_at_ms,
                "cli_pid": args.cli_pid,
                "expected_session_key": expected_skey,
                "only_if_absent": bool(args.only_if_absent),
                "require_existing_open": bool(args.require_existing_open),
                "expected_current_shell_pid": args.expected_current_shell_pid,
                "allow_empty_current_shell_pid": bool(args.allow_empty_current_shell_pid),
                "expect_empty_current_shell_pid_started_at": bool(
                    args.expect_empty_current_shell_pid_started_at
                ),
                "expected_current_shell_pid_started_at_ms": (
                    args.expected_current_shell_pid_started_at_ms
                ),
                "backend": args.backend,
                "launch_id": args.launch_id,
                "wrapper_pid": args.wrapper_pid,
                "wrapper_started_at_ms": args.wrapper_started_at_ms,
                "cli_pid_started_at_ms": args.cli_pid_started_at_ms,
                "wt_window_name": args.wt_window_name,
                "wt_tab_title": args.wt_tab_title,
                "card_id": args.card_id,
                "window_id_hint": args.window_id_hint,
                "iterm_session_id": args.iterm_session_id,
                "pid": args.pid,
                "process_started_at": args.process_started_at,
            }
            if bcmd == "register-terminal-in-card":
                res = register_terminal_in_card(
                    store,
                    assign_card_id=args.card,
                    **reg_kwargs,
                )
            else:
                res = register_terminal(store, **reg_kwargs)
            _emit(res, as_json, store=store)
            return 0 if res.get("ok") else 2

        if bcmd == "mark-reopen-failed":
            state = store.load()
            skey = _resolve_session_ref(state, args.session_key)
            res = mark_reopen_failed(
                store,
                session_key=skey,
                term_id=args.term_id,
                reason=args.reason,
            )
            _emit(res, as_json, store=store)
            return 0 if res.get("ok") else 2

        if bcmd == "upsert-session":
            res = upsert_session(
                store,
                cli=args.cli,
                session_id=args.session_id,
                label=args.label,
                transcript_path=args.transcript_path,
                cwd=args.cwd,
                status=args.status,
                turn_count=args.turn_count,
                turn_id=args.turn_id,
            )
            _emit(res, as_json, store=store)
            return 0

        if bcmd == "bind-session":
            skey = args.session_key
            if not skey:
                if not args.cli or not args.session_id:
                    payload = {
                        "ok": False,
                        "error": "invalid_argument",
                        "message": "Provide --session-key or both --cli and --session-id",
                    }
                    _emit(payload, as_json, payload["message"])
                    return 2
                skey = make_session_key(args.cli, args.session_id)
            else:
                state = store.load()
                skey = _resolve_session_ref(state, skey)
            res = bind_session(
                store,
                term_id=args.term_id,
                session_key=skey,
                binding_source="manual",
                migrate_pre_staged=bool(args.migrate_pre_staged),
            )
            _emit(res, as_json, store=store)
            return 0 if res.get("ok") else 2

        if bcmd == "unbind":
            res = unbind(
                store, term_id=args.term_id, session_key=args.session_key
            )
            _emit(res, as_json, store=store)
            return 0 if res.get("ok") else 2

        if bcmd == "focus-terminal":
            res = focus_terminal(store, term_id=args.term_id)
            _emit(res, as_json, store=store)
            return 0 if res.get("ok") else 2

        if bcmd == "close-terminal":
            res = close_terminal(
                store,
                term_id=args.term_id,
                expected_shell_pid=args.expected_shell_pid,
                expected_shell_pid_started_at_ms=args.expected_shell_pid_started_at_ms,
                expect_no_shell_pid=bool(args.expect_no_shell_pid),
                expect_empty_shell_pid_started_at=bool(
                    args.expect_empty_shell_pid_started_at
                ),
            )
            _emit(res, as_json, store=store)
            return 0 if res.get("ok") else 2

        if bcmd == "reap-dead":
            res = reap_dead_terminals(store)
            _emit(res, as_json, store=store)
            return 0

    if cmd == "card":
        from .cards import (
            add_card_member,
            create_card,
            delete_card,
            list_cards,
            move_card_member,
            remove_card_member,
            rename_card,
            reorder_card,
            set_card_collapsed,
            set_card_note,
        )

        ccmd = args.card_cmd
        if ccmd == "list":
            res = list_cards(store)
            if as_json:
                _emit(res, True)
            else:
                lines = [
                    f"[{c['order']}] {c['card_id']} | {c['name']} | members={len(c['members'])} | collapsed={c['collapsed']}"
                    for c in res["cards"]
                ]
                _emit(res, False, "\n".join(lines) if lines else "(no cards)")
            return 0

        if ccmd == "create":
            res = create_card(
                store,
                name=args.name,
                note=args.note,
                collapsed=bool(args.collapsed),
            )
            _emit(
                res,
                as_json,
                f"Created card {res['card']['card_id']}" if res.get("ok") else res.get("message", ""),
                store=store,
            )
            return 0 if res.get("ok") else 2

        if ccmd == "rename":
            res = rename_card(store, card_id=args.card, name=args.name)
            _emit(
                res,
                as_json,
                f"Renamed {args.card}" if res.get("ok") else res.get("message", ""),
                store=store,
            )
            return 0 if res.get("ok") else 2

        if ccmd == "note":
            note_text = sys.stdin.read() if args.note_stdin else str(args.note)
            res = set_card_note(store, card_id=args.card, note=note_text)
            _emit(
                res,
                as_json,
                f"Updated note on {args.card}" if res.get("ok") else res.get("message", ""),
                store=store,
            )
            return 0 if res.get("ok") else 2

        if ccmd == "collapsed":
            res = set_card_collapsed(
                store, card_id=args.card, collapsed=bool(args.collapse)
            )
            _emit(
                res,
                as_json,
                f"Updated collapsed={bool(args.collapse)} on {args.card}"
                if res.get("ok")
                else res.get("message", ""),
                store=store,
            )
            return 0 if res.get("ok") else 2

        if ccmd == "order":
            res = reorder_card(
                store,
                card_id=args.card,
                direction=args.direction,
                order=args.order,
            )
            _emit(
                res,
                as_json,
                f"Reordered {args.card}" if res.get("ok") else res.get("message", ""),
                store=store,
            )
            return 0 if res.get("ok") else 2

        if ccmd == "add":
            state = store.load()
            mkey = _resolve_target_ref(state, args.member)
            res = add_card_member(store, card_id=args.card, member_key=mkey)
            _emit(
                res,
                as_json,
                f"Added {res.get('member_key')} -> {args.card}"
                if res.get("ok")
                else res.get("message", ""),
                store=store,
            )
            return 0 if res.get("ok") else 2

        if ccmd == "move":
            state = store.load()
            mkey = _resolve_target_ref(state, args.member)
            res = move_card_member(store, member_key=mkey, to_card_id=args.to)
            _emit(
                res,
                as_json,
                f"Moved {res.get('member_key')} -> {args.to}"
                if res.get("ok")
                else res.get("message", ""),
                store=store,
            )
            return 0 if res.get("ok") else 2

        if ccmd == "remove":
            expected_staged = _parse_optional_json_arg(
                args.expected_staged_json, "--expected-staged-json"
            )
            state = store.load()
            mkey = _resolve_target_ref(state, args.member)
            res = remove_card_member(
                store,
                card_id=args.card,
                member_key=mkey,
                staged_policy=args.staged_policy,
                expected_staged_batches=expected_staged,
            )
            _emit(
                res,
                as_json,
                f"Removed {mkey} from {args.card}"
                if res.get("ok")
                else res.get("message", ""),
                store=store,
            )
            return 0 if res.get("ok") else 2

        if ccmd == "delete":
            expected_staged = _parse_optional_json_arg(
                args.expected_staged_json, "--expected-staged-json"
            )
            expected_members = _parse_optional_json_arg(
                args.expected_members_json, "--expected-members-json"
            )
            res = delete_card(
                store,
                card_id=args.card,
                staged_policy=args.staged_policy,
                expected_staged_batches=expected_staged,
                expected_members=expected_members,
            )
            _emit(
                res,
                as_json,
                f"Deleted card {args.card}" if res.get("ok") else res.get("message", ""),
                store=store,
            )
            return 0 if res.get("ok") else 2

    if cmd == "task":
        tcmd = args.task_cmd
        if tcmd == "merge-isolated":
            from .isolation import merge_isolated_tree

            tid = _resolve_task_id_arg(args.pos_task_id, args.opt_task_id)
            rc, res = merge_isolated_tree(
                store,
                task_id=tid,
                target_cwd=args.target_cwd,
                dry_run=not bool(args.apply_merge),
                force=bool(args.force),
            )
            _emit(res, True, store=store)
            return rc

        from .tasks import (
            build_effective_works_view,
            cancel_task,
            check_writer,
            cleanup_task_records,
            dismiss_task,
            extend_task_deadline,
            finish_task,
            follow_up_task,
            get_task_result,
            inspect_task_progress,
            link_task_session,
            list_tasks,
            mark_task_read,
            mark_task_unread,
            parse_duration_seconds,
            read_task_inbox,
            reconcile_tasks,
            register_task,
            release_held_followup,
            request_handover,
            send_task_message,
            set_handover_state,
            start_task,
            take_over_task,
            wait_for_task,
        )

        if tcmd in ("register", "register-and-start"):
            anc_pids = _parse_ancestor_pids_csv(args.ancestor_pids)
            eta_s = (
                parse_duration_seconds(args.eta)
                if args.eta is not None
                else None
            )
            res = register_task(
                store,
                cli=args.cli,
                model=args.model,
                target_nickname=args.target_nickname,
                role=args.role,
                cwd=args.cwd,
                brief=args.brief,
                brief_path=args.brief_path,
                title=args.title,
                log_path=args.log_path,
                result_path=args.result_path,
                cli_home=args.cli_home,
                native_session_id=args.native_session_id,
                parent_term_id=args.parent_term_id,
                ancestor_pids=anc_pids,
                parent_task_id=args.parent_task_id,
                wrapper_pid=args.wrapper_pid,
                wrapper_started_at_ms=args.wrapper_started_at_ms,
                eta_s=eta_s,
            )
            if tcmd == "register":
                _emit(res, True, store=store)
                return 0 if res.get("ok") else 2

            if not res.get("ok") or not res.get("task_id"):
                out_reg = dict(res)
                out_reg["stage"] = "register"
                _emit(out_reg, True, store=store)
                return 2

            tid = str(res["task_id"])
            reg_task = res.get("task") if isinstance(res.get("task"), dict) else {}
            w_tok = reg_task.get("wrapper_token")
            exec_gen = reg_task.get("execution_generation")
            start_res = start_task(
                store,
                task_id=tid,
                wrapper_pid=args.wrapper_pid,
                wrapper_started_at_ms=args.wrapper_started_at_ms,
                cli_home=args.cli_home,
                native_session_id=args.native_session_id,
                log_path=args.log_path,
                result_path=args.result_path,
                generation=str(exec_gen) if exec_gen else None,
                wrapper_token=str(w_tok) if w_tok else None,
                env=os.environ,
                enforce_auth=True,
            )
            if not start_res.get("ok"):
                out_start = dict(start_res)
                out_start["stage"] = "start"
                out_start["task_id"] = tid
                out_start["registered"] = res
                _emit(out_start, True, store=store)
                return _result_exit_code(start_res)

            combined_task = dict(start_res.get("task") or reg_task)
            if w_tok and not combined_task.get("wrapper_token"):
                combined_task["wrapper_token"] = w_tok
            if exec_gen and not combined_task.get("execution_generation"):
                combined_task["execution_generation"] = exec_gen
            payload = {
                "ok": True,
                "stage": "started",
                "task_id": tid,
                "task": combined_task,
                "registered": res,
                "started": start_res,
            }
            _emit(payload, True, store=store)
            return 0

        if tcmd == "start":
            res = start_task(
                store,
                task_id=args.task_id,
                wrapper_pid=args.wrapper_pid,
                wrapper_started_at_ms=args.wrapper_started_at_ms,
                cli_home=args.cli_home,
                native_session_id=args.native_session_id,
                log_path=args.log_path,
                result_path=args.result_path,
                generation=args.generation,
                wrapper_token=args.wrapper_token,
                env=os.environ,
                enforce_auth=True,
            )
            _emit(res, True, store=store)
            return _result_exit_code(res)

        if tcmd == "finish":
            res = finish_task(
                store,
                task_id=args.task_id,
                status=args.status,
                exit_code=args.exit_code,
                result_path=args.result_path,
                last_message_file=args.last_message_file,
                last_message_excerpt=args.last_message_excerpt,
                error_reason=args.error_reason,
                native_session_id=args.native_session_id,
                cli_home=args.cli_home,
                term_id=args.term_id,
                permission_warning=args.permission_warning,
                generation=args.generation,
                wrapper_token=args.wrapper_token,
                env=os.environ,
                enforce_auth=True,
                config_dir=getattr(args, "config_dir", None),
            )
            _emit(res, True, store=store)
            return _result_exit_code(res)

        if tcmd == "link-session":
            res = link_task_session(
                store,
                task_id=args.task_id,
                cli=args.cli,
                native_session_id=args.native_session_id,
                cli_home=args.cli_home,
                transcript_path=args.transcript_path,
                cwd=args.cwd,
            )
            _emit(res, True, store=store)
            return 0 if res.get("ok") else 2

        if tcmd == "take-over":
            res = take_over_task(
                store,
                task_id=args.task_id,
                term_id=args.term_id,
                config_dir=getattr(args, "config_dir", None),
            )
            _emit(res, True, store=store)
            return 0 if res.get("ok") else 2

        if tcmd == "dismiss":
            res = dismiss_task(store, task_id=args.task_id)
            _emit(res, True, store=store)
            return 0 if res.get("ok") else 2

        if tcmd == "list":
            res = list_tasks(
                store,
                card_id=args.card_id,
                status=args.status,
                reconcile=bool(args.reconcile),
                env=os.environ,
            )
            _emit(res, True, store=store)
            return 0 if res.get("ok") else 2

        if tcmd == "reconcile":
            res = reconcile_tasks(store)
            _emit(res, True, store=store)
            return 0 if res.get("ok") else 2

        if tcmd == "request-handover":
            res = request_handover(
                store,
                cli=args.cli,
                native_session_id=args.native_session_id,
                cli_home=args.cli_home,
                requester=args.requester,
            )
            _emit(res, True, store=store)
            return 0

        if tcmd == "handover-state":
            res = set_handover_state(store, session_key=args.session_key, state_name=args.state)
            _emit(res, True, store=store)
            return 0

        if tcmd == "writer-check":
            res = check_writer(
                store,
                cli=args.cli,
                native_session_id=args.native_session_id,
                cli_home=args.cli_home,
                exclude_task_id=args.exclude_task_id,
            )
            _emit(res, True, store=store)
            if res.get("blocked"):
                return 3
            return 0 if res.get("ok") else 2

        if tcmd == "wait":
            tid = _resolve_task_id_arg(args.pos_task_id, args.opt_task_id)
            rc, res = wait_for_task(
                store,
                task_id=tid,
                timeout=args.timeout,
                until_deadline=bool(args.until_deadline),
                grace=args.grace,
                config_dir=getattr(args, "config_dir", None),
                env=os.environ,
            )
            _emit(res, True, store=store)
            return rc

        if tcmd == "extend":
            tid = _resolve_task_id_arg(args.pos_task_id, args.opt_task_id)
            rc, res = extend_task_deadline(
                store,
                task_id=tid,
                eta=args.eta,
                reason=args.reason,
                env=os.environ,
                enforce_auth=True,
            )
            _emit(res, True, store=store)
            return _result_exit_code(res) if not res.get("ok") else rc

        if tcmd == "progress":
            tid = _resolve_task_id_arg(args.pos_task_id, args.opt_task_id)
            rc, res = inspect_task_progress(
                store,
                task_id=tid,
                config_dir=getattr(args, "config_dir", None),
                env=os.environ,
            )
            _emit(res, True, store=store)
            return rc

        if tcmd == "result":
            tid = _resolve_task_id_arg(args.pos_task_id, args.opt_task_id)
            rc, res = get_task_result(store, task_id=tid, env=os.environ)
            _emit(res, True, store=store)
            return rc

        if tcmd == "cancel":
            tid = _resolve_task_id_arg(args.pos_task_id, args.opt_task_id)
            rc, res = cancel_task(
                store,
                task_id=tid,
                reason=getattr(args, "reason", "") or "",
                force_abandon=bool(getattr(args, "force_abandon", False)),
                env=os.environ,
                enforce_auth=True,
            )
            _emit(res, True, store=store)
            return _result_exit_code(res) if not res.get("ok") else rc

        if tcmd == "release-held":
            tid_raw = getattr(args, "pos_task_id", None) or getattr(args, "opt_task_id", None) or getattr(args, "work_id", None)
            if not tid_raw or not str(tid_raw).strip():
                raise ValueError("Task or work ID is required")
            rc, res = release_held_followup(
                store,
                task_id=str(tid_raw).strip(),
                reason=getattr(args, "reason", "") or "",
                env=os.environ,
                enforce_auth=True,
                config_dir=getattr(args, "config_dir", None),
            )
            _emit(res, True, store=store)
            return _result_exit_code(res) if not res.get("ok") else rc

        if tcmd == "follow-up":
            tid = _resolve_task_id_arg(args.pos_task_id, args.opt_task_id)
            fu_kw: dict[str, Any] = {}
            if args.eta is not None:
                fu_kw["eta"] = args.eta
            if getattr(args, "isolate", None) is not None:
                fu_kw["isolate"] = bool(args.isolate)
            rc, res = follow_up_task(
                store,
                task_id=tid,
                brief_file=args.brief_file,
                brief_text=args.brief_text,
                title=args.title,
                requested_by=args.requested_by,
                config_dir=getattr(args, "config_dir", None),
                **fu_kw,
            )
            _emit(res, True, store=store)
            return rc

        if tcmd == "works":
            snap = store.load()
            res = build_effective_works_view(snap, card_id=args.card_id)
            if as_json:
                _emit(res, True)
            else:
                lines = [
                    (
                        f"{w['work_id']} | {w['status']} | rounds={w['round_count']} "
                        f"| owner={w['owner_ref'].get('kind')}:{w['owner_ref'].get('id') or '-'}"
                        f"{' | ' + w['inferred_label'] if w.get('inferred_label') else ''}"
                    )
                    for w in res["works"]
                ]
                _emit(res, False, "\n".join(lines) if lines else "(no works)")
            return 0

        if tcmd == "cleanup":
            res = cleanup_task_records(
                store,
                older_than_days=args.older_than_days,
                dry_run=bool(args.dry_run),
                expected_plan_digest=getattr(args, "expected_plan_digest", None),
                include_interactive_history=bool(
                    getattr(args, "include_interactive_history", False)
                ),
                config_dir=getattr(args, "config_dir", None),
            )
            plain = (
                f"task cleanup ({'dry-run' if args.dry_run else 'applied'}, "
                f"days={res.get('older_than_days')}): tasks={res.get('deleted_tasks')}, "
                f"works={res.get('deleted_works')}, dirs={len(res.get('deleted_dirs') or [])}, "
                f"bytes={res.get('bytes_freed', 0)}"
            )
            _emit(res, as_json, plain, store=store)
            return 0 if res.get("ok") else 2

        if tcmd == "mark-read":
            if args.mark_all:
                if args.pos_task_id or args.opt_task_id:
                    raise ValueError("Pass either task_id or --all, not both")
                res = mark_task_read(store, mark_all=True)
            else:
                tid = _resolve_task_id_arg(args.pos_task_id, args.opt_task_id)
                res = mark_task_read(store, task_id=tid, mark_all=False)
            _emit(res, True, store=store)
            return 0

        if tcmd == "mark-unread":
            tid = _resolve_task_id_arg(args.pos_task_id, args.opt_task_id)
            res = mark_task_unread(store, task_id=tid)
            _emit(res, True, store=store)
            return 0

        if tcmd == "message":
            tid = _resolve_task_id_arg(args.pos_task_id, args.opt_task_id)
            rc, res = send_task_message(
                store,
                task_id=tid,
                text=args.text,
                file_path=args.file_path,
                config_dir=getattr(args, "config_dir", None),
            )
            _emit(res, True, store=store)
            return rc

        if tcmd == "inbox":
            rc, res = read_task_inbox(
                store,
                ack=bool(args.ack),
            )
            _emit(res, True, store=store)
            return rc

    if cmd == "flash-window":
        from .tasks import flash_window_for_event

        res = flash_window_for_event(
            store,
            pid=args.pid,
            workspace_name=args.workspace_name,
            card_tab_titles=args.card_tab_titles,
            wt_tab_titles=args.wt_tab_titles,
            wt_window_name=args.wt_window_name,
            card_id=args.card_id,
            monitor_title=args.monitor_title,
            event_key=args.event_key,
            monitor_only=bool(args.monitor_only),
            dry_run=bool(args.dry_run),
        )
        _emit(res, True, store=store)
        return 0 if res.get("ok") else 2

    if cmd == "terminal":
        tcmd = args.terminal_cmd
        if tcmd == "check-wt":
            from .platform import get_platform

            try:
                plat = get_platform()
                plat_name = plat.platform_name
                ext_exe = plat.find_external_terminal_exe()
            except NotImplementedError:
                plat_name = sys.platform
                ext_exe = None
            if plat_name == "darwin":
                payload = {
                    "ok": True,
                    "available": bool(ext_exe),
                    "iterm_app": ext_exe,
                    "wt_exe": None,
                    "backend": "iterm2" if ext_exe else "vscode",
                }
            else:
                payload = {
                    "ok": True,
                    "available": bool(ext_exe),
                    "wt_exe": ext_exe,
                    "backend": "windowsTerminal" if ext_exe else "vscode",
                }
            _emit(payload, True)
            return 0

        from .terminal_backend import TerminalHandle, get_terminal_backend

        if tcmd == "launch":
            env_overrides = _parse_optional_json_arg(args.env_json, "--env-json")
            if env_overrides is not None and not isinstance(env_overrides, dict):
                raise ValueError("--env-json must decode to a JSON object")
            expected_skey = args.expected_session_key
            if expected_skey is not None:
                snap = store.load()
                expected_skey = _resolve_session_ref(snap, expected_skey)
            backend_impl = get_terminal_backend(args.backend)
            cwd_val = args.cwd if args.cwd else os.getcwd()
            title_val = args.title or args.cli or "LordOfAgent"
            handle = backend_impl.launch(
                args.card_id,
                args.cmd,
                cwd_val,
                title_val,
                store=store,
                cli=args.cli,
                term_id=args.term_id,
                prelude=args.prelude,
                expected_session_key=expected_skey,
                env_overrides=env_overrides,
                dry_run=bool(args.dry_run),
                config_dir=getattr(args, "config_dir", None),
            )
            fallback_warning = (
                backend_impl.fallback_warning
                or handle.extra.get("fallback_warning")
            )
            payload = {
                "ok": True,
                "dry_run": bool(args.dry_run),
                "backend": backend_impl.backend_name,
                "capabilities": dict(backend_impl.capabilities),
                "handle": handle.to_dict(),
            }
            if fallback_warning is not None:
                payload["fallback_warning"] = fallback_warning
            _emit(payload, True, store=store if not args.dry_run else None)
            return 0

        if tcmd == "focus":
            extra_tab_titles = list(args.card_tab_titles or [])
            if args.term_id:
                snap = store.load()
                trec = snap.get("terminals", {}).get(args.term_id)
                if not isinstance(trec, dict):
                    payload = {
                        "ok": False,
                        "error": "terminal_not_found",
                        "term_id": args.term_id,
                        "message": f"Terminal not found: {args.term_id}",
                    }
                    _emit(payload, True)
                    return 2
                handle = TerminalHandle.from_terminal_record(trec)
                if args.wt_window_name:
                    handle.wt_window_name = args.wt_window_name
                if args.wt_tab_title:
                    handle.wt_tab_title = args.wt_tab_title
                if args.title:
                    handle.title = args.title
                skey = trec.get("session_key")
                for card in snap.get("cards", []):
                    if not isinstance(card, dict):
                        continue
                    members = card.get("members") or []
                    if f"term:{args.term_id}" in members or (skey and skey in members):
                        from .tasks import _collect_card_wt_flash_criteria

                        c_tabs, _ = _collect_card_wt_flash_criteria(
                            snap, str(card.get("card_id") or "")
                        )
                        for ct in c_tabs:
                            if ct not in extra_tab_titles:
                                extra_tab_titles.append(ct)
                        break
                eff_backend = args.backend or handle.backend
            else:
                eff_backend = args.backend or "windowsTerminal"
                handle = TerminalHandle(
                    term_id=args.term_id or "",
                    backend=eff_backend,
                    title=args.title or args.wt_tab_title or "",
                    wt_window_name=args.wt_window_name,
                    wt_tab_title=args.wt_tab_title,
                )
            backend_impl = get_terminal_backend(eff_backend, check_available=False)
            res = backend_impl.focus(
                handle,
                store=store if args.term_id else None,
                card_tab_titles=extra_tab_titles,
                tab_index=args.tab_index,
            )
            _emit(res, True, store=store if args.term_id else None)
            return 0 if res.get("ok") else 2

        if tcmd == "liveness":
            if args.term_id:
                snap = store.load()
                trec = snap.get("terminals", {}).get(args.term_id)
                if not isinstance(trec, dict):
                    payload = {
                        "ok": False,
                        "error": "terminal_not_found",
                        "term_id": args.term_id,
                        "message": f"Terminal not found: {args.term_id}",
                    }
                    _emit(payload, True)
                    return 2
                handle = TerminalHandle.from_terminal_record(trec)
                eff_backend = args.backend or handle.backend
            else:
                eff_backend = args.backend or "windowsTerminal"
                handle = TerminalHandle(
                    term_id="",
                    backend=eff_backend,
                    shell_pid=args.pid,
                    shell_pid_started_at_ms=args.started_at_ms,
                    wrapper_pid=args.pid if eff_backend in ("windowsTerminal", "iterm2") else None,
                    wrapper_started_at_ms=(
                        args.started_at_ms if eff_backend in ("windowsTerminal", "iterm2") else None
                    ),
                )
            backend_impl = get_terminal_backend(eff_backend, check_available=False)
            lstate, started_ms = backend_impl.liveness(handle)
            payload = {
                "ok": True,
                "term_id": handle.term_id or None,
                "backend": backend_impl.backend_name,
                "liveness": lstate,
                "started_at_ms": started_ms,
            }
            _emit(payload, True)
            return 0

    if cmd == "roster":
        from .roster import (
            get_resolved_role_defaults,
            get_roster_defaults,
            list_roster,
            list_roster_entries,
        )

        cfg_dir = getattr(args, "config_dir", None)
        entries = list_roster(config_dir=cfg_dir)
        rich_entries = list_roster_entries(config_dir=cfg_dir)
        defaults = get_roster_defaults(config_dir=cfg_dir)
        role_defaults = get_resolved_role_defaults(config_dir=cfg_dir)
        payload = {
            "ok": True,
            "entries": rich_entries,
            "roster": entries,
            "defaults": defaults,
            "role_defaults": role_defaults,
        }
        if as_json:
            _emit(payload, True)
        else:
            lines = [
                f"{e['label']:20s} | cli={e['cli']:12s} | model={(e['model'] or '-'):24s} | effort={e['default_effort'] or '-'}"
                for e in entries
            ]
            lines.append("")
            lines.append("Role defaults (defaults.<cli>.<role>):")
            for cli_name, rmap in role_defaults.items():
                parts = []
                for role_name, info in rmap.items():
                    if info.get("kind") == "note_only":
                        parts.append(f"{role_name}=note_only")
                    else:
                        m_disp = info.get("model") or "cli-default"
                        parts.append(f"{role_name}={m_disp}")
                lines.append(f"  {cli_name:8s} | " + ", ".join(parts))
            _emit(payload, False, "\n".join(lines))
        return 0

    if cmd == "delegate":
        from .delegate import delegate_task

        del_kw: dict[str, Any] = {}
        if args.model is not None:
            del_kw["model"] = args.model
        if args.eta is not None:
            del_kw["eta"] = args.eta
        if args.work_id is not None:
            del_kw["work_id"] = args.work_id
        if args.replaces is not None:
            del_kw["replaces"] = args.replaces
        if args.owner_session_key is not None:
            del_kw["owner_session_key"] = args.owner_session_key
        if getattr(args, "isolate", False):
            del_kw["isolate"] = True
        if args.role is not None:
            del_kw["role_explicit"] = True
        rc, res = delegate_task(
            store,
            to=args.to,
            brief_file=args.brief_file,
            brief_text=args.brief_text,
            role=args.role,
            cwd=args.cwd,
            card_id=args.card,
            resume_sid=args.resume_sid,
            fork_sid=args.fork_sid,
            thread_of=args.thread_of,
            title=args.title,
            requested_by=args.requested_by,
            config_dir=getattr(args, "config_dir", None),
            **del_kw,
        )
        _emit(res, True, store=store)
        return rc

    if cmd == "targets":
        from .batch import compute_target_summaries

        state = store.load()
        skey = _resolve_session_ref(state, args.source)
        res = compute_target_summaries(store, skey)
        if as_json:
            _emit(res, True)
        elif not res.get("ok"):
            _emit(res, False, res.get("message", ""))
        else:
            lines = [
                f"{t['target_key']} | {t['group']} | {t['label']} | {t['detail']}"
                for t in res["targets"]
            ]
            _emit(res, False, "\n".join(lines) if lines else "(no targets)")
        return 0 if res.get("ok") else 2

    if cmd == "status":
        from .binding import is_live_loa_interactive_session
        from .tasks import filter_user_owned_unread_ids

        state = store.load()
        sessions = state.get("sessions", {})
        approvals = sum(
            1
            for s in sessions.values()
            if isinstance(s, dict)
            and not s.get("closed")
            and (s.get("approval_pending") or s.get("status") == "waiting_for_approval")
        )
        your_turns = sum(
            1
            for s in sessions.values()
            if isinstance(s, dict)
            and is_live_loa_interactive_session(state, s)
            and (s.get("unseen_reply") or s.get("status") == "your_turn")
        )
        staged_count = sum(
            1
            for b in state.get("batches", {}).values()
            if isinstance(b, dict) and b.get("status") == "staged"
        )
        cards = state.get("cards", [])
        unread_task_ids = filter_user_owned_unread_ids(state)
        payload = {
            "ok": True,
            "schema_version": state["schema_version"],
            "paused": state["paused"],
            "pending_count": approvals + your_turns,
            "approvals": approvals,
            "your_turn": your_turns,
            "staged_batches": staged_count,
            "unread_count": len(unread_task_ids),
            "unread_task_ids": unread_task_ids,
            "session_count": len(sessions),
            "terminal_count": len(state.get("terminals", {})),
            "card_count": len(cards),
            "history_count": len(state.get("history", [])),
            "sessions": copy.deepcopy(sessions),
            "cards": copy.deepcopy(cards),
            "batches": copy.deepcopy(state.get("batches", {})),
        }
        if as_json:
            _emit(payload, True)
        else:
            status_word = "桥接已暂停" if state["paused"] else "运行正常"
            _emit(
                payload,
                False,
                f"LordOfAgent ({status_word}) | pending={approvals + your_turns} "
                f"(approvals={approvals}, your_turn={your_turns}) | staged={staged_count}",
            )
        return 0

    if cmd == "pause":
        def _pause(state: dict[str, Any]) -> dict[str, Any]:
            state["paused"] = True
            return {"ok": True, "paused": True, "updated_at": utc_now_iso()}

        res = store.mutate(_pause)
        _emit(res, as_json, "桥接已暂停", store=store)
        return 0

    if cmd == "resume":
        def _resume(state: dict[str, Any]) -> dict[str, Any]:
            state["paused"] = False
            return {"ok": True, "paused": False, "updated_at": utc_now_iso()}

        res = store.mutate(_resume)
        _emit(res, as_json, "桥接已恢复", store=store)
        return 0

    if cmd == "install-hooks":
        if not args.dry_run:
            payload = {
                "ok": False,
                "error": "dry_run_required",
                "message": "Pass --dry-run to inspect hook configs; writing global/user configs is disabled here.",
            }
            _emit(payload, as_json, payload["message"])
            return 2
        payload = _build_dry_run_hooks_payload()
        if as_json:
            _emit(payload, True)
        else:
            blocks: list[str] = []
            for cli_name, info in payload["targets"].items():
                blocks.append(f"=== {cli_name}: {info['target_path']} ===")
                if info.get("note"):
                    blocks.append(f"Note: {info['note']}")
                blocks.append(json.dumps(info["config"], ensure_ascii=False, indent=2))
            _emit(payload, False, "\n".join(blocks))
        return 0

    if cmd == "hooks":
        from .hooks_manage import (
            adopt_hooks,
            apply_hooks,
            doctor_hooks,
            plan_hooks,
            remove_hooks,
        )

        hcmd = args.hooks_cmd
        cfg_dir = getattr(args, "config_dir", None)
        if hcmd == "plan":
            res = plan_hooks(
                cli=args.cli,
                clis=([args.clis] if getattr(args, "clis", None) else None),
                config_dir=cfg_dir,
                runtime_dir=args.runtime_dir,
                claude_settings=args.claude_settings,
                codex_hooks=args.codex_hooks,
                agy_hooks=args.agy_hooks,
            )
            plain = "\n".join(res.get("summary_lines") or [])
            _emit(res, as_json, plain)
            return 0 if res.get("ok") else 2

        if hcmd == "doctor":
            res = doctor_hooks(
                cli=args.cli,
                config_dir=cfg_dir,
                runtime_dir=args.runtime_dir,
                claude_settings=args.claude_settings,
                codex_hooks=args.codex_hooks,
                agy_hooks=args.agy_hooks,
            )
            lines = [
                f"{t['cli']}: status={t['status']} ({t['status_label']}) healthy={t['healthy']} "
                f"matched={t['matched_count']}/{t['desired_count']} "
                f"tp={t['third_party_count']} ({t['resolved_path']})"
                for t in res.get("targets", [])
            ]
            _emit(res, as_json, "\n".join(lines))
            return 0 if res.get("ok") else 2

        state_obj: dict[str, Any] | None = None
        pol_store = StateStore(getattr(args, "state_dir", None))
        if pol_store.state_path.is_file():
            state_obj = pol_store.load()

        if hcmd == "adopt":
            res = adopt_hooks(
                cli=args.cli,
                apply=bool(args.apply),
                expected_sha256=args.expected_sha256,
                config_dir=cfg_dir,
                runtime_dir=args.runtime_dir,
                state=state_obj,
                claude_settings=args.claude_settings,
                codex_hooks=args.codex_hooks,
                agy_hooks=args.agy_hooks,
            )
            if as_json:
                _emit(res, True)
            else:
                lines = list(res.get("summary_lines") or [])
                if res.get("ok"):
                    lines.append(
                        f"hooks adopt ({'applied' if args.apply else 'dry-run'}): "
                        f"adopted={res.get('adopted_count', 0)}, "
                        f"already_owned={res.get('already_owned_count', 0)}, "
                        f"manifest_written={res.get('manifest_written')}"
                    )
                _emit(res, False, res.get("message") or "\n".join(lines))
            return 0 if res.get("ok") else 2

        if hcmd == "apply":
            res = apply_hooks(
                cli=args.cli,
                clis=([args.clis] if getattr(args, "clis", None) else None),
                adopt_existing=bool(args.adopt_existing),
                expected_sha256=args.expected_sha256,
                preview_hash=getattr(args, "preview_hash", None),
                config_dir=cfg_dir,
                runtime_dir=args.runtime_dir,
                state=state_obj,
                claude_settings=args.claude_settings,
                codex_hooks=args.codex_hooks,
                agy_hooks=args.agy_hooks,
            )
            if as_json:
                _emit(res, True)
            else:
                lines = [
                    f"hooks apply: files_written={res.get('files_written')}, "
                    f"backup_dir={res.get('backup_dir') or 'none'}"
                ]
                lines.extend(res.get("notes") or [])
                _emit(res, False, res.get("message") or "\n".join(lines))
            return 0 if res.get("ok") else 2

        if hcmd == "remove":
            res = remove_hooks(
                cli=args.cli,
                clis=([args.clis] if getattr(args, "clis", None) else None),
                dry_run=bool(args.dry_run),
                expected_sha256=args.expected_sha256,
                config_dir=cfg_dir,
                state=state_obj,
                claude_settings=args.claude_settings,
                codex_hooks=args.codex_hooks,
                agy_hooks=args.agy_hooks,
            )
            if as_json:
                _emit(res, True)
            else:
                lines = list(res.get("summary_lines") or [])
                if not args.dry_run:
                    lines.append(
                        f"hooks remove: files_written={res.get('files_written')}, "
                        f"backup_dir={res.get('backup_dir') or 'none'}"
                    )
                _emit(res, False, res.get("message") or "\n".join(lines))
            return 0 if res.get("ok") else 2

    if cmd == "deploy-runtime":
        from .runtime_deploy import (
            DeployRuntimeError,
            DeploySourceRequiredError,
            LiveRuntimeDeployBlockedError,
            apply_runtime_deploy,
            build_dry_run_payload,
            rollback_runtime_deploy,
        )

        if not args.dry_run and not args.apply and not args.rollback:
            payload = {
                "ok": False,
                "error": "dry_run_or_apply_required",
                "message": "Pass --dry-run, --apply, or --rollback.",
            }
            _emit(payload, as_json, payload["message"])
            return 2

        dest_dir = resolve_runtime_dir(args.dest, lexical=True)
        if args.dry_run:
            payload = build_dry_run_payload(
                dest_dir,
                explicit_source=args.source,
                runtime_root_override=_RUNTIME_ROOT_OVERRIDE,
            )
            if as_json:
                _emit(payload, True)
            else:
                lines = [
                    f"Dry-run deploy-runtime -> {dest_dir} "
                    f"(version_id={payload['version_id']}, {payload['file_count']} files, files_written=0):"
                ]
                for entry in payload["plan"]:
                    lines.append(
                        f"  {entry['rel_path']} ({entry['size_bytes']} B, sha256={entry['sha256'][:12]})"
                    )
                _emit(payload, False, "\n".join(lines))
            return 0

        if args.rollback:
            try:
                payload = rollback_runtime_deploy(
                    dest_dir,
                    state_dir=getattr(args, "state_dir", None),
                )
            except LiveRuntimeDeployBlockedError as exc:
                payload = {
                    "ok": False,
                    "error": exc.error_code,
                    "dest_dir": str(dest_dir),
                    "message": str(exc),
                }
                _emit(payload, as_json, payload["message"])
                return 2
            except DeployRuntimeError as exc:
                payload = _deploy_runtime_error_payload(exc, dest_dir)
                _emit(payload, as_json, payload["message"])
                return 2
            except (OSError, RuntimeError) as exc:
                payload = {
                    "ok": False,
                    "error": "deploy_failed",
                    "message": str(exc),
                    "dry_run": False,
                    "apply": False,
                    "rollback": True,
                    "dest_dir": str(dest_dir),
                }
                _emit(payload, as_json, payload["message"])
                return 2
            if not payload.get("ok"):
                _emit(payload, as_json, payload.get("message", "Rollback failed"))
                return 2
            if as_json:
                _emit(payload, True)
            else:
                _emit(
                    payload,
                    False,
                    f"Rolled back runtime -> {payload['version_id']} (from {payload.get('from_version')})",
                )
            return 0

        try:
            payload = apply_runtime_deploy(
                dest_dir,
                explicit_source=args.source,
                runtime_root_override=_RUNTIME_ROOT_OVERRIDE,
                no_downgrade=bool(getattr(args, "no_downgrade", False)),
                defer_if_running=bool(getattr(args, "defer_if_running", False)),
                state_dir=getattr(args, "state_dir", None),
            )
        except LiveRuntimeDeployBlockedError as exc:
            payload = {
                "ok": False,
                "error": exc.error_code,
                "dest_dir": str(dest_dir),
                "message": str(exc),
            }
            _emit(payload, as_json, payload["message"])
            return 2
        except DeploySourceRequiredError:
            raise
        except DeployRuntimeError as exc:
            payload = _deploy_runtime_error_payload(exc, dest_dir)
            _emit(payload, as_json, payload["message"])
            return 2
        except (OSError, RuntimeError) as exc:
            payload = {
                "ok": False,
                "error": "deploy_failed",
                "message": str(exc),
                "dry_run": False,
                "apply": True,
                "files_written": 0,
                "files_replaced": 0,
                "replacements_started": False,
                "rolled_back": False,
                "dest_dir": str(dest_dir),
            }
            _emit(payload, as_json, payload["message"])
            return 2

        if as_json:
            _emit(payload, True)
        else:
            status_tag = "reused" if payload.get("reused_version") else "deployed"
            lines = [
                f"Runtime {status_tag} -> {dest_dir} "
                f"(version_id={payload['version_id']}, files_written={payload['files_written']}):"
            ]
            for entry in payload["plan"]:
                lines.append(f"  {entry['rel_path']} -> {entry['dest']}")
            _emit(payload, False, "\n".join(lines))
        return 0

    if cmd == "profile":
        cfg_dir = getattr(args, "config_dir", None)
        if args.profile_cmd == "show":
            from .config import load_config_bundle

            res = load_config_bundle(cfg_dir)
            if as_json:
                _emit(res, True)
            else:
                lines = [
                    f"Config dir: {res['config_dir']} ({res['config_dir_source']})"
                ]
                for key_path in sorted(res["provenance"]):
                    entry = res["provenance"][key_path]
                    val_txt = json.dumps(entry["value"], ensure_ascii=False)
                    lines.append(f"{key_path} = {val_txt} [{entry['source']}]")
                _emit(res, False, "\n".join(lines))
            return 0

        if args.profile_cmd == "import-legacy":
            from .legacy_import import import_legacy_config

            res = import_legacy_config(
                config_dir=cfg_dir,
                apply=bool(args.apply),
                legacy_runtime_dir=args.legacy_runtime_dir,
                legacy_scripts_dir=args.legacy_scripts_dir,
                vscode_settings_path=args.vscode_settings,
                claude_home=args.claude_home,
            )
            if as_json:
                _emit(res, True)
            else:
                mode_lbl = "applied" if res.get("applied") else "dry-run"
                lines = [
                    f"import-legacy ({mode_lbl}) -> {res['config_dir']} "
                    f"(ok={res['ok']}, files_written={res['files_written']})"
                ]
                if res.get("backup_dir"):
                    lines.append(f"Backup: {res['backup_dir']}")
                for err in res.get("validation", {}).get("errors", []):
                    lines.append(f"ERROR [{err.get('file')}]: {err.get('message')}")
                _emit(res, False, "\n".join(lines))
            return 0 if res.get("ok") else 2

    if cmd == "config":
        from .config import (
            apply_config_transaction,
            get_config_bundle_with_versions,
            validate_config,
        )

        cfg_dir = getattr(args, "config_dir", None)
        if args.config_cmd == "validate":
            res = validate_config(cfg_dir)
            if as_json:
                _emit(res, True)
            else:
                status_word = "VALID" if res["ok"] else "INVALID"
                lines = [
                    f"Config {status_word}: {res['config_dir']} "
                    f"(policy_matrix_cells={res['policy_matrix_cells']})"
                ]
                for err in res["errors"]:
                    lines.append(f"ERROR [{err.get('file')}]: {err.get('message')}")
                for warn in res["warnings"]:
                    lines.append(f"WARN [{warn.get('file')}]: {warn.get('message')}")
                _emit(res, False, "\n".join(lines))
            return 0 if res["ok"] else 2

        if args.config_cmd == "snapshot":
            res = get_config_bundle_with_versions(cfg_dir)
            if as_json:
                _emit(res, True)
            else:
                vers = res.get("versions") or {}
                _emit(
                    res,
                    False,
                    f"Config snapshot: {res['config_dir']} (bundle_version={vers.get('bundle_version')})",
                )
            return 0

        if args.config_cmd == "apply":
            payload_obj = _read_snapshot_from_stdin()
            state_obj = None
            cfg_store = StateStore(getattr(args, "state_dir", None))
            if cfg_store.state_path.is_file():
                state_obj = cfg_store.load()
            res = apply_config_transaction(
                payload_obj,
                config_dir=cfg_dir,
                state=state_obj,
            )
            if as_json:
                _emit(res, True)
            else:
                vers = res.get("versions") or {}
                _emit(
                    res,
                    False,
                    f"Config applied: {res['config_dir']} (written={res.get('written_files')}, bundle_version={vers.get('bundle_version')})",
                )
            return 0

    if cmd == "exec":
        if args.exec_cmd == "plan":
            from .execution import apply_exec_plan_policy, build_execution_plan

            plan = build_execution_plan(
                cli=args.cli,
                to=args.to,
                role=args.role,
                mode=args.mode,
                cwd=args.cwd,
                model=args.model,
                effort=args.effort,
                sandbox=args.sandbox,
                read_only=bool(args.read_only),
                resume_sid=args.resume_sid,
                fork_sid=args.fork_sid,
                agy_home=args.agy_home,
                codex_home=args.codex_home,
                task_text=args.task_text,
                task_file=args.task_file,
                timeout_seconds=args.timeout,
                log_path=args.log_path,
                result_path=args.result_path,
                state_dir=getattr(args, "state_dir", None),
                config_dir=getattr(args, "config_dir", None),
            )
            plan = apply_exec_plan_policy(
                plan,
                to=args.to,
                task_text=args.task_text,
                state_dir=getattr(args, "state_dir", None),
                config_dir=getattr(args, "config_dir", None),
            )
            if as_json:
                _emit(plan, True)
            else:
                _emit(
                    plan,
                    False,
                    f"{plan.get('cli')} ({plan.get('mode')}/{plan.get('role')}): "
                    f"model={plan.get('model')} home={plan.get('cliHome')}",
                )
            return 0

    if cmd == "policy":
        from .policy import (
            ReviewerEscalationError,
            check_reviewer_non_escalation,
            evaluate_policy,
            explain_policy,
            resolve_caller,
            set_policy_rule,
        )

        pcmd = args.policy_cmd
        cfg_dir = getattr(args, "config_dir", None)
        state_obj: dict[str, Any] | None = None
        pol_store = StateStore(getattr(args, "state_dir", None))
        if pol_store.state_path.is_file():
            state_obj = pol_store.load()

        if pcmd == "explain":
            draft_policy: dict[str, Any] | None = None
            draft_roster: dict[str, Any] | None = None
            if getattr(args, "draft_stdin", False):
                draft_obj = _read_snapshot_from_stdin()
                if "policy" in draft_obj:
                    draft_policy = draft_obj.get("policy")
                    if isinstance(draft_obj.get("roster"), dict):
                        draft_roster = draft_obj.get("roster")
                else:
                    draft_policy = draft_obj
            res = explain_policy(
                config_dir=cfg_dir,
                policy_data=draft_policy,
                roster_data=draft_roster,
                state=state_obj,
                to=args.to,
                target=args.target,
                target_entry=args.target_entry,
                action=args.action,
                caller=args.caller,
            )
            if as_json:
                _emit(res, True)
            else:
                caller_id = res.get("caller_identity") or {}
                summary = res.get("summary") or {}
                lines = [
                    f"Caller: {caller_id.get('caller')} (source={caller_id.get('source')})",
                    f"Policy: {res.get('policy_path')} (cells={res.get('cell_count')}, summary={summary})",
                ]
                dec = res.get("decision")
                if isinstance(dec, dict):
                    lines.append(
                        f"Decision: ({dec.get('caller')}, {dec.get('target')}, {dec.get('action')}) "
                        f"-> {dec.get('effect')} ({dec.get('reason')})"
                    )
                    lines.append(
                        f"Matching rule: {json.dumps(res.get('matching_rule'), ensure_ascii=False)}"
                    )
                _emit(res, False, "\n".join(lines))
            return 0 if res.get("ok") else 2

        if pcmd == "check":
            eff_caller_str = args.caller
            caller_ident = None
            if eff_caller_str is None:
                caller_ident = resolve_caller(
                    action="policy_check",
                    target=args.target,
                    state=state_obj,
                )
                eff_caller_str = caller_ident.caller
            eff_ctid = args.caller_task_id or (caller_ident.caller_task_id if caller_ident else None)
            eff_crole = caller_ident.caller_role if caller_ident else None
            if eff_ctid and isinstance(state_obj, dict):
                trec = state_obj.get("tasks", {}).get(eff_ctid)
                if isinstance(trec, dict) and trec.get("role"):
                    eff_crole = str(trec.get("role")).strip().lower()
            dec = evaluate_policy(
                eff_caller_str,
                args.target,
                args.action,
                config_dir=cfg_dir,
                state=state_obj,
                caller_task_id=eff_ctid,
                caller_role=eff_crole,
                target_task_id=args.target_task_id,
                target_session_key=args.target_session,
                target_entry=args.target_entry,
                is_fork=bool(args.fork or args.action == "fork"),
                caller_identity=caller_ident,
            )
            payload = {"ok": True, **dec.to_dict()}
            try:
                check_reviewer_non_escalation(
                    eff_crole,
                    action=args.action,
                    caller_task_id=eff_ctid,
                )
            except ReviewerEscalationError as exc:
                payload["allowed"] = False
                payload["effect"] = "deny"
                payload["reason"] = str(exc)
                payload["reviewer_blocked"] = True
            if as_json:
                _emit(payload, True)
            else:
                _emit(
                    payload,
                    False,
                    f"({dec.caller}, {dec.target}, {dec.action}) -> {dec.effect} ({dec.reason})",
                )
            return 0

        if pcmd == "set":
            auto_ho = _parse_bool_flag(args.auto_handover)
            res = set_policy_rule(
                caller=args.caller,
                target=args.target,
                action=args.action,
                effect=args.effect,
                target_entry=args.target_entry,
                resume_scope=args.resume_scope,
                auto_handover=auto_ho,
                note=args.note,
                config_dir=cfg_dir,
                state=state_obj,
            )
            if as_json:
                _emit(res, True)
            else:
                upd = res.get("updated") or {}
                _emit(
                    res,
                    False,
                    f"Updated ({upd.get('caller')}, {upd.get('target')}, {upd.get('action')}) -> {upd.get('effect')}",
                )
            return 0

    if cmd == "doctor":
        from .doctor import format_doctor_report, run_doctor

        res = run_doctor(
            extension_version=args.extension_version,
            config_dir=getattr(args, "config_dir", None),
            runtime_dir=args.runtime_dir,
            full=bool(getattr(args, "full", False)),
        )
        _emit(res, as_json, res.get("formatted_text") or format_doctor_report(res))
        return 0 if res.get("ok") else 2

    if cmd == "skills":
        from .skills_install import install_skills, list_installed_skills, remove_skills

        scmd = args.skills_cmd
        if scmd == "install":
            cfg_dir = getattr(args, "config_dir", None)
            state_obj: dict[str, Any] | None = None
            pol_store = StateStore(getattr(args, "state_dir", None))
            if pol_store.state_path.is_file():
                state_obj = pol_store.load()
            res = install_skills(
                dest=args.dest,
                source=args.source,
                force=bool(args.force),
                dry_run=bool(getattr(args, "dry_run", False)),
                expected_inventory_digest=getattr(args, "expected_inventory_digest", None),
                config_dir=cfg_dir,
                state=state_obj,
            )
            if as_json:
                _emit(res, True)
            else:
                if res.get("ok"):
                    msg = (
                        f"Installed {res.get('files_written')} skill file(s) -> {res.get('dest_dir')}"
                    )
                    if res.get("backup_dir"):
                        msg += f" (backup: {res.get('backup_dir')})"
                else:
                    msg = str(res.get("message") or res.get("error") or "Skills install failed")
                _emit(res, False, msg)
            return 0 if res.get("ok") else 2
        if args.skills_cmd == "list":
            res = list_installed_skills(
                config_dir=getattr(args, "config_dir", None),
                dest=args.dest,
            )
            _emit(res, as_json, json.dumps(res, ensure_ascii=False, indent=2))
            return 0
        if args.skills_cmd == "remove":
            pol_store = StateStore(getattr(args, "state_dir", None))
            state_obj = pol_store.load() if pol_store.state_path.is_file() else None
            res = remove_skills(
                config_dir=getattr(args, "config_dir", None),
                dest=args.dest,
                dry_run=bool(args.dry_run),
                state=state_obj,
            )
            _emit(
                res,
                as_json,
                f"skills remove: files_removed={res.get('files_removed', 0)}",
            )
            return 0 if res.get("ok") else 2

    if cmd == "accounts":
        from .accounts import resolve_all_cli_accounts, resolve_cli_account

        cfg_dir = getattr(args, "config_dir", None)
        explicit_home = getattr(args, "explicit_home", None)
        if args.cli:
            acct = resolve_cli_account(
                args.cli,
                config_dir=cfg_dir,
                explicit_home=explicit_home,
                for_delegation=bool(args.for_delegation),
            )
            payload = {
                "ok": True,
                "contract_version": 1,
                "cli": args.cli,
                "accounts": {args.cli: acct},
            }
        else:
            if explicit_home:
                err_payload = {
                    "ok": False,
                    "error": "home_requires_cli",
                    "message": "--home requires --cli <claude|codex|agy>.",
                }
                _emit(err_payload, as_json, err_payload["message"])
                return 2
            accts = resolve_all_cli_accounts(
                config_dir=cfg_dir,
                for_delegation=bool(args.for_delegation),
            )
            payload = {
                "ok": True,
                "contract_version": 1,
                "accounts": accts,
            }
        _emit(payload, as_json, json.dumps(payload, ensure_ascii=False, indent=2))
        return 0

    if cmd == "cleanup":
        from .cleanup import apply_cleanup, inventory_integrations

        cfg_dir = getattr(args, "config_dir", None)
        st_dir = getattr(args, "state_dir", None)
        if args.cleanup_cmd == "inventory":
            res = inventory_integrations(
                config_dir=cfg_dir,
                state_dir=st_dir,
                runtime_dir=args.runtime_dir,
            )
            _emit(res, as_json, json.dumps(res, ensure_ascii=False, indent=2))
            return 0
        if args.cleanup_cmd == "apply":
            from .cleanup import _find_reparse_in_path_or_ancestors
            from .state import resolve_state_dir as _resolve_state_dir_lex

            lex_st_dir = _resolve_state_dir_lex(st_dir, lexical=True)
            state_obj = None
            if _find_reparse_in_path_or_ancestors(lex_st_dir) is None:
                pol_store = StateStore(lex_st_dir)
                state_obj = pol_store.load() if pol_store.state_path.is_file() else None
            res = apply_cleanup(
                items=[args.items],
                dry_run=bool(args.dry_run),
                expected_inventory_digest=getattr(args, "expected_inventory_digest", None),
                allow_leftovers=bool(getattr(args, "allow_leftovers", False)),
                config_dir=cfg_dir,
                state_dir=st_dir,
                runtime_dir=args.runtime_dir,
                state=state_obj,
            )
            plain = (
                f"cleanup ({'dry-run' if args.dry_run else 'applied'}): "
                f"selected={','.join(res.get('selected') or [])}, ok={res.get('ok')}"
            )
            _emit(res, as_json, res.get("message") or plain)
            return 0 if res.get("ok") else 2

    if cmd == "conversation":
        from .conversation import handle_conversation_command

        return handle_conversation_command(args, as_json=as_json)

    if cmd == "usage":
        from .usage import handle_usage_command

        return handle_usage_command(args, store=store, as_json=as_json)

    if cmd == "roundtable":
        from .roundtable import handle_roundtable_command

        return handle_roundtable_command(args, store=store, as_json=as_json)

    return 2


def _deploy_runtime_error_payload(
    exc: Any, dest_dir: Path
) -> dict[str, Any]:
    prune_warnings = list(getattr(exc, "prune_warnings", ()) or ())
    if exc.rolled_back:
        payload: dict[str, Any] = {
            "ok": False,
            "error": "deploy_failed",
            "message": str(exc),
            "dry_run": False,
            "apply": True,
            "files_written": 0,
            "rolled_back": True,
            "dest_dir": str(dest_dir),
        }
        if prune_warnings:
            payload["prune_warnings"] = prune_warnings
        return payload
    payload = {
        "ok": False,
        "error": "deploy_partial_rollback",
        "message": str(exc),
        "dry_run": False,
        "apply": True,
        "files_written": None,
        "files_replaced": exc.files_replaced,
        "residual_count": len(exc.residual_files),
        "rolled_back": False,
        "rollback_errors": exc.rollback_errors,
        "residual_files": exc.residual_files,
        "recovery_guidance": (
            f"Close any processes holding files under {dest_dir} and re-run "
            f"'deploy-runtime --apply --dest {dest_dir}', or inspect/restore "
            "the listed residual files manually."
        ),
        "dest_dir": str(dest_dir),
    }
    if prune_warnings:
        payload["prune_warnings"] = prune_warnings
    return payload
