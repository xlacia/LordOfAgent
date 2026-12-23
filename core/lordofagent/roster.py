"""Config-driven delegation target roster and nickname resolution for LordOfAgent v2."""

from __future__ import annotations

import copy
from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import sys
from typing import Any, Mapping

from .config import VALID_DEFAULT_ROLES, VALID_ROSTER_CLIS, load_config_bundle
from .schema import NOTE_ONLY_TASK_CLI, NOTE_TASK_CLI

_CLAUDE_FORBIDDEN_RE = re.compile(
    r"(?i)(claude|anthropic|\bopus\b|\bsonnet\b|\bhaiku\b|^cc-|^克劳德-)"
)

_EFFORT_SUFFIXES: tuple[str, ...] = ("xhigh", "high", "medium", "low")
_CANONICAL_CLI_TARGETS: frozenset[str] = frozenset(VALID_ROSTER_CLIS)
_WARNED_DEPRECATED_ALIASES: set[str] = set()


def reset_deprecation_warnings() -> None:
    """Clear once-per-process deprecated target alias warning cache (used by tests)."""
    _WARNED_DEPRECATED_ALIASES.clear()


def _warn_deprecated_alias_once(raw_to: str, target_cli: str) -> None:
    key = raw_to.strip().lower()
    if not key or key in _WARNED_DEPRECATED_ALIASES:
        return
    _WARNED_DEPRECATED_ALIASES.add(key)
    print(
        f"[lordofagent] deprecated target alias {raw_to!r}: use '--to {target_cli}' "
        f"(optionally with '--model <model-id>') instead.",
        file=sys.stderr,
    )


class ClaudeForbiddenError(ValueError):
    """Raised when a target would launch, resume, or wake Claude Code / Anthropic models."""

    error_code = "claude_launch_forbidden"


@dataclass(frozen=True)
class RosterEntry:
    """Single canonical entry in the unified delegation roster."""

    canonical: str
    aliases: tuple[str, ...]
    kind: str
    cli: str
    target_cli: str
    model: str | None
    default_effort: str | None
    allowed_efforts: tuple[str, ...]
    never_launch: bool
    label: str
    description: str
    models_by_effort: dict[str, str] | None = None
    model_resolver: dict[str, Any] | None = None

    def cli_display_label(self) -> str:
        """Return CLI-only display label (never prints a model nickname)."""
        if self.kind in ("note_only", "copy_for_user") or self.target_cli == "claude":
            return "claude (note only)"
        return self.target_cli

    def to_dict(self, *, include_rich: bool = False) -> dict[str, Any]:
        out: dict[str, Any] = {
            "canonical": self.canonical,
            "aliases": list(self.aliases),
            "kind": self.kind,
            "cli": self.cli,
            "model": self.model,
            "default_effort": self.default_effort,
            "allowed_efforts": list(self.allowed_efforts),
            "never_launch": self.never_launch,
            "label": self.cli_display_label(),
            "description": self.description,
        }
        if self.kind == "note_only":
            out["target_cli"] = self.target_cli
        if include_rich:
            if self.cli != self.target_cli and "target_cli" not in out:
                out["target_cli"] = self.target_cli
            if self.models_by_effort:
                out["modelsByEffort"] = dict(self.models_by_effort)
            if self.model_resolver:
                out["modelResolver"] = copy.deepcopy(self.model_resolver)
        return out


