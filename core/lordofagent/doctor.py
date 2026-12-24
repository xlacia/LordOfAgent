"""Environment, runtime, executors, hooks, config, and policy diagnostics (`hub doctor`)."""

from __future__ import annotations

import copy
import hashlib
import json
import os
from pathlib import Path
import shutil
from typing import Any, Mapping

from .accounts import resolve_all_cli_accounts
from .config import (
    CONFIG_SCHEMA_VERSION,
    POLICY_FILENAME,
    PROFILE_FILENAME,
    ROSTER_FILENAME,
    _read_json_file,
    default_policy,
    default_profile,
    load_config_bundle,
    validate_config,
)
from .execution import (
    get_env_ci,
    is_claude_executable_path,
    probe_python_version,
    resolve_agy_executable,
    resolve_codex_launcher,
    resolve_node_executable,
    resolve_python_details,
    resolve_python_executable,
)
from .hooks_manage import doctor_hooks
from .platform import get_platform
from .schema import CORE_VERSION, SCHEMA_VERSION, SUPPORTED_CLIS
from .state import resolve_runtime_dir

EXECUTOR_FILENAMES: tuple[str, ...] = (
    "invoke_codex.ps1",
    "invoke_codex.js",
    "invoke_agy.ps1",
)
_FILE_ATTRIBUTE_REPARSE_POINT = 0x400


def _is_reparse_or_symlink(path: Path) -> bool:
    try:
        if path.is_symlink():
            return True
        st = os.lstat(str(path))
    except OSError:
        return False
    return bool(getattr(st, "st_file_attributes", 0) & _FILE_ATTRIBUTE_REPARSE_POINT)


def _read_json_dict_safe(path: Path) -> dict[str, Any] | None:
    if not path.is_file() or _is_reparse_or_symlink(path):
        return None
    try:
        obj = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None
    return obj if isinstance(obj, dict) else None


def _resolve_runtime_inspection_target(
    *,
    runtime_dir: str | Path | None,
    env: Mapping[str, str],
) -> tuple[str, str | None, Path, Path]:
    """Return (layout, active_version_id, runtime_root_dir, version_files_dir)."""
    this_file = Path(__file__).resolve()
    parents = this_file.parents

    if (
        len(parents) >= 5
        and parents[3].name == "versions"
        and parents[1].name == "core"
        and parents[0].name == "lordofagent"
    ):
        code_layout = "versioned"
        code_vid: str | None = parents[2].name
        code_ver_dir = parents[2]
        code_rt_root = parents[4]
    elif len(parents) >= 3 and (parents[2] / "manifest.json").is_file():
        code_layout = "bundled"
        code_ver_dir = parents[2]
        code_rt_root = parents[2]
        man_obj = _read_json_dict_safe(code_ver_dir / "manifest.json")
        raw_vid = (
            man_obj.get("version_id") or man_obj.get("core_version")
            if isinstance(man_obj, dict)
            else None
        )
        code_vid = str(raw_vid).strip() if isinstance(raw_vid, str) and raw_vid.strip() else CORE_VERSION
    else:
        code_layout = "checkout"
        code_ver_dir = parents[2]
        code_rt_root = parents[2]
        code_vid = None

    explicit_rt = (
        str(runtime_dir).strip()
        if runtime_dir is not None and str(runtime_dir).strip()
        else (get_env_ci(env, "LORDOFAGENT_RUNTIME_DIR") or "").strip()
    )
    if explicit_rt:
        eff_rt = resolve_runtime_dir(explicit_rt, lexical=True)
        ptr_obj = _read_json_dict_safe(eff_rt / "current.json")
        if isinstance(ptr_obj, dict):
            ptr_vid = ptr_obj.get("version_id")
            if isinstance(ptr_vid, str) and ptr_vid.strip():
                cand_vdir = eff_rt / "versions" / ptr_vid.strip()
                if cand_vdir.is_dir() and not _is_reparse_or_symlink(cand_vdir):
                    return "versioned", ptr_vid.strip(), eff_rt, cand_vdir
        if (eff_rt / "manifest.json").is_file() and (eff_rt / "executors").is_dir():
            man_obj = _read_json_dict_safe(eff_rt / "manifest.json")
            raw_vid = (
                man_obj.get("version_id") or man_obj.get("core_version")
                if isinstance(man_obj, dict)
                else None
            )
            vid = str(raw_vid).strip() if isinstance(raw_vid, str) and raw_vid.strip() else CORE_VERSION
            return "bundled", vid, eff_rt, eff_rt
        if code_layout == "versioned" and os.path.normcase(str(eff_rt)) == os.path.normcase(str(code_rt_root)):
            return code_layout, code_vid, code_rt_root, code_ver_dir
        return code_layout, code_vid, eff_rt, code_ver_dir

    return code_layout, code_vid, code_rt_root, code_ver_dir


