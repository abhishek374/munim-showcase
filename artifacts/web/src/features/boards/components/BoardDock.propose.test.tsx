/**
 * The dock and the agent write tools (agent write-tools spec, P2):
 *   · an approved proposal sends its answer's askId with the write
 *     (ask_llm_run.proposal_accepted);
 *   · Decision 3 — an exact view toggle the tile already supports is applied
 *     through the tile's own PATCH before Ask (tagged `shortcut`, logged
 *     server-side); anything fuzzier, or a view the tile has no data for,
 *     goes to Ask.
 * Asserted on the component: the board sits behind a login this suite
 * cannot pass.
 */
import { QueryClientProvider, QueryClient } from "@tanstack/react-query"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AskAnswer } from "@/features/ask"
import { BoardAskPanel, type PanelMessage } from "./BoardAskPanel"

const ASK_ID = "5b1d7f4e-2c3a-4b5c-8d9e-0f1a2b3c4d5e"

function renderDock(opts: { tileContext?: { ref: string; label: string } | null; initialMessages?: PanelMessage[] } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <BoardAskPanel
        variant="dock"
        slug="funnel"
        boardTitle="Web Funnel"
        open
        onOpenChange={() => {}}
        tileContext={opts.tileContext ?? null}
        initialMessages={opts.initialMessages}
      />
    </QueryClientProvider>,
  )
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })

const chartable = {
  answerType: "table",
  tableData: [
    { Week: "W1", Orders: 120 },
    { Week: "W2", Orders: 140 },
  ],
  chartData: [
    { label: "W1", value: 120 },
    { label: "W2", value: 140 },
  ],
}
const tableOnly = { answerType: "table", tableData: [{ Week: "W1", Orders: "₹1.2L" }], chartData: [] }

/** A fetch stub that serves the board (with one ask-created tile) and records every call. */
function stubFetch(tileAnswer: unknown) {
  const calls: { url: string; init?: RequestInit }[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url)
      calls.push({ url: u, init })
      if (u.includes("/api/boards/funnel/cards/c1") && init?.method === "PATCH") {
        return json({ cards: [{ cardId: "c1", answer: { ...chartable, answerType: "chart" } }] })
      }
      if (u.includes("/api/ask")) return json({ error: "not in this test" }, 503)
      if (u.endsWith("/api/boards/funnel") && (!init?.method || init.method === "GET")) {
        return json({ slug: "funnel", title: "Web Funnel", cards: [{ cardId: "c1", id: "t1", title: "Funnel", vizType: "table", metricIds: [], scope: "network", answer: tileAnswer }] })
      }
      return json({ cards: [] })
    }),
  )
  return calls
}

/** A question sent to Ask — not the brand's preset-questions read (GET /api/ask/presets). */
const isAskCall = (url: string) => url.includes("/api/ask") && !url.includes("/api/ask/presets")

async function say(text: string) {
  const box = screen.getByLabelText("Describe the board change")
  fireEvent.change(box, { target: { value: text } })
  fireEvent.keyDown(box, { key: "Enter" })
}

async function boardLoaded(calls: { url: string; init?: RequestInit }[]) {
  await waitFor(() => expect(calls.some((c) => c.url.endsWith("/api/boards/funnel"))).toBe(true))
  await new Promise((r) => setTimeout(r, 0))
}

const bodyOf = (c?: { init?: RequestInit }) => JSON.parse(String(c?.init?.body ?? "{}")) as Record<string, unknown>

beforeEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("approving a proposal sends the answer's askId", () => {
  it("replace → PATCH carries askId", async () => {
    const calls = stubFetch(chartable)
    const answer = {
      answer: "Here is the funnel tile weekly.",
      answerType: "table",
      tableData: chartable.tableData,
      askId: ASK_ID,
      boardProposal: { action: "replace", boardSlug: "funnel", targetCardId: "c1", targetTitle: "Funnel", similarity: 1, reason: "weekly" },
      boardCard: { attachable: true, spec: { title: "Funnel · weekly", sourceQuestion: "weekly" } },
    } as unknown as AskAnswer
    renderDock({ initialMessages: [{ role: "user", text: "weekly" }, { role: "munim", text: "…", answer }] })
    fireEvent.click(await screen.findByRole("button", { name: /approve/i }))
    await waitFor(() => expect(calls.find((c) => c.init?.method === "PATCH")).toBeTruthy())
    expect(bodyOf(calls.find((c) => c.init?.method === "PATCH"))).toMatchObject({ askId: ASK_ID })
  })

  it("remove → DELETE carries askId in its body", async () => {
    const calls = stubFetch(chartable)
    const answer = {
      answer: "Proposed.",
      answerType: "prose",
      askId: ASK_ID,
      boardProposal: { action: "remove", boardSlug: "funnel", targetCardId: "c1", targetTitle: "Funnel", similarity: 1, reason: "the tile in context" },
    } as unknown as AskAnswer
    renderDock({ initialMessages: [{ role: "user", text: "remove it" }, { role: "munim", text: "…", answer }] })
    fireEvent.click(await screen.findByRole("button", { name: /approve/i }))
    await waitFor(() => expect(calls.find((c) => c.init?.method === "DELETE")).toBeTruthy())
    const del = calls.find((c) => c.init?.method === "DELETE")!
    expect(del.url).toContain("/api/boards/funnel/cards/c1")
    expect(bodyOf(del)).toMatchObject({ askId: ASK_ID })
  })
})

describe("Decision 3 — exact view toggles skip Ask", () => {
  it("'Make it a bar chart' on a chart-capable tile: the tile's own PATCH, tagged shortcut, and no Ask call", async () => {
    const calls = stubFetch(chartable)
    renderDock({ tileContext: { ref: "funnel:c1", label: "Funnel" } })
    await boardLoaded(calls)
    await say("Make it a bar chart")

    await waitFor(() => expect(calls.find((c) => c.init?.method === "PATCH")).toBeTruthy())
    const patch = bodyOf(calls.find((c) => c.init?.method === "PATCH"))
    expect(patch).toMatchObject({ vizType: "chart", shortcut: "Make it a bar chart", answer: { chartType: "bar", answerType: "chart" } })
    expect(await screen.findByText(/Switched “Funnel” to a bar chart/)).toBeTruthy()
    expect(calls.some((c) => isAskCall(c.url))).toBe(false)
  })

  it("anything fuzzier goes to Ask, and so does a view the tile has no data for", async () => {
    const calls = stubFetch(chartable)
    renderDock({ tileContext: { ref: "funnel:c1", label: "Funnel" } })
    await boardLoaded(calls)
    await say("Make it a bar chart of weekly orders by channel")
    await waitFor(() => expect(calls.some((c) => isAskCall(c.url))).toBe(true))
    expect(calls.some((c) => c.init?.method === "PATCH")).toBe(false)
  })

  it("a table-only tile asked for a chart is not short-circuited", async () => {
    const calls = stubFetch(tableOnly)
    renderDock({ tileContext: { ref: "funnel:c1", label: "Funnel" } })
    await boardLoaded(calls)
    await say("make it a chart")
    await waitFor(() => expect(calls.some((c) => isAskCall(c.url))).toBe(true))
    expect(calls.some((c) => c.init?.method === "PATCH")).toBe(false)
  })

  it("the whole-board dock never short-circuits (no tile in context)", async () => {
    const calls = stubFetch(chartable)
    renderDock()
    await boardLoaded(calls)
    await say("Make it a bar chart")
    await waitFor(() => expect(calls.some((c) => isAskCall(c.url))).toBe(true))
    expect(calls.some((c) => c.init?.method === "PATCH")).toBe(false)
  })
})
