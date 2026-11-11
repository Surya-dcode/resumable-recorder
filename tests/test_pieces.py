from __future__ import annotations

import pytest

from conftest import put


def test_new_piece_is_stored(client):
    res = put(client, "abc", 0, b"first")
    assert res.status_code == 201
    body = res.json()
    assert body["status"] == "stored"
    assert body["size"] == 5
    assert len(body["sha256"]) == 64


def test_same_bytes_again_is_a_no_op(client, tmp_path):
    assert put(client, "abc", 0, b"first").status_code == 201
    res = put(client, "abc", 0, b"first")
    assert res.status_code == 200
    assert res.json()["status"] == "duplicate"
    assert client.get("/sessions/abc").json()["received"] == [0]
    stored = tmp_path / "data" / "abc" / "pieces" / "000000.part"
    assert stored.read_bytes() == b"first"


def test_different_bytes_for_existing_index_conflict(client, tmp_path):
    assert put(client, "abc", 0, b"first").status_code == 201
    res = put(client, "abc", 0, b"other")
    assert res.status_code == 409
    detail = res.json()["detail"]
    assert detail["error"] == "piece_conflict"
    assert detail["index"] == 0
    # The original piece is untouched.
    assert (tmp_path / "data" / "abc" / "pieces" / "000000.part").read_bytes() == b"first"


def test_no_temp_files_left_behind(client, tmp_path):
    put(client, "abc", 0, b"first")
    put(client, "abc", 0, b"first")
    put(client, "abc", 0, b"other")
    leftovers = [p.name for p in (tmp_path / "data" / "abc").rglob(".tmp-*")]
    assert leftovers == []


def test_session_lists_received_and_gaps(client):
    for index in (0, 1, 4, 2):
        put(client, "gappy", index, f"piece-{index}".encode())
    info = client.get("/sessions/gappy").json()
    assert info["received"] == [0, 1, 2, 4]
    assert info["missing"] == [3]
    assert info["pieces"] == 4
    assert info["finished"] is False
    assert info["container"] == "webm"


def test_unknown_session_is_404(client):
    res = client.get("/sessions/nope")
    assert res.status_code == 404
    assert res.json()["detail"]["error"] == "session_not_found"


def test_empty_piece_rejected(client):
    res = put(client, "abc", 0, b"")
    assert res.status_code == 400
    assert res.json()["detail"]["error"] == "empty_piece"


def test_negative_index_rejected(client):
    assert put(client, "abc", -1, b"x").status_code == 422


def test_index_above_limit_rejected(make_client):
    client = make_client(max_pieces=10)
    assert put(client, "abc", 9, b"x").status_code == 201
    assert put(client, "abc", 10, b"x").status_code == 422


def test_piece_size_limit(make_client):
    client = make_client(max_piece_bytes=10)
    assert put(client, "abc", 0, b"x" * 10).status_code == 201
    res = put(client, "abc", 1, b"x" * 11)
    assert res.status_code == 413
    assert res.json()["detail"]["error"] == "piece_too_large"
    assert client.get("/sessions/abc").json()["received"] == [0]


def test_piece_size_limit_without_content_length(make_client):
    client = make_client(max_piece_bytes=10)

    def chunks():
        yield b"x" * 6
        yield b"x" * 6

    res = client.put("/sessions/abc/pieces/0", content=chunks())
    assert res.status_code == 413


@pytest.mark.parametrize(
    "mime, container",
    [
        ("audio/webm;codecs=opus", "webm"),
        ("audio/mp4", "mp4"),
        ("audio/ogg; codecs=opus", "ogg"),
        ("application/octet-stream", "webm"),
    ],
)
def test_container_comes_from_content_type(client, mime, container):
    assert put(client, "abc", 0, b"data", mime=mime).status_code == 201
    assert client.get("/sessions/abc").json()["container"] == container


def test_unsupported_content_type(client):
    res = put(client, "abc", 0, b"data", mime="image/png")
    assert res.status_code == 415


def test_mixed_containers_rejected(client):
    assert put(client, "abc", 0, b"data", mime="audio/webm").status_code == 201
    res = put(client, "abc", 1, b"data", mime="audio/mp4")
    assert res.status_code == 409
    assert res.json()["detail"]["error"] == "container_mismatch"


def test_list_sessions_newest_first(client):
    put(client, "first", 0, b"a")
    put(client, "second", 0, b"b")
    ids = [s["session_id"] for s in client.get("/sessions").json()["sessions"]]
    assert set(ids) == {"first", "second"}
    assert len(ids) == 2


def test_list_sessions_when_nothing_stored(client):
    assert client.get("/sessions").json() == {"sessions": []}


def test_static_page_is_served(client):
    res = client.get("/")
    assert res.status_code == 200
    assert "Resumable Recorder" in res.text
    assert res.headers["cache-control"] == "no-cache"
    assert client.get("/js/upload-queue.js").status_code == 200
