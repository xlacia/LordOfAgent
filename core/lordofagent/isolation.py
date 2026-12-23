"""Per-round isolated working tree support (git worktree or snapshot copy)."""

from __future__ import annotations

import copy
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import tempfile
from typing import Any, Mapping

from .schema import ACTIVE_TASK_STATUSES, utc_now_iso
from .state import StateStore

_GIT_TIMEOUT_S = 15
_WINDOWS_REPARSE_ATTR = 0x0400

DEFAULT_EXCLUDED_DIR_NAMES = frozenset(
    {
        ".work",
        ".git",
        "node_modules",
        ".venv",
        "__pycache__",
        ".pytest_cache",
        ".mypy_cache",
    }
)

DEFAULT_EXCLUDED_REL_PREFIXES: tuple[tuple[str, ...], ...] = (
    ("tmp", "loa_tasks"),
    ("tmp", "loa_isolated"),
)


def _subprocess_creationflags() -> int:
    return getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0


def _is_link_or_reparse(path: Path) -> bool:
    """Return True for symlinks and Windows NTFS junctions/reparse points."""
    try:
        st = os.lstat(path)
    except OSError:
        return False
    if stat.S_ISLNK(st.st_mode):
        return True
    attrs = getattr(st, "st_file_attributes", 0)
    if attrs & _WINDOWS_REPARSE_ATTR:
        return True
    return False


def _is_excluded_rel_parts(parts: tuple[str, ...]) -> bool:
    if not parts:
        return False
    for part in parts:
        if part in DEFAULT_EXCLUDED_DIR_NAMES:
            return True
    for pref in DEFAULT_EXCLUDED_REL_PREFIXES:
        if len(parts) >= len(pref) and parts[: len(pref)] == pref:
            return True
    return False


def _sha256_file(path: Path) -> tuple[str, int]:
    h = hashlib.sha256()
    size = 0
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            h.update(chunk)
            size += len(chunk)
    return h.hexdigest(), size


def _scan_tree_manifest(root: Path) -> tuple[dict[str, dict[str, Any]], int]:
    """Scan regular non-excluded files under root without following symlinks/junctions."""
    manifest: dict[str, dict[str, Any]] = {}
    skipped_links = 0
    root = root.resolve()

    def _walk(cur: Path, rel_parts: tuple[str, ...]) -> None:
        nonlocal skipped_links
        try:
            entries = sorted(os.scandir(cur), key=lambda e: e.name)
        except OSError:
            return
        for entry in entries:
            name = entry.name
            child_parts = (*rel_parts, name)
            if _is_excluded_rel_parts(child_parts):
                continue
            child_path = Path(entry.path)
            if _is_link_or_reparse(child_path):
                skipped_links += 1
                continue
            try:
                st = os.lstat(child_path)
            except OSError:
                continue
            if stat.S_ISDIR(st.st_mode):
                _walk(child_path, child_parts)
            elif stat.S_ISREG(st.st_mode):
                try:
                    digest, size = _sha256_file(child_path)
                except OSError:
                    continue
                rel_posix = "/".join(child_parts)
                manifest[rel_posix] = {"sha256": digest, "size": size}

    _walk(root, ())
    return manifest, skipped_links


def _copy_snapshot_tree(src: Path, dst: Path) -> tuple[dict[str, dict[str, Any]], int]:
    """Copy src into dst excluding generated/git/link paths and return destination manifest."""
    dst.mkdir(parents=True, exist_ok=True)
    manifest: dict[str, dict[str, Any]] = {}
    skipped_links = 0
    src = src.resolve()

    def _walk(cur_src: Path, cur_dst: Path, rel_parts: tuple[str, ...]) -> None:
        nonlocal skipped_links
        try:
            entries = sorted(os.scandir(cur_src), key=lambda e: e.name)
        except OSError:
            return
        for entry in entries:
            name = entry.name
            child_parts = (*rel_parts, name)
            if _is_excluded_rel_parts(child_parts):
                continue
            s_path = Path(entry.path)
            if _is_link_or_reparse(s_path):
                skipped_links += 1
                continue
            try:
                st = os.lstat(s_path)
            except OSError:
                continue
            d_path = cur_dst / name
            if stat.S_ISDIR(st.st_mode):
                d_path.mkdir(parents=True, exist_ok=True)
                _walk(s_path, d_path, child_parts)
            elif stat.S_ISREG(st.st_mode):
                d_path.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(s_path, d_path)
                digest, size = _sha256_file(d_path)
                manifest["/".join(child_parts)] = {"sha256": digest, "size": size}

    _walk(src, dst, ())
    return manifest, skipped_links


