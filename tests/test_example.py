from __future__ import annotations

import subprocess
import sys
from pathlib import Path

EXAMPLE = Path(__file__).resolve().parents[1] / "examples" / "simulate_upload.py"


def test_simulate_upload_example_runs():
    proc = subprocess.run(
        [sys.executable, str(EXAMPLE), "--no-remux", "--seed", "1", "--delay", "0"],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "piece_conflict" in proc.stdout
    assert "byte-identical to the original: True" in proc.stdout
