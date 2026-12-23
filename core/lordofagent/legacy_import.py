"""Explicit read-only importer for pre-0.8 local installation settings."""

from __future__ import annotations

import ast
import copy
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shutil
from typing import Any

from .config import (
    CONFIG_SCHEMA_VERSION,
    POLICY_FILENAME,
    PROFILE_FILENAME,
    ROSTER_FILENAME,
    VALID_TERMINAL_HOSTS,
    default_profile,
    default_roster,
    resolve_config_dir_with_source,
    validate_config,
    validate_config_bundle,
)
from .platform import get_platform
from .state import atomic_write_json

_LEGACY_RUNTIME_FILES = (PROFILE_FILENAME, ROSTER_FILENAME, POLICY_FILENAME)


def _strip_jsonc(raw: str) -> str:
    """Remove // and /* */ comments and trailing commas outside string literals."""
    out: list[str] = []
    n = len(raw)
    i = 0
    in_str = False
    escaped = False
    while i < n:
        ch = raw[i]
        if in_str:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_str = False
            i += 1
            continue
        if ch == '"':
            in_str = True
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < n:
            nxt = raw[i + 1]
            if nxt == "/":
                i += 2
                while i < n and raw[i] not in ("\r", "\n"):
                    i += 1
                continue
            if nxt == "*":
                i += 2
                while i + 1 < n and not (raw[i] == "*" and raw[i + 1] == "/"):
                    i += 1
                i += 2
                continue
        out.append(ch)
        i += 1

    # Remove trailing commas before } or ] outside strings
    text = "".join(out)
    cleaned: list[str] = []
    m = len(text)
    j = 0
    in_str = False
    escaped = False
    while j < m:
        ch = text[j]
        if in_str:
            cleaned.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_str = False
            j += 1
            continue
        if ch == '"':
            in_str = True
            cleaned.append(ch)
            j += 1
            continue
        if ch == ",":
            k = j + 1
            while k < m and text[k] in (" ", "\t", "\r", "\n"):
                k += 1
            if k < m and text[k] in ("}", "]"):
                j += 1
                continue
        cleaned.append(ch)
        j += 1
    return "".join(cleaned)


def _known_folders_safe() -> tuple[Path, Path, Path]:
    try:
        plat = get_platform()
        return (
            plat.known_local_app_data(),
            plat.known_roaming_app_data(),
            plat.known_user_profile(),
        )
    except (NotImplementedError, OSError):
        prof = Path.home()
        lad = Path(os.environ.get("LOCALAPPDATA", "").strip() or (prof / "AppData" / "Local"))
        roam = Path(os.environ.get("APPDATA", "").strip() or (prof / "AppData" / "Roaming"))
        return lad, roam, prof


def _find_legacy_roster_version_dir(base: Path) -> tuple[Path, str] | None:
    """Return newest retained version under <base>/versions whose roster.py defines _ROSTER_ENTRIES."""
    versions_dir = base / "versions"
    if not versions_dir.is_dir():
        return None
    candidates: list[tuple[tuple[int, str, str], Path]] = []
    try:
        entries = list(versions_dir.iterdir())
    except OSError:
        return None
    for vdir in entries:
        if not vdir.is_dir() or vdir.name.startswith("."):
            continue
        roster_py = vdir / "core" / "lordofagent" / "roster.py"
        if not roster_py.is_file():
            continue
        seq = -1
        dep_at = ""
        man_path = vdir / "manifest.json"
        if man_path.is_file():
            try:
                man = json.loads(man_path.read_text(encoding="utf-8-sig"))
                if isinstance(man, dict):
                    if type(man.get("deploy_seq")) is int:
                        seq = int(man["deploy_seq"])
                    if isinstance(man.get("deployed_at"), str):
                        dep_at = man["deployed_at"]
            except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                pass
        candidates.append(((seq, dep_at, vdir.name), vdir))

    candidates.sort(key=lambda item: item[0], reverse=True)
    for _, vdir in candidates:
        try:
            if _parse_legacy_roster_py(vdir / "core" / "lordofagent" / "roster.py"):
                return vdir, vdir.name
        except (OSError, UnicodeDecodeError, SyntaxError, ValueError):
            continue
    return None


