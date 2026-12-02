"""Load the repo's .env then .env.local (later wins; real process env beats both),
so the data service and the API read the same local config. Tiny on purpose."""
from __future__ import annotations

import os
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[2]


def load() -> None:
    merged: dict[str, str] = {}
    for name in (".env", ".env.local"):
        p = _ROOT / name
        if not p.exists():
            continue
        for line in p.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            v = v.split(" #", 1)[0].strip().strip('"').strip("'")
            if v:
                merged[k.strip()] = v
    for k, v in merged.items():
        os.environ.setdefault(k, v)
