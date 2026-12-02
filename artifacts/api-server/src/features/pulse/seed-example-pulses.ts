/**
 * Example pulses — so the register shows what a configured pulse looks like.
 *
 * The Pulses page reads as empty on a fresh client: migration only produces
 * pulses where a pulse_subscription already exists, and those are all
 * single-card built-ins with the report's own name. Nothing on the page
 * demonstrates the thing v2 actually added — a *named* pulse, drawn from a
 * board, carrying several cards on its own schedule.
 *
 * These examples are deliberately NOT delivering.
 *
 * A pulse only reaches the scheduler through a card backed by a
 * pulse_subscription (see isPulseSchedulable in scheduler.ts — the dispatch
 * claim needs a subscription id for its foreign key). These carry no
 * subscription, so they render as "Not scheduled" and no WhatsApp message can
 * ever fire from demo data. That is the honest trade: seeding a genuinely
 * Active example would mean attaching a live subscription and pointing real
 * scheduled sends at a real group, which is not something demo rows should do.
 * The migrated built-ins on the same page already show the Scheduled and
 * Paused states with real delivery behind them.
 *
 * Idempotent by name. A RENAMED example is not recreated because the check is
 * on the name it would insert. A DELETED one used to be recreated — deleting
 * the row is precisely what makes the name look free again — so deletion now
 * also consults the retirement tombstones. See pulse-retirement.ts.
 */
import { brandClientId } from "../../lib/brand-context.js";
import { and, eq, inArray } from "drizzle-orm";
import { db, pulse, pulseCard } from "@workspace/db";
import { logger } from "../../lib/logger.js";
import { loadRetirement } from "./pulse-retirement.js";
import { getCapabilities } from "../../lib/capabilities.js";



interface ExampleSpec {
  name: string;
  sourceKind: "board";
  sourceRef: string;
  sourceLabel: string;
  cadence: string;
  sendTime: string;
  days: string;
  cards: { title: string; reportType: string }[];
}

/**
 * Two examples, each modelled on a board that exists in the product, so the
 * "From" column points somewhere real rather than at a made-up source.
 */
const EXAMPLES: ExampleSpec[] = [
  {
    name: "Morning Network Pulse",
    sourceKind: "board",
    sourceRef: "network-pulse",
    sourceLabel: "Board · Network Pulse",
    cadence: "daily",
    sendTime: "07:30",
    days: "*",
    cards: [
      { title: "Morning Brief", reportType: "R1_MORNING" },
      { title: "Stock & Cash", reportType: "R5_STOCK_CASH" },
    ],
  },
  {
    name: "Store Risk Pulse",
    sourceKind: "board",
    sourceRef: "store-intelligence",
    sourceLabel: "Board · Store Intelligence",
    cadence: "weekly",
    sendTime: "09:00",
    days: "1",
    cards: [
      { title: "Weekly Review", reportType: "R4_WEEKLY" },
      { title: "Trading Alert", reportType: "R2_TRADING_ALERT" },
    ],
  },
];

/**
 * Insert the examples once. Opt out with SEED_EXAMPLE_PULSES=false — a client
 * running their own real pulses has no use for demonstration rows.
 */
export async function seedExamplePulses(): Promise<void> {
  if (process.env["SEED_EXAMPLE_PULSES"] === "false") return;
  // A brand deployment (capabilities.json present) gets no demonstration rows:
  // they are modelled on the store chain's boards (Stock & Cash reads
  // /data/v3/pulse/inventory, which fails where stock is unreliable). Legacy
  // mode seeds them exactly as before.
  if (getCapabilities()) return;

  try {
    const names = EXAMPLES.map((e) => e.name);
    const existing = await db
      .select({ name: pulse.name })
      .from(pulse)
      .where(and(eq(pulse.clientId, brandClientId()), inArray(pulse.name, names)));
    const have = new Set(existing.map((r) => r.name));
    const retired = await loadRetirement(brandClientId());

    let created = 0;
    for (const spec of EXAMPLES) {
      if (have.has(spec.name)) continue;
      if (retired.names.has(spec.name)) continue;

      const [row] = await db
        .insert(pulse)
        .values({
          clientId: brandClientId(),
          name: spec.name,
          sourceKind: spec.sourceKind,
          sourceRef: spec.sourceRef,
          sourceLabel: spec.sourceLabel,
          cadence: spec.cadence,
          sendTime: spec.sendTime,
          days: spec.days,
          // Never enabled. Combined with having no subscription-backed card,
          // this is inert twice over.
          enabled: false,
          createdBy: "example",
        })
        .returning();
      if (!row) continue;

      await db.insert(pulseCard).values(
        spec.cards.map((c, i) => ({
          pulseId: row.id,
          kind: "report",
          title: c.title,
          reportType: c.reportType,
          // No subscriptionId — see the module header.
          order: i,
        })),
      );
      created++;
    }

    if (created) logger.info({ created }, "Seeded example pulses");
  } catch (err) {
    // Never block boot on demo data.
    logger.error({ err }, "Failed to seed example pulses");
  }
}
