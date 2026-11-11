from __future__ import annotations

import itertools
import random
import shutil
import subprocess
import sys

import pytest

from conftest import put


def finish(client, session, expected):
    return client.post(f"/sessions/{session}/finish", json={"expected_pieces": expected})


def test_out_of_order_pieces_assemble_in_index_order(client, tmp_path):
    pieces = [f"<piece {i}>".encode() for i in range(8)]
    order = list(range(8))
    random.Random(7).shuffle(order)
    for index in order:
        assert put(client, "take", index, pieces[index]).status_code == 201

    res = finish(client, "take", 8)
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["file"] == "recording.webm"
    assert body["remuxed"] is False  # ffmpeg is turned off in this fixture

    recording = tmp_path / "data" / "take" / "recording.webm"
    assert recording.read_bytes() == b"".join(pieces)

    audio = client.get("/sessions/take/audio")
    assert audio.status_code == 200
    assert audio.content == b"".join(pieces)
    assert audio.headers["content-type"] == "audio/webm"

    info = client.get("/sessions/take").json()
    assert info["finished"] is True
    assert info["expected"] == 8


def test_finish_with_gaps_lists_missing(client):
    for index in (0, 1, 3, 6):
        put(client, "gaps", index, b"x")
    res = finish(client, "gaps", 7)
    assert res.status_code == 409
    detail = res.json()["detail"]
    assert detail["error"] == "missing_pieces"
    assert detail["missing"] == [2, 4, 5]
    assert detail["extra"] == []

    # GET now reports gaps up to the expected count, including the tail.
    assert client.get("/sessions/gaps").json()["missing"] == [2, 4, 5]
    # Nothing was assembled.
    assert client.get("/sessions/gaps/audio").status_code == 404


def test_finish_after_gaps_are_filled(client):
    for index in (0, 2):
        put(client, "late", index, b"x")
    assert finish(client, "late", 3).status_code == 409
    put(client, "late", 1, b"y")
    res = finish(client, "late", 3)
    assert res.status_code == 200
    assert client.get("/sessions/late/audio").content == b"xyx"


def test_finish_with_extra_pieces_conflicts(client):
    for index in range(4):
        put(client, "extra", index, b"x")
    res = finish(client, "extra", 3)
    assert res.status_code == 409
    assert res.json()["detail"]["extra"] == [3]


def test_finish_is_idempotent(client):
    put(client, "twice", 0, b"x")
    first = finish(client, "twice", 1)
    second = finish(client, "twice", 1)
    assert first.status_code == second.status_code == 200
    assert first.json()["file"] == second.json()["file"]
    assert finish(client, "twice", 2).status_code == 409


def test_no_new_pieces_after_finish(client):
    put(client, "closed", 0, b"x")
    finish(client, "closed", 1)
    # A late retry of a piece the server already has is still fine.
    assert put(client, "closed", 0, b"x").status_code == 200
    res = put(client, "closed", 1, b"y")
    assert res.status_code == 409
    assert res.json()["detail"]["error"] == "session_finished"


def test_finish_unknown_session(client):
    assert finish(client, "ghost", 1).status_code == 404


def test_finish_requires_positive_count(client):
    put(client, "abc", 0, b"x")
    assert finish(client, "abc", 0).status_code == 422


def test_audio_before_finish_is_404(client):
    put(client, "abc", 0, b"x")
    res = client.get("/sessions/abc/audio")
    assert res.status_code == 404
    assert res.json()["detail"]["error"] == "not_finished"


def test_mp4_session_writes_mp4(client, tmp_path):
    put(client, "safari", 0, b"ftyp...", mime="audio/mp4")
    res = finish(client, "safari", 1)
    assert res.json()["file"] == "recording.mp4"
    audio = client.get("/sessions/safari/audio?download=1")
    assert audio.headers["content-type"] == "audio/mp4"
    assert "attachment" in audio.headers["content-disposition"]


