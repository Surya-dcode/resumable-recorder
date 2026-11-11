"""Turn uploaded pieces into one playable file.

Why plain concatenation works: MediaRecorder produces ONE continuous stream
and slices it every `timeslice` milliseconds. Only the first piece carries the
container header (the WebM EBML header and track info, or the MP4 init
segment). Later pieces are just the next clusters or fragments of the same
stream, so they are not valid files on their own. Writing them back to back
in index order rebuilds exactly the bytes the recorder produced.

That stream is playable, but it was written live, so the header has no total
duration and there is no seek index. Remuxing with `ffmpeg -c copy` rewrites
the container with a proper duration and cues without re-encoding the audio.
"""

from __future__ import annotations

import os
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path

from .storage import SessionStore


@dataclass
class AssembleResult:
    path: Path
    bytes: int
    remuxed: bool
    remux_error: str | None


def find_ffmpeg(ffmpeg: str | None) -> str | None:
    if not ffmpeg:
        return None
    return shutil.which(ffmpeg)


def concatenate(store: SessionStore, session_id: str, indexes: list[int], target: Path) -> int:
    """Write the pieces back to back, in index order. Returns the size in bytes."""
    sdir = store.session_dir(session_id)
    with open(target, "wb") as out:
        for index in indexes:
            with open(store.piece_path(sdir, index), "rb") as piece:
                shutil.copyfileobj(piece, out)
    return target.stat().st_size


def remux(ffmpeg: str, source: Path, target: Path, container: str, timeout: float = 600) -> None:
    """Copy the streams into a fresh container. Raises CalledProcessError on failure."""
    cmd = [ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-y"]
    cmd += ["-i", str(source), "-map", "0", "-c", "copy"]
    if container == "mp4":
        cmd += ["-movflags", "+faststart"]
    cmd.append(str(target))
    subprocess.run(cmd, check=True, capture_output=True, timeout=timeout)


def assemble(
    store: SessionStore,
    session_id: str,
    indexes: list[int],
    container: str,
    ffmpeg: str | None,
) -> AssembleResult:
    sdir = store.session_dir(session_id)
    final = sdir / f"recording.{container}"
    raw = sdir / f".assembling.raw.{container}"
    concatenate(store, session_id, indexes, raw)

    ffmpeg_path = find_ffmpeg(ffmpeg)
    if ffmpeg_path is None:
        os.replace(raw, final)
        return AssembleResult(final, final.stat().st_size, remuxed=False, remux_error=None)

    remuxed_tmp = sdir / f".assembling.remux.{container}"
    try:
        remux(ffmpeg_path, raw, remuxed_tmp, container)
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError) as exc:
        # Keep the take. The raw concatenation still plays in browsers;
        # it only lacks duration metadata.
        remuxed_tmp.unlink(missing_ok=True)
        os.replace(raw, final)
        stderr = getattr(exc, "stderr", b"") or b""
        detail = stderr.decode(errors="replace").strip() or str(exc)
        # Do not hand server paths back to clients.
        detail = detail.replace(str(sdir) + os.sep, "")[-500:]
        return AssembleResult(final, final.stat().st_size, remuxed=False, remux_error=detail)

    os.replace(remuxed_tmp, final)
    raw.unlink(missing_ok=True)
    return AssembleResult(final, final.stat().st_size, remuxed=True, remux_error=None)
