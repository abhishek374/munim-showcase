import { Router, type Response } from "express";
import { isPulseCardKind, parsePulseCardRef } from "../pulse-card-ref";
import { resolveCardNumbers } from "../card-numbers.js";
import {
  askQuestion,
  resumeAsk,
  buildActiveContextBlock,
  ACTIVE_CONTEXT_MAX_ANSWERS,
  buildReplyToBlock,
  type AskResult,
} from "../ask-service.js";
import { withoutStandingContext } from "../standing-context.js";
import { resumeStatus } from "../graph.js";
import {
  boardDepsForUser,
  computeBoardProposal,
  computePulseProposal,
  computeStructuralProposal,
  computeTileProposal,
  pulseDockProposal,
  suggestBoardTargets,
} from "../card-proposals.js";
import { usageSummary, threadTurns } from "../llm-usage-ledger.js";
import { isAdminUserId } from "../../../lib/admin.js";
import type { MetricCall } from "../metric-tool.js";
import { db, userSkill } from "@workspace/db";
import { skillFromTurns } from "../skillify.js";
import { parseSkillSaveAsk } from "../skillify-core.js";
import { fetchRelatedCandidates, matchRelated } from "../related-content.js";
import type { ConversationTurn, Destination } from "../planner.js";
import { rollConversationMemory } from "../conversation-memory.js";
import { loadDurableMemoryBlock, scheduleThreadMemoryFold } from "../persona-memory.js";
import { ASK_DURABLE_MEMORY, ASK_ROUTER, ASK_REQUEST_DEADLINE_MS } from "../config.js";
import { UPSTREAM_UNAVAILABLE_MESSAGE } from "../transient.js";
import { previousAnswerFrom, previousAnsweredTurn, type PreviousAnswer } from "../router.js";
import {
  SAVE_DRAFT_CHIP,
  draftOfferFor,
  draftOfferLine,
  isDraftSaveReply,
  offerFromStoredAnswer,
  saveDraftMetric,
  stripDraftClaims,
} from "../draft-metric-offer.js";
import { recordProposal } from "../llm-usage-ledger.js";
import type { StoredTileAnswer } from "../propose-card.js";
import type { VisualChartType } from "../visual-answer.js";
import { getPulse } from "../../pulse/pulse-store.js";
import { describeDictionaryContext, describeMetricContext } from "../metric-context.js";
import { getBoardDetail, listBoards } from "../../boards/board-store.js";
import { getBoardSpec } from "../../boards/board-specs.js";
import {
  componentForVizKind,
  renderComponentMenu,
  renderContractForContext,
} from "../../boards/component-registry.js";
import { logger } from "../../../lib/logger.js";
import { demoAskGate } from "../../demo/guest-ask.js";
import { guestOf } from "../../demo/guest-access.js";
import { allPresetQuestions } from "../preset-questions.js";
import { buildReferenceBlock, findReferencedTile, type CandidateTile } from "../reference-tile.js";
import {
  appendMessage,
  ensureActiveThread,
  getMessages,
  getOwnedThread,
  isUuid,
  markThreadActive,
  peekActiveThreadId,
  startThread,
  type AttachmentMeta,
  type MessageContext,
} from "../conversation-store.js";
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  newAttachmentPath,
  ownsAttachmentPath,
  signUploadURL,
  validateAttachment,
} from "../attachments.js";
import { objectFile } from "../../../lib/object-storage.js";
import { threadRoute } from "../thread-route.js";
import { cancelInflight, inflightOf, settleInflight, startInflight, wasCancelled } from "../ask-inflight.js";
import { describeActionsContext, parseItemRef, wantsFreshInvestigation } from "../../actions/ask-context.js";
import { investigationOf } from "../../actions/insight-ledger.js";

/**
 * ctx.kind → what shape the planner should resolve toward.
 *
 * "tile" counts as "pulse": a tile is already a report card on a board, and
 * the tile suggestion set's "Turn this into a pulse" chip is the concrete
 * path that needs a registry match. Board publishing itself (pinAsBoard /
 * addToBoard) is unconditional and doesn't depend on this at all — a "none"
 * or "board" destination still lets a board card be created, just without a
 * registry match computed (board cards are free-form; they don't need one).
 */
function destinationFor(ctx: MessageContext | null | undefined): Destination {
  if (ctx?.kind === "pulse" || ctx?.kind === "tile" || isPulseCardKind(ctx?.kind)) return "pulse";
  if (ctx?.kind === "board" || ctx?.kind === "new-board") return "board";
  return "none";
}

const router = Router();

/**
 * Turn "the user clicked Ask from this pulse" into something the model can read.
 *
 * Without this the context was used to open a thread and then thrown away, so a
 * follow-up on a pulse reached the model as a bare question. Asked which cards a
 * pulse contained, it pattern-matched "cards" to greeting cards and invented an
 * answer about attach rates — fluent, confident and about nothing.
 *
 * Resolution lives here rather than in ask-service so that module keeps no
 * dependency on the pulse or board stores. Best-effort: a context we cannot
 * resolve degrades to the label the client sent, never to an error.
 */
/**
 * The tile the question names on this board, as a reference block — or null.
 * Candidates are the board's OWN tiles: built-in spec tiles (matched with
 * their component contract) and ask-added cards (matched with their real
 * columns + source question). Matching is deterministic (reference-tile.ts).
 */
async function resolveReferencedTile(
  question: string,
  ctx: MessageContext | null | undefined,
  /** The requesting user — a private board is invisible to getBoardDetail without its owner. */
  userId?: string,
): Promise<string | undefined> {
  if (!ctx?.ref || (ctx.kind !== "board" && ctx.kind !== "tile")) return undefined;
  const slug = ctx.kind === "tile" ? ctx.ref.slice(0, Math.max(ctx.ref.indexOf(":"), 0)) || ctx.ref : ctx.ref;
  try {
    const candidates: CandidateTile[] = [];
    const spec = getBoardSpec(slug);
    for (const t of spec?.tiles ?? []) {
      const comp = componentForVizKind(t.vizKind);
      candidates.push({
        key: t.key,
        title: t.title,
        source: "spec",
        question: t.question,
        subtitle: t.subtitle,
        contract: comp ? renderContractForContext(comp) : undefined,
      });
    }
    const b = await getBoardDetail(slug, userId);
    for (const c of b?.cards ?? []) {
      const a = (c as { answer?: { tableData?: Record<string, unknown>[]; boardCard?: { spec?: { sourceQuestion?: string } } } }).answer;
      candidates.push({
        key: (c as { cardId?: string }).cardId ?? c.id,
        title: c.title,
        source: "ask",
        question: a?.boardCard?.spec?.sourceQuestion ?? (c as { description?: string }).description,
        columns: a?.tableData?.[0] ? Object.keys(a.tableData[0]).filter((k) => !k.startsWith("_")) : undefined,
      });
    }
    const hit = findReferencedTile(question, candidates);
    return hit ? buildReferenceBlock(hit) : undefined;
  } catch (err) {
    logger.warn({ err, slug }, "ask: reference-tile resolution failed — proceeding without");
    return undefined;
  }
}

/** The board's standing owner guidance, as a context block. Empty when none.
 *  Injected for board AND tile scopes — the instructions belong to the board,
 *  and a tile edit is still on that board. */
function ownerInstructionsBlock(instructions: unknown): string {
  const text = typeof instructions === "string" ? instructions.trim() : "";
  if (!text) return "";
  return `OWNER INSTRUCTIONS FOR THIS BOARD — standing rules the owner set; follow them in every answer and proposal:
${text}`;
}

/**
 * The whole-pulse context block, optionally FOCUSED on one card (Pulse
 * Studio, 2-Sep): the dock opened from a card's glyph names that card, so
 * "the card" is unambiguous and the model edits that one only.
 */
