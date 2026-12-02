/**
 * Target store — DB-backed with an in-process read cache.
 *
 * Targets used to be a Map seeded at boot, so every edit vanished on restart.
 * They now live in the `target` table.
 *
 * Why the cache: getRevenueTarget() is called once per store inside
 * the pulse store list and again for every board KPI. Going to Postgres on each
 * call would turn one page load into dozens of round trips. The DB is the
 * durable store; this map is a read-through cache refreshed on write and on
 * boot. Keeping the getters synchronous also means the existing call sites in
 * analytics/routes/network.ts did not have to change.
 */
import { brandClientId, brandState } from "../../../lib/brand-context.js";
import { and, eq } from "drizzle-orm";
import { db, target } from "@workspace/db";
import { logger } from "../../../lib/logger.js";
import { getBrand } from "../../../lib/brand-profile.js";

export type TargetMetric = "revenue" | "bills" | "avgBill" | "sellThrough" | "attachRate";
export type TargetGrain = "store" | "category" | "region" | "network";

export const TARGET_METRICS: TargetMetric[] = [
  "revenue",
  "bills",
  "avgBill",
  "sellThrough",
  "attachRate",
];
export const TARGET_GRAINS: TargetGrain[] = ["store", "category", "region", "network"];

export interface TargetEntry {
  id?: string;
  storeId: string; // retained name: entityId at store grain (existing callers rely on it)
  entityLabel?: string;
  metric: TargetMetric;
  grain: TargetGrain;
  period: string; // "YYYY-MM"
  value: number;
}



// ─── Seed data (unchanged figures, now used only to populate the table once) ──

const STORE_NAMES: Record<string, string> = {
  s1: "Jayanagar",
  s2: "Koramangala",
  s3: "Indiranagar",
  s4: "HSR Layout",
  s5: "Whitefield",
  s6: "Malleshwaram",
  s7: "JP Nagar",
  s8: "Sadashivanagar",
  s9: "Banashankari",
  s10: "Yelahanka",
  s11: "Electronic City",
};

const AUG_REVENUE: Record<string, number> = {
  s1: 4600000, s2: 5200000, s3: 4800000, s4: 3200000, s5: 3900000,
  s6: 2800000, s7: 3000000, s8: 3600000, s9: 2400000, s10: 2200000, s11: 2700000,
};
const JUL_REVENUE: Record<string, number> = {
  s1: 4400000, s2: 5000000, s3: 4600000, s4: 3100000, s5: 3700000,
  s6: 2700000, s7: 2900000, s8: 3500000, s9: 2300000, s10: 2100000, s11: 2600000,
};
const AUG_BILLS: Record<string, number> = {
  s1: 9300, s2: 11400, s3: 10400, s4: 7200, s5: 8600,
  s6: 6300, s7: 6800, s8: 8000, s9: 5700, s10: 5100, s11: 6200,
};
const JUL_BILLS: Record<string, number> = {
  s1: 9000, s2: 11000, s3: 10000, s4: 7000, s5: 8300,
  s6: 6100, s7: 6600, s8: 7700, s9: 5500, s10: 4900, s11: 6000,
};
const AUG_AVG_BILL: Record<string, number> = {
  s1: 495, s2: 456, s3: 462, s4: 444, s5: 453,
  s6: 444, s7: 441, s8: 450, s9: 421, s10: 431, s11: 435,
};
const JUL_AVG_BILL: Record<string, number> = {
  s1: 489, s2: 455, s3: 460, s4: 443, s5: 446,
  s6: 443, s7: 439, s8: 455, s9: 418, s10: 429, s11: 433,
};

// ─── Cache ────────────────────────────────────────────────────────────────────

const key = (metric: string, grain: string, entityId: string, period: string) =>
  `${metric}:${grain}:${entityId}:${period}`;

const cache_st = brandState(() => ({ v: new Map<string, TargetEntry>() })); // per brand (multi-brand)
const loaded_st = brandState(() => ({ v: false })); // per brand (multi-brand)

function put(e: TargetEntry) {
  cache_st().v.set(key(e.metric, e.grain, e.storeId, e.period), e);
}

/** Load the whole table into the cache. Cheap — a few hundred rows at most. */
export async function loadTargets(): Promise<void> {
  const rows = await db.select().from(target).where(eq(target.clientId, brandClientId()));
  const next = new Map<string, TargetEntry>();
  for (const r of rows) {
    next.set(key(r.metric, r.grain, r.entityId, r.period), {
      id: r.id,
      storeId: r.entityId,
      entityLabel: r.entityLabel,
      metric: r.metric as TargetMetric,
      grain: r.grain as TargetGrain,
      period: r.period,
      value: r.value,
    });
  }
  cache_st().v = next;
  loaded_st().v = true;
}

