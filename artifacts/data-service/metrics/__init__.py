"""
v4 metric functions — one module per board/domain (inventory, sales, …).

Each function reuses the board's OWN computation (the helpers in v3.py) so a
board tile and Ask's /data/metric executor return the same number. The modules
here are assembled into the executable registry in ../metric_registry.py, and
documented for review in ../METRICS.md.

Contract: fn(dimension=None, filters=None, date_range=None) -> float | None |
[{<dim>: value, "value": float}, ...]. Slice by passing a dimension/filter;
never write a separate metric per dimension value.
"""
