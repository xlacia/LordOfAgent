"""Optional, explicit-request installer for generic LordOfAgent skill templates (R4 + Phase C).

Install-missing-only semantics: existing modified skill files are never overwritten;
instead, unified diffs are returned so the user can merge changes manually.
"""

from __future__ import annotations

from datetime import datetime, timezone
import difflib
import hashlib
import json
import os
from pathlib import Path
from typing import Any, Callable, Mapping

from .config import resolve_config_dir
from .execution import resolve_real_home
from .platform import get_platform
from .policy import (
    PolicyMutationForbiddenError,
    build_skills_install_digests,
    compute_content_digest,
    compute_operation_digest,
    normalize_digest_path,
    resolve_caller,
)
from .state import atomic_remove, atomic_write_bytes, atomic_write_json

SKILL_TEMPLATE_NAMES: tuple[str, ...] = (
    "commander",
    "delegate-to-others",
    "read-conversation",
    "roundtable",
)
SKILLS_INSTALL_FILENAME = "skills-install.json"
SKILLS_INSTALL_SCHEMA_VERSION = 1
_FILE_ATTRIBUTE_REPARSE_POINT = 0x400


def _is_reparse_or_symlink(path: Path) -> bool:
    try:
        if path.is_symlink():
            return True
        st = os.lstat(str(path))
    except OSError:
        return False
    return bool(getattr(st, "st_file_attributes", 0) & _FILE_ATTRIBUTE_REPARSE_POINT)


def _assert_not_reparse_chain(root_dir: Path, target_path: Path) -> None:
    cur = target_path
    root_norm = os.path.normcase(os.path.abspath(str(root_dir))).rstrip("\\/")
    while True:
        if _is_reparse_or_symlink(cur):
            raise ValueError(f"Refusing symlink/reparse point in skills destination: {cur}")
        cur_norm = os.path.normcase(os.path.abspath(str(cur))).rstrip("\\/")
        if cur_norm == root_norm or cur.parent == cur:
            break
        cur = cur.parent


def resolve_skills_source_dir(explicit_source: str | Path | None = None) -> Path:
    """Resolve bundled generic skills/ directory from explicit path, checkout, or VSIX layout."""
    if explicit_source is not None and str(explicit_source).strip():
        cand = Path(str(explicit_source).strip()).expanduser().resolve()
        if not cand.is_dir():
            raise ValueError(f"Skills source directory does not exist: {cand}")
        return cand

    pkg_parents = Path(__file__).resolve().parents
    candidates: list[Path] = []
    if len(pkg_parents) >= 3:
        candidates.append(pkg_parents[2] / "skills")
    if len(pkg_parents) >= 4:
        candidates.append(pkg_parents[3] / "skills")

    for cand in candidates:
        if cand.is_dir() and all(
            (cand / name / "SKILL.md").is_file() for name in SKILL_TEMPLATE_NAMES
        ):
            return cand
    for cand in candidates:
        if cand.is_dir():
            return cand

    raise ValueError(
        "Bundled generic skills directory was not found; pass --source <skills_dir>."
    )


def resolve_skills_dest_dir(
    explicit_dest: str | Path | None = None,
    *,
    env: Mapping[str, str] | None = None,
) -> Path:
    """Resolve default user skills destination (<known_user_profile>/.agents/skills)."""
    if explicit_dest is not None and str(explicit_dest).strip():
        return Path(str(explicit_dest).strip()).expanduser().resolve()
    em = os.environ if env is None else env
    try:
        home_dir = get_platform().known_user_profile().resolve()
    except (NotImplementedError, OSError):
        home_dir = resolve_real_home(em)
    return home_dir / ".agents" / "skills"


def _collect_skill_files(source_dir: Path) -> list[tuple[str, Path]]:
    """Collect regular template files for the managed generic skills."""
    collected: list[tuple[str, Path]] = []
    for skill_name in SKILL_TEMPLATE_NAMES:
        skill_dir = source_dir / skill_name
        if not skill_dir.is_dir() or _is_reparse_or_symlink(skill_dir):
            raise ValueError(
                f"Skills source directory is missing template folder {skill_name!r}: {skill_dir}"
            )
        skill_md = skill_dir / "SKILL.md"
        if not skill_md.is_file() or _is_reparse_or_symlink(skill_md):
            raise ValueError(f"Missing skill template file: {skill_md}")
        for item in sorted(skill_dir.rglob("*")):
            rel_parts = item.relative_to(source_dir).parts
            if any(part == "__pycache__" or part.startswith(".") for part in rel_parts):
                continue
            if _is_reparse_or_symlink(item):
                raise ValueError(f"Refusing symlink/reparse skill source file: {item}")
            if item.is_file():
                collected.append((item.relative_to(source_dir).as_posix(), item))
    if not collected:
        raise ValueError(f"No skill template files found under {source_dir}")
    return collected


