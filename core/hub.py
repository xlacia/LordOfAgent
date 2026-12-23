#!/usr/bin/env python3
"""Top-level CLI wrapper for LordOfAgent core (`python core/hub.py ...`)."""

import os
import sys

_CORE_DIR = os.path.dirname(os.path.abspath(__file__))
if _CORE_DIR not in sys.path:
    sys.path.insert(0, _CORE_DIR)


def _is_statusline_relay_argv(argv):
    i = 0
    n = len(argv)
    pos = []
    while i < n:
        tok = argv[i]
        if tok in ("--state-dir", "--config-dir", "--chain-cmd", "--chain-timeout"):
            i += 2
            continue
        if tok == "--json":
            i += 1
            continue
        if (
            tok.startswith("--state-dir=")
            or tok.startswith("--config-dir=")
            or tok.startswith("--chain-cmd=")
            or tok.startswith("--chain-timeout=")
        ):
            i += 1
            continue
        if tok.startswith("-"):
            return False
        pos.append(tok)
        i += 1
        if len(pos) >= 2:
            break
    return pos == ["usage", "statusline-relay"] or pos == ["statusline-relay"]


def _check_min_python_version(argv):
    if sys.version_info >= (3, 11):
        return
    ver = "%d.%d.%d" % (sys.version_info[0], sys.version_info[1], sys.version_info[2])
    msg = (
        "LordOfAgent requires Python >= 3.11 (found Python %s at %s). "
        "Configure a Python 3.11+ interpreter via VS Code setting 'lordOfAgent.pythonPath', "
        "environment variable LORDOFAGENT_PYTHON, or profile.json paths.python."
        % (ver, sys.executable)
    )
    if "--json" in argv:
        import json

        sys.stdout.write(
            json.dumps(
                {
                    "ok": False,
                    "error": "python_version_unsupported",
                    "python_version": ver,
                    "python_executable": sys.executable,
                    "min_python_version": "3.11",
                    "message": msg,
                },
                ensure_ascii=False,
            )
            + "\n"
        )
    else:
        sys.stderr.write(msg + "\n")
    raise SystemExit(2)


def _try_fast_proc_info(argv):
    """Fast-path `hub proc-info --pids 1,2,3 [--json]` without importing full CLI."""
    i = 0
    n = len(argv)
    pos = []
    pids_raw = None
    while i < n:
        tok = argv[i]
        if tok in ("--state-dir", "--config-dir"):
            i += 2
            continue
        if tok == "--json":
            i += 1
            continue
        if tok.startswith("--state-dir=") or tok.startswith("--config-dir="):
            i += 1
            continue
        if tok == "--pids" and i + 1 < n:
            pids_raw = argv[i + 1]
            i += 2
            continue
        if tok.startswith("--pids="):
            pids_raw = tok.split("=", 1)[1]
            i += 1
            continue
        if tok.startswith("-"):
            return None
        pos.append(tok)
        i += 1
    if pos != ["proc-info"] or pids_raw is None:
        return None
    pids = []
    for part in pids_raw.split(","):
        part = part.strip()
        if not part:
            continue
        try:
            v = int(part)
            if v > 0:
                pids.append(v)
        except ValueError:
            pass
    import json
    from lordofagent.proc_win import batch_inspect_processes

    info = batch_inspect_processes(pids)
    payload = {"ok": True, "processes": {str(k): v for k, v in info.items()}}
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    return 0


if __name__ == "__main__":
    _argv = sys.argv[1:]
    if _is_statusline_relay_argv(_argv):
        import _statusline_relay

        raise SystemExit(_statusline_relay.main(_argv))

    _check_min_python_version(_argv)

    _fast_rc = _try_fast_proc_info(_argv)
    if _fast_rc is not None:
        raise SystemExit(_fast_rc)

    from lordofagent.cli import main

    raise SystemExit(main(_argv))
