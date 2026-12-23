"""Antigravity (agy) CLI hook entrypoint for LordOfAgent v1."""

import os
import sys

if "--self-test" in sys.argv[1:]:
    _hooks_dir = os.path.dirname(os.path.abspath(__file__)) or "."
    if _hooks_dir not in sys.path:
        sys.path.insert(0, _hooks_dir)
    from _fast_entry import run_self_test

    sys.exit(run_self_test("agy"))

try:
    _env_dir = os.environ.get("LORDOFAGENT_STATE_DIR", "").strip()
    if _env_dir:
        _sdir = os.path.expanduser(_env_dir) if "~" in _env_dir else _env_dir
    else:
        _lad = os.environ.get("LOCALAPPDATA", "").strip()
        if _lad:
            _sdir = os.path.join(_lad, "LordOfAgent", "state")
        else:
            _sdir = os.path.join(os.path.expanduser("~"), ".local", "share", "LordOfAgent", "state")
    if not os.path.isdir(_sdir):
        sys.exit(0)
    _pflag = os.path.join(_sdir, "paused.flag")
    if os.path.exists(_pflag):
        _spath = os.path.join(_sdir, "state.json")
        try:
            if not os.path.exists(_spath) or os.stat(_pflag).st_mtime_ns >= os.stat(_spath).st_mtime_ns:
                sys.exit(0)
        except OSError:
            sys.exit(0)
    _hooks_dir = os.path.dirname(__file__) or "."
    if _hooks_dir not in sys.path:
        sys.path.insert(0, _hooks_dir)
    from _fast_entry import run_hook

    run_hook("agy", _sdir)
except BaseException:
    sys.exit(0)