def _resolve_active_legacy_runtime_dir(
    explicit: str | Path | None, local_app_data: Path
) -> tuple[Path, dict[str, Any]]:
    if explicit is not None and str(explicit).strip():
        base = Path(str(explicit).strip()).expanduser().resolve()
    else:
        base = local_app_data / "LordOfAgent" / "runtime"

    meta: dict[str, Any] = {"base_dir": str(base), "active_dir": str(base), "current_json": None}
    cur_json = base / "current.json"
    resolved_dir = base
    if (base / "core" / "lordofagent" / "roster.py").is_file():
        resolved_dir = base
    elif cur_json.is_file():
        try:
            cur_obj = json.loads(cur_json.read_text(encoding="utf-8-sig"))
            vid = cur_obj.get("version_id") if isinstance(cur_obj, dict) else None
            if isinstance(vid, str) and vid.strip():
                meta["current_json"] = str(cur_json)
                vdir = base / "versions" / vid.strip()
                if vdir.is_dir():
                    meta["active_dir"] = str(vdir)
                    resolved_dir = vdir
        except (OSError, json.JSONDecodeError):
            pass

    has_legacy_roster = False
    try:
        has_legacy_roster = bool(_parse_legacy_roster_py(resolved_dir / "core" / "lordofagent" / "roster.py"))
    except (OSError, UnicodeDecodeError, SyntaxError, ValueError):
        has_legacy_roster = False

    if not has_legacy_roster:
        fb = _find_legacy_roster_version_dir(base)
        if fb is not None:
            fb_dir, fb_vid = fb
            meta["active_dir"] = str(fb_dir)
            meta["fallback_version"] = fb_vid
            return fb_dir, meta

    return resolved_dir, meta


def _ast_const_str(node: ast.AST | None) -> str | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    return None


def _parse_legacy_roster_py(roster_py: Path) -> list[dict[str, Any]] | None:
    if not roster_py.is_file():
        return None
    tree = ast.parse(roster_py.read_text(encoding="utf-8-sig"), filename=str(roster_py))
    entries_node: ast.AST | None = None
    for stmt in tree.body:
        if isinstance(stmt, ast.Assign):
            if any(isinstance(t, ast.Name) and t.id == "_ROSTER_ENTRIES" for t in stmt.targets):
                entries_node = stmt.value
                break
        elif isinstance(stmt, ast.AnnAssign):
            if isinstance(stmt.target, ast.Name) and stmt.target.id == "_ROSTER_ENTRIES":
                entries_node = stmt.value
                break
    if not isinstance(entries_node, (ast.Tuple, ast.List)):
        return None

    parsed: list[dict[str, Any]] = []
    for elt in entries_node.elts:
        if not isinstance(elt, ast.Call):
            continue
        kw_map: dict[str, Any] = {}
        for kw in elt.keywords:
            if kw.arg:
                kw_map[kw.arg] = ast.literal_eval(kw.value)
        if "canonical" not in kw_map:
            continue
        parsed.append(kw_map)
    return parsed or None


def _parse_legacy_delegate_py(delegate_py: Path) -> dict[str, Any]:
    info: dict[str, Any] = {"exists": delegate_py.is_file(), "agy_isolated_home": None, "task_dir_mode": None}
    if not delegate_py.is_file():
        return info
    raw = delegate_py.read_text(encoding="utf-8-sig")
    tree = ast.parse(raw, filename=str(delegate_py))
    for stmt in tree.body:
        val_node: ast.AST | None = None
        is_iso = False
        if isinstance(stmt, ast.Assign):
            if any(isinstance(t, ast.Name) and t.id == "_DEFAULT_AGY_ISOLATED_HOME" for t in stmt.targets):
                is_iso = True
                val_node = stmt.value
        elif isinstance(stmt, ast.AnnAssign):
            if isinstance(stmt.target, ast.Name) and stmt.target.id == "_DEFAULT_AGY_ISOLATED_HOME":
                is_iso = True
                val_node = stmt.value
        if is_iso:
            s = _ast_const_str(val_node)
            if s is not None and s.strip():
                info["agy_isolated_home"] = s.strip()

    for node in ast.walk(tree):
        if (
            isinstance(node, ast.BinOp)
            and isinstance(node.op, ast.Div)
            and _ast_const_str(node.right) == "loa_tasks"
            and isinstance(node.left, ast.BinOp)
            and isinstance(node.left.op, ast.Div)
            and _ast_const_str(node.left.right) == "tmp"
        ):
            info["task_dir_mode"] = "cwd_tmp"
            break
    return info


