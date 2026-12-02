"""Fuzzy value search over a real v3 column: GET /data/v3/values/search
(agent-value-discovery, 16-Sep-2026).

Why this exists (`.agents/specs` value-discovery gap, verified 16-Sep): the
planner's only value knowledge is `column-values.generated.ts` — string
columns with under 100 distinct values, matched by the LLM's own guess and
`matchColumnValue`'s accent/substring rules. A HIGH-cardinality column (SKU
names, ~120+ distinct) has no such list at all, and even a low-cardinality
column's runtime lookup (the agent's old `distinct_values`) was a plain
case-insensitive substring — "Koramangla" never finds "Koramangala" because
there is no `l` before the `a` to substring-match against. This module is the
one place that answers "what value did the caller MEAN", for any column, by
scoring every candidate against the query and returning ranked results with a
similarity score, so the caller (the workflow hook, `distinct-values-tool.ts`
below) can decide confidently-one / ambiguously-several / no-match in code —
this module never decides FOR the caller, it only ranks.

Reads through `engine.relation()` / `engine.table_schema()` — the SAME
resolution the metric executor and table_profile.py use — never a raw
`read_parquet()`, so a partitioned or SQL-derived table still profiles
correctly. `v3.has_table` is the allowlist, same as `/data/v3/profile/<table>`.

**SCD2 is honoured, not assumed.** A table with an `is_current` column
(`dim_sku`, `dim_store`, `bridge_client_customer` today) is filtered to
`is_current = true` before scoring — the current name for the current id,
not a stale mrp-era label still in history. A table with no such column is
searched whole, exactly as the executor reads it.

**Duplicate names are a FEATURE of the result, not a bug to collapse.** dim_sku
has 7 current names shared by 2-3 different sku_ids (e.g. "Belly Pot Candle -
Pink" × 3). The candidate query is `SELECT DISTINCT value, id`, never
`DISTINCT value` alone — an exact-string match against a duplicated name comes
back as SEVERAL rows tied at score 1.0, which is exactly the ambiguity signal
the workflow hook needs to ask a clarifying question instead of guessing.

**Scoring — deterministic, three tiers, justified once here:**
  1. Exact match (accent/case-folded) -> 1.0.
  2. The query is a substring of the value (accent/case-folded) -> a score in
     [0.85, 1.0) that grows with how much of the value the query covers —
     0.85 for a short fragment of a long name, approaching 1.0 as the query
     covers nearly the whole value. This is what makes "Belly Pot Candle" (a
     partial SKU name) rank ALL THREE pink-candle SKUs highly — tied scores,
     several candidates, which is again the ambiguity signal, not a bug.
  3. Otherwise, Jaro-Winkler similarity (DuckDB `jaro_winkler_similarity`,
     confirmed shipped in this project's pinned duckdb==1.5.5 — see the
     pytest probe in tests/test_value_search.py) — a metric literally
     designed for short-string / name record-linkage (prefix-weighted, so a
     shared first few characters count extra), which is exactly the
     misspelling shape ("Koramangla" / "Koramangala") this endpoint exists
     for. Levenshtein/editdist3 are also shipped but unnormalized (a raw
     edit count needs a second pass to become a 0-1 score comparable across
     candidate lengths); Jaro-Winkler is already normalized and is DuckDB's
     own suggested completion for a typo'd "similarity" call, so no reason
     to build a second scorer on top of a raw distance.
  Tiers 2 and 3 are never blended (no max/weighted-sum): a substring match is
  categorically stronger evidence of intent than an edit-distance guess, and
  keeping them apart (rather than one formula) makes it possible to reason
  about and test each rule on its own.

**MIN_SCORE (0.55)** drops candidates that are just noise before they reach
the caller. Measured against every real dim_store name (11 stores) scored
against a nonsense query ("glorbnaxfoo"): the highest Jaro-Winkler score any
real name got was ~0.50. Every misspelling this endpoint is meant to catch
(single-letter transpositions/omissions on names 8+ characters) scored
0.95-0.99 in the same check. 0.55 sits just above the nonsense ceiling and
nowhere near the real-typo floor, so it is not a knob that trades recall for
precision on realistic input — it only removes candidates a human would never
call a match. The workflow hook's OWN, higher bar for silent substitution
(0.90) is a separate, deliberately more conservative decision made there.

**Bounded cost.** The candidate pool (`SELECT DISTINCT value [, id]`) is
capped at CANDIDATE_POOL_MAX, ordered by value so a truncated pool is still
deterministic (the same alphabetical prefix every time, not whatever DuckDB's
hash aggregation happens to keep). Every registered dimension table today is
two orders of magnitude under the cap; the cap exists for a future
high-cardinality text column (a free-form `reason` field), not today's data.
"""
from __future__ import annotations

