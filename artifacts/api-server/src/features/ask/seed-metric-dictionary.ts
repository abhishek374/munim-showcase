/**
 * Seeds metric_dictionary_entry so EVERY semantic-layer metric has a row —
 * the dictionary is the whole layer, not a hand-picked ten (Abhishek, 6-Sep:
 * "are all the metrics visible in metric dictionary currently?" — they were
 * not; 10 of 184 were).
 *
 * Idempotent by (client_id, metric_table, metric_name), same discipline as
 * seedExamplePulses: safe on every boot, only ever inserts what's missing.
 * Existing rows are never touched here — once a row exists, edits to it go
 * through the dictionary API and its own changelog, not this seeder re-
 * asserting seed values over a curator's changes. The original nine keep the
 * labels METRIC_DICTIONARY_SEED gave them; every other metric starts from its
 * semantic-layer displayName and the table's grain, filed under the domain
 * its table belongs to (TABLE_DOMAIN) for a curator to refine.
 */
import { brandClientId } from "../../lib/brand-context.js";
import { db, metricDictionaryEntry, metricDictionaryChangelog } from "@workspace/db";
import { eq } from "drizzle-orm";
import { METRIC_DICTIONARY_SEED, SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import { logger } from "../../lib/logger.js";


/** Reasonable starting domain per seed row — a curator can change this later. */
const SEED_DOMAIN: Record<string, string> = {
  net_sales: "sales",
  bills: "sales",
  avg_bill_value: "sales",
  baseline: "sales",
  mtd_pace: "sales",
  sell_through_by_drop: "product",
  attach_rate: "sales",
  frozen_capital: "inventory",
  incremental_lift_pp: "marketing",
  identified_sales: "sales",
};

/** Semantic table → dictionary domain. Anything unlisted files as uncategorized. */
export const TABLE_DOMAIN: Record<string, string> = {
  v4_trading_day: "sales",
  order_lines: "sales",
  sales_sku_day: "sales",
  sales_line: "sales",
  hourly_billing: "sales",
  stores: "sales",
  targets: "sales",
  business_targets: "sales",
  v4_customer_day: "sales",
  customer_cohorts: "sales",
  v4_input_metrics: "ops",
  v4_inventory_current: "inventory",
  v4_inventory_snapshot: "inventory",
  v4_stock_movement: "inventory",
  fact_returns: "inventory",
  products: "product",
  drops: "product",
  drop_sellthrough: "product",
  sku_weekly_sales: "product",
  fact_price_change: "product",
  campaigns: "marketing",
  fact_web_event: "website",
  fact_web_event_item: "website",
  fact_order_line: "website",
  fact_site_probe_minute: "website",
  native_session_funnel_hourly: "website",
  native_sales_hourly: "website",
  native_search_daily: "website",
};

interface SeedRow {
  table: string;
  name: string;
  label: string;
  grain: string;
  domain: string;
  /** "curated" for the hand-picked originals; "candidate" for rows the
   *  semantic layer supplied (the schema's own auto-sync marker). */
  source: "curated" | "candidate";
  note: string;
}

/** The full seed: the curated nine first (their labels win), then every
 *  other metric in the layer. */
export function dictionarySeedRows(): SeedRow[] {
  const rows: SeedRow[] = [];
  const seen = new Set<string>();
  for (const e of METRIC_DICTIONARY_SEED) {
    seen.add(`${e.table}.${e.name}`);
    rows.push({
      table: e.table,
      name: e.name,
      label: e.label,
      grain: e.grain,
      domain: SEED_DOMAIN[e.name] ?? TABLE_DOMAIN[e.table] ?? "uncategorized",
      source: "curated",
      note: "Seeded from the original Metric Dictionary array",
    });
  }
  for (const t of Object.values(SEMANTIC_LAYER.tables)) {
    for (const m of t.metrics) {
      const ref = `${t.name}.${m.name}`;
      if (seen.has(ref)) continue;
      seen.add(ref);
      rows.push({
        table: t.name,
        name: m.name,
        label: m.displayName,
        grain: t.grain,
        domain: TABLE_DOMAIN[t.name] ?? "uncategorized",
        source: "candidate",
        note: "Seeded from the semantic layer so every metric has a dictionary row",
      });
    }
  }
  return rows;
}

export async function seedMetricDictionary(): Promise<void> {
  const existing = await db
    .select({ table: metricDictionaryEntry.metricTable, name: metricDictionaryEntry.metricName })
    .from(metricDictionaryEntry)
    .where(eq(metricDictionaryEntry.clientId, brandClientId()));
  const have = new Set(existing.map((r) => `${r.table}.${r.name}`));

  let inserted = 0;
  for (const row of dictionarySeedRows()) {
    if (have.has(`${row.table}.${row.name}`)) continue;
    const [created] = await db
      .insert(metricDictionaryEntry)
      .values({
        clientId: brandClientId(),
        metricTable: row.table,
        metricName: row.name,
        label: row.label,
        grain: row.grain,
        domain: row.domain,
        source: row.source,
        ...(row.source === "candidate" ? { candidateReason: "semantic-layer sync" } : {}),
        status: "active",
      })
      .returning();
    if (!created) continue;
    inserted += 1;
    await db.insert(metricDictionaryChangelog).values({
      entryId: created.id,
      action: "created",
      before: null,
      after: created as unknown as object,
      note: row.note,
    });
  }
  logger.info({ inserted, total: have.size + inserted }, "Metric dictionary seed verified (metric_dictionary_entry)");
}
