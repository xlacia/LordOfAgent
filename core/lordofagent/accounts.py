"""Single authoritative CLI account, home, and executable resolver (R7).

Precedence for CLI home directories:
    explicit argument -> profile.json paths.<cli>Home -> CLI env -> OS default

Precedence for CLI executables:
    explicit argument -> LORDOFAGENT_<CLI>_EXE override -> profile.json paths.<cli>
    -> CLI home local bin (claude) -> PATH discovery

Usage caches are partitioned deterministically by (cli, normalized_home) so switching
accounts or homes never mixes cached quota or statusline snapshots.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
from typing import Any, Mapping

from .platform import get_platform
from .schema import SUPPORTED_CLIS

_CLI_EXE_ENV_VARS: dict[str, str] = {
    "codex": "LORDOFAGENT_CODEX_EXE",
    "agy": "LORDOFAGENT_AGY_EXE",
    "claude": "LORDOFAGENT_CLAUDE_EXE",
}

_CLI_PROFILE_HOME_KEYS: dict[str, str] = {
    "codex": "codexHome",
    "agy": "agyHome",
    "claude": "claudeHome",
}

AGY_LOGIN_ALLOWLIST: tuple[str, ...] = (
    ".gemini/google_accounts.json",
    ".gemini/oauth_creds.json",
    ".gemini/account.json",
    ".gemini/credentials.json",
    ".gemini/.credentials.json",
    ".gemini/auth.json",
    ".gemini/settings.json",
    ".gemini/antigravity-cli/settings.json",
    ".gitconfig",
)


def _get_env_ci(env: Mapping[str, str], key: str) -> str | None:
    if key in env:
        return env[key]
    key_up = key.upper()
    for k, v in env.items():
        if k.upper() == key_up:
            return v
    return None


def _resolve_abs_path(raw: str | Path) -> str:
    s = str(raw)
    if os.name == "nt":
        if s.startswith("\\\\?\\UNC\\"):
            s = "\\\\" + s[8:]
        elif s.startswith("\\\\?\\"):
            s = s[4:]
    return os.path.abspath(os.path.expanduser(s))


def normalize_home_path(path_value: str | Path) -> str:
    """Return canonical normalized home path string suitable for equality and cache keys."""
    resolved = _resolve_abs_path(path_value)
    if os.name == "nt":
        resolved = resolved.lower()
    return resolved.rstrip("\\/")


def usage_home_hash(cli: str, home_path: str | Path) -> str:
    """Return deterministic 16-hex SHA-256 partition hash for (cli, normalized_home)."""
    clean_cli = str(cli or "").strip().lower()
    norm = normalize_home_path(home_path)
    return hashlib.sha256(f"{clean_cli}|{norm}".encode("utf-8")).hexdigest()[:16]


def usage_home_key(cli: str, home_path: str | Path) -> str:
    """Return canonical '<cli>:<16-hex>' partition key."""
    clean_cli = str(cli or "").strip().lower()
    return f"{clean_cli}:{usage_home_hash(clean_cli, home_path)}"


def _resolve_real_user_home(env: Mapping[str, str]) -> Path:
    """Real user profile, immune to USERPROFILE/HOME rewrites (0.9.0 hotfix2; matches 0.8.5
    execution.resolve_real_home). Claude Code sessions rewrite USERPROFILE/HOME, so on Windows the
    known-folder profile wins over the environment."""
    explicit_real = (_get_env_ci(env, "LORDOFAGENT_REAL_HOME") or "").strip()
    if explicit_real:
        return Path(os.path.abspath(os.path.expanduser(explicit_real)))
    if os.name == "nt":
        try:
            return get_platform().known_user_profile()
        except (NotImplementedError, OSError):
            pass
        hd = (_get_env_ci(env, "HOMEDRIVE") or "").strip()
        hp = (_get_env_ci(env, "HOMEPATH") or "").strip()
        if hd and hp:
            return Path(os.path.abspath(f"{hd}{hp}"))
        for key in ("USERPROFILE", "HOME"):
            val = (_get_env_ci(env, key) or "").strip()
            if val:
                return Path(os.path.abspath(os.path.expanduser(val)))
    else:
        for key in ("HOME", "USERPROFILE"):
            val = (_get_env_ci(env, key) or "").strip()
            if val:
                return Path(os.path.abspath(os.path.expanduser(val)))
    return Path.home()


def _is_same_or_inside(candidate: Path, parent: Path) -> bool:
    cand_norm = os.path.normcase(os.path.abspath(str(candidate))).rstrip("\\/")
    par_norm = os.path.normcase(os.path.abspath(str(parent))).rstrip("\\/")
    if not cand_norm or not par_norm:
        return False
    return cand_norm == par_norm or cand_norm.startswith(par_norm + os.sep)


def _decode_jwt_payload_unverified(token: str) -> dict[str, Any] | None:
    """Decode only the non-secret JSON payload segment of a JWT (never logs tokens)."""
    if not isinstance(token, str):
        return None
    parts = token.split(".")
    if len(parts) != 3 or not parts[1]:
        return None
    seg = parts[1]
    pad = "=" * ((4 - len(seg) % 4) % 4)
    try:
        raw = base64.urlsafe_b64decode((seg + pad).encode("ascii"))
        obj = json.loads(raw.decode("utf-8", errors="replace"))
        return obj if isinstance(obj, dict) else None
    except Exception:
        return None


def _read_json_dict_quiet(path: Path) -> dict[str, Any] | None:
    try:
        if not path.is_file():
            return None
        raw = path.read_text(encoding="utf-8-sig")
        obj = json.loads(raw)
        return obj if isinstance(obj, dict) else None
    except Exception:
        return None


def _detect_codex_account_id(codex_home: Path) -> str | None:
    """Extract non-secret Codex account identifier (email / account_id) if locally present."""
    auth = _read_json_dict_quiet(codex_home / "auth.json")
    if isinstance(auth, dict):
        for k in ("email", "account_email", "account_id", "user_id"):
            v = auth.get(k)
            if isinstance(v, str) and v.strip():
                return v.strip()
        tokens = auth.get("tokens")
        if isinstance(tokens, dict):
            aid = tokens.get("account_id")
            if isinstance(aid, str) and aid.strip():
                return aid.strip()
            id_tok = tokens.get("id_token")
            if isinstance(id_tok, str):
                claims = _decode_jwt_payload_unverified(id_tok)
                if isinstance(claims, dict):
                    for ck in ("email", "preferred_username", "sub"):
                        cv = claims.get(ck)
                        if isinstance(cv, str) and cv.strip():
                            return cv.strip()
    return None


def _detect_claude_account_id(claude_home: Path, claude_config_dir: Path) -> str | None:
    """Extract non-secret Claude account identifier (email / accountUuid) if locally present."""
    candidates = [
        claude_config_dir / ".claude.json",
        claude_home / ".claude.json",
        claude_config_dir / "settings.json",
    ]
    seen: set[str] = set()
    for cand in candidates:
        key = normalize_home_path(cand)
        if key in seen:
            continue
        seen.add(key)
        obj = _read_json_dict_quiet(cand)
        if not isinstance(obj, dict):
            continue
        oauth = obj.get("oauthAccount")
        if isinstance(oauth, dict):
            for k in ("emailAddress", "email", "accountUuid", "organizationUuid"):
                v = oauth.get(k)
                if isinstance(v, str) and v.strip():
                    return v.strip()
        for k in ("emailAddress", "accountEmail", "account_id"):
            v = obj.get(k)
            if isinstance(v, str) and v.strip():
                return v.strip()
    return None


def _detect_agy_account_id(agy_home: Path) -> str | None:
    """Extract non-secret agy/Gemini account identifier if locally present."""
    for rel in (
        Path(".gemini") / "google_accounts.json",
        Path(".gemini") / "antigravity-cli" / "account.json",
    ):
        obj = _read_json_dict_quiet(agy_home / rel)
        if not isinstance(obj, dict):
            continue
        for k in ("active", "email", "account_id", "user"):
            v = obj.get(k)
            if isinstance(v, str) and v.strip():
                return v.strip()
    return None


def _resolve_existing_exe_path(candidate: str | None, *, path_env: str | None = None) -> str | None:
    if not candidate or not str(candidate).strip():
        return None
    raw = str(candidate).strip()
    if os.path.isabs(raw) or "\\" in raw or "/" in raw:
        p = Path(raw).expanduser()
        return str(p) if p.is_file() else None
    found = shutil.which(raw, path=path_env)
    return found if found and Path(found).is_file() else None


def resolve_cli_account(
    cli: str,
    *,
    profile: Mapping[str, Any] | None = None,
    env: Mapping[str, str] | None = None,
    config_dir: str | Path | None = None,
    explicit_home: str | Path | None = None,
    explicit_executable: str | Path | None = None,
    for_delegation: bool = False,
    resume_sid: str | None = None,
) -> dict[str, Any]:
    """Resolve executable, home directory, config dir, env overrides, and account identity for one CLI.

    Precedence:
    - Home: explicit_home -> profile.paths.<cli>Home -> CLI env -> OS default.
    - Executable: explicit_executable -> LORDOFAGENT_<CLI>_EXE -> profile.paths.<cli> -> PATH.
    """
    clean_cli = str(cli or "").strip().lower()
    if clean_cli not in SUPPORTED_CLIS:
        raise ValueError(f"Unsupported CLI {cli!r}; expected one of {SUPPORTED_CLIS}")

    em = os.environ if env is None else env
    eff_profile: Mapping[str, Any]
    if profile is not None:
        eff_profile = profile
    else:
        from .config import (
            PROFILE_FILENAME,
            _deep_merge_dicts,
            _read_json_file,
            default_profile,
            resolve_config_dir,
        )

        cfg_dir_p = resolve_config_dir(config_dir)
        p_exists, p_raw, p_err = _read_json_file(cfg_dir_p / PROFILE_FILENAME, PROFILE_FILENAME)
        if p_err is not None:
            raise ValueError(f"Invalid profile.json: {p_err.get('message')}")
        eff_profile = (
            _deep_merge_dicts(default_profile(), p_raw)
            if p_exists and isinstance(p_raw, Mapping)
            else default_profile()
        )

    paths_cfg = eff_profile.get("paths") if isinstance(eff_profile.get("paths"), Mapping) else {}
    real_home = _resolve_real_user_home(em)
    real_home_str = _resolve_abs_path(real_home)
    path_env = _get_env_ci(em, "PATH")

    # 1. Resolve home + config_dir + hooks_config_path + isolation metadata
    home_str: str
    cli_config_dir_str: str
    hooks_config_path_str: str
    home_source: str
    env_overrides: dict[str, str]
    isolation_plan: dict[str, Any] | None = None
    extra_hook_paths: list[str] = []

    exp_home_raw = (
        str(explicit_home).strip()
        if explicit_home is not None and str(explicit_home).strip()
        else None
    )

    if clean_cli == "codex":
        prof_cx = paths_cfg.get("codexHome")
        prof_cx_str = str(prof_cx).strip() if isinstance(prof_cx, str) and prof_cx.strip() else None
        env_cx = (_get_env_ci(em, "CODEX_HOME") or "").strip() or None
        if exp_home_raw:
            home_str = _resolve_abs_path(exp_home_raw)
            home_source = "explicit"
        elif prof_cx_str:
            home_str = _resolve_abs_path(prof_cx_str)
            home_source = "profile"
        elif env_cx:
            home_str = _resolve_abs_path(env_cx)
            home_source = "env"
        else:
            home_str = _resolve_abs_path(real_home / ".codex")
            home_source = "default"
        cli_config_dir_str = home_str
        hooks_config_path_str = str(Path(home_str) / "hooks.json")
        env_overrides = {"CODEX_HOME": home_str}

    elif clean_cli == "claude":
        prof_cl = paths_cfg.get("claudeHome")
        prof_cl_str = str(prof_cl).strip() if isinstance(prof_cl, str) and prof_cl.strip() else None
        env_cl_cfg = (_get_env_ci(em, "CLAUDE_CONFIG_DIR") or "").strip() or None
        env_cl_home = (_get_env_ci(em, "CLAUDE_HOME") or "").strip() or None

        if exp_home_raw:
            exp_p = Path(_resolve_abs_path(exp_home_raw))
            home_source = "explicit"
            if exp_p.name.lower() == ".claude":
                cli_config_dir_str = str(exp_p)
                home_str = str(exp_p.parent)
            else:
                home_str = str(exp_p)
                cli_config_dir_str = str(exp_p / ".claude")
        elif prof_cl_str:
            prof_p = Path(_resolve_abs_path(prof_cl_str))
            home_source = "profile"
            if prof_p.name.lower() == ".claude":
                cli_config_dir_str = str(prof_p)
                home_str = str(prof_p.parent)
            else:
                home_str = str(prof_p)
                cli_config_dir_str = str(prof_p / ".claude")
        elif env_cl_cfg:
            cfg_p = Path(_resolve_abs_path(env_cl_cfg))
            home_source = "env"
            cli_config_dir_str = str(cfg_p)
            home_str = str(cfg_p.parent) if cfg_p.name.lower() == ".claude" else str(cfg_p)
        elif env_cl_home:
            eh_p = Path(_resolve_abs_path(env_cl_home))
            home_source = "env"
            home_str = str(eh_p)
            cli_config_dir_str = str(eh_p / ".claude")
        else:
            # Claude's own default home follows USERPROFILE/HOME (matching os.path.expanduser("~")
            # in _statusline_relay.py and Claude Code's native home rewrite), falling back to real_home.
            cl_env_home = (
                (_get_env_ci(em, "USERPROFILE") or "").strip()
                or (_get_env_ci(em, "HOME") or "").strip()
                if os.name == "nt"
                else (_get_env_ci(em, "HOME") or "").strip()
                or (_get_env_ci(em, "USERPROFILE") or "").strip()
            )
            cl_default_p = Path(_resolve_abs_path(cl_env_home)) if cl_env_home else real_home
            home_str = _resolve_abs_path(cl_default_p)
            cli_config_dir_str = _resolve_abs_path(cl_default_p / ".claude")
            home_source = "default"

        hooks_config_path_str = str(Path(cli_config_dir_str) / "settings.json")
        env_overrides = {"CLAUDE_CONFIG_DIR": cli_config_dir_str}
        if normalize_home_path(home_str) != normalize_home_path(cli_config_dir_str):
            env_overrides["CLAUDE_HOME"] = home_str

    else:  # agy
        iso_cfg = (
            eff_profile.get("agyIsolation")
            if isinstance(eff_profile.get("agyIsolation"), Mapping)
            else {}
        )
        iso_enabled_cfg = bool(iso_cfg.get("enabled", False))
        raw_iso_home = paths_cfg.get("agyIsolatedHome")
        iso_home_str = (
            str(raw_iso_home).strip()
            if isinstance(raw_iso_home, str) and raw_iso_home.strip()
            else None
        )
        raw_prof_agy = paths_cfg.get("agyHome")
        prof_agy_str = (
            str(raw_prof_agy).strip()
            if isinstance(raw_prof_agy, str) and raw_prof_agy.strip()
            else None
        )
        env_agy = (_get_env_ci(em, "AGY_HOME") or "").strip() or None

        disabled_isolation = {
            "enabled": False,
            "targetDir": None,
            "realHome": real_home_str,
            "syncJunctions": [],
            "syncLoginFiles": False,
            "pruneTopLevelFiles": False,
            "loginAllowlist": list(AGY_LOGIN_ALLOWLIST),
        }

        if exp_home_raw:
            home_str = _resolve_abs_path(exp_home_raw)
            home_source = "explicit"
        elif for_delegation and iso_enabled_cfg:
            # R8: When isolation is explicitly enabled for delegation, never silently fall back
            # to the user's real home if the isolated home is missing or conflicts with AGY_HOME.
            if not iso_home_str:
                home_str = real_home_str
                home_source = "isolation_error"
                isolation_plan = {
                    "enabled": True,
                    "valid": False,
                    "error": "isolated_home_not_configured",
                    "message": "agyIsolation.enabled is true but paths.agyIsolatedHome is not configured.",
                    "fixHint": "Configure paths.agyIsolatedHome in LordOfAgent Settings or disable agyIsolation.",
                    "targetDir": None,
                    "realHome": real_home_str,
                    "syncJunctions": list(iso_cfg.get("syncJunctions") or []),
                    "syncLoginFiles": bool(iso_cfg.get("syncLoginFiles", False)),
                    "pruneTopLevelFiles": False,
                    "loginAllowlist": list(AGY_LOGIN_ALLOWLIST),
                }
            elif normalize_home_path(iso_home_str) == normalize_home_path(real_home_str):
                home_str = _resolve_abs_path(iso_home_str)
                home_source = "isolation_error"
                isolation_plan = {
                    "enabled": True,
                    "valid": False,
                    "error": "isolated_home_equals_real_home",
                    "message": (
                        f"Configured agyIsolatedHome ({home_str}) equals your real home ({real_home_str}); "
                        "choose a separate directory for background agy isolation."
                    ),
                    "fixHint": "Set paths.agyIsolatedHome to a dedicated directory separate from your user profile.",
                    "targetDir": home_str,
                    "realHome": real_home_str,
                    "syncJunctions": list(iso_cfg.get("syncJunctions") or []),
                    "syncLoginFiles": bool(iso_cfg.get("syncLoginFiles", False)),
                    "pruneTopLevelFiles": False,
                    "loginAllowlist": list(AGY_LOGIN_ALLOWLIST),
                }
            elif env_agy and not _is_same_or_inside(
                Path(env_agy).expanduser(), Path(iso_home_str).expanduser()
            ):
                home_str = _resolve_abs_path(iso_home_str)
                home_source = "isolation_error"
                isolation_plan = {
                    "enabled": True,
                    "valid": False,
                    "error": "isolated_home_env_conflict",
                    "message": (
                        f"AGY_HOME ({env_agy}) conflicts with configured agyIsolatedHome ({iso_home_str}); "
                        "pass explicit --cli-home or unset AGY_HOME."
                    ),
                    "fixHint": "Unset AGY_HOME or pass explicit --agy-home matching the intended account.",
                    "targetDir": home_str,
                    "realHome": real_home_str,
                    "conflictingEnvHome": _resolve_abs_path(env_agy),
                    "syncJunctions": list(iso_cfg.get("syncJunctions") or []),
                    "syncLoginFiles": bool(iso_cfg.get("syncLoginFiles", False)),
                    "pruneTopLevelFiles": False,
                    "loginAllowlist": list(AGY_LOGIN_ALLOWLIST),
                }
            elif not Path(iso_home_str).expanduser().is_dir():
                home_str = _resolve_abs_path(iso_home_str)
                home_source = "isolation_error"
                isolation_plan = {
                    "enabled": True,
                    "valid": False,
                    "error": "isolated_home_missing",
                    "message": (
                        f"Configured agyIsolatedHome does not exist: {home_str}. "
                        "Create it or disable agyIsolation explicitly."
                    ),
                    "fixHint": f"Create directory {home_str} or update paths.agyIsolatedHome in Settings.",
                    "targetDir": home_str,
                    "realHome": real_home_str,
                    "syncJunctions": list(iso_cfg.get("syncJunctions") or []),
                    "syncLoginFiles": bool(iso_cfg.get("syncLoginFiles", False)),
                    "pruneTopLevelFiles": False,
                    "loginAllowlist": list(AGY_LOGIN_ALLOWLIST),
                }
            else:
                home_str = _resolve_abs_path(iso_home_str)
                home_source = "profile_isolated"
        elif prof_agy_str:
            home_str = _resolve_abs_path(prof_agy_str)
            home_source = "profile"
        elif env_agy and not (
            not for_delegation
            and iso_enabled_cfg
            and iso_home_str
            and _is_same_or_inside(Path(env_agy).expanduser(), Path(iso_home_str).expanduser())
        ):
            home_str = _resolve_abs_path(env_agy)
            home_source = "env"
        else:
            eff_real = real_home
            if (
                not for_delegation
                and iso_enabled_cfg
                and iso_home_str
                and _is_same_or_inside(eff_real, Path(iso_home_str).expanduser())
            ):
                explicit_real = (_get_env_ci(em, "LORDOFAGENT_REAL_HOME") or "").strip()
                if explicit_real:
                    eff_real = Path(os.path.abspath(os.path.expanduser(explicit_real)))
                else:
                    try:
                        eff_real = get_platform().known_user_profile().resolve()
                    except (NotImplementedError, OSError):
                        pass
            home_str = _resolve_abs_path(eff_real)
            home_source = "default"

        # R8: When resuming under agyIsolation, NEVER silently switch to real_home when the
        # conversation DB only lives in real_home; require an explicit account/home change.
        clean_sid = resume_sid.strip() if isinstance(resume_sid, str) and resume_sid.strip() else None
        if (
            isolation_plan is None
            and for_delegation
            and iso_enabled_cfg
            and not exp_home_raw
            and clean_sid
            and normalize_home_path(home_str) != normalize_home_path(real_home_str)
        ):
            iso_db = (
                Path(home_str) / ".gemini" / "antigravity-cli" / "conversations" / f"{clean_sid}.db"
            )
            real_db = (
                real_home / ".gemini" / "antigravity-cli" / "conversations" / f"{clean_sid}.db"
            )
            if not iso_db.exists() and real_db.exists():
                isolation_plan = {
                    "enabled": True,
                    "valid": False,
                    "error": "conversation_in_other_home",
                    "message": (
                        f"Conversation {clean_sid!r} exists in real home ({real_home_str}) "
                        f"but not in isolated home ({home_str}). Pass an explicit --cli-home "
                        "to resume across homes."
                    ),
                    "targetDir": home_str,
                    "realHome": real_home_str,
                    "otherHome": real_home_str,
                    "fixHint": "Resume this conversation with explicit --agy-home pointing to its original home.",
                    "syncJunctions": list(iso_cfg.get("syncJunctions") or []),
                    "syncLoginFiles": bool(iso_cfg.get("syncLoginFiles", False)),
                    "pruneTopLevelFiles": False,
                    "loginAllowlist": list(AGY_LOGIN_ALLOWLIST),
                }

        if isolation_plan is None:
            if (
                for_delegation
                and iso_enabled_cfg
                and iso_home_str is not None
                and normalize_home_path(home_str) != normalize_home_path(real_home_str)
                and _is_same_or_inside(Path(home_str), Path(iso_home_str).expanduser())
            ):
                isolation_plan = {
                    "enabled": True,
                    "valid": True,
                    "targetDir": home_str,
                    "realHome": real_home_str,
                    "syncJunctions": list(iso_cfg.get("syncJunctions") or []),
                    "syncLoginFiles": bool(iso_cfg.get("syncLoginFiles", False)),
                    "pruneTopLevelFiles": False,
                    "loginAllowlist": list(AGY_LOGIN_ALLOWLIST),
                }
            else:
                isolation_plan = {**disabled_isolation, "valid": True}

        cli_config_dir_str = str(Path(home_str) / ".gemini" / "config")
        hooks_config_path_str = str(Path(cli_config_dir_str) / "hooks.json")
        if iso_home_str:
            iso_hooks = str(
                Path(_resolve_abs_path(iso_home_str)) / ".gemini" / "config" / "hooks.json"
            )
            if normalize_home_path(iso_hooks) != normalize_home_path(hooks_config_path_str):
                extra_hook_paths.append(iso_hooks)
        env_overrides = {
            "AGY_HOME": home_str,
            "HOME": home_str,
            "USERPROFILE": home_str,
        }

    # 2. Resolve executable (explicit -> LORDOFAGENT_<CLI>_EXE -> profile.paths.<cli> -> PATH)
    exe_str: str | None = None
    exe_source = "none"
    runtime_module: str | None = None
    codex_mode = "official_cli"
    codex_use_proxy = False

    exp_exe_raw = (
        str(explicit_executable).strip()
        if explicit_executable is not None and str(explicit_executable).strip()
        else None
    )
    env_exe_var = _CLI_EXE_ENV_VARS[clean_cli]
    env_exe_raw = (_get_env_ci(em, env_exe_var) or "").strip() or None
    prof_exe = paths_cfg.get(clean_cli)
    prof_exe_raw = str(prof_exe).strip() if isinstance(prof_exe, str) and prof_exe.strip() else None

    if clean_cli == "codex":
        rt_mod = paths_cfg.get("codexRuntimeModule")
        if isinstance(rt_mod, str) and rt_mod.strip():
            runtime_module = rt_mod.strip()
            codex_cfg = (
                eff_profile.get("codex")
                if isinstance(eff_profile.get("codex"), Mapping)
                else {}
            )
            codex_use_proxy = bool(codex_cfg.get("useProxyCheck", False))

    if exp_exe_raw:
        exe_str = exp_exe_raw
        exe_source = "explicit"
        if clean_cli == "codex":
            codex_mode = "override"
            runtime_module = None
            codex_use_proxy = False
    elif env_exe_raw:
        exe_str = env_exe_raw
        exe_source = "env_override"
        if clean_cli == "codex":
            codex_mode = "override"
            runtime_module = None
            codex_use_proxy = False
    elif clean_cli == "codex" and runtime_module:
        codex_mode = "runtime_module"
        exe_str = prof_exe_raw or shutil.which("codex", path=path_env)
        exe_source = "profile" if prof_exe_raw else ("path" if exe_str else "none")
    elif prof_exe_raw:
        exe_str = prof_exe_raw
        exe_source = "profile"
    else:
        found_on_path = shutil.which(clean_cli, path=path_env)
        if found_on_path:
            exe_str = found_on_path
            exe_source = "path"
        elif clean_cli == "claude":
            cl_home_p = Path(home_str)
            for rel_bin in (
                cl_home_p / ".local" / "bin" / "claude.exe",
                cl_home_p / ".local" / "bin" / "claude",
                cl_home_p / "claude.exe",
                cl_home_p / "claude",
            ):
                if rel_bin.is_file():
                    exe_str = str(rel_bin)
                    exe_source = "profile_home"
                    break

    resolved_existing_exe = _resolve_existing_exe_path(exe_str, path_env=path_env)
    exe_exists = resolved_existing_exe is not None
    if resolved_existing_exe is not None:
        exe_str = resolved_existing_exe

    # 3. Offline non-secret account identity
    if clean_cli == "codex":
        account_id = _detect_codex_account_id(Path(home_str))
    elif clean_cli == "claude":
        account_id = _detect_claude_account_id(Path(home_str), Path(cli_config_dir_str))
    else:
        account_id = _detect_agy_account_id(Path(home_str))

    home_norm = normalize_home_path(home_str)
    h_hash = usage_home_hash(clean_cli, home_str)
    h_key = f"{clean_cli}:{h_hash}"
    account_key = account_id if account_id else h_key
    account_label = (
        account_id
        if account_id
        else (Path(home_str).name or home_str if home_source != "default" else "default")
    )

    result: dict[str, Any] = {
        "contract_version": 1,
        "cli": clean_cli,
        "executable": exe_str,
        "executable_source": exe_source,
        "executable_found": exe_exists,
        "home": home_str,
        "home_source": home_source,
        "home_normalized": home_norm,
        "home_hash": h_hash,
        "home_key": h_key,
        "config_dir": cli_config_dir_str,
        "hooks_config_path": hooks_config_path_str,
        "extra_hook_paths": extra_hook_paths,
        "account_id": account_id,
        "account_key": account_key,
        "account_label": account_label,
        "env_overrides": env_overrides,
    }
    if clean_cli == "codex":
        result["runtime_module"] = runtime_module
        result["codex_mode"] = codex_mode
        result["use_proxy_check"] = codex_use_proxy
    if clean_cli == "agy":
        result["isolation"] = isolation_plan
    return result


def _infer_home_from_transcript_path(cli: str, transcript_path: str | Path | None) -> str | None:
    if not transcript_path:
        return None
    raw = str(transcript_path).strip()
    if not raw:
        return None
    try:
        p = Path(_resolve_abs_path(raw))
    except OSError:
        return None
    parts_low = [part.lower() for part in p.parts]
    if cli == "codex":
        # .../<codex_home>/sessions/YYYY/MM/DD/rollout-*.jsonl
        for idx in range(len(parts_low) - 1, 0, -1):
            if parts_low[idx] == "sessions":
                cand_home = Path(*p.parts[:idx])
                rem = p.parts[idx + 1 :]
                is_date_tree = (
                    len(rem) >= 4
                    and len(rem[0]) == 4
                    and rem[0].isdigit()
                    and len(rem[1]) == 2
                    and rem[1].isdigit()
                    and len(rem[2]) == 2
                    and rem[2].isdigit()
                )
                is_codex_dir = (
                    cand_home.name.lower() in (".codex", "codex")
                    or (cand_home / "config.toml").exists()
                    or (cand_home / "auth.json").exists()
                    or (cand_home / "hooks.json").exists()
                )
                if is_date_tree or is_codex_dir:
                    return str(cand_home)
    elif cli == "claude":
        # .../<claude_home>/.claude/projects/.../<sid>.jsonl
        for idx in range(len(parts_low) - 1, 0, -1):
            if parts_low[idx] == ".claude":
                return str(Path(*p.parts[:idx]))
    elif cli == "agy":
        # .../<agy_home>/.gemini/antigravity-cli/brain/...
        for idx in range(len(parts_low) - 1, 0, -1):
            if parts_low[idx] == ".gemini":
                return str(Path(*p.parts[:idx]))
    return None


def resolve_observed_hook_identity(
    cli: str,
    *,
    env: Mapping[str, str] | None = None,
    transcript_path: str | Path | None = None,
) -> dict[str, Any]:
    """Resolve the ACTUAL observed hook process home & account identity directly from process env.

    Unlike resolve_cli_account(), configured profile.json homes NEVER override the observed
    hook process environment (F3).
    """
    clean_cli = str(cli or "").strip().lower()
    if clean_cli not in SUPPORTED_CLIS:
        raise ValueError(f"Unsupported CLI {cli!r}; expected one of {SUPPORTED_CLIS}")

    em = os.environ if env is None else env
    real_home = _resolve_real_user_home(em)
    inferred_home = _infer_home_from_transcript_path(clean_cli, transcript_path)

    if clean_cli == "codex":
        env_cx = (_get_env_ci(em, "CODEX_HOME") or "").strip() or None
        if env_cx:
            home_str = _resolve_abs_path(env_cx)
            source = "hook_env"
        elif inferred_home:
            home_str = _resolve_abs_path(inferred_home)
            source = "transcript"
        else:
            home_str = _resolve_abs_path(real_home / ".codex")
            source = "default"
        cli_config_dir_str = home_str
        account_id = _detect_codex_account_id(Path(home_str))
    elif clean_cli == "claude":
        env_cl_cfg = (_get_env_ci(em, "CLAUDE_CONFIG_DIR") or "").strip() or None
        env_cl_home = (_get_env_ci(em, "CLAUDE_HOME") or "").strip() or None
        if env_cl_cfg:
            cfg_p = Path(_resolve_abs_path(env_cl_cfg))
            cli_config_dir_str = str(cfg_p)
            home_str = str(cfg_p.parent) if cfg_p.name.lower() == ".claude" else str(cfg_p)
            source = "hook_env"
        elif env_cl_home:
            eh_p = Path(_resolve_abs_path(env_cl_home))
            home_str = str(eh_p)
            cli_config_dir_str = str(eh_p / ".claude")
            source = "hook_env"
        elif inferred_home:
            inf_p = Path(_resolve_abs_path(inferred_home))
            home_str = str(inf_p)
            cli_config_dir_str = str(inf_p / ".claude")
            source = "transcript"
        else:
            cl_env_home = (
                (_get_env_ci(em, "USERPROFILE") or "").strip()
                or (_get_env_ci(em, "HOME") or "").strip()
                if os.name == "nt"
                else (_get_env_ci(em, "HOME") or "").strip()
                or (_get_env_ci(em, "USERPROFILE") or "").strip()
            )
            cl_default_p = Path(_resolve_abs_path(cl_env_home)) if cl_env_home else real_home
            home_str = _resolve_abs_path(cl_default_p)
            cli_config_dir_str = _resolve_abs_path(cl_default_p / ".claude")
            source = "default"
        account_id = _detect_claude_account_id(Path(home_str), Path(cli_config_dir_str))
    else:  # agy
        env_agy = (_get_env_ci(em, "AGY_HOME") or "").strip() or None
        if env_agy:
            home_str = _resolve_abs_path(env_agy)
            source = "hook_env"
        elif inferred_home:
            home_str = _resolve_abs_path(inferred_home)
            source = "transcript"
        else:
            home_str = _resolve_abs_path(real_home)
            source = "default"
        cli_config_dir_str = str(Path(home_str) / ".gemini" / "config")
        account_id = _detect_agy_account_id(Path(home_str))

    home_norm = normalize_home_path(home_str)
    h_hash = usage_home_hash(clean_cli, home_str)
    h_key = f"{clean_cli}:{h_hash}"
    return {
        "cli": clean_cli,
        "home": home_str,
        "home_source": source,
        "home_normalized": home_norm,
        "home_hash": h_hash,
        "home_key": h_key,
        "config_dir": cli_config_dir_str,
        "account_id": account_id,
        "account_key": account_id if account_id else h_key,
    }


def resolve_all_cli_accounts(
    *,
    profile: Mapping[str, Any] | None = None,
    env: Mapping[str, str] | None = None,
    config_dir: str | Path | None = None,
    for_delegation: bool = False,
) -> dict[str, dict[str, Any]]:
    """Resolve effective executable, home, and account identity for all supported CLIs."""
    eff_profile = profile
    if eff_profile is None:
        from .config import load_config_bundle

        eff_profile = load_config_bundle(config_dir=config_dir)["profile"]
    return {
        cli_name: resolve_cli_account(
            cli_name,
            profile=eff_profile,
            env=env,
            config_dir=config_dir,
            for_delegation=for_delegation,
        )
        for cli_name in SUPPORTED_CLIS
    }