def _entry_from_config(raw_name: str, raw_entry: Mapping[str, Any]) -> RosterEntry:
    canonical = str(raw_name).strip()
    raw_cli = str(raw_entry.get("cli") or "").strip().lower()
    raw_kind = str(raw_entry.get("kind") or "launch").strip()
    legacy_cli = raw_entry.get("legacyCli")

    if legacy_cli == NOTE_TASK_CLI or raw_kind == "copy_for_user":
        eff_kind = "copy_for_user"
        eff_cli = NOTE_TASK_CLI
    elif raw_kind == "note_only":
        eff_kind = "note_only"
        eff_cli = NOTE_ONLY_TASK_CLI
    else:
        eff_kind = raw_kind
        eff_cli = raw_cli

    raw_aliases = raw_entry.get("aliases")
    aliases_list: list[str] = []
    if isinstance(raw_aliases, list):
        for a in raw_aliases:
            if isinstance(a, str) and a.strip():
                aliases_list.append(a.strip().lower())
    if not aliases_list:
        aliases_list = [canonical.lower()]

    raw_model = raw_entry.get("model")
    model = str(raw_model).strip() if isinstance(raw_model, str) and raw_model.strip() else None

    raw_eff = raw_entry.get("effort")
    default_effort = (
        str(raw_eff).strip().lower()
        if isinstance(raw_eff, str) and raw_eff.strip()
        else None
    )

    raw_allowed = raw_entry.get("allowedEfforts")
    allowed_efforts = tuple(
        str(e).strip().lower()
        for e in (raw_allowed or [])
        if isinstance(e, str) and e.strip()
    )

    raw_mbe = raw_entry.get("modelsByEffort")
    models_by_effort = (
        {
            str(k).strip().lower(): str(v).strip()
            for k, v in raw_mbe.items()
            if isinstance(k, str) and isinstance(v, str) and v.strip()
        }
        if isinstance(raw_mbe, dict) and raw_mbe
        else None
    )

    raw_mr = raw_entry.get("modelResolver")
    model_resolver = (
        copy.deepcopy(raw_mr) if isinstance(raw_mr, dict) and raw_mr else None
    )

    return RosterEntry(
        canonical=canonical,
        aliases=tuple(aliases_list),
        kind=eff_kind,
        cli=eff_cli,
        target_cli=raw_cli,
        model=model,
        default_effort=default_effort,
        allowed_efforts=allowed_efforts,
        never_launch=bool(raw_entry.get("neverLaunch", False)),
        label=str(raw_entry.get("label") or canonical),
        description=str(raw_entry.get("description") or ""),
        models_by_effort=models_by_effort,
        model_resolver=model_resolver,
    )


def _normalize_cli_role_defaults(
    entries: list[RosterEntry],
    by_alias: Mapping[str, RosterEntry],
    raw_defaults: Mapping[str, Any],
) -> dict[str, dict[str, Any]]:
    """Return normalized nested defaults.<cli>.{commander,worker,subordinate,reviewer}.

    Supports both v0.8.4 nested per-CLI defaults and legacy flat role defaults,
    preserving migrated per-CLI role semantics automatically.
    """
    is_nested = any(
        k in VALID_ROSTER_CLIS and isinstance(v, Mapping)
        for k, v in raw_defaults.items()
    )

    def _entry_for_cli(cli_name: str, candidate: Any) -> RosterEntry | None:
        if not isinstance(candidate, str) or not candidate.strip():
            return None
        e = by_alias.get(candidate.strip().lower())
        if e is not None and e.target_cli == cli_name:
            return e
        return None

    def _first_entry_for_cli(cli_name: str) -> RosterEntry | None:
        if cli_name == "claude":
            for e in entries:
                if e.target_cli == "claude":
                    return e
            return None
        alias_e = by_alias.get(cli_name)
        if alias_e is not None and alias_e.target_cli == cli_name and alias_e.kind == "launch":
            return alias_e
        for e in entries:
            if e.target_cli == cli_name and e.kind == "launch" and not e.never_launch:
                return e
        return None

    out: dict[str, dict[str, Any]] = {}
    if is_nested:
        for cli_name in VALID_ROSTER_CLIS:
            raw_cli_map = raw_defaults.get(cli_name)
            cli_map = raw_cli_map if isinstance(raw_cli_map, Mapping) else {}
            fallback_e = _first_entry_for_cli(cli_name)
            fallback_val: Any = (
                "note_only"
                if cli_name == "claude" and fallback_e is None
                else (fallback_e.canonical if fallback_e is not None else cli_name)
            )
            role_out: dict[str, Any] = {}
            for role in VALID_DEFAULT_ROLES:
                if role in cli_map:
                    val = cli_map[role]
                    role_out[role] = copy.deepcopy(val) if isinstance(val, dict) else val
                else:
                    role_out[role] = fallback_val
            out[cli_name] = role_out
        return out

    # Legacy flat defaults: migrate per-CLI semantics cleanly
    flat = {
        str(k): str(v)
        for k, v in raw_defaults.items()
        if isinstance(k, str) and isinstance(v, str)
    }
    for cli_name in VALID_ROSTER_CLIS:
        if cli_name == "claude":
            ce = _first_entry_for_cli("claude")
            cval = ce.canonical if ce is not None else "note_only"
            out["claude"] = {r: cval for r in VALID_DEFAULT_ROLES}
            continue
        first_e = _first_entry_for_cli(cli_name)
        # Prefer matching CLI entries from legacy flat defaults by role
        def _pick_flat(*role_candidates: str) -> Any:
            for rc in role_candidates:
                matched = _entry_for_cli(cli_name, flat.get(rc))
                if matched is not None:
                    return matched.canonical
            return first_e.canonical if first_e is not None else None

        if cli_name == "agy":
            out["agy"] = {
                "commander": _pick_flat("commander", "worker"),
                "worker": _pick_flat("worker", "commander"),
                "subordinate": _pick_flat("subordinate", "worker", "commander"),
                "reviewer": _pick_flat("reviewer", "worker", "commander"),
            }
        else:
            # codex
            out["codex"] = {
                "commander": _pick_flat("commander", "reviewer", "worker"),
                "worker": _pick_flat("worker", "reviewer", "commander"),
                "subordinate": _pick_flat("subordinate", "reviewer", "worker"),
                "reviewer": _pick_flat("reviewer", "worker", "commander"),
            }
    return out


