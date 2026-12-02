/**
 * GET /api/pulses/:id/cards/:cardId/model
 *
 * The one place a card's numbers are computed. Both renditions read this: the
 * WhatsApp PNG renderer and the in-app digest's React component. Neither may
 * re-derive a figure from the raw endpoints — two derivations of one card will
 * drift, and a digest that disagrees with an image someone has already
 * forwarded destroys trust in both.
 *
 * The response is presentation-neutral by construction: it is exactly what
 * `adapt(raw) -> model` returned, with no pixel sizes, column widths or canvas
 * geometry in it. If the React side cannot render from this JSON, layout has
 * leaked into a model and that is a bug in the adapter, not here.
 *
 * `sources` is echoed back with each request's canonical key, so a caller can
 * see which materialisation entries the card depends on without reading the
 * registry.
 */

import { brandClientId } from "../../../lib/brand-context.js";
import { Router } from "express";
import type { Request, Response } from "express";
import { eq, and, desc } from "drizzle-orm";
import { db, digestCard, pulse, pulseCard } from "@workspace/db";
import { logger } from "../../../lib/logger.js";
import { buildCardModel, resolveSources } from "../card-models.js";
import type { CardSource } from "../pulse-registry.js";

const router = Router({ mergeParams: true });

interface StoredCardSpec {
  registryCardId?: string;
  renderer?: string;
  source?: CardSource[];
  sourceTileKey?: string | null;
}

router.get("/:id/cards/:cardId/model", async (req: Request, res: Response) => {
  const id = String(req.params.id ?? "");
  const cardId = String(req.params.cardId ?? "");
  if (!id || !cardId) {
    res.status(400).json({ error: "pulse id and card id are both required" });
    return;
  }

  const rows = await db
    .select({ card: pulseCard, pulseName: pulse.name })
    .from(pulseCard)
    .innerJoin(pulse, eq(pulse.id, pulseCard.pulseId))
    .where(and(eq(pulseCard.pulseId, id), eq(pulse.clientId, brandClientId())));

  // `cardId` accepts either the pulse_card row id or the registry card id
  // ("ln", "bs", "pk"), because a scheduler reading the registry knows the
  // latter and a client reading the digest knows the former.
  const match = rows.find(
    (r) => r.card.id === cardId || (r.card.cardSpec as StoredCardSpec | null)?.registryCardId === cardId,
  );

  if (!match) {
    res.status(404).json({ error: `No card "${cardId}" on pulse "${id}"` });
    return;
  }

  const spec = (match.card.cardSpec ?? {}) as StoredCardSpec;

  // An answer card (made through Munim) has no registry renderer: its fresh
  // rendition is what the digest refresh last wrote. Read, never recomputed
  // here — a recompute re-runs the metric calls and the narration model on
  // every page view (24-Nov-2026: the pulse page showed only the
  // creation-day snapshot, so a refreshed card looked unchanged). 404 until
  // the first refresh lands; the client falls back to the snapshot.
  if (match.card.kind === "answer") {
    const [latest] = await db
      .select({ renderer: digestCard.renderer, model: digestCard.model, runAt: digestCard.runAt })
      .from(digestCard)
      .where(eq(digestCard.cardId, match.card.id))
      .orderBy(desc(digestCard.runAt))
      .limit(1);
    if (!latest?.renderer || !latest.model) {
      res.status(404).json({ error: "This answer card has not refreshed yet", cardId: match.card.id });
      return;
    }
    res.json({
      pulse: match.pulseName,
      cardId: match.card.id,
      registryCardId: null,
      title: match.card.title,
      renderer: latest.renderer,
      sourceTileKey: null,
      sources: [],
      model: latest.model,
      runAt: latest.runAt,
    });
    return;
  }

  if (!spec.renderer) {
    res.status(422).json({
      error: "Card has no renderer in its card_spec",
      hint: "Cards seeded from the registry carry one; a tile-seeded report card does not.",
      cardId: match.card.id,
      title: match.card.title,
    });
    return;
  }

  if (!spec.source?.length) {
    res.status(422).json({
      error: `Card "${match.card.title}" declares no sources`,
      renderer: spec.renderer,
    });
    return;
  }

  try {
    const sources = await resolveSources(spec.source);
    const model = buildCardModel(spec.renderer, sources);
    res.json({
      pulse: match.pulseName,
      cardId: match.card.id,
      registryCardId: spec.registryCardId ?? null,
      title: match.card.title,
      renderer: spec.renderer,
      sourceTileKey: spec.sourceTileKey ?? null,
      sources: sources.map((s) => ({ endpoint: s.endpoint, canonicalKey: s.canonicalKey })),
      model,
    });
  } catch (error) {
    // Never fall back to another card's model. A pulse that fails loudly and
    // does not send beats one that quietly sends the wrong picture.
    logger.error({ err: error, cardId, renderer: spec.renderer }, "card model failed");
    res.status(502).json({
      error: error instanceof Error ? error.message : "Failed to build card model",
      renderer: spec.renderer,
      title: match.card.title,
    });
  }
});

/**
 * POST /api/pulses/meta/preview-model — the same model builder, for a card
 * that isn't SAVED yet. The draft composer adds registry chips before Create
 * pulse exists, and its preview pane showed "nothing to render" for them
 * (30-Aug) — the GET above needs a stored row. Read-only computation from
 * the declared renderer + sources; nothing is written.
 */
router.post("/meta/preview-model", async (req: Request, res: Response) => {
  const b = req.body as { renderer?: unknown; source?: unknown };
  const renderer = typeof b.renderer === "string" ? b.renderer : "";
  const source = Array.isArray(b.source) ? (b.source as CardSource[]) : [];
  if (!renderer || source.length === 0) {
    res.status(400).json({ error: "renderer and source are both required" });
    return;
  }
  try {
    const sources = await resolveSources(source);
    const model = buildCardModel(renderer, sources);
    res.json({ renderer, model });
  } catch (error) {
    logger.error({ err: error, renderer }, "preview model failed");
    res.status(502).json({
      error: error instanceof Error ? error.message : "Failed to build preview model",
      renderer,
    });
  }
});

export default router;