function describePulseContext(p: NonNullable<Awaited<ReturnType<typeof getPulse>>>, focusCardId: string | null): string {
  const focusIdx = focusCardId ? p.cards.findIndex((c) => c.id === focusCardId) : -1;
  const focusCard = focusIdx >= 0 ? p.cards[focusIdx] : null;
  const focus = focusCard
    ? [
        `FOCUSED CARD: the user opened this chat FROM card ${focusIdx + 1} — "${focusCard.title}". "The card", "this card"`,
        `and any unnamed edit refer to THAT card only. When they ask to modify it, produce the COMPLETE modified card`,
        `as your answer (every existing row plus the change, real data only) so the app can preview it on that card;`,
        `never touch or propose changes to other cards unless they name one.`,
      ].join(" ")
    : null;
    const describeCard = (
      c: { title: string; kind: string; reportType?: string | null; cardSpec?: unknown },
      i: number,
    ): string => {
      const head = `  ${i + 1}. ${c.title} (${c.kind}${c.reportType ? `, sends as ${c.reportType}` : ""})`;
      // A registry/tile card is a code-drawn TEMPLATE — the model must know
      // that, or "remove the bar charts" gets answered by fabricating a
      // thin replacement card and claiming the template was edited
      // (Live · Network now, 30-Aug).
      const renderer = (c.cardSpec as { renderer?: unknown } | null)?.renderer;
      if (c.kind !== "answer" && typeof renderer === "string") {
        return (
          `${head}\n     a BUILT-IN template card (renderer "${renderer}") drawn by code — ` +
          `its layout and sections are FIXED and cannot be partially edited from chat.`
        );
      }
      if (c.kind !== "answer") return head;
      const spec = c.cardSpec as
        | { question?: string; answer?: { answer?: string; tableData?: Record<string, unknown>[] } }
        | null
        | undefined;
      const rows = Array.isArray(spec?.answer?.tableData) ? spec.answer.tableData : [];
      const cols = rows[0] && typeof rows[0] === "object" ? Object.keys(rows[0]) : [];
      const sample = rows
        .slice(0, 2)
        .map((r) => JSON.stringify(r))
        .join("; ");
      return [
        head,
        spec?.question ? `     built from the question: "${spec.question}"` : null,
        spec?.answer?.answer ? `     card text: ${spec.answer.answer.slice(0, 240)}` : null,
        cols.length
          ? `     table: ${rows.length} rows, columns [${cols.join(", ")}], e.g. ${sample}`
          : null,
      ]
        .filter(Boolean)
        .join("\n");
    };
    const cards = p.cards.length ? p.cards.map(describeCard).join("\n") : "  (none yet)";
    const recipients = p.recipients.length
      ? p.recipients.map((r) => r.displayName).join(", ")
      : "none yet";
    const schedule =
      p.cadence === "on-change" ? "on change" : `${p.cadence} at ${p.sendTime} ${p.timezone}`;
    return [
      `PULSE: "${p.name}" — a scheduled WhatsApp report.`,
      `Source: ${p.sourceLabel}`,
      `Schedule: ${schedule}`,
      `Recipients: ${recipients}`,
      `Delivery status: ${!p.schedulable ? "not scheduled — no card is wired to delivery, so it will not send" : p.enabled ? "scheduled and sending" : "paused"}`,
      `Cards delivered together (${p.cards.length}):`,
      cards,
      `The user may be EDITING this pulse from a chat panel. When they say "the card",`,
      `they mean one of the cards listed ABOVE — its title, question, text and table are`,
      `given verbatim; never describe or propose changes to any card not in that list.`,
      `Three card kinds exist: registry REPORT cards (only pre-registered report`,
      `types — if a registered report matches their ask, the app shows a preview and,`,
      `on approval, adds or swaps it; the app decides which, never state it), ANSWER`,
      `cards (a saved Ask answer), and BUILT-IN TEMPLATE cards (marked above — drawn`,
      `by code, fixed layout). When they ask to MODIFY an ANSWER card — add a row,`,
      `drop a column, re-sort, add a total or average — produce the COMPLETE modified`,
      `card as your answer: every existing row plus the change, real data only. The`,
      `app's refine flow applies your answer onto the SAME card in place when they`,
      `choose — never claim you already changed it, and never refuse with "cards`,
      `can't be edited from chat". A clearly-labeled TOTAL or AVERAGE row summarizing`,
      `the rows you are showing is expected, not forbidden (e.g. "Overall", "Average`,
      `per category"). BUILT-IN TEMPLATE cards are the one exception: you cannot`,
      `remove a section, restyle, or partially edit one — its drawing is code, not`,
      `data. Asked to change one, SAY that plainly first, then offer the honest`,
      `alternative: a NEW answer card you build from real data covering what they`,
      `want to keep — and be clear it will be a simpler table/stat card, not the`,
      `same rendering. Build it only when they confirm. Never present a rebuilt`,
      `approximation as if the template itself was edited.`,
      `Schedules, recipients and renames are edited in the composer.`,
      focus,
    ]
      .filter(Boolean)
      .join("\n");
}

