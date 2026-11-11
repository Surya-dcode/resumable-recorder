"""Show how the server behaves on a bad network.

The script cuts a short recording into pieces and uploads them the way a
struggling browser would: out of order, through a connection that drops some
requests and loses some responses, with retries and duplicate sends. It also
sends different bytes for a piece the server already has, and calls finish
before every piece has arrived.

    # Runs the server in-process with a temporary data directory
    # (needs the dev extras: pip install -e ".[dev]")
    python examples/simulate_upload.py

    # Or talk to a server you started yourself
    uvicorn resumable_recorder.app:app
    python examples/simulate_upload.py --url http://127.0.0.1:8000
"""

from __future__ import annotations

import argparse
import json
import random
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid
import warnings
from pathlib import Path


class Lost(Exception):
    """The request or its response never arrived."""


# ----- transports -------------------------------------------------------------


class UrllibTransport:
    """Plain HTTP to a running server, standard library only."""

    def __init__(self, base_url: str) -> None:
        self.base_url = base_url.rstrip("/")

    def request(self, method: str, path: str, body: bytes | None = None, headers=None):
        req = urllib.request.Request(
            self.base_url + path, data=body, method=method, headers=headers or {}
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as res:
                return res.status, _json(res.read())
        except urllib.error.HTTPError as err:
            return err.code, _json(err.read())
        except OSError as err:
            raise Lost(str(err)) from err


class InProcessTransport:
    """The real app, called through FastAPI's TestClient. No sockets involved."""

    def __init__(self, data_dir: Path, remux: bool) -> None:
        with warnings.catch_warnings():
            # Newer Starlette prefers the httpx2 package; httpx still works.
            warnings.simplefilter("ignore")
            from fastapi.testclient import TestClient

        from resumable_recorder.app import create_app
        from resumable_recorder.config import Settings

        settings = Settings(data_dir=data_dir, ffmpeg="ffmpeg" if remux else None)
        self.client = TestClient(create_app(settings))

    def request(self, method: str, path: str, body: bytes | None = None, headers=None):
        res = self.client.request(method, path, content=body, headers=headers or {})
        return res.status_code, _json(res.content)


def _json(raw: bytes):
    try:
        return json.loads(raw)
    except ValueError:
        return None


class FlakyNetwork:
    """Wraps a transport. Some requests never reach the server, and some
    reach it but the answer is lost on the way back."""

    def __init__(self, inner, rng: random.Random, drop: float, lose_reply: float) -> None:
        self.inner = inner
        self.rng = rng
        self.drop = drop
        self.lose_reply = lose_reply

    def request(self, method: str, path: str, body: bytes | None = None, headers=None):
        roll = self.rng.random()
        if roll < self.drop:
            raise Lost("request dropped before it reached the server")
        status, payload = self.inner.request(method, path, body, headers)
        if roll < self.drop + self.lose_reply:
            raise Lost(f"server answered {status}, but the answer was lost")
        return status, payload


# ----- the client side ----------------------------------------------------------


def log(message: str) -> None:
    print(message, flush=True)


def with_retries(label: str, send, base_delay: float, attempts: int = 8):
    """Retry `send` with exponential backoff until it gets an HTTP answer."""
    for attempt in range(1, attempts + 1):
        try:
            return send()
        except Lost as err:
            delay = base_delay * 2 ** (attempt - 1)
            log(f"  {label}: {err}; retry in {delay:.2f} s")
            time.sleep(delay)
    raise SystemExit(f"{label}: gave up after {attempts} attempts")


def upload(net, session: str, index: int, data: bytes, base_delay: float) -> int:
    def send():
        return net.request(
            "PUT",
            f"/sessions/{session}/pieces/{index}",
            data,
            {"Content-Type": "audio/webm;codecs=opus"},
        )

    status, body = with_retries(f"PUT piece {index}", send, base_delay)
    note = {201: "stored", 200: "already there, no-op"}.get(status, (body or {}).get("detail"))
    log(f"  PUT piece {index} -> {status} ({note})")
    return status


def make_recording(seconds: float) -> tuple[bytes, bool]:
    """A WebM written to a pipe, like a live recorder writes it. Falls back to fake bytes."""
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        for codec in ("libopus", "libvorbis"):
            cmd = [ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-f", "lavfi"]
            cmd += ["-i", f"sine=frequency=440:duration={seconds}", "-c:a", codec]
            cmd += ["-f", "webm", "pipe:1"]
            proc = subprocess.run(cmd, capture_output=True, check=False)
            if proc.returncode == 0 and proc.stdout:
                return proc.stdout, True
    return bytes(random.Random(0).randrange(256) for _ in range(30_000)), False


def split(data: bytes, count: int) -> list[bytes]:
    size = -(-len(data) // count)
    return [data[i : i + size] for i in range(0, len(data), size)]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--url", help="base URL of a running server (default: in-process)")
    parser.add_argument("--pieces", type=int, default=6)
    parser.add_argument("--seed", type=int, default=4)
    parser.add_argument("--drop", type=float, default=0.2, help="share of requests dropped")
    parser.add_argument("--lose-reply", type=float, default=0.2, help="share of answers lost")
    parser.add_argument("--delay", type=float, default=0.02, help="first retry delay, seconds")
    parser.add_argument("--no-remux", action="store_true", help="in-process only: skip ffmpeg")
    args = parser.parse_args(argv)

    rng = random.Random(args.seed)
    tmp = None
    if args.url:
        base = UrllibTransport(args.url)
        log(f"Server: {args.url}")
    else:
        tmp = Path(tempfile.mkdtemp(prefix="resumable-recorder-demo-"))
        base = InProcessTransport(tmp, remux=not args.no_remux)
        log(f"Server: in-process, data in {tmp}")
    net = FlakyNetwork(base, rng, drop=args.drop, lose_reply=args.lose_reply)

    data, real_audio = make_recording(3.0)
    pieces = split(data, args.pieces)
    session = uuid.uuid4().hex[:12]
    log(f"Session {session}: {len(data)} bytes in {len(pieces)} pieces")
    log("Only piece 0 starts with a WebM header. The others are not playable alone.\n")

    held_back = len(pieces) - 2
    order = [i for i in range(len(pieces)) if i != held_back]
    rng.shuffle(order)
    order += rng.sample(order, 2)  # a retrying client re-sends a couple of pieces

    log(f"1. Upload out of order, with duplicates, holding back piece {held_back}: {order}")
    for index in order:
        upload(net, session, index, pieces[index], args.delay)

    log("\n2. Send different bytes for piece 0 (a client bug, or two recorders on one id)")
    headers = {"Content-Type": "audio/webm"}
    status, body = base.request("PUT", f"/sessions/{session}/pieces/0", b"other bytes", headers)
    log(f"  PUT piece 0 -> {status} {body['detail']['error']}: {body['detail']['message']}")

    def finish():
        payload = json.dumps({"expected_pieces": len(pieces)}).encode()
        return net.request(
            "POST", f"/sessions/{session}/finish", payload, {"Content-Type": "application/json"}
        )

    log("\n3. Finish too early")
    status, body = with_retries("POST finish", finish, args.delay)
    log(f"  POST finish -> {status}, missing {body['detail']['missing']}")

    status, info = base.request("GET", f"/sessions/{session}")
    log(f"  GET session -> received {info['received']}, missing {info['missing']}")

    log(f"\n4. Upload piece {held_back}, then finish")
    upload(net, session, held_back, pieces[held_back], args.delay)
    status, body = with_retries("POST finish", finish, args.delay)
    if status != 200:
        log(f"  POST finish -> {status} {body}")
        return 1
    log(f"  POST finish -> {status}: {body['file']}, {body['bytes']} bytes")
    log(f"  remuxed with ffmpeg: {body['remuxed']}")

    status, _ = base.request("GET", f"/sessions/{session}/audio")
    log(f"  GET audio -> {status}")
    if tmp is not None:
        recording = tmp / session / body["file"]
        if not body["remuxed"]:
            same = recording.read_bytes() == data
            log(f"  Assembled file is byte-identical to the original: {same}")
            if not same:
                return 1
        elif real_audio and shutil.which("ffprobe"):
            cmd = ["ffprobe", "-v", "error", "-show_entries", "format=duration"]
            cmd += ["-of", "csv=p=0", str(recording)]
            probe = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                check=False,
            )
            log(f"  Duration after remux: {probe.stdout.strip()} s (the piped original had none)")
        log(f"  Recording: {recording}")
    log("\nDone: every piece arrived exactly once and the take was assembled in order.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