def _run_git(args: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=_GIT_TIMEOUT_S,
        check=False,
        creationflags=_subprocess_creationflags(),
    )


def _detect_git_repo(cwd: Path) -> tuple[Path, str] | None:
    """Return (git_toplevel, head_commit) if cwd is genuinely tracked inside a git repo with a valid HEAD."""
    try:
        top = _run_git(["rev-parse", "--show-toplevel"], cwd=cwd)
        if top.returncode != 0 or not top.stdout.strip():
            return None
        top_path = Path(top.stdout.strip()).resolve()
        head = _run_git(["rev-parse", "--verify", "HEAD"], cwd=cwd)
        if head.returncode != 0 or not head.stdout.strip():
            return None
        # If cwd is a nested folder ignored by or untracked in an unrelated ancestor git repo
        # (e.g., a standalone non-git project like LordOfAgent inside a parent repo), use snapshot_copy.
        if cwd.resolve() != top_path:
            ign = _run_git(["check-ignore", "-q", str(cwd.resolve())], cwd=top_path)
            if ign.returncode == 0:
                return None
            try:
                rel_sub = cwd.resolve().relative_to(top_path).as_posix()
            except ValueError:
                return None
            tracked = _run_git(["ls-files", "--", rel_sub], cwd=top_path)
            if tracked.returncode != 0 or not tracked.stdout.strip():
                return None
        return top_path, head.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None


def _overlay_git_dirty_state(src_git_root: Path, dst_worktree: Path) -> int:
    """Overlay uncommitted modifications/untracked files/deletions from src_git_root onto dst_worktree."""
    skipped_links = 0
    try:
        proc = subprocess.run(
            ["git", "status", "--porcelain=v1", "-z", "-uall"],
            cwd=str(src_git_root),
            capture_output=True,
            timeout=_GIT_TIMEOUT_S,
            check=False,
            creationflags=_subprocess_creationflags(),
        )
    except (OSError, subprocess.SubprocessError):
        return 0
    if proc.returncode != 0 or not proc.stdout:
        return 0

    tokens = proc.stdout.split(b"\x00")
    i = 0
    while i < len(tokens):
        raw = tokens[i]
        i += 1
        if len(raw) < 4:
            continue
        status = raw[:2].decode("ascii", errors="replace")
        rel_bytes = raw[3:]
        rel_str = rel_bytes.decode("utf-8", errors="surrogateescape")
        # Renames/copies consume an additional NUL-terminated original path entry.
        if status[0] in ("R", "C") or status[1] in ("R", "C"):
            if i < len(tokens):
                orig_rel = tokens[i].decode("utf-8", errors="surrogateescape")
                i += 1
                orig_parts = tuple(p for p in orig_rel.replace("\\", "/").split("/") if p)
                if orig_parts and not _is_excluded_rel_parts(orig_parts):
                    orig_dst = dst_worktree.joinpath(*orig_parts)
                    if orig_dst.exists() and not _is_link_or_reparse(orig_dst) and orig_dst.is_file():
                        try:
                            orig_dst.unlink()
                        except OSError:
                            pass

        rel_parts = tuple(p for p in rel_str.replace("\\", "/").split("/") if p)
        if not rel_parts or _is_excluded_rel_parts(rel_parts):
            continue
        src_path = src_git_root.joinpath(*rel_parts)
        dst_path = dst_worktree.joinpath(*rel_parts)
        if _is_link_or_reparse(src_path):
            skipped_links += 1
            continue
        if "D" in status or not src_path.exists():
            if dst_path.exists() and not _is_link_or_reparse(dst_path) and dst_path.is_file():
                try:
                    dst_path.unlink()
                except OSError:
                    pass
        elif src_path.is_file():
            dst_path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src_path, dst_path)
    return skipped_links


