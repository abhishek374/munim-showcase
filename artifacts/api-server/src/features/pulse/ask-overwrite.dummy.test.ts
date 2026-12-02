/**
 * DUMMY RUN — can Ask Munim modify an existing pulse, or only add to it?
 *
 * The question behind this: if someone asks Munim for something and sends it to
 * a pulse they already have, do they get an EDITED pulse or a longer one?
 *
 * Ask's only write into an existing pulse is POST /api/pulses/:id/cards
 * (AnswerCard's "Add to a pulse…" → useAddPulseCard), which calls addCard.
 * The other agent route, POST /api/pulse-agent, returns a generated spec and
 * touches no table at all. So this exercises addCard, which is the whole of
 * the surface.
 *
 * Runs against the real dev database — it is the only way to answer a question
 * about what actually persists. Creates one pulse, and removes it in afterAll
 * with a direct delete rather than deletePulse(), so the run leaves no
 * retirement tombstone behind either.
 */
import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db, pulse, pulseCard } from "@workspace/db";
import { createPulse, addCard, getPulse, replaceCard } from "./pulse-store.js";

const NAME = "ZZ dummy run — ask overwrite probe";
let pulseId: string | null = null;

afterAll(async () => {
  if (pulseId) await db.delete(pulse).where(eq(pulse.id, pulseId));
});

describe("Ask Munim against an existing pulse", () => {
  it("appends rather than overwriting, even for an identical card", async () => {
    const created = await createPulse({
      name: NAME,
      sourceKind: "answer",
      sourceRef: null,
      createdBy: "dummy-run",
    });
    expect(created, "createPulse returned nothing").toBeTruthy();
    pulseId = created!.id;

    // First "Add to a pulse…" from an Ask answer.
    await addCard(pulseId, {
      title: "Daily sales by store",
      kind: "answer",
      cardSpec: { probe: 1 },
    });

    // The same answer sent again. If ANY overwrite semantics existed, this is
    // where they would show: same pulse, same title, same kind.
    await addCard(pulseId, {
      title: "Daily sales by store",
      kind: "answer",
      cardSpec: { probe: 2 },
    });

    const rows = await db.select().from(pulseCard).where(eq(pulseCard.pulseId, pulseId));

    // The finding, stated as an assertion so it cannot rot silently: two cards,
    // not one. Ask can only lengthen a pulse.
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.title === "Daily sales by store")).toBe(true);

    // Both specs survive — the second did not replace the first's contents.
    const probes = rows
      .map((r) => (r.cardSpec as { probe?: number } | null)?.probe)
      .sort((a, b) => (a ?? 0) - (b ?? 0));
    expect(probes).toEqual([1, 2]);

    // And the pulse itself is unchanged: adding a card is not an edit of the
    // pulse's own fields.
    const after = await getPulse(pulseId);
    expect(after!.name).toBe(NAME);
  }, 30_000);

  /**
   * The refine journey's other half: "Refine with Munim" replaces IN PLACE —
   * same row, same id — because digest_card keys on card_id and an
   * append+delete would orphan every prior day's row for that card.
   */
  it("replaceCard updates the same row rather than minting a new one", async () => {
    expect(pulseId, "runs after the append test").toBeTruthy();
    const before = await db.select().from(pulseCard).where(eq(pulseCard.pulseId, pulseId!));
    const target = before[0]!;

    await replaceCard(pulseId!, target.id, {
      title: "Daily sales by store — refined",
      kind: "answer",
      cardSpec: { probe: "refined" },
    });

    const rows = await db.select().from(pulseCard).where(eq(pulseCard.pulseId, pulseId!));
    // Still two cards — replace is not an add.
    expect(rows).toHaveLength(2);
    const replaced = rows.find((r) => r.id === target.id)!;
    expect(replaced.title).toBe("Daily sales by store — refined");
    expect((replaced.cardSpec as { probe?: string }).probe).toBe("refined");
    // Order survives: the row was updated, not recreated at the end.
    expect(replaced.order).toBe(target.order);
  }, 30_000);

  /** A registry card can't be edited in place (the seeder rewrites it on
   *  boot), so replacing one is a SWAP (24-Nov-2026): a new row at the
   *  built-in's position, the built-in gone. (This pulse has no source_ref,
   *  so no registry_card tombstone is written — seed-pulses covers that.) */
  it("swaps a registry card for the new card at the same position", async () => {
    await addCard(pulseId!, {
      title: "Fake registry card",
      kind: "report",
      cardSpec: { registryCardId: "ln", renderer: "live:network-now" },
    });
    const rows = await db.select().from(pulseCard).where(eq(pulseCard.pulseId, pulseId!));
    const registry = rows.find(
      (r) => (r.cardSpec as { registryCardId?: string } | null)?.registryCardId === "ln",
    )!;

    await replaceCard(pulseId!, registry.id, { title: "Non-zero categories", kind: "answer", cardSpec: { probe: "swap" } });

    const after = await db.select().from(pulseCard).where(eq(pulseCard.pulseId, pulseId!));
    expect(after).toHaveLength(rows.length);
    expect(after.some((r) => r.id === registry.id)).toBe(false);
    const swapped = after.find((r) => (r.cardSpec as { probe?: string } | null)?.probe === "swap")!;
    expect(swapped.title).toBe("Non-zero categories");
    expect(swapped.order).toBe(registry.order);
  }, 30_000);
});
