"""Derived virtual dimensions — categorical splits computed at runtime from a
table's own rows, never stored as a column.

One module per DOMAIN (customer.py, product.py, ...), never per table: a rule
is written once and bound to whichever tables carry the columns it needs. The
binding is main.py `_VIRTUAL_DIMS` (physical table, dimension name) -> rule;
the planner-facing declaration is api-server semantic-layer/virtual-dimensions.ts
(semantic table key). Keep the three in step when adding an entry.

Rules are pure — no FastAPI, no data loading — so each domain module is
unit-testable in isolation (tests/test_virtual_dims_<domain>.py). This file
deliberately re-exports nothing: import a rule from its domain module so the
binding in _VIRTUAL_DIMS says which domain it belongs to.

Not every domain binds through _VIRTUAL_DIMS. dates.py holds the CALENDAR
rollups (`week` — the Saturday week-ending date), which need no per-table
binding at all: they are one expression over whatever date column the table
has, compiled in metric_sql.run_simple next to the derived `month`, so they
work on every dated table. The module still lives here because it is the same
kind of thing — a rule about how to bucket a row, written once, so the
compiler and v3's published weekly tables cannot hold two opinions about which
Saturday a Wednesday belongs to.
"""
