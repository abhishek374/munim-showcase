/**
 * Ask Munim — related boards & pulses ("this already exists" deep links).
 *
 * When an answer covers ground the user's EXISTING boards or pulses already
 * track, say so and link them — Munim answers inline AND points at the live
 * surface, whose numbers now match because everything computes through the
 * same executor.
 *
 * Latency contract: fetchRelatedCandidates() is kicked off BEFORE the LLM
 * call and awaited after it — the DB reads overlap the multi-second answer
 * generation, so the lookup adds ~zero wall-clock. Matching itself is pure
 * in-memory set intersection.
 *
 * Registry note: this deliberately reuses the app's own stores (board-store,
 * pulse-store, digest-store) instead of building a parallel index — a new
 * board or pulse is "registered" here the moment it exists, nothing to sync.
 *
 * Link contract (frontend-owned URL patterns, so we return ids not hrefs):
 * boards route on SLUG (/boards/<slug>); pulses open via /pulse?open=<uuid>.
 * Never emit /pulse?from=... — that mints a new pulse on arrival.
 */

import { listBoards, getBoardCards, isUuid } from "../boards/board-store.js";
import { listPulses } from "../pulse/pulse-store.js";
import { getSubscribedPulseIds } from "../digest/digest-store.js";
import { registryForReportType } from "../pulse/report-meta.js";
import { logger } from "../../lib/logger.js";
import type { AskResult } from "./ask-service.js";

export interface RelatedContent {
  boards: { slug: string; title: string; reason: string }[];
  pulses: { id: string; name: string; reason: string }[];
}

interface BoardCandidate {
  slug: string;
  title: string;
  isPinned: boolean;
  metricNames: Set<string>;
}

interface PulseCandidate {
  id: string;
  name: string;
  subscribed: boolean;
  reportTypes: string[];
  metricNames: Set<string>;
}

export interface RelatedCandidates {
  boards: BoardCandidate[];
  pulses: PulseCandidate[];
}

/** DB reads only — start this before askQuestion, await it after. Never throws. */
export async function fetchRelatedCandidates(userId?: string): Promise<RelatedCandidates | null> {
  try {
    // Non-uuid session ids 500 the pin lookup inside board-store — same
    // guard it applies internally, applied here before we ever pass one.
    const uid = userId && isUuid(userId) ? userId : undefined;
    const [boardList, pulses, subscribedIds] = await Promise.all([
      listBoards(uid ? { userId: uid } : {}),
      listPulses(),
      uid ? getSubscribedPulseIds(uid) : Promise.resolve([] as string[]),
    ]);

    const boards: BoardCandidate[] = await Promise.all(
      boardList.boards.map(async (b) => {
        const cards = await getBoardCards(b.id);
        const metricNames = new Set<string>();
        for (const c of cards) {
          const spec = c.cardSpec as { metricIds?: unknown } | null;
          if (Array.isArray(spec?.metricIds)) {
            for (const m of spec.metricIds) if (typeof m === "string") metricNames.add(m);
          }
        }
        return { slug: b.slug, title: b.title, isPinned: Boolean(b.isPinned), metricNames };
      }),
    );

    const subscribed = new Set(subscribedIds);
    const pulseCandidates: PulseCandidate[] = pulses.map((p) => {
      const reportTypes = p.cards.map((c) => c.reportType).filter((t): t is string => !!t);
      const metricNames = new Set<string>();
      for (const t of reportTypes) {
        for (const m of registryForReportType(t)?.metrics ?? []) metricNames.add(m.metricName);
      }
      return { id: p.id, name: p.name, subscribed: subscribed.has(p.id), reportTypes, metricNames };
    });

    return { boards, pulses: pulseCandidates };
  } catch (err) {
    logger.warn({ err }, "ask-related: candidate fetch failed — answering without related links");
    return null;
  }
}

const MAX_EACH = 2;

/** Pure in-memory matching: metric-name overlap + report-type equality, pinned/subscribed first. */
export function matchRelated(candidates: RelatedCandidates, result: AskResult): RelatedContent | undefined {
  // spec.metrics survived isRealMetric validation upstream — dictionary names only.
  const answerMetrics = new Set(result.spec.metrics.map((m) => m.metricName));

  const boards = candidates.boards
    .map((b) => {
      const shared = [...b.metricNames].filter((m) => answerMetrics.has(m));
      return { b, shared, score: shared.length + (b.isPinned ? 1.5 : 0) };
    })
    .filter((x) => x.shared.length > 0)
    .sort((a, z) => z.score - a.score)
    .slice(0, MAX_EACH)
    .map((x) => ({
      slug: x.b.slug,
      title: x.b.title,
      reason: `already tracks ${x.shared.slice(0, 3).join(", ")}`,
    }));

  const pulses = candidates.pulses
    .map((p) => {
      const sameReport = !!result.matchedReportType && p.reportTypes.includes(result.matchedReportType);
      const shared = [...p.metricNames].filter((m) => answerMetrics.has(m));
      const score = (sameReport ? 3 : 0) + shared.length + (p.subscribed ? 1.5 : 0);
      const reason = sameReport
        ? `sends this exact report (${result.matchedReportName ?? result.matchedReportType})`
        : shared.length
          ? `already covers ${shared.slice(0, 3).join(", ")}`
          : "";
      return { p, score, reason };
    })
    .filter((x) => x.score > 0 && x.reason)
    .sort((a, z) => z.score - a.score)
    .slice(0, MAX_EACH)
    .map((x) => ({ id: x.p.id, name: x.p.name, reason: x.reason }));

  if (!boards.length && !pulses.length) return undefined;
  return { boards, pulses };
}