async function resolveContext(ctx: MessageContext | null | undefined, userId?: string): Promise<string | undefined> {
  if (!ctx?.kind) return undefined;
  const label = ctx.label ?? ctx.kind;

  try {
    // "Actions across boards" (actions/ask-context.ts): the ledger, read back
    // as the ranked list — and the one row the user asked from, when any.
    if (ctx.kind === "actions") return await describeActionsContext(ctx.ref ?? null, label);

    if (ctx.kind === "pulse" && ctx.ref) {
      const p = await getPulse(ctx.ref);
      if (!p) return `A pulse the user has open, named "${label}". It could not be loaded.`;
      return describePulseContext(p, null);
    }

    if (isPulseCardKind(ctx.kind) && ctx.ref) {
      const parsed = parsePulseCardRef(ctx.ref);
      if (!parsed) return `A pulse card the user has open ("${label}"). Its reference could not be read.`;
      const p = await getPulse(parsed.pulseId);
      if (!p) return `A pulse card the user has open ("${label}"). Its pulse could not be loaded.`;
      return describePulseContext(p, parsed.cardId);
    }

    if (ctx.kind === "board" && ctx.ref) {
      const b = await getBoardDetail(ctx.ref, userId);
      if (!b) return `A board the user has open, named "${label}". It could not be loaded.`;
      // Ask-added tiles are the editable surface (uuid card rows with a
      // stored answer). Built-in tiles are rendered by the page and stay
      // read-only from chat.
      const editable = (b.cards ?? []).filter(
        (c) => (c as { cardId?: string }).cardId && (c as { answer?: unknown }).answer,
      );
      const tiles = editable.length
        ? editable
            .map((c, i) => {
              const q =
                (c as { answer?: { boardCard?: { spec?: { sourceQuestion?: string } } } }).answer
                  ?.boardCard?.spec?.sourceQuestion ??
                (c as { description?: string }).description ??
                "";
              return `  ${i + 1}. "${c.title}"${q ? ` — asks: ${q}` : ""}`;
            })
            .join("\n")
        : "  (none yet — any attachable answer becomes the first one)";
      // Spec boards carry their built-in tiles as data — list them by key and
      // question so the chat can reference and reason about them, while
      // staying read-only from chat.
      const spec = getBoardSpec(b.slug);
      const specTiles = spec
        ? spec.tiles
            .map((t) => {
              const comp = componentForVizKind(t.vizKind);
              return `  [${t.key}] "${t.title}"${comp ? ` (component: ${comp.component_id})` : ""} — asks: ${t.question}`;
            })
            .join("\n")
        : "";
      return [
        `BOARD BEING EDITED: "${b.title}".`,
        b.description ? `Description: ${b.description}` : "",
        ownerInstructionsBlock((b as { instructions?: unknown }).instructions),
        specTiles ? `Built-in tiles (read-only from chat, referenced by key):` : "",
        specTiles,
        `Ask-added tiles on it (the editable ones):`,
        tiles,
        `Each tile's CURRENT numbers are in the BOARD NUMBERS block below (one CARD NUMBERS block per tile).`,
        `The user is editing this board from a chat panel ON the board. When they ask for a`,
        `change or a new view, produce the changed content as a FULL answer with table or`,
        `chart data — the app shows it as a tile preview and, on their approval, replaces`,
        `the most similar existing tile or adds a new one (that placement is computed by`,
        `the app, not by you — never state which tile will be replaced). Asking to remove`,
        `or move an ask-added tile also becomes an approval card the app builds; briefly`,
        `acknowledge and let them approve it — never claim it was done. ONLY an answer`,
        `that carries table or chart data becomes an approvable card — if your gathered`,
        `results have no rows for what was asked, say plainly that the view could not be`,
        `computed and why; NEVER tell the user to review or approve a proposal card when`,
        `you produced no data. Built-in tiles`,
        `stay read-only from chat; renaming the board happens on the board (guideline 11).`,
        ``,
        renderComponentMenu(),
        `When you PRODUCE a new tile, choose the component that fits, fill its required`,
        `slots (columns / sections / verdict), take the documented defaults for optional`,
        `slots, and ask ONE clarifying question for any required slot you cannot infer —`,
        `never guess silently. Keep every number in the component's grammar.`,
      ]
        .filter(Boolean)
        .join("\n");
    }

    if (ctx.kind === "tile") {
      // Ref format "boardSlug:cardRef" — cardRef is a board_card row id (uuid)
      // for ask-created tiles, or a template tile id for built-in ones. When it
      // resolves, the model sees the tile's CURRENT content and is told to
      // behave as an editor: answer follow-ups on this data and propose
      // concrete edits the user can apply back to the tile in one click.
      const sep = ctx.ref?.indexOf(":") ?? -1;
      if (ctx.ref && sep > 0) {
        const slug = ctx.ref.slice(0, sep);
        const cardRef = ctx.ref.slice(sep + 1);
        // A built-in spec tile (ref === its stable key) has no board_card row —
        // surface its component CONTRACT (cherry-picked, the one in play) so an
        // edit stays inside that component's grammar.
        const specTile = getBoardSpec(slug)?.tiles.find((t) => t.key === ctx.ref);
        const specComp = specTile ? componentForVizKind(specTile.vizKind) : undefined;
        if (specTile && specComp) {
          const owner = ownerInstructionsBlock(
            ((await getBoardDetail(slug, userId)) as { instructions?: unknown } | undefined)?.instructions,
          );
          return [
            `BUILT-IN TILE: "${specTile.title}" on board "${slug}".`,
            owner,
            `It answers: ${specTile.question}`,
            `It is an instance of this component — its contract is the grammar a similar tile must follow:`,
            renderContractForContext(specComp),
            `Built-in tiles are read-only from chat. If the user wants a change, produce a NEW tile that`,
            `reuses THIS component and fills its slots — change only the asked slot, keep the rest of the`,
            `grammar and number format. Answer any follow-up on this tile's meaning directly.`,
          ]
            .filter(Boolean)
            .join("\n");
        }
        const b = await getBoardDetail(slug, userId);
        const card = b?.cards?.find(
          (c) => (c as { cardId?: string }).cardId === cardRef || c.id === cardRef,
        ) as
          | {
              title?: string;
              description?: string;
              vizType?: string;
              answer?: {
                answer?: string;
                tableData?: Record<string, unknown>[];
                chartData?: unknown[];
                boardCard?: { spec?: { sourceQuestion?: string; metricCalls?: unknown[] } };
              } | null;
            }
          | undefined;
        if (b && card) {
          const a = card.answer;
          const cols = a?.tableData?.length ? Object.keys(a.tableData[0]!) : [];
          // The tile's rows themselves ride in the CARD NUMBERS block
          // (card-numbers.ts, appended by the route) — every row, formatted
          // as the tile shows them — so they are not repeated here.
          return [
            `TILE BEING EDITED: "${card.title}" on board "${b.title}".`,
            ownerInstructionsBlock((b as { instructions?: unknown }).instructions),
            card.description ? `Original question: ${card.description}` : "",
            a?.boardCard?.spec?.sourceQuestion ? `Source question: ${a.boardCard.spec.sourceQuestion}` : "",
            `Current visualization: ${card.vizType ?? "table"}${a?.chartData?.length ? " (chart data also available)" : ""}`,
            cols.length ? `Current columns: ${cols.join(" | ")}` : "",
            `Its current numbers are in the CARD NUMBERS block below.`,
            `The user came here from this tile to EDIT it or dig deeper. When they ask for a change`,
            `(different title, different columns, more dates, an average row, chart instead of table),`,
            `produce the CHANGED version as a full answer — it becomes the tile's new content when`,
            `they click "Update tile". In followUps, propose exactly 2 concrete edits to THIS tile`,
            `(e.g. "Show this as a chart", "Add a 14-day average column", "Rank by % vs baseline").`,
          ]
            .filter(Boolean)
            .join("\n");
        }
      }
      return `TILE: "${label}" on a board. The user is asking about this specific tile.`;
    }

    if (ctx.kind === "new-board") {
      return `The user wants to design a NEW board. Propose what it should contain.`;
    }

    // Metric Dictionary dock (metric-context.ts): one row, or the whole list.
    // Read-only — the block itself tells the model formulas never change here.
    if (ctx.kind === "metric" && ctx.ref) return await describeMetricContext(ctx.ref, label);
    if (ctx.kind === "metric-dictionary") return await describeDictionaryContext();
  } catch (err) {
    logger.warn({ err, ctx }, "ask: could not resolve context for the prompt");
  }

  return `The user is looking at: ${label}.`;
}

/**
 * The stored executable plan of the tile in context — boardCard.spec
 * .metricCalls, persisted when the tile was created (Phase A live tiles).
 * Undefined for spec-authored tiles and tiles created before plans were
 * stored; those keep the old transcription behavior (and its limits).
 */
async function tileStoredPlan(
  ctx: MessageContext | null | undefined,
  /** The requesting user: without it a private board's tile has no stored plan (the board is invisible). */
  userId?: string,
): Promise<{ sourceQuestion?: string | null; metricCalls: MetricCall[]; title?: string | null; answer?: StoredTileAnswer | null } | undefined> {
  if (ctx?.kind !== "tile" || !ctx.ref) return undefined;
  const sep = ctx.ref.indexOf(":");
  if (sep <= 0) return undefined;
  try {
    const b = await getBoardDetail(ctx.ref.slice(0, sep), userId);
    const cardRef = ctx.ref.slice(sep + 1);
    const card = b?.cards?.find(
      (c) => (c as { cardId?: string }).cardId === cardRef || c.id === cardRef,
    ) as
      | {
          title?: string | null;
          answer?: {
            answerType?: string | null;
            chartType?: VisualChartType;
            chartSeries?: string[] | null;
            tableData?: Record<string, string | number>[] | null;
            chartData?: { label: string; value: number; values?: number[] }[] | null;
            boardCard?: { spec?: { sourceQuestion?: string | null; metricCalls?: MetricCall[]; metrics?: StoredTileAnswer["metrics"] } };
          } | null;
        }
      | undefined;
    const spec = card?.answer?.boardCard?.spec;
    if (!spec?.metricCalls?.length) return undefined;
    // The tile's title and stored figures ride along for the agent engine's
    // propose_card (a pure presentation edit re-arranges them, no executor
    // call); the workflow engine reads only sourceQuestion + metricCalls.
    const a = card?.answer;
    return {
      sourceQuestion: spec.sourceQuestion,
      metricCalls: spec.metricCalls,
      title: card?.title ?? null,
      answer: a
        ? {
            answerType: a.answerType ?? null,
            chartType: a.chartType ?? null,
            chartSeries: a.chartSeries ?? null,
            tableData: a.tableData ?? null,
            chartData: a.chartData ?? null,
            metrics: spec.metrics ?? null,
          }
        : null,
    };
  } catch {
    return undefined;
  }
}

/**
 * POST /api/ask
 *
 * Still returns the answer payload unchanged so existing callers keep working.
 * What is new: the exchange is persisted, and an incoming `context` starts a
 * new thread rather than appending to the current one — the handoff is
 * explicit that a context-ask begins a new segment of the conversation.
 *
 * Persistence is best-effort. If the conversation tables are unreachable the
 * answer is still returned: losing history is worse than losing the answer,
 * but not answering at all is worse than both.
 */
/**
 * GET /api/ask/presets — the ready-made questions this brand's data can
 * answer, one list per surface (preset-questions.ts). `presets: null` with no
 * brand folder (live Munim, the demo): the web app keeps its built-in lists.
 */