def _extract_ps_function_body(text: str, func_name: str) -> str:
    pattern = re.compile(rf"function\s+{re.escape(func_name)}\s*\{{", re.IGNORECASE)
    m = pattern.search(text)
    if not m:
        return ""
    start = m.end()
    depth = 1
    i = start
    n = len(text)
    in_sq = False
    in_dq = False
    while i < n and depth > 0:
        ch = text[i]
        if in_sq:
            if ch == "'":
                if i + 1 < n and text[i + 1] == "'":
                    i += 2
                    continue
                in_sq = False
        elif in_dq:
            if ch == "`" and i + 1 < n:
                i += 2
                continue
            if ch == '"':
                in_dq = False
        else:
            if ch == "'":
                in_sq = True
            elif ch == '"':
                in_dq = True
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    return text[start:i]
        i += 1
    return text[start:]


def _unescape_regex_digits(pattern_text: str) -> str:
    return re.sub(r"\\([.\-])", r"\1", pattern_text)


def _parse_codex_runtime_js(path: Path) -> dict[str, Any]:
    out: dict[str, Any] = {"exists": path.is_file(), "module_path": None}
    if not path.is_file():
        return out
    text = path.read_text(encoding="utf-8-sig", errors="replace")
    m = re.search(r"""require\s*\(\s*(['"])([^'"]+)\1\s*\)""", text)
    if m:
        raw_mod = m.group(2).strip()
        if raw_mod.startswith("."):
            out["module_path"] = str((path.parent / raw_mod).resolve())
        else:
            out["module_path"] = os.path.normpath(raw_mod)
    return out


def _parse_invoke_codex_js(path: Path) -> dict[str, Any]:
    out: dict[str, Any] = {"exists": path.is_file(), "uses_proxy_check": False, "forbidden_patterns": []}
    if not path.is_file():
        return out
    text = path.read_text(encoding="utf-8-sig", errors="replace")
    if re.search(r"\bensureProxyAvailable\s*\(", text):
        out["uses_proxy_check"] = True
    for m in re.finditer(r"verifiedModel\s*&&\s*/([^/]+)/[a-zA-Z]*\.test", text):
        pat = _unescape_regex_digits(m.group(1).strip())
        if pat and pat not in out["forbidden_patterns"]:
            out["forbidden_patterns"].append(pat)
    return out


def _parse_invoke_codex_ps1(path: Path) -> dict[str, Any]:
    out: dict[str, Any] = {
        "exists": path.is_file(),
        "python": None,
        "exclude_versions": [],
        "family_fallbacks": {},
        "forbidden_patterns": [],
        "default_sandbox": None,
        "reviewer_sandbox": None,
        "approval": None,
    }
    if not path.is_file():
        return out
    text = path.read_text(encoding="utf-8-sig", errors="replace")

    py_fn = _extract_ps_function_body(text, "Resolve-HubPython")
    if py_fn:
        m_py = re.search(r"""\$fallback\s*=\s*(['"])([^'"]+)\1""", py_fn)
        if m_py:
            out["python"] = m_py.group(2).strip()

    fam_fn = _extract_ps_function_body(text, "Resolve-LatestCodexFamilyModel")
    if fam_fn:
        for m_ex in re.finditer(
            r"\$maj\s*-eq\s*(\d+)\s*-and\s*\$min\s*-eq\s*(\d+)", fam_fn
        ):
            ver = f"{m_ex.group(1)}.{m_ex.group(2)}"
            if ver not in out["exclude_versions"]:
                out["exclude_versions"].append(ver)
        for m_fb in re.finditer(
            r"""if\s*\(\s*\$fam\s*-eq\s*(['"])([^'"]+)\1\s*\)\s*\{\s*return\s*(['"])([^'"]+)\3\s*\}""",
            fam_fn,
        ):
            fam_name = m_fb.group(2).strip().lower()
            fallback_slug = m_fb.group(4).strip()
            out["family_fallbacks"][fam_name] = fallback_slug

    for m_forb in re.finditer(
        r"""if\s*\(\s*\$effectiveModel\s*-match\s*(['"])(?:\(\?i\))?([^'"]+)\1\s*\)\s*\{\s*throw\b""",
        text,
    ):
        raw_pat = m_forb.group(2).strip()
        if raw_pat.startswith("^openai"):
            continue
        clean_pat = _unescape_regex_digits(raw_pat)
        if clean_pat and clean_pat not in out["forbidden_patterns"]:
            out["forbidden_patterns"].append(clean_pat)

    m_sb = re.search(r"""\[string\]\s*\$Sandbox\s*=\s*(['"])([^'"]+)\1""", text)
    if m_sb:
        sb_val = m_sb.group(2).strip()
        out["default_sandbox"] = "danger-full-access" if sb_val == "yolo" else sb_val

    m_rev_sb = re.search(
        r"""\$Sandbox\s*-eq\s*(['"])(read-only)\1\s*\)\s*\{\s*(['"])reviewer\3""",
        text,
    )
    if m_rev_sb:
        out["reviewer_sandbox"] = m_rev_sb.group(2)

    m_app = re.search(r'''approval_policy="([^"]+)"''', text)
    if m_app:
        out["approval"] = m_app.group(1).strip()

    return out