import engine
import uploads
import v3

# Candidates scoring below this are dropped as noise — see module docstring
# for the measured nonsense-vs-typo gap this sits inside.
MIN_SCORE = 0.55

# A caller-requested `k` is clamped into this range — 0 candidates is a
# malformed request, 50 is already far more than any clarifying question
# should ever list.
K_DEFAULT = 5
K_MAX = 50

# See module docstring's "Bounded cost" note.
CANDIDATE_POOL_MAX = 5000

# A column with at most this many distinct values also returns them all
# (`allValues`, most rows first) — a UTM source or a channel, never a SKU name.
ALL_VALUES_MAX = 50

# column ending "_name" -> candidate id column stems, tried in order; the
# first that exists in the table's real schema is used. Covers every
# <stem>_name/<stem>_id pair in v3 today (sku, store, campaign, drop, vendor)
# from the naming convention alone — no per-table registry to keep in sync.
# A table whose id column doesn't follow the convention (dim_occasion:
# occasion_name / occasion_code) just gets no id back, which is correct: this
# endpoint promises an id "where one exists" (the spec's own words), not a
# guessed one.
_ID_SUFFIXES = ("_id", "_code")


class ValueSearchError(Exception):
    """table/column does not resolve, or the request is malformed. Callers
    map this to their own 400/404 — main.py's route to an HTTPException."""


def _id_column_for(column: str, schema: "dict[str, str]") -> "str | None":
    if not column.endswith("_name"):
        return None
    stem = column[: -len("_name")]
    for suffix in _ID_SUFFIXES:
        candidate = f"{stem}{suffix}"
        if candidate in schema:
            return candidate
    return None


def singular_phrase(query: str) -> str:
    """The query with each plural word read as its singular ("DIY block sets"
    -> "DIY block set"): a word over three letters ending in "s" but not "ss"
    loses the "s". A search relaxation only: product titles are never merged
    across plural and singular (derived_facts.title_key). Returns the query
    itself when nothing changes."""
    return " ".join(w[:-1] if len(w) > 3 and w.lower().endswith("s") and not w.lower().endswith("ss") else w
                    for w in str(query).split())


