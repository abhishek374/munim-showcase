/**
 * Contract: creating a pulse through the create-step flow actually produces
 * a real digest_card with real numbers — not just a subscription row.
 *
 * This was flagged as "can't verify locally" because triggerDigestNow's
 * production path goes through the materialization job-queue, which needs
 * PRIVATE_OBJECT_DIR (object storage). But that's an artifact of the
 * job-queue's snapshot caching, not of digest-card building itself:
 * triggerDigestNow already has a NODE_ENV==="test" branch that calls
 * refreshDigestCard directly, bypassing the job queue entirely — the same
 * branch vitest already runs under. So this suite IS the local verification;
 * no deployed round trip needed for this question.
 *
 * Requires the local data service running (pnpm/venv, port 8091) and a real
 * Gemini key in .env — same requirements as pulse.test.ts.
 */
import { describe, it, expect, afterEach } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { db, pulse, digestCard } from "@workspace/db";
import { createPulseWithCards } from "../pulse/pulse-store.js";
import { triggerDigestNow } from "./digest-scheduler.js";

const createdPulseIds: string[] = [];

afterEach(async () => {
  if (createdPulseIds.length) {
    await db.delete(pulse).where(inArray(pulse.id, createdPulseIds));
    createdPulseIds.length = 0;
  }
});

describe("triggerDigestNow — real digest_card content", () => {
  it("builds a real digest_card row (with numbers) for a fresh report-card pulse", async () => {
    const created = await createPulseWithCards({
      name: "Digest e2e test — Morning Brief",
      sourceKind: "answer",
      sourceRef: "R1_MORNING",
      sourceLabel: "Ask Munim",
      refreshMode: "daily",
      cards: [{ title: "Morning Brief", kind: "report", reportType: "R1_MORNING" }],
      createdBy: "example", // a seed owner, not a real userId — subscribe separately below
    });
    expect(created).toBeTruthy();
    createdPulseIds.push(created!.id);

    const ok = await triggerDigestNow(created!.id);
    expect(ok).toBe(true);

    const [card] = await db.select().from(digestCard).where(eq(digestCard.pulseId, created!.id));
    expect(card).toBeTruthy();
    expect(card!.title.length).toBeGreaterThan(0);
    // Headline shape: value/severity are nullable since the card-log change
    // (registry cards populate renderer/model instead), but an R-typed card
    // must still fill them — a null here means it wrote the wrong shape.
    expect(card!.value).not.toBeNull();
    expect(card!.value!.length).toBeGreaterThan(0);
    expect(["act_today", "needs_look", "worth_knowing", "on_track"]).toContain(card!.severity);
  }, 30_000);

  it("builds a real digest_card for an answer-kind (Ask Munim) card", async () => {
    const created = await createPulseWithCards({
      name: "Digest e2e test — answer card",
      sourceKind: "answer",
      sourceRef: null,
      sourceLabel: "Ask Munim",
      refreshMode: "daily",
      cards: [
        {
          title: "Network sales last 7 days",
          kind: "answer",
          cardSpec: {
            kind: "answer",
            question: "What were network sales over the last 7 days?",
            answer: {
              answer: "Network sales over the last 7 days totalled a healthy run rate.",
              tableData: [
                { day: "Mon", sales: 1000000 },
                { day: "Tue", sales: 1100000 },
              ],
              lastMetricCalls: [{ metric: "sales", args: {} }],
            },
            entityRow: null,
          },
        },
      ],
      createdBy: "example",
    });
    expect(created).toBeTruthy();
    createdPulseIds.push(created!.id);

    const ok = await triggerDigestNow(created!.id);
    expect(ok).toBe(true);

    const [card] = await db.select().from(digestCard).where(eq(digestCard.pulseId, created!.id));
    expect(card).toBeTruthy();
    expect(card!.value).not.toBeNull();
    expect(card!.value!.length).toBeGreaterThan(0);
  }, 30_000);
});
