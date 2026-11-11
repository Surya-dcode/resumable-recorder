from __future__ import annotations

import pytest

from conftest import put
from resumable_recorder.storage import InvalidSessionId, SessionStore


@pytest.mark.parametrize(
    "session_id",
    ["..", ".", ".hidden", "a.b", "-leading-dash", "a" * 65, "with space", "semi;colon"],
)
def test_store_rejects_unsafe_session_ids(tmp_path, session_id):
    store = SessionStore(tmp_path)
    with pytest.raises(InvalidSessionId):
        store.session_dir(session_id)


@pytest.mark.parametrize(
    "raw", ["..", "%2E%2E", ".%2E", "..%2F..%2Fescape", "..%5C..%5Cetc", "a.b", "%00"]
)
def test_api_rejects_unsafe_session_ids(client, tmp_path, raw):
    res = client.put(f"/sessions/{raw}/pieces/0", content=b"x")
    # 400 from our validation when the id reaches the route. Otherwise the router
    # never matched (some forms are normalised by the client or decoded into
    # extra path segments) and the request falls through to the static files.
    assert res.status_code >= 400
    assert list(tmp_path.rglob("*.part")) == []
    assert not (tmp_path / "escape").exists()


def test_dot_dot_session_id_returns_400(client):
    res = client.put("/sessions/%2E%2E/pieces/0", content=b"x")
    assert res.status_code == 400
    assert res.json()["detail"]["error"] == "invalid_session_id"


@pytest.mark.parametrize("path", ["/sessions/%2E%2E", "/sessions/%2E%2E/audio", "/sessions/a.b"])
def test_reads_reject_unsafe_ids(client, path):
    res = client.get(path)
    assert res.status_code == 400
    assert res.json()["detail"]["error"] == "invalid_session_id"


def test_finish_rejects_unsafe_ids(client):
    res = client.post("/sessions/%2E%2E/finish", json={"expected_pieces": 1})
    assert res.status_code == 400


def test_valid_uuid_session_id(client):
    sid = "3f2b8c1e-9d4a-4f6b-8e2a-1c5d7e9f0a3b"
    assert put(client, sid, 0, b"x").status_code == 201