def search(table: str, column: str, query: str, k: int = K_DEFAULT) -> dict:
    """Rank `table`.`column`'s real values against `query`. Raises
    ValueSearchError for an unknown table/column or an empty query.

    Returns `{table, column, query, idColumn, isCurrentOnly, candidates,
    truncated}` — `candidates` is `[{value, id?, score}]`, already sorted
    (score desc, value asc, id asc — deterministic) and clamped to `k`.
    `truncated` is true when the underlying candidate pool itself hit
    CANDIDATE_POOL_MAX, i.e. some real value was never scored at all (as
    opposed to being scored and cut for a low rank) — a caller that wants to
    know "was this exhaustive" reads this, not `len(candidates) == k`.
    """
    q = (query or "").strip()
    if not q:
        raise ValueSearchError("query is required")
    # A session upload (uploads.py, T11) is searchable for its owner only —
    # the route binds the owner with uploads.scoped_owner, and is_live /
    # engine.relation resolve the table under that owner; anyone else's
    # upload is as unknown as a name that never existed. `column` may be
    # spelled in any case for an upload (its headers were sanitised from
    # the sheet); a universe column is exact, as before.
    if uploads.is_upload_name(table):
        if not uploads.is_live(table):
            raise ValueSearchError(f"unknown upload table {table} — attach the file again")
        column = uploads.resolve_column(table, column) or column
    elif not v3.has_table(table):
        raise ValueSearchError(f"unknown v3 table {table!r}")
    schema = engine.table_schema(table)
    if not schema:
        raise ValueSearchError(f"unknown v3 table {table!r}")
    if column not in schema:
        raise ValueSearchError(f"{table!r} has no column {column!r}")
    k = max(1, min(int(k or K_DEFAULT), K_MAX))

    src = engine.relation(table)
    value_ident = engine.quote_ident(column)
    id_column = _id_column_for(column, schema)
    id_ident = engine.quote_ident(id_column) if id_column else None
    is_current_only = "is_current" in schema and column != "is_current"

    where = [f"{value_ident} IS NOT NULL"]
    if is_current_only:
        where.append("is_current")
    where_sql = " AND ".join(where)

    # One scan for "how many distinct values are there at all" — cheap (a
    # single column) and the only way to tell a rank-based LIMIT cutoff
    # (`truncated=False`, plenty of values, most just scored low) apart from
    # a genuinely huge candidate pool (`truncated=True`, the endpoint did not
    # see every real value) without re-running the whole scored query twice.
    total_distinct = engine.run_sql(f"SELECT COUNT(DISTINCT {value_ident}) FROM {src} WHERE {where_sql}").iloc[0, 0]
    truncated = int(total_distinct or 0) > CANDIDATE_POOL_MAX

    id_select = "id, " if id_ident else ""
    id_col_sql = f", {id_ident} AS id" if id_ident else ""
    id_order = ", id ASC" if id_ident else ""
    # Two CTE levels because DuckDB cannot reference a SELECT-list alias
    # ("score") from the same query's WHERE clause — `ranked` computes it
    # once, `q` cross-joins the (one-row) normalized query so it is computed
    # once too, never re-evaluated per candidate row.
    # A plural phrase names the singular items it covers (fix 2, 6-Oct-2026,
    # PilotStore Ask s1): "DIY block sets" is contained in no SKU name, "DIY
    # Block Set" is in 98. The substring tier also tries the singular form;
    # `matchedPhrase` tells the caller which phrase the values contain.
    singular = singular_phrase(q)
    scored_sql = f"""
        WITH q AS (SELECT lower(strip_accents(CAST(? AS VARCHAR))) AS nq, lower(strip_accents(CAST(? AS VARCHAR))) AS sq),
        candidates AS (
            SELECT DISTINCT {value_ident} AS value{id_col_sql}
            FROM {src}
            WHERE {where_sql}
            ORDER BY value
            LIMIT {CANDIDATE_POOL_MAX}
        ),
        ranked AS (
            SELECT candidates.value, {id_select}
                CASE
                    WHEN lower(strip_accents(candidates.value)) = q.nq THEN 1.0
                    WHEN q.nq != '' AND contains(lower(strip_accents(candidates.value)), q.nq)
                        THEN 0.85 + 0.15 * LEAST(1.0, LENGTH(q.nq)::DOUBLE / GREATEST(LENGTH(candidates.value), 1))
                    WHEN q.sq != q.nq AND q.sq != '' AND contains(lower(strip_accents(candidates.value)), q.sq)
                        THEN 0.85 + 0.15 * LEAST(1.0, LENGTH(q.sq)::DOUBLE / GREATEST(LENGTH(candidates.value), 1))
                    ELSE jaro_winkler_similarity(lower(strip_accents(candidates.value)), q.nq)
                END AS score
            FROM candidates, q
        )
        SELECT value, {id_select}score FROM ranked
        WHERE score >= ?
        ORDER BY score DESC, value ASC{id_order}
        LIMIT ?
    """
    result = engine.run_sql(scored_sql, [q, singular, MIN_SCORE, k])

    candidates = []
    for row in result.itertuples(index=False):
        rowd = row._asdict()
        entry: dict = {"value": rowd["value"], "score": round(float(rowd["score"]), 4)}
        if id_ident:
            entry["id"] = engine.scalar_value(rowd["id"])
        candidates.append(entry)

    # Every stored value, most rows first, when the column is small enough to
    # list (2-Oct J6: "instagram" found nothing confident because the store
    # writes `ig`). The caller resolves a known alias against it, and when
    # nothing matches says which values DO exist instead of reporting zero.
    all_values = None
    if int(total_distinct or 0) <= ALL_VALUES_MAX:
        counted = engine.run_sql(
            f"SELECT {value_ident} AS value, COUNT(*) AS n FROM {src} WHERE {where_sql} "
            f"GROUP BY 1 ORDER BY n DESC, value ASC")
        all_values = [{"value": engine.scalar_value(r.value), "rows": int(r.n)} for r in counted.itertuples(index=False)]

    import unicodedata  # noqa: PLC0415

    def folded(v) -> str:
        return "".join(ch for ch in unicodedata.normalize("NFKD", str(v)) if not unicodedata.combining(ch)).lower()

    matched_phrase = q
    if singular != q and candidates:
        nq, sq = folded(q), folded(singular)
        if not any(nq in folded(c["value"]) for c in candidates) and any(sq in folded(c["value"]) for c in candidates):
            matched_phrase = singular
    return {
        "table": table, "column": column, "query": q,
        "idColumn": id_column, "isCurrentOnly": is_current_only,
        "candidates": candidates, "truncated": truncated,
        "allValues": all_values,
        **({"matchedPhrase": matched_phrase} if matched_phrase != q else {}),
    }


