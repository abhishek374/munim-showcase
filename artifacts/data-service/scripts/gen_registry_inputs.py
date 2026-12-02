"""gen_registry_inputs — write (or verify) semantic/registry_inputs.json: every registry function's
declared input tables (metric_registry.REGISTRY[fn]["inputs"]).

The api-server's gen-metric-sources.ts reads it to say which tables a `kind: "registry"` metric
reads, so semantic/metric_sources.json covers every metric — what d2c's capability builder
needs to decide a metric's status from the data instead of a hand-kept list (6-Oct-2026).

    python artifacts/data-service/scripts/gen_registry_inputs.py           # write
    python artifacts/data-service/scripts/gen_registry_inputs.py --check   # exit 1 when stale
"""
import json
import sys
from pathlib import Path

SERVICE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SERVICE))
OUT = SERVICE / "semantic" / "registry_inputs.json"


def build() -> dict:
    import metric_registry

    return {"version": 1,
            "functions": {fn: sorted(set(spec.get("inputs") or []))
                          for fn, spec in sorted(metric_registry.REGISTRY.items())}}


def text() -> str:
    return json.dumps(build(), indent=1) + "\n"


if __name__ == "__main__":
    t = text()
    if "--check" in sys.argv:
        cur = OUT.read_text(encoding="utf-8").replace("\r\n", "\n") if OUT.exists() else None
        if cur != t:
            print(f"{OUT} is stale: run python artifacts/data-service/scripts/gen_registry_inputs.py", file=sys.stderr)
            sys.exit(1)
        print("OK - registry_inputs.json matches metric_registry.REGISTRY")
    else:
        OUT.write_text(t, encoding="utf-8")
        print(f"wrote {OUT} ({len(t):,} chars)")
