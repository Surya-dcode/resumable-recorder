"""Server settings, read from the command line or from RR_* environment variables."""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

MB = 1024 * 1024


@dataclass(frozen=True)
class Settings:
    """Everything the server needs to know.

    data_dir: where sessions are stored, one directory per session.
    max_piece_bytes: uploads larger than this are rejected with 413.
    max_pieces: highest number of pieces a session may have.
    ffmpeg: ffmpeg executable used to remux the assembled file. None turns remuxing off.
    on_finish: optional command run after a recording is assembled (see hooks.py).
    hook_timeout: seconds before the on-finish command is stopped.
    """

    data_dir: Path = Path("recordings")
    max_piece_bytes: int = 25 * MB
    max_pieces: int = 100_000
    ffmpeg: str | None = "ffmpeg"
    on_finish: str | None = None
    hook_timeout: float = 3600.0

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> Settings:
        env = os.environ if env is None else env
        ffmpeg = env.get("RR_FFMPEG", "ffmpeg").strip()
        return cls(
            data_dir=Path(env.get("RR_DATA_DIR", "recordings")),
            max_piece_bytes=int(float(env.get("RR_MAX_PIECE_MB", "25")) * MB),
            ffmpeg=None if ffmpeg.lower() in {"", "off", "none", "0"} else ffmpeg,
            on_finish=env.get("RR_ON_FINISH") or None,
            hook_timeout=float(env.get("RR_HOOK_TIMEOUT", "3600")),
        )
