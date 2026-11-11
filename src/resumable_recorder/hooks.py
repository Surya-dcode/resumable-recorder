"""The optional on-finish command.

The command is split like a shell would split it (no shell is involved).
`{path}` is replaced with the absolute path of the assembled recording and
`{session}` with the session id. If the command has no `{path}`, the path is
appended as the last argument. The environment also carries RR_RECORDING_PATH
and RR_SESSION_ID.

Example: --on-finish "whisper {path} --model base --output_dir /tmp/transcripts"
"""

from __future__ import annotations

import os
import shlex
import subprocess
import time
from pathlib import Path

from .storage import SessionStore


def build_command(template: str, path: Path, session_id: str) -> list[str]:
    args = shlex.split(template)
    if not args:
        raise ValueError("on-finish command is empty")
    has_path = any("{path}" in arg for arg in args)
    args = [arg.replace("{path}", str(path)).replace("{session}", session_id) for arg in args]
    if not has_path:
        args.append(str(path))
    return args


def run_hook(
    store: SessionStore, session_id: str, template: str, path: Path, timeout: float
) -> dict:
    """Run the command, write its output to hook.log, and record the result in meta.json."""
    sdir = store.session_dir(session_id)
    started = time.time()
    env = {**os.environ, "RR_RECORDING_PATH": str(path), "RR_SESSION_ID": session_id}
    try:
        cmd = build_command(template, path, session_id)
        proc = subprocess.run(
            cmd, capture_output=True, timeout=timeout, env=env, cwd=sdir, check=False
        )
        result = {
            "status": "ok" if proc.returncode == 0 else "failed",
            "returncode": proc.returncode,
        }
        log = proc.stdout + b"\n--- stderr ---\n" + proc.stderr
    except subprocess.TimeoutExpired:
        result = {"status": "timeout", "returncode": None}
        log = b"on-finish command timed out\n"
    except (OSError, ValueError) as exc:
        result = {"status": "error", "returncode": None}
        log = f"could not start on-finish command: {exc}\n".encode()

    result["seconds"] = round(time.time() - started, 3)
    (sdir / "hook.log").write_bytes(log)
    with store.lock(session_id):
        meta = store.read_meta(session_id)
        meta["hook"] = result
        store.write_meta(session_id, meta)
    return result