# ── Candidate description (17-Sep-2026, ask-value-discovery-wording) ─────────
#
# search()'s ambiguous case (several tied candidates) used to leave the
# caller with only {value, id, score} to build a clarifying question from —
# fine when the values themselves differ, useless when they don't: all
# three disc-02 SKUs (sku-candles-01/08/15) share the exact sku_name "Belly
# Pot Candle - Pink", so "matches sku-candles-01, sku-candles-08 or
# sku-candles-15" means nothing to a store owner. describe() fetches a
# CURATED, per-table allowlist of the columns that actually tell two
# same-named rows apart — never an arbitrary column, so this can never turn
# into a general "SELECT any column" endpoint. Only dim_sku is wired today
# (the only case this bank exercises); a table with no allowlist entry
# raises DescribeError, the same "no candidate is confident enough to guess
# from" shape workflow-value-discovery.ts's caller already falls through
# safely on.

DESCRIBE_COLUMNS: "dict[str, list[str]]" = {
    "dim_sku": ["subcategory", "list_price", "character_ip", "discontinued_date", "occasion_tag"],
}


class DescribeError(Exception):
    """table has no declared describe-columns, or the id column doesn't
    resolve — callers map this to a 404/400 the same way ValueSearchError
    is mapped, and the TS caller's job is to fall back to value+id, never
    to surface this as a broken answer."""


def describe(table: str, id_column: str, ids: "list[str]") -> "list[dict]":
    """The DESCRIBE_COLUMNS[table] attribute values for each of `ids` —
    `[{"id": ..., <col>: ...}, ...]`, one row per id actually found (a
    stale/typo'd id is just absent, never an error). is_current-filtered
    when the table carries that column, the SAME row search() would have
    scored. Column values pass through engine.scalar_value verbatim — no
    formatting, no "which columns differ" decision: that comparison and all
    display formatting is the caller's job (workflow-value-discovery.ts),
    same "data service computes/serves, caller decides what to DO with it"
    split every other endpoint here keeps.
    """
    cols = DESCRIBE_COLUMNS.get(table)
    if not cols:
        raise DescribeError(f"no describe columns declared for {table!r}")
    if not v3.has_table(table):
        raise DescribeError(f"unknown v3 table {table!r}")
    schema = engine.table_schema(table)
    if not schema:
        raise DescribeError(f"unknown v3 table {table!r}")
    if id_column not in schema:
        raise DescribeError(f"{table!r} has no column {id_column!r}")
    real_cols = [c for c in cols if c in schema]
    if not real_cols or not ids:
        return []

    src = engine.relation(table)
    id_ident = engine.quote_ident(id_column)
    select_sql = ", ".join(f"{engine.quote_ident(c)} AS {engine.quote_ident(c)}" for c in real_cols)
    placeholders = ", ".join(["?"] * len(ids))
    where = [f"{id_ident} IN ({placeholders})"]
    if "is_current" in schema:
        where.append("is_current")
    where_sql = " AND ".join(where)

    result = engine.run_sql(f"SELECT {id_ident} AS id, {select_sql} FROM {src} WHERE {where_sql}", list(ids))

    rows = []
    for row in result.itertuples(index=False):
        rowd = row._asdict()
        entry: dict = {"id": engine.scalar_value(rowd["id"])}
        for c in real_cols:
            entry[c] = engine.scalar_value(rowd[c])
        rows.append(entry)
    return rows
