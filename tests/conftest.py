from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from resumable_recorder.app import create_app
from resumable_recorder.config import Settings


@pytest.fixture
def make_client(tmp_path):
    """Build a TestClient for an app with its own data directory."""

    def _make(**overrides) -> TestClient:
        overrides.setdefault("data_dir", tmp_path / "data")
        overrides.setdefault("ffmpeg", None)  # most tests do not need the remux step
        return TestClient(create_app(Settings(**overrides)))

    return _make


@pytest.fixture
def client(make_client) -> TestClient:
    return make_client()


def put(client: TestClient, session: str, index: int, data: bytes, mime: str = "audio/webm"):
    return client.put(
        f"/sessions/{session}/pieces/{index}", content=data, headers={"Content-Type": mime}
    )