def _load_roster_state(
    config_dir: str | Path | None = None,
) -> tuple[list[RosterEntry], dict[str, RosterEntry], dict[str, dict[str, Any]]]:
    bundle = load_config_bundle(config_dir=config_dir)
    roster_cfg = bundle.get("roster") or {}
    targets = roster_cfg.get("targets") or {}
    entries: list[RosterEntry] = []
    by_alias: dict[str, RosterEntry] = {}

    for name, raw_entry in targets.items():
        if not isinstance(raw_entry, Mapping):
            continue
        entry = _entry_from_config(str(name), raw_entry)
        entries.append(entry)
        by_alias[entry.canonical.lower()] = entry
        for alias in entry.aliases:
            by_alias[alias] = entry

    raw_defaults = roster_cfg.get("defaults") or {}
    defaults = _normalize_cli_role_defaults(
        entries,
        by_alias,
        raw_defaults if isinstance(raw_defaults, Mapping) else {},
    )
    return entries, by_alias, defaults


def _parse_version_tuple(raw: str) -> tuple[int, int] | None:
    clean = raw.strip()
    m = re.match(r"^(\d+)(?:\.(\d+))?$", clean)
    if not m:
        return None
    return int(m.group(1)), int(m.group(2) or 0)


def resolve_model_for_entry(
    entry: Mapping[str, Any] | RosterEntry,
    *,
    effort: str | None = None,
    codex_home: str | Path | None = None,
) -> str | None:
    """Resolve effective model slug for a roster entry using modelsByEffort or modelResolver."""
    if isinstance(entry, RosterEntry):
        models_by_effort = entry.models_by_effort
        model_resolver = entry.model_resolver
        base_model = entry.model
        default_effort = entry.default_effort
    else:
        raw_mbe = entry.get("modelsByEffort") or entry.get("models_by_effort")
        models_by_effort = (
            {
                str(k).strip().lower(): str(v).strip()
                for k, v in raw_mbe.items()
                if isinstance(k, str) and isinstance(v, str) and v.strip()
            }
            if isinstance(raw_mbe, Mapping)
            else None
        )
        raw_mr = entry.get("modelResolver") or entry.get("model_resolver")
        model_resolver = dict(raw_mr) if isinstance(raw_mr, Mapping) else None
        raw_m = entry.get("model")
        base_model = str(raw_m).strip() if isinstance(raw_m, str) and raw_m.strip() else None
        raw_de = entry.get("effort") or entry.get("default_effort")
        default_effort = (
            str(raw_de).strip().lower()
            if isinstance(raw_de, str) and raw_de.strip()
            else None
        )

    eff_norm = effort.strip().lower() if isinstance(effort, str) and effort.strip() else None
    if eff_norm and models_by_effort and eff_norm in models_by_effort:
        return models_by_effort[eff_norm]
    if eff_norm is None and base_model is None and default_effort and models_by_effort:
        if default_effort in models_by_effort:
            return models_by_effort[default_effort]

    if isinstance(model_resolver, Mapping) and model_resolver.get("type") == "latestCachedFamily":
        family = str(model_resolver.get("family") or "").strip()
        raw_fb = model_resolver.get("fallback")
        fallback = str(raw_fb).strip() if isinstance(raw_fb, str) and raw_fb.strip() else base_model

        exclude_raw = model_resolver.get("excludeVersions") or []
        excluded_tuples: set[tuple[int, int]] = set()
        excluded_strings: set[str] = set()
        if isinstance(exclude_raw, list):
            for item in exclude_raw:
                if isinstance(item, str) and item.strip():
                    excluded_strings.add(item.strip().lower())
                    parsed = _parse_version_tuple(item)
                    if parsed is not None:
                        excluded_tuples.add(parsed)

        resolved_home: Path | None = None
        if codex_home is not None and str(codex_home).strip():
            resolved_home = Path(str(codex_home).strip()).expanduser()
        else:
            env_ch = os.environ.get("CODEX_HOME", "").strip()
            if env_ch:
                resolved_home = Path(env_ch).expanduser()

        if family and resolved_home is not None:
            cache_path = resolved_home / "models_cache.json"
            if cache_path.is_file():
                try:
                    cache_data = json.loads(cache_path.read_text(encoding="utf-8-sig"))
                    models_list = cache_data.get("models") if isinstance(cache_data, dict) else None
                    if isinstance(models_list, list):
                        pattern = re.compile(
                            rf"^gpt-(\d+)(?:\.(\d+))?-{re.escape(family)}$",
                            re.IGNORECASE,
                        )
                        best_ver: tuple[int, int] | None = None
                        best_slug: str | None = None
                        for item in models_list:
                            slug = (
                                item.get("slug")
                                if isinstance(item, Mapping)
                                else (item if isinstance(item, str) else None)
                            )
                            if not isinstance(slug, str) or not slug.strip():
                                continue
                            clean_slug = slug.strip()
                            m = pattern.match(clean_slug)
                            if not m:
                                continue
                            maj = int(m.group(1))
                            min_v = int(m.group(2) or 0)
                            ver_str = f"{maj}.{min_v}" if m.group(2) is not None else str(maj)
                            if (maj, min_v) in excluded_tuples or ver_str.lower() in excluded_strings:
                                continue
                            if best_ver is None or (maj, min_v) > best_ver:
                                best_ver = (maj, min_v)
                                best_slug = clean_slug
                        if best_slug is not None:
                            return best_slug
                except (OSError, json.JSONDecodeError, ValueError):
                    pass

        return fallback

    return base_model


