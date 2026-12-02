"""One-off: run the incident detector over a tenant's LOCAL data and print what it finds.

    cd services/data
    .venv/Scripts/python.exe tools/seed_incidents_local.py \
        --tenant t_pilot \
        --canonical "C:/Users/Abhishek Anand/Projects/gg-data/canonical/tenant=t_pilot" \
        --brand-v3 "C:/Users/Abhishek Anand/Projects/_work/munim-brands-v2/t_pilot/v3" \
        --today 2026-10-05 --out <scratch dir>

Works in a throwaway DATA_DIR (`--out`), never the dev data folder: orders come from the
canonical folder; when it has no sessions tables (the local PilotStore copy does not), they are
rebuilt from the brand folder's native_session_funnel_hourly (overall rows: day, hour, sessions;
sessions_daily as their sum, so no bot column and no bot check). With `--confirm-spike-cause`
the first sessions spike row gets that cause as a person's confirmed verdict, in the throwaway
register only. Writes the register and data_incidents.json under `--out` and prints a table.
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
from datetime import date, datetime, time, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))

import duckdb  # noqa: E402

import incident_detect  # noqa: E402
import incidents  # noqa: E402
import tenancy  # noqa: E402
from models.munim import incidents_file  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--tenant", required=True)
    ap.add_argument("--canonical", required=True)
    ap.add_argument("--brand-v3")
    ap.add_argument("--today", required=True, help="the shop's current day (not judged)")
    ap.add_argument("--tz", default="Asia/Kolkata")
    ap.add_argument("--out", required=True)
    ap.add_argument("--confirm-spike-cause")
    a = ap.parse_args(argv)
    out = Path(a.out)
    tenancy.DATA_DIR = out
    canon = tenancy.canonical_path(a.tenant, "orders").parent
    canon.mkdir(parents=True, exist_ok=True)
    src = Path(a.canonical)
    for t in ("orders", "sessions_daily", "sessions_hourly"):
        if (src / f"{t}.parquet").exists():
            shutil.copy2(src / f"{t}.parquet", canon / f"{t}.parquet")
    hourly = Path(a.brand_v3 or "") / "native_session_funnel_hourly.parquet"
    if not (canon / "sessions_hourly.parquet").exists() and a.brand_v3 and hourly.exists():
        con = duckdb.connect()
        h = tenancy.sql_path(hourly)
        con.execute(f"""COPY (SELECT CAST(period_start AS DATE) AS day, hour(period_start) AS hour, sessions
                       FROM read_parquet('{h}') WHERE segment_type = 'overall')
                       TO '{tenancy.sql_path(canon / 'sessions_hourly.parquet')}' (FORMAT parquet)""")
        con.execute(f"""COPY (SELECT CAST(period_start AS DATE) AS day, sum(sessions) AS sessions
                       FROM read_parquet('{h}') WHERE segment_type = 'overall' GROUP BY 1)
                       TO '{tenancy.sql_path(canon / 'sessions_daily.parquet')}' (FORMAT parquet)""")
        con.close()
    now = datetime.combine(date.fromisoformat(a.today), time(6, 0), tzinfo=timezone.utc)
    res = incident_detect.run(a.tenant, tz=a.tz, now=now)
    if a.confirm_spike_cause:
        for r in incidents.read(a.tenant):
            if r["kind"] == "spike" and r["metric"] == "sessions":
                incidents.set_status(a.tenant, r["id"], status="confirmed", cause=a.confirm_spike_cause, now=now)
                break
    # a second run: the register must not grow (dedupe) and the person's verdict must stay
    again = incident_detect.run(a.tenant, tz=a.tz, now=now)
    doc = incidents_file.build(a.tenant, now=now)
    (out / incidents_file.FILE).write_text(json.dumps(doc, indent=2), encoding="utf-8")
    print(json.dumps({"first": res, "second": again}, indent=1))
    print("| table | kind | metric | from | to | worst day | observed | expected | pct | status | cause |")
    print("|---|---|---|---|---|---|---|---|---|---|---|")
    for r in incidents.read(a.tenant):
        m = r.get("magnitude") or {}
        print(f"| {r['table']} | {r['kind']} | {r['metric']} | {r['date_from']} | {r['date_to']} | {m.get('day')} | "
              f"{m.get('observed')} {m.get('unit')} | {m.get('expected')} | {m.get('pct')} | {r['status']} | {r.get('cause') or ''} |")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