def test_bad_ffmpeg_output_still_keeps_the_take(make_client, tmp_path):
    """If ffmpeg cannot read the stream, the plain concatenation is kept."""
    fake = tmp_path / "fake-ffmpeg"
    fake.write_text(f"#!{sys.executable}\nimport sys\nsys.stderr.write('bad input')\nsys.exit(1)\n")
    fake.chmod(0o755)
    client = make_client(ffmpeg=str(fake))
    put(client, "broken", 0, b"not really webm")
    body = finish(client, "broken", 1).json()
    assert body["remuxed"] is False
    assert "bad input" in body["remux_error"]
    assert client.get("/sessions/broken/audio").content == b"not really webm"


def test_on_finish_hook_runs_with_path(make_client, tmp_path):
    out = tmp_path / "hook-output.txt"
    script = tmp_path / "hook.py"
    script.write_text(
        "import os, sys\n"
        f"open({str(out)!r}, 'w').write(sys.argv[1] + '\\n' + os.environ['RR_SESSION_ID'])\n"
    )
    client = make_client(on_finish=f"{sys.executable} {script} {{path}}")
    put(client, "hooked", 0, b"x")
    res = finish(client, "hooked", 1)
    assert res.json()["hook"] == "scheduled"

    # TestClient runs background tasks before returning.
    path, session = out.read_text().splitlines()
    assert path.endswith("hooked/recording.webm")
    assert session == "hooked"
    hook = client.get("/sessions/hooked").json()["hook"]
    assert hook["status"] == "ok"
    assert hook["returncode"] == 0


def test_on_finish_hook_failure_is_recorded(make_client):
    client = make_client(on_finish=f"{sys.executable} -c 'import sys; sys.exit(3)'")
    put(client, "hookfail", 0, b"x")
    finish(client, "hookfail", 1)
    hook = client.get("/sessions/hookfail").json()["hook"]
    assert hook["status"] == "failed"
    assert hook["returncode"] == 3


# ----- real ffmpeg -----------------------------------------------------------

FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")
needs_ffmpeg = pytest.mark.skipif(
    FFMPEG is None or FFPROBE is None, reason="ffmpeg and ffprobe are not installed"
)


def probe_duration(path) -> str:
    result = subprocess.run(
        [FFPROBE, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
        capture_output=True,
        text=True,
        check=True,
    )
    return result.stdout.strip()


def live_webm(tmp_path, seconds: float = 2.0):
    """A WebM written the way a live recorder writes it: to a pipe, so no duration header."""
    target = tmp_path / "live.webm"
    for codec in ("libopus", "libvorbis"):
        cmd = [FFMPEG, "-hide_banner", "-loglevel", "error", "-nostdin", "-f", "lavfi"]
        cmd += ["-i", f"sine=frequency=440:duration={seconds}"]
        cmd += ["-c:a", codec, "-f", "webm", "pipe:1"]
        with open(target, "wb") as out:
            proc = subprocess.run(
                cmd,
                stdout=out,
                stderr=subprocess.PIPE,
                check=False,
            )
        if proc.returncode == 0 and target.stat().st_size > 0:
            return target.read_bytes()
    pytest.skip("ffmpeg has no Opus or Vorbis encoder")


@needs_ffmpeg
def test_remux_fixes_duration_of_sliced_webm(make_client, tmp_path):
    data = live_webm(tmp_path)
    source = tmp_path / "source.webm"
    source.write_bytes(data)
    assert probe_duration(source) in {"N/A", ""}  # what a browser recording looks like

    # Slice at arbitrary byte offsets, like a timeslice would. Only piece 0 is a valid file.
    cuts = [0, len(data) // 5, len(data) // 2, (len(data) * 4) // 5, len(data)]
    pieces = [data[a:b] for a, b in itertools.pairwise(cuts)]

    client = make_client(ffmpeg=FFMPEG)
    for index in (3, 1, 0, 2):
        assert put(client, "real", index, pieces[index]).status_code == 201
    body = finish(client, "real", len(pieces)).json()
    assert body["remuxed"] is True, body

    recording = tmp_path / "data" / "real" / "recording.webm"
    duration = float(probe_duration(recording))
    assert duration == pytest.approx(2.0, abs=0.15)