def _parse_invoke_agy_ps1(path: Path) -> dict[str, Any]:
    out: dict[str, Any] = {
        "exists": path.is_file(),
        "python": None,
        "agy": None,
        "agy_isolated_home": None,
        "default_model": None,
        "sync_junctions": [],
        "sync_login_files": False,
        "prune_top_level_files": False,
        "commander_directive": None,
        "hard_rule_preamble": None,
        "reviewer_mode": None,
        "skip_permissions": False,
    }
    if not path.is_file():
        return out
    text = path.read_text(encoding="utf-8-sig", errors="replace")

    py_fn = _extract_ps_function_body(text, "Resolve-HubPython")
    if py_fn:
        m_py = re.search(r"""\$fallback\s*=\s*(['"])([^'"]+)\1""", py_fn)
        if m_py:
            out["python"] = m_py.group(2).strip()

    m_agy = re.search(r"""\$preferredAgy\s*=\s*(['"])([^'"]+)\1""", text)
    if m_agy:
        out["agy"] = m_agy.group(2).strip()

    m_home = re.search(r"""\[string\]\s*\$AgyHome\s*=\s*(['"])([^'"]+)\1""", text)
    if m_home:
        out["agy_isolated_home"] = m_home.group(2).strip()

    m_model = re.search(r"""\[string\]\s*\$Model\s*=\s*(['"])([^'"]+)\1""", text)
    if m_model:
        out["default_model"] = m_model.group(2).strip()

    m_junc = re.search(
        r"foreach\s*\(\s*\$rel\s+in\s*@\(([^)]+)\)\s*\)", text
    )
    if m_junc:
        raw_items = re.findall(r"""(['"])([^'"]+)\1""", m_junc.group(1))
        out["sync_junctions"] = [item.replace("\\", "/") for _, item in raw_items if item.strip()]

    if re.search(r"\$realGemini\b.*Copy-Item", text, re.DOTALL):
        out["sync_login_files"] = True
    if re.search(r"\$realNames\s*-notcontains\s*\$f\.Name.*?Remove-Item", text, re.DOTALL):
        out["prune_top_level_files"] = True

    m_cmd_dir = re.search(
        r"if\s*\(\s*\$Role\s*-eq\s*['\"]commander['\"]\s*\)\s*\{[^}]*?\$directive\s*=\s*\"([^\"]+)\"",
        text,
        re.DOTALL,
    )
    if m_cmd_dir:
        out["commander_directive"] = m_cmd_dir.group(1).strip()

    m_hard = re.search(r'\$promptText\s*=\s*"([^"]*?)\s*\$promptText"', text)
    if m_hard:
        out["hard_rule_preamble"] = m_hard.group(1).strip()

    if re.search(
        r"if\s*\(\s*\$effectiveReadOnly\s*\)\s*\{[^}]*'--mode'[^}]*'plan'",
        text,
        re.DOTALL,
    ):
        out["reviewer_mode"] = "plan"

    if "--dangerously-skip-permissions" in text:
        out["skip_permissions"] = True

    return out


def _parse_vscode_settings(path: Path) -> dict[str, Any]:
    out: dict[str, Any] = {
        "exists": path.is_file(),
        "prelude": None,
        "python_path": None,
        "terminal_host": None,
    }
    if not path.is_file():
        return out
    raw = path.read_text(encoding="utf-8-sig", errors="replace")
    try:
        parsed = json.loads(_strip_jsonc(raw))
    except json.JSONDecodeError:
        return out
    if not isinstance(parsed, dict):
        return out

    prelude = parsed.get("lordOfAgent.terminalPrelude")
    if isinstance(prelude, str):
        out["prelude"] = prelude
    py_path = parsed.get("lordOfAgent.pythonPath")
    if isinstance(py_path, str) and py_path.strip():
        out["python_path"] = py_path.strip()
    host = parsed.get("lordOfAgent.terminalHost")
    if isinstance(host, str) and host in VALID_TERMINAL_HOSTS:
        out["terminal_host"] = host
    return out


