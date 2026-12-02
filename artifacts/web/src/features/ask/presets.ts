/**
 * The brand's preset questions (GET /api/ask/presets) — the browser side of
 * the server's one helper, `presetQuestions(surface)`
 * (api-server features/ask/preset-questions.ts).
 *
 * Every ready-made question a brand user is offered — the Ask landing cards
 * and ghost text, the board / tile / pulse starters, the new-board seed, the
 * board and pulse dock examples, the actions dock, the app tour — comes from
 * there, so none asks for data the brand does not have (founder, 5-Oct:
 * PilotStore, online-only, was offered "Which stores have the most cash frozen
 * in ageing stock…").
 *
 * Null in legacy mode, in the public demo and for a demo guest (no brand
 * folder): every caller then keeps its built-in list, so nothing changes for
 * them. While the request is in flight, or when it failed, the answer is
 * NEUTRAL_PRESETS: the built-in lists are the retail chain's ("Which stores
 * have the most cash frozen…", "Why is Yelahanka behind?"), and a brand user
 * must never see them, not even for the first second (founder, 5-Oct).
 */
import { useContext } from "react"
import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query"
import { getGetAskPresetsQueryKey, getGetAskPresetsQueryOptions, type AskPresets } from "@workspace/api-client-react"
import { isDemoMode } from "@/lib/demo-mode"

export type { AskPresets }
export type PresetSurface = keyof AskPresets

/** Only ever handed to a disabled query, so it never fetches. */
const NO_PROVIDER_CLIENT = new QueryClient()

export function usePresetQuestions(): AskPresets | null {
  const client = useContext(QueryClientContext)
  const demo = isDemoMode()
  // A component rendered outside a QueryClientProvider (a unit test, a card
  // rendered on its own) has nobody to ask: it keeps the built-in lists.
  const q = useQuery(
    getGetAskPresetsQueryOptions({
      query: {
        queryKey: getGetAskPresetsQueryKey(),
        enabled: client != null && !demo,
        staleTime: Infinity,
        retry: 1,
      },
    }),
    client ?? NO_PROVIDER_CLIENT,
  )
  if (!client || demo) return null
  if (q.isPending || q.isError) return NEUTRAL_PRESETS
  return withNeutralFill(q.data?.presets ?? null)
}

/**
 * Brand-neutral questions: no store names, no numbers, no retail-chain
 * concepts (stores, network, floor space, stock, margin, sessions, targets).
 * Every one asks about something every Shopify brand has (net sales, orders,
 * products, average order value) or about the thing it sits on. Shown while
 * the brand's presets load or after that request failed, and in place of an
 * empty single-example surface (below).
 */
export const NEUTRAL_PRESETS: AskPresets = {
  landing: [
    "How did net sales on the latest day compare with a week earlier?",
    "What were the top 10 products by net sales this month?",
    "How has the average order value moved over the last 8 weeks?",
    "What was the daily order count over the last two weeks?",
  ],
  board: [
    "How did net sales on the latest day compare with a week earlier?",
    "What were the top 10 products by net sales this month?",
    "How has the average order value moved over the last 8 weeks?",
  ],
  tile: [
    "What does this number mean for the business?",
    "How has this trended over the last two weeks?",
    "What should I do about it?",
    "Turn this into a pulse",
  ],
  pulse: [
    "What else should this report include?",
    "Change this to weekly",
    "Who should be receiving this?",
    "Summarise what this pulse currently sends",
  ],
  newBoard: ["Build a board of the top products by net sales this month"],
  boardEdit: ["show only the top 10 products by net sales", "turn the daily net sales tile into a chart"],
  actions: ["What should I do first today?", "Which of these are one problem?", "Which of these should I do first?"],
  tour: ["What were the top 10 products by net sales this month?"],
  dockExample: ["Why did net sales drop?"],
  whatsapp: ["What were net sales yesterday?", "What were the top 10 products by net sales this month?"],
}

/**
 * Surfaces whose callers fall back to a legacy line when the brand's list is
 * empty (one example, a seed, a dock's hints): an empty list there becomes the
 * neutral one. The question lists (landing, board, whatsapp) stay empty when
 * nothing qualifies: no chips beats chips the data cannot answer.
 */
const FILL_WHEN_EMPTY: readonly PresetSurface[] = ["tile", "pulse", "newBoard", "boardEdit", "actions", "tour", "dockExample"]

/** A brand's presets with every FILL_WHEN_EMPTY surface non-empty; null stays null (legacy). */
export function withNeutralFill(presets: AskPresets | null): AskPresets | null {
  if (!presets) return null
  const out = { ...presets }
  for (const s of FILL_WHEN_EMPTY) if (!out[s]?.length) out[s] = NEUTRAL_PRESETS[s]
  return out
}

/** Ask's suggestion-set kinds → the preset surface that replaces them. */
const KIND_TO_SURFACE: Record<string, PresetSurface> = {
  none: "landing",
  board: "board",
  tile: "tile",
  pulse: "pulse",
  "new-board": "newBoard",
}

/** The brand's set for an Ask context kind, or null (legacy: use the built-in set). */
export function presetSetFor(presets: AskPresets | null | undefined, kind: string | undefined): string[] | null {
  if (!presets) return null
  const surface = KIND_TO_SURFACE[kind ?? "none"] ?? "landing"
  return presets[surface] ?? null
}

/** The first preset of a surface, or the legacy fallback. */
export function firstPreset(presets: AskPresets | null | undefined, surface: PresetSurface, fallback: string): string {
  return presets?.[surface]?.[0] ?? fallback
}

/** `Try: “a”, “b”, or “c”.` — the docks' empty-state line, from a preset list. */
export function tryHint(questions: readonly string[]): string {
  const q = questions.filter((x) => x.trim()).map((x) => `“${x.trim().replace(/[?.!]+$/, "")}”`)
  if (!q.length) return ""
  const list =
    q.length === 1 ? q[0] : q.length === 2 ? `${q[0]} or ${q[1]}` : `${q.slice(0, -1).join(", ")}, or ${q[q.length - 1]}`
  return `Try: ${list}.`
}

/** A dock's "data questions work here too" placeholder line, from the brand's example. */
export function dockExampleHint(presets: AskPresets | null | undefined, legacy: string): string {
  const q = presets?.dockExample?.[0]
  return q ? `"${q}" — data questions work here too` : legacy
}

/**
 * The app tour's body for a step. The Ask step's example ("which store is
 * below its baseline this week?") is the legacy chain's; a brand's comes from
 * its `tour` preset. Every other step, and legacy, keep their own body.
 */
export function tourStepBody(stepId: string, body: string, presets: AskPresets | null | undefined): string {
  const q = presets?.tour?.[0]
  if (stepId !== "ask-composer" || !q) return body
  return `Try: ${q.charAt(0).toLowerCase()}${q.slice(1)} Munim answers with the numbers, then explains.`
}