def _inspect_executors(version_dir: Path) -> dict[str, Any]:
    exec_dir = version_dir / "executors"
    present: list[str] = []
    missing: list[str] = []
    hashes: dict[str, tuple[str, int]] = {}

    for name in EXECUTOR_FILENAMES:
        fpath = exec_dir / name
        if fpath.is_file() and not _is_reparse_or_symlink(fpath):
            try:
                raw = fpath.read_bytes()
            except OSError:
                missing.append(name)
                continue
            present.append(name)
            hashes[name] = (hashlib.sha256(raw).hexdigest(), len(raw))
        else:
            missing.append(name)

    manifest_path = version_dir / "manifest.json"
    manifest_verified: bool | None = None
    exec_version = CORE_VERSION

    if manifest_path.exists():
        manifest_obj = _read_json_dict_safe(manifest_path)
        if not isinstance(manifest_obj, dict):
            manifest_verified = False
        else:
            raw_ver = manifest_obj.get("core_version")
            if isinstance(raw_ver, str) and raw_ver.strip():
                exec_version = raw_ver.strip()
            files_map = manifest_obj.get("files")
            if not isinstance(files_map, dict):
                manifest_verified = False
            else:
                all_match = len(missing) == 0
                for name in EXECUTOR_FILENAMES:
                    rel = f"executors/{name}"
                    entry = files_map.get(rel)
                    if isinstance(entry, dict):
                        exp_sha = entry.get("sha256")
                        exp_sz = (
                            entry.get("size_bytes")
                            if "size_bytes" in entry
                            else entry.get("size")
                        )
                    elif isinstance(entry, str):
                        exp_sha = entry
                        exp_sz = None
                    else:
                        all_match = False
                        break
                    disk_info = hashes.get(name)
                    if disk_info is None or not isinstance(exp_sha, str) or disk_info[0] != exp_sha:
                        all_match = False
                        break
                    if exp_sz is not None and (type(exp_sz) is not int or disk_info[1] != exp_sz):
                        all_match = False
                        break
                manifest_verified = all_match

    ok = (len(missing) == 0) and (manifest_verified is not False)
    return {
        "version": exec_version,
        "ok": ok,
        "executors_dir": str(exec_dir),
        "present": present,
        "missing": missing,
        "manifest_verified": manifest_verified,
    }


def _read_schema_version_or_default(path: Path, filename: str, exists: bool) -> int | None:
    if not exists:
        return CONFIG_SCHEMA_VERSION
    _, parsed, err = _read_json_file(path, filename)
    if err is not None or not isinstance(parsed, dict):
        return None
    sv = parsed.get("schemaVersion")
    return sv if type(sv) is int else None


def _resolve_existing_exe(candidate: str | None, path_val: str | None) -> str | None:
    if not isinstance(candidate, str) or not candidate.strip():
        return None
    clean = candidate.strip()
    if os.path.isabs(clean) or "\\" in clean or "/" in clean:
        p = Path(clean).expanduser()
        return str(p) if p.is_file() else None
    found = shutil.which(clean, path=path_val)
    return found