def _build_legacy_roster(
    raw_entries: list[dict[str, Any]] | None,
    *,
    codex_ps1: dict[str, Any],
    default_agy_model: str | None,
) -> dict[str, Any]:
    if not raw_entries:
        return default_roster()

    targets: dict[str, dict[str, Any]] = {}
    family_fallbacks: dict[str, str] = codex_ps1.get("family_fallbacks") or {}
    exclude_versions: list[str] = list(codex_ps1.get("exclude_versions") or [])

    for item in raw_entries:
        canonical = str(item["canonical"]).strip()
        raw_kind = str(item.get("kind") or "launch").strip()
        kind = "note_only" if raw_kind == "copy_for_user" else raw_kind
        raw_cli = str(item.get("cli") or "").strip()
        legacy_cli: str | None = None
        if raw_cli.startswith("claude") and raw_cli != "claude":
            legacy_cli = raw_cli
            cli = "claude"
        else:
            cli = raw_cli

        model = item.get("model")
        default_effort = item.get("default_effort")
        allowed_efforts = list(item.get("allowed_efforts") or [])

        entry: dict[str, Any] = {
            "cli": cli,
            "aliases": list(item.get("aliases") or [canonical]),
            "kind": kind,
            "model": model,
            "effort": default_effort,
            "allowedEfforts": allowed_efforts,
            "neverLaunch": bool(item.get("never_launch", False)),
            "label": str(item.get("label") or canonical),
            "description": str(item.get("description") or ""),
        }
        if legacy_cli is not None:
            entry["legacyCli"] = legacy_cli

        if (
            cli == "agy"
            and isinstance(model, str)
            and isinstance(default_effort, str)
            and default_effort
            and model.endswith(f"-{default_effort}")
            and allowed_efforts
        ):
            prefix = model[: -(len(default_effort) + 1)]
            entry["modelsByEffort"] = {
                eff: f"{prefix}-{eff}" for eff in allowed_efforts
            }

        if cli == "codex":
            fam_key = (
                str(model).strip().lower()
                if isinstance(model, str) and str(model).strip().lower() in family_fallbacks
                else canonical.lower()
            )
            if fam_key in family_fallbacks:
                entry["modelResolver"] = {
                    "type": "latestCachedFamily",
                    "family": fam_key,
                    "excludeVersions": list(exclude_versions),
                    "fallback": family_fallbacks[fam_key],
                }

        targets[canonical] = entry

    launch_names = [
        name for name, t in targets.items() if t.get("kind") == "launch"
    ]
    fallback_launch = launch_names[0] if launch_names else next(iter(targets))

    def _find_by_desc(*needles: str) -> str | None:
        for needle in needles:
            low_n = needle.lower()
            for name, t in targets.items():
                if t.get("kind") != "launch":
                    continue
                if low_n in str(t.get("description") or "").lower():
                    return name
        return None

    worker_default = None
    if default_agy_model:
        for name, t in targets.items():
            if t.get("kind") == "launch" and t.get("model") == default_agy_model:
                worker_default = name
                break
    if worker_default is None:
        worker_default = _find_by_desc("direct worker") or fallback_launch

    commander_default = _find_by_desc("default commander", "commander") or worker_default
    subordinate_default = _find_by_desc("subordinate") or worker_default
    reviewer_default = _find_by_desc("reviewer")
    codex_launch = [n for n in launch_names if targets[n].get("cli") == "codex"]
    agy_launch = [n for n in launch_names if targets[n].get("cli") == "agy"]
    claude_targets = [
        name for name, t in targets.items() if t.get("cli") == "claude"
    ]
    if reviewer_default is None:
        reviewer_default = codex_launch[0] if codex_launch else worker_default

    agy_worker = (
        worker_default
        if targets.get(worker_default, {}).get("cli") == "agy"
        else (agy_launch[0] if agy_launch else worker_default)
    )
    agy_commander = (
        commander_default
        if targets.get(commander_default, {}).get("cli") == "agy"
        else agy_worker
    )
    agy_subordinate = (
        subordinate_default
        if targets.get(subordinate_default, {}).get("cli") == "agy"
        else agy_worker
    )
    codex_primary = (
        reviewer_default
        if targets.get(reviewer_default, {}).get("cli") == "codex"
        else (codex_launch[0] if codex_launch else reviewer_default)
    )
    claude_default = claude_targets[0] if claude_targets else "note_only"

    return {
        "schemaVersion": CONFIG_SCHEMA_VERSION,
        "targets": targets,
        "defaults": {
            "agy": {
                "commander": agy_commander,
                "worker": agy_worker,
                "subordinate": agy_subordinate,
                "reviewer": agy_worker,
            },
            "codex": {
                "commander": codex_primary,
                "worker": codex_primary,
                "subordinate": codex_primary,
                "reviewer": codex_primary,
            },
            "claude": {
                "commander": claude_default,
                "worker": claude_default,
                "subordinate": claude_default,
                "reviewer": claude_default,
            },
        },
    }