/**
 * Seed the store-grain revenue/bills/avgBill targets if the table is empty.
 * Idempotent: only inserts when there is nothing for that metric×period.
 */
export async function seedTargets(): Promise<void> {
  try {
    const existing = await db
      .select({ id: target.id })
      .from(target)
      .where(eq(target.clientId, brandClientId()))
      .limit(1);

    // A brand folder (MUNIM_BRAND_DIR) never gets the legacy PilotStore store
    // targets seeded into it: its stores are not s1..s11.
    if (existing.length === 0 && !getBrand()) {
      const rows: {
        clientId: string;
        metric: string; grain: string; entityId: string; entityLabel: string;
        period: string; value: number;
      }[] = [];

      const add = (metric: string, period: string, data: Record<string, number>) => {
        for (const [storeId, value] of Object.entries(data)) {
          rows.push({
            clientId: brandClientId(),
            metric,
            grain: "store",
            entityId: storeId,
            entityLabel: STORE_NAMES[storeId] ?? storeId,
            period,
            value,
          });
        }
      };

      add("revenue", "2026-08", AUG_REVENUE);
      add("revenue", "2026-07", JUL_REVENUE);
      add("bills", "2026-08", AUG_BILLS);
      add("bills", "2026-07", JUL_BILLS);
      add("avgBill", "2026-08", AUG_AVG_BILL);
      add("avgBill", "2026-07", JUL_AVG_BILL);

      await db.insert(target).values(rows).onConflictDoNothing();
      logger.info({ count: rows.length }, "Seeded targets");
    }

    await loadTargets();
  } catch (err) {
    // A failure here must not take the server down, but MTD pace will read 0
    // until it succeeds — so log loudly rather than silently.
    logger.error({ err }, "Failed to seed/load targets — MTD pace will be unavailable");
  }
}

// ─── Reads (synchronous, cache-backed) ────────────────────────────────────────

export function getAllTargets(): TargetEntry[] {
  return Array.from(cache_st().v.values());
}

export function getTargets(metric: TargetMetric, grain: TargetGrain, period?: string): TargetEntry[] {
  return Array.from(cache_st().v.values()).filter(
    (t) => t.metric === metric && t.grain === grain && (!period || t.period === period),
  );
}

export function getTarget(
  storeId: string,
  metric: TargetMetric,
  period: string,
): TargetEntry | undefined {
  return cache_st().v.get(key(metric, "store", storeId, period));
}

/** Monthly revenue target for a store+period. 0 when unset. */
export function getRevenueTarget(storeId: string, period: string): number {
  return cache_st().v.get(key("revenue", "store", storeId, period))?.value ?? 0;
}

/** Network total = sum of store revenue targets for the period. */
export function getNetworkRevenueTarget(period: string): number {
  let total = 0;
  for (const e of cache_st().v.values()) {
    if (e.metric === "revenue" && e.grain === "store" && e.period === period) total += e.value;
  }
  return total;
}

export function isLoaded(): boolean {
  return loaded_st().v;
}

// ─── Write ────────────────────────────────────────────────────────────────────

export async function setTarget(input: {
  entityId: string;
  entityLabel?: string;
  metric: TargetMetric;
  grain?: TargetGrain;
  period: string;
  value: number;
  updatedBy?: string;
}): Promise<TargetEntry> {
  const grain = input.grain ?? "store";
  const entityLabel =
    input.entityLabel ?? STORE_NAMES[input.entityId] ?? input.entityId;

  const [row] = await db
    .insert(target)
    .values({
      clientId: brandClientId(),
      metric: input.metric,
      grain,
      entityId: input.entityId,
      entityLabel,
      period: input.period,
      value: Math.round(input.value),
      updatedBy: input.updatedBy ?? "admin",
    })
    .onConflictDoUpdate({
      target: [target.clientId, target.metric, target.grain, target.entityId, target.period],
      set: { value: Math.round(input.value), updatedAt: new Date() },
    })
    .returning();

  const entry: TargetEntry = {
    id: row?.id,
    storeId: input.entityId,
    entityLabel,
    metric: input.metric,
    grain,
    period: input.period,
    value: Math.round(input.value),
  };
  // Write-through: MTD pace must reflect the edit immediately.
  put(entry);
  return entry;
}

/** Bulk upsert — backs the "Upload plan" flow. */
export async function setTargetsBulk(
  entries: {
    entityId: string;
    entityLabel?: string;
    metric: TargetMetric;
    grain?: TargetGrain;
    period: string;
    value: number;
  }[],
): Promise<number> {
  let n = 0;
  for (const e of entries) {
    await setTarget(e);
    n++;
  }
  return n;
}

export async function deleteTargetRow(id: string): Promise<void> {
  await db.delete(target).where(and(eq(target.id, id), eq(target.clientId, brandClientId())));
  await loadTargets();
}