def is_claude_forbidden_name(
    value: str | None, *, config_dir: str | Path | None = None
) -> bool:
    """Return True if value names a forbidden Claude/Anthropic execution target."""
    if not isinstance(value, str):
        return False
    clean = value.strip().lower()
    if not clean:
        return False
    _, by_alias, _ = _load_roster_state(config_dir=config_dir)
    entry = by_alias.get(clean)
    if entry is not None and entry.kind in ("copy_for_user", "note_only"):
        return False
    return bool(_CLAUDE_FORBIDDEN_RE.search(clean))


def list_roster(config_dir: str | Path | None = None) -> list[dict[str, Any]]:
    """Return all configured roster entries in display order."""
    entries, _, _ = _load_roster_state(config_dir=config_dir)
    return [entry.to_dict(include_rich=False) for entry in entries]


def list_roster_entries(config_dir: str | Path | None = None) -> list[dict[str, Any]]:
    """Return all configured roster entries including model resolver metadata."""
    entries, _, _ = _load_roster_state(config_dir=config_dir)
    return [entry.to_dict(include_rich=True) for entry in entries]


def get_roster_defaults(
    config_dir: str | Path | None = None,
) -> dict[str, dict[str, Any]]:
    """Return nested CLI -> role defaults (defaults.<cli>.{commander,worker,subordinate,reviewer})."""
    _, _, defaults = _load_roster_state(config_dir=config_dir)
    return copy.deepcopy(defaults)


