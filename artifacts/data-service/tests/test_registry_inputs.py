"""semantic/registry_inputs.json is current with metric_registry.REGISTRY (scripts/gen_registry_inputs.py)."""
import subprocess
import sys
from pathlib import Path

SERVICE = Path(__file__).resolve().parent.parent


def test_registry_inputs_json_is_current():
    r = subprocess.run([sys.executable, str(SERVICE / "scripts" / "gen_registry_inputs.py"), "--check"],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
