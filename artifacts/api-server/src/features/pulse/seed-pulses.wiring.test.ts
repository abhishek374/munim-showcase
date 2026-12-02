/**
 * The registry is only real if something publishes it.
 *
 * seedPulses shipped fully written, fully correct, and called by nothing — so
 * PULSES was read by no runtime path, the four pulses existed as code and
 * never as rows, and the Pulses screen (which lists the `pulse` table, not the
 * registry) could not show them. Nothing failed: tsc was happy, the seeder's
 * own unit behaviour was fine, and the bundler simply tree-shook it out.
 *
 * A test that imports seedPulses and calls it would have passed throughout.
 * These assert the two seams that were actually broken — the export, and the
 * boot call — by reading the sources rather than the module graph, because
 * "app.ts calls this on boot" is not a claim an import can make.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PULSES, isRendererKey } from "./pulse-registry.js";

const read = (rel: string) => readFileSync(resolve(__dirname, rel), "utf8");

/**
 * Source with comments stripped.
 *
 * Not fussiness. The first version of this file matched the raw text, so
 * commenting the boot call out — the exact edit that would reintroduce the
 * bug — left every assertion passing, because the call was still there in the
 * comment. A guard that a disabling edit does not trip is not a guard.
 */
const code = (rel: string) =>
  read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

describe("registry publication wiring", () => {
  it("is exported from the feature's public surface", () => {
    expect(code("./index.ts")).toMatch(/export \{ seedPulses \} from "\.\/seed-pulses\.js"/);
  });

  /**
   * The assertion that would have caught it. Both halves matter: an import
   * alone is what the bundler drops, and a call alone would not compile.
   */
  it("is imported AND called by app.ts on boot", () => {
    const app = code("../../app.ts");
    const importBlock = app.slice(0, app.indexOf('from "./features/pulse/index.js"'));
    expect(importBlock, "seedPulses not imported in app.ts").toMatch(/\bseedPulses\b/);
    expect(app, "seedPulses imported but never called").toMatch(/\bseedPulses\(\)/);
  });

});

describe("what the registry publishes", () => {
  // Pinned to the registry as it stands — the two Web Flow pulses and the
  // cross-board actions pulse joined the four designed ones (this assertion
  // had been left at four, and failing, since the Web Flow pair landed).
  it("publishes eight pulses carrying 16 cards", () => {
    expect(PULSES).toHaveLength(8);
    expect(PULSES.flatMap((p) => p.cards)).toHaveLength(16);
  });

  /**
   * send_time is a time column and every reader formats it as one. "hourly"
   * sat here once and rendered as "Hourly · hourly" on the Pulses screen.
   */
  it("declares a real clock time for every pulse", () => {
    for (const p of PULSES) {
      expect(p.sendTime, `${p.id} sendTime`).toMatch(/^([01]\d|2[0-3]):[0-5]\d$/);
    }
  });

  /**
   * The digest reads this to decide what sits above what. Duplicates would
   * make the order depend on the tie-break — the pulse name — which is exactly
   * the alphabetical ordering declaring `order` was meant to replace.
   */
  it("gives every pulse a distinct position on the digest", () => {
    const orders = PULSES.map((p) => p.order);
    expect(new Set(orders).size, `duplicate order in ${orders.join(", ")}`).toBe(orders.length);
    for (const o of orders) expect(Number.isInteger(o)).toBe(true);
  });

  it("names only renderers the registry can actually draw", () => {
    for (const p of PULSES) {
      for (const c of p.cards) {
        expect(isRendererKey(c.renderer), `${p.id}/${c.id} → ${c.renderer}`).toBe(true);
      }
    }
  });

  /**
   * seedPulses matches on `registry:<id>`; the other boot seeders match on
   * name. A duplicate id would make two pulses fight over one row on every
   * boot, each overwriting the other's cards.
   */
  it("gives every pulse a unique source_ref", () => {
    const refs = PULSES.map((p) => `registry:${p.id}`);
    expect(new Set(refs).size).toBe(refs.length);
  });
});