def get_resolved_role_defaults(
    config_dir: str | Path | None = None,
    *,
    codex_home: str | Path | None = None,
) -> dict[str, dict[str, dict[str, Any]]]:
    """Return resolved CLI x role defaults listing CLI, model, effort, and kind (no nicknames)."""
    entries, by_alias, defaults = _load_roster_state(config_dir=config_dir)
    resolved: dict[str, dict[str, dict[str, Any]]] = {}
    for cli_name in VALID_ROSTER_CLIS:
        cli_map = defaults.get(cli_name) or {}
        role_res: dict[str, dict[str, Any]] = {}
        for role in VALID_DEFAULT_ROLES:
            spec = cli_map.get(role)
            if cli_name == "claude":
                role_res[role] = {
                    "cli": "claude",
                    "kind": "note_only",
                    "model": None,
                    "effort": None,
                }
                continue
            entry: RosterEntry | None = None
            model_val: str | None = None
            eff_val: str | None = None
            if isinstance(spec, str) and spec.strip():
                cand = by_alias.get(spec.strip().lower())
                if cand is not None and cand.target_cli == cli_name:
                    entry = cand
                else:
                    model_val = spec.strip()
            elif isinstance(spec, Mapping):
                tref = spec.get("target")
                if isinstance(tref, str) and tref.strip():
                    cand = by_alias.get(tref.strip().lower())
                    if cand is not None and cand.target_cli == cli_name:
                        entry = cand
                if isinstance(spec.get("model"), str) and spec["model"].strip():
                    model_val = spec["model"].strip()
                if isinstance(spec.get("effort"), str) and spec["effort"].strip():
                    eff_val = spec["effort"].strip().lower()
            if entry is not None:
                eff_val = eff_val or entry.default_effort
                if model_val is None:
                    model_val = resolve_model_for_entry(
                        entry, effort=eff_val, codex_home=codex_home
                    )
            elif model_val is None:
                for e in entries:
                    if e.target_cli == cli_name and e.kind == "launch":
                        eff_val = eff_val or e.default_effort
                        model_val = resolve_model_for_entry(
                            e, effort=eff_val, codex_home=codex_home
                        )
                        break
            role_res[role] = {
                "cli": cli_name,
                "kind": "launch",
                "model": model_val,
                "effort": eff_val,
            }
        resolved[cli_name] = role_res
    return resolved


def resolve_snapshot_model_for_target(
    canonical: str,
    *,
    effort: str | None = None,
    codex_home: str | Path | None = None,
    config_dir: str | Path | None = None,
) -> str | None:
    """Resolve concrete model slug for a target snapshot using roster.json rules."""
    _, by_alias, _ = _load_roster_state(config_dir=config_dir)
    entry = by_alias.get(canonical.strip().lower())
    if entry is None:
        return None
    return resolve_model_for_entry(entry, effort=effort, codex_home=codex_home)


def _target_dict(
    entry: RosterEntry,
    *,
    nickname: str,
    model: str | None,
    effort: str | None,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "canonical": entry.canonical,
        "nickname": nickname,
        "aliases": list(entry.aliases),
        "kind": entry.kind,
        "cli": entry.cli,
        "model": model,
        "effort": effort,
        "default_effort": entry.default_effort,
        "allowed_efforts": list(entry.allowed_efforts),
        "never_launch": entry.never_launch,
    }
    if entry.kind == "note_only":
        out["target_cli"] = entry.target_cli
    return out


def _effective_default_role(
    role: str | None, caller_role: str | None
) -> str:
    norm_role = (role or "worker").strip().lower()
    norm_caller = (caller_role or "").strip().lower()
    if norm_caller == "commander" and norm_role == "worker":
        return "subordinate"
    if norm_role in VALID_DEFAULT_ROLES:
        return norm_role
    return "worker"


