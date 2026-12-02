import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { render, screen } from "@testing-library/react"
import { describe, it, expect } from "vitest"
import { CardRender, hasReactRendition } from "./CardRenderers"
import { TooltipProvider } from "@/components/ui/tooltip"

/**
 * Cards may legitimately need app context — the snapshot tile mounts
 * TileCard's tooltips. Rendering bare would test the harness, not the card,
 * so the sweep mounts them the way the digest does.
 */
function draw(renderer: string, model: unknown) {
  return render(
    <TooltipProvider>
      <CardRender renderer={renderer} model={model} />
    </TooltipProvider>,
  )
}

/**
 * The keys the SERVER can draw, read from its registry source.
 *
 * Read from the file rather than restated here on purpose. A hand-copied list
 * passes forever while quietly describing a registry that has moved on — this
 * fails the moment a card is added or a renderer renamed on the server, which
 * is exactly when the digest would silently start falling back to the PNG.
 */
function serverRendererKeys(): string[] {
  const src = readFileSync(
    resolve(__dirname, "../../../../../api-server/src/features/pulse/pulse-registry.ts"),
    "utf8",
  )
  const block = src.slice(src.indexOf("export const RENDERERS"), src.indexOf("export type RendererKey"))
  return [...block.matchAll(/^\s{2}"([a-z0-9:-]+)":/gm)].map((m) => m[1]!)
}

describe("registry card renditions", () => {
  it("finds the server's renderers at all", () => {
    const keys = serverRendererKeys()
    expect(keys.length).toBeGreaterThanOrEqual(12)
    expect(keys).toContain("brief:overall")
    expect(keys).toContain("tile:sales-snapshot")
  })

  /**
   * The claim: the digest draws every card in React. A key without a rendition
   * is not broken — it falls back to the PNG — but it is a card the digest
   * cannot give the room this whole design exists to give it.
   */
  it("has a React rendition for every card the server can draw", () => {
    const missing = serverRendererKeys().filter((k) => !hasReactRendition(k))
    expect(missing, `no React rendition for: ${missing.join(", ")}`).toEqual([])
  })

  it("still refuses to substitute for a renderer it does not know", () => {
    const { container } = draw("not:a-card", {})
    expect(container).toBeEmptyDOMElement()
    expect(hasReactRendition("not:a-card")).toBe(false)
  })

  /** A model missing the fields a card expects must degrade, not crash — the
   *  types here mirror the server's and can fall out of step with it. */
  it("survives a model with nothing in it", () => {
    for (const key of serverRendererKeys()) {
      expect(() => draw(key, {}), `${key} threw`).not.toThrow()
    }
  })

  /** The actions card is text-first: the digest shows the message the send
   *  carries, built by the function the server sends with, and the card's own
   *  presentation decides which copy it is (what moved, or everything open). */
  it("draws the actions list as the message it sends, scoped by the card's presentation", () => {
    const row = (over: Record<string, unknown>) => ({
      boardSlug: "inventory-aging", boardTitle: "Inventory & Cash", severity: "act_today", impactInr: 350_000,
      title: "Bags & Totes frozen stock", action: "Transfer 40 units to Koramangala", ledgerKey: "k1", signature: "s1", delivery: "new", ...over,
    })
    const model = {
      latest: "2026-08-08",
      boards: [{ slug: "inventory-aging", title: "Inventory & Cash", items: 2 }, { slug: "web-flow", title: "Web Flow", items: 0 }],
      rows: [row({}), row({ title: "Yelahanka below its band", severity: "needs_look", impactInr: 0, action: null, delivery: "unchanged" })],
    }
    const daily = draw("actions:across-boards", model)
    expect(daily.container.textContent).toContain("Actions across boards · what moved* · 8 Aug")
    expect(daily.container.textContent).toContain("[Inventory & Cash] Bags & Totes frozen stock — ₹3.5L")
    expect(daily.container.textContent).toContain("→ Transfer 40 units to Koramangala")
    expect(daily.container.textContent).toContain("1 still open, unchanged since last sent")
    expect(daily.container.textContent).not.toContain("Yelahanka")
    daily.unmount()

    const weekly = render(
      <TooltipProvider>
        <CardRender renderer="actions:across-boards" model={model} presentation={{ mode: "all" }} />
      </TooltipProvider>,
    )
    expect(weekly.container.textContent).toContain("everything open")
    expect(weekly.container.textContent).toContain("(new) [Inventory & Cash] Bags & Totes frozen stock")
    expect(weekly.container.textContent).toContain("Yelahanka below its band")
    expect(weekly.container.textContent).toContain("Nothing from Web Flow today.")
  })

  it("draws real figures rather than placeholders", () => {
    draw("live:network-now", {
          latest: "2026-08-08",
          cutoffHour: 16,
          fromHour: 10,
          channels: [
            { label: "Overall", sold: 1_170_000, vsFcst: 6.7, eodProj: 1_800_000, dayTarget: 1_900_000, gapToTarget: -100_000 },
          ],
    })
    expect(screen.getByText("Overall")).toBeInTheDocument()
    expect(screen.getByText(/vs forecast/)).toBeInTheDocument()
    expect(screen.getByText(/16:00/)).toBeInTheDocument()
  })

  /** The hourly bands ship in the digest too, not only the WhatsApp PNG
   *  (30-Aug: the digest rendition was the poorer twin, which read as the
   *  rich card being LOST). Same model, both surfaces; the verdict line is
   *  computed from the same gap fields the PNG uses. */
  it("draws the hourly bands and the verdict line when the model carries bars", () => {
    draw("live:network-now", {
      latest: "2026-08-08",
      cutoffHour: 16,
      fromHour: 10,
      channels: [
        {
          label: "Overall",
          sold: 4_930_000,
          vsFcst: 4.7,
          eodProj: 11_500_000,
          dayTarget: 11_000_000,
          gapToTarget: 520_000,
          bars: [
            { hour: 10, value: 580_000, state: "ok" },
            { hour: 11, value: 780_000, state: "ok" },
            { hour: 12, value: 1_150_000, state: "high" },
          ],
        },
      ],
    })
    expect(screen.getByText(/Hourly sales/i)).toBeInTheDocument()
    expect(screen.getByText(/11\.5/)).toBeInTheDocument()
    expect(screen.getByText(/10:00/)).toBeInTheDocument()
    expect(screen.getByText(/Every channel is projected above its daily target/)).toBeInTheDocument()
  })
})
