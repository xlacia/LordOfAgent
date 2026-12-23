"""Platform backend selector for LordOfAgent."""

from __future__ import annotations

import os
import sys

from .base import (
    DEFAULT_MONITOR_TITLE,
    PROCESS_ALIVE,
    PROCESS_EXITED,
    PROCESS_UNKNOWN,
    WT_EXE_NAMES,
    PlatformBackend,
    select_windows_to_flash_common,
    select_wt_windows_to_flash_common,
)

_BACKEND_INSTANCE: PlatformBackend | None = None
_PLATFORM_OVERRIDE: PlatformBackend | None = None


def set_platform_override(platform: PlatformBackend | None) -> PlatformBackend | None:
    """Set or clear an explicit PlatformBackend override for tests, returning previous."""
    global _PLATFORM_OVERRIDE
    prev = _PLATFORM_OVERRIDE
    _PLATFORM_OVERRIDE = platform
    return prev


def get_platform(platform_name: str | None = None) -> PlatformBackend:
    """Return the active OS PlatformBackend, or construct one for platform_name."""
    global _BACKEND_INSTANCE
    if platform_name is not None:
        norm = str(platform_name).strip().lower()
        if norm in ("win32", "nt", "windows"):
            from .win32 import Win32Platform

            return Win32Platform()
        if norm in ("darwin", "macos", "osx"):
            from .darwin import DarwinPlatform

            return DarwinPlatform()
        raise NotImplementedError(
            f"LordOfAgent platform backend is not implemented for {platform_name!r}; "
            "see Docs/MAC_PORT_NOTES.md for porting requirements."
        )

    if _PLATFORM_OVERRIDE is not None:
        return _PLATFORM_OVERRIDE
    if _BACKEND_INSTANCE is not None:
        return _BACKEND_INSTANCE
    if sys.platform == "darwin":
        from .darwin import DarwinPlatform

        _BACKEND_INSTANCE = DarwinPlatform()
        return _BACKEND_INSTANCE
    if os.name == "nt":
        from .win32 import Win32Platform

        _BACKEND_INSTANCE = Win32Platform()
        return _BACKEND_INSTANCE
    raise NotImplementedError(
        f"LordOfAgent platform backend is not implemented for {sys.platform!r}; "
        "see Docs/MAC_PORT_NOTES.md for porting requirements."
    )


__all__ = [
    "DEFAULT_MONITOR_TITLE",
    "PROCESS_ALIVE",
    "PROCESS_EXITED",
    "PROCESS_UNKNOWN",
    "PlatformBackend",
    "WT_EXE_NAMES",
    "get_platform",
    "select_windows_to_flash_common",
    "select_wt_windows_to_flash_common",
    "set_platform_override",
]