def _resolve_cli_default_target(
    cli_name: str,
    *,
    role: str | None,
    caller_role: str | None,
    effort_override: str | None,
    model_override: str | None,
    entries: list[RosterEntry],
    by_alias: Mapping[str, RosterEntry],
    defaults: Mapping[str, Mapping[str, Any]],
) -> dict[str, Any]:
    lookup_role = _effective_default_role(role, caller_role)
    cli_defaults = defaults.get(cli_name) or {}
    spec = cli_defaults.get(lookup_role)

    if cli_name == "claude":
        ce = by_alias.get("claude")
        if ce is None:
            for e in entries:
                if e.target_cli == "claude":
                    ce = e
                    break
        if effort_override is not None:
            raise ClaudeForbiddenError(
                f"Target '{cli_name}-{effort_override}' is forbidden: claude note_only does not support execution effort suffixes"
            )
        if ce is not None:
            return _target_dict(
                ce,
                nickname="claude",
                model=ce.model,
                effort=ce.default_effort,
            )
        return {
            "canonical": "claude",
            "nickname": "claude",
            "aliases": ["claude"],
            "kind": "note_only",
            "cli": NOTE_ONLY_TASK_CLI,
            "target_cli": "claude",
            "model": None,
            "effort": None,
            "default_effort": None,
            "allowed_efforts": [],
            "never_launch": True,
        }

    picked_entry: RosterEntry | None = None
    spec_model: str | None = None
    spec_effort: str | None = None

    if isinstance(spec, str) and spec.strip():
        cand = by_alias.get(spec.strip().lower())
        if cand is not None and cand.target_cli == cli_name:
            picked_entry = cand
        else:
            spec_model = spec.strip()
    elif isinstance(spec, Mapping):
        tref = spec.get("target")
        if isinstance(tref, str) and tref.strip():
            cand = by_alias.get(tref.strip().lower())
            if cand is not None and cand.target_cli == cli_name:
                picked_entry = cand
        if isinstance(spec.get("model"), str) and spec["model"].strip():
            spec_model = spec["model"].strip()
        if isinstance(spec.get("effort"), str) and spec["effort"].strip():
            spec_effort = spec["effort"].strip().lower()

    if picked_entry is None and spec_model is None:
        cand = by_alias.get(cli_name)
        if cand is not None and cand.target_cli == cli_name and cand.kind == "launch":
            picked_entry = cand
        else:
            for e in entries:
                if e.target_cli == cli_name and e.kind == "launch" and not e.never_launch:
                    picked_entry = e
                    break

    clean_model_ov = (
        model_override.strip()
        if isinstance(model_override, str) and model_override.strip()
        else None
    )
    if clean_model_ov is not None:
        if _CLAUDE_FORBIDDEN_RE.search(clean_model_ov):
            raise ClaudeForbiddenError(
                f"Model {clean_model_ov!r} is forbidden: Claude/Anthropic models are disallowed"
            )
        # If --model matches a known roster entry of the same CLI, attach its metadata
        m_cand = by_alias.get(clean_model_ov.lower())
        if m_cand is not None and m_cand.target_cli == cli_name and m_cand.kind == "launch":
            picked_entry = m_cand
            spec_model = None

    if picked_entry is not None:
        eff = effort_override or spec_effort or picked_entry.default_effort
        if effort_override is not None and picked_entry.allowed_efforts and effort_override not in picked_entry.allowed_efforts:
            allowed = ", ".join(picked_entry.allowed_efforts)
            raise ValueError(
                f"Effort {effort_override!r} is not supported for {cli_name!r}; allowed: {allowed}"
            )
        if clean_model_ov is not None and (
            picked_entry.canonical.lower() != clean_model_ov.lower()
            and clean_model_ov.lower() not in picked_entry.aliases
        ):
            eff_model: str | None = clean_model_ov
        elif spec_model is not None:
            eff_model = spec_model
        elif (
            eff
            and picked_entry.models_by_effort
            and eff in picked_entry.models_by_effort
        ):
            eff_model = picked_entry.models_by_effort[eff]
        else:
            eff_model = picked_entry.model
        nick = f"{cli_name}-{effort_override}" if effort_override else cli_name
        return _target_dict(
            picked_entry,
            nickname=nick,
            model=eff_model,
            effort=eff,
        )

    eff = effort_override or spec_effort
    eff_model = clean_model_ov if clean_model_ov is not None else spec_model
    nick = f"{cli_name}-{effort_override}" if effort_override else cli_name
    return {
        "canonical": cli_name,
        "nickname": nick,
        "aliases": [cli_name],
        "kind": "launch",
        "cli": cli_name,
        "model": eff_model,
        "effort": eff,
        "default_effort": eff,
        "allowed_efforts": [eff] if eff else [],
        "never_launch": False,
    }


