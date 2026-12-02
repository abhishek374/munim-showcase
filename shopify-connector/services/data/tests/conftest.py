import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


@pytest.fixture()
def data_dir(tmp_path, monkeypatch):
    """Every test gets its own DATA_DIR — tests never touch the dev data folder."""
    import tenancy
    monkeypatch.setattr(tenancy, "DATA_DIR", tmp_path)
    return tmp_path