def _inspect_dependencies(
    profile: Mapping[str, Any],
    env: Mapping[str, str],
) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    path_val = get_env_ci(env, "PATH")
    accounts = resolve_all_cli_accounts(profile=profile, env=env, for_delegation=False)

    # Python (verify exists + runs + >= 3.11; never silently replace explicit invalid config)
    py_details: dict[str, Any]
    try:
        py_details = resolve_python_details(profile, env=env)
    except Exception as exc:
        py_details = {
            "ok": False,
            "path": None,
            "configured_path": None,
            "source": "auto",
            "explicit": False,
            "version": None,
            "meets_minimum": False,
            "error": str(exc),
            "help_message": str(exc),
            "probe": {"exists": False, "ok": False, "error": str(exc)},
        }
    py_probe = py_details.get("probe") if isinstance(py_details.get("probe"), Mapping) else {}
    py_resolved = py_details.get("path")
    py_found = bool(py_probe.get("exists")) if isinstance(py_probe, Mapping) else bool(py_resolved)

    # Node (resolved via LORDOFAGENT_NODE_EXE -> profile.paths.node -> PATH)
    node_resolved: str | None = None
    try:
        cand_node = resolve_node_executable(profile, env=env)
        node_resolved = _resolve_existing_exe(cand_node, path_val)
    except Exception:
        node_resolved = None

    deps: dict[str, dict[str, Any]] = {
        "python": {
            "found": py_found,
            "path": py_resolved,
            "configured_path": py_details.get("configured_path"),
            "source": py_details.get("source"),
            "explicit": bool(py_details.get("explicit")),
            "version": py_details.get("version"),
            "compatible": bool(py_details.get("meets_minimum")),
            "min_version": "3.11",
            "error": py_details.get("error"),
            "help_message": py_details.get("help_message"),
        },
        "node": {
            "found": bool(node_resolved),
            "path": node_resolved,
        },
    }
    for cli_name in SUPPORTED_CLIS:
        acct = accounts[cli_name]
        exe_path = acct.get("executable") if acct.get("executable_found") else None
        if cli_name == "codex" and not exe_path and acct.get("runtime_module"):
            rt_mod = str(acct["runtime_module"])
            if Path(rt_mod).is_file():
                exe_path = rt_mod
        deps[cli_name] = {
            "found": bool(exe_path),
            "path": exe_path,
            "source": acct.get("executable_source"),
            "home": acct.get("home"),
            "home_source": acct.get("home_source"),
            "account_id": acct.get("account_id"),
            "account_label": acct.get("account_label"),
        }
    return deps, accounts