def resolve_target(
    raw_to: str,
    *,
    role: str | None = None,
    caller_role: str | None = None,
    model: str | None = None,
    config_dir: str | Path | None = None,
    warn_deprecated: bool = True,
) -> dict[str, Any]:
    """Resolve a target CLI name or deprecated nickname alias into launch or note spec."""
    if not isinstance(raw_to, str) or not raw_to.strip():
        raise ValueError("Target name must not be empty")
    clean = raw_to.strip().lower()

    entries, by_alias, defaults = _load_roster_state(config_dir=config_dir)

    clean_model_ov = (
        model.strip() if isinstance(model, str) and model.strip() else None
    )
    if clean_model_ov is not None and _CLAUDE_FORBIDDEN_RE.search(clean_model_ov):
        raise ClaudeForbiddenError(
            f"Model {clean_model_ov!r} is forbidden: Claude/Anthropic models are disallowed"
        )

    # 1. Canonical CLI target (claude | codex | agy), resolved by CLI x role defaults
    if clean in _CANONICAL_CLI_TARGETS:
        return _resolve_cli_default_target(
            clean,
            role=role,
            caller_role=caller_role,
            effort_override=None,
            model_override=clean_model_ov,
            entries=entries,
            by_alias=by_alias,
            defaults=defaults,
        )

    if "-" in clean:
        base, suffix = clean.rsplit("-", 1)
        if base in _CANONICAL_CLI_TARGETS and suffix in _EFFORT_SUFFIXES:
            return _resolve_cli_default_target(
                base,
                role=role,
                caller_role=caller_role,
                effort_override=suffix,
                model_override=clean_model_ov,
                entries=entries,
                by_alias=by_alias,
                defaults=defaults,
            )

    # 2. Deprecated nickname alias exact match
    exact = by_alias.get(clean)
    if exact is not None:
        if warn_deprecated:
            _warn_deprecated_alias_once(raw_to, exact.target_cli)
        eff_model = (
            clean_model_ov
            if clean_model_ov is not None and exact.kind == "launch"
            else exact.model
        )
        return _target_dict(
            exact,
            nickname=clean,
            model=eff_model,
            effort=exact.default_effort,
        )

    if _CLAUDE_FORBIDDEN_RE.search(clean):
        raise ClaudeForbiddenError(
            f"Target {raw_to!r} is forbidden: delegated tasks may never launch or resume Claude Code or Anthropic models"
        )

    # 3. Deprecated nickname alias with -<effort> suffix
    if "-" in clean:
        base, suffix = clean.rsplit("-", 1)
        if suffix in _EFFORT_SUFFIXES:
            base_entry = by_alias.get(base)
            if base_entry is not None:
                if base_entry.kind in ("copy_for_user", "note_only") or base_entry.never_launch:
                    if (
                        base_entry.target_cli == "claude"
                        or base_entry.cli == NOTE_TASK_CLI
                        or _CLAUDE_FORBIDDEN_RE.search(clean)
                    ):
                        raise ClaudeForbiddenError(
                            f"Target {raw_to!r} is forbidden: {base_entry.canonical} {base_entry.kind} note does not support execution effort suffixes"
                        )
                    raise ValueError(
                        f"Target {raw_to!r} does not support execution effort suffixes"
                    )
                if suffix not in base_entry.allowed_efforts:
                    allowed = ", ".join(base_entry.allowed_efforts)
                    raise ValueError(
                        f"Effort {suffix!r} is not supported for {base_entry.canonical!r}; allowed: {allowed}"
                    )
                if warn_deprecated:
                    _warn_deprecated_alias_once(raw_to, base_entry.target_cli)
                resolved_model = (
                    clean_model_ov
                    if clean_model_ov is not None
                    else (
                        base_entry.models_by_effort[suffix]
                        if base_entry.models_by_effort and suffix in base_entry.models_by_effort
                        else base_entry.model
                    )
                )
                return _target_dict(
                    base_entry,
                    nickname=clean,
                    model=resolved_model,
                    effort=suffix,
                )

    raise ValueError(
        f"Unknown target nickname {raw_to!r}; run 'hub roster --json' for valid targets"
    )


