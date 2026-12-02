/**
 * The three honest states of a saved card's digest preview (3-Sep).
 *
 * The defect: three registry cards on Pulse Config read "No data captured for
 * this card." while GET /api/pulses/:id/cards/:cardId/model was answering 502
 * ("Object not found: /test/materializations/…" — no snapshot for the current
 * data version). A failure dressed as an empty dataset sends the reader to
 * the wrong fix. Pinned here:
 *
 *  1. non-2xx → "Couldn't load this card's numbers" + the server's reason,
 *     translated, + a Retry that refetches ONLY that card.
 *  2. 2xx with no rows → "No data captured for this card." and nothing else.
 *  3. network failure → the error state, never the empty one.
 */
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { describe, it, expect, vi, afterEach } from "vitest"
import {
  CardModelFetchError,
  DigestCardPreview,
  describeCardModelFailure,
  modelHasRows,
} from "./CardRenderers"

type Reply = { status: number; body: unknown }

/** A fetch whose replies are scripted per call; the shape the hook reads. */
function stubFetch(script: (url: string, init?: RequestInit) => Reply) {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { status, body } = script(String(input), init)
    return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response
  })
  vi.stubGlobal("fetch", fn)
  return fn
}

const BRIEF = {
  latest: "2026-09-03",
  prevDay: "2026-09-02",
  monthElapsedPct: 10,
  channels: [
    { label: "Overall", sales: 1_000_000, vsForecast: null, last7Avg: null, vsSameWeekdays: null, mtd: 1, target: 1, targetAchievedPct: null },
  ],
  rows: [],
}

const envelope = (model: unknown) => ({
  pulse: "Sales · Live",
  cardId: "c1",
  registryCardId: "ov",
  title: "Live · Network now",
  renderer: "brief:overall",
  sourceTileKey: null,
  sources: [],
  model,
})

const SPEC = { renderer: "brief:overall", source: [{ endpoint: "/v3/x" }] }

function draw() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <DigestCardPreview pulseId="p1" cardId="c1" cardSpec={SPEC} fallback={<div>FALLBACK</div>} />
    </QueryClientProvider>,
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("DigestCardPreview · honest states", () => {
  it("a 502 shows the failure with the server's reason, and Retry refetches just that card", async () => {
    let calls = 0
    const fetchFn = stubFetch(() => {
      calls++
      return calls === 1
        ? {
            status: 502,
            body: {
              error: "Object not found: /test/materializations/2f76332f/2026-09-03T00:30/abc123.json",
              renderer: "live:network-now",
            },
          }
        : { status: 200, body: envelope(BRIEF) }
    })
    draw()

    expect(await screen.findByText("Couldn't load this card's numbers")).toBeInTheDocument()
    expect(screen.getByText("snapshot not published for the current data version")).toBeInTheDocument()
    // The failure is NOT presented as an empty dataset, and NOT hidden behind
    // the caller's fallback.
    expect(screen.queryByText("No data captured for this card.")).toBeNull()
    expect(screen.queryByText("FALLBACK")).toBeNull()

    await userEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(await screen.findByText("Overall")).toBeInTheDocument()
    expect(fetchFn).toHaveBeenCalledTimes(2)
    // Both calls went to THIS card's model endpoint — nothing else refetched.
    for (const [url] of fetchFn.mock.calls) {
      expect(String(url)).toMatch(/\/api\/pulses\/p1\/cards\/c1\/model$/)
    }
  })

  it("keeps 'No data captured' for a 2xx whose model has no rows", async () => {
    stubFetch(() => ({ status: 200, body: envelope({ ...BRIEF, channels: [], rows: [] }) }))
    draw()
    expect(await screen.findByText("No data captured for this card.")).toBeInTheDocument()
    expect(screen.queryByText("Couldn't load this card's numbers")).toBeNull()
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull()
  })

  it("a network failure is an error state too, never an empty dataset", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch")
      }),
    )
    draw()
    expect(await screen.findByText("Couldn't load this card's numbers")).toBeInTheDocument()
    expect(screen.getByText("the server couldn't be reached")).toBeInTheDocument()
    expect(screen.queryByText("No data captured for this card.")).toBeNull()
  })

  it("translates the materialization messages and passes other server reasons through", () => {
    expect(describeCardModelFailure(new CardModelFetchError("Object not found: /x/y.json", 502))).toBe(
      "snapshot not published for the current data version",
    )
    expect(describeCardModelFailure(new CardModelFetchError("Timed out waiting for k@v", 502))).toBe(
      "the data snapshot is still being computed",
    )
    expect(
      describeCardModelFailure(new CardModelFetchError("Materialization for k@v is cooling down after repeated failures", 502)),
    ).toBe("the snapshot build is paused after repeated failures")
    expect(describeCardModelFailure(new CardModelFetchError("Card has no renderer in its card_spec", 422))).toBe(
      "Card has no renderer in its card_spec",
    )
    expect(describeCardModelFailure(new CardModelFetchError("Failed to fetch", null))).toBe("the server couldn't be reached")
  })

  it("modelHasRows: every list empty means empty; a scalar model always renders", () => {
    expect(modelHasRows(null)).toBe(false)
    expect(modelHasRows(undefined)).toBe(false)
    expect(modelHasRows([])).toBe(false)
    expect(modelHasRows({ rows: [] })).toBe(false)
    expect(modelHasRows({ rows: [], channels: [] })).toBe(false)
    expect(modelHasRows({ rows: [{ name: "Yelahanka" }], channels: [] })).toBe(true)
    expect(modelHasRows({ latest: "2026-09-03", cutoffHour: 16 })).toBe(true)
  })
})