def _build_area_readiness(
    *,
    deps_report: Mapping[str, Mapping[str, Any]],
    hooks_report: Mapping[str, Any],
    executors_report: Mapping[str, Any],
    config_report: Mapping[str, Any],
    policy_report: Mapping[str, Any],
    profile: Mapping[str, Any],
    platform_name: str,
) -> dict[str, dict[str, Any]]:
    """Build per-area readiness summary: interactive, hooks, delegation, usage (R6)."""
    py_ok = bool(deps_report["python"]["found"] and deps_report["python"].get("compatible", True))
    node_ok = bool(deps_report["node"]["found"])
    installed_clis = [
        c for c in SUPPORTED_CLIS if bool((deps_report.get(c) or {}).get("found"))
    ]
    missing_clis = [c for c in SUPPORTED_CLIS if c not in installed_clis]

    # 1. Interactive terminals
    interactive_ready = bool(py_ok and len(installed_clis) > 0)
    interactive_reasons: list[str] = []
    if not py_ok:
        interactive_reasons.append("Python >= 3.11 required")
    if not installed_clis:
        interactive_reasons.append("No supported CLI (claude/codex/agy) detected")
    interactive_area = {
        "ready": interactive_ready,
        "status": "ready" if interactive_ready else "blocked",
        "installed_clis": installed_clis,
        "missing_clis": missing_clis,
        "reasons": interactive_reasons,
    }

    # 2. Hooks (evaluated across installed CLIs, folding Codex untrusted trust status into ready=False — F8 Finding 9)
    per_cli_hooks = hooks_report.get("per_cli") or {}
    codex_untrusted = (
        hooks_report.get("codex_trust_status") == "untrusted" and "codex" in installed_clis
    )
    installed_hooks_ok = bool(
        py_ok
        and len(installed_clis) > 0
        and all(bool((per_cli_hooks.get(c) or {}).get("healthy")) for c in installed_clis)
        and not codex_untrusted
    )
    hooks_reasons: list[str] = []
    if not py_ok:
        hooks_reasons.append("Python >= 3.11 required")
    for c in installed_clis:
        hc = per_cli_hooks.get(c) or {}
        if not hc.get("healthy"):
            hooks_reasons.append(f"{c} hooks: {hc.get('status') or 'missing'}")
    if codex_untrusted:
        hooks_reasons.append("Codex hooks untrusted (run /hooks inside Codex)")
    hooks_area = {
        "ready": installed_hooks_ok,
        "status": (
            "ready"
            if installed_hooks_ok
            else ("not_installed" if not hooks_report.get("manifest_exists") else "needs_attention")
        ),
        "installed_clis": installed_clis,
        "codex_trust_status": hooks_report.get("codex_trust_status"),
        "reasons": hooks_reasons,
    }

    # 3. Background delegation
    delegation_reasons: list[str] = []
    if platform_name == "darwin":
        delegation_ready = False
        delegation_status = "unsupported"
        delegation_reasons.append("Background delegation is unsupported on macOS (experimental)")
        delegation_targets: list[str] = []
    else:
        codex_delegable = bool(deps_report["codex"]["found"] and node_ok)
        agy_delegable = bool(deps_report["agy"]["found"])
        delegation_targets = []
        if codex_delegable:
            delegation_targets.append("codex")
        elif deps_report["codex"]["found"] and not node_ok:
            delegation_reasons.append("Node executable required for Codex delegation")
        if agy_delegable:
            delegation_targets.append("agy")
        if not py_ok:
            delegation_reasons.append("Python >= 3.11 required")
        if not executors_report.get("ok"):
            delegation_reasons.append("Runtime executors incomplete or unverified")
        if not config_report.get("valid") or not policy_report.get("valid"):
            delegation_reasons.append("Config or policy validation failed")
        if not delegation_targets:
            delegation_reasons.append("No delegation-capable CLI (codex+node or agy) ready")
        delegation_ready = bool(
            py_ok
            and executors_report.get("ok")
            and config_report.get("valid")
            and policy_report.get("valid")
            and len(delegation_targets) > 0
        )
        delegation_status = "ready" if delegation_ready else "blocked"
    delegation_area = {
        "ready": delegation_ready,
        "status": delegation_status,
        "available_targets": delegation_targets,
        "reasons": delegation_reasons,
    }

    # 4. Usage monitoring
    priv = profile.get("privacy") if isinstance(profile.get("privacy"), Mapping) else {}
    read_acct = bool(priv.get("readAccountUsageFiles", False))
    auto_agy = bool(priv.get("autoAgyUsageProbes", False))
    usage_reasons: list[str] = []
    if not py_ok:
        usage_reasons.append("Python >= 3.11 required")
    if not read_acct:
        usage_reasons.append("Account-wide usage file reading is off (opt-in in Settings)")
    if not auto_agy and deps_report["agy"]["found"]:
        usage_reasons.append("Automatic agy usage probes are off (opt-in in Settings)")
    usage_area = {
        "ready": py_ok,
        "status": "ready" if (py_ok and (read_acct or auto_agy)) else ("opt_in_off" if py_ok else "blocked"),
        "read_account_usage_files": read_acct,
        "auto_agy_usage_probes": auto_agy,
        "reasons": usage_reasons,
    }

    return {
        "interactive": interactive_area,
        "hooks": hooks_area,
        "delegation": delegation_area,
        "usage": usage_area,
    }


def mask_account_identity(value: str | None) -> str | None:
    """Mask an email or account ID while keeping distinct accounts distinguishable."""
    if not isinstance(value, str) or not value.strip():
        return value
    s = value.strip()
    if "@" in s and " " not in s:
        local, domain = s.split("@", 1)
        if local and domain and "@" not in domain:
            if len(local) <= 3:
                return f"{local[0]}***@{domain}"
            return f"{local[0]}***{local[-1]}@{domain}"
    if len(s) <= 4:
        return f"{s[0]}***"
    if len(s) <= 8:
        return f"{s[:2]}***{s[-1]}"
    return f"{s[:4]}***{s[-4:]}"


