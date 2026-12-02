/**
 * The Sales Deep Dive server-side scan mirrors the client provider's three
 * rules exactly — same ids, bands, impacts and titles — and keys both store
 * items on the store (§18.3), so a store flagged twice is one ledger row.
 * Pure: `translate` only; the snapshot reads are exercised by the real-data
 * run recorded in HANDOFF §20.
 */
import { describe, expect, it } from "vitest";
import type { TradingRow } from "@workspace/board-grammar";
import { ledgerKeyForItem, ledgerKeyForTarget, networkTarget } from "../investigation-target.js";
import { NETWORK_PULSE, translate, type NetworkPulseInputs } from "./network-pulse.js";

const LATEST = "2026-08-08";

function day(storeId: string, date: string, netSales: number, forecastNetSales: number | null, bills = 100): TradingRow {
  const cogs = netSales * 0.5;
  return {
    date,
    storeId,
    netSales,
    grossSales: netSales * 1.05,
    discount: netSales * 0.05,
    cogs,
    units: bills * 2,
    bills,
    forecastNetSales,
    baseline: null,
    grossProfit: netSales - cogs,
    baselineProfit: null,
  };
}

function daysBack(n: number): string {
  const [y, m, d] = LATEST.split("-").map(Number);
  const x = new Date(y!, m! - 1, d! - n);
  const p = (v: number) => String(v).padStart(2, "0");
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`;
}

/** Two stores; s1 missed yesterday by 10 %, s2 beat it. Month pace: s1 is behind, s2 ahead. */
function inputs(over: Partial<NetworkPulseInputs> = {}): NetworkPulseInputs {
  const storeRows: TradingRow[] = [];
  for (let i = 0; i < 30; i++) {
    const date = daysBack(i);
    storeRows.push(day("s1", date, i === 0 ? 90_000 : 100_000, 100_000));
    storeRows.push(day("s2", date, i === 0 ? 110_000 : 100_000, 100_000));
  }
  const netRows: TradingRow[] = [];
  for (let i = 0; i < 30; i++) netRows.push(day("NETWORK", daysBack(i), 200_000, 200_000, 200));
  return {
    latest: LATEST,
    stores: [
      { storeId: "s1", storeName: "Yelahanka" },
      { storeId: "s2", storeName: "Jayanagar" },
    ],
    storeRows,
    netRows,
    forwardNetRows: Array.from({ length: 28 }, () => ({ forecastNetSales: 210_000 })),
    storeForecastRows: [],
    // August: s1 needs 6 L for the month; 8 days gone at 1 L/day = 8 L MTD → well ahead… so give it a target it is behind on.
    targets: [
      { storeId: "s1", month: "2026-08", target: 5_000_000 },
      { storeId: "s2", month: "2026-08", target: 2_000_000 },
    ],
    ...over,
  };
}

describe("scan/network-pulse translate", () => {
  it("flags the store furthest below yesterday's expectation with the client's id, band, impact and title", () => {
    const items = translate(inputs());
    const worst = items.find((i) => i.itemId.startsWith("store-vs-expected:"));
    expect(worst).toMatchObject({
      boardSlug: NETWORK_PULSE.slug,
      sourceTileKey: "network-pulse:needs-you",
      itemId: "store-vs-expected:s1",
      severity: "act_today", // −10 % ≤ −8
      impactRupees: 10_000,
      title: "Yelahanka sold 10% less than forecast yesterday",
      entity: { kind: "store", id: "s1", label: "Yelahanka" },
    });
    expect(worst!.target).toMatchObject({ table: "v4_trading_day", metric: "net_sales", filters: [{ column: "store_id", op: "eq", value: "Yelahanka" }], windowDays: 7 });
  });

  it("uses needs_look between −3 % and −8 %, and nothing at all inside −3 %", () => {
    const mild = inputs();
    mild.storeRows = mild.storeRows.map((r) => (r.storeId === "s1" && r.date === LATEST ? { ...r, netSales: 95_000 } : r));
    expect(translate(mild).find((i) => i.itemId === "store-vs-expected:s1")?.severity).toBe("needs_look");

    const fine = inputs();
    fine.storeRows = fine.storeRows.map((r) => (r.storeId === "s1" && r.date === LATEST ? { ...r, netSales: 98_000 } : r));
    expect(translate(fine).find((i) => i.itemId.startsWith("store-vs-expected:"))).toBeUndefined();
  });

  it("flags the store furthest behind its month pace on the same store entity, so the two items share one ledger row", () => {
    const items = translate(inputs());
    const pace = items.find((i) => i.itemId.startsWith("store-vs-pace:"));
    expect(pace).toMatchObject({ itemId: "store-vs-pace:s1", title: "Yelahanka is behind its August target", entity: { kind: "store", id: "s1" } });
    expect(pace!.impactRupees).toBeGreaterThan(0);
    const expected = items.find((i) => i.itemId === "store-vs-expected:s1")!;
    // One real-world thing (§18.3): both items key to the store, and both investigate the same target.
    expect(ledgerKeyForItem(pace!)).toBe("entity|store|s1");
    expect(ledgerKeyForItem(expected)).toBe(ledgerKeyForItem(pace!));
    expect(ledgerKeyForTarget(pace!.target!)).toBe(ledgerKeyForTarget(expected.target!));
  });

  it("emits the forward-28 note as worth_knowing with no entity, investigating the whole business's 28 days", () => {
    const items = translate(inputs());
    const fwd = items.find((i) => i.itemId === "forward-28");
    expect(fwd).toMatchObject({ severity: "worth_knowing", entity: null, title: "Sales over the next 28 days should be about ₹58.8L" });
    expect(fwd!.target).toEqual(networkTarget());
    expect(ledgerKeyForTarget(fwd!.target!)).toBe("v4_trading_day.net_sales||28d");
    // 28 × 2.1 L forecast against 28 × 2 L just gone.
    expect(fwd!.impactRupees).toBe(28 * 210_000 - 28 * 200_000);
    expect(ledgerKeyForItem(fwd!)).toBe("item|network-pulse|forward-28");
  });

  it("emits nothing without a latest day, and no forward note without a forecast", () => {
    expect(translate(inputs({ latest: null }))).toEqual([]);
    expect(translate(inputs({ forwardNetRows: [] })).find((i) => i.itemId === "forward-28")).toBeUndefined();
  });

  it("sums the 28 days after latest, not the whole forward horizon (a brand forecast runs to month end)", () => {
    // PilotStore, 4-Oct-2026: 30 forward rows (2–31 Oct) were summed as "Next 28 days".
    const thirty = Array.from({ length: 30 }, (_, i) => ({ date: daysBack(-(i + 1)), forecastNetSales: 210_000 }));
    const fwd = translate(inputs({ forwardNetRows: thirty })).find((i) => i.itemId === "forward-28")!;
    expect(fwd.title).toBe("Sales over the next 28 days should be about ₹58.8L");
    expect(fwd.impactRupees).toBe(28 * 210_000 - 28 * 200_000);
  });
});