def _format_with_effort(
    entry: RosterEntry, raw_effort: str, preferred_effort: str | None = None
) -> str:
    if raw_effort and raw_effort in entry.allowed_efforts:
        return f"{entry.canonical}-{raw_effort}"
    if preferred_effort and preferred_effort in entry.allowed_efforts:
        return f"{entry.canonical}-{preferred_effort}"
    return entry.canonical


def nickname_for_task(
    task: Mapping[str, Any], *, config_dir: str | Path | None = None
) -> str:
    """Derive the canonical roster nickname (with effort when applicable) for a legacy task without target_snapshot."""
    cli = str(task.get("cli") or "").strip().lower()
    if cli not in ("codex", "agy"):
        raise ClaudeForbiddenError(
            f"Follow-up is forbidden for task CLI {cli!r}: Claude tasks cannot be launched or resumed"
        )

    raw_model = str(task.get("model") or "").strip()
    if is_claude_forbidden_name(raw_model, config_dir=config_dir):
        raise ClaudeForbiddenError(
            f"Follow-up is forbidden for Claude model {raw_model!r}"
        )

    entries, by_alias, defaults = _load_roster_state(config_dir=config_dir)

    raw_nick = str(task.get("target_nickname") or "").strip().lower()
    if raw_nick:
        try:
            resolved = resolve_target(raw_nick, config_dir=config_dir)
            if resolved["kind"] == "launch" and resolved["cli"] == cli:
                return raw_nick
        except ValueError:
            pass

    model_lower = raw_model.lower()
    raw_effort = str(task.get("effort") or "").strip().lower()
    launch_entries = [
        e for e in entries if e.kind == "launch" and not e.never_launch and e.cli == cli
    ]

    if model_lower:
        # 1. Exact modelsByEffort match
        for entry in launch_entries:
            if entry.models_by_effort:
                for eff_key, eff_model in entry.models_by_effort.items():
                    if eff_model.strip().lower() == model_lower:
                        return _format_with_effort(entry, raw_effort, eff_key)

        # 2. Exact entry.model match
        for entry in launch_entries:
            if entry.model and entry.model.strip().lower() == model_lower:
                return _format_with_effort(entry, raw_effort)

        # 3. modelResolver family / fallback match
        for entry in launch_entries:
            mr = entry.model_resolver
            if isinstance(mr, Mapping) and mr.get("type") == "latestCachedFamily":
                fam = str(mr.get("family") or "").strip().lower()
                fb = str(mr.get("fallback") or "").strip().lower()
                if fb and model_lower == fb:
                    return _format_with_effort(entry, raw_effort)
                if fam and re.match(
                    rf"^gpt-(\d+)(?:\.(\d+))?-{re.escape(fam)}$",
                    model_lower,
                    re.IGNORECASE,
                ):
                    return _format_with_effort(entry, raw_effort)

        # 4. Token match on canonical or aliases
        for entry in launch_entries:
            for tok in (entry.canonical, *entry.aliases):
                tl = tok.strip().lower()
                if tl and re.search(
                    rf"(?:^|[-_\s]){re.escape(tl)}(?:$|[-_\s(])", model_lower
                ):
                    return _format_with_effort(entry, raw_effort)

    # 5. Fallback to configured roster default for CLI
    cli_defs = defaults.get(cli) if isinstance(defaults.get(cli), Mapping) else {}
    for role_key in ("worker", "commander", "subordinate", "reviewer"):
        d_spec = cli_defs.get(role_key)
        d_target = (
            d_spec
            if isinstance(d_spec, str)
            else (d_spec.get("target") if isinstance(d_spec, Mapping) else None)
        )
        if isinstance(d_target, str) and d_target.strip():
            d_entry = by_alias.get(d_target.strip().lower())
            if d_entry is not None and d_entry.kind == "launch" and d_entry.cli == cli:
                return _format_with_effort(d_entry, raw_effort)

    if launch_entries:
        return _format_with_effort(launch_entries[0], raw_effort)

    raise ValueError(f"No launch target configured in roster for CLI {cli!r}")
