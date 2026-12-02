/**
 * The public demo serves frozen fixtures (api-server/demo-fixtures). A Munim change that makes a
 * demo board ask for data that was never recorded would silently break that tile for visitors, so
 * this renders each demo board exactly as /demo does — real SpecBoard, demo mode, fixtures behind a
 * fake network — and fails listing every /api/demo/v3 request with no recorded file.
 *
 * Fix a failure by recording the listed requests, with a data service on this checkout's data:
 *   pnpm --filter @workspace/api-server run demo:refresh -- --add "<the keys, comma separated>"
 * It also renders every saved Agent answer, so an AskResult shape change that breaks them fails here.
 */
import fs from "node:fs"
import path from "node:path"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TooltipProvider } from "@/components/ui/tooltip"
import { AnswerVisual, type AskAnswer } from "@/features/ask"
import { SpecBoard, type BoardSpecView } from "@/features/boards"
import { BOARD_SPECS } from "../../../../api-server/src/features/boards/board-specs"
import { DEMO_BOARDS } from "../../../../api-server/src/features/demo/boards"

const FIXTURES = path.resolve(import.meta.dirname, "../../../../api-server/demo-fixtures")
const index = JSON.parse(fs.readFileSync(path.join(FIXTURES, "v3", "index.json"), "utf8")) as Record<string, string>

/** The fixture key the API derives: "<endpoint>?<sorted query>". */
function keyOf(url: URL): string {
  const sub = url.pathname.replace(/^.*\/api\/demo\/v3\//, "")
  const q = new URLSearchParams([...url.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b))).toString()
  return q ? `${sub}?${q}` : sub
}

let requested: Set<string>
let missing: Set<string>
let leaked: Set<string>

beforeEach(() => {
  window.history.pushState({}, "", "/demo/boards") // lib/demo-mode reads the path
  requested = new Set()
  missing = new Set()
  leaked = new Set()
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input instanceof Request ? input.url : input), "http://demo.test")
    if (url.pathname.includes("/api/demo/v3/")) {
      const key = keyOf(url)
      requested.add(key)
      const file = index[key]
      if (file) return new Response(fs.readFileSync(path.join(FIXTURES, "v3", file)), { status: 200, headers: { "content-type": "application/json" } })
      missing.add(key)
      return new Response(JSON.stringify({ error: "Not part of the demo" }), { status: 404 })
    }
    if (url.pathname.includes("/api/v3/")) leaked.add(url.pathname + url.search) // a live read escaping demo mode
    return new Response(JSON.stringify({ error: "unauthenticated" }), { status: 401 })
  })
})
afterEach(() => {
  window.history.pushState({}, "", "/")
})

/** Wait until the board stops asking for more (tiles can chain a second request after the first). */
async function settle(): Promise<void> {
  let last = -1
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 150))
    if (requested.size === last) return
    last = requested.size
  }
}

describe("demo fixtures cover every demo board request", () => {
  for (const slug of DEMO_BOARDS) {
    it(slug, async () => {
      // The spec /api/demo/boards serves: the full built-in one, whatever brand the host runs.
      const spec = BOARD_SPECS[slug] as unknown as BoardSpecView | undefined
      expect(spec, `board spec ${slug}`).toBeDefined()
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <SpecBoard spec={spec!} boardTitle={spec!.title} section="Sample" />
          </TooltipProvider>
        </QueryClientProvider>,
      )
      await waitFor(() => expect(requested.size).toBeGreaterThan(0))
      await settle()
      expect(
        [...missing],
        `requests with no recorded fixture on ${slug} — record them: demo:refresh -- --add "${[...missing].join(",")}"`,
      ).toEqual([])
      expect([...leaked], `live /api/v3 reads on ${slug} (demo mode must route them to /api/demo)`).toEqual([])
    }, 20_000)
  }
})

describe("saved Agent answers still render", () => {
  const questions = JSON.parse(fs.readFileSync(path.join(FIXTURES, "ask", "index.json"), "utf8")) as { id: string; question: string }[]
  it("has questions", () => expect(questions.length).toBeGreaterThan(0))
  for (const q of questions) {
    it(q.id, () => {
      const answer = JSON.parse(fs.readFileSync(path.join(FIXTURES, "ask", `${q.id}.json`), "utf8")) as AskAnswer
      const { container } = render(<AnswerVisual answer={answer} fallbackTitle={q.question} />)
      expect(container.textContent?.length ?? 0).toBeGreaterThan(20)
    })
  }
})
