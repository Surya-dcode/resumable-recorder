"""FastAPI app: the piece upload API plus the static recorder page.

Run with `uvicorn resumable_recorder.app:app` (settings from RR_* environment
variables) or with the `resumable-recorder` command (settings from flags).
"""

# No `from __future__ import annotations` here: FastAPI reads the route
# annotations at runtime, and the path parameter types are built per app.
from pathlib import Path
from typing import Annotated

from fastapi import BackgroundTasks, FastAPI, HTTPException, Query, Request
from fastapi import Path as PathParam
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from . import __version__
from .assemble import assemble
from .config import Settings
from .hooks import run_hook
from .storage import (
    MEDIA_TYPES,
    ContainerMismatch,
    IncompleteSession,
    InvalidSessionId,
    PieceConflict,
    SessionFinished,
    SessionNotFound,
    SessionStore,
    StorageError,
    UnsupportedMediaType,
)

STATIC_DIR = Path(__file__).parent / "static"

STATUS_FOR = {
    InvalidSessionId: 400,
    SessionNotFound: 404,
    PieceConflict: 409,
    ContainerMismatch: 409,
    SessionFinished: 409,
    IncompleteSession: 409,
    UnsupportedMediaType: 415,
}


class RevalidatedStaticFiles(StaticFiles):
    """Static files that the browser must revalidate before use.

    Without this, browsers may keep running an old copy of the page scripts
    after an upgrade. Revalidation is cheap: unchanged files answer 304.
    """

    def file_response(self, *args, **kwargs):
        response = super().file_response(*args, **kwargs)
        response.headers["Cache-Control"] = "no-cache"
        return response


class FinishRequest(BaseModel):
    expected_pieces: int = Field(ge=1, description="How many pieces the browser recorded.")


def error(status: int, code: str, message: str, **extra: object) -> HTTPException:
    return HTTPException(status_code=status, detail={"error": code, "message": message, **extra})


async def read_body(request: Request, limit: int) -> bytes:
    """Read the request body, refusing anything over `limit` bytes."""
    declared = request.headers.get("content-length")
    if declared is not None:
        try:
            if int(declared) > limit:
                raise error(413, "piece_too_large", f"Pieces are limited to {limit} bytes.")
        except ValueError:
            raise error(400, "bad_content_length", "Content-Length is not a number.") from None
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > limit:
            raise error(413, "piece_too_large", f"Pieces are limited to {limit} bytes.")
    return bytes(body)


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    store = SessionStore(settings.data_dir, max_pieces=settings.max_pieces)
    max_index = settings.max_pieces - 1

    app = FastAPI(title="resumable-recorder", version=__version__)
    app.state.settings = settings
    app.state.store = store

    SessionId = Annotated[str, PathParam(max_length=64)]
    Index = Annotated[int, PathParam(ge=0, le=max_index)]

    @app.exception_handler(StorageError)
    async def storage_error_handler(_: Request, exc: StorageError) -> JSONResponse:
        status = STATUS_FOR.get(type(exc), 500)
        return JSONResponse(
            status_code=status,
            content={"detail": {"error": exc.code, "message": exc.message, **exc.extra}},
        )

    @app.put("/sessions/{session_id}/pieces/{index}")
    async def put_piece(session_id: SessionId, index: Index, request: Request) -> JSONResponse:
        store.session_dir(session_id)  # validate before reading the body
        data = await read_body(request, settings.max_piece_bytes)
        if not data:
            raise error(400, "empty_piece", "Piece body is empty.")
        result = await run_in_threadpool(
            store.put_piece, session_id, index, data, request.headers.get("content-type")
        )
        return JSONResponse(
            status_code=201 if result.created else 200,
            content={
                "session_id": session_id,
                "index": index,
                "size": result.size,
                "sha256": result.sha256,
                "status": "stored" if result.created else "duplicate",
            },
        )

    @app.get("/sessions")
    def list_sessions(limit: Annotated[int, Query(ge=1, le=500)] = 50) -> dict:
        return {"sessions": [s.to_dict() for s in store.list_sessions()[:limit]]}

    @app.get("/sessions/{session_id}")
    def get_session(session_id: SessionId) -> dict:
        return store.info(session_id).to_dict()

    @app.post("/sessions/{session_id}/finish")
    def finish(session_id: SessionId, body: FinishRequest, background: BackgroundTasks) -> dict:
        expected = body.expected_pieces
        if expected > settings.max_pieces:
            raise error(422, "too_many_pieces", f"At most {settings.max_pieces} pieces.")
        with store.lock(session_id):
            meta = store.read_meta(session_id)
            if meta.get("finished"):
                if meta.get("expected") != expected:
                    raise error(
                        409,
                        "already_finished",
                        "Session was finished with a different piece count.",
                        expected=meta.get("expected"),
                    )
                return finish_response(session_id, meta, hook=None)

            try:
                indexes = store.check_complete(session_id, expected)
            except IncompleteSession:
                meta["expected"] = expected
                store.write_meta(session_id, meta)
                raise

            result = assemble(store, session_id, indexes, meta["container"], settings.ffmpeg)
            meta.update(
                finished=True,
                expected=expected,
                recording=result.path.name,
                bytes=result.bytes,
                remuxed=result.remuxed,
                remux_error=result.remux_error,
            )
            store.write_meta(session_id, meta)

        hook = None
        if settings.on_finish:
            background.add_task(
                run_hook, store, session_id, settings.on_finish, result.path, settings.hook_timeout
            )
            hook = "scheduled"
        return finish_response(session_id, meta, hook=hook)

    def finish_response(session_id: str, meta: dict, hook: str | None) -> dict:
        return {
            "session_id": session_id,
            "pieces": meta["expected"],
            "file": meta["recording"],
            "bytes": meta.get("bytes"),
            "remuxed": meta.get("remuxed"),
            "remux_error": meta.get("remux_error"),
            "audio_url": f"/sessions/{session_id}/audio",
            "hook": hook,
        }

    @app.get("/sessions/{session_id}/audio")
    def audio(session_id: SessionId, download: bool = False) -> FileResponse:
        meta = store.read_meta(session_id)
        if not meta.get("finished") or not meta.get("recording"):
            raise error(404, "not_finished", "This session has not been finished yet.")
        path = store.session_dir(session_id) / meta["recording"]
        return FileResponse(
            path,
            media_type=MEDIA_TYPES[meta["container"]],
            filename=f"{session_id}{path.suffix}",
            content_disposition_type="attachment" if download else "inline",
        )

    # The recorder page. Mounted last so the API routes win.
    app.mount("/", RevalidatedStaticFiles(directory=STATIC_DIR, html=True), name="static")
    return app


app = create_app()