router.get("/presets", (_req, res) => {
  res.json({ presets: allPresetQuestions() });
});

/**
 * POST /api/ask/attachments — presigned upload URLs for the composer.
 *
 * The browser uploads file bytes DIRECTLY to object storage (a 20 MB base64
 * body through express.json() would be rejected and would double the
 * transfer); this endpoint only validates the declared metadata and hands
 * back { objectPath, uploadURL } pairs. Validation is repeated at ask time
 * against the ACTUAL stored object, so lying here buys nothing.
 */
router.post("/attachments", async (req, res) => {
  const userId = req.session?.userId;
  if (!userId || !isUuid(userId)) {
    return res.status(401).json({ error: "Sign in to attach files" });
  }
  const { files } = req.body as {
    files?: { name?: string; mimeType?: string; size?: number }[];
  };
  if (!Array.isArray(files) || files.length === 0) {
    return res.status(400).json({ error: "files is required" });
  }
  if (files.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return res
      .status(400)
      .json({ error: `At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message` });
  }
  for (const f of files) {
    const reason = validateAttachment(f.name ?? "", f.mimeType ?? "", f.size ?? NaN);
    if (reason) return res.status(400).json({ error: reason });
  }
  try {
    const out = await Promise.all(
      files.map(async (f) => {
        const objectPath = newAttachmentPath(userId);
        return {
          name: f.name,
          objectPath,
          uploadURL: await signUploadURL(objectPath),
        };
      }),
    );
    return res.json({ uploads: out });
  } catch (err) {
    logger.error({ err }, "ask attachments: could not sign upload URLs");
    return res.status(500).json({ error: "Couldn't prepare the upload — try again" });
  }
});

/**
 * GET /api/ask/attachments/download?path=… — authenticated download/preview.
 *
 * Ownership is the path prefix itself (ask-attachments/<userId>/…), so a
 * guessed uuid can never cross accounts.
 */
router.get("/attachments/download", async (req, res) => {
  const userId = req.session?.userId;
  const objectPath = String(req.query["path"] ?? "");
  if (!userId || !isUuid(userId)) return res.status(401).json({ error: "Not signed in" });
  if (!ownsAttachmentPath(userId, objectPath)) {
    return res.status(404).json({ error: "Attachment not found" });
  }
  try {
    const file = objectFile(objectPath);
    const [meta] = await file.getMetadata();
    res.setHeader("Content-Type", String(meta.contentType ?? "application/octet-stream"));
    if (meta.size) res.setHeader("Content-Length", String(meta.size));
    res.setHeader("Cache-Control", "private, max-age=3600");
    file
      .createReadStream()
      .on("error", () => {
        if (!res.headersSent) res.status(404).json({ error: "Attachment not found" });
        else res.end();
      })
      .pipe(res);
    return;
  } catch {
    return res.status(404).json({ error: "Attachment not found" });
  }
});

/**
 * Validate the ask request's attachment metadata against the REAL uploaded
 * objects: ownership by path prefix, existence, and true stored size (the
 * declared size is advisory — the object's own metadata is what counts).
 * Returns cleaned metas, or a string rejection reason.
 */
async function verifyAskAttachments(
  userId: string,
  raw: unknown,
): Promise<AttachmentMeta[] | string> {
  if (raw == null) return [];
  if (!Array.isArray(raw)) return "attachments must be an array";
  if (raw.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return `At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message`;
  }
  const out: AttachmentMeta[] = [];
  for (const a of raw) {
    const meta = a as Partial<AttachmentMeta> | null;
    if (!meta || typeof meta.objectPath !== "string" || typeof meta.name !== "string" || typeof meta.mimeType !== "string") {
      return "Each attachment needs objectPath, name and mimeType";
    }
    if (!ownsAttachmentPath(userId, meta.objectPath)) return `Attachment "${meta.name}" not found`;
    let size: number;
    try {
      const [m] = await objectFile(meta.objectPath).getMetadata();
      size = Number(m.size ?? 0);
    } catch {
      return `Attachment "${meta.name}" wasn't uploaded — try attaching it again`;
    }
    const reason = validateAttachment(meta.name, meta.mimeType, size);
    if (reason) return reason;
    out.push({ objectPath: meta.objectPath, name: meta.name, mimeType: meta.mimeType, size });
  }
  return out;
}

/** SSE headers + a writer that swallows write errors (the client may have gone) — /ask?stream=1 and /ask/resume. */
function openEventStream(res: Response): (type: string, data: unknown) => void {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();
  return (type, data) => {
    try { res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* gone */ }
  };
}

/**
 * A `stage` SSE payload, with `deadlineMs` (ASK_REQUEST_DEADLINE_MS) riding
 * along on every one. fix/ask-waiting-nudge (16-Sep-2026): the client's
 * waiting-heartbeat row needs the server's own idleness budget to phrase
 * "Munim will stop and offer a retry at 3m" honestly — reading it off the
 * stream it already listens to, rather than a second config surface the two
 * sides could drift out of sync on.
 */
function stagePayload(stage: string, detail?: string): { stage: string; detail?: string; at: number; deadlineMs: number } {
  return { stage, detail, at: Date.now(), deadlineMs: ASK_REQUEST_DEADLINE_MS };
}

