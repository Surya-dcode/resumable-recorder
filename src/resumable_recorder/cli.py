"""`resumable-recorder` command: run the server with settings from flags."""

from __future__ import annotations

import argparse
from pathlib import Path

from .config import MB, Settings


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    defaults = Settings.from_env()
    parser = argparse.ArgumentParser(
        prog="resumable-recorder",
        description="Serve the recorder page and the piece upload API.",
    )
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument(
        "--data-dir", type=Path, default=defaults.data_dir, help="where sessions are stored"
    )
    parser.add_argument(
        "--max-piece-mb",
        type=float,
        default=defaults.max_piece_bytes / MB,
        help="largest piece accepted, in MB (default 25)",
    )
    parser.add_argument(
        "--ffmpeg",
        default=defaults.ffmpeg,
        help="ffmpeg executable used for the remux step (default: ffmpeg on PATH)",
    )
    parser.add_argument(
        "--no-remux", action="store_true", help="skip ffmpeg and keep the plain concatenation"
    )
    parser.add_argument(
        "--on-finish",
        default=defaults.on_finish,
        metavar="COMMAND",
        help="command to run after a recording is assembled; {path} is the file path",
    )
    return parser.parse_args(argv)


def remux_off(ffmpeg: str | None) -> bool:
    return not ffmpeg or ffmpeg.strip().lower() in {"off", "none", "0"}


def main(argv: list[str] | None = None) -> None:
    import uvicorn

    from .app import create_app

    args = parse_args(argv)
    settings = Settings(
        data_dir=args.data_dir,
        max_piece_bytes=int(args.max_piece_mb * MB),
        ffmpeg=None if args.no_remux or remux_off(args.ffmpeg) else args.ffmpeg,
        on_finish=args.on_finish,
    )
    print(f"Recordings are stored in {settings.data_dir.resolve()}")
    uvicorn.run(create_app(settings), host=args.host, port=args.port)


if __name__ == "__main__":
    main()