def _build_owner_policy() -> dict[str, Any]:
    return {
        "schemaVersion": CONFIG_SCHEMA_VERSION,
        "default": "deny",
        "rules": [
            {
                "caller": ["human"],
                "target": ["codex", "agy"],
                "actions": {
                    "launch_new": "allow",
                    "resume": "allow",
                    "stage_into_interactive": "allow",
                    "read": "allow",
                },
            },
            {
                "caller": ["human"],
                "target": ["claude"],
                "actions": {
                    "launch_new": "note_only",
                    "resume": "note_only",
                    "stage_into_interactive": "allow",
                    "read": "allow",
                },
            },
            {
                "caller": ["claude", "codex", "agy"],
                "target": ["codex", "agy"],
                "actions": {
                    "launch_new": "allow",
                    "resume": "allow",
                    "stage_into_interactive": "allow",
                    "read": "allow",
                },
                "constraints": {
                    "resumeScope": "any",
                    "autoHandover": True,
                },
            },
            {
                "caller": ["claude", "codex", "agy"],
                "target": ["claude"],
                "actions": {
                    "launch_new": "note_only",
                    "resume": "note_only",
                    "stage_into_interactive": "note_only",
                    "read": "allow",
                },
            },
        ],
    }


def import_legacy_config(
    *,
    config_dir: str | Path | None = None,
    apply: bool = False,
    legacy_runtime_dir: str | Path | None = None,
    legacy_scripts_dir: str | Path | None = None,
    vscode_settings_path: str | Path | None = None,
    claude_home: str | Path | None = None,
) -> dict[str, Any]:
    """Inspect pre-0.8 local artifacts read-only and emit/apply v8 profile, roster, and policy."""
    cfg_dir, cfg_source = resolve_config_dir_with_source(config_dir)
    known_lad, known_roaming, known_prof = _known_folders_safe()

    # 1. Legacy runtime (roster.py + delegate.py)
    rt_active_dir, rt_meta = _resolve_active_legacy_runtime_dir(
        legacy_runtime_dir, known_lad
    )
    roster_py_path = rt_active_dir / "core" / "lordofagent" / "roster.py"
    delegate_py_path = rt_active_dir / "core" / "lordofagent" / "delegate.py"
    parsed_roster_entries = _parse_legacy_roster_py(roster_py_path)
    parsed_delegate = _parse_legacy_delegate_py(delegate_py_path)

    # 2. Legacy scripts
    scripts_dir = (
        Path(str(legacy_scripts_dir).strip()).expanduser().resolve()
        if legacy_scripts_dir is not None and str(legacy_scripts_dir).strip()
        else known_prof / ".agents" / "skills" / "delegate-to-others" / "scripts"
    )
    codex_rt_js = _parse_codex_runtime_js(scripts_dir / "codex_runtime.js")
    invoke_codex_js = _parse_invoke_codex_js(scripts_dir / "invoke_codex.js")
    invoke_codex_ps1 = _parse_invoke_codex_ps1(scripts_dir / "invoke_codex.ps1")
    invoke_agy_ps1 = _parse_invoke_agy_ps1(scripts_dir / "invoke_agy.ps1")

    # 3. VS Code settings
    vs_path = (
        Path(str(vscode_settings_path).strip()).expanduser().resolve()
        if vscode_settings_path is not None and str(vscode_settings_path).strip()
        else known_roaming / "Code" / "User" / "settings.json"
    )
    vs_info = _parse_vscode_settings(vs_path)

    # 4. Assemble profile
    profile = default_profile()

    py_path = (
        vs_info["python_path"]
        or invoke_codex_ps1["python"]
        or invoke_agy_ps1["python"]
    )
    profile["paths"]["python"] = py_path
    profile["paths"]["agy"] = invoke_agy_ps1["agy"]
    profile["paths"]["codexRuntimeModule"] = codex_rt_js["module_path"]

    iso_home = parsed_delegate["agy_isolated_home"] or invoke_agy_ps1["agy_isolated_home"]
    profile["paths"]["agyIsolatedHome"] = iso_home

    resolved_claude_home: str | None = None
    if claude_home is not None and str(claude_home).strip():
        resolved_claude_home = str(Path(str(claude_home).strip()).expanduser().resolve())
    else:
        env_ch = os.environ.get("CLAUDE_HOME", "").strip()
        if env_ch:
            resolved_claude_home = str(Path(env_ch).expanduser().resolve())
        elif py_path:
            cand_ch = Path(py_path).parent / ".claude-native-home"
            if cand_ch.is_dir():
                resolved_claude_home = str(cand_ch)
    profile["paths"]["claudeHome"] = resolved_claude_home

    profile["agyIsolation"] = {
        "enabled": bool(iso_home),
        "syncJunctions": list(invoke_agy_ps1["sync_junctions"]),
        "syncLoginFiles": bool(invoke_agy_ps1["sync_login_files"]),
        "pruneTopLevelFiles": bool(invoke_agy_ps1["prune_top_level_files"]),
    }

    forbidden_pats: list[str] = []
    for pat in (
        *invoke_codex_ps1["forbidden_patterns"],
        *invoke_codex_js["forbidden_patterns"],
        *invoke_codex_ps1["exclude_versions"],
    ):
        if pat and pat not in forbidden_pats:
            forbidden_pats.append(pat)

    profile["codex"] = {
        "useProxyCheck": bool(
            codex_rt_js["module_path"] and invoke_codex_js["uses_proxy_check"]
        ),
        "forbiddenModelPatterns": forbidden_pats,
    }

    if vs_info["prelude"] is not None:
        profile["terminal"]["prelude"] = vs_info["prelude"]
    if vs_info["terminal_host"] is not None:
        profile["terminal"]["host"] = vs_info["terminal_host"]

    profile["taskDirMode"] = parsed_delegate["task_dir_mode"] or "cwd_tmp"
    profile["handover"]["autoYieldIdleTerminal"] = True
    profile["capture"]["scope"] = "all"

    cx_default_sb = invoke_codex_ps1["default_sandbox"] or "danger-full-access"
    cx_rev_sb = invoke_codex_ps1["reviewer_sandbox"] or "read-only"
    cx_app = invoke_codex_ps1["approval"] or "never"
    profile["execution"]["codex"] = {
        "reviewer": {"sandbox": cx_rev_sb, "approval": cx_app},
        "worker": {"sandbox": cx_default_sb, "approval": cx_app},
        "commander": {"sandbox": cx_default_sb, "approval": cx_app},
    }

    agy_rev_mode = invoke_agy_ps1["reviewer_mode"] or "plan"
    agy_skip = bool(invoke_agy_ps1["skip_permissions"])
    profile["execution"]["agy"] = {
        "reviewer": {
            "mode": agy_rev_mode,
            "skipPermissions": False,
            "modeLabel": "CLI planning mode (no OS sandbox)",
        },
        "worker": {"mode": "normal", "skipPermissions": agy_skip},
        "commander": {"mode": "normal", "skipPermissions": agy_skip},
        "commanderDirective": invoke_agy_ps1["commander_directive"],
        "hardRulePreamble": invoke_agy_ps1["hard_rule_preamble"],
    }

    # 5. Assemble roster and policy
    roster: dict[str, Any] | None = None
    if parsed_roster_entries is None and legacy_runtime_dir is None:
        # After 3+ v0.8.x deploys rotate pre-0.8 versions out of runtime/versions/,
        # preserve an existing valid live config/roster.json rather than reverting
        # to the generic 3-target default roster.
        live_roster_path = known_lad / "LordOfAgent" / "config" / ROSTER_FILENAME
        if live_roster_path.is_file():
            try:
                cand_roster = json.loads(live_roster_path.read_text(encoding="utf-8-sig"))
                if (
                    isinstance(cand_roster, dict)
                    and isinstance(cand_roster.get("targets"), dict)
                    and cand_roster["targets"]
                    and isinstance(cand_roster.get("defaults"), dict)
                ):
                    from .roster import _entry_from_config, _normalize_cli_role_defaults

                    cand_entries = []
                    cand_by_alias = {}
                    for cname, craw in cand_roster["targets"].items():
                        if isinstance(craw, dict):
                            ce = _entry_from_config(str(cname), craw)
                            cand_entries.append(ce)
                            cand_by_alias[ce.canonical.lower()] = ce
                            for ca in ce.aliases:
                                cand_by_alias[ca] = ce
                    cand_roster = copy.deepcopy(cand_roster)
                    cand_roster["defaults"] = _normalize_cli_role_defaults(
                        cand_entries, cand_by_alias, cand_roster["defaults"]
                    )
                    roster = cand_roster
            except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                roster = None
    if roster is None:
        roster = _build_legacy_roster(
            parsed_roster_entries,
            codex_ps1=invoke_codex_ps1,
            default_agy_model=invoke_agy_ps1["default_model"],
        )
    policy = _build_owner_policy()

    validation = validate_config_bundle(
        profile,
        roster,
        policy,
        config_dir=str(cfg_dir),
        config_dir_source=cfg_source,
    )

    sources_inspected = {
        "runtime_dir": rt_meta,
        "roster_py": {"path": str(roster_py_path), "exists": roster_py_path.is_file()},
        "delegate_py": {"path": str(delegate_py_path), "exists": parsed_delegate["exists"]},
        "scripts_dir": str(scripts_dir),
        "codex_runtime_js": {"path": str(scripts_dir / "codex_runtime.js"), "exists": codex_rt_js["exists"]},
        "invoke_codex_js": {"path": str(scripts_dir / "invoke_codex.js"), "exists": invoke_codex_js["exists"]},
        "invoke_codex_ps1": {"path": str(scripts_dir / "invoke_codex.ps1"), "exists": invoke_codex_ps1["exists"]},
        "invoke_agy_ps1": {"path": str(scripts_dir / "invoke_agy.ps1"), "exists": invoke_agy_ps1["exists"]},
        "vscode_settings": {"path": str(vs_path), "exists": vs_info["exists"]},
        "claude_home": resolved_claude_home,
    }

    if not apply:
        return {
            "ok": validation["ok"],
            "applied": False,
            "files_written": 0,
            "config_dir": str(cfg_dir),
            "config_dir_source": cfg_source,
            "backup_dir": None,
            "sources_inspected": sources_inspected,
            "profile": profile,
            "roster": roster,
            "policy": policy,
            "validation": validation,
        }

    if not validation["ok"]:
        return {
            "ok": False,
            "error": "validation_failed",
            "applied": False,
            "files_written": 0,
            "config_dir": str(cfg_dir),
            "config_dir_source": cfg_source,
            "backup_dir": None,
            "sources_inspected": sources_inspected,
            "profile": profile,
            "roster": roster,
            "policy": policy,
            "validation": validation,
        }

    backup_dir: Path | None = None
    existing = [cfg_dir / fname for fname in _LEGACY_RUNTIME_FILES if (cfg_dir / fname).is_file()]
    if existing:
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        backup_dir = cfg_dir.parent / "backups" / f"config-{stamp}"
        backup_dir.mkdir(parents=True, exist_ok=True)
        for src_file in existing:
            shutil.copy2(src_file, backup_dir / src_file.name)

    cfg_dir.mkdir(parents=True, exist_ok=True)
    atomic_write_json(cfg_dir / PROFILE_FILENAME, profile)
    atomic_write_json(cfg_dir / ROSTER_FILENAME, roster)
    atomic_write_json(cfg_dir / POLICY_FILENAME, policy)

    post_validation = validate_config(cfg_dir)
    return {
        "ok": post_validation["ok"],
        "applied": True,
        "files_written": 3,
        "config_dir": str(cfg_dir),
        "config_dir_source": cfg_source,
        "backup_dir": str(backup_dir) if backup_dir is not None else None,
        "sources_inspected": sources_inspected,
        "profile": profile,
        "roster": roster,
        "policy": policy,
        "validation": post_validation,
    }