router.post("/", async (req, res) => {
  const {
    question,
    context,
    threadId: clientThreadId,
    attachments: rawAttachments,
    replyToMessageId,
  } = req.body as {
    question: string;
    context?: MessageContext | null;
    threadId?: string | null;
    storeId?: string;
    attachments?: unknown;
    /** "Reply to this message" affordance — the older message this question follows up on. */
    replyToMessageId?: string | null;
  };

  if (!question || typeof question !== "string") {
    return res.status(400).json({ error: "question is required" });
  }

  // A visitor-demo guest (features/demo/guest-ask.ts): the question is counted
  // against the demo's limits here, before any model call or stream; past a
  // limit the guest gets the "used today's demo questions" refusal instead.
  const demoRefusal = await demoAskGate(req, {
    hasAttachments: Array.isArray(rawAttachments) ? rawAttachments.length > 0 : rawAttachments != null,
    isSkillSave: Boolean(parseSkillSaveAsk(question)),
  });
  if (demoRefusal) return res.status(demoRefusal.status).json(demoRefusal.body);

  const userId = req.session?.userId;
  const canPersist = Boolean(userId && isUuid(userId));

  // Attachments require a signed-in user (they live under the user's own
  // storage namespace). Verified against the actual stored objects.
  let attachments: AttachmentMeta[] = [];
  if (rawAttachments != null && (!Array.isArray(rawAttachments) || rawAttachments.length > 0)) {
    if (!canPersist) return res.status(401).json({ error: "Sign in to attach files" });
    const verified = await verifyAskAttachments(userId!, rawAttachments);
    if (typeof verified === "string") {
      const oversize = /at most \d+ MB/i.test(verified);
      return res.status(oversize ? 413 : 400).json({ error: verified });
    }
    attachments = verified;
  }

  // Streaming mode (?stream=1 or Accept: text/event-stream): real pipeline
  // stages + the planner's Gemini thought summary flow to the client as SSE
  // while the answer is being produced — the loader shows genuine work, not
  // an animation. Every event is a stage that actually ran. The final
  // payload arrives as a `result` event with the same shape res.json sends.
  //
  // SSE is set up HERE, before any async work, so the client gets an
  // immediate "reading history" stage event instead of 15-20 s of silence
  // while thread setup + summarisation run.
  const wantsStream =
    req.query["stream"] === "1" || String(req.headers["accept"] ?? "").includes("text/event-stream");
  let sse: ((type: string, data: unknown) => void) | null = null;

  // Track whether the client disconnected (e.g. the user hit Cancel) so we
  // can skip persisting the Munim reply for a question they cancelled.
  // NOTE: res "close" + !writableEnded, not req "close" — since Node 15 the
  // request's own close event fires when its BODY is fully read (i.e. on
  // every request), while the response only closes early when the client
  // actually went away.
  let clientGone = false;
  res.on("close", () => {
    if (!res.writableEnded) clientGone = true;
  });

  if (wantsStream) {
    sse = openEventStream(res);
    // Immediate heartbeat: lets the client show "reading history" right away
    // instead of sitting on a blank loader for 15-20 s while thread setup
    // and (if needed) the summarisation Gemini call run.
    sse("stage", stagePayload("reading history", "Reading conversation history…"));
  }

  let threadId: string | undefined;
  let history: ConversationTurn[] = [];
  let activeContext: string | undefined;
  let previousAnswer: PreviousAnswer | undefined;
  /** This thread's turns before this question — read by the draft-metric yes below. */
  let priorTurns: Awaited<ReturnType<typeof getMessages>> | undefined;
  let summary: string | undefined;

  if (canPersist) {
    // ── Phase 1: thread routing + user-message persistence ───────────────
    // This block MUST succeed for the conversation to be recoverable. It is
    // kept separate from the summarisation phase so that a Gemini timeout
    // during summarisation cannot erase the user's question from history
    // (the old single try/catch set threadId = undefined on any failure,
    // including summarisation, leaving a 0-message thread that gets filtered
    // out of the history list — the "conversation disappeared" bug).
    try {
      // Routing policy lives in thread-route.ts (pure, tested): the
      // client's threadId always wins — a context only starts a new
      // segment when there is no conversation to continue. Routing to the
      // EXACT thread the client names is also what stops two concurrent
      // conversations for the same account from colliding onto one
      // server-side "active thread" pointer — see eval/ask-munim/README.md
      // "Known findings".
      let thread;
      const route = threadRoute(clientThreadId, Boolean(context?.kind));
      if (route.kind === "client-thread") {
        thread =
          (await markThreadActive(userId!, route.threadId)) ??
          (context?.kind ? await startThread(userId!, context, question) : await ensureActiveThread(userId!));
      } else if (route.kind === "new-segment") {
        // First message of a contextual conversation — a new segment. The
        // thread being left behind is CLOSED as far as memory is concerned:
        // fold it into the user's durable persona (persona-memory.ts), in
        // the background, once — the only per-thread memory call there is.
        const leaving = await peekActiveThreadId(userId!);
        thread = await startThread(userId!, context!, question);
        if (leaving && leaving !== thread.id) scheduleThreadMemoryFold(userId!, leaving);
      } else {
        // No threadId yet (first message of a session, or an old client) —
        // this inference is the one case that can still race under truly
        // concurrent first-messages, but there's nothing more specific to
        // route to yet.
        thread = await ensureActiveThread(userId!);
      }
      threadId = thread.id;

      // Fetch BEFORE appending the new question — prior turns only.
      let prior = await getMessages(threadId);

      // Retry dedupe: a cancelled or failed ask leaves the question persisted
      // with no reply, so Retry resends the SAME text into the same thread.
      // Without this the question was appended a second time — the "loaded
      // twice" doubled rows. The unanswered copy is treated as this request's
      // own persistence: excluded from prior history AND not appended again.
      const tail = prior[prior.length - 1];
      const isRetryOfUnanswered = tail?.role === "user" && tail.text === question;
      if (isRetryOfUnanswered) prior = prior.slice(0, -1);
      priorTurns = prior;

      // Structured continuity: the last few answers' resolved metric/
      // date-range/filters, any matched pulse report, and (with decaying
      // detail — see buildActiveContextBlock) the table/chart each rendered,
      // so a follow-up inherits "what we were just looking at" explicitly
      // rather than the model re-deriving it from prose every turn — and so
      // "the six stores from two questions ago" still has its real table
      // available, not just whatever prose was written about it at the time.
      const recentAnswerMsgs = [...prior]
        .reverse()
        .filter((m) => m.role === "munim" && m.answer)
        .slice(0, ACTIVE_CONTEXT_MAX_ANSWERS);
      const recentAnswersBlock = buildActiveContextBlock(recentAnswerMsgs.map((m) => m.answer));

      // A4 (reply-to-older-message, whatsapp-ask-munim-plan §3.4): the user
      // targeted a SPECIFIC earlier message via the web's Reply affordance
      // (or a WhatsApp quoted reply, upstream). Resolved against `prior` —
      // this thread's own messages, already scoped to `userId` by the
      // routing above — so an id from another thread/user is silently
      // dropped, never trusted. Linear thread, reply is metadata only: the
      // block below rides ALONGSIDE the normal history window and active
      // context, it never replaces them.
      let replyToBlock: string | undefined;
      let verifiedReplyToMessageId: string | null = null;
      if (typeof replyToMessageId === "string" && isUuid(replyToMessageId)) {
        const targetIdx = prior.findIndex((m) => m.id === replyToMessageId);
        const target = targetIdx >= 0 ? prior[targetIdx] : undefined;
        if (target) {
          verifiedReplyToMessageId = target.id;
          const targetQuestion =
            target.role === "user" ? target.text : [...prior.slice(0, targetIdx)].reverse().find((m) => m.role === "user")?.text;
          const targetAnswer =
            target.role === "munim" ? target.answer : prior.slice(targetIdx + 1).find((m) => m.role === "munim")?.answer;
          replyToBlock = buildReplyToBlock(targetQuestion, targetAnswer);
        } else {
          logger.warn({ userId, threadId, replyToMessageId }, "ask: replyToMessageId not found in this thread — dropping");
        }
      }
      activeContext = [replyToBlock, recentAnswersBlock].filter(Boolean).join("\n\n") || undefined;

      // The router step (ASK_ROUTER=on) reads the previous answer itself: the
      // same stored record the block above renders, parsed. Only when that
      // answer is the thread's LAST message and the user did not reply to an
      // older one — anything else is not "the previous answer" to edit.
      // A question that got no reply after it (a failed or cancelled turn)
      // does not hide that answer (router.ts previousAnsweredTurn).
      const lastAnswered = ASK_ROUTER && !replyToBlock ? previousAnsweredTurn(prior) : undefined;
      if (lastAnswered) previousAnswer = previousAnswerFrom(lastAnswered.answer, lastAnswered.question);

      // Persist the user's question NOW — before summarisation — so the
      // thread always has at least one message even if the next phase fails.
      // A thread with only the user question is recoverable; a 0-message
      // thread is indistinguishable from abandoned and gets filtered away.
      if (!isRetryOfUnanswered) {
        await appendMessage(threadId, {
          role: "user",
          text: question,
          context: context ?? null,
          attachments,
          replyToMessageId: verifiedReplyToMessageId,
        });
      }

      // ── Phase 2: history window + rolling summary (best-effort) ──────
      // The shared step (conversation-memory.ts, also run by the WhatsApp DM
      // handler): the verbatim window, and — only once a full batch of
      // messages has aged out of it — ONE Gemini call folding that batch
      // into the summary. Never throws: a failed fold keeps the prior
      // summary and the pending messages verbatim, and never loses the user
      // question saved above.
      const rolled = await rollConversationMemory({
        thread,
        prior,
        onSummarizing: () => {
          if (sse) sse("stage", stagePayload("compressing history", "Compressing older conversation…"));
        },
      });
      summary = rolled.summary;
      history = rolled.verbatim.map((m) => ({
        role: m.role === "user" ? "user" : "munim",
        text: m.text,
        // Prior turns' files replay to the model so "the CSV I sent earlier"
        // keeps working after the thread is resumed.
        ...(m.attachments.length ? { attachments: m.attachments } : {}),
      }));
    } catch (err) {
      logger.warn({ err, userId, questionLen: question.length }, "ask: thread/message setup failed — answering without persistence");
      threadId = undefined;
    }
  }

  // "Save this as a skill called test" / "/createskill test" typed in chat —
  // deterministic, in code, never the model's judgment (parseSkillSaveAsk
  // requires the imperative). Serves the main composer AND the dock, since
  // both post here. The save-request itself is excluded from distillation.
  const skillAsk = parseSkillSaveAsk(question);
  if (skillAsk && userId && threadId) {
    const turns = (await getMessages(threadId)).filter(
      (m) => !(m.role === "user" && m.text.trim() === question.trim()),
    );
    const draft = await skillFromTurns(turns, skillAsk.name);
    const reply = draft
      ? await (async () => {
          const [row] = await db
            .insert(userSkill)
            .values({ userId: userId!, name: draft.name, prompt: draft.prompt, scope: "user", sourceThreadId: threadId })
            .returning();
          return `Saved as a skill: “${row!.name}”. Replay it any time from + → Skills, by typing @${row!.name}, or just ask for it. Its instruction: ${row!.prompt}`;
        })()
      : "There's nothing in this conversation to turn into a skill yet — ask for something first, then save it.";
    const skillResult = { answer: reply, answerType: "prose", failed: false } as const;
    if (threadId) {
      try {
        await appendMessage(threadId, { role: "munim", text: reply, answer: skillResult as never });
      } catch {
        /* reply matters more than storing it */
      }
    }
    if (sse) {
      sse("result", { ...skillResult, threadId });
      return res.end();
    }
    return res.json({ ...skillResult, threadId });
  }

  // "Yes, save it as a draft metric" — a reply to an answer that offered to
  // keep its custom formula (draft-metric-offer.ts). Deterministic, in code,
  // and only when the LAST answer in this thread carried a live offer, so a
  // bare "yes" anywhere else still goes to Ask. Files a pending metric_request
  // with the draft; an admin reviews it on /metrics → Drafts. Serves the /ask
  // page and every dock, since all of them post here.
  const draftOffer = priorTurns ? offerFromStoredAnswer(previousAnsweredTurn(priorTurns)?.answer) : null;
  // A visitor-demo guest is read-only: no draft is ever saved from one.
  if (draftOffer && canPersist && threadId && !guestOf(req) && isDraftSaveReply(question)) {
    let reply: string;
    try {
      reply = (await saveDraftMetric(draftOffer, userId!)).reply;
    } catch (err) {
      logger.warn({ err, userId, threadId, key: draftOffer.key }, "ask: saving a draft metric failed");
      reply = "I couldn't save that draft metric just now. Nothing was saved — say \"save it as a draft metric\" again in a moment.";
    }
    const draftResult = { answer: reply, answerType: "prose", failed: false } as const;
    try {
      await appendMessage(threadId, { role: "munim", text: reply, answer: draftResult as never });
    } catch {
      /* reply matters more than storing it */
    }
    if (sse) {
      sse("result", { ...draftResult, threadId });
      return res.end();
    }
    return res.json({ ...draftResult, threadId });
  }

  // CARD NUMBERS (card-numbers.ts): for a card-scoped context (pulse-card,
  // pulse-wa, tile) the rendered figures of THAT card ride along after the
  // description, so the model reads the same numbers the user is looking at
  // (3-Sep). Resolved in parallel with the description; independent reads.
  // Durable user memory (persona-memory.ts) rides along too: one row read,
  // no LLM call, undefined when nothing is remembered yet.
  const [contextBlock, cardNumbersBlock, durableMemory] = await Promise.all([
    // As the requesting user: a private board is invisible to getBoardDetail
    // without its owner — no context, no numbers, no stored tile plan.
    resolveContext(context, userId),
    resolveCardNumbers(context, undefined, userId),
    // ASK_DURABLE_MEMORY=off (eval servers) asks without the remembered
    // persona — see config.ts.
    loadDurableMemoryBlock(canPersist && ASK_DURABLE_MEMORY ? userId : undefined),
  ]);
  const tilePlan = await tileStoredPlan(context, userId);
  // "Similar to Sales Snapshot, but monthly" — resolve the NAMED tile in code
  // and hand its structure to the planner AND the answer model as the base
  // (reference-tile.ts). Board/tile scopes only; null when nothing matches.
  const referenceBlock = await resolveReferencedTile(question, context, userId);

  // Related boards/pulses: DB reads start NOW so they overlap the multi-second
  // LLM calls below — awaited only after the answer, adding ~zero wall-clock.
  const relatedCandidatesP = fetchRelatedCandidates(userId);

  // An actions row with an investigation on record: hand the engine's own
  // output to the answer instead of running the same scans again — unless
  // the user asked for a fresh run in so many words (actions/ask-context.ts).
  const actionsItem = context?.kind === "actions" ? parseItemRef(context.ref) : null;
  const investigationOnRecord =
    actionsItem && !wantsFreshInvestigation(question)
      ? await investigationOf(actionsItem.boardSlug, actionsItem.itemId).catch(() => null)
      : null;

  // The thread is settled: tell the client which one, so a dropped stream can
  // be picked up (POST /ask/inflight), and register the run so Cancel can stop
  // it (POST /ask/cancel). See ask-inflight.ts.
  const askSignal = canPersist && threadId ? startInflight(threadId, userId!, question) : undefined;
  if (sse && threadId) sse("thread", { threadId });

  const result = await askQuestion(question, {
    ...(askSignal ? { signal: askSignal } : {}),
    investigationOnRecord,
    contextBlock: [contextBlock, cardNumbersBlock, referenceBlock].filter(Boolean).join("\n\n") || undefined,
    // The card's figures also ground the review gate. A card-scoped kind NAMES
    // its card in the ref, so that card is the subject of the ask (narrow pool
    // too); a whole board's tile numbers are standing context (broad pool).
    ...(cardNumbersBlock
      ? { cardNumbers: { block: cardNumbersBlock, isSubject: context?.kind !== "board" } }
      : {}),
    ...(referenceBlock ? { referenceBlock } : {}),
    ...(tilePlan ? { tilePlan } : {}),
    // Where a board/tile ask edits — the agent's propose_card resolves its
    // target from it; the workflow engine ignores it (its proposals are
    // computed below, after the answer, as before).
    ...(context?.ref && (context.kind === "board" || context.kind === "tile" || context.kind === "pulse" || isPulseCardKind(context.kind))
      ? {
          editTarget: {
            kind: context.kind === "board" || context.kind === "tile" || context.kind === "pulse" ? context.kind : ("pulse-card" as const),
            ref: context.ref,
            label: context.label ?? null,
          },
        }
      : {}),
    activeContext,
    ...(previousAnswer ? { previousAnswer } : {}),
    summary,
    ...(durableMemory ? { durableMemory } : {}),
    history,
    destination: destinationFor(context),
    attachments,
    // Graph engine: namespaces this run's checkpoints under the conversation thread.
    threadId,
    // The spend ledger's caller label + user (llm-usage-ledger.ts).
    usageContext: { source: "app", ...(userId ? { userId } : {}) },
    // Engine A/B: `x-ask-engine: agent` runs the bounded tool loop
    // (agent-engine.ts) instead of the planner; anything else is the graph.
    ...(req.get("x-ask-engine") === "agent" ? { engine: "agent" as const } : {}),
    onEvent: sse ? (stage, detail) => sse!("stage", stagePayload(stage, detail)) : undefined,
  });

  return deliverAnswer({ res, sse, clientGone: () => clientGone, result, question, context, userId, threadId, relatedCandidatesP, isGuest: Boolean(guestOf(req)) });
});