def plan_skills_install(
    *,
    dest: str | Path | None = None,
    source: str | Path | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Compute exact dry-run inventory for installing missing skills and diffing existing ones (R4)."""
    em = os.environ if env is None else env
    source_dir = resolve_skills_source_dir(source)
    dest_dir = resolve_skills_dest_dir(dest, env=em)
    if _is_reparse_or_symlink(dest_dir):
        raise ValueError(f"Refusing symlink/reparse skills destination directory: {dest_dir}")
    template_files = _collect_skill_files(source_dir)

    to_create: list[dict[str, Any]] = []
    unchanged: list[dict[str, Any]] = []
    skipped_existing: list[dict[str, Any]] = []
    diffs: list[dict[str, Any]] = []

    for rel_path, src_path in template_files:
        tgt_path = dest_dir / Path(rel_path)
        _assert_not_reparse_chain(dest_dir, tgt_path)
        src_bytes = src_path.read_bytes()
        src_sha = hashlib.sha256(src_bytes).hexdigest()
        if not os.path.lexists(str(tgt_path)):
            to_create.append(
                {
                    "rel_path": rel_path,
                    "path": str(tgt_path),
                    "source_sha256": src_sha,
                    "size_bytes": len(src_bytes),
                }
            )
        elif tgt_path.is_file():
            dst_bytes = tgt_path.read_bytes()
            dst_sha = hashlib.sha256(dst_bytes).hexdigest()
            if dst_sha == src_sha:
                unchanged.append(
                    {
                        "rel_path": rel_path,
                        "path": str(tgt_path),
                        "sha256": dst_sha,
                    }
                )
            else:
                src_lines = src_bytes.decode("utf-8", errors="replace").splitlines(keepends=True)
                dst_lines = dst_bytes.decode("utf-8", errors="replace").splitlines(keepends=True)
                diff_text = "".join(
                    difflib.unified_diff(
                        dst_lines,
                        src_lines,
                        fromfile=f"existing/{rel_path}",
                        tofile=f"bundled/{rel_path}",
                    )
                )
                entry = {
                    "rel_path": rel_path,
                    "path": str(tgt_path),
                    "existing_sha256": dst_sha,
                    "source_sha256": src_sha,
                    "diff": diff_text,
                }
                skipped_existing.append(entry)
                diffs.append({"rel_path": rel_path, "path": str(tgt_path), "diff": diff_text})
        else:
            skipped_existing.append(
                {
                    "rel_path": rel_path,
                    "path": str(tgt_path),
                    "existing_sha256": None,
                    "source_sha256": src_sha,
                    "diff": f"# Existing non-file entry at {tgt_path}; skipped.\n",
                }
            )

    cfg_dir_eff = resolve_config_dir(config_dir)
    inventory_digest = compute_operation_digest(
        action="skills_install_plan",
        destination=normalize_digest_path(dest_dir),
        resources={
            "config_dir": normalize_digest_path(cfg_dir_eff),
            "dest_dir": normalize_digest_path(dest_dir),
            "source_dir": normalize_digest_path(source_dir),
            "to_create": [
                {"rel_path": e["rel_path"], "sha256": e["source_sha256"]} for e in to_create
            ],
            "unchanged": [
                {"rel_path": e["rel_path"], "sha256": e["sha256"]} for e in unchanged
            ],
            "skipped_existing": [
                {
                    "rel_path": e["rel_path"],
                    "existing_sha256": e.get("existing_sha256"),
                    "source_sha256": e.get("source_sha256"),
                }
                for e in skipped_existing
            ],
        },
    )

    return {
        "ok": True,
        "dest_dir": str(dest_dir),
        "source_dir": str(source_dir),
        "config_dir": str(cfg_dir_eff),
        "to_create": to_create,
        "unchanged": unchanged,
        "skipped_existing": skipped_existing,
        "diffs": diffs,
        "existing_files": [e["path"] for e in (*unchanged, *skipped_existing)],
        "inventory_digest": inventory_digest,
    }


def install_skills(
    *,
    dest: str | Path | None = None,
    source: str | Path | None = None,
    force: bool = False,
    dry_run: bool = False,
    expected_inventory_digest: str | None = None,
    config_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    state: dict[str, Any] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], list[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
) -> dict[str, Any]:
    """Install missing generic skill templates on explicit human request; never auto-overwrite existing files."""
    em = os.environ if env is None else env
    plan = plan_skills_install(
        dest=dest,
        source=source,
        config_dir=config_dir,
        env=em,
    )
    if dry_run:
        return {
            **plan,
            "dry_run": True,
            "applied": False,
            "files_written": 0,
            "written_files": [],
        }

    cfg_dir_eff = resolve_config_dir(config_dir)
    raw_dest_arg = str(dest).strip() if dest is not None and str(dest).strip() else "default"
    raw_source_arg = str(source).strip() if source is not None and str(source).strip() else "default"
    auth_inv_digest = (
        expected_inventory_digest.strip()
        if isinstance(expected_inventory_digest, str) and expected_inventory_digest.strip()
        else plan["inventory_digest"]
    )
    auth_target, digest, op_digest = build_skills_install_digests(
        dest_dir=plan["dest_dir"],
        source_dir=plan["source_dir"],
        force=bool(force),
        config_dir=cfg_dir_eff,
        inventory_digest=auth_inv_digest,
        raw_dest_arg=raw_dest_arg,
        raw_source_arg=raw_source_arg,
    )
    caller_ident = resolve_caller(
        action="skills_install",
        target=auth_target,
        content_digest=digest,
        operation_digest=op_digest,
        env=em,
        state=state,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
    )
    if caller_ident.caller != "human":
        raise PolicyMutationForbiddenError(
            f"Only human callers may install skill templates (resolved caller={caller_ident.caller!r}, source={caller_ident.source!r})",
            details={"caller_identity": caller_ident.to_dict()},
        )

    if (
        isinstance(expected_inventory_digest, str)
        and expected_inventory_digest.strip()
        and expected_inventory_digest.strip() != plan["inventory_digest"]
    ):
        return {
            "ok": False,
            "error": "inventory_changed",
            "message": "Skills destination changed since preview; re-run preview before installing.",
            "expected_inventory_digest": expected_inventory_digest.strip(),
            "current_inventory_digest": plan["inventory_digest"],
            "dest_dir": plan["dest_dir"],
            "source_dir": plan["source_dir"],
            "caller_identity": caller_ident.to_dict(),
        }

    dest_dir = Path(plan["dest_dir"])
    source_dir = Path(plan["source_dir"])
    to_create = list(plan["to_create"])
    skipped_existing = list(plan["skipped_existing"])
    unchanged = list(plan["unchanged"])
    diffs = list(plan["diffs"])

    # Phase C: Skill auto-overwrite is removed; install missing files only, show diff for existing modified files.
    if not to_create and skipped_existing:
        return {
            "ok": False,
            "error": "skill_exists_manual_diff_only",
            "message": (
                f"Existing modified skill file(s) under {dest_dir} were not overwritten; "
                "inspect the returned diffs to merge manually."
            ),
            "existing_files": [e["path"] for e in skipped_existing],
            "skipped_existing": skipped_existing,
            "unchanged": unchanged,
            "diffs": diffs,
            "files_written": 0,
            "written_files": [],
            "backup_dir": None,
            "backup_files": [],
            "dest_dir": str(dest_dir),
            "source_dir": str(source_dir),
            "inventory_digest": plan["inventory_digest"],
            "caller_identity": caller_ident.to_dict(),
        }

    written_files: list[str] = []
    newly_written_paths: list[Path] = []
    manifest_entries: list[dict[str, Any]] = []
    for entry in to_create:
        rel_path = entry["rel_path"]
        src_path = source_dir / Path(rel_path)
        tgt_path = dest_dir / Path(rel_path)
        _assert_not_reparse_chain(dest_dir, tgt_path)
        raw = src_path.read_bytes()
        atomic_write_bytes(tgt_path, raw)
        written_files.append(str(tgt_path))
        newly_written_paths.append(tgt_path)
        manifest_entries.append(
            {
                "rel_path": rel_path,
                "path": str(tgt_path),
                "sha256": hashlib.sha256(raw).hexdigest(),
            }
        )
    # Preserve existing unchanged owned entries in manifest
    for entry in unchanged:
        manifest_entries.append(
            {
                "rel_path": entry["rel_path"],
                "path": entry["path"],
                "sha256": entry["sha256"],
            }
        )

    manifest_path = cfg_dir_eff / SKILLS_INSTALL_FILENAME
    prev_records: list[dict[str, Any]] = []
    if manifest_path.is_file():
        try:
            prev_obj = json.loads(manifest_path.read_text(encoding="utf-8-sig"))
            if isinstance(prev_obj, dict) and isinstance(prev_obj.get("installations"), list):
                prev_records = [
                    r for r in prev_obj["installations"] if isinstance(r, dict)
                ]
        except (OSError, json.JSONDecodeError):
            prev_records = []
    dest_norm = os.path.normcase(os.path.abspath(str(dest_dir)))
    now_iso = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    updated_records = [
        r
        for r in prev_records
        if os.path.normcase(os.path.abspath(str(r.get("dest_dir") or ""))) != dest_norm
    ]
    if manifest_entries:
        updated_records.append(
            {
                "dest_dir": str(dest_dir),
                "installed_at": now_iso,
                "files": manifest_entries,
            }
        )
    try:
        atomic_write_json(
            manifest_path,
            {
                "schemaVersion": SKILLS_INSTALL_SCHEMA_VERSION,
                "updated_at": now_iso,
                "installations": updated_records,
            },
        )
    except OSError as exc:
        # R4: Never swallow manifest write failures — attempt rollback & report honest partial failure
        rolled_back: list[str] = []
        residual: list[str] = []
        for wp in newly_written_paths:
            try:
                if wp.is_file():
                    wp.unlink()
                    rolled_back.append(str(wp))
                    if wp.parent.is_dir() and not any(wp.parent.iterdir()):
                        wp.parent.rmdir()
            except OSError:
                residual.append(str(wp))
        return {
            "ok": False,
            "partial": bool(residual),
            "error": "manifest_write_failed",
            "message": f"Failed to write {manifest_path}: {exc}",
            "manifest_path": str(manifest_path),
            "rolled_back_files": rolled_back,
            "residual_files": residual,
            "files_written": len(residual),
            "written_files": residual,
            "dest_dir": str(dest_dir),
            "source_dir": str(source_dir),
            "caller_identity": caller_ident.to_dict(),
        }

    return {
        "ok": True,
        "installed": True,
        "forced": False,
        "files_written": len(written_files),
        "written_files": written_files,
        "skipped_existing": skipped_existing,
        "unchanged": unchanged,
        "diffs": diffs,
        "manifest_path": str(manifest_path),
        "backup_dir": None,
        "backup_files": [],
        "dest_dir": str(dest_dir),
        "source_dir": str(source_dir),
        "inventory_digest": plan["inventory_digest"],
        "caller_identity": caller_ident.to_dict(),
    }


def list_installed_skills(
    *,
    config_dir: str | Path | None = None,
    dest: str | Path | None = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Inventory LoA-managed skill installations across current and previously recorded dests."""
    em = os.environ if env is None else env
    cfg_dir = resolve_config_dir(config_dir)
    manifest_path = cfg_dir / SKILLS_INSTALL_FILENAME
    installations: list[dict[str, Any]] = []
    if manifest_path.is_file():
        try:
            obj = json.loads(manifest_path.read_text(encoding="utf-8-sig"))
            if isinstance(obj, dict) and isinstance(obj.get("installations"), list):
                installations = [r for r in obj["installations"] if isinstance(r, dict)]
        except (OSError, json.JSONDecodeError):
            installations = []

    items: list[dict[str, Any]] = []
    seen_paths: set[str] = set()
    for inst in installations:
        for fentry in inst.get("files") or []:
            if not isinstance(fentry, dict):
                continue
            fpath = Path(str(fentry.get("path") or ""))
            if not str(fpath):
                continue
            key = os.path.normcase(os.path.abspath(str(fpath)))
            if key in seen_paths:
                continue
            seen_paths.add(key)
            exists = fpath.is_file() and not _is_reparse_or_symlink(fpath)
            expected_sha = str(fentry.get("sha256") or "")
            actual_sha = (
                hashlib.sha256(fpath.read_bytes()).hexdigest() if exists else None
            )
            items.append(
                {
                    "path": str(fpath),
                    "dest_dir": str(inst.get("dest_dir") or fpath.parent.parent),
                    "rel_path": str(fentry.get("rel_path") or fpath.name),
                    "exists": exists,
                    "owned": True,
                    "modified": bool(exists and expected_sha and actual_sha != expected_sha),
                }
            )

    cur_dest = resolve_skills_dest_dir(dest, env=em)
    for name in SKILL_TEMPLATE_NAMES:
        cand = cur_dest / name / "SKILL.md"
        key = os.path.normcase(os.path.abspath(str(cand)))
        if key not in seen_paths and cand.is_file() and not _is_reparse_or_symlink(cand):
            seen_paths.add(key)
            items.append(
                {
                    "path": str(cand),
                    "dest_dir": str(cur_dest),
                    "rel_path": f"{name}/SKILL.md",
                    "exists": True,
                    "owned": False,
                    "modified": False,
                }
            )

    return {
        "ok": True,
        "manifest_path": str(manifest_path),
        "manifest_exists": manifest_path.is_file(),
        "items": items,
    }


def remove_skills(
    *,
    config_dir: str | Path | None = None,
    dest: str | Path | None = None,
    dry_run: bool = False,
    env: Mapping[str, str] | None = None,
    state: dict[str, Any] | None = None,
    proc_map: Mapping[int, tuple[int, str]] | None = None,
    get_ancestors: Callable[[], list[int]] | None = None,
    cmdline_fn: Callable[[int], str | None] | None = None,
    ui_verify_fn: Callable[..., dict[str, Any] | None] | None = None,
) -> dict[str, Any]:
    """Safely remove unmodified manifest-owned LoA skill files across all recorded destinations."""
    em = os.environ if env is None else env
    inv = list_installed_skills(config_dir=config_dir, dest=dest, env=em)
    removable = [it for it in inv["items"] if it["owned"] and it["exists"] and not it["modified"]]
    skipped_modified = [it for it in inv["items"] if it["owned"] and it["exists"] and it["modified"]]
    skipped_unowned = [it for it in inv["items"] if not it["owned"] and it["exists"]]

    if dry_run:
        return {
            "ok": True,
            "dry_run": True,
            "removed": removable,
            "skipped_modified": skipped_modified,
            "skipped_unowned": skipped_unowned,
            "files_removed": 0,
        }

    digest = compute_content_digest(["skills_remove", str(len(removable))])
    op_digest = compute_operation_digest(
        action="skills_remove",
        destination="skills",
        resources={"paths": [it["path"] for it in removable]},
    )
    caller_ident = resolve_caller(
        action="skills_remove",
        target="skills",
        content_digest=digest,
        operation_digest=op_digest,
        env=em,
        state=state,
        proc_map=proc_map,
        get_ancestors=get_ancestors,
        cmdline_fn=cmdline_fn,
        ui_verify_fn=ui_verify_fn,
    )
    if caller_ident.caller != "human":
        raise PolicyMutationForbiddenError(
            f"Only human callers may remove skill templates (caller={caller_ident.caller!r})",
            details={"caller_identity": caller_ident.to_dict()},
        )

    removed_paths: list[str] = []
    for it in removable:
        p = Path(it["path"])
        if p.is_file() and not _is_reparse_or_symlink(p):
            p.unlink()
            removed_paths.append(str(p))
            try:
                if p.parent.is_dir() and not _is_reparse_or_symlink(p.parent) and not any(p.parent.iterdir()):
                    p.parent.rmdir()
            except OSError:
                pass

    manifest_path = Path(inv["manifest_path"])
    if manifest_path.is_file() and not skipped_modified:
        atomic_remove(manifest_path)

    return {
        "ok": True,
        "dry_run": False,
        "removed": removed_paths,
        "skipped_modified": [it["path"] for it in skipped_modified],
        "skipped_unowned": [it["path"] for it in skipped_unowned],
        "files_removed": len(removed_paths),
        "caller_identity": caller_ident.to_dict(),
    }
