"""Resident-memory probe for the data service's Web Flow board.

Starts `python -m uvicorn main:app` on a free port, samples the process's RSS
every 100ms in a background thread, and walks the same load a real board
does:

  1. boot      — until GET /data/version answers
  2. warm      — until the startup warm-up threads settle (RSS flat for
                 `--settle` seconds, or `--settle-max` seconds elapsed)
  3. seq       — one sequential pass over the route set
  4. conc      — `--workers` threads each running the full pass at once

The route set is the nine /data/v3/web-flow routes by default, or — with
`--catalog` — EVERY endpoint the api-server materializes (board-catalog.ts,
plus the two web-flow shapes the default set walks that the catalog does not
carry). The whole-board figure is the one the §6 exit condition is about: the
Web Flow pass alone proves nothing about the Inventory and Product boards,
which decode their own facts.

Prints a table of RSS after each phase plus the peak inside it, and writes
the full sample trace as JSON (`--out`). This is the exact measurement the
7-Sep-2026 fly.data-prod.toml sizing note refers to; re-run it after any
change to v3.py's table cache or metrics/web_flow.py's frame cache.

Run from artifacts/data-service:
    python scripts/mem_probe.py --out /tmp/probe.json
    python scripts/mem_probe.py --catalog --out /tmp/cat.json
Requires psutil (dev-only; not in requirements.txt).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import psutil
import requests

WEB_FLOW_ROUTES = [
    ("/stat-band", {}),
    ("/summary", {}),
    ("/rca", {}),
    ("/mobile-experience", {}),
    ("/site-health", {}),
    ("/search", {}),
    ("/payment-funnel", {}),
    ("/product-opportunities", {"days": 30}),
    ("/journeys", {"days": 7}),
]
ROUTES = WEB_FLOW_ROUTES  # rebound by --catalog; kept as the module default
PREFIX = "/data/v3/web-flow"
MB = 1024 * 1024

_SERVICE = Path(__file__).resolve().parent.parent
CATALOG_TS = _SERVICE.parent.parent / "artifacts/api-server/src/features/materializations/board-catalog.ts"
# The two shapes the Web Flow default set walks that board-catalog.ts does not
# carry. Keeping them makes --catalog a strict superset of the default pass, so
# the two runs are comparable on the Web Flow half.
CATALOG_EXTRAS = ("web-flow/product-opportunities?days=30", "web-flow/journeys?days=7")


def catalog_routes() -> list:
    """Every /data/v3 endpoint the api-server materializes, as (path, params).

    Parsed from board-catalog.ts — the same source scripts/parity.py reads, so
    "the catalog" means one thing in both tools.
    """
    if not CATALOG_TS.exists():
        raise SystemExit(f"board-catalog.ts not found at {CATALOG_TS}")
    pairs = re.findall(r'\{ path: "([^"]+)", query: "([^"]*)" \}', CATALOG_TS.read_text(encoding="utf-8"))
    keys = []
    for path, query in pairs:
        keys.append(f"{path}?{query}" if query else path)
    for extra in CATALOG_EXTRAS:
        keys.append(extra)
    out, seen = [], set()
    for key in keys:
        if key in seen:
            continue
        seen.add(key)
        path, _, query = key.partition("?")
        params = {}
        for part in query.split("&") if query else []:
            name, _, value = part.partition("=")
            if name:
                params[name] = value
        out.append(("/" + path, params))
    return out


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Sampler(threading.Thread):
    def __init__(self, pid: int, interval: float = 0.1):
        super().__init__(daemon=True)
        self.proc = psutil.Process(pid)
        self.interval = interval
        self.samples: list[tuple[float, int, str]] = []
        self.phase = "boot"
        self._stop = threading.Event()
        self.t0 = time.time()

    def _rss(self) -> int:
        """RSS of the launched process PLUS its descendants. On Windows a
        virtualenv's python.exe is a 3MB launcher stub that execs the real
        interpreter as a child, so sampling only `pid` reads the stub and
        reports 3MB for every phase (seen 7-Sep-2026 on the pandas-3 trial
        venv). A bare system python has no children, so this is the same
        number as before for the original measurement."""
        rss = self.proc.memory_info().rss
        for child in self.proc.children(recursive=True):
            try:
                rss += child.memory_info().rss
            except psutil.Error:
                pass
        return rss

    def run(self):
        while not self._stop.is_set():
            try:
                rss = self._rss()
            except psutil.Error:
                break
            self.samples.append((time.time() - self.t0, rss, self.phase))
            time.sleep(self.interval)

    def stop(self):
        self._stop.set()

    def current(self) -> int:
        try:
            return self._rss()
        except psutil.Error:
            return -1

    def peak(self, phase: str) -> int:
        vals = [r for _, r, p in self.samples if p == phase]
        return max(vals) if vals else -1


def _wait_ready(base: str, timeout: float) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            if requests.get(f"{base}/data/version", timeout=5).status_code == 200:
                return
        except requests.RequestException:
            pass
        time.sleep(0.25)
    raise SystemExit("server never answered /data/version")


def _wait_settled(sampler: Sampler, settle_s: float, settle_max_s: float) -> None:
    """Warm-up threads run in the background; 'settled' = RSS moved by less
    than 32MB over `settle_s` consecutive seconds."""
    start = time.time()
    window: list[tuple[float, int]] = []
    while time.time() - start < settle_max_s:
        now = time.time()
        window.append((now, sampler.current()))
        window = [(t, r) for t, r in window if now - t <= settle_s]
        if now - start >= settle_s and window and (max(r for _, r in window) - min(r for _, r in window)) < 32 * MB:
            return
        time.sleep(0.5)


def _pass(base: str, tag: str, log: bool = True, routes=None, prefix: str = None) -> list[dict]:
    out = []
    for route, params in (ROUTES if routes is None else routes):
        t = time.time()
        try:
            r = requests.get(f"{base}{PREFIX if prefix is None else prefix}{route}", params=params, timeout=600)
            status, size = r.status_code, len(r.content)
        except requests.RequestException as e:  # pragma: no cover - diagnostics only
            status, size = -1, 0
            if log:
                print(f"  {tag} {route}: {e!r}", file=sys.stderr)
        out.append({"route": route, "status": status, "bytes": size, "seconds": round(time.time() - t, 2)})
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--settle", type=float, default=8.0)
    ap.add_argument("--settle-max", type=float, default=240.0)
    ap.add_argument("--out", default=None)
    ap.add_argument("--skip-conc", action="store_true")
    ap.add_argument("--catalog", action="store_true",
                    help="walk every board-catalog.ts endpoint instead of the nine web-flow routes")
    args = ap.parse_args()

    global ROUTES, PREFIX
    if args.catalog:
        ROUTES = catalog_routes()
        PREFIX = "/data/v3"
    print(f"engine=duckdb (the only one) routes={len(ROUTES)} prefix={PREFIX}")

    port = args.port or _free_port()
    base = f"http://127.0.0.1:{port}"
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    env = dict(os.environ)
    env.setdefault("PYTHONUNBUFFERED", "1")
    proc = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "main:app", "--port", str(port), "--log-level", "warning"],
        cwd=here, env=env,
    )
    sampler = Sampler(proc.pid)
    sampler.start()
    report: dict = {"port": port, "phases": {}, "routes": {},
                    "engine": "duckdb",
                    "mode": "catalog" if args.catalog else "web-flow",
                    "routeCount": len(ROUTES)}
    try:
        _wait_ready(base, 300)
        report["phases"]["boot"] = {"rss_mb": sampler.current() // MB, "peak_mb": sampler.peak("boot") // MB,
                                    "seconds": round(sampler.samples[-1][0], 1)}
        print(f"boot: {report['phases']['boot']}")

        sampler.phase = "warm"
        _wait_settled(sampler, args.settle, args.settle_max)
        report["phases"]["warm"] = {"rss_mb": sampler.current() // MB, "peak_mb": sampler.peak("warm") // MB,
                                    "seconds": round(sampler.samples[-1][0], 1)}
        print(f"warm: {report['phases']['warm']}")

        sampler.phase = "seq"
        t = time.time()
        seq = _pass(base, "seq")
        for row in seq:
            row["rss_after_mb"] = None
        report["routes"]["seq"] = seq
        # per-route RSS: re-walk with a fresh sample after each so the numbers
        # are attributable (caches are warm now, so this second walk is cheap)
        sampler.phase = "seq2"
        per_route = []
        for route, params in ROUTES:
            before = sampler.current()
            t1 = time.time()
            r = requests.get(f"{base}{PREFIX}{route}", params=params, timeout=600)
            per_route.append({"route": route, "status": r.status_code, "seconds": round(time.time() - t1, 2),
                              "rss_before_mb": before // MB, "rss_after_mb": sampler.current() // MB})
        report["routes"]["seq2"] = per_route
        report["phases"]["seq"] = {"rss_mb": sampler.current() // MB,
                                   "peak_mb": max(sampler.peak("seq"), sampler.peak("seq2")) // MB,
                                   "seconds": round(time.time() - t, 1)}
        print(f"seq : {report['phases']['seq']}")
        # A 48-route catalog pass prints twice over: show the slowest ten and
        # anything that did not answer 200, which is what a reader looks for.
        shown = sorted(seq, key=lambda r: -r["seconds"])[:10] if args.catalog else seq
        for row in shown:
            print(f"   {row['route']:34s} {row['status']} {row['seconds']:7.2f}s {row['bytes']:>9d}B")
        bad_seq = [r for r in seq if r["status"] != 200]
        if bad_seq:
            print(f"   non-200: {[(r['route'], r['status']) for r in bad_seq]}")
        warm_shown = sorted(per_route, key=lambda r: -(r["rss_after_mb"] - r["rss_before_mb"]))[:10] \
            if args.catalog else per_route
        for row in warm_shown:
            print(f"   warm {row['route']:34s} {row['status']} {row['seconds']:6.2f}s "
                  f"rss {row['rss_before_mb']} -> {row['rss_after_mb']} MB")

        if not args.skip_conc:
            sampler.phase = "conc"
            t = time.time()
            with ThreadPoolExecutor(max_workers=args.workers) as ex:
                futs = [ex.submit(_pass, base, f"w{i}", False) for i in range(args.workers)]
                conc = [f.result() for f in futs]
            report["routes"]["conc"] = conc
            report["phases"]["conc"] = {"rss_mb": sampler.current() // MB, "peak_mb": sampler.peak("conc") // MB,
                                        "seconds": round(time.time() - t, 1)}
            print(f"conc: {report['phases']['conc']}")
            bad = [r for w in conc for r in w if r["status"] != 200]
            if bad:
                print(f"   non-200 under concurrency: {bad}")

        time.sleep(3)
        report["final_rss_mb"] = sampler.current() // MB
        print(f"final rss: {report['final_rss_mb']} MB; overall peak {max(r for _, r, _ in sampler.samples) // MB} MB")
    finally:
        sampler.stop()
        # Collect descendants BEFORE terminating: a venv launcher stub (see
        # Sampler._rss) does not forward termination to the real interpreter
        # it spawned, which would leave a ~1.5GB uvicorn orphaned on the port.
        try:
            descendants = psutil.Process(proc.pid).children(recursive=True)
        except psutil.Error:
            descendants = []
        proc.terminate()
        try:
            proc.wait(10)
        except subprocess.TimeoutExpired:
            proc.kill()
        for child in descendants:
            try:
                child.kill()
            except psutil.Error:
                pass
    if args.out:
        report["samples"] = [(round(t, 2), r // MB, p) for t, r, p in sampler.samples]
        with open(args.out, "w") as f:
            json.dump(report, f)
        print(f"wrote {args.out}")


if __name__ == "__main__":
    main()