interface DeliverArgs {
  res: Response;
  sse: ((type: string, data: unknown) => void) | null;
  /** Read after the answer: the client went away while it was computed. */
  clientGone: () => boolean;
  result: AskResult;
  question: string;
  context: MessageContext | null | undefined;
  userId: string | undefined;
  threadId: string | undefined;
  relatedCandidatesP: ReturnType<typeof fetchRelatedCandidates>;
  /** A visitor-demo guest: read-only, so never offered a draft metric. */
  isGuest?: boolean;
}

/**
 * Everything after the graph produced its result, shared by POST /ask and
 * POST /ask/resume so a resumed answer lands in the conversation exactly as a
 * normal one does: related links, the board / tile / pulse proposals, the
 * ledger's proposal record, then — the ONE place an Ask exchange's Munim
 * reply is persisted — `appendMessage(threadId, { role: "munim", … })` (the
 * user's question was appended by POST /ask before the model ran). A failure
 * is not persisted: 503 / an SSE `error` event carrying the runId, when the
 * run was checkpointed, so Retry can resume it.
 */
async function deliverAnswer(args: DeliverArgs): Promise<unknown> {
  const { res, sse, result, question, context, userId, threadId, relatedCandidatesP } = args;
  // The user pressed Cancel (POST /ask/cancel): discard the result. The
  // question was appended before the model ran, so the thread stays
  // consistent: question present, no reply.
  if (threadId && wasCancelled(threadId, question)) {
    logger.info({ threadId }, "ask: cancelled by the user — skipping persistence");
    return;
  }
  // The stream dropped without a Cancel (a phone backgrounding the tab, a
  // network switch; prod 18-Nov-2026): finish and SAVE the reply, so the
  // client that comes back (POST /ask/inflight, then the conversation) finds
  // it. Nothing is written to the closed response. ask-inflight.ts.
  const clientGone = args.clientGone();
  if (clientGone) logger.info({ threadId }, "ask: client disconnected before answer — finishing and saving the reply");

  const relatedCandidates = await relatedCandidatesP;
  if (relatedCandidates && !result.failed) {
    // Attached BEFORE persistence so related links round-trip into history.
    result.related = matchRelated(relatedCandidates, result);
  }

  // Board-editing context + attachable answer → compute the placement
  // proposal IN CODE (replace-first), attach before persistence so it
  // round-trips into history. The model never decides this.
  // The agent's propose_card already decided — and code validated — this
  // turn's proposal (agent write-tools spec §2.2 step 5). The heuristics below
  // run only when it did not, so the workflow engine's path is exactly as it
  // was: it never sets proposalRecord before this point.
  const agentProposed = result.proposalRecord?.tool === "propose_card" || result.proposalRecord?.tool === "draft_pulse";
  // The board lookups run as the requesting user (a private board is invisible otherwise).
  const proposalDeps = boardDepsForUser(userId);
  if (!result.failed && !agentProposed && context?.kind === "board" && context.ref) {
    // Structural asks (remove a tile, move a tile) are detected from the
    // question itself — their answers are prose and never attachable, so
    // they get their own detection ahead of the content path.
    const structural = await computeStructuralProposal(context.ref, question, proposalDeps);
    if (structural) {
      result.boardProposal = structural;
    } else if (result.boardCard?.attachable && result.boardCard.spec) {
      result.boardProposal = await computeBoardProposal(context.ref, result.boardCard.spec, question, proposalDeps);
    }
  }

  // Tile context — the Studio dock's tile icon. The ref NAMES the card, so
  // the proposal needs no title matching; without this branch a tile-scoped
  // dock ask came back with no proposal at all (found by the 30-Aug live
  // dock E2E) and the panel had nothing to approve.
  if (!result.failed && !agentProposed && !result.boardProposal && context?.kind === "tile" && context.ref) {
    const tileProposal = await computeTileProposal(context.ref, context.label, question, result, proposalDeps);
    if (tileProposal) result.boardProposal = tileProposal;
  }

  // A plain-Ask "add" (the tool proposed the CARD, never the board): rank the
  // boards it likely belongs on, as this user, so the answer's strip shows
  // one suggested board with its reason and no second round-trip (board
  // picker design §2.2). Best effort — a failure leaves the picker to the
  // client's own ranking and never touches the answer.
  if (
    !result.failed &&
    result.boardProposal?.action === "add" &&
    result.boardProposal.boardSlug === null &&
    result.boardCard?.attachable &&
    result.boardCard.spec
  ) {
    try {
      const spec =result.boardCard.spec as { title?: string; sourceQuestion?: string; tableData?: Record<string, unknown>[] | null };
      const candidates = await suggestBoardTargets(
        {
          userId,
          spec: { title: spec.title ?? "", sourceQuestion: spec.sourceQuestion ?? question, tableData: spec.tableData ?? null },
          question,
          context: context ?? null,
          scoreSimilar: "unless-decided",
          limit: 6,
        },
        { listBoards, getBoardDetail },
      );
      if (candidates.length) result.boardProposal = { ...result.boardProposal, candidates };
    } catch (err) {
      logger.warn({ err }, "ask: board-target suggestions failed — the picker ranks client-side");
    }
  }

  // Pulse-editing context + a matched registry report → the Phase D twin.
  // Only registered report types can become pulse cards, so no match = no
  // proposal (the answer explains honestly; guideline 4).
  if (!result.failed && !agentProposed && context?.kind === "pulse" && context.ref && result.matchedReportType && result.matchedReportName) {
    result.pulseProposal = await computePulseProposal(
      context.ref,
      result.matchedReportType,
      result.matchedReportName,
      question,
    );
  }

  // Card-scoped pulse dock (Pulse Studio): the ref names the card, so a
  // registry match proposes replacing THAT card. Answer-card edits need no
  // proposal object — the answer itself is the modified card and the client
  // previews it on the card in context.
  if (!result.failed && !agentProposed && context?.kind === "pulse-card" && context.ref && result.matchedReportType && result.matchedReportName) {
    const parsed = parsePulseCardRef(context.ref);
    if (parsed) {
      result.pulseProposal = await computePulseProposal(
        parsed.pulseId,
        result.matchedReportType,
        result.matchedReportName,
        question,
        parsed.cardId,
      );
    }
  }

  // The pulse dock's answer-card lanes: a card-scoped answer with data IS the
  // modified card, a whole-pulse one a new card — proposals the dock shows for
  // approval, so the ledger records them (and the dock's approve sends the
  // askId that marks them accepted).
  if (!result.failed && !agentProposed && !result.pulseProposal && !result.proposalRecord && context?.ref) {
    const lane = pulseDockProposal(context.kind, result);
    if (lane) {
      result.proposalRecord = { tool: "route", action: lane, attachable: true, errors: [] };
      void recordProposal(result.askId, result.proposalRecord);
    }
  }

  // The ledger's account of what this answer proposed (spec §6): a proposal
  // the route computed is logged as tool "route", so acceptance can be
  // compared with the agent's propose_card. Telemetry only — never awaited.
  if (!result.failed && !result.proposalRecord && (result.boardProposal || result.pulseProposal)) {
    const p = result.boardProposal ?? result.pulseProposal!;
    result.proposalRecord = { tool: "route", action: p.action, attachable: true, errors: [] };
    void recordProposal(result.askId, result.proposalRecord);
  }

  // A failure is not an answer. Persisting it put "I ran into a problem…" into
  // history as a Munim reply, complete with actions offering to pin it to a
  // board. 503 lets the client render a retryable error state instead; the
  // user's question stays in the thread so Retry has something to resend.
  if (result.failed) {
    const errBody = {
      error: result.failureReason === "upstream-unavailable" ? UPSTREAM_UNAVAILABLE_MESSAGE : "Munim couldn't answer that right now.",
      reason: result.failureReason ?? "request-failed",
      retryable: true,
      threadId,
      // A checkpointed run keeps its checkpoints on failure: Retry sends this
      // to POST /ask/resume and the run continues at the node that failed.
      ...(result.runId ? { runId: result.runId } : {}),
    };
    if (threadId) settleInflight(threadId, question, { state: "failed", error: errBody.error, ...(result.runId ? { runId: result.runId } : {}) });
    if (args.clientGone()) return;
    if (sse) {
      sse("error", errBody);
      return res.end();
    }
    return res.status(503).json(errBody);
  }

  // Only code speaks about saving a draft metric: the model's own sentences
  // about it go first (prod, 5-Oct: "The app can save this … upon your
  // confirmation" with no offer behind it), then the offer line below, when
  // there is a real offer.
  if (typeof result.answer === "string") result.answer = stripDraftClaims(result.answer);

  // The draft-metric offer (draft-metric-offer.ts): this answer ran a formula
  // no metric covers, so it ends with a fixed line offering to keep it and
  // carries the draft for the next turn's "yes". Web chat only — tile
  // refreshes and WhatsApp call askQuestion directly and never get it.
  if (userId && threadId && !args.isGuest) {
    const offer = draftOfferFor(result.draftCandidates ?? result.lastMetricCalls, question);
    if (offer) {
      try {
        const ledger = await import("../rawspec-gap-ledger.js");
        if (await ledger.findOpenMetricRequestForKey(offer.key)) offer.alreadySaved = true;
      } catch {
        /* the offer stands; the save itself re-checks for a duplicate */
      }
      result.draftMetricOffer = offer;
      if (typeof result.answer === "string") result.answer = `${result.answer.trimEnd()}

${draftOfferLine(offer)}`;
      if (!offer.alreadySaved && Array.isArray(result.followUps) && !result.followUps.includes(SAVE_DRAFT_CHIP)) {
        result.followUps = [SAVE_DRAFT_CHIP, ...result.followUps];
      }
    }
  }

  if (threadId) {
    let saved = false;
    try {
      // A dropped client may have moved on and asked again in this thread:
      // a late reply then belongs to no question at the tail, so it is not saved.
      const stillTail = !args.clientGone() || (await getMessages(threadId)).at(-1)?.text === question;
      if (stillTail) {
        await appendMessage(threadId, {
          role: "munim",
          text: typeof result.answer === "string" ? result.answer : "",
          answer: withoutStandingContext(result),
        });
        saved = true;
      }
    } catch {
      /* answer already computed — returning it matters more than storing it */
    }
    settleInflight(
      threadId,
      question,
      saved ? { state: "answered" } : { state: "failed", error: "The answer was ready but couldn't be saved. Ask again." },
    );
  }

  if (args.clientGone()) return;
  if (sse) {
    sse("result", { ...result, threadId });
    return res.end();
  }
  return res.json({ ...result, threadId });
}