def _write_json_atomic(path: Path, payload: Mapping[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(payload, fh, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp_path, path)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _read_manifest_files(path_str: str | None) -> dict[str, dict[str, Any]]:
    if not path_str:
        return {}
    p = Path(path_str)
    if not p.is_file():
        return {}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    files = data.get("files") if isinstance(data, Mapping) else None
    return dict(files) if isinstance(files, Mapping) else {}


def prepare_isolated_tree(
    source_cwd: str | Path,
    task_id: str,
    *,
    base_cwd: str | Path | None = None,
    isolation_root: str | Path | None = None,
    root_baseline_manifest_path: str | Path | None = None,
) -> dict[str, Any]:
    """Create a fresh isolated working tree (git worktree or snapshot copy) for a single round."""
    clean_tid = str(task_id or "").strip()
    if not clean_tid or any(ch in clean_tid for ch in ("/", "\\", "..")):
        raise ValueError(f"Invalid task_id for isolation: {task_id!r}")

    src_path = Path(source_cwd).expanduser().resolve()
    if not src_path.is_dir():
        raise ValueError(f"Source directory does not exist: {source_cwd}")
    base_path = Path(base_cwd).expanduser().resolve() if base_cwd is not None else src_path
    if not base_path.is_dir():
        raise ValueError(f"Base directory does not exist: {base_cwd}")

    src_git = _detect_git_repo(src_path)
    base_git = _detect_git_repo(base_path)

    mode = "snapshot_copy"
    base_commit: str | None = None
    worktree_root: Path | None = None
    isolated_cwd: Path
    skipped_links = 0

    if src_git is not None and base_git is not None:
        src_git_root, src_head = src_git
        base_git_root, _base_head = base_git
        iso_root = (
            Path(isolation_root).expanduser().resolve()
            if isolation_root is not None
            else (base_git_root / ".work" / "loa_isolated")
        )
        iso_root.mkdir(parents=True, exist_ok=True)
        wt_path = iso_root / clean_tid
        if wt_path.exists():
            raise FileExistsError(f"Isolated worktree destination already exists: {wt_path}")

        add_res = _run_git(
            ["worktree", "add", "--detach", str(wt_path), src_head],
            cwd=base_git_root,
        )
        if add_res.returncode == 0 and wt_path.is_dir():
            mode = "git_worktree"
            base_commit = src_head
            worktree_root = wt_path.resolve()
            skipped_links = _overlay_git_dirty_state(src_git_root, worktree_root)
            try:
                rel_sub = src_path.relative_to(src_git_root)
            except ValueError:
                rel_sub = Path()
            isolated_cwd = (worktree_root / rel_sub).resolve()
            isolated_cwd.mkdir(parents=True, exist_ok=True)
            round_manifest, scan_skipped = _scan_tree_manifest(isolated_cwd)
            skipped_links += scan_skipped
        else:
            # Fall back to snapshot copy if git worktree add failed for any reason
            if wt_path.exists():
                shutil.rmtree(wt_path, ignore_errors=True)
            iso_root = (
                Path(isolation_root).expanduser().resolve()
                if isolation_root is not None
                else (base_path / ".work" / "loa_isolated")
            )
            iso_root.mkdir(parents=True, exist_ok=True)
            isolated_cwd = (iso_root / clean_tid).resolve()
            round_manifest, skipped_links = _copy_snapshot_tree(src_path, isolated_cwd)
    else:
        iso_root = (
            Path(isolation_root).expanduser().resolve()
            if isolation_root is not None
            else (base_path / ".work" / "loa_isolated")
        )
        iso_root.mkdir(parents=True, exist_ok=True)
        isolated_cwd = (iso_root / clean_tid).resolve()
        if isolated_cwd.exists():
            raise FileExistsError(f"Isolated snapshot destination already exists: {isolated_cwd}")
        round_manifest, skipped_links = _copy_snapshot_tree(src_path, isolated_cwd)

    now = utc_now_iso()
    round_manifest_path = iso_root / f"{clean_tid}.baseline.json"
    _write_json_atomic(
        round_manifest_path,
        {
            "schema_version": 1,
            "task_id": clean_tid,
            "mode": mode,
            "source_cwd": str(src_path),
            "base_cwd": str(base_path),
            "isolated_cwd": str(isolated_cwd),
            "created_at": now,
            "files": round_manifest,
        },
    )

    eff_root_manifest = (
        str(Path(root_baseline_manifest_path).expanduser().resolve())
        if root_baseline_manifest_path is not None and str(root_baseline_manifest_path).strip()
        else str(round_manifest_path)
    )

    return {
        "enabled": True,
        "mode": mode,
        "base_cwd": str(base_path),
        "source_cwd": str(src_path),
        "isolated_cwd": str(isolated_cwd),
        "worktree_root": str(worktree_root) if worktree_root is not None else None,
        "base_commit": base_commit,
        "baseline_manifest_path": str(round_manifest_path),
        "root_baseline_manifest_path": eff_root_manifest,
        "skipped_links": skipped_links,
        "created_at": now,
        "merged_at": None,
        "merged_target_cwd": None,
    }


def _safe_target_file(target_root: Path, rel_posix: str) -> Path:
    parts = [p for p in rel_posix.split("/") if p]
    if not parts or any(p in (".", "..") for p in parts):
        raise ValueError(f"Unsafe relative path in isolated tree: {rel_posix!r}")
    candidate = target_root.joinpath(*parts)
    # Check ancestor components for links/junctions
    cur = target_root
    for part in parts[:-1]:
        cur = cur / part
        if cur.exists() and _is_link_or_reparse(cur):
            raise ValueError(f"Refusing to traverse symlink/junction in target: {cur}")
    if candidate.exists() and _is_link_or_reparse(candidate):
        raise ValueError(f"Refusing to overwrite symlink/junction in target: {candidate}")
    try:
        candidate.resolve().relative_to(target_root.resolve())
    except ValueError as exc:
        raise ValueError(f"Path escapes target directory: {rel_posix!r}") from exc
    return candidate


def _atomic_copy_file(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{dst.name}.", suffix=".tmp", dir=str(dst.parent))
    tmp_path = Path(tmp_name)
    try:
        os.close(fd)
        shutil.copy2(src, tmp_path)
        os.replace(tmp_path, dst)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def merge_isolated_tree(
    store: StateStore,
    *,
    task_id: str,
    target_cwd: str | Path | None = None,
    dry_run: bool = True,
    force: bool = False,
) -> tuple[int, dict[str, Any]]:
    """Explicitly preview (dry_run=True) or apply (dry_run=False) changes from an isolated round tree."""
    from .tasks import resolve_work_or_round_id

    clean_tid = str(task_id or "").strip()
    if not clean_tid:
        raise ValueError("task_id must not be empty")

    state = store.load()
    wid, work, resolved_rid, task = resolve_work_or_round_id(state, clean_tid)
    if work is not None and clean_tid == wid:
        tasks = state.get("tasks", {})
        rounds = [
            tasks[r]
            for r in (work.get("round_ids") or [])
            if isinstance(tasks.get(r), Mapping) and not tasks[r].get("cascade_cancelled")
        ]
        iso_rounds = [
            r for r in rounds if isinstance(r.get("isolation"), Mapping) and r["isolation"].get("enabled")
        ]
        if iso_rounds:
            task = iso_rounds[-1]
            resolved_rid = str(task.get("task_id") or resolved_rid)

    if not isinstance(task, Mapping):
        return (
            2,
            {
                "ok": False,
                "error": "task_not_found",
                "task_id": clean_tid,
                "message": f"Task or work not found: {clean_tid}",
            },
        )

    eff_rid = str(task.get("task_id") or resolved_rid or clean_tid)
    iso = task.get("isolation")
    if not isinstance(iso, Mapping) or not iso.get("enabled"):
        return (
            2,
            {
                "ok": False,
                "error": "not_isolated",
                "task_id": eff_rid,
                "message": f"Task {eff_rid} was not run with per-round isolation",
            },
        )

    status = str(task.get("status") or "")
    if status in ACTIVE_TASK_STATUSES and not force:
        return (
            2,
            {
                "ok": False,
                "error": "round_still_active",
                "task_id": eff_rid,
                "status": status,
                "message": f"Round {eff_rid} is still {status!r}; finish or cancel it before merging",
            },
        )

    iso_cwd_raw = iso.get("isolated_cwd")
    if not isinstance(iso_cwd_raw, str) or not iso_cwd_raw.strip():
        return (
            2,
            {
                "ok": False,
                "error": "isolated_tree_missing",
                "task_id": eff_rid,
                "message": f"Isolated tree path is missing on task {eff_rid}",
            },
        )
    iso_cwd = Path(iso_cwd_raw).expanduser().resolve()
    if not iso_cwd.is_dir():
        return (
            2,
            {
                "ok": False,
                "error": "isolated_tree_missing",
                "task_id": eff_rid,
                "isolated_cwd": str(iso_cwd),
                "message": f"Isolated tree no longer exists: {iso_cwd}",
            },
        )

    tgt_raw = target_cwd if target_cwd is not None and str(target_cwd).strip() else iso.get("base_cwd")
    if not tgt_raw:
        return (
            2,
            {
                "ok": False,
                "error": "invalid_target_cwd",
                "task_id": eff_rid,
                "message": "Target directory could not be determined",
            },
        )
    tgt_cwd = Path(str(tgt_raw)).expanduser().resolve()
    if not tgt_cwd.is_dir():
        return (
            2,
            {
                "ok": False,
                "error": "invalid_target_cwd",
                "task_id": eff_rid,
                "target_cwd": str(tgt_cwd),
                "message": f"Target directory does not exist: {tgt_cwd}",
            },
        )

    root_manifest = _read_manifest_files(iso.get("root_baseline_manifest_path") or iso.get("baseline_manifest_path"))
    round_manifest = _read_manifest_files(iso.get("baseline_manifest_path"))
    iso_files, _ = _scan_tree_manifest(iso_cwd)
    tgt_files, _ = _scan_tree_manifest(tgt_cwd)

    all_paths = sorted(set(root_manifest) | set(round_manifest) | set(iso_files) | set(tgt_files))
    added: list[str] = []
    modified: list[str] = []
    deleted: list[str] = []
    conflicts: list[dict[str, Any]] = []

    for rel in all_paths:
        r_hash = root_manifest.get(rel, {}).get("sha256")
        rb_hash = round_manifest.get(rel, {}).get("sha256")
        i_hash = iso_files.get(rel, {}).get("sha256")
        t_hash = tgt_files.get(rel, {}).get("sha256")

        if i_hash == t_hash:
            continue
        # Only propagate paths that changed relative to root baseline (or round baseline)
        if i_hash == r_hash:
            continue

        target_unchanged = (t_hash == r_hash) or (t_hash == rb_hash)
        if not target_unchanged:
            conflicts.append(
                {
                    "path": rel,
                    "reason": "target_modified_since_baseline",
                    "baseline_sha256": r_hash,
                    "isolated_sha256": i_hash,
                    "target_sha256": t_hash,
                }
            )
            if not force:
                continue

        if i_hash is None:
            if t_hash is not None:
                deleted.append(rel)
        elif t_hash is None:
            added.append(rel)
        else:
            modified.append(rel)

    if conflicts and not force:
        return (
            3,
            {
                "ok": False,
                "error": "merge_conflict",
                "task_id": eff_rid,
                "work_id": wid,
                "dry_run": bool(dry_run),
                "isolated_cwd": str(iso_cwd),
                "target_cwd": str(tgt_cwd),
                "added": added,
                "modified": modified,
                "deleted": deleted,
                "conflicts": conflicts,
                "message": (
                    f"Merge conflict on {len(conflicts)} path(s) between {iso_cwd} and {tgt_cwd}; "
                    "re-run with --force to overwrite target changes."
                ),
            },
        )

    if dry_run:
        return (
            0,
            {
                "ok": True,
                "dry_run": True,
                "applied": False,
                "task_id": eff_rid,
                "work_id": wid,
                "mode": iso.get("mode"),
                "isolated_cwd": str(iso_cwd),
                "target_cwd": str(tgt_cwd),
                "added": added,
                "modified": modified,
                "deleted": deleted,
                "conflicts": conflicts,
            },
        )

    # Validate all target paths before mutating anything
    resolved_writes: list[tuple[Path, Path]] = []
    resolved_deletes: list[Path] = []
    for rel in (*added, *modified):
        src_f = iso_cwd.joinpath(*rel.split("/"))
        dst_f = _safe_target_file(tgt_cwd, rel)
        resolved_writes.append((src_f, dst_f))
    for rel in deleted:
        dst_f = _safe_target_file(tgt_cwd, rel)
        resolved_deletes.append(dst_f)

    for src_f, dst_f in resolved_writes:
        _atomic_copy_file(src_f, dst_f)
    for dst_f in resolved_deletes:
        if dst_f.is_file():
            dst_f.unlink()

    merged_at = utc_now_iso()
    summary = {
        "added_count": len(added),
        "modified_count": len(modified),
        "deleted_count": len(deleted),
        "forced": bool(force and conflicts),
    }

    def _record_merge(st: dict[str, Any]) -> None:
        trec = st.get("tasks", {}).get(eff_rid)
        if isinstance(trec, dict) and isinstance(trec.get("isolation"), dict):
            trec["isolation"]["merged_at"] = merged_at
            trec["isolation"]["merged_target_cwd"] = str(tgt_cwd)
            trec["isolation"]["merge_summary"] = copy.deepcopy(summary)
            trec["updated_at"] = merged_at

    store.mutate(_record_merge)

    return (
        0,
        {
            "ok": True,
            "dry_run": False,
            "applied": True,
            "task_id": eff_rid,
            "work_id": wid,
            "mode": iso.get("mode"),
            "isolated_cwd": str(iso_cwd),
            "target_cwd": str(tgt_cwd),
            "added": added,
            "modified": modified,
            "deleted": deleted,
            "conflicts": conflicts,
            "merged_at": merged_at,
        },
    )


def cleanup_isolated_tree(isolation: Mapping[str, Any]) -> dict[str, Any]:
    """Safely remove an isolated tree created by prepare_isolated_tree."""
    if not isinstance(isolation, Mapping) or not isolation.get("enabled"):
        return {"ok": True, "removed": False}
    mode = str(isolation.get("mode") or "")
    iso_cwd_raw = isolation.get("isolated_cwd")
    wt_root_raw = isolation.get("worktree_root")
    base_cwd_raw = isolation.get("base_cwd")
    target_dir = Path(str(wt_root_raw or iso_cwd_raw or "")).expanduser()
    if not str(target_dir).strip() or target_dir.parent.name != "loa_isolated":
        return {"ok": False, "error": "unowned_isolation_path", "path": str(target_dir)}

    removed = False
    if mode == "git_worktree" and base_cwd_raw:
        base_git = _detect_git_repo(Path(str(base_cwd_raw)))
        if base_git is not None and target_dir.exists():
            res = _run_git(["worktree", "remove", "--force", str(target_dir)], cwd=base_git[0])
            removed = res.returncode == 0 or not target_dir.exists()
    if target_dir.exists() and not _is_link_or_reparse(target_dir):
        shutil.rmtree(target_dir, ignore_errors=True)
        removed = not target_dir.exists()
    bm = isolation.get("baseline_manifest_path")
    if isinstance(bm, str) and bm.strip():
        bmp = Path(bm)
        if bmp.is_file() and bmp.parent.name == "loa_isolated":
            try:
                bmp.unlink()
            except OSError:
                pass
    return {"ok": True, "removed": removed, "path": str(target_dir)}