def _mask_doctor_accounts_and_deps(
    deps: Mapping[str, Mapping[str, Any]],
    accounts: Mapping[str, Mapping[str, Any]],
) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    """Return copies of doctor dependencies and accounts with account emails/IDs masked."""
    masked_deps = copy.deepcopy(dict(deps))
    masked_accts = copy.deepcopy(dict(accounts))
    for cli_name in SUPPORTED_CLIS:
        acct = masked_accts.get(cli_name)
        dep = masked_deps.get(cli_name)
        raw_id = (
            acct.get("account_id")
            if isinstance(acct, dict)
            else (dep.get("account_id") if isinstance(dep, dict) else None)
        )
        if not isinstance(raw_id, str) or not raw_id.strip():
            continue
        masked_id = mask_account_identity(raw_id)
        if isinstance(acct, dict):
            acct["account_id"] = masked_id
            if acct.get("account_key") == raw_id:
                acct["account_key"] = masked_id
            if acct.get("account_label") == raw_id:
                acct["account_label"] = masked_id
        if isinstance(dep, dict):
            dep["account_id"] = masked_id
            if dep.get("account_label") == raw_id:
                dep["account_label"] = masked_id
    return masked_deps, masked_accts


def format_doctor_report(report: Mapping[str, Any]) -> str:
    """Render concise human-readable diagnostic report."""
    ext = report.get("extension") or {}
    core = report.get("active_core") or {}
    exe = report.get("executors") or {}
    hooks = report.get("hooks") or {}
    cfg = report.get("config") or {}
    pol = report.get("policy") or {}
    deps = report.get("dependencies") or {}

    ext_ver = ext.get("version") or "not reported (CLI)"
    core_ver = core.get("version") or CORE_VERSION
    core_detail = f"layout={core.get('layout')}, schema={core.get('schema_version')}"
    if core.get("active_version_id"):
        core_detail = f"id={core.get('active_version_id')}, {core_detail}"

    exe_present = len(exe.get("present") or [])
    exe_total = exe_present + len(exe.get("missing") or [])
    man_ver = exe.get("manifest_verified")
    man_label = "verified" if man_ver is True else ("mismatch" if man_ver is False else "no-manifest")
    exe_line = f"{exe.get('version') or core_ver} ({'ok' if exe.get('ok') else 'error'}, {exe_present}/{exe_total}, {man_label})"

    per_cli = hooks.get("per_cli") or {}
    hook_parts: list[str] = []
    for cli_name in ("claude", "codex", "agy"):
        info = per_cli.get(cli_name)
        if not isinstance(info, Mapping):
            continue
        part = f"{cli_name} {info.get('installed', 0)}/{info.get('desired', 0)}"
        if info.get("status") == "installed_unadopted":
            part += f" ({info.get('status_label') or '已安装 · 未登记归属'})"
        elif info.get("modified"):
            part += f" (modified={info['modified']})"
        elif info.get("missing"):
            part += f" (missing={info['missing']})"
        if cli_name == "codex":
            part += f" (trust={hooks.get('codex_trust_status', 'unknown')})"
        hook_parts.append(part)
    hooks_line = (
        f"{hooks.get('version') or core_ver} ({'; '.join(hook_parts)})"
        if hook_parts
        else ("ok" if hooks.get("ok") else "unavailable")
    )

    prof_schema = cfg.get("profile_schema")
    prof_status = "valid" if cfg.get("valid") else "invalid"
    cfg_line = f"{prof_schema if prof_schema is not None else 'invalid'} ({prof_status})"

    pol_status = "valid" if pol.get("valid") else "invalid"
    pol_line = (
        f"{pol_status} (default={pol.get('default')}, cells={pol.get('matrix_cells', 0)})"
        if pol.get("valid")
        else f"{pol_status} (errors={len(pol.get('errors') or [])})"
    )

    dep_parts = []
    for name in ("python", "node", "codex", "agy", "claude"):
        d = deps.get(name) or {}
        if name == "python" and d.get("found"):
            ver = d.get("version") or "?"
            st_lbl = f"found ({ver})" if d.get("compatible", True) else f"incompatible ({ver} < 3.11)"
            dep_parts.append(f"{name}={st_lbl}")
        else:
            dep_parts.append(f"{name}={'found' if d.get('found') else 'missing'}")
    deps_line = ", ".join(dep_parts)

    readiness = report.get("readiness") or {}
    readiness_parts = [
        f"{area}={(readiness.get(area) or {}).get('status', 'unknown')}"
        for area in ("interactive", "hooks", "delegation", "usage")
        if area in readiness
    ]
    readiness_line = ", ".join(readiness_parts) if readiness_parts else "n/a"

    lines = [
        f"{'Extension':<20}{ext_ver}",
        f"{'Active core':<20}{core_ver} ({core_detail})",
        f"{'Executors':<20}{exe_line}",
        f"{'Hooks':<20}{hooks_line}",
        f"{'Profile schema':<20}{cfg_line}",
        f"{'Policy':<20}{pol_line}",
        f"{'Dependencies':<20}{deps_line}",
        f"{'Readiness':<20}{readiness_line}",
    ]
    accounts_map = report.get("accounts") or {}
    acct_parts: list[str] = []
    for cli_name in ("codex", "agy", "claude"):
        ainfo = accounts_map.get(cli_name) if isinstance(accounts_map, Mapping) else None
        dinfo = deps.get(cli_name) if isinstance(deps, Mapping) else None
        aid = (ainfo.get("account_id") if isinstance(ainfo, Mapping) else None) or (
            dinfo.get("account_id") if isinstance(dinfo, Mapping) else None
        )
        if isinstance(aid, str) and aid.strip():
            acct_parts.append(f"{cli_name}={aid.strip()}")
    if acct_parts:
        acct_suffix = " (masked; use --full to show)" if report.get("accounts_masked") else ""
        lines.append(f"{'Accounts':<20}{', '.join(acct_parts)}{acct_suffix}")
    warnings = report.get("warnings") or []
    if warnings:
        lines.append("")
        lines.append("Warnings:")
        for w in warnings:
            lines.append(f"  - {w}")
    return "\n".join(lines)


