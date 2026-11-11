"""On-disk session storage.

Layout, one directory per session:

    <data_dir>/<session_id>/
        meta.json            container, created time, finish state
        pieces/000000.part   piece 0
        pieces/000001.part   piece 1
        recording.webm       written by finish (or .mp4 / .ogg)

Pieces are written to a temporary file and then hard-linked into place.
os.link fails if the target already exists, so two uploads of the same
index can never both "win": the second one is compared with the first
and is either a no-op (same bytes) or a conflict (different bytes).
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

SESSION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")

# Base MIME type -> container name. The container decides the file extension
# and how ffmpeg remuxes the result.
CONTAINERS = {
    "audio/webm": "webm",
    "video/webm": "webm",
    "audio/mp4": "mp4",
    "video/mp4": "mp4",
    "audio/x-m4a": "mp4",
    "audio/ogg": "ogg",
    "application/ogg": "ogg",
}
MEDIA_TYPES = {"webm": "audio/webm", "mp4": "audio/mp4", "ogg": "audio/ogg"}
DEFAULT_CONTAINER = "webm"


class StorageError(Exception):
    """Base class. `code` is a short machine-readable reason."""

    code = "storage_error"

    def __init__(self, message: str, **extra: object) -> None:
        super().__init__(message)
        self.message = message
        self.extra = extra


class InvalidSessionId(StorageError):
    code = "invalid_session_id"


class SessionNotFound(StorageError):
    code = "session_not_found"


class PieceConflict(StorageError):
    code = "piece_conflict"


class ContainerMismatch(StorageError):
    code = "container_mismatch"


class UnsupportedMediaType(StorageError):
    code = "unsupported_media_type"


class SessionFinished(StorageError):
    code = "session_finished"


class IncompleteSession(StorageError):
    code = "missing_pieces"


def container_for(content_type: str | None) -> str:
    """Map a Content-Type header to a container name.

    A missing or generic type is treated as WebM, the most common
    MediaRecorder output. Codec parameters such as ";codecs=opus" are ignored.
    """
    if not content_type:
        return DEFAULT_CONTAINER
    base = content_type.split(";", 1)[0].strip().lower()
    if base in {"", "application/octet-stream"}:
        return DEFAULT_CONTAINER
    try:
        return CONTAINERS[base]
    except KeyError:
        raise UnsupportedMediaType(f"Unsupported content type: {base}") from None


def validate_session_id(session_id: str) -> str:
    if not SESSION_ID_RE.fullmatch(session_id):
        raise InvalidSessionId(
            "Session ids are 1 to 64 characters: letters, digits, '-' and '_', "
            "starting with a letter or digit."
        )
    return session_id


@dataclass
class PutResult:
    index: int
    size: int
    sha256: str
    created: bool


@dataclass
class SessionInfo:
    session_id: str
    container: str
    created_at: float
    received: list[int]
    missing: list[int]
    bytes: int
    expected: int | None
    finished: bool
    recording: str | None
    remuxed: bool | None
    hook: dict | None = field(default=None)

    def to_dict(self) -> dict:
        return {
            "session_id": self.session_id,
            "container": self.container,
            "media_type": MEDIA_TYPES[self.container],
            "created_at": self.created_at,
            "received": self.received,
            "missing": self.missing,
            "pieces": len(self.received),
            "bytes": self.bytes,
            "expected": self.expected,
            "finished": self.finished,
            "recording": self.recording,
            "remuxed": self.remuxed,
            "hook": self.hook,
        }


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _write_atomic(path: Path, data: bytes) -> None:
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def _link_new(path: Path, data: bytes) -> bool:
    """Create `path` with `data` only if it does not exist yet. Returns True if created."""
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        try:
            os.link(tmp, path)
        except FileExistsError:
            return False
        return True
    finally:
        Path(tmp).unlink(missing_ok=True)


class SessionStore:
    def __init__(self, root: Path, max_pieces: int = 100_000) -> None:
        # Created lazily on the first upload, so importing the app has no side effects.
        self.root = Path(root).resolve()
        self.max_pieces = max_pieces
        self._locks: dict[str, threading.Lock] = {}
        self._locks_guard = threading.Lock()

    # ----- paths -------------------------------------------------------

    def session_dir(self, session_id: str) -> Path:
        validate_session_id(session_id)
        path = (self.root / session_id).resolve()
        # The regex already rules out separators and dots; this is a second check.
        if path.parent != self.root:
            raise InvalidSessionId("Session id escapes the data directory.")
        return path

    def lock(self, session_id: str) -> threading.Lock:
        with self._locks_guard:
            return self._locks.setdefault(session_id, threading.Lock())

    @staticmethod
    def piece_path(session_dir: Path, index: int) -> Path:
        return session_dir / "pieces" / f"{index:06d}.part"

    # ----- metadata ----------------------------------------------------

    def read_meta(self, session_id: str) -> dict:
        meta_path = self.session_dir(session_id) / "meta.json"
        try:
            return json.loads(meta_path.read_text())
        except FileNotFoundError:
            raise SessionNotFound(f"No session {session_id}") from None

    def write_meta(self, session_id: str, meta: dict) -> None:
        path = self.session_dir(session_id) / "meta.json"
        _write_atomic(path, json.dumps(meta, indent=2).encode())

    def _ensure_session(self, session_id: str, container: str) -> dict:
        sdir = self.session_dir(session_id)
        (sdir / "pieces").mkdir(parents=True, exist_ok=True)
        meta = {"container": container, "created_at": time.time(), "finished": False}
        # Create-if-absent, so two first pieces racing cannot both set the container.
        _link_new(sdir / "meta.json", json.dumps(meta, indent=2).encode())
        return self.read_meta(session_id)

    # ----- pieces ------------------------------------------------------

    def put_piece(
        self, session_id: str, index: int, data: bytes, content_type: str | None
    ) -> PutResult:
        """Store a piece. Same bytes again is a no-op; different bytes is a conflict."""
        if not 0 <= index < self.max_pieces:
            raise ValueError(f"index must be between 0 and {self.max_pieces - 1}")
        container = container_for(content_type)
        sdir = self.session_dir(session_id)
        meta = self._ensure_session(session_id, container)
        path = self.piece_path(sdir, index)
        digest = _sha256(data)

        if path.exists():
            return self._compare_existing(path, index, data, digest)

        if meta.get("finished"):
            raise SessionFinished("This session is already finished.", index=index)
        if meta["container"] != container:
            raise ContainerMismatch(
                f"Session is {meta['container']}, this piece is {container}.",
                expected=meta["container"],
                received=container,
            )
        if _link_new(path, data):
            return PutResult(index=index, size=len(data), sha256=digest, created=True)
        # Lost a race with another upload of the same index.
        return self._compare_existing(path, index, data, digest)

    @staticmethod
    def _compare_existing(path: Path, index: int, data: bytes, digest: str) -> PutResult:
        existing = path.read_bytes()
        if existing != data:
            raise PieceConflict(
                f"Piece {index} already exists with different bytes.",
                index=index,
                stored_sha256=_sha256(existing),
                received_sha256=digest,
            )
        return PutResult(index=index, size=len(data), sha256=digest, created=False)

    def received(self, session_id: str) -> list[int]:
        pieces_dir = self.session_dir(session_id) / "pieces"
        if not pieces_dir.is_dir():
            return []
        indexes = []
        for entry in pieces_dir.iterdir():
            if entry.suffix == ".part" and entry.stem.isdigit():
                indexes.append(int(entry.stem))
        return sorted(indexes)

    # ----- queries -----------------------------------------------------

    def info(self, session_id: str) -> SessionInfo:
        meta = self.read_meta(session_id)
        sdir = self.session_dir(session_id)
        received = self.received(session_id)
        expected = meta.get("expected")
        upper = expected if expected is not None else (received[-1] + 1 if received else 0)
        have = set(received)
        missing = [i for i in range(upper) if i not in have]
        size = sum(self.piece_path(sdir, i).stat().st_size for i in received)
        return SessionInfo(
            session_id=session_id,
            container=meta["container"],
            created_at=meta["created_at"],
            received=received,
            missing=missing,
            bytes=size,
            expected=expected,
            finished=bool(meta.get("finished")),
            recording=meta.get("recording"),
            remuxed=meta.get("remuxed"),
            hook=meta.get("hook"),
        )

    def list_sessions(self) -> list[SessionInfo]:
        sessions: list[SessionInfo] = []
        if not self.root.is_dir():
            return sessions
        for entry in self.root.iterdir():
            if entry.is_dir() and SESSION_ID_RE.fullmatch(entry.name):
                try:
                    sessions.append(self.info(entry.name))
                except SessionNotFound:
                    continue
        sessions.sort(key=lambda s: s.created_at, reverse=True)
        return sessions

    def check_complete(self, session_id: str, expected: int) -> list[int]:
        """Return the indexes in 0..expected-1, raising if any are missing or extra."""
        received = self.received(session_id)
        have = set(received)
        missing = [i for i in range(expected) if i not in have]
        extra = [i for i in received if i >= expected]
        if missing or extra:
            raise IncompleteSession(
                f"{len(missing)} missing and {len(extra)} unexpected pieces.",
                missing=missing,
                extra=extra,
                expected=expected,
            )
        return list(range(expected))