const RUN_ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/ask/resume { runId, threadId? } — Retry on a FAILED answer,
 * continued from its LangGraph checkpoint instead of starting over
 * (ASK_CHECKPOINTER=postgres; graph.ts resumeAskGraph). The run re-enters at
 * the node that failed with the plan and gathered data intact, so the
 * planner and executor do not run again.
 *
 * Auth as POST /ask (the router is mounted behind requireAuth), plus: the
 * run is namespaced by its conversation thread (`<threadId>/<uuid>`), which
 * must be the caller's; the thread's last message must be that run's
 * unanswered question. Streams exactly as /ask?stream=1 does (stage events,
 * then `result` or `error`), and the answer is delivered and persisted by the
 * same deliverAnswer as /ask.
 *
 * Nothing to resume is answered BEFORE any stream opens, as JSON: 404
 * `no-checkpoint` (no checkpoint for the run, or not the caller's thread),
 * 409 `resume-unavailable` (no checkpointer on this server), 409 `answered`
 * (the question already has a reply), 409 `stale-run` (the run belongs to an
 * earlier question). The client then falls back to re-asking the question.
 */
router.post("/resume", async (req, res) => {
  const { runId, threadId: bodyThreadId } = (req.body ?? {}) as { runId?: unknown; threadId?: unknown };
  const userId = req.session?.userId;
  if (!userId || !isUuid(userId)) return res.status(401).json({ error: "Sign in to resume an answer" });
  const m = typeof runId === "string" ? RUN_ID.exec(runId) : null;
  if (!m || typeof runId !== "string") return res.status(400).json({ error: "runId must be the runId a failed answer returned" });
  const threadId = m[1]!;
  if (bodyThreadId != null && bodyThreadId !== threadId) return res.status(400).json({ error: "threadId does not match the run" });

  let question: string;
  let context: MessageContext | null;
  try {
    if (!(await getOwnedThread(userId, threadId))) {
      return res.status(404).json({ error: "There is no answer to resume for that run.", reason: "no-checkpoint", retryable: true });
    }
    const tail = (await getMessages(threadId)).at(-1);
    if (!tail || tail.role !== "user") {
      return res.status(409).json({ error: "That question already has an answer.", reason: "answered", retryable: false, threadId });
    }
    question = tail.text;
    context = tail.context;
    const state = await resumeStatus(runId);
    if (state.status === "no-checkpointer") {
      return res.status(409).json({ error: "Resuming an answer is not enabled here.", reason: "resume-unavailable", retryable: true, threadId });
    }
    if (state.status === "no-checkpoint") {
      return res.status(404).json({ error: "There is no answer to resume for that run.", reason: "no-checkpoint", retryable: true, threadId });
    }
    if (state.question !== null && state.question !== question) {
      return res.status(409).json({ error: "That run belongs to an earlier question.", reason: "stale-run", retryable: true, threadId });
    }
  } catch (err) {
    logger.warn({ err, userId, runId }, "ask resume: thread or checkpoint lookup failed");
    return res.status(503).json({ error: "Munim couldn't answer that right now.", reason: "request-failed", retryable: true, threadId, runId });
  }

  const wantsStream =
    req.query["stream"] === "1" || String(req.headers["accept"] ?? "").includes("text/event-stream");
  let clientGone = false;
  res.on("close", () => {
    if (!res.writableEnded) clientGone = true;
  });
  const sse = wantsStream ? openEventStream(res) : null;
  sse?.("stage", stagePayload("resuming", "Picking up where the answer stopped…"));
  // A resumed run can drop too (ask-inflight.ts). It takes no abort signal, so
  // a Cancel here only stops its reply from being saved.
  startInflight(threadId, userId, question);
  sse?.("thread", { threadId });

  const relatedCandidatesP = fetchRelatedCandidates(userId);
  const result = await resumeAsk(runId, question, {
    threadId,
    usageContext: { source: "app", userId },
    ...(sse ? { onEvent: (stage: string, detail?: string) => sse("stage", stagePayload(stage, detail)) } : {}),
  });
  return deliverAnswer({ res, sse, clientGone: () => clientGone, result, question, context, userId, threadId, relatedCandidatesP, isGuest: Boolean(guestOf(req)) });
});

/**
 * POST /api/ask/inflight { threadId, question } — where this user's ask of
 * `question` on the thread stands, for a client whose answer stream dropped
 * (ask-inflight.ts). A POST so the question never sits in a logged URL.
 * `answered` means the reply is in the conversation; `failed` carries the
 * runId for POST /ask/resume; `none` means this process has no record of
 * that question (another question since, expired, or another machine).
 */
router.post("/inflight", (req, res) => {
  const userId = req.session?.userId;
  const { threadId, question } = (req.body ?? {}) as { threadId?: unknown; question?: unknown };
  if (typeof threadId !== "string" || !threadId || typeof question !== "string") {
    return res.status(400).json({ error: "threadId and question are required" });
  }
  if (!userId || !isUuid(userId)) return res.json({ state: "none" });
  return res.json(inflightOf(threadId, userId, question));
});

/**
 * POST /api/ask/cancel { threadId } — the user pressed Cancel: the run stops
 * at its next step and its reply is not saved. Closing the stream alone no
 * longer cancels (ask-inflight.ts).
 */
router.post("/cancel", (req, res) => {
  const userId = req.session?.userId;
  const threadId = (req.body ?? {}).threadId;
  if (typeof threadId !== "string" || !threadId) return res.status(400).json({ error: "threadId is required" });
  if (!userId || !isUuid(userId)) return res.json({ cancelled: false });
  return res.json({ cancelled: cancelInflight(threadId, userId) });
});

/**
 * GET /api/ask/llm-usage?days=7 — the LLM spend meter (admin only).
 *
 * Spend per day, per pipeline node/model, per caller and the costliest
 * answers, for EVERY environment side by side: dev and prod write to one
 * database and are told apart by the row's `env` (lib/runtime-env.ts).
 * Reads ask_llm_usage (features/ask/llm-usage-ledger.ts). Costs are the
 * indicative cents llm-usage.ts prices each call at — a benchmark, not the
 * Google bill — but they move with the bill, which is what the meter is for.
 */
router.get("/ask/llm-usage", async (req, res) => {
  const userId = req.session?.userId;
  if (!userId || !(await isAdminUserId(userId))) {
    res.status(403).json({ error: "Super admin only." });
    return;
  }
  const days = Number(req.query["days"] ?? 7);
  const thread = typeof req.query["thread"] === "string" ? req.query["thread"] : null;
  try {
    // ?thread=<id>: that conversation's turns, oldest first, each with its
    // status, retries and why, cost, and every call's tokens and thinking.
    if (thread) {
      res.json({ threadId: thread, turns: await threadTurns(thread) });
      return;
    }
    res.json(await usageSummary(Number.isFinite(days) ? days : 7));
  } catch (err) {
    logger.error({ err }, "ask/llm-usage: summary failed");
    res.status(500).json({ error: "usage summary failed" });
  }
});

export default router;