def run_doctor(
    *,
    extension_version: str | None = None,
    config_dir: str | Path | None = None,
    runtime_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    full: bool = False,
) -> dict[str, Any]:
    """Run read-only environment, runtime, executor, hook, config, and policy diagnostics."""
    em = os.environ if env is None else env
    clean_ext = (
        extension_version.strip()
        if isinstance(extension_version, str) and extension_version.strip()
        else None
    )

    layout, active_vid, rt_root_dir, version_files_dir = _resolve_runtime_inspection_target(
        runtime_dir=runtime_dir,
        env=em,
    )

    active_core = {
        "version": CORE_VERSION,
        "active_version_id": active_vid,
        "layout": layout,
        "runtime_dir": str(rt_root_dir),
        "schema_version": SCHEMA_VERSION,
    }

    executors_report = _inspect_executors(version_files_dir)

    cfg_val = validate_config(config_dir)
    cfg_dir_path = Path(cfg_val["config_dir"])
    files_meta = cfg_val.get("files") or {}

    profile_schema = _read_schema_version_or_default(
        cfg_dir_path / PROFILE_FILENAME,
        PROFILE_FILENAME,
        bool((files_meta.get(PROFILE_FILENAME) or {}).get("exists")),
    )
    roster_schema = _read_schema_version_or_default(
        cfg_dir_path / ROSTER_FILENAME,
        ROSTER_FILENAME,
        bool((files_meta.get(ROSTER_FILENAME) or {}).get("exists")),
    )
    policy_schema = _read_schema_version_or_default(
        cfg_dir_path / POLICY_FILENAME,
        POLICY_FILENAME,
        bool((files_meta.get(POLICY_FILENAME) or {}).get("exists")),
    )

    config_report = {
        "config_dir": cfg_val["config_dir"],
        "config_dir_source": cfg_val["config_dir_source"],
        "profile_schema": profile_schema,
        "roster_schema": roster_schema,
        "policy_schema": policy_schema,
        "valid": bool(cfg_val["ok"]),
        "errors": list(cfg_val.get("errors") or []),
        "warnings": list(cfg_val.get("warnings") or []),
    }

    pol_errors = [
        e for e in cfg_val.get("errors") or [] if e.get("file") == POLICY_FILENAME
    ]
    pol_valid = bool((files_meta.get(POLICY_FILENAME) or {}).get("valid", False))
    pol_default: str | None = None
    eff_profile = default_profile()

    if cfg_val["ok"]:
        try:
            bundle = load_config_bundle(config_dir)
            eff_profile = bundle["profile"]
            pol_default = str((bundle.get("policy") or {}).get("default") or "deny")
        except Exception:
            pol_default = None
    else:
        _, p_raw, p_err = _read_json_file(cfg_dir_path / PROFILE_FILENAME, PROFILE_FILENAME)
        if p_err is None and isinstance(p_raw, dict):
            eff_profile = {**eff_profile, **p_raw}
        _, pol_raw, pol_err = _read_json_file(cfg_dir_path / POLICY_FILENAME, POLICY_FILENAME)
        if not (cfg_dir_path / POLICY_FILENAME).exists():
            pol_default = str(default_policy().get("default") or "deny")
        elif pol_err is None and isinstance(pol_raw, dict) and pol_valid:
            pol_default = str(pol_raw.get("default") or "")

    policy_report = {
        "valid": pol_valid,
        "default": pol_default,
        "matrix_cells": int(cfg_val.get("policy_matrix_cells") or 0),
        "errors": pol_errors,
    }

    has_explicit_rt = bool(
        (runtime_dir is not None and str(runtime_dir).strip())
        or (get_env_ci(em, "LORDOFAGENT_RUNTIME_DIR") or "").strip()
    )
    hooks_runtime_dir = (
        rt_root_dir if (has_explicit_rt or layout == "versioned") else None
    )

    try:
        raw_hooks = doctor_hooks(
            config_dir=config_dir,
            runtime_dir=hooks_runtime_dir,
            env=em,
        )
        raw_targets = list(raw_hooks.get("targets") or [])
    except Exception as exc:
        raw_hooks = {
            "ok": False,
            "healthy": False,
            "status": "error",
            "unadopted_count": 0,
            "installed_unadopted_targets": [],
            "adoptable": False,
            "error": str(exc),
            "targets": [],
        }
        raw_targets = []

    per_cli: dict[str, dict[str, Any]] = {}
    codex_trust_status = "unknown"
    total_unadopted = 0
    unadopted_targets: list[str] = []
    for tgt in raw_targets:
        t_cli = str(tgt.get("cli") or "")
        if not t_cli:
            continue
        installed_cnt = len(tgt.get("matched_events") or [])
        missing_cnt = len(tgt.get("missing_events") or [])
        modified_cnt = len(tgt.get("modified_entries") or [])
        unadopted_cnt = int(tgt.get("unadopted_count") or 0)
        tgt_status = str(
            tgt.get("status") or ("installed" if tgt.get("healthy") else "missing")
        )
        tgt_label = str(tgt.get("status_label") or "")
        total_unadopted += unadopted_cnt
        if tgt_status == "installed_unadopted":
            unadopted_targets.append(t_cli)
        entry: dict[str, Any] = {
            "installed": installed_cnt,
            "missing": missing_cnt,
            "modified": modified_cnt,
            "unadopted": unadopted_cnt,
            "desired": int(tgt.get("desired_count") or 0),
            "third_party": int(tgt.get("third_party_count") or 0),
            "status": tgt_status,
            "status_label": tgt_label,
            "owned": bool(tgt.get("owned")),
            "adoptable": bool(tgt.get("adoptable")),
            "healthy": bool(tgt.get("healthy")),
            "resolved_path": tgt.get("resolved_path"),
        }
        if t_cli == "codex":
            codex_trust_status = str(tgt.get("trust_status") or "unknown")
            entry["trust_status"] = codex_trust_status
        per_cli[t_cli] = entry

    hooks_report = {
        "version": CORE_VERSION,
        "ok": bool(raw_hooks.get("healthy")),
        "healthy": bool(raw_hooks.get("healthy")),
        "status": str(
            raw_hooks.get("status")
            or ("installed" if raw_hooks.get("healthy") else "missing")
        ),
        "unadopted": int(
            raw_hooks.get("unadopted_count")
            if raw_hooks.get("unadopted_count") is not None
            else total_unadopted
        ),
        "installed_unadopted": int(
            raw_hooks.get("unadopted_count")
            if raw_hooks.get("unadopted_count") is not None
            else total_unadopted
        ),
        "unadopted_targets": list(
            raw_hooks.get("installed_unadopted_targets") or unadopted_targets
        ),
        "adoptable": bool(raw_hooks.get("adoptable")),
        "python_executable": raw_hooks.get("python_executable"),
        "python_exists": raw_hooks.get("python_exists"),
        "manifest_exists": raw_hooks.get("manifest_exists"),
        "codex_trust_status": codex_trust_status,
        "per_cli": per_cli,
        "targets": raw_targets,
    }
    if raw_hooks.get("error"):
        hooks_report["error"] = raw_hooks["error"]

    deps_report, accounts_report = _inspect_dependencies(eff_profile, em)
    try:
        plat_name = get_platform().platform_name
    except Exception:
        plat_name = os.name
    readiness_report = _build_area_readiness(
        deps_report=deps_report,
        hooks_report=hooks_report,
        executors_report=executors_report,
        config_report=config_report,
        policy_report=policy_report,
        profile=eff_profile,
        platform_name=plat_name,
    )

    version_mismatch = bool(clean_ext is not None and clean_ext != CORE_VERSION)
    warnings: list[str] = []
    if version_mismatch:
        warnings.append(
            f"Extension version ({clean_ext}) does not match active core version ({CORE_VERSION})."
        )
    if not executors_report["ok"]:
        warnings.append(
            f"Executors check failed (missing={executors_report['missing']}, manifest_verified={executors_report['manifest_verified']})."
        )
    if not config_report["valid"]:
        warnings.append(
            f"Configuration validation failed with {len(config_report['errors'])} error(s)."
        )
    if not policy_report["valid"]:
        warnings.append(
            f"Policy validation failed with {len(policy_report['errors'])} error(s)."
        )
    if not hooks_report["ok"]:
        warnings.append("CLI hooks are missing or out of sync; run 'hub hooks plan' and 'hub hooks apply'.")
    if codex_trust_status == "untrusted":
        warnings.append("Codex hooks are currently untrusted; run '/hooks' inside Codex TUI to approve.")
    if not deps_report["python"]["found"]:
        warnings.append("Python executable was not found via profile or PATH.")
    elif not deps_report["python"].get("compatible", True):
        warnings.append(
            f"Python >= 3.11 is required (found {deps_report['python'].get('version')} at {deps_report['python'].get('path')}); "
            "configure lordOfAgent.pythonPath or LORDOFAGENT_PYTHON."
        )
    if not deps_report["node"]["found"]:
        warnings.append("Node executable was not found via profile or PATH; Codex JS wrapper fallback will be unavailable.")

    overall_ok = bool(
        executors_report["ok"]
        and config_report["valid"]
        and policy_report["valid"]
        and deps_report["python"].get("compatible", True)
    )

    out_deps = deps_report
    out_accounts = accounts_report
    if not full:
        out_deps, out_accounts = _mask_doctor_accounts_and_deps(
            deps_report, accounts_report
        )

    report: dict[str, Any] = {
        "ok": overall_ok,
        "healthy": bool(overall_ok and hooks_report["ok"] and not version_mismatch),
        "extension": {
            "version": clean_ext,
            "reported_by_extension_process": bool(clean_ext),
        },
        "active_core": active_core,
        "executors": executors_report,
        "hooks": hooks_report,
        "config": config_report,
        "policy": policy_report,
        "dependencies": out_deps,
        "accounts": out_accounts,
        "accounts_masked": not bool(full),
        "readiness": readiness_report,
        "version_mismatch": version_mismatch,
        "warnings": warnings,
    }
    report["formatted_text"] = format_doctor_report(report)
    return report
